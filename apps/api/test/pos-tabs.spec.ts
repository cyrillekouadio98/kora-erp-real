import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { createApp, platformUser, resetDb, signup } from './helpers';

describe('Point de vente : additions ouvertes', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let config: string, session: string, beer: string, soda: string, cash: string;

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    await owner.agent.post('/company/subscription/change').send({ planCode: 'premium', billingCycle: 'monthly' });
    beer = (await owner.agent.post('/company/products').send({ name: 'Bière 65 cl', salePrice: 1000, purchasePrice: 650, vatRate: 0, unit: 'bouteille' })).body.id;
    soda = (await owner.agent.post('/company/products').send({ name: 'Sucrerie 33 cl', salePrice: 500, purchasePrice: 300, vatRate: 0, unit: 'bouteille' })).body.id;
    await owner.agent.post(`/company/stock/${beer}/opening`).send({ quantity: 48, unitCost: 650 });
    await owner.agent.post(`/company/stock/${soda}/opening`).send({ quantity: 24, unitCost: 300 });
    cash = (await owner.agent.get('/company/pos/payment-methods')).body[0].id;
    config = (await owner.agent.post('/company/pos/configs').send({ name: 'Comptoir' })).body.id;
    session = (await owner.agent.post(`/company/pos/configs/${config}/sessions`).send({ openingFloat: 0 })).body.session.id;
  });
  afterAll(async () => { await app.close(); });

  it("reste fermée tant que la fonctionnalité n'est pas activée", async () => {
    expect((await owner.agent.get(`/company/pos/configs/${config}/tabs`)).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    await sales.agent.put(`/platform/companies/${owner.companyId}/features/pos_tabs`).send({ enabled: true });
  });

  it("ouvre une addition, la complète, refuse une modification concurrente, puis l'encaisse en une vente", async () => {
    const tab = (await owner.agent.post(`/company/pos/configs/${config}/tabs`).send({ name: 'Table 4', lines: [{ productId: beer, quantity: 2 }] })).body;
    expect(tab).toMatchObject({ name: 'Table 4', status: 'open', totalTtc: 2000, lines: [{ productId: beer, quantity: 2, name: 'Bière 65 cl', unit: 'bouteille', totalTtc: 2000 }] });
    expect((await owner.agent.post(`/company/pos/configs/${config}/tabs`).send({ name: 'table 4', lines: [] })).body.error.code).toBe('tab_exists');

    const lines = [{ productId: beer, quantity: 3 }, { productId: soda, quantity: 2 }];
    const up = (await owner.agent.put(`/company/pos/tabs/${tab.id}`).send({ name: 'Table 4', lines, updatedAt: tab.updatedAt })).body;
    expect(up.totalTtc).toBe(4000);
    // Une autre caisse avait l'ancienne version : refusée.
    expect((await owner.agent.put(`/company/pos/tabs/${tab.id}`).send({ name: 'Table 4', lines: [], updatedAt: tab.updatedAt })).body.error.code).toBe('tab_changed');
    expect((await owner.agent.get(`/company/pos/configs/${config}/tabs`)).body.map((x: any) => [x.name, x.totalTtc])).toEqual([['Table 4', 4000]]);

    const sold = await owner.agent.post(`/company/pos/sessions/${session}/orders`).send({ clientUuid: randomUUID(), tabId: tab.id, lines, payments: [{ methodId: cash, amount: 4000 }] });
    expect(sold.body).toMatchObject({ totalTtc: 4000 });
    expect((await owner.agent.get(`/company/pos/configs/${config}/tabs`)).body).toEqual([]);
    // Déjà encaissée : un second encaissement en ligne est refusé, la mise à jour aussi.
    expect((await owner.agent.post(`/company/pos/sessions/${session}/orders`).send({ clientUuid: randomUUID(), tabId: tab.id, lines, payments: [{ methodId: cash, amount: 4000 }] })).body.error.code).toBe('tab_closed');
    expect((await owner.agent.put(`/company/pos/tabs/${tab.id}`).send({ name: 'Table 4', lines, updatedAt: up.updatedAt })).body.error.code).toBe('tab_closed');
  });

  it("annule une addition : motif exigé quand elle contient des articles", async () => {
    const tab = (await owner.agent.post(`/company/pos/configs/${config}/tabs`).send({ name: 'Koffi', lines: [{ productId: soda, quantity: 1 }] })).body;
    expect((await owner.agent.post(`/company/pos/tabs/${tab.id}/cancel`).send({})).body.error.code).toBe('reason_required');
    expect((await owner.agent.post(`/company/pos/tabs/${tab.id}/cancel`).send({ reason: 'Client parti sans consommer' })).body).toEqual({ ok: true });
    const empty = (await owner.agent.post(`/company/pos/configs/${config}/tabs`).send({ name: 'Koffi', lines: [] })).body;
    expect((await owner.agent.post(`/company/pos/tabs/${empty.id}/cancel`).send({})).body).toEqual({ ok: true });
  });
});
