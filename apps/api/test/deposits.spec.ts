import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { createApp, platformUser, resetDb, signup, TIERS } from './helpers';

describe("Consignes d'emballages", () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let beer: string, service: string, config: string, session: string, bank: string, cashAcc: string, solibra: string, koffi: string, crate: string, bottle: string;
  const ledger = async (code: string) => {
    const r = (await owner.agent.get('/company/accounting/trial-balance')).body.accounts.find((a: any) => a.account === code);
    return r ? Math.round(Number(r.debit) - Number(r.credit)) : 0;
  };

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    await owner.agent.post('/company/subscription/change').send({ planCode: 'premium', billingCycle: 'monthly' });
    solibra = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'supplier', name: 'Dépôt Solibra Yopougon' })).body.id;
    koffi = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'Koffi (événements)' })).body.id;
    const accounts = (await owner.agent.get('/company/treasury/accounts')).body;
    cashAcc = accounts.find((a: any) => a.kind === 'cash').id;
    bank = (await owner.agent.post('/company/treasury/accounts').send({ kind: 'bank', name: 'Banque', openingBalance: 500000 })).body.id ?? accounts.find((a: any) => a.kind === 'bank')?.id;
    beer = (await owner.agent.post('/company/products').send({ name: 'Bière 65 cl', salePrice: 1000, purchasePrice: 650, vatRate: 0, unit: 'bouteille' })).body.id;
    service = (await owner.agent.post('/company/products').send({ kind: 'service', name: 'Service traiteur', salePrice: 5000, vatRate: 0 })).body.id;
    expect((await owner.agent.post(`/company/stock/${beer}/opening`).send({ quantity: 48, unitCost: 650 })).body.error).toBeUndefined();
    config = (await owner.agent.post('/company/pos/configs').send({ name: 'Comptoir' })).body.id;
    session = (await owner.agent.post(`/company/pos/configs/${config}/sessions`).send({ openingFloat: 20000 })).body.session.id;
  });
  afterAll(async () => { await app.close(); });

  it("reste fermée tant que la fonctionnalité n'est pas activée", async () => {
    expect((await owner.agent.get('/company/pos/deposits')).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    await sales.agent.put(`/platform/companies/${owner.companyId}/features/deposits`).send({ enabled: true });
  });

  it('crée les emballages et reçoit des casiers du fournisseur, consigne payée par la banque (4094)', async () => {
    let r = (await owner.agent.post('/company/pos/deposits/items').send({ name: 'Casier 24 bouteilles', unitPrice: 3000 })).body;
    r = (await owner.agent.post('/company/pos/deposits/items').send({ name: 'Bouteille 65 cl', unitPrice: 150 })).body;
    expect((await owner.agent.post('/company/pos/deposits/items').send({ name: 'casier 24 bouteilles', unitPrice: 1 })).body.error.code).toBe('item_exists');
    crate = r.items.find((i: any) => i.name.startsWith('Casier')).id; bottle = r.items.find((i: any) => i.name.startsWith('Bouteille')).id;

    expect((await owner.agent.post('/company/pos/deposits/moves').send({ side: 'supplier', kind: 'out', lines: [{ itemId: crate, quantity: 10 }], accountId: bank })).body.error.code).toBe('contact_required');
    r = (await owner.agent.post('/company/pos/deposits/moves').send({ side: 'supplier', kind: 'out', contactId: solibra, lines: [{ itemId: crate, quantity: 10 }, { itemId: bottle, quantity: 240 }], accountId: bank })).body;
    expect(r.items.find((i: any) => i.id === crate)).toMatchObject({ fromSuppliers: 10, atCustomers: 0, onHand: 10 });
    expect(r.balances).toEqual(expect.arrayContaining([expect.objectContaining({ side: 'supplier', contact: 'Dépôt Solibra Yopougon', item: 'Casier 24 bouteilles', quantity: 10, amount: 30000 })]));
    expect(r.moves[0]).toMatchObject({ settlement: 'account', label: 'Emballages reçus du fournisseur' });
    expect(await ledger('409400')).toBe(66000);
  });

  it("prête des bouteilles à un client contre consigne au tiroir de la caisse, puis les reprend", async () => {
    let r = (await owner.agent.post('/company/pos/deposits/moves').send({ side: 'customer', kind: 'out', contactId: koffi, lines: [{ itemId: bottle, quantity: 24 }], configId: config })).body;
    expect(r.items.find((i: any) => i.id === bottle)).toMatchObject({ fromSuppliers: 240, atCustomers: 24, onHand: 216 });
    expect(r.moves[0]).toMatchObject({ settlement: 'register', amount: 3600 });
    const moves = (await owner.agent.get(`/company/pos/sessions/${session}/cash-moves`)).body;
    expect(moves.map((m: any) => [m.direction, Number(m.amount), m.category])).toEqual([['in', 3600, 'deposit_customer']]);

    expect((await owner.agent.post('/company/pos/deposits/moves').send({ side: 'customer', kind: 'return', contactId: koffi, lines: [{ itemId: bottle, quantity: 30 }], configId: config })).body.error.code).toBe('too_many_returned');
    r = (await owner.agent.post('/company/pos/deposits/moves').send({ side: 'customer', kind: 'return', contactId: koffi, lines: [{ itemId: bottle, quantity: 20 }], configId: config })).body;
    expect(r.items.find((i: any) => i.id === bottle)).toMatchObject({ atCustomers: 4, onHand: 236 });
    // Clôture : la consigne nette (3 600 − 3 000) passe au 4194 ; le tiroir reste juste.
    const counted = (await owner.agent.post(`/company/pos/sessions/${session}/count`).send({ countedCash: 20600 })).body;
    expect(counted).toMatchObject({ expectedCash: 20600, difference: 0 });
    await owner.agent.post(`/company/pos/sessions/${session}/close`).send({});
    expect(await ledger('419400')).toBe(-600);
  });

  it("rend les vides au fournisseur (remboursés), refuse plus qu'il n'en attend, et annule un mouvement", async () => {
    expect((await owner.agent.post('/company/pos/deposits/moves').send({ side: 'supplier', kind: 'return', contactId: solibra, lines: [{ itemId: crate, quantity: 11 }], accountId: cashAcc })).body.error.code).toBe('too_many_returned');
    let r = (await owner.agent.post('/company/pos/deposits/moves').send({ side: 'supplier', kind: 'return', contactId: solibra, lines: [{ itemId: crate, quantity: 4 }], accountId: cashAcc })).body;
    expect(r.items.find((i: any) => i.id === crate)).toMatchObject({ fromSuppliers: 6, onHand: 6 });
    expect(await ledger('409400')).toBe(54000);
    r = (await owner.agent.post(`/company/pos/deposits/moves/${r.moves[0].id}/cancel`)).body;
    expect(r.items.find((i: any) => i.id === crate)).toMatchObject({ fromSuppliers: 10 });
    expect(await ledger('409400')).toBe(66000);
    // Les bouteilles prêtées puis en partie rendues : l'envoi ne s'annule plus.
    const lend = r.moves.find((m: any) => m.side === 'customer' && m.kind === 'out');
    expect((await owner.agent.post(`/company/pos/deposits/moves/${lend.id}/cancel`)).body.error.code).toBe('already_returned');
    // Sans règlement : quantités seules.
    r = (await owner.agent.post('/company/pos/deposits/moves').send({ side: 'customer', kind: 'out', lines: [{ itemId: crate, quantity: 1 }] })).body;
    expect(r.moves[0]).toMatchObject({ settlement: 'none', contact: null });
  });

  it("ajoute la consigne au ticket d'une vente à emporter et la comptabilise au 4194 à la clôture", async () => {
    expect((await owner.agent.post(`/company/pos/deposits/products/${service}`).send({ itemId: bottle })).body.error.code).toBe('not_a_good');
    const linked = (await owner.agent.post(`/company/pos/deposits/products/${beer}`).send({ itemId: bottle, quantity: 1 })).body;
    expect(linked.links).toEqual([expect.objectContaining({ product: 'Bière 65 cl', item: 'Bouteille 65 cl', quantity: 1 })]);
    const cash = (await owner.agent.get('/company/pos/payment-methods')).body[0].id;
    const s2 = (await owner.agent.post(`/company/pos/configs/${config}/sessions`).send({ openingFloat: 0 })).body.session.id;
    expect((await owner.agent.get(`/company/pos/configs/${config}/catalog`)).body.find((p: any) => p.id === beer).deposit).toMatchObject({ itemId: bottle, unitPrice: 150, quantity: 1 });

    const sell = (body: any) => owner.agent.post(`/company/pos/sessions/${s2}/orders`).send({ clientUuid: randomUUID(), ...body });
    // Sur place : pas de consigne.
    expect((await sell({ lines: [{ productId: beer, quantity: 2 }], payments: [{ methodId: cash, amount: 2000 }] })).body).toMatchObject({ totalTtc: 2000, depositTotal: 0, deposits: [] });
    // À emporter : 6 bières + 6 × 150 de consigne ; payer seulement les bières est refusé.
    expect((await sell({ deposit: true, contactId: koffi, lines: [{ productId: beer, quantity: 6 }], payments: [{ methodId: cash, amount: 6000 }] })).body.error.code).toBe('underpaid');
    const t = (await sell({ deposit: true, contactId: koffi, lines: [{ productId: beer, quantity: 6 }], payments: [{ methodId: cash, amount: 7000 }] })).body;
    expect(t).toMatchObject({ totalTtc: 6000, depositTotal: 900, change: 100, deposits: [{ name: 'Bouteille 65 cl', quantity: 6, unitPrice: 150, amount: 900 }] });
    const d = (await owner.agent.get('/company/pos/deposits')).body;
    expect(d.balances.find((b: any) => b.contact === 'Koffi (événements)' && b.itemId === bottle)).toMatchObject({ quantity: 10 });
    const fromTicket = d.moves.find((m: any) => m.fromTicket);
    expect((await owner.agent.post(`/company/pos/deposits/moves/${fromTicket.id}/cancel`)).body.error.code).toBe('linked_to_ticket');
    const z = (await owner.agent.get(`/company/pos/sessions/${s2}/z-report`)).body;
    expect(z).toMatchObject({ deposits: 900, sales: { ttc: 8000 } });

    const before = await ledger('419400');
    expect((await owner.agent.post(`/company/pos/sessions/${s2}/count`).send({ countedCash: 8900 })).body).toMatchObject({ difference: 0 });
    expect((await owner.agent.post(`/company/pos/sessions/${s2}/close`).send({})).body.error).toBeUndefined();
    expect(await ledger('419400')).toBe(before - 900);
  });
});
