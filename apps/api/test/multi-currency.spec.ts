import { INestApplication } from '@nestjs/common';
import { createApp, ownerClient, platformUser, resetDb, signup, TIERS } from './helpers';

const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

describe('Multi-devises', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let customer: string, supplier: string;
  const year = Number(day(0).slice(0, 4));
  const balance = async (account: string) => {
    const db = await ownerClient();
    try {
      const r = await db.query(`SELECT coalesce(sum(l.debit - l.credit), 0)::float AS v FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id AND e.company_id = l.company_id
        WHERE e.status = 'posted' AND l.account_code = $1 AND l.company_id = $2`, [account, owner.companyId]);
      return r.rows[0].v as number;
    } finally { await db.end(); }
  };
  const invoice = async (body: object) => {
    const d = await owner.agent.post('/company/sales/documents').send({ type: 'invoice', contactId: customer, ...body });
    expect(d.body.error).toBeUndefined();
    const v = await owner.agent.post(`/company/sales/documents/${d.body.id}/validate`);
    expect(v.status).toBe(200);
    return v.body;
  };

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    customer = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'Client Paris' })).body.id;
    supplier = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'supplier', name: 'Fournisseur Shanghai' })).body.id;
  });
  afterAll(async () => { await app.close(); });

  it("reste fermé tant que la fonctionnalité n'est pas activée", async () => {
    expect((await owner.agent.get('/company/fx/rates')).body.error.code).toBe('feature_not_enabled');
    const r = await owner.agent.post('/company/sales/documents').send({ type: 'invoice', contactId: customer, currency: 'USD', fxRate: 600, lines: [{ description: 'Conseil', quantity: 1, unitPrice: 10, vatRate: 0 }] });
    expect(r.body.error.code).toBe('multi_currency_disabled');
    const sales = await platformUser(app, 'sales_admin');
    await sales.agent.put(`/platform/companies/${owner.companyId}/features/multi_currency`).send({ enabled: true });
  });

  it('cours de change : saisie, parité fixe, cours en vigueur', async () => {
    expect((await owner.agent.put('/company/fx/rates').send({ currency: 'EUR', date: day(-10), rate: 650 })).body.error.code).toBe('fixed_rate');
    expect((await owner.agent.put('/company/fx/rates').send({ currency: 'USD', date: day(-10), rate: 590 })).status).toBe(200);
    expect((await owner.agent.put('/company/fx/rates').send({ currency: 'USD', date: day(-10), rate: 600 })).status).toBe(200); // correction du même jour
    const list = (await owner.agent.get('/company/fx/rates')).body;
    expect(list.rates).toHaveLength(1);
    expect(list.currencies.find((c: any) => c.code === 'USD')).toMatchObject({ rate: 600 });
    expect(list.currencies.find((c: any) => c.code === 'EUR')).toMatchObject({ rate: 655.957, fixed: true });
    expect((await owner.agent.get('/company/fx/rate').query({ currency: 'USD', date: day(-20) })).body.rate).toBeNull();
    expect((await owner.agent.get('/company/fx/rate').query({ currency: 'USD' })).body).toMatchObject({ rate: 600, fixed: false });
  });

  it('facture en dollars : prix en devise, montants convertis, encaissements avec écarts de change', async () => {
    const inv = await invoice({ currency: 'USD', lines: [{ description: 'Mission', quantity: 2, unitPrice: 100.5, vatRate: 18 }] });
    expect(inv.fx).toMatchObject({ currency: 'USD', rate: 600, totalHt: 201, totalVat: 36.18, totalTtc: 237.18, remaining: 237.18 });
    expect(inv).toMatchObject({ currency: 'USD', totalHt: 120_600, totalVat: 21_708, totalTtc: 142_308 });
    expect(inv.lines[0].fx).toEqual({ unitPrice: 100.5, discountAmount: 0, totalHt: 201, totalVat: 36.18 });
    expect(await balance('411000')).toBe(142_308);

    // Montant manquant ou trop élevé.
    expect((await owner.agent.post(`/company/sales/documents/${inv.id}/payments`).send({ amount: 1000, method: 'cash' })).body.error.code).toBe('fx_amount_required');
    expect((await owner.agent.post(`/company/sales/documents/${inv.id}/payments`).send({ fxAmount: 300, method: 'cash' })).body.error.code).toBe('amount_too_high');

    // 100 $ reçus au cours de 610 : 61 000 F encaissés, 60 000 F soldés, gain de change de 1 000 F.
    const p1 = await owner.agent.post(`/company/sales/documents/${inv.id}/payments`).send({ fxAmount: 100, fxRate: 610, method: 'cash' });
    expect(p1.body).toMatchObject({ status: 'partially_paid', paidAmount: 60_000, fx: { paidAmount: 100, remaining: 137.18 } });
    expect(p1.body.payments[0]).toMatchObject({ amount: 61_000, fx: { amount: 100, rate: 610, difference: 1_000 } });
    expect(await balance('776000')).toBe(-1_000);

    // Le solde au cours de 590 : 80 936 F reçus pour 82 308 F restant dus → perte de 1 372 F, facture soldée.
    const p2 = await owner.agent.post(`/company/sales/documents/${inv.id}/payments`).send({ fxAmount: 137.18, fxRate: 590, method: 'cash' });
    expect(p2.body).toMatchObject({ status: 'paid', paidAmount: 142_308, remaining: 0, fx: { remaining: 0 } });
    expect(await balance('676000')).toBe(1_372);
    expect(await balance('411000')).toBe(0);
    expect(await balance('571100')).toBe(61_000 + 80_936);
  });

  it("facture d'achat en euros : parité fixe, règlement sans écart", async () => {
    const d = await owner.agent.post('/company/purchases/documents').send({ type: 'invoice', contactId: supplier, supplierRef: 'EU-1', issueDate: day(-1), currency: 'EUR', fxRate: 700,
      lines: [{ description: 'Pièces', quantity: 1, unitPrice: 100, vatRate: 0 }] });
    expect(d.body.fx).toMatchObject({ currency: 'EUR', rate: 655.957, totalTtc: 100 });
    expect(d.body.totalTtc).toBe(65_596);
    await owner.agent.post(`/company/purchases/documents/${d.body.id}/validate`);
    const p = await owner.agent.post(`/company/purchases/documents/${d.body.id}/payments`).send({ fxAmount: 100, fxRate: 600, method: 'cash' });
    expect(p.body).toMatchObject({ status: 'paid', paidAmount: 65_596 });
    expect(p.body.payments[0].fx).toMatchObject({ rate: 655.957, difference: 0 });
    expect(await balance('401000')).toBe(0);
  });

  it('brouillon : la devise change avec les lignes ; devis → facture et avoir gardent la devise', async () => {
    const q = await owner.agent.post('/company/sales/documents').send({ type: 'quote', contactId: customer, lines: [{ description: 'Étude', quantity: 1, unitPrice: 50_000, vatRate: 0 }] });
    expect(q.body.fx).toBeNull();
    expect((await owner.agent.patch(`/company/sales/documents/${q.body.id}`).send({ currency: 'USD' })).body.error.code).toBe('lines_required');
    const u = await owner.agent.patch(`/company/sales/documents/${q.body.id}`).send({ currency: 'USD', fxRate: 605, lines: [{ description: 'Étude', quantity: 1, unitPrice: 80, vatRate: 0 }] });
    expect(u.body).toMatchObject({ currency: 'USD', totalTtc: 48_400, fx: { rate: 605, totalTtc: 80 } });
    await owner.agent.post(`/company/sales/documents/${q.body.id}/validate`);
    const inv = await owner.agent.post(`/company/sales/documents/${q.body.id}/convert`);
    expect(inv.body).toMatchObject({ currency: 'USD', totalTtc: 48_400, fx: { rate: 605, totalTtc: 80 } });
    expect(inv.body.lines[0].fx).toMatchObject({ unitPrice: 80 });
    await owner.agent.post(`/company/sales/documents/${inv.body.id}/validate`);
    const cn = await owner.agent.post(`/company/sales/documents/${inv.body.id}/credit-note`);
    expect(cn.body).toMatchObject({ type: 'credit_note', currency: 'USD', fx: { rate: 605 } });
    const part = await owner.agent.patch(`/company/sales/documents/${cn.body.id}`).send({ lines: [{ description: 'Étude', quantity: 1, unitPrice: 30, vatRate: 0 }] });
    expect(part.body).toMatchObject({ totalTtc: 18_150, fx: { totalTtc: 30 } });
    await owner.agent.post(`/company/sales/documents/${cn.body.id}/validate`);
    const after = await owner.agent.get(`/company/sales/documents/${inv.body.id}`);
    expect(after.body).toMatchObject({ status: 'partially_paid', remaining: 30_250, fx: { creditedAmount: 30, remaining: 50 } });
  });

  it("réévaluation de fin d'exercice : écarts de conversion, provision, extourne, annulation", async () => {
    // Dette de 500 $ au cours de 600 (300 000 F) ; la créance de 50 $ restant de la facture précédente (cours 605).
    const bill = await owner.agent.post('/company/purchases/documents').send({ type: 'invoice', contactId: supplier, supplierRef: 'CN-7', issueDate: day(0), currency: 'USD',
      lines: [{ description: 'Machines', quantity: 1, unitPrice: 500, vatRate: 0 }] });
    expect(bill.body.totalTtc).toBe(300_000);
    await owner.agent.post(`/company/purchases/documents/${bill.body.id}/validate`);

    const g = (await owner.agent.get(`/company/accounting/fx-revaluation/${year}`)).body;
    expect(g.saved).toBeNull();
    expect(g.currencies).toEqual([{ currency: 'USD', rate: 600, suggested: expect.objectContaining({ rate: 600 }) }]);
    expect(g.rows).toHaveLength(2); // la facture en euros et les factures soldées n'y sont pas

    // Clôture à 620 : la dette monte de 10 000 (perte latente), la créance de 50 $ passe de 30 250 à 31 000 (gain latent de 750).
    const p = (await owner.agent.post(`/company/accounting/fx-revaluation/${year}/preview`).send({ rates: { USD: 620 } })).body;
    expect(p).toMatchObject({ loss: 10_000, gain: 750, missing: [] });
    const s = await owner.agent.post(`/company/accounting/fx-revaluation/${year}`).send({ rates: { USD: 620 } });
    expect(s.body.error).toBeUndefined();
    expect(s.body.saved).toMatchObject({ entryNumber: expect.any(String), reversalNumber: expect.any(String), provisionNumber: expect.any(String) });
    expect(await balance('478200')).toBe(0); // passée au 31/12 et extournée au 01/01
    expect(await balance('697100')).toBe(10_000);
    expect(await balance('194000')).toBe(-10_000);
    const db = await ownerClient();
    const at = (await db.query(`SELECT l.account_code, sum(l.debit - l.credit)::float v FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id AND e.company_id = l.company_id
      WHERE e.source_type = 'fx_revaluation' AND e.date = $1 AND l.company_id = $2 GROUP BY 1 ORDER BY 1`, [`${year}-12-31`, owner.companyId])).rows;
    await db.end();
    expect(at).toEqual([
      { account_code: '194000', v: -10_000 }, { account_code: '401000', v: -10_000 }, { account_code: '411000', v: 750 },
      { account_code: '478200', v: 10_000 }, { account_code: '479100', v: -750 }, { account_code: '697100', v: 10_000 },
    ]);
    expect((await owner.agent.post(`/company/accounting/fx-revaluation/${year}`).send({ rates: { USD: 620 } })).body.error.code).toBe('revaluation_exists');
    expect((await owner.agent.get('/company/fx/rate').query({ currency: 'USD', date: `${year}-12-31` })).body.rate).toBe(620);

    expect((await owner.agent.delete(`/company/accounting/fx-revaluation/${year}`)).status).toBe(200);
    expect(await balance('697100')).toBe(0);
    expect((await owner.agent.get(`/company/accounting/fx-revaluation/${year}`)).body.saved).toBeNull();
  });
});
