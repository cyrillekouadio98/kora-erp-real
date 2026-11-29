import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { today } from '../src/modules/sales/sales.service';
import { createApp, ownerClient, resetDb, signup, uniqueEmail } from './helpers';

async function invite(app: INestApplication, owner: any, roleKey: string) {
  const role = (await owner.agent.get('/company/roles')).body.find((r: any) => r.key === roleKey);
  const inv = await owner.agent.post('/company/invitations').send({ email: uniqueEmail(roleKey), roleIds: [role.id] });
  const token = new URL(inv.body.inviteUrl).searchParams.get('token');
  const agent = request.agent(app.getHttpServer());
  const res = await agent.post('/invitations/accept').send({ token, fullName: `Utilisateur ${roleKey}`, password: 'MotDePasse123' });
  expect(res.status).toBe(201);
  const me = await agent.get('/auth/me');
  return { agent, userId: (me.body.user?.id ?? me.body.id) as string };
}

describe('Point de vente : caisses, sessions, ventes, retours et clôture', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let cashier: Awaited<ReturnType<typeof invite>>;
  let config: string, session: string, rice: string, oil: string, delivery: string, cashAcc: string;
  let cash: string, card: string, orange: string;
  const year = today().slice(0, 4);
  const sale = (agent: any, body: any, s = session) => agent.post(`/company/pos/sessions/${s}/orders`).send({ clientUuid: randomUUID(), ...body });
  const balance = async (id: string) => (await owner.agent.get('/company/treasury/accounts')).body.find((a: any) => a.id === id).balance;
  const stockOf = async (id: string) => (await owner.agent.get(`/company/stock/${id}/movements`)).body.product.stock_qty;

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    await owner.agent.post('/company/subscription/change').send({ planCode: 'premium', billingCycle: 'monthly' });
    const grocery = (await owner.agent.post('/company/product-categories').send({ name: 'Épicerie' })).body.id;
    rice = (await owner.agent.post('/company/products').send({ name: 'Riz parfumé 5 kg', salePrice: 5000, purchasePrice: 4000, vatRate: 0, unit: 'sac', barcode: '6151100000017', categoryId: grocery })).body.id;
    // 1 500 HT à 18 % : 1 770 TTC à la caisse.
    oil = (await owner.agent.post('/company/products').send({ name: 'Huile 1 L', salePrice: 1500, purchasePrice: 1100, vatRate: 18, unit: 'bouteille', categoryId: grocery })).body.id;
    delivery = (await owner.agent.post('/company/products').send({ kind: 'service', name: 'Livraison', salePrice: 1000, vatRate: 18 })).body.id;
    await owner.agent.post(`/company/stock/${rice}/opening`).send({ quantity: 20, unitCost: 4000 });
    await owner.agent.post(`/company/stock/${oil}/opening`).send({ quantity: 50, unitCost: 1100 });
    cashAcc = (await owner.agent.get('/company/treasury/accounts')).body.find((a: any) => a.kind === 'cash').id;
    cashier = await invite(app, owner, 'cashier');
  });
  afterAll(async () => { await app.close(); });

  it('crée les moyens de paiement par défaut et une caisse ; le rôle Caissier vend sans administrer', async () => {
    const methods = (await owner.agent.get('/company/pos/payment-methods')).body;
    expect(methods.map((m: any) => [m.name, !m.archivedAt])).toEqual([['Espèces', true], ['Carte bancaire', true], ['Orange Money', false], ['MTN MoMo', false], ['Moov Money', false], ['Wave', false], ['Virement', false]]);
    cash = methods[0].id; card = methods[1].id; orange = methods[2].id;
    // Activer Orange Money crée son compte de monnaie électronique (552xxx).
    const om = (await owner.agent.patch(`/company/pos/payment-methods/${orange}`).send({ archived: false })).body;
    expect(om).toMatchObject({ archivedAt: null, accountName: 'Orange Money' });
    expect(om.ledgerCode).toMatch(/^552/);

    const res = await owner.agent.post('/company/pos/configs').send({ name: 'Caisse 1', maxDiscountPct: 10 });
    expect(res.status).toBe(201);
    config = res.body.id;
    const c = (await owner.agent.get(`/company/pos/configs/${config}`)).body;
    expect(c).toMatchObject({ name: 'Caisse 1', ticketPrefix: 'C1', cashAccountId: cashAcc, maxDiscountPct: 10, printerWidth: 80 });
    expect(c.paymentMethodIds.sort()).toEqual([cash, card, orange].sort());
    expect((await owner.agent.post('/company/pos/configs').send({ name: 'Caisse 1' })).body.error.code).toBe('register_exists');
    expect((await owner.agent.patch(`/company/pos/configs/${config}`).send({ paymentMethodIds: [card] })).body.error.code).toBe('cash_required');
    expect((await cashier.agent.post('/company/pos/configs').send({ name: 'Caisse pirate' })).status).toBe(403);

    const catalog = (await cashier.agent.get(`/company/pos/configs/${config}/catalog`)).body;
    expect(catalog.find((p: any) => p.id === oil)).toMatchObject({ price: 1770, stock: 50, category: 'Épicerie' });
    expect(catalog.find((p: any) => p.id === delivery)).toMatchObject({ price: 1180, stock: null });
  });

  it('ouvre une seule session par caisse et refuse de vendre sans session ouverte', async () => {
    const kit = (await cashier.agent.post(`/company/pos/configs/${config}/sessions`).send({ openingFloat: 10000 })).body;
    expect(kit.session).toMatchObject({ number: `SES-${year}-00001`, status: 'open', openingFloat: 10000 });
    expect(kit.config.lastTicketSeq).toBe(0);
    expect(kit.methods.map((m: any) => m.name)).toEqual(['Espèces', 'Carte bancaire', 'Orange Money']);
    session = kit.session.id;
    expect((await owner.agent.post(`/company/pos/configs/${config}/sessions`).send({})).body.error.code).toBe('session_open');
  });

  it('vend en espèces avec monnaie rendue, sans toucher au stock ni à la comptabilité avant la clôture', async () => {
    const before = await balance(cashAcc);
    // 2 sacs de riz (10 000, TVA 0) + 1 huile (1 770 TTC = 1 500 HT + 270 TVA) = 11 770 ; reçu 15 000.
    const res = await sale(cashier.agent, { lines: [{ productId: rice, quantity: 2 }, { productId: oil, quantity: 1 }], payments: [{ methodId: cash, amount: 15000 }] });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ number: 'C1-000001', type: 'sale', totalTtc: 11770, totalHt: 11500, totalVat: 270, change: 3230 });
    expect(res.body.payments).toEqual([expect.objectContaining({ method: 'Espèces', amount: 11770, tendered: 15000 })]);
    expect(await stockOf(rice)).toBe(20);
    expect(await balance(cashAcc)).toBe(before);
    // La caisse voit déjà le stock disponible diminué des ventes de la session.
    expect((await cashier.agent.get(`/company/pos/configs/${config}/catalog`)).body.find((p: any) => p.id === rice).stock).toBe(18);
  });

  it("une vente rejouée avec le même identifiant n'est enregistrée qu'une fois", async () => {
    const clientUuid = randomUUID();
    const body = { clientUuid, lines: [{ productId: oil, quantity: 1 }], payments: [{ methodId: cash, amount: 1770 }] };
    const a = await cashier.agent.post(`/company/pos/sessions/${session}/orders`).send(body);
    const b = await cashier.agent.post(`/company/pos/sessions/${session}/orders`).send(body);
    expect(b.body.id).toBe(a.body.id);
    expect(a.body.number).toBe('C1-000002');
  });

  it('paiement fractionné espèces + Orange Money ; pas de crédit, pas de rendu hors espèces', async () => {
    const r = await sale(cashier.agent, { lines: [{ productId: rice, quantity: 1 }], payments: [{ methodId: orange, amount: 3000, reference: 'OM-123' }, { methodId: cash, amount: 5000 }] });
    expect(r.body.payments).toEqual([expect.objectContaining({ method: 'Orange Money', amount: 3000, reference: 'OM-123' }), expect.objectContaining({ method: 'Espèces', amount: 2000, tendered: 5000 })]);
    expect(r.body.change).toBe(3000);
    expect((await sale(cashier.agent, { lines: [{ productId: rice, quantity: 1 }], payments: [{ methodId: cash, amount: 4000 }] })).body.error.code).toBe('underpaid');
    expect((await sale(cashier.agent, { lines: [{ productId: rice, quantity: 1 }], payments: [{ methodId: card, amount: 6000 }] })).body.error.code).toBe('overpaid_non_cash');
  });

  it('une remise au-delà du plafond de la caisse exige le code d’un responsable', async () => {
    const lines = [{ productId: oil, quantity: 2, discountPct: 20 }]; // 3 540 − 708 = 2 832
    expect((await sale(cashier.agent, { lines, payments: [{ methodId: cash, amount: 2832 }] })).body.error.code).toBe('discount_needs_approval');
    // Baisser le prix revient à une remise : même contrôle.
    expect((await sale(cashier.agent, { lines: [{ productId: oil, quantity: 1, unitPrice: 1000 }], payments: [{ methodId: cash, amount: 1000 }] })).body.error.code).toBe('discount_needs_approval');
    expect((await cashier.agent.put('/company/pos/pin').send({ pin: '1234' })).status).toBe(403);
    expect((await owner.agent.put('/company/pos/pin').send({ pin: '4826' })).status).toBe(200);
    const managers = (await cashier.agent.get('/company/pos/managers')).body;
    expect(managers.map((m: any) => m.id)).toEqual([owner.userId]);
    expect((await sale(cashier.agent, { lines, payments: [{ methodId: cash, amount: 2832 }], approval: { userId: owner.userId, pin: '0000' } })).body.error.code).toBe('wrong_pin');
    const ok = await sale(cashier.agent, { lines, payments: [{ methodId: cash, amount: 2832 }], approval: { userId: owner.userId, pin: '4826' } });
    expect(ok.body).toMatchObject({ totalTtc: 2832, totalDiscount: 708, approvedBy: 'Utilisateur Test' });
    // 5 % reste sous le plafond : pas de code (1 770 − 89 = 1 681).
    expect((await sale(cashier.agent, { lines: [{ productId: oil, quantity: 1, discountPct: 5 }], payments: [{ methodId: cash, amount: 1681 }] })).status).toBe(201);
  });

  it('les tickets ne se modifient jamais, même directement en base', async () => {
    const c = await ownerClient();
    await expect(c.query(`UPDATE pos_order SET total_ttc = 1, total_ht = 1, total_vat = 0 WHERE number = 'C1-000001'`)).rejects.toThrow(/ne se modifient pas/);
    await expect(c.query(`DELETE FROM pos_order_line`)).rejects.toThrow(/ne se modifient pas/);
    await c.end();
  });

  it('retour sur un ticket : permission dédiée, quantités plafonnées, remboursement depuis le tiroir', async () => {
    const t1 = (await cashier.agent.get('/company/pos/orders').query({ q: 'C1-000001' })).body[0];
    const ticket = (await owner.agent.get(`/company/pos/orders/${t1.id}`)).body;
    const riceLine = ticket.lines.find((l: any) => l.productId === rice);
    expect(riceLine.refundable).toBe(2);
    const body = { clientUuid: randomUUID(), sessionId: session, reason: 'Sac abîmé', restock: true, lines: [{ lineId: riceLine.id, quantity: 1 }] };
    expect((await cashier.agent.post(`/company/pos/orders/${t1.id}/refund`).send(body)).status).toBe(403);
    expect((await owner.agent.post(`/company/pos/orders/${t1.id}/refund`).send({ ...body, lines: [{ lineId: riceLine.id, quantity: 3 }] })).body.error.code).toBe('refund_exceeds_sale');
    const r = (await owner.agent.post(`/company/pos/orders/${t1.id}/refund`).send(body)).body;
    expect(r).toMatchObject({ type: 'refund', originNumber: 'C1-000001', totalTtc: 5000, reason: 'Sac abîmé' });
    expect(r.payments).toEqual([expect.objectContaining({ method: 'Espèces', amount: 5000 })]);
    expect((await owner.agent.get(`/company/pos/orders/${t1.id}`)).body.lines.find((l: any) => l.id === riceLine.id).refundable).toBe(1);
  });

  it('mouvements de caisse : sortie plafonnée au tiroir, motif obligatoire', async () => {
    expect((await cashier.agent.post(`/company/pos/sessions/${session}/cash-moves`).send({ direction: 'out', category: 'transport', amount: 1e9, reason: 'Taxi' })).body.error.code).toBe('insufficient_cash');
    expect((await cashier.agent.post(`/company/pos/sessions/${session}/cash-moves`).send({ direction: 'out', category: 'transport', amount: 1500, reason: 'Taxi livraison' })).status).toBe(201);
    expect((await cashier.agent.post(`/company/pos/sessions/${session}/cash-moves`).send({ direction: 'in', category: 'transport', amount: 1500, reason: 'x' })).status).toBe(400);
  });

  it('synchronise les ventes hors ligne sans doublon et garde le numéro attribué par l’appareil', async () => {
    const off = { sessionId: session, clientUuid: randomUUID(), seq: 50, soldAt: new Date(Date.now() - 60_000).toISOString(), lines: [{ productId: oil, quantity: 1 }], payments: [{ methodId: cash, amount: 2000 }] };
    const bad = { ...off, clientUuid: randomUUID(), seq: 51, lines: [{ productId: oil, quantity: 1 }], payments: [{ methodId: cash, amount: 10 }] };
    const r1 = (await cashier.agent.post('/company/pos/orders/sync').send({ orders: [off, bad] })).body.results;
    expect(r1.map((x: any) => x.status)).toEqual(['created', 'error']);
    expect(r1[0].number).toBe('C1-000050');
    expect(r1[1].error.code).toBe('underpaid');
    const r2 = (await cashier.agent.post('/company/pos/orders/sync').send({ orders: [off] })).body.results;
    expect(r2[0]).toMatchObject({ status: 'duplicate', id: r1[0].id });
    // Le numéro suivant reprend après le plus grand numéro émis.
    expect((await sale(cashier.agent, { lines: [{ productId: delivery, quantity: 1 }], payments: [{ methodId: card, amount: 1180 }] })).body.number).toBe('C1-000051');
  });

  it('rapport X en cours de session', async () => {
    const x = (await cashier.agent.get(`/company/pos/sessions/${session}/z-report`)).body;
    expect(x.kind).toBe('X');
    // Ventes : 11 770 + 1 770 + 5 000 + 2 832 + 1 681 + 1 770 + 1 180 = 26 003 ; retour 5 000.
    expect(x.sales).toMatchObject({ count: 7, ttc: 26003 });
    expect(x.refunds).toMatchObject({ count: 1, ttc: 5000 });
    // Espèces : fond 10 000 + 11 770 + 1 770 + 2 000 + 2 832 + 1 681 + 1 770 − 5 000 − 1 500 = 25 323.
    expect(x.cash.expected).toBe(25323);
  });

  it('clôture : comptage par le caissier, vente bloquée, validation réservée au responsable', async () => {
    const counted = (await cashier.agent.post(`/company/pos/sessions/${session}/count`).send({ countedCash: 25000, note: 'Pièces manquantes' })).body;
    expect(counted).toMatchObject({ status: 'closing', expectedCash: 25323, difference: -323 });
    expect((await sale(cashier.agent, { lines: [{ productId: oil, quantity: 1 }], payments: [{ methodId: cash, amount: 1770 }] })).body.error.code).toBe('session_closed');
    expect((await cashier.agent.post(`/company/pos/sessions/${session}/close`)).status).toBe(403);
  });

  it('la validation sort le stock, inscrit la trésorerie et passe une écriture récapitulative au journal CA', async () => {
    const cashBefore = await balance(cashAcc);
    const res = await owner.agent.post(`/company/pos/sessions/${session}/close`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'closed', difference: -323 });
    expect(res.body.entryNumber).toMatch(new RegExp(`^CA-${year}-`));
    // Riz : 2 + 1 vendus, 1 rendu remis en stock ; huile : 1 + 1 + 2 + 1 + 1 = 6.
    expect(await stockOf(rice)).toBe(18);
    expect(await stockOf(oil)).toBe(44);
    // Caisse : espèces nettes des ventes (16 823) − taxi 1 500 − écart 323.
    expect(await balance(cashAcc)).toBe(cashBefore + 16823 - 1500 - 323);

    const c = await ownerClient();
    const lines = (await c.query(`SELECT l.account_code AS a, l.debit::numeric AS d, l.credit::numeric AS c FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id AND e.company_id = l.company_id
      WHERE e.source_type = 'pos_session' AND e.company_id = $1 ORDER BY l.account_code`, [owner.companyId])).rows.map((r) => [r.a, Number(r.d), Number(r.c)]);
    // Ventes nettes 21 003 TTC : 571 espèces 16 823, 521 carte 1 180, 552 Orange 3 000 ; 701 et 706 HT, 4431 TVA.
    const sum = (code: RegExp, k: 1 | 2) => lines.filter((l) => code.test(l[0] as string)).reduce((a, l) => a + (l[k] as number), 0);
    expect(sum(/^571/, 1)).toBe(16823);
    expect(sum(/^521/, 1)).toBe(1180);
    expect(sum(/^552/, 1)).toBe(3000);
    expect(sum(/^706/, 2)).toBe(1000);
    expect(sum(/^4431/, 2) + sum(/^70/, 2)).toBe(21003);
    // Les encaissements de la session n'ont pas d'écriture de trésorerie propre (pas de double comptabilisation).
    const own = await c.query(`SELECT count(*)::int AS n FROM journal_entry e JOIN treasury_movement m ON m.id = e.source_id AND m.company_id = e.company_id WHERE m.category = 'pos_sales'`);
    expect(own.rows[0].n).toBe(0);
    await expect(c.query(`UPDATE pos_session SET closing_note = 'x' WHERE id = $1`, [session])).rejects.toThrow(/clôturée/);
    await c.end();

    const z = (await owner.agent.get(`/company/pos/sessions/${session}/z-report`)).body;
    expect(z).toMatchObject({ kind: 'Z', net: { ttc: 21003 }, cash: { expected: 25323, counted: 25000, difference: -323 } });
    expect(z.byMethod.map((m: any) => [m.method, m.net])).toEqual([['Espèces', 16823], ['Carte bancaire', 1180], ['Orange Money', 3000]]);
    // Rien ne se vend plus sur une session clôturée.
    expect((await owner.agent.post(`/company/pos/sessions/${session}/count`).send({ countedCash: 1 })).body.error.code).toBe('session_closed');
  });

  it('la clôture est refusée tant que le stock ne couvre pas les ventes', async () => {
    const s2 = (await cashier.agent.post(`/company/pos/configs/${config}/sessions`).send({ openingFloat: 0 })).body.session.id;
    await sale(cashier.agent, { lines: [{ productId: rice, quantity: 18 }], payments: [{ methodId: cash, amount: 90000 }] }, s2);
    const c = await ownerClient();
    // Une sortie de stock faite ailleurs entre-temps : le stock réel ne couvre plus la vente.
    await owner.agent.post(`/company/stock/${rice}/count`).send({ counted: 10, reason: 'Casse constatée' });
    await c.end();
    await cashier.agent.post(`/company/pos/sessions/${s2}/count`).send({ countedCash: 90000 });
    const r = await owner.agent.post(`/company/pos/sessions/${s2}/close`);
    expect(r.body.error.code).toBe('insufficient_stock');
    expect(await stockOf(rice)).toBe(10);
  });

  it('rapports de ventes par jour, article, caissier et moyen de paiement', async () => {
    const q = { from: today(), to: today() };
    const day = (await owner.agent.get('/company/pos/reports/sales').query({ ...q, by: 'day' })).body;
    expect(day.rows).toEqual([expect.objectContaining({ key: today(), tickets: 8, ttc: 21003 + 90000 })]);
    const prod = (await owner.agent.get('/company/pos/reports/sales').query({ ...q, by: 'product' })).body;
    expect(prod.rows.find((r: any) => r.key === rice)).toMatchObject({ quantity: 20 });
    const who = (await owner.agent.get('/company/pos/reports/sales').query({ ...q, by: 'cashier' })).body;
    expect(who.rows.map((r: any) => r.key).sort()).toEqual([cashier.userId, owner.userId].sort());
    const how = (await owner.agent.get('/company/pos/reports/sales').query({ ...q, by: 'method' })).body;
    expect(how.rows.find((r: any) => r.label === 'Espèces').ttc).toBe(16823 + 90000);
  });

  it('le ticket se consulte par son lien sans compte, et pas avec un lien forgé', async () => {
    const t1 = (await owner.agent.get('/company/pos/orders').query({ q: 'C1-000001' })).body[0];
    const { url } = (await owner.agent.get(`/company/pos/orders/${t1.id}/share`)).body;
    const token = new URL(url).searchParams.get('t')!;
    const anon = request(app.getHttpServer());
    const r = await anon.get('/public/receipt').query({ token });
    expect(r.body).toMatchObject({ number: 'C1-000001', totalTtc: 11770 });
    const [c, o] = token.split('.');
    expect((await anon.get('/public/receipt').query({ token: `${c}.${o}.faux` })).status).toBe(404);
    expect((await owner.agent.post(`/company/pos/orders/${t1.id}/send`).send({ email: 'client@exemple.ci' })).body).toEqual({ ok: true });
  });
});
