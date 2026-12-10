import { INestApplication } from '@nestjs/common';
import { createApp, platformUser, resetDb, signup, TIERS } from './helpers';

describe('Liasse fiscale : notes annexes, flux, synthèse et archivage à la clôture', () => {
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
    const client = (await owner.agent.post('/company/contacts').send({ kind: 'customer', name: 'Client liasse', ...TIERS })).body.id;
    await entry(`${year - 1}-03-01`, 'Apport en capital', [{ account: '521000', debit: 1_000_000 }, { account: '101000', credit: 1_000_000 }]);
    await entry(`${year}-02-01`, 'Achat matériel', [{ account: '244000', debit: 600_000 }, { account: '521000', credit: 600_000 }]);
    await entry(`${year}-03-01`, 'Vente', [{ account: '411000', debit: 500_000, contactId: client }, { account: '701000', credit: 500_000 }]);
    await entry(`${year}-04-01`, 'Achat marchandises', [{ account: '601000', debit: 200_000 }, { account: '401000', credit: 200_000 }]);
    await entry(`${year}-12-31`, 'Dotation', [{ account: '681000', debit: 100_000 }, { account: '284400', credit: 100_000 }]);
    await entry(`${year}-12-31`, 'Salaires', [{ account: '661000', debit: 50_000 }, { account: '422000', credit: 50_000 }]);
    const sales = await platformUser(app, 'sales_admin');
    await sales.agent.put(`/platform/companies/${owner.companyId}/features/dsf_help`).send({ enabled: true });
  });
  afterAll(async () => { await app.close(); });

  it('calcule les notes annexes, le tableau des flux, la fiche de synthèse et les cinq derniers exercices', async () => {
    const d = (await owner.agent.get('/company/accounting/dsf').query({ year })).body;
    const note = (k: string) => d.notes.find((n: any) => n.key === k);
    const line = (k: string, label: string) => note(k).lines.find((l: any) => l.label === label);
    expect(line('11', 'Banques locales')).toMatchObject({ current: 400_000, previous: 1_000_000, variation: -60, accounts: ['521000'] });
    expect(line('7', 'TOTAL NET')).toMatchObject({ current: 500_000, previous: 0 });
    expect(line('13', 'TOTAL')).toMatchObject({ current: 1_000_000, previous: 1_000_000, variation: 0 });
    expect(line('17', 'TOTAL').current).toBe(200_000);
    expect(line('18', 'TOTAL DETTES SOCIALES').current).toBe(50_000);
    expect(line('21', 'CHIFFRE D’AFFAIRES').current).toBe(500_000);
    expect(line('22', 'TOTAL').current).toBe(200_000);
    expect(line('27A', 'TOTAL').current).toBe(50_000);
    expect(note('28').empty).toBe(true);
    expect(note('6').empty).toBe(true);
    expect(d.notes.map((n: any) => n.key).slice(0, 4)).toEqual(['4', '5', '6', '7']);
    expect(d.manualNotes.map((n: any) => n.key)).toContain('27B');

    expect(d.cashFlow.current).toMatchObject({ ZA: 1_000_000, ZB: 0, ZC: -600_000, ZG: -600_000, ZH: 400_000, balanced: true });
    expect(d.cashFlow.current.values).toMatchObject({ FA: 250_000, FD: -500_000, FE: 250_000, FG: -600_000 });
    expect(d.synthesis.current).toMatchObject({ revenue: 500_000, netResult: 150_000, caf: 250_000, equity: 1_150_000, workingCapital: 650_000, workingCapitalNeed: 250_000, netCash: 400_000 });
    expect(d.synthesis.current.ratios.netMargin).toBe(30);
    expect(d.history).toEqual([{ appropriation: null, year, capital: 1_000_000, revenue: 500_000, resultBeforeTax: 150_000, tax: 0, netResult: 150_000, staffCosts: 50_000, staff: 0 }]);
    expect(d.checks.find((c: any) => c.key === 'cashflow').ok).toBe(true);
  });

  it('établit les états du système minimal de trésorerie (SMT)', async () => {
    const { smt } = (await owner.agent.get('/company/accounting/dsf').query({ year })).body;
    expect(smt.eligibility).toMatchObject({ eligible: true, revenue: 500_000 });
    const v = (rows: any[]) => Object.fromEntries(rows.map((r: any) => [r.key, r.net]));
    expect(v(smt.assets)).toEqual({ fixed: 500_000, stock: 0, receivables: 500_000, cash: 400_000, total: 1_400_000 });
    expect(smt.assets[0]).toMatchObject({ gross: 600_000, depreciation: 100_000 });
    expect(v(smt.liabilities)).toEqual({ equity: 1_000_000, result: 150_000, loans: 0, suppliers: 200_000, otherDebts: 50_000, overdraft: 0, total: 1_400_000 });
    const inc = v(smt.income.lines);
    expect([inc.goods, inc.purchases, inc.staff, inc.depreciation, smt.income.result.net]).toEqual([500_000, 200_000, 50_000, 100_000, 150_000]);
    expect(smt.cash).toMatchObject({ opening: 1_000_000, totalReceipts: 0, totalPayments: 600_000, closing: 400_000, balanced: true });
    expect(smt.cash.payments.find((p: any) => p.key === 'investments').amount).toBe(600_000);
    expect(smt.debts.map((x: any) => x.net)).toEqual([500_000, 0, 200_000, 50_000, 0]);
  });

  it('enregistre les notes à saisir, avec des propositions tirées de la comptabilité', async () => {
    const notes = (await owner.agent.get('/company/accounting/dsf/notes').query({ year })).body;
    expect(notes).toHaveLength(16);
    const n37 = notes.find((n: any) => n.key === '37');
    expect(n37).toMatchObject({ saved: false, filled: true });
    expect(n37.content.rows[0]).toEqual({ label: 'Résultat comptable avant impôt', amount: 150_000 });
    expect(notes.find((n: any) => n.key === '38')).toMatchObject({ saved: false, filled: false, content: { texts: {}, rows: [] } });

    const saved = await owner.agent.put(`/company/accounting/dsf/notes/${year}/38`).send({ texts: { events: '  Ouverture d’une agence à Bouaké en février.  ', other: 'ignoré' }, rows: [] });
    expect(saved.body).toMatchObject({ key: '38', saved: true, filled: true, updatedBy: expect.any(String), content: { texts: { events: 'Ouverture d’une agence à Bouaké en février.' } } });
    expect(saved.body.content.texts.other).toBeUndefined();
    const debts = await owner.agent.put(`/company/accounting/dsf/notes/${year}/1`).send({ rows: [{ label: 'Emprunt BICICI', kind: 'Hypothèque', amount: '2500000.456', extra: 'x' }, { label: '', amount: '' }] });
    expect(debts.body.content.rows).toEqual([{ label: 'Emprunt BICICI', kind: 'Hypothèque', amount: 2_500_000.46 }]);
    expect((await owner.agent.put(`/company/accounting/dsf/notes/${year}/99`).send({ texts: {} })).body.error.code).toBe('not_found');
    expect((await owner.agent.put(`/company/accounting/dsf/notes/${year}/2`).send({ texts: { methods: 'x' }, bad: 1 })).status).toBe(400);

    const d = (await owner.agent.get('/company/accounting/dsf').query({ year })).body;
    expect(d.checks.find((c: any) => c.key === 'manual')).toMatchObject({ ok: false, warning: true, detail: expect.stringContaining('3 sur 16') });
  });

  it('fige la liasse à la clôture de l’exercice, puis en archive de nouvelles versions à la demande', async () => {
    expect((await owner.agent.get('/company/accounting/dsf/archives')).body).toEqual([]);
    expect((await owner.agent.post(`/company/accounting/dsf/archives/${year}`)).body.error.code).toBe('year_not_closed');

    for (const y of [year - 1, year]) {
      const c = await owner.agent.post(`/company/accounting/fiscal-years/${y}/close`).send({ acknowledgeWarnings: true });
      expect(c.body.error).toBeUndefined();
      expect(c.body.liasseArchiveId).toEqual(expect.any(String));
    }
    const list = (await owner.agent.get('/company/accounting/dsf/archives')).body;
    expect(list.map((a: any) => [a.year, a.version, a.trigger])).toEqual([[year, 1, 'closing'], [year - 1, 1, 'closing']]);

    const a = (await owner.agent.get(`/company/accounting/dsf/archives/${list[0].id}`)).body;
    expect(a).toMatchObject({ year, version: 1, trigger: 'closing', generatedBy: expect.any(String) });
    expect(a.data.liabilities.find((r: any) => r.ref === 'CJ').net).toBe(150_000);
    expect(a.data.checks.find((c: any) => c.key === 'closed').ok).toBe(true);
    expect(a.data.notes.length).toBeGreaterThan(20);
    expect(a.data.manualNotes.find((m: any) => m.key === '38').content.texts.events).toContain('Bouaké');

    const again = await owner.agent.post(`/company/accounting/dsf/archives/${year}`);
    expect(again.body).toMatchObject({ version: 2 });
    expect((await owner.agent.get('/company/accounting/dsf/archives')).body[0]).toMatchObject({ year, version: 2, trigger: 'manual' });
  });
});
