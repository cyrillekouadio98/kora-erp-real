import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createApp, ownerClient, platformUser, resetDb, signup, TIERS, uniqueEmail } from './helpers';

describe('Validation des achats', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let buyer: request.SuperAgentTest, manager: request.SuperAgentTest, director: request.SuperAgentTest;
  let supplier: string;
  const roleIds: Record<string, string> = {};
  const line = (amount: number) => [{ description: 'Marchandise', quantity: 1, unitPrice: amount, vatRate: 0 }];
  const order = async (amount: number) => (await buyer.post('/company/purchases/documents').send({ type: 'order', contactId: supplier, lines: line(amount) })).body.id as string;
  const invite = async (key: string, name: string) => {
    const inv = await owner.agent.post('/company/invitations').send({ email: uniqueEmail(key), roleIds: [roleIds[key]] });
    const agent = request.agent(app.getHttpServer()) as unknown as request.SuperAgentTest;
    expect((await agent.post('/invitations/accept').send({ token: new URL(inv.body.inviteUrl).searchParams.get('token'), fullName: name, password: 'MotDePasse123' })).status).toBeLessThan(300);
    return agent;
  };

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    for (const r of (await owner.agent.get('/company/roles')).body) roleIds[r.key] = r.id;
    buyer = await invite('accountant', 'Acheteur');
    manager = await invite('finance_manager', 'Responsable');
    director = await invite('director', 'Directeur');
    supplier = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'supplier', name: 'Fournisseur Contrôlé' })).body.id;
  });
  afterAll(async () => { await app.close(); });

  it("sans la fonctionnalité, rien ne change : routes fermées et validation directe", async () => {
    expect((await owner.agent.get('/company/purchases/approvals')).body.error.code).toBe('feature_not_enabled');
    const id = await order(9_000_000);
    expect((await buyer.post(`/company/purchases/documents/${id}/validate`)).status).toBe(200);
    expect((await buyer.get(`/company/purchases/documents/${id}`)).body.approval).toBeNull();
    const sales = await platformUser(app, 'sales_admin');
    expect((await sales.agent.put(`/platform/companies/${owner.companyId}/features/purchase_approvals`).send({ enabled: true })).body).toEqual({ ok: true });
  });

  it('paliers : réservés aux administrateurs, montants distincts', async () => {
    const levels = { levels: [{ minAmount: 500_000, roleId: roleIds.finance_manager }, { minAmount: 5_000_000, roleId: roleIds.director }] };
    expect((await buyer.put('/company/purchases/approval-levels').send(levels)).status).toBe(403);
    expect((await owner.agent.put('/company/purchases/approval-levels').send({ levels: [levels.levels[0], levels.levels[0]] })).body.error.code).toBe('duplicate_level');
    const r = await owner.agent.put('/company/purchases/approval-levels').send(levels);
    expect(r.body.map((l: any) => l.roleName)).toEqual(['Responsable financier', 'Directeur / gérant']);
    expect((await owner.agent.get('/company/purchases/approval-levels')).body.roles.find((x: any) => x.id === roleIds.owner)).toBeUndefined();
    // Un rôle qui approuve un palier ne se supprime pas (ici : rôle personnalisé).
    const custom = await owner.agent.post('/company/roles').send({ name: 'Acheteur senior', permissions: ['purchases.read'] });
    await owner.agent.put('/company/purchases/approval-levels').send({ levels: [...levels.levels, { minAmount: 50_000_000, roleId: custom.body.id }] });
    expect((await owner.agent.delete(`/company/roles/${custom.body.id}`)).body.error.code).toBe('role_in_approval');
    await owner.agent.put('/company/purchases/approval-levels').send(levels);
  });

  it('sous le premier palier, le bon de commande se valide directement', async () => {
    const id = await order(300_000);
    expect((await buyer.get(`/company/purchases/documents/${id}`)).body.approval).toMatchObject({ required: false, canSubmit: false });
    expect((await buyer.post(`/company/purchases/documents/${id}/submit-approval`)).body.error.code).toBe('approval_not_required');
    expect((await buyer.post(`/company/purchases/documents/${id}/validate`)).status).toBe(200);
  });

  it('au-delà : approbation palier par palier, modification qui annule, refus motivé, puis validation', async () => {
    const id = await order(6_000_000);
    const v = await buyer.post(`/company/purchases/documents/${id}/validate`);
    expect(v.status).toBe(409);
    expect(v.body.error.code).toBe('approval_required');

    const s = await buyer.post(`/company/purchases/documents/${id}/submit-approval`).send({ comment: 'Stock de fin d\'année' });
    expect(s.body.approval).toMatchObject({ status: 'pending', next: { minAmount: 500_000, roleName: 'Responsable financier' }, canDecide: false });
    expect((await buyer.post(`/company/purchases/documents/${id}/approve`)).body.error.code).toBe('not_approver');
    expect((await director.post(`/company/purchases/documents/${id}/approve`)).body.error.code).toBe('not_approver');
    expect((await manager.get('/company/purchases/approvals')).body.find((x: any) => x.id === id)).toMatchObject({ canDecide: true, progress: { done: 0, total: 2 } });

    const a1 = await manager.post(`/company/purchases/documents/${id}/approve`).send({ comment: 'OK budget' });
    expect(a1.body.approval).toMatchObject({ status: 'pending', next: { roleName: 'Directeur / gérant' } });
    expect(a1.body.approval.levels[0]).toMatchObject({ approvedBy: 'Responsable', comment: 'OK budget' });

    // Modifier le brouillon annule les accords obtenus.
    const e = await buyer.patch(`/company/purchases/documents/${id}`).send({ lines: line(6_500_000) });
    expect(e.body.approval).toMatchObject({ status: null, canSubmit: true });
    expect(e.body.approval.levels[0].approvedBy).toBeNull();

    await buyer.post(`/company/purchases/documents/${id}/submit-approval`);
    await manager.post(`/company/purchases/documents/${id}/approve`);
    expect((await director.post(`/company/purchases/documents/${id}/reject`)).body.error.code).toBe('comment_required');
    const r = await director.post(`/company/purchases/documents/${id}/reject`).send({ comment: 'Négocier le prix' });
    expect(r.body.approval.status).toBe('rejected');
    expect((await buyer.get('/company/purchases/approvals')).body.find((x: any) => x.id === id)).toMatchObject({ status: 'rejected', mine: true, lastComment: 'Négocier le prix' });

    await buyer.post(`/company/purchases/documents/${id}/submit-approval`);
    await manager.post(`/company/purchases/documents/${id}/approve`);
    const a2 = await director.post(`/company/purchases/documents/${id}/approve`);
    expect(a2.body.approval.status).toBe('approved');
    expect((await buyer.post(`/company/purchases/documents/${id}/validate`)).body).toMatchObject({ status: 'sent' });

    // La facture issue de la commande approuvée, sans dépassement, se valide directement.
    const inv = await buyer.post(`/company/purchases/documents/${id}/convert`);
    await buyer.patch(`/company/purchases/documents/${inv.body.id}`).send({ supplierRef: 'FAC-6500' });
    expect((await buyer.post(`/company/purchases/documents/${inv.body.id}/validate`)).body).toMatchObject({ status: 'to_pay' });

    const c = await ownerClient();
    const mails = await c.query(`SELECT subject FROM email_message WHERE kind = 'purchase_approval' AND entity_id = $1`, [id]);
    await c.end();
    expect(mails.rows.map((m) => m.subject)).toEqual(expect.arrayContaining([expect.stringMatching(/^Achat à approuver/), expect.stringMatching(/^Achat refusé/), expect.stringMatching(/^Achat approuvé/)]));
  });

  it("facture saisie sans commande : le propriétaire approuve tous les paliers d'un coup", async () => {
    const d = await buyer.post('/company/purchases/documents').send({ type: 'invoice', contactId: supplier, supplierRef: 'F-77', lines: line(7_000_000) });
    expect((await buyer.post(`/company/purchases/documents/${d.body.id}/validate`)).body.error.code).toBe('approval_required');
    await buyer.post(`/company/purchases/documents/${d.body.id}/submit-approval`);
    const a = await owner.agent.post(`/company/purchases/documents/${d.body.id}/approve`);
    expect(a.body.approval.status).toBe('approved');
    expect(a.body.approval.levels.every((l: any) => l.approvedBy === 'Utilisateur Test')).toBe(true);
    expect((await buyer.post(`/company/purchases/documents/${d.body.id}/validate`)).body).toMatchObject({ status: 'to_pay' });
  });

  it("personne n'approuve son propre document", async () => {
    await owner.agent.put('/company/purchases/approval-levels').send({ levels: [{ minAmount: 500_000, roleId: roleIds.accountant }] });
    const own = await order(600_000);
    await buyer.post(`/company/purchases/documents/${own}/submit-approval`);
    expect((await buyer.post(`/company/purchases/documents/${own}/approve`)).body.error.code).toBe('own_document');
    expect((await buyer.get(`/company/purchases/documents/${own}`)).body.approval).toMatchObject({ status: 'pending', canDecide: false });
  });
});
