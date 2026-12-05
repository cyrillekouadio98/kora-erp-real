import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createApp, platformUser, resetDb, signup, TIERS } from './helpers';

const month = (offset = 0) => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 1)).toISOString().slice(0, 7); };

describe('Commissions des commerciaux', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let rep: request.SuperAgentTest;
  let awa: string, koffi: string, riceCat: string, rice: string, delivery: string, kouame: string, invAwa: string, invKoffi: string;
  const last = month(-1), current = month(0);

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    await owner.agent.post('/company/subscription/change').send({ planCode: 'premium', billingCycle: 'monthly' });
    const roles = (await owner.agent.get('/company/roles')).body;
    const inv = await owner.agent.post('/company/invitations').send({ email: 'awa.bamba@test.ci', roleIds: [roles.find((r: any) => r.key === 'sales_rep').id] });
    rep = request.agent(app.getHttpServer()) as unknown as request.SuperAgentTest;
    await rep.post('/invitations/accept').send({ token: new URL(inv.body.inviteUrl).searchParams.get('token'), fullName: 'Awa Bamba', password: 'MotDePasse123' });
    awa = (await owner.agent.post('/company/employees').send({ firstName: 'Awa', lastName: 'Bamba', hireDate: '2024-01-15', email: 'awa.bamba@test.ci', baseSalary: 250_000 })).body.id;
    const accounts = (await owner.agent.get(`/company/employees/${awa}/accounts`)).body;
    expect((await owner.agent.post(`/company/employees/${awa}/invite`).send({ userId: accounts[0].userId })).body.linked).toBe(true);
    koffi = (await owner.agent.post('/company/employees').send({ firstName: 'Koffi', lastName: 'Yao', hireDate: '2024-01-15', baseSalary: 250_000 })).body.id;

    riceCat = (await owner.agent.post('/company/product-categories').send({ name: 'Riz' })).body.id;
    rice = (await owner.agent.post('/company/products').send({ kind: 'service', name: 'Riz 25 kg', salePrice: 10000, vatRate: 0, categoryId: riceCat })).body.id;
    delivery = (await owner.agent.post('/company/products').send({ kind: 'service', name: 'Livraison', salePrice: 20000, vatRate: 0 })).body.id;
    const treasury = (await owner.agent.get('/company/treasury/accounts')).body;
    for (const acc of treasury) await owner.agent.patch(`/company/treasury/accounts/${acc.id}`).send({ openingDate: `${month(-2)}-01` });
    kouame = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'Boutique Kouamé' })).body.id;
  });
  afterAll(async () => { await app.close(); });

  it("reste fermé tant que la fonctionnalité n'est pas activée", async () => {
    expect((await owner.agent.get('/company/commissions/settings')).body.error.code).toBe('feature_not_enabled');
    expect((await owner.agent.patch(`/company/contacts/${kouame}`).send({ salespersonId: awa })).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    expect((await sales.agent.put(`/platform/companies/${owner.companyId}/features/commissions`).send({ enabled: true })).body).toEqual({ ok: true });
  });

  it('barèmes : taux général et taux par catégorie, réservés aux valideurs des ventes', async () => {
    expect((await rep.put(`/company/commissions/plans/${awa}`).send({ rate: 50 })).status).toBe(403);
    expect((await owner.agent.put(`/company/commissions/plans/${awa}`).send({ rate: 5, exceptions: [{ categoryId: riceCat, rate: 2 }, { categoryId: riceCat, rate: 3 }] })).body.error.code).toBe('duplicate_category');
    await owner.agent.put(`/company/commissions/plans/${awa}`).send({ rate: 5, exceptions: [{ categoryId: riceCat, rate: 2 }] });
    const s = (await owner.agent.put(`/company/commissions/plans/${koffi}`).send({ rate: 3 })).body;
    expect(s.plans).toEqual([
      expect.objectContaining({ name: 'Awa Bamba', rate: 5, active: true, exceptions: [{ categoryId: riceCat, rate: 2 }] }),
      expect.objectContaining({ name: 'Koffi Yao', rate: 3, exceptions: [] }),
    ]);
    expect((await rep.get('/company/commissions/salespeople')).body.map((p: any) => p.name)).toEqual(['Awa Bamba', 'Koffi Yao']);
    expect((await owner.agent.patch(`/company/contacts/${kouame}`).send({ salespersonId: awa })).body.salespersonId).toBe(awa);
  });

  it("commission sur l'encaissé du mois, au taux de la catégorie ou au taux général", async () => {
    // Facture de 120 000 (riz 100 000 à 2 %, livraison 20 000 à 5 %) : le commercial du client est repris.
    const a = await owner.agent.post('/company/sales/documents').send({ type: 'invoice', contactId: kouame, issueDate: `${last}-05`,
      lines: [{ productId: rice, description: 'Riz 25 kg', quantity: 10, unitPrice: 10000, vatRate: 0 }, { productId: delivery, description: 'Livraison', quantity: 1, unitPrice: 20000, vatRate: 0 }] });
    expect(a.body).toMatchObject({ salespersonId: awa, salespersonName: 'Awa Bamba' });
    invAwa = a.body.id;
    expect((await owner.agent.post(`/company/sales/documents/${invAwa}/validate`)).status).toBe(200);
    await owner.agent.post(`/company/sales/documents/${invAwa}/payments`).send({ amount: 60000, method: 'cash', paidOn: `${last}-20` });
    await owner.agent.post(`/company/sales/documents/${invAwa}/payments`).send({ amount: 60000, method: 'cash' });
    // Commercial choisi sur la pièce, autre que celui du client.
    invKoffi = (await owner.agent.post('/company/sales/documents').send({ type: 'invoice', contactId: kouame, issueDate: `${last}-06`, salespersonId: koffi,
      lines: [{ productId: delivery, description: 'Livraison', quantity: 2, unitPrice: 25000, vatRate: 0 }] })).body.id;
    await owner.agent.post(`/company/sales/documents/${invKoffi}/validate`);
    await owner.agent.post(`/company/sales/documents/${invKoffi}/payments`).send({ amount: 50000, method: 'cash', paidOn: `${last}-25` });

    const s = (await owner.agent.get('/company/commissions/statements').query({ period: last })).body;
    expect(s.salespeople).toEqual([
      expect.objectContaining({ name: 'Awa Bamba', collected: 60000, base: 60000, amount: 1500, invoices: 1, approved: null }),
      expect.objectContaining({ name: 'Koffi Yao', collected: 50000, base: 50000, amount: 1500, invoices: 1 }),
    ]);
    const mine = (await rep.get('/company/commissions/mine')).body;
    expect(mine.months[0]).toMatchObject({ period: current, amount: 1500, open: true });
    expect(mine.months[1]).toMatchObject({ period: last, amount: 1500, lines: [expect.objectContaining({ collected: 60000, rate: null })] });
    expect((await rep.get('/company/commissions/statements').query({ period: last })).status).toBe(403);
  });

  it('approbation : mois terminé, report dans les primes de la paie, annulation tant que la paie est en brouillon', async () => {
    expect((await owner.agent.post(`/company/commissions/statements/${awa}/${current}/approve`)).body.error.code).toBe('period_open');
    const a = await owner.agent.post(`/company/commissions/statements/${awa}/${last}/approve`);
    expect(a.body).toMatchObject({ amount: 1500, approved: { payrollPeriod: current } });
    expect((await owner.agent.post(`/company/commissions/statements/${awa}/${last}/approve`)).body.error.code).toBe('already_approved');

    const run = (await owner.agent.post('/company/payroll/runs').send({ period: current })).body;
    expect(run.payslips.find((p: any) => p.employeeId === awa).inputs.bonus).toBe(1500);
    expect(run.payslips.find((p: any) => p.employeeId === koffi).inputs.bonus).toBe(0);

    // Approuvée après la création de la paie : le bulletin en brouillon est mis à jour.
    await owner.agent.post(`/company/commissions/statements/${koffi}/${last}/approve`).send({ payrollPeriod: current });
    const slip = async (id: string) => (await owner.agent.get(`/company/payroll/runs/${run.id}`)).body.payslips.find((p: any) => p.employeeId === id).inputs.bonus;
    expect(await slip(koffi)).toBe(1500);

    // Une facture dont les encaissements sont dans un état approuvé garde son commercial.
    expect((await owner.agent.put(`/company/commissions/documents/${invKoffi}/salesperson`).send({ salespersonId: awa })).body.error.code).toBe('commission_approved');
    expect((await owner.agent.delete(`/company/commissions/statements/${koffi}/${last}`)).body.approved).toBeNull();
    expect(await slip(koffi)).toBe(0);
    expect((await owner.agent.put(`/company/commissions/documents/${invKoffi}/salesperson`).send({ salespersonId: awa })).body).toEqual({ ok: true });
    const s = (await owner.agent.get('/company/commissions/statements').query({ period: last })).body;
    expect(s.salespeople.find((p: any) => p.name === 'Awa Bamba')).toMatchObject({ amount: 1500, approved: expect.objectContaining({ payrollPeriod: current }) });
    expect(s.salespeople.find((p: any) => p.name === 'Koffi Yao')).toMatchObject({ amount: 0, approved: null });
  });
});
