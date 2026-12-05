import { INestApplication } from '@nestjs/common';
import { createApp, ownerClient, platformUser, resetDb, signup, TIERS } from './helpers';

const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

describe('Tableau de bord du comptable', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let customer: string;
  // Une facture validée prend la date du jour : l'échéance est reculée en base pour simuler le retard.
  const invoice = async (issue: number, terms: number, amount: number) => {
    const d = await owner.agent.post('/company/sales/documents').send({ type: 'invoice', contactId: customer, lines: [{ description: 'Marchandise', quantity: 1, unitPrice: amount, vatRate: 0 }] });
    expect((await owner.agent.post(`/company/sales/documents/${d.body.id}/validate`)).status).toBe(200);
    const c = await ownerClient();
    await c.query('ALTER TABLE sales_document DISABLE TRIGGER sales_document_lock');
    await c.query('UPDATE sales_document SET issue_date = $2, due_date = $3 WHERE id = $1', [d.body.id, day(issue), day(issue + terms)]);
    await c.query('ALTER TABLE sales_document ENABLE TRIGGER sales_document_lock');
    await c.end();
  };

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    customer = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'Client Retard' })).body.id;
    await invoice(0, 10, 100_000);      // non échue
    await invoice(-75, 30, 200_000);    // 45 jours de retard
    await invoice(-130, 30, 300_000);   // 100 jours de retard
    const e = await owner.agent.post('/company/accounting/entries').send({ date: day(0), label: 'À classer', lines: [
      { account: '471000', label: 'À classer', debit: 5_000 }, { account: '571100', label: 'À classer', credit: 5_000 }] });
    await owner.agent.post(`/company/accounting/entries/${e.body.id}/post`);
    await owner.agent.post('/company/accounting/entries').send({ date: day(0), label: 'Brouillon', lines: [
      { account: '622200', label: 'Loyer', debit: 10 }, { account: '571100', label: 'Loyer', credit: 10 }] });
  });
  afterAll(async () => { await app.close(); });

  it("reste fermé tant que la fonctionnalité n'est pas activée", async () => {
    expect((await owner.agent.get('/company/accounting/dashboard')).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    await sales.agent.put(`/platform/companies/${owner.companyId}/features/accountant_dashboard`).send({ enabled: true });
  });

  it('chiffres clés, travaux en attente, balance âgée', async () => {
    const d = (await owner.agent.get('/company/accounting/dashboard')).body;
    expect(d.kpis).toMatchObject({ receivables: 600_000, cash: -5_000 });
    const todo = (k: string) => d.todos.find((x: any) => x.key === k);
    expect(todo('drafts')).toMatchObject({ severity: 'warning', count: 1, tab: 'entries' });
    expect(todo('suspense')).toMatchObject({ severity: 'warning', count: 1, amount: 5_000, detail: '471000' });
    expect(todo('tax')).toMatchObject({ severity: 'info', tab: 'vat' });
    const rank: Record<string, number> = { critical: 0, warning: 1, info: 2, ok: 3 };
    expect(d.todos.map((x: any) => rank[x.severity])).toEqual([...d.todos.map((x: any) => rank[x.severity])].sort());

    const c = d.aging.customers;
    expect(c.buckets.map((b: any) => [b.key, b.amount])).toEqual([['current', 100_000], ['d30', 0], ['d60', 200_000], ['d90', 0], ['older', 300_000]]);
    expect(c).toMatchObject({ total: 600_000, overdue: 500_000, invoices: 3 });
    expect(c.top).toEqual([expect.objectContaining({ name: 'Client Retard', overdue: 500_000, total: 600_000, oldest: 100 })]);
    expect(d.aging.suppliers).toMatchObject({ total: 0, top: [] });
    const j = d.journals.customers;
    expect(j).toMatchObject({ unpaid: { count: 3, amount: 600_000 }, late: { count: 2, amount: 500_000 } });
    expect(j.weeks.map((w: any) => w.key)).toEqual(['overdue', 'last', 'this', 'next', 'after', 'later']);
    expect(j.weeks[0]).toMatchObject({ amount: 500_000, count: 2, from: null });
    expect(j.weeks.reduce((s: number, w: any) => s + w.amount, 0)).toBe(600_000);
    expect(d.journals.suppliers.unpaid).toEqual({ count: 0, amount: 0 });
    expect(d.accounts.length).toBeGreaterThan(0);
    expect(d.accounts[0].series).toHaveLength(12);
    expect(d.accounts[0].series[11]).toEqual({ date: day(0), balance: d.accounts[0].balance });
    expect(d.months).toHaveLength(6);
    expect(d.months[5].month).toBe(day(0).slice(0, 7));
  });
});
