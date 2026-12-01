import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { createApp, resetDb, signup, TIERS, uniqueEmail } from './helpers';

describe('Pouls du jour (écran d’accueil)', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    await owner.agent.post('/company/subscription/change').send({ planCode: 'premium', billingCycle: 'monthly' });
  });
  afterAll(async () => { await app.close(); });

  it('additionne les factures validées et les tickets de caisse du jour, heure par heure', async () => {
    const customer = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'Client du jour' })).body.id;
    const inv = (await owner.agent.post('/company/sales/documents').send({ type: 'invoice', contactId: customer, lines: [{ description: 'Prestation', quantity: 1, unitPrice: 10000, vatRate: 18 }] })).body;
    await owner.agent.post(`/company/sales/documents/${inv.id}/validate`);
    const p = (await owner.agent.post('/company/products/quick').send({ id: randomUUID(), name: 'Jus', priceTtc: 1000, trackStock: false })).body;
    const config = (await owner.agent.post('/company/pos/configs').send({ name: 'Caisse 1' })).body.id;
    const kit = (await owner.agent.post(`/company/pos/configs/${config}/sessions`).send({ openingFloat: 0 })).body;
    const cash = kit.methods.find((m: any) => m.type === 'cash').id;
    await owner.agent.post(`/company/pos/sessions/${kit.session.id}/orders`).send({ clientUuid: randomUUID(), lines: [{ productId: p.id, quantity: 3 }], payments: [{ methodId: cash, amount: 3000 }] });

    const r = (await owner.agent.get('/company/dashboard/pulse')).body;
    expect(r.sales).toMatchObject({ today: 11800 + 3000, invoices: 1, tickets: 1, lastWeek: 0 });
    expect(r.sales.hourly).toHaveLength(r.hour + 1);
    expect(r.sales.hourly[r.hour]).toBe(14800);
    expect(r.cash).toMatchObject({ accounts: 1, inDrawers: 3000 });
    expect(r.registers).toEqual([{ configId: config, name: 'Caisse 1', status: 'open', mine: true }]);
    expect(Array.isArray(r.alerts)).toBe(true);
  });

  it('ne montre à un utilisateur que les blocs qu’il a le droit de voir', async () => {
    const role = (await owner.agent.post('/company/roles').send({ name: 'Accueil seulement', permissions: ['contacts.read'] })).body;
    const inv = await owner.agent.post('/company/invitations').send({ email: uniqueEmail('accueil'), roleIds: [role.id] });
    const agent = request.agent(app.getHttpServer());
    await agent.post('/invitations/accept').send({ token: new URL(inv.body.inviteUrl).searchParams.get('token'), fullName: 'Agent Accueil', password: 'MotDePasse123' });
    const r = (await agent.get('/company/dashboard/pulse')).body;
    expect(r).toMatchObject({ sales: null, cash: null, registers: null, alerts: [] });
  });
});
