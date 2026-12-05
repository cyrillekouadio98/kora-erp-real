import { INestApplication } from '@nestjs/common';
import { createApp, ownerClient, platformUser, resetDb, signup } from './helpers';

describe('Déclarations fiscales mensuelles', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  const year = Number(new Date().toISOString().slice(0, 4)) - 1;
  const oct = `${year}-10`, nov = `${year}-11`;
  async function entry(date: string, lines: { account: string; label: string; debit?: number; credit?: number }[]) {
    const e = await owner.agent.post('/company/accounting/entries').send({ date, label: lines[0].label, lines });
    expect(e.body.error).toBeUndefined();
    await owner.agent.post(`/company/accounting/entries/${e.body.id}/post`);
  }
  const balance = async (account: string) => {
    const db = await ownerClient();
    try {
      const r = await db.query(`SELECT coalesce(sum(l.debit - l.credit), 0)::float AS v FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id AND e.company_id = l.company_id
        WHERE e.status = 'posted' AND l.account_code = $1 AND l.company_id = $2`, [account, owner.companyId]);
      return r.rows[0].v as number;
    } finally { await db.end(); }
  };

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    // Octobre : un achat, de la TVA récupérable seulement → crédit de 180 000.
    await entry(`${oct}-12`, [{ account: '601000', label: 'Achat', debit: 1_000_000 }, { account: '445200', label: 'TVA récupérable 18 % — FA1', debit: 180_000 }, { account: '401000', label: 'Achat', credit: 1_180_000 }]);
    // Novembre : ventes à 18 % et 9 %, une vente sans TVA, un service avec TVA récupérable.
    await entry(`${nov}-05`, [{ account: '411000', label: 'F1', debit: 2_360_000 }, { account: '701000', label: 'F1', credit: 2_000_000 }, { account: '443100', label: 'TVA facturée 18 % — F1', credit: 360_000 }]);
    await entry(`${nov}-10`, [{ account: '411000', label: 'F2', debit: 545_000 }, { account: '701000', label: 'F2', credit: 500_000 }, { account: '443100', label: 'TVA facturée 9 % — F2', credit: 45_000 }]);
    await entry(`${nov}-15`, [{ account: '411000', label: 'Export', debit: 100_000 }, { account: '701000', label: 'Export', credit: 100_000 }]);
    await entry(`${nov}-20`, [{ account: '622000', label: 'Loyer', debit: 100_000 }, { account: '445400', label: 'TVA récupérable 18 % — L1', debit: 18_000 }, { account: '401000', label: 'Loyer', credit: 118_000 }]);
    await entry(`${nov}-30`, [{ account: '661000', label: 'Paie', debit: 50_000 }, { account: '447000', label: 'ITS', credit: 12_000 }, { account: '422000', label: 'Paie', credit: 38_000 }]);
  });
  afterAll(async () => { await app.close(); });

  it("reste fermée tant que la fonctionnalité n'est pas activée", async () => {
    expect((await owner.agent.get('/company/accounting/tax-returns').query({ year })).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    await sales.agent.put(`/platform/companies/${owner.companyId}/features/tax_returns`).send({ enabled: true });
  });

  it('TVA d’octobre : crédit à reporter, liquidé vers 4449', async () => {
    const v = (await owner.agent.get(`/company/accounting/tax-returns/${oct}/vat`)).body;
    expect(v.live).toMatchObject({ collected: 0, deductibleTotal: 180_000, priorCredit: 0, amount: 0, credit: 180_000 });
    expect(v.due).toBe(`${year}-11-15`);
    expect((await owner.agent.post(`/company/accounting/tax-returns/${oct}/vat`)).body).toMatchObject({ amount: 0, credit: 180_000 });
    expect((await owner.agent.post(`/company/accounting/tax-returns/${oct}/vat`)).body.error.code).toBe('return_exists');
    expect(await balance('445200')).toBe(0);
    expect(await balance('444900')).toBe(180_000);
  });

  it('TVA de novembre : bases par taux, non taxable, imputation du crédit antérieur, TVA due', async () => {
    const v = (await owner.agent.get(`/company/accounting/tax-returns/${nov}/vat`)).body.live;
    expect(v).toMatchObject({ revenue: 2_600_000, untaxed: 100_000, collected: 405_000, deductibleTotal: 18_000, priorCredit: 180_000, amount: 207_000, credit: 0, warnings: [] });
    expect(v.rates).toEqual([{ rate: 18, base: 2_000_000, vat: 360_000 }, { rate: 9, base: 500_000, vat: 45_000 }]);
    await owner.agent.post(`/company/accounting/tax-returns/${nov}/vat`);
    expect([await balance('443100'), await balance('445400'), await balance('444900'), await balance('444100')]).toEqual([0, 0, 0, -207_000]);
    // Établie : les montants restent ceux de la comptabilité (l'écriture de liquidation est hors calcul).
    const again = (await owner.agent.get(`/company/accounting/tax-returns/${nov}/vat`)).body;
    expect(again).toMatchObject({ changed: false, saved: { amount: 207_000, credit: 0 } });
    expect(again.saved.entry.number).toMatch(/^OD-/);
  });

  it('les déclarations se suivent ; dépôt, puis annulation avec contre-passation', async () => {
    expect((await owner.agent.delete(`/company/accounting/tax-returns/${oct}/vat`)).body.error.code).toBe('later_return');
    expect((await owner.agent.patch(`/company/accounting/tax-returns/${nov}/vat`).send({ filedOn: `${year}-12-14`, reference: 'EI-2025-889' })).body).toEqual({ ok: true });
    expect((await owner.agent.patch(`/company/accounting/tax-returns/${nov}/vat`).send({ filedOn: `${year}-11-14` })).body.error.code).toBe('bad_date');
    expect((await owner.agent.delete(`/company/accounting/tax-returns/${nov}/vat`)).body.error.code).toBe('return_filed');
    const cal = (await owner.agent.get('/company/accounting/tax-returns').query({ year })).body;
    expect(cal.months[9].vat).toMatchObject({ status: 'prepared', amount: 0, credit: 180_000 });
    expect(cal.months[10].vat).toMatchObject({ status: 'filed', amount: 207_000, reference: 'EI-2025-889', late: false });
    expect(cal.months[11].vat.status).toBe('todo');

    await owner.agent.patch(`/company/accounting/tax-returns/${nov}/vat`).send({ filedOn: null });
    expect((await owner.agent.delete(`/company/accounting/tax-returns/${nov}/vat`)).body).toEqual({ ok: true });
    expect([await balance('443100'), await balance('444100'), await balance('444900')]).toEqual([-405_000, 0, 180_000]);
    // Le calcul ne voit ni la liquidation annulée ni sa contre-passation.
    expect((await owner.agent.get(`/company/accounting/tax-returns/${nov}/vat`)).body.live).toMatchObject({ collected: 405_000, priorCredit: 180_000, amount: 207_000 });
    expect((await owner.agent.post(`/company/accounting/tax-returns/${nov}/vat`)).body.amount).toBe(207_000);
  });

  it('ITS et taxes sur salaires : signale l’absence de paie et l’écart avec le compte 447', async () => {
    const p = (await owner.agent.get(`/company/accounting/tax-returns/${nov}/payroll_tax`)).body.live;
    expect(p).toMatchObject({ amount: 0, booked: 12_000 });
    expect(p.warnings.join(' ')).toMatch(/Aucune paie/);
    expect(p.warnings.join(' ')).toMatch(/447/);
    expect((await owner.agent.post(`/company/accounting/tax-returns/${nov}/payroll_tax`)).body).toMatchObject({ amount: 0 });
    expect((await owner.agent.post(`/company/accounting/tax-returns/${year + 5}-01/vat`)).body.error.code).toBe('period_open');
  });
});
