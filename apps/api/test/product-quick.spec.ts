import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { ean13Check } from '../src/modules/sales/products.controller';
import { createApp, ownerClient, resetDb, signup, TIERS, uniqueEmail } from './helpers';

async function invite(app: INestApplication, owner: any, roleKey: string) {
  const role = (await owner.agent.get('/company/roles')).body.find((r: any) => r.key === roleKey);
  const inv = await owner.agent.post('/company/invitations').send({ email: uniqueEmail(roleKey), roleIds: [role.id] });
  const agent = request.agent(app.getHttpServer());
  const res = await agent.post('/invitations/accept').send({ token: new URL(inv.body.inviteUrl).searchParams.get('token'), fullName: `Utilisateur ${roleKey}`, password: 'MotDePasse123' });
  expect(res.status).toBe(201);
  return agent;
}

describe('Nouvel article depuis la caisse : catégories, création rapide, code-barres, stock initial', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let cashier: any;
  let drinks: string, services: string, accessories: string, config: string, warehouse: string;
  const quick = (agent: any, body: any) => agent.post('/company/products/quick').send({ id: randomUUID(), ...body });

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    await owner.agent.post('/company/subscription/change').send({ planCode: 'premium', billingCycle: 'monthly' });
    cashier = await invite(app, owner, 'cashier');
    const c = (await owner.agent.post('/company/pos/configs').send({ name: 'Caisse 1' })).body;
    config = c.id;
    warehouse = (await owner.agent.get(`/company/pos/configs/${config}`)).body.warehouseId;
  });
  afterAll(async () => { await app.close(); });

  it('crée une catégorie avec ses valeurs par défaut ; un nom ne sert qu’une fois', async () => {
    const r = await owner.agent.post('/company/product-categories').send({ name: 'Boissons' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ name: 'Boissons', kind: 'good', vatRate: 18, unit: 'Unité', salesAccount: '701000', purchaseAccount: '601000', products: 0 });
    drinks = r.body.id;
    expect((await owner.agent.post('/company/product-categories').send({ name: ' boissons ' })).body.error.code).toBe('category_exists');
    const s = (await owner.agent.post('/company/product-categories').send({ name: 'Services', kind: 'service' })).body;
    expect(s).toMatchObject({ kind: 'service', salesAccount: '706000', purchaseAccount: '605000' });
    services = s.id;
    accessories = (await owner.agent.post('/company/product-categories').send({ name: 'Accessoires', vatRate: 9, unit: 'pièce', salesAccount: '707000' })).body.id;
    expect((await owner.agent.post('/company/product-categories').send({ name: 'X', salesAccount: '411000' })).status).toBe(400);
    const list = (await owner.agent.get('/company/product-categories')).body;
    expect(list.categories.map((c: any) => c.name)).toEqual(['Boissons', 'Services', 'Accessoires']);
    expect(list.salesAccounts['701000']).toBe('Ventes de marchandises');
  });

  it('valide les champs : nom obligatoire, prix TTC entier et positif', async () => {
    expect((await quick(owner.agent, { name: '', priceTtc: 1000 })).status).toBe(400);
    expect((await quick(owner.agent, { name: 'Fanta', priceTtc: 1000.5 })).body.error.details.map((d: any) => d.message)).toContain('Le prix est un nombre entier de francs');
    expect((await quick(owner.agent, { name: 'Fanta', priceTtc: -5 })).status).toBe(400);
    expect((await quick(owner.agent, { name: 'Fanta' })).status).toBe(400);
    expect((await quick(owner.agent, { name: 'Fanta', priceTtc: 500, categoryId: randomUUID() })).body.error.code).toBe('unknown_category');
  });

  it('hérite de la catégorie (TVA, unité), convertit le TTC en HT et enregistre le stock initial dans l’entrepôt de la caisse', async () => {
    const id = randomUUID();
    const r = await owner.agent.post('/company/products/quick').send({ id, name: 'Bière 65 cl', priceTtc: 13500, categoryId: drinks, openingQty: 24, configId: config, purchasePrice: 9000 });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ id, code: 'ART-00001', kind: 'good', vatRate: 18, unit: 'Unité', salePrice: 11440.68, categoryId: drinks, category: 'Boissons', trackStock: true, posAvailable: true, stockQty: 24, duplicate: false });
    // La caisse retrouve exactement le prix TTC saisi.
    const p = (await owner.agent.get(`/company/pos/configs/${config}/catalog`)).body.find((x: any) => x.id === id);
    expect(p).toMatchObject({ price: 13500, stock: 24, category: 'Boissons' });
    const mv = (await owner.agent.get(`/company/stock/${id}/movements`)).body;
    expect(mv.movements).toEqual([expect.objectContaining({ reason: 'opening', quantity: 24 })]);
    const db = await ownerClient();
    const lvl = await db.query('SELECT warehouse_id, quantity::numeric AS q FROM stock_level WHERE product_id = $1', [id]);
    await db.end();
    expect(lvl.rows.map((x) => [x.warehouse_id, Number(x.q)])).toEqual([[warehouse, 24]]);
    expect(mv.product.avg_cost).toBe(9000);
    // Rejouée (hors ligne), la même création renvoie l'article déjà créé.
    const again = await owner.agent.post('/company/products/quick').send({ id, name: 'Bière 65 cl', priceTtc: 13500, categoryId: drinks, openingQty: 24, configId: config });
    expect(again.body).toMatchObject({ id, code: 'ART-00001', duplicate: true, stockQty: 24 });
  });

  it('sans prix d’achat, le coût reste vide et aucune écriture n’est passée ; services et lots suivent leurs règles', async () => {
    const r = (await quick(owner.agent, { name: 'Attiéké', priceTtc: 500, openingQty: 10, configId: config })).body;
    expect(r).toMatchObject({ vatRate: 18, unit: 'Unité', purchasePrice: null, stockQty: 10 });
    const c = await ownerClient();
    const e = await c.query(`SELECT count(*)::int AS n FROM journal_entry WHERE company_id = $1 AND source_type = 'stock_opening' AND label LIKE '%Attiéké%'`, [owner.companyId]);
    expect(e.rows[0].n).toBe(0);
    await c.end();
    const svc = (await quick(owner.agent, { name: 'Livraison', priceTtc: 1180, categoryId: services })).body;
    expect(svc).toMatchObject({ kind: 'service', trackStock: false });
    expect((await quick(owner.agent, { name: 'Lavage', priceTtc: 1000, categoryId: services, openingQty: 3 })).body.error.code).toBe('not_tracked');
    expect((await quick(owner.agent, { name: 'Sachet', priceTtc: 50, trackStock: false, openingQty: 3 })).body.error.code).toBe('not_tracked');
    expect((await quick(owner.agent, { name: 'Lait', priceTtc: 900, trackLots: true })).body.error.code).toBe('feature_not_enabled');
  });

  it('code-barres : unique dans l’entreprise, généré en EAN-13 interne, retrouvé au scan', async () => {
    const gen = (await owner.agent.get('/company/products/new-barcode')).body.barcode;
    expect(gen).toMatch(/^20\d{11}$/);
    expect(gen.slice(12)).toBe(ean13Check(gen.slice(0, 12)));
    const a = (await quick(owner.agent, { name: 'Coca 33 cl', priceTtc: 590, categoryId: drinks, barcode: gen })).body;
    const dup = await quick(owner.agent, { name: 'Autre', priceTtc: 590, barcode: gen });
    expect(dup.body.error.code).toBe('barcode_taken');
    expect((await owner.agent.get('/company/products/lookup').query({ barcode: gen })).body.product).toMatchObject({ id: a.id, name: 'Coca 33 cl' });
    expect((await owner.agent.get('/company/products/lookup').query({ barcode: '6151100000017' })).body).toEqual({ barcode: '6151100000017', product: null });
  });

  it('le caissier ne crée d’article que si l’entreprise l’autorise ; il saisit alors le stock initial', async () => {
    expect((await owner.agent.get('/company/pos/settings')).body).toEqual({ cashierCreatesProducts: false });
    expect((await quick(cashier, { name: 'Pain', priceTtc: 150 })).status).toBe(403);
    expect((await cashier.put('/company/pos/settings').send({ cashierCreatesProducts: true })).status).toBe(403);
    expect((await owner.agent.put('/company/pos/settings').send({ cashierCreatesProducts: true })).body).toEqual({ cashierCreatesProducts: true });
    const r = await quick(cashier, { name: 'Pain', priceTtc: 150, openingQty: 40, configId: config });
    expect(r.status).toBe(201);
    expect(r.body.stockQty).toBe(40);
    // Le caissier crée une catégorie au vol, mais n'en change pas les comptes.
    const cat = (await cashier.post('/company/product-categories').send({ name: 'Boulangerie' })).body;
    expect(cat.name).toBe('Boulangerie');
    expect((await cashier.patch(`/company/product-categories/${cat.id}`).send({ vatRate: 0 })).status).toBe(403);
    await owner.agent.put('/company/pos/settings').send({ cashierCreatesProducts: false });
    expect((await quick(cashier, { name: 'Croissant', priceTtc: 300 })).status).toBe(403);
  });

  it('photo de l’article', async () => {
    const p = (await quick(owner.agent, { name: 'Savon', priceTtc: 250 })).body;
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const r = await owner.agent.put(`/company/products/${p.id}/photo`).send({ photo: png });
    expect(r.body.photo).toMatch(new RegExp(`^/company/products/${p.id}/photo\\?v=`));
    const img = await owner.agent.get(`/company/products/${p.id}/photo`);
    expect(img.status).toBe(200);
    expect(img.headers['content-type']).toBe('image/png');
    expect((await owner.agent.put(`/company/products/${p.id}/photo`).send({ photo: 'data:text/plain;base64,AAAA' })).body.error.code).toBe('invalid_photo');
    expect((await owner.agent.get(`/company/pos/configs/${config}/catalog`)).body.find((x: any) => x.id === p.id).photo).toMatch(/photo\?v=/);
  });

  it('un article non proposé à la caisse disparaît de son catalogue', async () => {
    const p = (await quick(owner.agent, { name: 'Article de réserve', priceTtc: 1000 })).body;
    await owner.agent.patch(`/company/products/${p.id}`).send({ posAvailable: false });
    expect((await owner.agent.get(`/company/pos/configs/${config}/catalog`)).body.some((x: any) => x.id === p.id)).toBe(false);
  });

  it('les ventes passent sur le compte de la catégorie (707 accessoires)', async () => {
    const p = (await quick(owner.agent, { name: 'Coque téléphone', priceTtc: 1090, categoryId: accessories })).body;
    expect(p).toMatchObject({ vatRate: 9, unit: 'pièce', salePrice: 1000 });
    const customer = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'Client test' })).body.id;
    const inv = (await owner.agent.post('/company/sales/documents').send({ type: 'invoice', contactId: customer, lines: [{ productId: p.id, description: 'Coque', quantity: 1, unitPrice: 1000, vatRate: 9 }] })).body;
    await owner.agent.post(`/company/stock/${p.id}/opening`).send({ quantity: 5, unitCost: 500 });
    expect((await owner.agent.post(`/company/sales/documents/${inv.id}/validate`)).status).toBeLessThan(300);
    const c = await ownerClient();
    const l = await c.query(`SELECT l.account_code AS a, l.credit::numeric AS c FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id AND e.company_id = l.company_id
      WHERE e.company_id = $1 AND e.source_type = 'sales_document' AND e.source_id = $2 AND l.credit > 0 ORDER BY l.account_code`, [owner.companyId, inv.id]);
    await c.end();
    expect(l.rows.map((r) => [r.a, Number(r.c)])).toEqual([['443100', 90], ['707000', 1000]]);
  });
});
