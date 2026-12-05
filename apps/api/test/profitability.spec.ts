import { INestApplication } from '@nestjs/common';
import { createApp, platformUser, resetDb, signup, TIERS } from './helpers';

const today = () => new Date().toISOString().slice(0, 10);

describe('Rentabilité par client et par article', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let rice: string, delivery: string, kouame: string, traore: string;
  const invoice = async (contactId: string, lines: any[]) => {
    const d = await owner.agent.post('/company/sales/documents').send({ type: 'invoice', contactId, lines: lines.map((l) => ({ vatRate: 0, ...l })) });
    expect((await owner.agent.post(`/company/sales/documents/${d.body.id}/validate`)).status).toBe(200);
    return d.body.id as string;
  };
  const report = () => owner.agent.get('/company/reports/profitability').query({ from: `${today().slice(0, 7)}-01`, to: today() });

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    await owner.agent.post('/company/subscription/change').send({ planCode: 'premium', billingCycle: 'monthly' });
    // Riz suivi en stock : coût réel 10 000 (stock d'ouverture), prix d'achat de la fiche 12 000 (ignoré).
    rice = (await owner.agent.post('/company/products').send({ name: 'Riz 25 kg', salePrice: 15000, purchasePrice: 12000, vatRate: 0, unit: 'sac' })).body.id;
    await owner.agent.post(`/company/stock/${rice}/opening`).send({ quantity: 20, unitCost: 10000 });
    // Livraison : service, coût estimé par le prix d'achat de la fiche.
    delivery = (await owner.agent.post('/company/products').send({ kind: 'service', name: 'Livraison', salePrice: 5000, purchasePrice: 3000, vatRate: 0 })).body.id;
    kouame = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'Boutique Kouamé' })).body.id;
    traore = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'Épicerie Traoré' })).body.id;

    await invoice(kouame, [{ productId: rice, description: 'Riz 25 kg', quantity: 4, unitPrice: 15000 }, { productId: delivery, description: 'Livraison', quantity: 2, unitPrice: 5000 }]);
    // Vente à perte : 2 sacs à 9 000.
    const loss = await invoice(traore, [{ productId: rice, description: 'Riz 25 kg', quantity: 2, unitPrice: 9000 }, { description: 'Emballage spécial', quantity: 1, unitPrice: 2000 }]);
    // Avoir avec retour d'un sac (stock réintégré) sur la vente à perte.
    const cn = (await owner.agent.post(`/company/sales/documents/${loss}/credit-note`)).body.id;
    await owner.agent.patch(`/company/sales/documents/${cn}`).send({ lines: [{ productId: rice, description: 'Riz 25 kg', quantity: 1, unitPrice: 9000, vatRate: 0 }] });
    expect((await owner.agent.post(`/company/sales/documents/${cn}/validate`)).status).toBe(200);
  });
  afterAll(async () => { await app.close(); });

  it("reste fermé tant que la fonctionnalité n'est pas activée", async () => {
    expect((await report()).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    expect((await sales.agent.put(`/platform/companies/${owner.companyId}/features/profitability`).send({ enabled: true })).body).toEqual({ ok: true });
  });

  it('marge par article : coût réel du stock, coût estimé du service, ligne libre sans coût', async () => {
    const r = (await report()).body;
    const by = (name: string) => r.products.find((p: any) => p.name === name);
    // Riz : 4 × 15 000 + 2 × 9 000 − 1 × 9 000 = 69 000 ; coût 5 sacs nets × 10 000.
    expect(by('Riz 25 kg')).toMatchObject({ salesHt: 69000, cost: 50000, margin: 19000, quantity: 5, estimatedHt: 0, unknownHt: 0 });
    expect(by('Livraison')).toMatchObject({ salesHt: 10000, cost: 6000, margin: 4000, rate: 40, estimatedHt: 10000 });
    expect(by('Emballage spécial')).toMatchObject({ id: null, salesHt: 2000, cost: 0, margin: 0, rate: null, unknownHt: 2000 });
    expect(r.totals).toMatchObject({ salesHt: 81000, cost: 56000, margin: 23000, unknownHt: 2000 });
    expect(r.totals.rate).toBeCloseTo(29.1, 1);
  });

  it('marge par client : les plus rentables en tête, la vente à perte visible', async () => {
    const r = (await report()).body;
    expect(r.customers.map((c: any) => c.name)).toEqual(['Boutique Kouamé', 'Épicerie Traoré']);
    expect(r.customers[0]).toMatchObject({ salesHt: 70000, cost: 46000, margin: 24000, documents: 1 });
    // Traoré : riz 18 000 − 9 000 = 9 000 pour un coût de 10 000 ; emballage hors taux.
    expect(r.customers[1]).toMatchObject({ salesHt: 11000, cost: 10000, margin: -1000, unknownHt: 2000, documents: 2 });
  });

  it("un avoir sans retour de marchandise réduit la marge sans réduire le coût", async () => {
    const inv = await invoice(kouame, [{ productId: rice, description: 'Riz 25 kg', quantity: 1, unitPrice: 15000 }]);
    const cn = (await owner.agent.post(`/company/sales/documents/${inv}/credit-note`)).body.id;
    await owner.agent.patch(`/company/sales/documents/${cn}`).send({ lines: [{ description: 'Remise commerciale', quantity: 1, unitPrice: 3000, vatRate: 0 }] });
    await owner.agent.post(`/company/sales/documents/${cn}/validate`);
    const k = (await report()).body.customers.find((c: any) => c.name === 'Boutique Kouamé');
    expect(k).toMatchObject({ salesHt: 82000, cost: 56000, margin: 26000 });
    expect((await owner.agent.get('/company/reports/profitability').query({ from: today(), to: '2020-01-01' })).body.error.code).toBe('bad_period');
  });
});
