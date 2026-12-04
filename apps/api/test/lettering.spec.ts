import { INestApplication } from '@nestjs/common';
import { autoMatch, letterCode } from '../src/modules/accounting/lettering.controller';
import { today } from '../src/modules/sales/sales.service';
import { createApp, platformUser, resetDb, signup, TIERS } from './helpers';

describe('Lettrage des comptes de tiers', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let customer: string;
  let other: string;

  /** Écriture d'OD validée sur le compte client : montant > 0 au débit du client, < 0 au crédit. */
  async function od(label: string, amount: number, contactId = customer) {
    const client = { account: '411000', contactId, label, ...(amount > 0 ? { debit: amount } : { credit: -amount }) };
    const counter = { account: amount > 0 ? '701000' : '571000', label, ...(amount > 0 ? { credit: amount } : { debit: -amount }) };
    const e = await owner.agent.post('/company/accounting/entries').send({ date: today(), label, lines: [client, counter] });
    expect(e.status).toBe(201);
    expect((await owner.agent.post(`/company/accounting/entries/${e.body.id}/post`)).body.status).toBe('posted');
  }
  const lines = async (contactId = customer, show = 'open') =>
    (await owner.agent.get('/company/accounting/lettering/lines').query({ account: '411000', contactId, show })).body as any[];

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    customer = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'Client Lettrage' })).body.id;
    other = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'Autre Client' })).body.id;
  });
  afterAll(async () => { await app.close(); });

  it('codes AA, AB… ZZ puis AAA ; appariement par montant puis solde nul', () => {
    expect([letterCode(0), letterCode(1), letterCode(25), letterCode(26), letterCode(675), letterCode(676)]).toEqual(['AA', 'AB', 'AZ', 'BA', 'ZZ', 'AAA']);
    const d = (id: string, debit: number, credit = 0) => ({ id, date: '2026-01-01', debit, credit });
    expect(autoMatch([d('f1', 100), d('f2', 50), d('r1', 0, 50), d('r2', 0, 100)])).toEqual([['f1', 'r2'], ['f2', 'r1']]);
    expect(autoMatch([d('f1', 100), d('f2', 50), d('r1', 0, 150)])).toEqual([['f1', 'f2', 'r1']]);
    expect(autoMatch([d('f1', 100), d('r1', 0, 60)])).toEqual([]);
  });

  it("reste fermé tant que la fonctionnalité n'est pas activée", async () => {
    expect((await owner.agent.get('/company/accounting/lettering/accounts')).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    expect((await sales.agent.put(`/platform/companies/${owner.companyId}/features/lettering`).send({ enabled: true })).body).toEqual({ ok: true });
    expect((await owner.agent.get('/company/accounting/lettering/accounts')).status).toBe(200);
  });

  it('lettre à la main une facture et ses deux règlements, refuse un lettrage déséquilibré, délettre', async () => {
    await od('Facture F1', 100000);
    await od('Règlement F1 partie 1', -60000);
    await od('Règlement F1 partie 2', -40000);
    await od('Facture F2', 25000);
    await od('Facture autre client', 30000, other);

    const open = await lines();
    expect(open).toHaveLength(4);
    const id = (label: string) => open.find((l) => l.label === label).id;

    const bad = await owner.agent.post('/company/accounting/lettering').send({ lineIds: [id('Facture F1'), id('Règlement F1 partie 1')] });
    expect(bad.body.error.code).toBe('unbalanced');
    const otherLine = (await lines(other))[0].id;
    const mixed = await owner.agent.post('/company/accounting/lettering').send({ lineIds: [id('Facture F1'), otherLine] });
    expect(mixed.body.error.code).toBe('mixed_parties');

    const ok = await owner.agent.post('/company/accounting/lettering').send({ lineIds: [id('Facture F1'), id('Règlement F1 partie 1'), id('Règlement F1 partie 2')] });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ code: 'AA', amount: 100000, lines: 3 });
    expect((await owner.agent.post('/company/accounting/lettering').send({ lineIds: [id('Facture F1'), id('Règlement F1 partie 1'), id('Règlement F1 partie 2')] })).body.error.code).toBe('already_lettered');

    expect((await lines()).map((l) => l.label)).toEqual(['Facture F2']);
    expect((await lines(customer, 'all')).filter((l) => l.letter === 'AA')).toHaveLength(3);

    const parties = (await owner.agent.get('/company/accounting/lettering/parties').query({ account: '411000' })).body;
    expect(parties.find((p: any) => p.id === customer)).toMatchObject({ open: 1, openBalance: 25000, total: 4 });
    const accounts = (await owner.agent.get('/company/accounting/lettering/accounts')).body;
    expect(accounts.find((a: any) => a.code === '411000')).toMatchObject({ open: 2, openBalance: 55000, total: 5 });

    expect((await owner.agent.delete(`/company/accounting/lettering/${ok.body.id}`)).body).toEqual({ ok: true });
    expect(await lines()).toHaveLength(4);
  });

  it('lettrage automatique : facture et règlement de même montant, puis solde nul', async () => {
    await od('Règlement F2', -25000);
    const r = await owner.agent.post('/company/accounting/lettering/auto').send({ account: '411000', contactId: customer });
    expect(r.body).toEqual({ letterings: 2, lines: 5 });
    expect(await lines()).toEqual([]);
    const codes = [...new Set((await lines(customer, 'all')).map((l) => l.letter))].sort();
    expect(codes).toEqual(['AA', 'AB']); // le code AA, libéré par le délettrage, resert
    // L'autre client garde sa facture ouverte.
    expect(await lines(other)).toHaveLength(1);
  });

  it('refuse un compte hors classe 4 et une ligne de brouillon', async () => {
    expect((await owner.agent.get('/company/accounting/lettering/lines').query({ account: '601000', contactId: 'none' })).status).toBe(400);
    const draft = await owner.agent.post('/company/accounting/entries').send({ date: today(), label: 'Brouillon', lines: [
      { account: '411000', contactId: other, label: 'Brouillon', debit: 30000 }, { account: '701000', label: 'Brouillon', credit: 30000 }] });
    const draftLine = (await owner.agent.get(`/company/accounting/entries/${draft.body.id}`)).body.lines.find((l: any) => l.account === '411000');
    const otherLine = (await lines(other))[0].id;
    const res = await owner.agent.post('/company/accounting/lettering').send({ lineIds: [draftLine.id, otherLine] });
    expect(res.body.error.code).toBe('line_not_found');
  });
});
