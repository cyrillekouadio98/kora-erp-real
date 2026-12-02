import { INestApplication } from '@nestjs/common';
import { createApp, ownerClient, platformUser, resetDb, signup } from './helpers';

describe('Intégrateur : entrée dans toute entreprise avec tous les droits', () => {
  let app: INestApplication;
  beforeAll(async () => { await resetDb(); app = await createApp(); });
  afterAll(async () => { await app.close(); });

  it("seul le rôle intégrateur peut entrer dans une entreprise", async () => {
    const client = await signup(app);
    const support = await platformUser(app, 'support');
    expect((await support.agent.post(`/platform/companies/${client.companyId}/enter`).send({})).status).toBe(403);
    expect((await client.agent.post(`/platform/companies/${client.companyId}/enter`).send({})).status).toBe(403);
  });

  it("l'intégrateur entre sans accord, avec tous les droits, visible et journalisé, hors quota", async () => {
    const client = await signup(app, { companyName: 'Boutique Treichville' });
    const integ = await platformUser(app, 'integrator');

    expect((await integ.agent.get('/platform/companies')).status).toBe(200);
    expect((await integ.agent.get('/platform/metrics')).status).toBe(403);
    expect((await integ.agent.get('/company/members')).status).toBe(400); // aucune entreprise active

    const r = await integ.agent.post(`/platform/companies/${client.companyId}/enter`).send({});
    expect(r.status).toBe(200);
    expect(r.body.activeCompanyId).toBe(client.companyId);

    // Tous les droits : administration des utilisateurs et des rôles, paie, comptabilité.
    const me = await integ.agent.get('/auth/me');
    expect(me.body.activeCompanyId).toBe(client.companyId);
    expect((await integ.agent.get('/company/members')).status).toBe(200);
    expect((await integ.agent.get('/company/roles')).status).toBe(200);
    expect((await integ.agent.get('/company/accounting/accounts')).status).not.toBe(403);

    // Le client le voit dans ses utilisateurs, marqué intégrateur, et l'entrée est dans son journal.
    const members = await client.agent.get('/company/members');
    const row = members.body.find((m: any) => m.isIntegrator);
    expect(row).toEqual(expect.objectContaining({ isOwner: false, status: 'active' }));
    expect(row.roles.map((x: any) => x.key)).toEqual(['owner']);
    const audit = await client.agent.get('/company/audit');
    expect(audit.body.find((a: any) => a.action === 'integrator.entered')).toEqual(expect.objectContaining({ actorId: integ.userId }));

    // Hors quota d'utilisateurs et hors du compte affiché dans la console.
    const list = await integ.agent.get('/platform/companies');
    expect(Number(list.body.find((c: any) => c.id === client.companyId).activeUsers)).toBe(1);

    // Désactivé par le client, il est réactivé à l'entrée suivante ; une seconde entrée ne duplique rien.
    await client.agent.patch(`/company/members/${row.id}`).send({ status: 'disabled' });
    expect((await integ.agent.post(`/platform/companies/${client.companyId}/enter`).send({})).status).toBe(200);
    const c = await ownerClient();
    const m = await c.query(`SELECT status, is_integrator FROM company_membership WHERE company_id = $1 AND user_id = $2`, [client.companyId, integ.userId]);
    await c.end();
    expect(m.rows).toEqual([{ status: 'active', is_integrator: true }]);
  });
});
