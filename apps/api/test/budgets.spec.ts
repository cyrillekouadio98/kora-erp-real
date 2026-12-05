import { INestApplication } from '@nestjs/common';
import { createApp, ownerClient, platformUser, resetDb, signup } from './helpers';

describe('Budgets', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  const year = Number(new Date().toISOString().slice(0, 4)) - 1;
  const twelve = (v: number) => Array(12).fill(v);
  let budget: string;
  async function entry(date: string, label: string, lines: { account: string; debit?: number; credit?: number }[]) {
    const e = await owner.agent.post('/company/accounting/entries').send({ date, label, lines: lines.map((l) => ({ label, ...l })) });
    expect(e.body.error).toBeUndefined();
    await owner.agent.post(`/company/accounting/entries/${e.body.id}/post`);
    return e.body.id as string;
  }

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    await entry(`${year}-01-10`, 'Vente janvier', [{ account: '571100', debit: 1_000_000 }, { account: '701000', credit: 1_000_000 }]);
    await entry(`${year}-06-10`, 'Vente juin', [{ account: '571100', debit: 500_000 }, { account: '701000', credit: 500_000 }]);
    await entry(`${year}-02-05`, 'Loyer février', [{ account: '622200', debit: 100_000 }, { account: '571100', credit: 100_000 }]);
    await entry(`${year}-03-05`, 'Loyer mars', [{ account: '622200', debit: 100_000 }, { account: '571100', credit: 100_000 }]);
    await entry(`${year}-03-31`, 'Salaires', [{ account: '661000', debit: 400_000 }, { account: '422000', credit: 400_000 }]);
    await entry(`${year}-04-02`, 'Fournitures', [{ account: '605000', debit: 99_000 }, { account: '571100', credit: 99_000 }]);
  });
  afterAll(async () => { await app.close(); });

  it("reste fermée tant que la fonctionnalité n'est pas activée", async () => {
    expect((await owner.agent.get('/company/accounting/budgets')).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    await sales.agent.put(`/platform/companies/${owner.companyId}/features/budgets`).send({ enabled: true });
    await sales.agent.put(`/platform/companies/${owner.companyId}/features/analytics`).send({ enabled: true });
  });

  it('crée un budget et saisit ses lignes mensuelles', async () => {
    budget = (await owner.agent.post('/company/accounting/budgets').send({ name: 'Budget initial', year })).body.id;
    expect((await owner.agent.post('/company/accounting/budgets').send({ name: 'budget INITIAL', year })).body.error.code).toBe('budget_exists');
    const dup = await owner.agent.put(`/company/accounting/budgets/${budget}/lines`).send({ lines: [{ account: '622000', months: twelve(1) }, { account: '622', months: twelve(1) }] });
    expect(dup.body.error.code).toBe('duplicate_account');
    expect((await owner.agent.put(`/company/accounting/budgets/${budget}/lines`).send({ lines: [{ account: '701', months: twelve(1).slice(1) }] })).body.error).toBeDefined();
    const ok = await owner.agent.put(`/company/accounting/budgets/${budget}/lines`).send({ lines: [
      { account: '700000', months: twelve(100_000) }, { account: '622000', months: twelve(100_000) }, { account: '66', months: twelve(50_000) }] });
    expect(ok.body).toEqual({ ok: true, lines: 3 });
    const b = (await owner.agent.get(`/company/accounting/budgets/${budget}`)).body;
    expect(b.lines.map((l: any) => [l.account, l.kind, l.total])).toEqual([['622', 'charge', 1_200_000], ['66', 'charge', 600_000], ['70', 'income', 1_200_000]]);
    const list = (await owner.agent.get('/company/accounting/budgets')).body;
    expect(list[0]).toMatchObject({ name: 'Budget initial', year, lines: 3, income: 1_200_000, charges: 1_800_000 });
  });

  it('suivi budget / réalisé à fin juin : écarts, taux, hors budget, alertes ; le réalisé égale le compte de résultat', async () => {
    const c = (await owner.agent.get(`/company/accounting/budgets/${budget}/compare`).query({ month: 6 })).body;
    const row = (a: string) => c.rows.find((r: any) => r.account === a);
    expect(c.rows.map((r: any) => r.account)).toEqual(['70', '622', '66']);
    expect(row('70')).toMatchObject({ annual: 1_200_000, budget: 600_000, actual: 1_500_000, variance: 900_000, rate: 250 });
    expect(row('622')).toMatchObject({ budget: 600_000, actual: 200_000, variance: 400_000, rate: 33 });
    expect(row('66')).toMatchObject({ budget: 300_000, actual: 400_000, variance: -100_000, rate: 133 });
    expect(row('622').monthly.actual.slice(0, 4)).toEqual([0, 100_000, 100_000, 0]);
    expect(c.unbudgeted).toEqual([expect.objectContaining({ group: '60', kind: 'charge', actual: 99_000 })]);
    expect(c.alerts.map((a: any) => [a.kind, a.account, a.amount])).toEqual([['over', '66', 100_000], ['unbudgeted', '60', 99_000]]);
    expect(c.totals.result).toMatchObject({ budget: -300_000, actual: 801_000 });
    const is = (await owner.agent.get('/company/accounting/income-statement').query({ from: `${year}-01-01`, to: `${year}-06-30` })).body;
    expect(is.result).toBe(c.totals.result.actual);

    const feb = (await owner.agent.get(`/company/accounting/budgets/${budget}/compare`).query({ month: 2 })).body;
    expect(feb.rows.find((r: any) => r.account === '622')).toMatchObject({ budget: 200_000, actual: 100_000 });
    expect(feb.to).toBe(`${year}-02-${new Date(Date.UTC(year, 2, 0)).getUTCDate()}`);
  });

  it("s'initialise depuis le réalisé de l'année précédente ou depuis un autre budget", async () => {
    const fromActual = (await owner.agent.post('/company/accounting/budgets').send({ name: 'Reconduction', year: year + 1, source: { kind: 'actual', year, rate: 10 } })).body;
    expect(fromActual.lines).toBe(4);
    const lines = (await owner.agent.get(`/company/accounting/budgets/${fromActual.id}`)).body.lines;
    const l = (a: string) => lines.find((x: any) => x.account === a);
    expect(l('701').months[0]).toBe(1_100_000);
    expect(l('701').months[5]).toBe(550_000);
    expect(l('6222').total).toBe(220_000);
    expect(l('605').months[3]).toBe(108_900);

    const half = (await owner.agent.post('/company/accounting/budgets').send({ name: 'Prudent', year, source: { kind: 'budget', budgetId: budget, rate: -50 } })).body;
    expect((await owner.agent.get(`/company/accounting/budgets/${half.id}`)).body.lines.find((x: any) => x.account === '70').months[0]).toBe(50_000);
  });

  it("un budget de section ne compte que le réalisé ventilé sur la section ; la suppression emporte les lignes", async () => {
    const axis = (await owner.agent.post('/company/accounting/analytics/axes').send({ name: 'Agences' })).body.id;
    const nord = (await owner.agent.post(`/company/accounting/analytics/axes/${axis}/sections`).send({ code: 'NORD', name: 'Agence Nord' })).body.id;
    const lines = (await owner.agent.get('/company/accounting/analytics/lines').query({ axisId: axis, from: `${year}-01-01`, to: `${year}-12-31` })).body;
    const jan = lines.find((l: any) => l.label === 'Vente janvier').id;
    await owner.agent.put(`/company/accounting/analytics/lines/${jan}`).send({ axisId: axis, parts: [{ sectionId: nord, amount: 600_000 }] });

    const sb = (await owner.agent.post('/company/accounting/budgets').send({ name: 'Nord', year, sectionId: nord })).body.id;
    await owner.agent.put(`/company/accounting/budgets/${sb}/lines`).send({ lines: [{ account: '70', months: twelve(50_000) }] });
    const c = (await owner.agent.get(`/company/accounting/budgets/${sb}/compare`).query({ month: 12 })).body;
    expect(c.section).toMatchObject({ code: 'NORD', axisName: 'Agences' });
    expect(c.rows[0]).toMatchObject({ account: '70', budget: 600_000, actual: 600_000, rate: 100 });
    expect(c.unbudgeted).toEqual([]);

    expect((await owner.agent.delete(`/company/accounting/budgets/${sb}`)).body).toEqual({ ok: true });
    const db = await ownerClient();
    try { expect((await db.query('SELECT count(*)::int AS n FROM budget_line WHERE budget_id = $1', [sb])).rows[0].n).toBe(0); } finally { await db.end(); }
  });
});
