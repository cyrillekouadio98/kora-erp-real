import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createApp, platformUser, resetDb, signup, TIERS } from './helpers';

const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

describe('Projets et suivi du temps', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let rep: request.SuperAgentTest;
  let awa: string, koffi: string, client: string, other: string, supplier: string, cement: string, fixed: string, régie: string;

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    await owner.agent.post('/company/subscription/change').send({ planCode: 'premium', billingCycle: 'monthly' });
    const roles = (await owner.agent.get('/company/roles')).body;
    const inv = await owner.agent.post('/company/invitations').send({ email: 'awa.bamba@test.ci', roleIds: [roles.find((r: any) => r.key === 'sales_rep').id] });
    rep = request.agent(app.getHttpServer()) as unknown as request.SuperAgentTest;
    await rep.post('/invitations/accept').send({ token: new URL(inv.body.inviteUrl).searchParams.get('token'), fullName: 'Awa Bamba', password: 'MotDePasse123' });
    awa = (await owner.agent.post('/company/employees').send({ firstName: 'Awa', lastName: 'Bamba', hireDate: '2024-01-15', email: 'awa.bamba@test.ci', baseSalary: 346_660 })).body.id;
    const accounts = (await owner.agent.get(`/company/employees/${awa}/accounts`)).body;
    await owner.agent.post(`/company/employees/${awa}/invite`).send({ userId: accounts[0].userId });
    koffi = (await owner.agent.post('/company/employees').send({ firstName: 'Koffi', lastName: 'Yao', hireDate: '2024-01-15', baseSalary: 200_000 })).body.id;
    client = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'Résidence Les Cocotiers' })).body.id;
    other = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'Autre client' })).body.id;
    supplier = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'supplier', name: 'Quincaillerie du Plateau' })).body.id;
    cement = (await owner.agent.post('/company/products').send({ kind: 'good', name: 'Ciment 50 kg', salePrice: 6000, vatRate: 18 })).body.id;
    await owner.agent.post(`/company/stock/${cement}/opening`).send({ quantity: 100, unitCost: 5000 });
    const treasury = (await owner.agent.get('/company/treasury/accounts')).body;
    for (const acc of treasury) await owner.agent.patch(`/company/treasury/accounts/${acc.id}`).send({ openingDate: daysAgo(90) });
  });
  afterAll(async () => { await app.close(); });

  it("reste fermé tant que la fonctionnalité n'est pas activée", async () => {
    expect((await owner.agent.get('/company/projects')).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    for (const f of ['projects', 'expenses']) expect((await sales.agent.put(`/platform/companies/${owner.companyId}/features/${f}`).send({ enabled: true })).body).toEqual({ ok: true });
  });

  it('forfait : jalons en % du montant, facturés en brouillon un par un', async () => {
    expect((await owner.agent.post('/company/projects').send({ contactId: client, title: 'Rénovation hall', billingMode: 'fixed', vatRate: 18, startDate: daysAgo(30) })).body.error.code).toBe('fixed_amount_required');
    expect((await owner.agent.post('/company/projects').send({ contactId: client, title: 'Rénovation hall', billingMode: 'fixed', fixedAmount: 2_000_000, vatRate: 18, startDate: daysAgo(30),
      milestones: [{ label: 'Acompte', pct: 60 }, { label: 'Solde', pct: 50 }] })).body.error.code).toBe('milestones_over_100');
    const p = (await owner.agent.post('/company/projects').send({ contactId: client, title: 'Rénovation hall', billingMode: 'fixed', fixedAmount: 2_000_000, vatRate: 18, startDate: daysAgo(30),
      milestones: [{ label: 'Acompte à la commande', pct: 30 }, { label: 'Situation', pct: 40 }, { label: 'Solde', pct: 30 }] })).body;
    fixed = p.id;
    expect(p).toMatchObject({ number: 'PRJ-00001', billingMode: 'fixed', amount: 2_000_000, toInvoice: 2_000_000, revenue: 0 });
    expect(p.milestones.map((m: any) => m.amount)).toEqual([600_000, 800_000, 600_000]);

    const r = (await owner.agent.post(`/company/projects/${fixed}/milestones/${p.milestones[0].id}/invoice`)).body;
    expect(r.totalTtc).toBe(708_000);
    expect((await owner.agent.post(`/company/projects/${fixed}/milestones/${p.milestones[0].id}/invoice`)).body.error.code).toBe('milestone_invoiced');
    const inv = (await owner.agent.get(`/company/sales/documents/${r.invoiceId}`)).body;
    expect(inv.project).toMatchObject({ number: 'PRJ-00001' });
    expect(inv.lines[0]).toMatchObject({ description: 'Rénovation hall — Acompte à la commande (30 %)', unitPrice: 600_000, vatRate: 18 });
    // Un brouillon ne compte pas dans le chiffre d'affaires ; une fois émise, si.
    expect((await owner.agent.get(`/company/projects/${fixed}`)).body).toMatchObject({ revenue: 0, toInvoice: 1_400_000, invoicedPct: 30 });
    await owner.agent.post(`/company/sales/documents/${r.invoiceId}/validate`);
    expect((await owner.agent.get(`/company/projects/${fixed}`)).body).toMatchObject({ revenue: 600_000 });
    // Les jalons non facturés se remplacent ; le jalon facturé reste.
    const m = (await owner.agent.put(`/company/projects/${fixed}/milestones`).send({ milestones: [{ label: 'Situation n° 1', pct: 35 }, { label: 'Solde', pct: 35 }] })).body.milestones;
    expect(m.map((x: any) => [x.label, x.pct, !!x.invoice])).toEqual([['Acompte à la commande', 30, true], ['Situation n° 1', 35, false], ['Solde', 35, false]]);
    expect((await owner.agent.put(`/company/projects/${fixed}/milestones`).send({ milestones: [{ label: 'Solde', pct: 80 }] })).body.error.code).toBe('milestones_over_100');
    expect((await owner.agent.patch(`/company/projects/${fixed}`).send({ billingMode: 'time', hourlyRate: 10000 })).body.error.code).toBe('project_billed');
  });

  it('heures : chacun saisit les siennes, le chef de projet celles de toute l’équipe', async () => {
    régie = (await owner.agent.post('/company/projects').send({ contactId: client, title: 'Assistance informatique', billingMode: 'time', hourlyRate: 15000, vatRate: 18, startDate: daysAgo(60) })).body.id;
    // Awa (commerciale, reliée à sa fiche) saisit ses heures ; pas celles de Koffi.
    expect((await rep.get('/company/projects/options')).body.map((p: any) => p.number)).toEqual(['PRJ-00002', 'PRJ-00001']);
    expect((await rep.post('/company/projects/time').send({ projectId: régie, date: daysAgo(40), hours: 6, note: 'Installation serveur' })).status).toBe(201);
    expect((await rep.post('/company/projects/time').send({ projectId: régie, date: today(), hours: 2 })).status).toBe(201);
    expect((await rep.post('/company/projects/time').send({ projectId: régie, employeeId: koffi, date: daysAgo(40), hours: 3 })).body.error.code).toBe('own_time_only');
    expect((await rep.post('/company/projects/time').send({ projectId: régie, date: daysAgo(40), hours: 19 })).body.error.code).toBe('day_over_24');
    expect((await rep.post('/company/projects/time').send({ projectId: régie, date: daysAgo(-2), hours: 1 })).body.error.code).toBe('future_date');
    expect((await rep.post('/company/projects/time').send({ projectId: régie, date: daysAgo(70), hours: 1 })).body.error.code).toBe('before_project');
    // Le propriétaire n'est relié à aucune fiche : il saisit pour Koffi.
    expect((await owner.agent.post('/company/projects/time').send({ projectId: régie, date: daysAgo(35), hours: 3 })).body.error.code).toBe('no_employee');
    expect((await owner.agent.post('/company/projects/time').send({ projectId: régie, employeeId: koffi, date: daysAgo(35), hours: 4 })).status).toBe(201);
    expect((await owner.agent.post('/company/projects/time').send({ projectId: fixed, employeeId: koffi, date: daysAgo(10), hours: 8 })).status).toBe(201);

    const mine = (await rep.get(`/company/projects/time?from=${daysAgo(60)}&to=${today()}`)).body;
    expect(mine).toMatchObject({ me: { id: awa }, manager: false, employees: [] });
    expect((await rep.get(`/company/projects/time?scope=all&from=${daysAgo(60)}&to=${today()}`)).status).toBe(403);
    expect(mine.entries.map((e: any) => e.hours)).toEqual([2, 6]);
    expect((await owner.agent.get(`/company/projects/time?scope=all&from=${daysAgo(60)}&to=${today()}`)).body.entries).toHaveLength(4);
    // Les heures d'un projet au forfait ne sont pas facturables par défaut.
    expect((await owner.agent.get(`/company/projects/${fixed}`)).body.hours).toEqual({ total: 8, billable: 0, unbilled: 0 });
  });

  it('régie : facture des heures jusqu’à une date, regroupées par employé', async () => {
    expect((await owner.agent.get(`/company/projects/${régie}`)).body).toMatchObject({ hours: { total: 12, billable: 12, unbilled: 12 }, toInvoice: 180_000 });
    const r = (await owner.agent.post(`/company/projects/${régie}/invoice-time`).send({ through: daysAgo(1) })).body;
    expect(r.totalTtc).toBe(Math.round(10 * 15000 * 1.18));
    const inv = (await owner.agent.get(`/company/sales/documents/${r.invoiceId}`)).body;
    expect(inv.lines.map((l: any) => [l.quantity, l.unit, l.unitPrice])).toEqual([[6, 'h', 15000], [4, 'h', 15000]]);
    expect((await owner.agent.get(`/company/projects/${régie}`)).body).toMatchObject({ hours: { unbilled: 2 }, toInvoice: 30_000 });
    expect((await owner.agent.post(`/company/projects/${régie}/invoice-time`).send({ through: daysAgo(1) })).body.error.code).toBe('nothing_to_invoice');
    // Heures facturées : plus supprimables ; supprimer le brouillon les libère.
    const entries = (await rep.get(`/company/projects/time?from=${daysAgo(60)}&to=${today()}`)).body.entries;
    expect((await rep.delete(`/company/projects/time/${entries[1].id}`)).body.error.code).toBe('time_invoiced');
    expect((await owner.agent.delete(`/company/sales/documents/${r.invoiceId}`)).status).toBeLessThan(300);
    expect((await owner.agent.get(`/company/projects/${régie}`)).body.hours.unbilled).toBe(12);
    expect((await rep.delete(`/company/projects/time/${entries[0].id}`)).body).toEqual({ deleted: true });
  });

  it('coûts : heures × coût horaire, achats, notes de frais et sorties de stock ; marge réservée aux valideurs', async () => {
    // Coût horaire estimé d'après le salaire (pas de bulletin), puis saisi.
    const rates = (await owner.agent.get('/company/projects/cost-rates')).body;
    expect(rates.find((x: any) => x.employeeId === awa)).toMatchObject({ rate: 2000, source: 'salary' });
    expect((await rep.get('/company/projects/cost-rates')).status).toBe(403);
    await owner.agent.put(`/company/projects/cost-rates/${koffi}`).send({ hourlyCost: 2500 });

    const bill = (await owner.agent.post('/company/purchases/documents').send({ type: 'invoice', contactId: supplier, supplierRef: 'QP-12', issueDate: daysAgo(5),
      lines: [{ description: 'Peinture', quantity: 1, unitPrice: 150_000, vatRate: 18 }] })).body;
    await owner.agent.post(`/company/purchases/documents/${bill.id}/validate`);
    const out = (await owner.agent.post('/company/stock/documents').send({ type: 'issue', reason: 'consumption', lines: [{ productId: cement, quantity: 10 }] })).body;
    await owner.agent.post(`/company/stock/documents/${out.id}/validate`);
    const claim = (await rep.post('/company/expenses').send({ date: daysAgo(3), category: 'transport', label: 'Taxi chantier', amount: 12_000, projectId: fixed })).body;
    expect((await rep.post('/company/expenses').send({ date: daysAgo(3), category: 'transport', label: 'Taxi', amount: 5000, projectId: '00000000-0000-4000-8000-000000000000' })).status).toBe(404);

    for (const [kind, documentId] of [['purchase', bill.id], ['stock', out.id]]) {
      expect((await owner.agent.get(`/company/projects/${fixed}/attachable?kind=${kind}`)).body.map((d: any) => d.id)).toContain(documentId);
      expect((await owner.agent.post(`/company/projects/${fixed}/attach`).send({ kind, documentId })).status).toBe(200);
    }
    expect((await owner.agent.post(`/company/projects/${régie}/attach`).send({ kind: 'purchase', documentId: bill.id })).body.error.code).toBe('already_attached');
    const otherInvoice = (await owner.agent.post('/company/sales/documents').send({ type: 'invoice', contactId: other, lines: [{ description: 'X', quantity: 1, unitPrice: 1000, vatRate: 0 }] })).body.id;
    expect((await owner.agent.post(`/company/projects/${fixed}/attach`).send({ kind: 'invoice', documentId: otherInvoice })).body.error.code).toBe('other_contact');

    // Note de frais soumise : pas encore un coût ; approuvée, si.
    let v = (await owner.agent.get(`/company/projects/${fixed}`)).body;
    expect(v.costs).toEqual({ labour: 20_000, purchases: 150_000, expenses: 0, stock: 50_000, total: 220_000 });
    await owner.agent.post(`/company/expenses/${claim.id}/approve`);
    v = (await owner.agent.get(`/company/projects/${fixed}`)).body;
    expect(v.costs).toMatchObject({ expenses: 12_000, total: 232_000 });
    expect(v).toMatchObject({ revenue: 600_000, margin: 368_000, forecastMargin: 2_000_000 - 232_000 });
    expect(v.team).toEqual([expect.objectContaining({ name: 'Koffi Yao', hours: 8, rate: 2500, rateSource: 'set', cost: 20_000 })]);
    expect(v.documents.expenses[0]).toMatchObject({ number: claim.code, counted: true });

    // La commerciale voit le projet, pas ses coûts.
    const seen = (await rep.get(`/company/projects/${fixed}`)).body;
    expect(seen.costs).toBeUndefined();
    expect(seen.team[0].rate).toBeUndefined();
    expect((await rep.get('/company/projects')).body[0].margin).toBeUndefined();
    expect((await owner.agent.get('/company/projects')).body.find((p: any) => p.id === fixed)).toMatchObject({ cost: 232_000, margin: 368_000 });

    // Détacher : le coût sort du projet.
    await owner.agent.post(`/company/projects/${fixed}/detach`).send({ kind: 'stock', documentId: out.id });
    expect((await owner.agent.get(`/company/projects/${fixed}`)).body.costs.stock).toBe(0);
  });

  it('clôture : plus d’heures ni de notes de frais ; suppression réservée aux projets vides', async () => {
    expect((await owner.agent.post(`/company/projects/${régie}/close`)).body.status).toBe('closed');
    expect((await rep.post('/company/projects/time').send({ projectId: régie, date: today(), hours: 1 })).body.error.code).toBe('project_closed');
    expect((await rep.post('/company/expenses').send({ date: today(), category: 'transport', label: 'Taxi', amount: 5000, projectId: régie })).body.error.code).toBe('project_closed');
    expect((await rep.get('/company/projects/options')).body.map((p: any) => p.number)).toEqual(['PRJ-00001']);
    expect((await owner.agent.delete(`/company/projects/${régie}`)).body.error.code).toBe('project_in_use');
    const empty = (await owner.agent.post('/company/projects').send({ contactId: client, title: 'Projet vide', billingMode: 'time', hourlyRate: 1000, vatRate: 0, startDate: today() })).body.id;
    expect((await owner.agent.delete(`/company/projects/${empty}`)).body).toEqual({ deleted: true });
  });
});
