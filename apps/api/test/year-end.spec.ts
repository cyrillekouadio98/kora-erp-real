import { INestApplication } from '@nestjs/common';
import { YearEndController } from '../src/modules/accounting/year-end.controller';
import { createApp, platformUser, resetDb, signup, TIERS } from './helpers';

/** Lignes d'une écriture réduites à « compte D/C montant ». */
const shape = (e: any) => e.lines.map((l: any) => `${l.account} ${l.debit ? `D ${l.debit}` : `C ${l.credit}`}`).sort();

describe("Régularisations de fin d'exercice", () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let supplier: string;
  const year = Number(new Date().toISOString().slice(0, 4)) - 1;
  const entry = async (q: string) => (await owner.agent.get('/company/accounting/entries').query({ q })).body;

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    supplier = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'supplier', name: 'Fournisseur Électricité' })).body.id;
  });
  afterAll(async () => { await app.close(); });

  it('sens des écritures selon le type', () => {
    const l = (kind: any, account: string, counterpart: string) => YearEndController.lines({ kind, account, counterpart, contactId: null, label: 'x', amount: 100 })
      .map((x) => `${x.account} ${x.debit ? 'D' : 'C'}`);
    expect(l('prepaid_expense', '622200', '476000')).toEqual(['476000 D', '622200 C']);
    expect(l('deferred_revenue', '706000', '477000')).toEqual(['706000 D', '477000 C']);
    expect(l('supplier_pending', '605000', '408000')).toEqual(['605000 D', '408000 C']);
    expect(l('customer_pending', '706000', '418000')).toEqual(['418000 D', '706000 C']);
    expect(l('accrued_expense', '661000', '428600')).toEqual(['661000 D', '428600 C']);
  });

  it("reste fermé tant que la fonctionnalité n'est pas activée", async () => {
    expect((await owner.agent.get('/company/accounting/adjustments').query({ year })).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    expect((await sales.agent.put(`/platform/companies/${owner.companyId}/features/year_end_adjustments`).send({ enabled: true })).body).toEqual({ ok: true });
    expect((await owner.agent.get('/company/accounting/adjustments').query({ year })).status).toBe(200);
  });

  it('saisit, contrôle, passe au 31/12 avec extourne au 01/01, bloque la clôture tant qu’un brouillon reste, annule', async () => {
    const accounts = (await owner.agent.get('/company/accounting/accounts')).body.map((a: any) => a.code);
    for (const c of ['476000', '477000', '408000', '418000', '428600', '438600', '448600']) expect(accounts).toContain(c);

    const bad = await owner.agent.post('/company/accounting/adjustments').send({ year, kind: 'prepaid_expense', account: '706000', label: 'Loyer de janvier', amount: 150000 });
    expect(bad.body.error.code).toBe('wrong_account_class');
    const wrongParty = await owner.agent.post('/company/accounting/adjustments').send({ year, kind: 'prepaid_expense', account: '622200', contactId: supplier, label: 'Loyer', amount: 1 });
    expect(wrongParty.body.error.code).toBe('no_party');

    const cca = await owner.agent.post('/company/accounting/adjustments').send({ year, kind: 'prepaid_expense', account: '622200', label: 'Loyer de janvier payé en décembre', amount: 150000 });
    expect(cca.status).toBe(201);
    const fnp = await owner.agent.post('/company/accounting/adjustments').send({ year, kind: 'supplier_pending', account: '605000', contactId: supplier, label: 'Électricité de décembre', amount: 80000 });
    expect(fnp.status).toBe(201);

    // La clôture est bloquée tant que des régularisations restent en brouillon.
    const checklist = (await owner.agent.get(`/company/accounting/fiscal-years/${year}/checklist`)).body;
    expect(checklist.blocking.join(' ')).toContain('2 régularisation(s)');

    expect((await owner.agent.patch(`/company/accounting/adjustments/${fnp.body.id}`).send({ amount: 85000 })).body).toEqual({ ok: true });
    expect((await owner.agent.post(`/company/accounting/adjustments/${cca.body.id}/post`)).body).toMatchObject({ entry: `OD-${year}-00001`, reversal: `OD-${year + 1}-00001` });
    expect((await owner.agent.post('/company/accounting/adjustments/post-all').send({ year })).body).toEqual({ posted: 1 });

    const list = (await owner.agent.get('/company/accounting/adjustments').query({ year })).body;
    expect(list).toMatchObject({ drafts: 0, effect: 150000 - 85000, totals: { prepaid_expense: 150000, supplier_pending: 85000 } });
    expect(list.items.every((i: any) => i.status === 'posted' && i.entryNumber && i.reversalNumber)).toBe(true);
    expect(list.items.find((i: any) => i.kind === 'supplier_pending').contactName).toBe('Fournisseur Électricité');

    const fnpEntries = await entry('Électricité de décembre');
    const main = fnpEntries.find((e: any) => e.date === `${year}-12-31`);
    const rev = fnpEntries.find((e: any) => e.date === `${year + 1}-01-01`);
    expect(shape(await (await owner.agent.get(`/company/accounting/entries/${main.id}`)).body)).toEqual(['408000 C 85000', '605000 D 85000']);
    expect(shape(await (await owner.agent.get(`/company/accounting/entries/${rev.id}`)).body)).toEqual(['408000 D 85000', '605000 C 85000']);
    expect((await owner.agent.post(`/company/accounting/entries/${main.id}/reverse`).send({ reason: 'test' })).body.error.code).toBe('not_reversible');

    expect((await owner.agent.patch(`/company/accounting/adjustments/${fnp.body.id}`).send({ amount: 1 })).body.error.code).toBe('adjustment_posted');
    expect((await owner.agent.post(`/company/accounting/adjustments/${fnp.body.id}/cancel`)).body).toEqual({ ok: true });
    expect((await owner.agent.get('/company/accounting/adjustments').query({ year })).body).toMatchObject({ drafts: 1, effect: 150000 });
    // Repasser après annulation : nouvelles écritures.
    expect((await owner.agent.post(`/company/accounting/adjustments/${fnp.body.id}/post`)).status).toBe(200);
    expect((await owner.agent.delete(`/company/accounting/adjustments/${fnp.body.id}`)).body.error.code).toBe('adjustment_posted');
  });
});
