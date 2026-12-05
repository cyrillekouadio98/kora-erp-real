import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createApp, ownerClient, platformUser, resetDb, signup, TIERS } from './helpers';

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

describe('Retenue de garantie et avance de démarrage', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let rep: request.SuperAgentTest;
  let client: string, project: string, milestones: any[], advanceInvoice: string, first: string;
  const entries = async (id: string) => {
    const c = await ownerClient();
    const r = await c.query(`SELECT e.source_type, l.account_code, l.debit::float AS debit, l.credit::float AS credit FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id
      WHERE e.source_id = $1 AND l.account_code LIKE '411%' ORDER BY e.created_at, l.position`, [id]);
    await c.end();
    return r.rows;
  };
  const validate = async (id: string) => expect((await owner.agent.post(`/company/sales/documents/${id}/validate`)).body.status).toBe('issued');

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    const roles = (await owner.agent.get('/company/roles')).body;
    const inv = await owner.agent.post('/company/invitations').send({ email: 'rep@test.ci', roleIds: [roles.find((r: any) => r.key === 'sales_rep').id] });
    rep = request.agent(app.getHttpServer()) as unknown as request.SuperAgentTest;
    await rep.post('/invitations/accept').send({ token: new URL(inv.body.inviteUrl).searchParams.get('token'), fullName: 'Commercial', password: 'MotDePasse123' });
    client = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'SCI Les Cocotiers' })).body.id;
    const sales = await platformUser(app, 'sales_admin');
    await sales.agent.put(`/platform/companies/${owner.companyId}/features/projects`).send({ enabled: true });
  });
  afterAll(async () => { await app.close(); });

  it('paramètres : avance au forfait seulement, retenue de 20 % au plus', async () => {
    expect((await owner.agent.post('/company/projects').send({ contactId: client, title: 'Régie', billingMode: 'time', hourlyRate: 1000, vatRate: 18, startDate: daysAgo(10), advancePct: 10 })).body.error.code).toBe('advance_fixed_only');
    expect((await owner.agent.post('/company/projects').send({ contactId: client, title: 'X', billingMode: 'fixed', fixedAmount: 1000, vatRate: 18, startDate: daysAgo(10), retentionPct: 25 })).status).toBe(400);
    const p = (await owner.agent.post('/company/projects').send({ contactId: client, title: 'Immeuble R+3', billingMode: 'fixed', fixedAmount: 10_000_000, vatRate: 18, startDate: daysAgo(90),
      retentionPct: 5, advancePct: 20, milestones: [{ label: 'Gros œuvre', pct: 30 }, { label: 'Second œuvre', pct: 40 }, { label: 'Finitions', pct: 30 }] })).body;
    project = p.id; milestones = p.milestones;
    expect(p.retention).toMatchObject({ pct: 5, retained: 0, held: 0, receptionDate: null });
    expect(p.advance).toMatchObject({ pct: 20, amount: 2_000_000, invoice: null, recovered: 0 });
  });

  it("avance de démarrage facturée d'abord, puis remboursée au prorata sur chaque situation", async () => {
    const a = (await owner.agent.post(`/company/projects/${project}/advance-invoice`)).body;
    advanceInvoice = a.invoiceId;
    expect(a.totalTtc).toBe(2_360_000);
    expect((await owner.agent.post(`/company/projects/${project}/advance-invoice`)).body.error.code).toBe('advance_invoiced');
    expect((await owner.agent.patch(`/company/projects/${project}`).send({ advancePct: 30 })).body.error.code).toBe('advance_invoiced');
    await validate(advanceInvoice);
    // L'avance ne porte pas de retenue de garantie.
    expect((await owner.agent.get(`/company/sales/documents/${advanceInvoice}`)).body.retention).toBeNull();

    // Situation 1 : 30 % = 3 000 000 HT, moins 20 % d'avance (600 000) = 2 400 000 HT ; 2 832 000 TTC dont 5 % retenus (141 600).
    first = (await owner.agent.post(`/company/projects/${project}/milestones/${milestones[0].id}/invoice`)).body.invoiceId;
    const draft = (await owner.agent.get(`/company/sales/documents/${first}`)).body;
    expect(draft).toMatchObject({ totalHt: 2_400_000, totalTtc: 2_832_000, advanceRecovery: 600_000, retention: { pct: 5, amount: 141_600, held: 141_600, netToPay: 2_690_400 } });
    expect(draft.lines[0].description).toMatch(/Gros œuvre \(30 %\) : 3 000 000 FCFA HT, moins le remboursement de l'avance de démarrage \(600 000 FCFA HT\)/);
    await validate(first);
    const v = (await owner.agent.get(`/company/sales/documents/${first}`)).body;
    expect(v).toMatchObject({ remaining: 2_690_400, retention: { amount: 141_600, held: 141_600, releasedAt: null } });
    // Écriture : la retenue est une créance distincte en 411700.
    expect(await entries(first)).toEqual([
      { source_type: 'sales_document', account_code: '411000', debit: 2_690_400, credit: 0 },
      { source_type: 'sales_document', account_code: '411700', debit: 141_600, credit: 0 },
    ]);

    // Situations 2 et 3 : la dernière rembourse le reste de l'avance.
    const second = (await owner.agent.post(`/company/projects/${project}/milestones/${milestones[1].id}/invoice`)).body.invoiceId;
    const third = (await owner.agent.post(`/company/projects/${project}/milestones/${milestones[2].id}/invoice`)).body.invoiceId;
    expect((await owner.agent.get(`/company/sales/documents/${second}`)).body).toMatchObject({ totalHt: 3_200_000, advanceRecovery: 800_000 });
    expect((await owner.agent.get(`/company/sales/documents/${third}`)).body).toMatchObject({ totalHt: 2_400_000, advanceRecovery: 600_000 });
    // Libération impossible tant qu'une facture avec retenue est en brouillon.
    expect((await owner.agent.post(`/company/projects/${project}/release-retention`)).body.error.code).toBe('draft_with_retention');
    await validate(second); await validate(third);
    const p = (await owner.agent.get(`/company/projects/${project}`)).body;
    expect(p.revenue).toBe(10_000_000);
    expect(p.advance).toMatchObject({ amount: 2_000_000, recovered: 2_000_000, remaining: 0, invoice: { id: advanceInvoice } });
    expect(p.retention).toMatchObject({ retained: 141_600 + 188_800 + 141_600, held: 472_000 });
  });

  it("la retenue non libérée n'est ni relancée ni en retard", async () => {
    const c = await ownerClient();
    await c.query('ALTER TABLE sales_document DISABLE TRIGGER sales_document_lock');
    await c.query('UPDATE sales_document SET due_date = $2 WHERE id = $1', [first, daysAgo(40)]);
    await c.query('ALTER TABLE sales_document ENABLE TRIGGER sales_document_lock');
    await c.end();
    expect((await owner.agent.get('/company/sales/receivables')).body.invoices.find((i: any) => i.id === first)).toMatchObject({ remaining: 2_690_400 });
    // Le client paie le net : il ne reste que la retenue, pas encore exigible.
    expect((await owner.agent.post(`/company/sales/documents/${first}/payments`).send({ amount: 2_690_401, method: 'bank_transfer' })).status).toBe(400);
    expect((await owner.agent.post(`/company/sales/documents/${first}/payments`).send({ amount: 2_690_400, method: 'bank_transfer' })).status).toBeLessThan(300);
    const v = (await owner.agent.get(`/company/sales/documents/${first}`)).body;
    expect(v).toMatchObject({ status: 'partially_paid', remaining: 0 });
    expect((await owner.agent.get('/company/sales/receivables')).body.invoices.find((i: any) => i.id === first)).toBeUndefined();
    const list = (await owner.agent.get('/company/sales/documents?type=invoice')).body.find((i: any) => i.id === first);
    expect(list).toMatchObject({ remaining: 0, overdue: false, retentionHeld: 141_600 });
  });

  it('réception, libération (valideurs) : la retenue devient exigible, 411700 → 411000', async () => {
    const p = (await owner.agent.patch(`/company/projects/${project}`).send({ receptionDate: daysAgo(400) })).body;
    expect(p.retention).toMatchObject({ receptionDate: daysAgo(400), due: true });
    expect(p.retention.releaseDate.slice(0, 4)).toBe(String(Number(daysAgo(400).slice(0, 4)) + 1));
    expect((await rep.post(`/company/projects/${project}/release-retention`)).status).toBe(403);
    const r = (await owner.agent.post(`/company/projects/${project}/release-retention`)).body;
    expect(r.released).toBe(472_000);
    expect(r.project.retention).toMatchObject({ held: 0, due: false });
    expect(r.project.retention.releasedAt).not.toBeNull();
    expect((await owner.agent.post(`/company/projects/${project}/release-retention`)).body.error.code).toBe('retention_released');
    const v = (await owner.agent.get(`/company/sales/documents/${first}`)).body;
    expect(v).toMatchObject({ remaining: 141_600, retention: { held: 0 } });
    expect((await entries(first)).slice(2)).toEqual([
      { source_type: 'retention_release', account_code: '411000', debit: 141_600, credit: 0 },
      { source_type: 'retention_release', account_code: '411700', debit: 0, credit: 141_600 },
    ]);
    expect((await owner.agent.get('/company/sales/receivables')).body.invoices.find((i: any) => i.id === first)).toMatchObject({ remaining: 141_600 });
  });

  it("l'avance se facture avant la première situation", async () => {
    const p = (await owner.agent.post('/company/projects').send({ contactId: client, title: 'Clôture', billingMode: 'fixed', fixedAmount: 1_000_000, vatRate: 0, startDate: daysAgo(5),
      advancePct: 10, milestones: [{ label: 'Pose', pct: 100 }] })).body;
    await owner.agent.post(`/company/projects/${p.id}/milestones/${p.milestones[0].id}/invoice`);
    expect((await owner.agent.post(`/company/projects/${p.id}/advance-invoice`)).body.error.code).toBe('milestones_invoiced');
  });
});
