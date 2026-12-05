import { INestApplication } from '@nestjs/common';
import { createApp, platformUser, resetDb, signup, TIERS } from './helpers';

describe('Aide à la DSF', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  const year = Number(new Date().toISOString().slice(0, 4)) - 1;
  async function entry(date: string, label: string, lines: { account: string; debit?: number; credit?: number; contactId?: string }[]) {
    const e = await owner.agent.post('/company/accounting/entries').send({ date, label, lines: lines.map((l) => ({ label, ...l })) });
    expect(e.body.error).toBeUndefined();
    await owner.agent.post(`/company/accounting/entries/${e.body.id}/post`);
  }

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    const client = (await owner.agent.post('/company/contacts').send({ kind: 'customer', name: 'Client DSF', ...TIERS })).body.id;
    await entry(`${year - 1}-03-01`, 'Apport en capital', [{ account: '521000', debit: 1_000_000 }, { account: '101000', credit: 1_000_000 }]);
    await entry(`${year}-02-01`, 'Achat matériel', [{ account: '244000', debit: 600_000 }, { account: '521000', credit: 600_000 }]);
    await entry(`${year}-03-01`, 'Vente', [{ account: '411000', debit: 500_000, contactId: client }, { account: '701000', credit: 500_000 }]);
    await entry(`${year}-04-01`, 'Achat marchandises', [{ account: '601000', debit: 200_000 }, { account: '401000', credit: 200_000 }]);
    await entry(`${year}-12-31`, 'Dotation', [{ account: '681000', debit: 100_000 }, { account: '284400', credit: 100_000 }]);
    await entry(`${year}-12-31`, 'Salaires', [{ account: '661000', debit: 50_000 }, { account: '422000', credit: 50_000 }]);
  });
  afterAll(async () => { await app.close(); });

  it("reste fermée tant que la fonctionnalité n'est pas activée", async () => {
    expect((await owner.agent.get('/company/accounting/dsf').query({ year })).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    await sales.agent.put(`/platform/companies/${owner.companyId}/features/dsf_help`).send({ enabled: true });
  });

  it('bilan et compte de résultat aux références de la liasse, N et N-1, contrôles', async () => {
    const d = (await owner.agent.get('/company/accounting/dsf').query({ year })).body;
    const a = (r: string) => d.assets.find((x: any) => x.ref === r);
    const p = (r: string) => d.liabilities.find((x: any) => x.ref === r);
    const i = (r: string) => d.income.find((x: any) => x.ref === r);
    expect(a('AM')).toMatchObject({ gross: 600_000, depreciation: 100_000, net: 500_000, previous: 0 });
    expect(a('AZ')).toMatchObject({ net: 500_000 });
    expect(a('BI')).toMatchObject({ net: 500_000 });
    expect(a('BS')).toMatchObject({ net: 400_000, previous: 1_000_000 });
    expect(a('BZ')).toMatchObject({ net: 1_400_000, previous: 1_000_000 });
    expect(p('CA')).toMatchObject({ net: 1_000_000, previous: 1_000_000 });
    expect(p('CJ').net).toBe(150_000);
    expect([p('DJ').net, p('DK').net, p('DZ').net, p('DZ').previous]).toEqual([200_000, 50_000, 1_400_000, 1_000_000]);
    expect([i('TA').net, i('RA').net, i('XA').net, i('XB').net, i('XC').net, i('RK').net, i('XD').net, i('RL').net, i('XE').net, i('XI').net])
      .toEqual([500_000, 200_000, 300_000, 500_000, 300_000, 50_000, 250_000, 100_000, 150_000, 150_000]);
    expect(d.identification).toMatchObject({ revenue: 500_000, result: 150_000, fiscalYear: { start: `${year}-01-01`, end: `${year}-12-31` } });

    const eq = d.fixedAssets.lines.find((l: any) => l.key === 'equipment');
    expect(eq).toMatchObject({ gross: { opening: 0, increase: 600_000, decrease: 0, closing: 600_000 }, depreciation: { opening: 0, increase: 100_000, closing: 100_000 } });

    const check = (k: string) => d.checks.find((c: any) => c.key === k);
    expect([check('balanced').ok, check('result').ok, check('drafts').ok, check('mapped').ok, check('closed').ok]).toEqual([true, true, true, true, false]);
  });

  it('signale un brouillon et un compte d’attente non soldé', async () => {
    await entry(`${year}-06-30`, 'À classer', [{ account: '471000', debit: 1_000 }, { account: '521000', credit: 1_000 }]);
    await owner.agent.post('/company/accounting/entries').send({ date: `${year}-07-01`, label: 'Brouillon', lines: [
      { account: '622200', label: 'Loyer', debit: 10 }, { account: '521000', label: 'Loyer', credit: 10 }] });
    const d = (await owner.agent.get('/company/accounting/dsf').query({ year })).body;
    const check = (k: string) => d.checks.find((c: any) => c.key === k);
    expect(check('suspense')).toMatchObject({ ok: false, detail: expect.stringContaining('471000') });
    expect(check('drafts').ok).toBe(false);
    expect(check('balanced').ok).toBe(true);
  });
});
