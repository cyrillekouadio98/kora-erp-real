import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createApp, platformUser, resetDb, signup, uniqueEmail } from './helpers';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');

/** Messagerie interne : directs entre tous les employés, groupes, canaux, annonces, pièces jointes, non-lus. */
describe('Messagerie interne', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let sales: Awaited<ReturnType<typeof platformUser>>;
  let awa: ReturnType<typeof request.agent>;
  let kofi: ReturnType<typeof request.agent>;
  let marie: ReturnType<typeof request.agent>;
  let outsider: ReturnType<typeof request.agent>;
  const id: Record<string, string> = {};
  const conv: Record<string, string> = {};

  /** Fiche employé avec son espace : invitation acceptée, agent connecté. */
  async function staff(firstName: string, lastName: string, department: string) {
    const e = await owner.agent.post('/company/employees').send({ firstName, lastName, department, hireDate: '2025-01-15', email: uniqueEmail(firstName.toLowerCase()) });
    const inv = await owner.agent.post(`/company/employees/${e.body.id}/invite`);
    const agent = request.agent(app.getHttpServer());
    await agent.post('/invitations/accept').send({ token: new URL(inv.body.inviteUrl).searchParams.get('token'), fullName: `${firstName} ${lastName}`, password: 'MotDePasse123' });
    return { id: e.body.id as string, agent };
  }
  const list = async (a: ReturnType<typeof request.agent>) => (await a.get('/company/messages')).body.conversations as any[];
  const titles = async (a: ReturnType<typeof request.agent>) => (await list(a)).map((c) => c.title).sort();

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    sales = await platformUser(app, 'sales_admin');
    await owner.agent.post('/company/subscription/change').send({ planCode: 'premium', billingCycle: 'monthly' });
    // Le propriétaire est aussi le directeur : sa fiche est rattachée à son compte.
    id.chef = (await owner.agent.post('/company/employees').send({ firstName: 'Bamba', lastName: 'Directeur', department: 'Direction', hireDate: '2024-01-01' })).body.id;
    await owner.agent.post(`/company/employees/${id.chef}/invite`).send({ userId: owner.userId });
    ({ id: id.awa, agent: awa } = await staff('Awa', 'Cheffe', 'Magasin'));
    ({ id: id.kofi, agent: kofi } = await staff('Kofi', 'Vendeur', 'Magasin'));
    ({ id: id.marie, agent: marie } = await staff('Marie', 'Caissière', 'Caisse'));
    id.paul = (await owner.agent.post('/company/employees').send({ firstName: 'Paul', lastName: 'Sans Compte', department: 'Magasin', hireDate: '2025-01-01' })).body.id;
    id.left = (await owner.agent.post('/company/employees').send({ firstName: 'Ancien', lastName: 'Salarié', hireDate: '2024-01-01', endDate: '2024-06-30' })).body.id;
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
    for (const [e, m] of [[id.awa, id.chef], [id.kofi, id.awa], [id.marie, id.chef]]) expect((await owner.agent.put(`/company/messages/hierarchy/${e}`).send({ managerId: m })).body).toEqual({ ok: true });
    expect((await owner.agent.put(`/company/messages/hierarchy/${id.chef}`).send({ managerId: id.kofi })).body.error.code).toBe('hierarchy_cycle');
    expect((await owner.agent.put(`/company/messages/hierarchy/${id.chef}`).send({ managerId: id.chef })).body.error.code).toBe('self_manager');
    expect((await owner.agent.put(`/company/messages/hierarchy/${id.kofi}`).send({ managerId: id.left })).body.error.code).toBe('unknown_manager');
  });

  it("l'annuaire liste tous les employés actifs qui ont un espace Kora", async () => {
    const d = (await kofi.get('/company/messages/directory')).body;
    expect(d.map((e: any) => e.name)).toEqual(['Awa Cheffe', 'Bamba Directeur', 'Marie Caissière']);
    expect(d.find((e: any) => e.name === 'Awa Cheffe')).toMatchObject({ isMyManager: true, department: 'Magasin' });
    expect((await outsider.get('/company/messages')).body).toMatchObject({ me: null, conversations: [] });
    expect((await outsider.get('/company/messages/unread')).body).toEqual({ messages: 0, announcements: 0, total: 0 });
    expect((await outsider.get('/company/messages/directory')).body.error.code).toBe('no_employee');
  });

  it('message direct entre deux employés quelconques, lu par eux seuls', async () => {
    expect((await kofi.post('/company/messages/direct').send({ employeeId: id.kofi })).body.error.code).toBe('self_direct');
    expect((await kofi.post('/company/messages/direct').send({ employeeId: id.paul })).body.error.code).toBe('unreachable');
    conv.direct = (await kofi.post('/company/messages/direct').send({ employeeId: id.marie })).body.id;
    expect((await marie.post('/company/messages/direct').send({ employeeId: id.kofi })).body.id).toBe(conv.direct);
    expect((await kofi.post(`/company/messages/conversations/${conv.direct}/messages`).send({ body: '  ' })).body.error.code).toBe('invalid_request');
    expect((await kofi.post(`/company/messages/conversations/${conv.direct}/messages`).send({ body: 'Marie, tu as la monnaie pour la caisse 2 ?' })).status).toBe(201);
    expect((await marie.get('/company/messages/unread')).body).toEqual({ messages: 1, announcements: 0, total: 1 });
    expect((await list(marie))[0]).toMatchObject({ kind: 'direct', title: 'Kofi Vendeur', unread: 1, lastMessage: { body: 'Marie, tu as la monnaie pour la caisse 2 ?', mine: false } });
    const t = (await marie.get(`/company/messages/conversations/${conv.direct}`)).body;
    expect(t.conversation).toMatchObject({ kind: 'direct', title: 'Kofi Vendeur', canManage: false });
    expect(t.messages.map((m: any) => [m.mine, m.author.name, m.body])).toEqual([[false, 'Kofi Vendeur', 'Marie, tu as la monnaie pour la caisse 2 ?']]);
    expect((await marie.get('/company/messages/unread')).body.total).toBe(0);
    expect((await kofi.get(`/company/messages/conversations/${conv.direct}`)).body.partnerReadAt).not.toBeNull();
    // Ni le propriétaire ni la responsable de Kofi ne lisent ce fil.
    expect((await owner.agent.get(`/company/messages/conversations/${conv.direct}`)).status).toBe(404);
    expect((await awa.post(`/company/messages/conversations/${conv.direct}/messages`).send({ body: 'intrusion' })).status).toBe(404);
  });

  it("groupe créé par un employé, qui l'administre", async () => {
    expect((await kofi.post('/company/messages/groups').send({ title: 'Inventaire', memberIds: [id.paul] })).body.error.code).toBe('unreachable');
    conv.group = (await kofi.post('/company/messages/groups').send({ title: 'Inventaire', memberIds: [id.marie, id.awa] })).body.id;
    let g = (await marie.get(`/company/messages/conversations/${conv.group}`)).body.conversation;
    expect(g).toMatchObject({ kind: 'group', title: 'Inventaire', canManage: false, subtitle: '3 membres' });
    expect(g.members.map((m: any) => [m.name, m.role])).toEqual([['Awa Cheffe', 'member'], ['Kofi Vendeur', 'admin'], ['Marie Caissière', 'member']]);
    expect((await marie.patch(`/company/messages/conversations/${conv.group}`).send({ title: 'Pirate' })).body.error.code).toBe('not_group_admin');
    expect((await kofi.patch(`/company/messages/conversations/${conv.group}`).send({ title: 'Inventaire décembre' })).body).toEqual({ ok: true });
    expect((await marie.delete(`/company/messages/conversations/${conv.group}/members/${id.awa}`)).body.error.code).toBe('not_group_admin');
    expect((await kofi.delete(`/company/messages/conversations/${conv.group}/members/${id.awa}`)).body).toEqual({ ok: true });
    expect((await awa.get(`/company/messages/conversations/${conv.group}`)).status).toBe(404);
    expect((await kofi.post(`/company/messages/conversations/${conv.group}/members`).send({ employeeIds: [id.awa] })).body).toEqual({ ok: true });
    expect((await awa.get(`/company/messages/conversations/${conv.group}`)).status).toBe(200);
    // L'administrateur part : le membre le plus ancien prend la main.
    expect((await kofi.delete(`/company/messages/conversations/${conv.group}/members/${id.kofi}`)).body).toEqual({ ok: true });
    g = (await marie.get(`/company/messages/conversations/${conv.group}`)).body.conversation;
    expect(g.members.map((m: any) => [m.name, m.role])).toEqual([['Awa Cheffe', 'member'], ['Marie Caissière', 'admin']]);
    expect((await kofi.get(`/company/messages/conversations/${conv.group}`)).status).toBe(404);
  });

  it("canaux : toute l'entreprise et par service (RH), par équipe (automatique)", async () => {
    expect((await awa.post('/company/messages/channels').send({ scope: 'company' })).status).toBe(403);
    conv.company = (await owner.agent.post('/company/messages/channels').send({ scope: 'company' })).body.id;
    expect((await owner.agent.post('/company/messages/channels').send({ scope: 'company' })).body.error.code).toBe('channel_exists');
    expect((await owner.agent.post('/company/messages/channels').send({ scope: 'department', department: 'Logistique' })).body.error.code).toBe('unknown_department');
    conv.magasin = (await owner.agent.post('/company/messages/channels').send({ scope: 'department', department: 'magasin' })).body.id;
    expect((await owner.agent.get('/company/messages')).body).toMatchObject({ canAdmin: true, departments: ['Caisse', 'Direction', 'Magasin'] });
    expect(await titles(kofi)).toEqual(['Magasin', 'Marie Caissière', "Toute l'entreprise", 'Équipe de Awa Cheffe', 'Équipe de Bamba Directeur']);
    expect(await titles(marie)).toEqual(['Inventaire décembre', 'Kofi Vendeur', "Toute l'entreprise", 'Équipe de Bamba Directeur']);
    // L'historique d'un canal n'est pas « non lu » pour qui y arrive ; les nouveaux messages le sont.
    expect((await kofi.post(`/company/messages/conversations/${conv.magasin}/messages`).send({ body: 'Livraison de riz à 14 h' })).status).toBe(201);
    expect((await list(awa)).find((c) => c.id === conv.magasin)).toMatchObject({ unread: 1, lastMessage: { author: 'Kofi' } });
    expect((await marie.get(`/company/messages/conversations/${conv.magasin}`)).status).toBe(404);
    // Mutation au magasin : le canal du service s'ouvre, sans l'ancien message compté comme non lu.
    await owner.agent.patch(`/company/employees/${id.marie}`).send({ department: 'Magasin' });
    expect((await list(marie)).find((c) => c.id === conv.magasin)).toMatchObject({ unread: 0 });
    expect((await marie.get(`/company/messages/conversations/${conv.magasin}`)).body.messages.map((m: any) => m.body)).toEqual(['Livraison de riz à 14 h']);
    const team = (await list(owner.agent)).find((c) => c.scope === 'team')!;
    expect(team).toMatchObject({ title: 'Équipe de Bamba Directeur', subtitle: 'Mon équipe' });
    expect((await owner.agent.patch(`/company/messages/conversations/${team.id}`).send({ title: 'X' })).body.error.code).toBe('team_channel');
    expect((await awa.patch(`/company/messages/conversations/${conv.company}`).send({ title: 'X' })).status).toBe(403);
    expect((await owner.agent.patch(`/company/messages/conversations/${conv.company}`).send({ title: 'Tout Kora Test' })).body).toEqual({ ok: true });
  });

  it('pièces jointes : photo ou PDF vérifiés, lus seulement par les membres', async () => {
    expect((await kofi.post(`/company/messages/conversations/${conv.direct}/files`).set('Content-Type', 'image/png').send(PDF)).body.error.code).toBe('invalid_attachment');
    expect((await kofi.post(`/company/messages/conversations/${conv.direct}/files`).set('Content-Type', 'text/plain').send('bonjour')).body.error.code).toBe('invalid_attachment');
    const r = await kofi.post(`/company/messages/conversations/${conv.direct}/files?name=ticket.png&caption=Le%20ticket`).set('Content-Type', 'image/png').send(PNG);
    expect(r.status).toBe(201);
    const t = (await marie.get(`/company/messages/conversations/${conv.direct}`)).body;
    expect(t.messages.at(-1)).toMatchObject({ body: 'Le ticket', attachments: [{ name: 'ticket.png', mime: 'image/png', size: PNG.length, url: `/company/messages/attachments/${r.body.attachmentId}` }] });
    const f = await marie.get(`/company/messages/attachments/${r.body.attachmentId}`).buffer(true);
    expect(f.headers['content-type']).toBe('image/png');
    expect(Buffer.compare(f.body, PNG)).toBe(0);
    expect((await awa.get(`/company/messages/attachments/${r.body.attachmentId}`)).status).toBe(404);
    expect((await owner.agent.get(`/company/messages/attachments/${r.body.attachmentId}`)).status).toBe(404);
  });

  it('annonce du responsable à toute sa branche, avec suivi des lectures', async () => {
    expect((await kofi.post('/company/messages/announcements').send({ title: 'Test', body: 'Rien' })).body.error.code).toBe('no_team');
    const a = await owner.agent.post('/company/messages/announcements').send({ title: 'Inventaire samedi', body: 'Tout le monde à 8 h au magasin.' });
    expect(a.body.recipients).toBe(3);
    const annId = a.body.id;
    expect((await awa.post(`/company/messages/announcements/${annId}/files?name=planning.pdf`).set('Content-Type', 'application/pdf').send(PDF)).body.error.code).toBe('not_author');
    const file = await owner.agent.post(`/company/messages/announcements/${annId}/files?name=planning.pdf`).set('Content-Type', 'application/pdf').send(PDF);
    expect(file.status).toBe(201);
    expect((await kofi.get('/company/messages/unread')).body.announcements).toBe(1);
    const k = (await kofi.get('/company/messages/announcements')).body;
    expect(k.received[0]).toMatchObject({ title: 'Inventaire samedi', readAt: null, author: { name: 'Bamba Directeur' }, attachments: [{ name: 'planning.pdf' }] });
    expect((await kofi.get(`/company/messages/attachments/${file.body.id}`)).headers['content-type']).toBe('application/pdf');
    expect((await outsider.get(`/company/messages/attachments/${file.body.id}`)).status).toBe(403);
    expect((await kofi.post(`/company/messages/announcements/${annId}/read`)).body).toEqual({ ok: true });
    expect((await kofi.get('/company/messages/unread')).body.announcements).toBe(0);
    expect((await owner.agent.get('/company/messages/announcements')).body.sent[0]).toMatchObject({ recipients: 3, reads: 1 });
    expect((await awa.delete(`/company/messages/announcements/${annId}`)).body.error.code).toBe('not_author');
    expect((await owner.agent.delete(`/company/messages/announcements/${annId}`)).body).toEqual({ ok: true });
    expect((await awa.get('/company/messages/announcements')).body.received).toEqual([]);
  });

  it('les RH retirent un canal de service ; il disparaît pour tous', async () => {
    expect((await awa.delete(`/company/messages/conversations/${conv.magasin}`)).status).toBe(403);
    expect((await owner.agent.delete(`/company/messages/conversations/${conv.magasin}`)).body).toEqual({ ok: true });
    expect((await list(kofi)).some((c) => c.id === conv.magasin)).toBe(false);
  });

  it('ne se désactive plus une fois utilisée', async () => {
    expect((await sales.agent.put(`/platform/companies/${owner.companyId}/features/internal_messages`).send({ enabled: false })).body.error.code).toBe('feature_in_use');
  });
});
