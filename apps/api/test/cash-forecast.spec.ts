import { INestApplication } from '@nestjs/common';
import { createApp, ownerClient, platformUser, resetDb, signup, TIERS } from './helpers';

const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

describe('Trésorerie prévisionnelle', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let customer: string, supplier: string;
  const line = (amount: number) => [{ description: 'Marchandise', quantity: 1, unitPrice: amount, vatRate: 0 }];
  const sale = async (due: number, amount: number) => {
    const d = await owner.agent.post('/company/sales/documents').send({ type: 'invoice', contactId: customer, dueDate: day(Math.max(due, 0)), lines: line(amount) });
    expect((await owner.agent.post(`/company/sales/documents/${d.body.id}/validate`)).status).toBe(200);
    if (due < 0) {
      // Échéance passée : reculée en base pour simuler le retard.
      const c = await ownerClient();
      await c.query('ALTER TABLE sales_document DISABLE TRIGGER sales_document_lock');
      await c.query('UPDATE sales_document SET issue_date = $2, due_date = $2 WHERE id = $1', [d.body.id, day(due)]);
      await c.query('ALTER TABLE sales_document ENABLE TRIGGER sales_document_lock');
      await c.end();
    }
    return d.body.id as string;
  };

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    customer = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'Client Prévu' })).body.id;
    supplier = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'supplier', name: 'Fournisseur Prévu' })).body.id;
    const accounts = (await owner.agent.get('/company/treasury/accounts')).body;
    await owner.agent.patch(`/company/treasury/accounts/${accounts[0].id}`).send({ openingBalance: 500_000, openingDate: day(-60) });
    await sale(10, 300_000);
    await sale(-5, 100_000);
    await sale(200, 50_000);
    const p = await owner.agent.post('/company/purchases/documents').send({ type: 'invoice', contactId: supplier, supplierRef: 'F-1', dueDate: day(20), lines: line(900_000) });
    expect((await owner.agent.post(`/company/purchases/documents/${p.body.id}/validate`)).status).toBe(200);
  });
  afterAll(async () => { await app.close(); });

  it("reste fermé tant que la fonctionnalité n'est pas activée", async () => {
    expect((await owner.agent.get('/company/treasury/forecast')).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    expect((await sales.agent.put(`/platform/companies/${owner.companyId}/features/cash_forecast`).send({ enabled: true })).body).toEqual({ ok: true });
  });

  it('projette le solde semaine par semaine ; les retards dans la semaine en cours ; repère le premier solde négatif', async () => {
    const f = (await owner.agent.get('/company/treasury/forecast')).body;
    expect(f.opening).toBe(500_000);
    expect(f.periods).toHaveLength(13);
    expect(f.periods[0]).toMatchObject({ lateIn: 100_000 });
    expect(f.periods.reduce((s: number, p: any) => s + p.in, 0)).toBe(400_000);
    expect(f.periods.reduce((s: number, p: any) => s + p.out, 0)).toBe(900_000);
    expect(f.periods[12].closing).toBe(0);
    expect(f.beyond).toEqual({ in: 50_000, out: 0 });
    expect(f.lowest.closing).toBe(0);
    expect(f.firstNegative).toBeNull();
    expect(f.items).toHaveLength(4);
    expect(f.items.find((x: any) => x.late)).toMatchObject({ side: 'in', amount: 100_000, period: 0 });
  });

  it('retards écartés ; vue par mois sur 12 mois', async () => {
    const f = (await owner.agent.get('/company/treasury/forecast').query({ late: 'exclude' })).body;
    expect(f.excludedLate).toEqual({ in: 100_000, out: 0 });
    expect(f.periods[12].closing).toBe(-100_000);
    expect(f.firstNegative).not.toBeNull();

    const m = (await owner.agent.get('/company/treasury/forecast').query({ view: 'months' })).body;
    expect(m.periods).toHaveLength(12);
    expect(m.periods[0].from).toBe(`${day(0).slice(0, 7)}-01`);
    expect(m.beyond).toEqual({ in: 0, out: 0 });
    expect(m.periods[11].closing).toBe(50_000);
  });
});
