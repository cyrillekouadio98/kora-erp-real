import { INestApplication } from '@nestjs/common';
import { addMonths, ContractsService, period } from '../src/modules/sales/contracts.service';
import { createApp, platformUser, resetDb, signup, TIERS } from './helpers';

const today = () => new Date().toISOString().slice(0, 10);
const firstOfMonth = (offset: number) => addMonths(`${today().slice(0, 7)}-01`, offset);
const dayBefore = (d: string) => new Date(Date.parse(d) - 86_400_000).toISOString().slice(0, 10);

describe('Contrats et abonnements clients', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let client: string, maintenance: string, monthly: string;
  const line = (unitPrice: number) => [{ productId: maintenance, description: 'Maintenance du parc informatique', quantity: 1, unitPrice, vatRate: 18 }];

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    client = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'Clinique Les Palmiers' })).body.id;
    maintenance = (await owner.agent.post('/company/products').send({ kind: 'service', name: 'Maintenance', salePrice: 50000, vatRate: 18, unit: 'mois' })).body.id;
  });
  afterAll(async () => { await app.close(); });

  it('calcule les périodes en gardant le jour de départ', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2026-01-31', 2)).toBe('2026-03-31');
    expect(period({ start_date: '2026-01-15', end_date: null, periodicity: 'quarterly' }, 1)).toEqual({ start: '2026-04-15', end: '2026-07-14' });
    expect(period({ start_date: '2026-01-01', end_date: '2026-05-20', periodicity: 'quarterly' }, 1)).toEqual({ start: '2026-04-01', end: '2026-05-20' });
  });

  it("reste fermé tant que la fonctionnalité n'est pas activée", async () => {
    expect((await owner.agent.get('/company/contracts')).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    expect((await sales.agent.put(`/platform/companies/${owner.companyId}/features/contracts`).send({ enabled: true })).body).toEqual({ ok: true });
  });

  it('prépare en brouillon chaque période arrivée, une seule fois', async () => {
    const c = await owner.agent.post('/company/contracts').send({ contactId: client, title: 'Maintenance informatique', periodicity: 'monthly', startDate: firstOfMonth(-2), lines: line(50000) });
    expect(c.status).toBe(201);
    monthly = c.body.id;
    expect(c.body).toMatchObject({ number: 'CTR-00001', totalHt: 50000, totalTtc: 59000, nextDate: firstOfMonth(-2), status: 'active' });
    expect((await owner.agent.get('/company/contracts')).body[0]).toMatchObject({ due: true, drafts: 0 });

    const r = await owner.agent.post('/company/contracts/run');
    expect(r.body.created).toBe(3);
    expect((await owner.agent.post('/company/contracts/run')).body.created).toBe(0);
    const v = (await owner.agent.get(`/company/contracts/${monthly}`)).body;
    expect(v).toMatchObject({ periodsBilled: 3, nextDate: firstOfMonth(1) });
    expect(v.invoices.map((i: any) => i.periodStart)).toEqual([firstOfMonth(0), firstOfMonth(-1), firstOfMonth(-2)]);
    expect(v.invoices[2]).toMatchObject({ status: 'draft', periodEnd: dayBefore(firstOfMonth(-1)), totalTtc: 59000 });

    const inv = (await owner.agent.get(`/company/sales/documents/${v.invoices[0].id}`)).body;
    expect(inv.contract).toMatchObject({ number: 'CTR-00001', periodStart: firstOfMonth(0) });
    expect(inv.notes).toMatch(/^Période du .* — Maintenance informatique \(contrat CTR-00001, mensuel\)\.$/);
    expect(inv.lines[0]).toMatchObject({ description: 'Maintenance du parc informatique', unitPrice: 50000, unit: 'mois' });
    expect((await owner.agent.get('/company/contracts/drafts')).body).toHaveLength(3);

    // Émettre une facture, supprimer un brouillon : la période supprimée n'est pas refaite.
    expect((await owner.agent.post(`/company/sales/documents/${v.invoices[2].id}/validate`)).body.status).toBe('issued');
    expect((await owner.agent.delete(`/company/sales/documents/${v.invoices[1].id}`)).status).toBeLessThan(300);
    expect((await owner.agent.post('/company/contracts/run')).body.created).toBe(0);
    expect((await owner.agent.get('/company/contracts/drafts')).body).toHaveLength(1);
  });

  it('modification, suspension, reprise et fin de contrat', async () => {
    expect((await owner.agent.patch(`/company/contracts/${monthly}`).send({ periodicity: 'yearly' })).body.error.code).toBe('contract_billed');
    expect((await owner.agent.patch(`/company/contracts/${monthly}`).send({ lines: line(60000) })).body.totalHt).toBe(60000);
    expect((await owner.agent.post(`/company/contracts/${monthly}/end`).send({ endDate: firstOfMonth(-1) })).body.error.code).toBe('end_before_billed');

    const q = (await owner.agent.post('/company/contracts').send({ contactId: client, title: 'Location photocopieur', periodicity: 'quarterly', startDate: today(), endDate: addMonths(today(), 4), lines: line(30000) })).body;
    expect((await owner.agent.post(`/company/contracts/${q.id}/run`)).body.created).toBe(1);
    expect((await owner.agent.post(`/company/contracts/${q.id}/suspend`)).body.status).toBe('suspended');
    const resumed = (await owner.agent.post(`/company/contracts/${q.id}/resume`)).body;
    expect(resumed).toMatchObject({ status: 'active', nextDate: addMonths(today(), 3) });
    const ended = (await owner.agent.post(`/company/contracts/${q.id}/end`).send({ endDate: dayBefore(addMonths(today(), 3)) })).body;
    expect(ended).toMatchObject({ status: 'ended', nextDate: null });
    expect((await owner.agent.post(`/company/contracts/${q.id}/resume`)).body.error.code).toBe('contract_ended');
  });

  it('tournée quotidienne : brouillons préparés sans utilisateur connecté', async () => {
    const y = (await owner.agent.post('/company/contracts').send({ contactId: client, title: 'Licence annuelle', periodicity: 'yearly', startDate: today(), lines: line(120000) })).body;
    const r = await app.get(ContractsService).runAll();
    expect(r.created).toBeGreaterThanOrEqual(1);
    const v = (await owner.agent.get(`/company/contracts/${y.id}`)).body;
    expect(v).toMatchObject({ periodsBilled: 1, nextDate: addMonths(today(), 12) });
    expect(v.invoices[0]).toMatchObject({ status: 'draft', periodStart: today(), periodEnd: dayBefore(addMonths(today(), 12)) });
  });
});
