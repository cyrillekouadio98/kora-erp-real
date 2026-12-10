import { INestApplication } from '@nestjs/common';
import { computeIncomeTax, TAX_DEFAULTS } from '../src/modules/accounting/income-tax.controller';
import { createApp, platformUser, resetDb, signup } from './helpers';

const base = { addBacks: 0, deductions: 0, priorDeficits: 0, revenueTtc: 0, imfExempt: false, ...TAX_DEFAULTS };

describe("Calcul de l'impôt (règles)", () => {
  it("retient l'IS quand il dépasse l'IMF", () => {
    const c = computeIncomeTax(40_000_000, { ...base, addBacks: 2_000_000, revenueTtc: 500_000_000 });
    expect(c).toMatchObject({ fiscalResult: 42_000_000, incomeTax: 10_500_000, imf: 3_000_000, kind: 'is', taxDue: 10_500_000 });
  });
  it("applique l'IMF avec son minimum et son maximum, et impute les déficits antérieurs", () => {
    expect(computeIncomeTax(1_000_000, { ...base, priorDeficits: 4_000_000, revenueTtc: 200_000_000 }))
      .toMatchObject({ deficitsUsed: 1_000_000, fiscalResult: 0, deficitCarriedForward: 3_000_000, incomeTax: 0, imf: 3_000_000, kind: 'imf', taxDue: 3_000_000 });
    expect(computeIncomeTax(-5_000_000, { ...base, revenueTtc: 10_000_000_000 })).toMatchObject({ deficitCarriedForward: 5_000_000, imf: 35_000_000, taxDue: 35_000_000 });
    expect(computeIncomeTax(-5_000_000, { ...base, revenueTtc: 1_000_000_000, imfExempt: true })).toMatchObject({ imf: 0, taxDue: 0 });
  });
});

describe("Calcul de l'impôt sur le résultat", () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  const year = Number(new Date().toISOString().slice(0, 4)) - 1;
  async function entry(date: string, label: string, lines: { account: string; debit?: number; credit?: number }[]) {
    const e = await owner.agent.post('/company/accounting/entries').send({ date, label, lines: lines.map((l) => ({ label, ...l })) });
    expect(e.body.error).toBeUndefined();
    await owner.agent.post(`/company/accounting/entries/${e.body.id}/post`);
  }
  const input = { addBacks: 1_000_000, deductions: 0, priorDeficits: 0, revenueTtc: 70_800_000, ...TAX_DEFAULTS };

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    await entry(`${year}-03-01`, 'Ventes', [{ account: '411000', debit: 70_800_000 }, { account: '701000', credit: 60_000_000 }, { account: '443100', credit: 10_800_000 }]);
    await entry(`${year}-04-01`, 'Achats', [{ account: '601000', debit: 41_000_000 }, { account: '401000', credit: 41_000_000 }]);
    await entry(`${year}-06-15`, 'Acompte IS', [{ account: '441000', debit: 1_000_000 }, { account: '521000', credit: 1_000_000 }]);
  });
  afterAll(async () => { await app.close(); });

  it("reste fermé tant que la fonctionnalité n'est pas activée", async () => {
    expect((await owner.agent.get(`/company/accounting/income-tax/${year}`)).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    await sales.agent.put(`/platform/companies/${owner.companyId}/features/income_tax`).send({ enabled: true });
    await sales.agent.put(`/platform/companies/${owner.companyId}/features/dsf_help`).send({ enabled: true });
  });

  it("propose les montants, prévient à la clôture, puis comptabilise l'impôt au 31/12", async () => {
    const s = (await owner.agent.get(`/company/accounting/income-tax/${year}`)).body;
    expect(s).toMatchObject({ resultBeforeTax: 19_000_000, revenue: 60_000_000, vat: 10_800_000, revenueTtc: 70_800_000, installmentsPaid: 1_000_000, active: null, defaults: TAX_DEFAULTS });
    expect((await owner.agent.get(`/company/accounting/fiscal-years/${year}/checklist`)).body.warnings.join(' ')).toContain("L'impôt sur le résultat");

    const r = (await owner.agent.post(`/company/accounting/income-tax/${year}`).send(input)).body;
    // Résultat fiscal 20 M → IS 5 M ; IMF 0,5 % de 70,8 M = 354 000, porté au minimum de 3 M ; IS retenu
    expect(r.active.data).toMatchObject({ fiscalResult: 20_000_000, incomeTax: 5_000_000, imf: 3_000_000, kind: 'is', taxDue: 5_000_000, balance: 4_000_000 });
    expect(r.active.entryNumber).toEqual(expect.any(String));
    expect(r.installmentsPaid).toBe(1_000_000);
    expect((await owner.agent.get(`/company/accounting/fiscal-years/${year}/checklist`)).body.warnings.join(' ')).not.toContain("L'impôt sur le résultat");
    expect((await owner.agent.post(`/company/accounting/income-tax/${year}`).send(input)).body.error.code).toBe('already_computed');
    const notes = (await owner.agent.get('/company/accounting/dsf/notes').query({ year })).body;
    const n37 = notes.find((n: any) => n.key === '37');
    expect(n37.content.rows.map((x: any) => x.amount)).toEqual([19_000_000, 1_000_000, 0, 20_000_000, 5_000_000, 3_000_000, 5_000_000]);
  });

  it("annule le calcul par contre-passation, sans fausser les acomptes, puis retient l'IMF", async () => {
    const c = (await owner.agent.post(`/company/accounting/income-tax/${year}/cancel`)).body;
    expect(c).toMatchObject({ active: null, installmentsPaid: 1_000_000, resultBeforeTax: 19_000_000 });
    const r = (await owner.agent.post(`/company/accounting/income-tax/${year}`).send({ ...input, addBacks: 0, deductions: 19_000_000 })).body;
    expect(r.active.data).toMatchObject({ fiscalResult: 0, incomeTax: 0, imf: 3_000_000, kind: 'imf', taxDue: 3_000_000 });
    expect(r.history).toHaveLength(2);
    await owner.agent.post(`/company/accounting/fiscal-years/${year}/close`).send({ acknowledgeWarnings: true });
    expect((await owner.agent.post(`/company/accounting/income-tax/${year}/cancel`)).body.error.code).toBe('year_closed');
  });
});
