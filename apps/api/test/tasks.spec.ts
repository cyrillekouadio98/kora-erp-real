import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createApp, platformUser, resetDb, signup, uniqueEmail } from './helpers';

describe('Tâches (To-do)', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let cashier: ReturnType<typeof request.agent>;
  let cashierId: string;
  let other: ReturnType<typeof request.agent>;

  async function invite(role: string, name: string) {
    const roles = (await owner.agent.get('/company/roles')).body;
    const inv = await owner.agent.post('/company/invitations').send({ email: uniqueEmail(role), roleIds: [roles.find((r: any) => r.key === role).id] });
    const agent = request.agent(app.getHttpServer());
    const r = await agent.post('/invitations/accept').send({ token: new URL(inv.body.inviteUrl).searchParams.get('token'), fullName: name, password: 'MotDePasse123' });
    return { agent, userId: (await agent.get('/auth/me')).body.user.id as string, ok: r.status };
  }

  beforeAll(async () => {
    await resetDb(); app = await createApp();
    owner = await signup(app, { companyName: 'Boutique Plateau' });
    ({ agent: cashier, userId: cashierId } = await invite('cashier', 'Marie Caisse'));
    ({ agent: other } = await invite('storekeeper', 'Koffi Magasin'));
  });
  afterAll(async () => { await app.close(); });

  it("reste fermé tant que la fonctionnalité n'est pas activée", async () => {
    expect((await owner.agent.get('/company/tasks')).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    expect((await sales.agent.put(`/platform/companies/${owner.companyId}/features/todo`).send({ enabled: true })).body).toEqual({ ok: true });
    expect((await owner.agent.get('/company/tasks')).status).toBe(200);
  });

  it("une tâche personnelle, puis une tâche confiée : visibilité, droits, sous-tâches, commentaires", async () => {
    const own = await owner.agent.post('/company/tasks').send({ title: 'Appeler le comptable', priority: 'high', dueDate: '2020-01-01' });
    expect(own.status).toBe(201);
    expect(own.body).toEqual(expect.objectContaining({ mine: true, owner: true, overdue: true, priority: 'high' }));

    const people = (await cashier.get('/company/tasks/people')).body;
    expect(people.map((p: any) => p.name)).toEqual(expect.arrayContaining(['Marie Caisse', 'Koffi Magasin']));

    const t = await owner.agent.post('/company/tasks').send({ title: 'Inventaire du rayon boissons', assigneeId: cashierId, dueDate: new Date().toISOString().slice(0, 10), items: ['Compter', 'Saisir les écarts'] });
    expect(t.status).toBe(201);
    expect(t.body.checklist).toHaveLength(2);

    // Listes : confiée chez le créateur, à faire chez la caissière ; invisible pour un tiers.
    expect((await owner.agent.get('/company/tasks?view=delegated')).body.map((x: any) => x.id)).toEqual([t.body.id]);
    expect((await owner.agent.get('/company/tasks')).body.map((x: any) => x.id)).toEqual([own.body.id]);
    expect((await cashier.get('/company/tasks')).body.map((x: any) => x.id)).toEqual([t.body.id]);
    expect((await other.get(`/company/tasks/${t.body.id}`)).status).toBe(404);
    expect((await other.patch(`/company/tasks/${t.body.id}`).send({ done: true })).status).toBe(404);

    // Rappel sur l'accueil de la caissière.
    const pulse = await cashier.get('/company/dashboard/pulse');
    expect(pulse.body.alerts.find((a: any) => a.kind === 'tasks_today')).toEqual(expect.objectContaining({ count: 1, href: '/app/taches' }));

    // La personne chargée coche les sous-tâches et commente, mais ne modifie ni ne supprime la tâche.
    expect((await cashier.patch(`/company/tasks/${t.body.id}`).send({ title: 'Autre chose' })).body.error.code).toBe('not_task_owner');
    expect((await cashier.delete(`/company/tasks/${t.body.id}`)).body.error.code).toBe('not_task_owner');
    const item = t.body.checklist[0].id;
    expect((await cashier.patch(`/company/tasks/${t.body.id}/items/${item}`).send({ done: true })).body.itemsDone).toBe(1);
    const c = await cashier.post(`/company/tasks/${t.body.id}/comments`).send({ body: 'Il manque deux cartons de jus.' });
    expect(c.body.thread[0]).toEqual(expect.objectContaining({ body: 'Il manque deux cartons de jus.', mine: true, author: expect.objectContaining({ name: 'Marie Caisse' }) }));
    expect((await owner.agent.get(`/company/tasks/${t.body.id}`)).body.thread[0].mine).toBe(false);

    // Terminée par la caissière : elle passe dans « Terminées » des deux côtés.
    expect((await cashier.patch(`/company/tasks/${t.body.id}`).send({ done: true })).body.done).toBe(true);
    expect((await cashier.get('/company/tasks')).body).toEqual([]);
    expect((await owner.agent.get('/company/tasks?view=done')).body.map((x: any) => x.id)).toEqual([t.body.id]);

    // Le créateur peut réattribuer et supprimer ; on ne confie pas à quelqu'un hors de l'entreprise.
    expect((await owner.agent.patch(`/company/tasks/${own.body.id}`).send({ assigneeId: '00000000-0000-4000-8000-000000000000' })).body.error.code).toBe('invalid_assignee');
    expect((await owner.agent.delete(`/company/tasks/${own.body.id}`)).status).toBe(200);
    expect((await owner.agent.get(`/company/tasks/${own.body.id}`)).status).toBe(404);
  });

  it("une autre entreprise ne voit pas les tâches et ne peut pas en confier hors de chez elle", async () => {
    const b = await signup(app, { companyName: 'Autre Société' });
    const sales = await platformUser(app, 'sales_admin');
    await sales.agent.put(`/platform/companies/${b.companyId}/features/todo`).send({ enabled: true });
    const t = (await owner.agent.post('/company/tasks').send({ title: 'Secret' })).body;
    expect((await b.agent.get(`/company/tasks/${t.id}`)).status).toBe(404);
    expect((await b.agent.post('/company/tasks').send({ title: 'Test', assigneeId: cashierId })).body.error.code).toBe('invalid_assignee');
    expect((await b.agent.get('/company/tasks/people')).body.map((p: any) => p.id)).not.toContain(cashierId);
  });
});
