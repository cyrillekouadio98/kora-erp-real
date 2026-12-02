import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createApp, platformUser, resetDb, signup, uniqueEmail } from './helpers';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');

/** Messagerie interne : hiérarchie, conversations privées, annonces à la branche, pièces jointes, non-lus. */
describe('Messagerie interne', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let sales: Awaited<ReturnType<typeof platformUser>>;
  let awa: ReturnType<typeof request.agent>;
  let kofi: ReturnType<typeof request.agent>;
  let outsider: ReturnType<typeof request.agent>;
  const id: Record<string, string> = {};
  let fileId: string;
  let annId: string;

  /** Fiche employé avec son espace : invitation acceptée, agent connecté. */
  async function staff(firstName: string, lastName: string) {
    const e = await owner.agent.post('/company/employees').send({ firstName, lastName, hireDate: '2025-01-15', email: uniqueEmail(firstName.toLowerCase()) });
    const inv = await owner.agent.post(`/company/employees/${e.body.id}/invite`);
    const agent = request.agent(app.getHttpServer());
    await agent.post('/invitations/accept').send({ token: new URL(inv.body.inviteUrl).searchParams.get('token'), fullName: `${firstName} ${lastName}`, password: 'MotDePasse123' });
    return { id: e.body.id as string, agent };
  }

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    sales = await platformUser(app, 'sales_admin');
    await owner.agent.post('/company/subscription/change').send({ planCode: 'premium', billingCycle: 'monthly' });
    // Le propriétaire est aussi le directeur : sa fiche est rattachée à son compte.
    id.chef = (await owner.agent.post('/company/employees').send({ firstName: 'Bamba', lastName: 'Directeur', hireDate: '2024-01-01' })).body.id;
    await owner.agent.post(`/company/employees/${id.chef}/invite`).send({ userId: owner.userId });
    ({ id: id.awa, agent: awa } = await staff('Awa', 'Cheffe'));
    ({ id: id.kofi, agent: kofi } = await staff('Kofi', 'Vendeur'));
    id.left = (await owner.agent.post('/company/employees').send({ firstName: 'Ancien', lastName: 'Salarié', hireDate: '2024-01-01', endDate: '2024-06-30' })).body.id;
    // Un utilisateur sans fiche employé.
    const roles = (await owner.agent.get('/company/roles')).body;
    const inv = await owner.agent.post('/company/invitations').send({ email: uniqueEmail('caisse'), roleIds: [roles.find((r: any) => r.key === 'cashier').id] });
    outsider = request.agent(app.getHttpServer());
    await outsider.post('/invitations/accept').send({ token: new URL(inv.body.inviteUrl).searchParams.get('token'), fullName: 'Christine Caisse', password: 'MotDePasse123' });
  });
  afterAll(async () => { await app.close(); });

  it("reste fermée tant que la fonctionnalité n'est pas activée", async () => {
    expect((await awa.get('/company/messages')).body.error.code).toBe('feature_not_enabled');
    expect((await owner.agent.get('/company/messages/hierarchy')).body.error.code).toBe('feature_not_enabled');
    expect((await sales.agent.put(`/platform/companies/${owner.companyId}/features/internal_messages`).send({ enabled: true })).body).toEqual({ ok: true });
  });

  it('les RH définissent les responsables, sans boucle ni auto-désignation', async () => {
    expect((await awa.put(`/company/messages/hierarchy/${id.kofi}`).send({ managerId: id.awa })).status).toBe(403);
    expect((await owner.agent.put(`/company/messages/hierarchy/${id.awa}`).send({ managerId: id.chef })).body).toEqual({ ok: true });
    expect((await owner.agent.put(`/company/messages/hierarchy/${id.kofi}`).send({ managerId: id.awa })).body).toEqual({ ok: true });
    expect((await owner.agent.put(`/company/messages/hierarchy/${id.chef}`).send({ managerId: id.kofi })).body.error.code).toBe('hierarchy_cycle');
    expect((await owner.agent.put(`/company/messages/hierarchy/${id.chef}`).send({ managerId: id.chef })).body.error.code).toBe('self_manager');
    expect((await owner.agent.put(`/company/messages/hierarchy/${id.kofi}`).send({ managerId: id.left })).body.error.code).toBe('unknown_manager');
    const h = (await owner.agent.get('/company/messages/hierarchy')).body;
    expect(h.map((e: any) => [e.name, e.managerId])).toEqual([['Awa Cheffe', id.chef], ['Bamba Directeur', null], ['Kofi Vendeur', id.awa]]);
  });

  it('chacun voit son responsable et son équipe directe', async () => {
    const chef = (await owner.agent.get('/company/messages')).body;
    expect(chef).toMatchObject({ me: { name: 'Bamba Directeur' }, manager: null, branchSize: 2 });
    expect(chef.team.map((p: any) => p.name)).toEqual(['Awa Cheffe']);
    const a = (await awa.get('/company/messages')).body;
    expect(a.manager).toMatchObject({ name: 'Bamba Directeur', isManager: true, unread: 0 });
    expect(a.team.map((p: any) => p.name)).toEqual(['Kofi Vendeur']);
    expect((await outsider.get('/company/messages')).body).toMatchObject({ me: null, team: [] });
    expect((await outsider.get('/company/messages/unread')).body).toEqual({ messages: 0, announcements: 0, total: 0 });
  });

  it('conversation privée : envoi, non-lus, lecture, et personne d’autre ne la lit', async () => {
    expect((await awa.post(`/company/messages/with/${id.chef}`).send({ body: '  ' })).body.error.code).toBe('invalid_request');
    expect((await awa.post(`/company/messages/with/${id.chef}`).send({ body: 'Bonjour, le stock de riz est bas.' })).status).toBe(201);
    expect((await owner.agent.get('/company/messages/unread')).body).toEqual({ messages: 1, announcements: 0, total: 1 });
    expect((await owner.agent.get('/company/messages')).body.team[0]).toMatchObject({ unread: 1, lastMessage: { body: 'Bonjour, le stock de riz est bas.', mine: false } });
    const t = (await owner.agent.get(`/company/messages/with/${id.awa}`)).body;
    expect(t.messages.map((m: any) => [m.mine, m.body])).toEqual([[false, 'Bonjour, le stock de riz est bas.']]);
    expect((await owner.agent.get('/company/messages/unread')).body.total).toBe(0);
    await owner.agent.post(`/company/messages/with/${id.awa}`).send({ body: 'Merci, je commande demain.' });
    const back = (await awa.get(`/company/messages/with/${id.chef}`)).body;
    expect(back.messages.map((m: any) => m.mine)).toEqual([true, false]);
    expect(back.partnerReadAt).not.toBeNull();
    // Kofi ne parle pas au directeur (pas son responsable direct) ; le propriétaire ne lit pas le fil Awa ↔ Kofi.
    expect((await kofi.get(`/company/messages/with/${id.chef}`)).body.error.code).toBe('not_in_hierarchy');
    await kofi.post(`/company/messages/with/${id.awa}`).send({ body: 'Message privé pour Awa' });
    expect((await owner.agent.get(`/company/messages/with/${id.kofi}`)).body.error.code).toBe('not_in_hierarchy');
    expect((await outsider.get(`/company/messages/with/${id.awa}`)).body.error.code).toBe('no_employee');
    expect((await kofi.get(`/company/messages/with/${id.left}`)).status).toBe(404);
  });

  it('pièces jointes : photo ou PDF vérifiés, lus seulement par les participants', async () => {
    expect((await awa.post(`/company/messages/with/${id.chef}/files`).set('Content-Type', 'image/png').send(PDF)).body.error.code).toBe('invalid_attachment');
    expect((await awa.post(`/company/messages/with/${id.chef}/files`).set('Content-Type', 'text/plain').send('bonjour')).body.error.code).toBe('invalid_attachment');
    const r = await awa.post(`/company/messages/with/${id.chef}/files?name=ticket.png&caption=Le%20ticket`).set('Content-Type', 'image/png').send(PNG);
    expect(r.status).toBe(201);
    fileId = r.body.attachmentId;
    const t = (await owner.agent.get(`/company/messages/with/${id.awa}`)).body;
    expect(t.messages.at(-1)).toMatchObject({ body: 'Le ticket', attachments: [{ name: 'ticket.png', mime: 'image/png', size: PNG.length, url: `/company/messages/attachments/${fileId}` }] });
    const f = await owner.agent.get(`/company/messages/attachments/${fileId}`).buffer(true);
    expect(f.headers['content-type']).toBe('image/png');
    expect(Buffer.compare(f.body, PNG)).toBe(0);
    expect((await kofi.get(`/company/messages/attachments/${fileId}`)).status).toBe(404);
  });

  it('annonce du responsable à toute sa branche, avec suivi des lectures', async () => {
    expect((await kofi.post('/company/messages/announcements').send({ title: 'Test', body: 'Rien' })).body.error.code).toBe('no_team');
    const a = await owner.agent.post('/company/messages/announcements').send({ title: 'Inventaire samedi', body: 'Tout le monde à 8 h au magasin.' });
    expect(a.body.recipients).toBe(2);
    annId = a.body.id;
    expect((await awa.post(`/company/messages/announcements/${annId}/files?name=planning.pdf`).set('Content-Type', 'application/pdf').send(PDF)).body.error.code).toBe('not_author');
    const file = await owner.agent.post(`/company/messages/announcements/${annId}/files?name=planning.pdf`).set('Content-Type', 'application/pdf').send(PDF);
    expect(file.status).toBe(201);
    expect((await kofi.get('/company/messages/unread')).body).toEqual({ messages: 0, announcements: 1, total: 1 });
    const k = (await kofi.get('/company/messages/announcements')).body;
    expect(k).toMatchObject({ canPublish: false, sent: [] });
    expect(k.received[0]).toMatchObject({ title: 'Inventaire samedi', readAt: null, author: { name: 'Bamba Directeur' }, attachments: [{ name: 'planning.pdf' }] });
    expect((await kofi.get(`/company/messages/attachments/${file.body.id}`)).headers['content-type']).toBe('application/pdf');
    expect((await outsider.get(`/company/messages/attachments/${file.body.id}`)).status).toBe(403);
    expect((await kofi.post(`/company/messages/announcements/${annId}/read`)).body).toEqual({ ok: true });
    expect((await kofi.get('/company/messages/unread')).body.total).toBe(0);
    const chef = (await owner.agent.get('/company/messages/announcements')).body;
    expect(chef.canPublish).toBe(true);
    expect(chef.sent[0]).toMatchObject({ title: 'Inventaire samedi', recipients: 2, reads: 1 });
    expect((await awa.delete(`/company/messages/announcements/${annId}`)).body.error.code).toBe('not_author');
    expect((await owner.agent.delete(`/company/messages/announcements/${annId}`)).body).toEqual({ ok: true });
    expect((await awa.get('/company/messages/announcements')).body.received).toEqual([]);
    expect((await kofi.get(`/company/messages/attachments/${file.body.id}`)).status).toBe(404);
  });

  it('ne se désactive plus une fois utilisée', async () => {
    expect((await sales.agent.put(`/platform/companies/${owner.companyId}/features/internal_messages`).send({ enabled: false })).body.error.code).toBe('feature_in_use');
  });
});
