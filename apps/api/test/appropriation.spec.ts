import { INestApplication } from '@nestjs/common';
import { createApp, platformUser, resetDb, signup } from './helpers';

describe("Affectation du résultat", () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  const year = Number(new Date().toISOString().slice(0, 4)) - 1;
  const today = new Date().toISOString().slice(0, 10);
  async function entry(date: string, label: string, lines: { account: string; debit?: number; credit?: number }[]) {
    const e = await owner.agent.post('/company/accounting/entries').send({ date, label, lines: lines.map((l) => ({ label, ...l })) });
    expect(e.body.error).toBeUndefined();
    await owner.agent.post(`/company/accounting/entries/${e.body.id}/post`);
  }
  const close = async (y: number) => expect((await owner.agent.post(`/company/accounting/fiscal-years/${y}/close`).send({ acknowledgeWarnings: true })).body.error).toBeUndefined();
  const lines = async (reference: string) => {
    const list = (await owner.agent.get('/company/accounting/entries').query({ from: `${year - 1}-01-01`, to: today, journal: 'OD' })).body;
    const e = list.filter((x: any) => x.reference === reference).at(-1);
    return (await owner.agent.get(`/company/accounting/entries/${e.id}`)).body.lines.map((l: any) => [l.account, l.debit, l.credit]);
  };

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    await owner.agent.patch('/company').send({ legalForm: 'SARL' });
    await entry(`${year - 1}-03-01`, 'Apport en capital', [{ account: '521000', debit: 1_000_000 }, { account: '101000', credit: 1_000_000 }]);
    await entry(`${year - 1}-05-01`, 'Loyer', [{ account: '622200', debit: 200_000 }, { account: '521000', credit: 200_000 }]);
    await entry(`${year}-04-01`, 'Prestation', [{ account: '411000', debit: 3_200_000 }, { account: '706000', credit: 3_200_000 }]);
  });
  afterAll(async () => { await app.close(); });

  it("reste fermée tant que la fonctionnalité n'est pas activée", async () => {
    expect((await owner.agent.get(`/company/accounting/appropriation/${year}`)).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    await sales.agent.put(`/platform/companies/${owner.companyId}/features/result_appropriation`).send({ enabled: true });
  });

  it('impute une perte en report à nouveau débiteur', async () => {
    expect((await owner.agent.post(`/company/accounting/appropriation/${year - 1}`).send({ decidedOn: `${year}-06-30`, toDeficit: 200_000 })).body.error.code).toBe('year_not_closed');
    await close(year - 1);
    const s = (await owner.agent.get(`/company/accounting/appropriation/${year - 1}`)).body;
    expect(s).toMatchObject({ closed: true, result: -200_000, reserveRequired: true, active: null });
    expect((await owner.agent.post(`/company/accounting/appropriation/${year - 1}`).send({ decidedOn: `${year}-06-30`, toDeficit: 150_000 })).body.error.code).toBe('unbalanced');
    expect((await owner.agent.post(`/company/accounting/appropriation/${year - 1}`).send({ decidedOn: `${year - 1}-12-31`, toDeficit: 200_000 })).body.error.code).toBe('invalid_date');
    const r = (await owner.agent.post(`/company/accounting/appropriation/${year - 1}`).send({ decidedOn: `${year}-06-30`, toDeficit: 200_000 })).body;
    expect(r.active).toMatchObject({ decidedOn: `${year}-06-30`, entryNumber: expect.any(String) });
    expect(r.balances.retainedDebit).toBe(200_000);
    expect(await lines(`AFFECT-${year - 1}`)).toEqual(expect.arrayContaining([['129000', 200_000, 0], ['139000', 0, 200_000]]));
  });

  it('répartit un bénéfice : apurement du report débiteur, réserve légale, réserves et dividendes avec IRVM', async () => {
    await close(year);
    const s = (await owner.agent.get(`/company/accounting/appropriation/${year}`)).body;
    // Réserve légale : 1/10 de (3 200 000 − 200 000), plafonnée au 1/5 du capital (200 000)
    expect(s).toMatchObject({ result: 3_200_000, suggestion: { legalReserve: 200_000, clearDeficit: 200_000 } });
    const body = { decidedOn: today, clearDeficit: 200_000, legalReserve: 200_000, otherReserves: 800_000, dividends: 2_000_000, irvmRate: 15 };
    expect((await owner.agent.post(`/company/accounting/appropriation/${year}`).send({ ...body, clearDeficit: 300_000, otherReserves: 700_000 })).body.error.code).toBe('too_much_deficit');
    const r = (await owner.agent.post(`/company/accounting/appropriation/${year}`).send(body)).body;
    expect(r.balances).toMatchObject({ legalReserve: 200_000, otherReserves: 800_000, retainedDebit: 0 });
    expect(r.active.data).toMatchObject({ dividends: 2_000_000, irvm: 300_000, netDividends: 1_700_000 });
    expect(await lines(`AFFECT-${year}`)).toEqual(expect.arrayContaining([
      ['131000', 3_200_000, 0], ['129000', 0, 200_000], ['111000', 0, 200_000], ['118000', 0, 800_000], ['465000', 0, 2_000_000], ['465000', 300_000, 0], ['447000', 0, 300_000]]));
    expect((await owner.agent.post(`/company/accounting/appropriation/${year}`).send(body)).body.error.code).toBe('already_appropriated');
  });

  it("annule l'affectation par contre-passation, puis en accepte une nouvelle", async () => {
    const c = (await owner.agent.post(`/company/accounting/appropriation/${year}/cancel`)).body;
    expect(c).toMatchObject({ active: null, balances: { legalReserve: 0, retainedDebit: 200_000 } });
    expect(c.history[0].cancelledAt).toEqual(expect.any(String));
    const r = (await owner.agent.post(`/company/accounting/appropriation/${year}`).send({ decidedOn: today, clearDeficit: 200_000, legalReserve: 200_000, retainedEarnings: 2_800_000 })).body;
    expect(r.balances).toMatchObject({ legalReserve: 200_000, retainedCredit: 2_800_000, retainedDebit: 0 });
    expect(r.history).toHaveLength(2);
  });
});
