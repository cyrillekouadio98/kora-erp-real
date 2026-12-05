import { INestApplication } from '@nestjs/common';
import { createServer, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { config } from '../src/config';
import { createApp, ownerClient, platformUser, resetDb, signup, TIERS } from './helpers';

/** Plateforme FNE simulée : réponses au format de la procédure d'interfaçage de la DGI (mai 2025). */
function fakeFne() {
  const calls: { path: string; auth?: string; body: any }[] = [];
  let next: { status: number; body: unknown } | null = null;
  let seq = 0;
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      calls.push({ path: req.url!, auth: req.headers.authorization, body });
      res.setHeader('content-type', 'application/json');
      if (next) { res.statusCode = next.status; res.end(JSON.stringify(next.body)); next = null; return; }
      seq += 1;
      const token = `019465c1-3f61-766c-9652-${String(seq).padStart(12, '0')}`;
      if (req.url === '/ws/external/invoices/sign') {
        res.end(JSON.stringify({
          ncc: '9606123E', reference: `9606123E26${String(seq).padStart(9, '0')}`, token: `http://54.247.95.108/fr/verification/${token}`, warning: seq > 2, balance_sticker: 180 - seq,
          invoice: { id: `inv-${seq}`, token, amount: 1000, items: body.items.map((it: any, i: number) => ({ id: `item-${seq}-${i}`, description: it.description, quantity: it.quantity })) },
        }));
      } else if (/^\/ws\/external\/invoices\/[^/]+\/refund$/.test(req.url!)) {
        res.statusCode = 201;
        res.end(JSON.stringify({ ncc: '9606123E', reference: `A9606123E26${String(seq).padStart(8, '0')}`, token: `http://54.247.95.108/fr/verification/${token}`, warning: false, balance_sticker: 170 }));
      } else { res.statusCode = 404; res.end('{}'); }
    });
  });
  return { server, calls, failNext: (status: number, body: unknown) => { next = { status, body }; } };
}

describe('Facture normalisée électronique (FNE)', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let rep: request.SuperAgentTest;
  const fne = fakeFne();
  let site: string, client: string, invoice: string;
  const issue = async (contactId: string, lines: any[]) => {
    const d = (await owner.agent.post('/company/sales/documents').send({ type: 'invoice', contactId, lines })).body;
    expect((await owner.agent.post(`/company/sales/documents/${d.id}/validate`)).body.status).toBe('issued');
    return d.id as string;
  };

  beforeAll(async () => {
    await new Promise<void>((r) => fne.server.listen(0, '127.0.0.1', () => r()));
    config.fne.testUrl = `http://127.0.0.1:${(fne.server.address() as AddressInfo).port}/ws`;
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    const roles = (await owner.agent.get('/company/roles')).body;
    const inv = await owner.agent.post('/company/invitations').send({ email: 'rep@test.ci', roleIds: [roles.find((r: any) => r.key === 'sales_rep').id] });
    rep = request.agent(app.getHttpServer()) as unknown as request.SuperAgentTest;
    await rep.post('/invitations/accept').send({ token: new URL(inv.body.inviteUrl).searchParams.get('token'), fullName: 'Commercial', password: 'MotDePasse123' });
    client = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'SOLEMAR-CI', taxId: '8901778V' })).body.id;
    site = (await owner.agent.get('/company/sites')).body.find((s: any) => s.isDefault)?.id ?? (await owner.agent.get('/company/sites')).body[0].id;
  });
  afterAll(async () => { await app.close(); await new Promise((r) => fne.server.close(r)); });

  it('désactivée par défaut, puis paramétrée : clé chiffrée jamais relue, sites rattachés', async () => {
    expect((await owner.agent.get('/company/fne/settings')).status).toBe(403);
    const sales = await platformUser(app, 'sales_admin');
    await sales.agent.put(`/platform/companies/${owner.companyId}/features/fne`).send({ enabled: true });
    expect((await owner.agent.get('/company/fne/settings')).body).toMatchObject({ environment: 'test', keySet: false, prodAvailable: false });
    expect((await owner.agent.put('/company/fne/settings').send({ environment: 'prod' })).body.error.code).toBe('fne_prod_unavailable');
    expect((await rep.put('/company/fne/settings').send({ zeroVatCode: 'TVAC' })).status).toBe(403);
    const s = (await owner.agent.put('/company/fne/settings').send({ apiKey: 'kAF01gEM40r1Uz5WLJn5lxAnGMwVjCME', sites: [{ siteId: site, establishment: 'SIEGE', pointOfSale: 'CAISSE 1' }] })).body;
    expect(s).toMatchObject({ keySet: true, keyHint: 'VjCME'.slice(-4) });
    expect(JSON.stringify(s)).not.toContain('kAF01gEM');
    expect(s.sites.find((x: any) => x.siteId === site)).toMatchObject({ establishment: 'SIEGE', pointOfSale: 'CAISSE 1' });
    const c = await ownerClient();
    const row = (await c.query('SELECT api_key_enc FROM fne_settings WHERE company_id = $1', [owner.companyId])).rows[0];
    await c.end();
    expect(row.api_key_enc).not.toContain('kAF01gEM');
  });

  it('aperçu : ce qui manque avant de certifier', async () => {
    const lonely = (await owner.agent.post('/company/contacts').send({ kind: 'customer', legalType: 'individual', name: 'Awa Koné', phone: '0707070707' })).body.id;
    const d = await issue(lonely, [{ description: 'Coupe', quantity: 1, unitPrice: 5000, vatRate: 18 }]);
    const p = (await owner.agent.get(`/company/fne/documents/${d}`)).body;
    expect(p).toMatchObject({ certified: false, template: 'B2C', paymentMethod: 'deferred' });
    expect(p.problems.join(' ')).toMatch(/NCC de l'entreprise/);
    expect(p.problems.join(' ')).toMatch(/e-mail du client Awa Koné/);
    expect((await owner.agent.post(`/company/fne/documents/${d}/certify`).send({})).body.error.code).toBe('fne_incomplete');
    expect(fne.calls).toHaveLength(0);
    await owner.agent.patch('/company').send({ taxId: '9606123E' });
  });

  it('certifie une facture B2B : sticker (numéro, QR code), solde de stickers, pièce verrouillée', async () => {
    invoice = await issue(client, [
      { description: 'Sac de riz 25 kg', quantity: 30, unitPrice: 20000, discountPct: 10, vatRate: 18, unit: 'sac' },
      { description: 'Huile 5 L', quantity: 20, unitPrice: 12000, discountAmount: 24000, vatRate: 0 },
    ]);
    await owner.agent.post(`/company/sales/documents/${invoice}/payments`).send({ amount: 1000, method: 'mobile_money' });
    expect((await owner.agent.get(`/company/fne/documents/${invoice}`)).body).toMatchObject({ problems: [], template: 'B2B', paymentMethod: 'mobile-money', site: { establishment: 'SIEGE', pointOfSale: 'CAISSE 1' } });
    expect((await rep.post(`/company/fne/documents/${invoice}/certify`).send({})).status).toBe(403);

    const v = (await owner.agent.post(`/company/fne/documents/${invoice}/certify`).send({})).body;
    expect(fne.calls).toHaveLength(1);
    const call = fne.calls[0];
    expect(call.path).toBe('/ws/external/invoices/sign');
    expect(call.auth).toBe('Bearer kAF01gEM40r1Uz5WLJn5lxAnGMwVjCME');
    expect(call.body).toMatchObject({
      invoiceType: 'sale', paymentMethod: 'mobile-money', template: 'B2B', isRne: false, clientNcc: '8901778V', clientCompanyName: 'SOLEMAR-CI', clientEmail: 'contact@tiers.ci',
      clientPhone: '0700000000', pointOfSale: 'CAISSE 1', establishment: 'SIEGE', foreignCurrency: '', foreignCurrencyRate: 0, discount: 0,
      items: [
        { taxes: ['TVA'], description: 'Sac de riz 25 kg', quantity: 30, amount: 20000, discount: 10, measurementUnit: 'sac' },
        { taxes: ['TVAD'], description: 'Huile 5 L', quantity: 20, amount: 12000, discount: 10 },
      ],
    });
    expect(v.fne).toMatchObject({ reference: '9606123E26000000001', environment: 'test', template: 'B2B', verifyUrl: expect.stringMatching(/^http:\/\/54\.247\.95\.108\/fr\/verification\//) });
    expect(v.fne.qr).toMatch(/^data:image\/png;base64,/);
    expect((await owner.agent.get('/company/fne/settings')).body).toMatchObject({ stickerBalance: 179, stickerWarning: false });

    expect((await owner.agent.post(`/company/fne/documents/${invoice}/certify`).send({})).body.error.code).toBe('fne_certified');
    expect(fne.calls).toHaveLength(1);
    expect((await owner.agent.post(`/company/sales/documents/${invoice}/reset-to-draft`)).body.error.code).toBe('fne_certified');
    // Le lien de consultation du client montre aussi le sticker.
    expect((await owner.agent.get(`/company/sales/documents/${invoice}`)).body.fne.reference).toBe('9606123E26000000001');
  });

  it('type de client : administration publique (B2G), client étranger (B2F)', async () => {
    const gov = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'Mairie de Cocody', publicBody: true })).body;
    expect(gov.publicBody).toBe(true);
    const foreign = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'Dupont SARL', countryCode: 'FR', taxId: 'FR40303265045' })).body.id;
    const a = await issue(gov.id, [{ description: 'Étude', quantity: 1, unitPrice: 100000, vatRate: 18 }]);
    const b = await issue(foreign, [{ description: 'Export', quantity: 1, unitPrice: 100000, vatRate: 0 }]);
    expect((await owner.agent.get(`/company/fne/documents/${a}`)).body.template).toBe('B2G');
    expect((await owner.agent.get(`/company/fne/documents/${b}`)).body.template).toBe('B2F');
    await owner.agent.post(`/company/fne/documents/${a}/certify`).send({ paymentMethod: 'transfer' });
    expect(fne.calls.at(-1)!.body).toMatchObject({ template: 'B2G', paymentMethod: 'transfer' });
    expect(fne.calls.at(-1)!.body.clientNcc).toBeUndefined();
  });

  it('refus de la plateforme : message lisible, rien n’est enregistré', async () => {
    const d = await issue(client, [{ description: 'Prestation', quantity: 1, unitPrice: 50000, vatRate: 18 }]);
    fne.failNext(400, { message: 'Point of sale is not valid', error: 'bad_request', statusCode: 400 });
    const r = (await owner.agent.post(`/company/fne/documents/${d}/certify`).send({})).body;
    expect(r.error).toMatchObject({ code: 'fne_rejected', message: expect.stringMatching(/Point of sale is not valid/) });
    fne.failNext(401, { message: 'Invalid API Key', error: 'unauthorized_exception', statusCode: 401 });
    expect((await owner.agent.post(`/company/fne/documents/${d}/certify`).send({})).body.error.code).toBe('fne_unauthorized');
    expect((await owner.agent.get(`/company/sales/documents/${d}`)).body.fne).toBeNull();
  });

  it('avoir : articles repris en quantité, sur la facture certifiée', async () => {
    const cn = (await owner.agent.post(`/company/sales/documents/${invoice}/credit-note`)).body;
    // Avoir partiel : 3 sacs de riz rendus, l'huile n'est pas reprise.
    await owner.agent.patch(`/company/sales/documents/${cn.id}`).send({ lines: [{ description: 'Sac de riz 25 kg', quantity: 3, unitPrice: 20000, discountPct: 10, vatRate: 18, unit: 'sac' }] });
    expect((await owner.agent.post(`/company/sales/documents/${cn.id}/validate`)).body.status).toBe('issued');
    const v = (await owner.agent.post(`/company/fne/documents/${cn.id}/certify`).send({})).body;
    const call = fne.calls.at(-1)!;
    expect(call.path).toBe('/ws/external/invoices/inv-1/refund');
    expect(call.body).toEqual({ items: [{ id: 'item-1-0', quantity: 3 }] });
    expect(v.fne.reference).toMatch(/^A9606123E26/);
    expect((await owner.agent.get('/company/fne/settings')).body.stickerBalance).toBe(170);

    // Un avoir à un autre prix ne passe pas : la FNE ne reprend que des quantités.
    const cn2 = (await owner.agent.post(`/company/sales/documents/${invoice}/credit-note`)).body;
    await owner.agent.patch(`/company/sales/documents/${cn2.id}`).send({ lines: [{ description: 'Sac de riz 25 kg', quantity: 1, unitPrice: 15000, discountPct: 10, vatRate: 18 }] });
    await owner.agent.post(`/company/sales/documents/${cn2.id}/validate`);
    const calls = fne.calls.length;
    expect((await owner.agent.post(`/company/fne/documents/${cn2.id}/certify`).send({})).body.error.code).toBe('fne_credit_mismatch');
    expect((await owner.agent.get(`/company/fne/documents/${cn2.id}`)).body.problems.join(' ')).toMatch(/ne reprend pas un article de la facture/);
    // Ni plus que ce qui reste : 30 sacs vendus, 3 déjà repris.
    await owner.agent.post(`/company/sales/documents/${cn2.id}/reset-to-draft`);
    await owner.agent.patch(`/company/sales/documents/${cn2.id}`).send({ lines: [{ description: 'Sac de riz 25 kg', quantity: 28, unitPrice: 20000, discountPct: 10, vatRate: 18 }] });
    await owner.agent.post(`/company/sales/documents/${cn2.id}/validate`);
    expect((await owner.agent.get(`/company/fne/documents/${cn2.id}`)).body.problems.join(' ')).toMatch(/dépasse ce qui reste à reprendre/);
    expect(fne.calls.length).toBe(calls);
    expect((await owner.agent.post(`/company/sales/documents/${cn.id}/reset-to-draft`)).body.error.code).toBe('fne_certified');
  });
  it('tableau de bord, suivi et analyse : certifiées, en attente, du jour', async () => {
    const certified = (await owner.agent.get('/company/fne/documents?status=certified')).body;
    const pending = (await owner.agent.get('/company/fne/documents?status=pending')).body;
    expect(certified.every((d: any) => d.fneReference)).toBe(true);
    expect(pending.every((d: any) => !d.fneReference)).toBe(true);
    const inv = certified.filter((d: any) => d.type === 'invoice'), cns = certified.filter((d: any) => d.type === 'credit_note');
    expect(inv.find((d: any) => d.id === invoice)).toMatchObject({ customerName: 'SOLEMAR-CI', template: 'B2B', environment: 'test', paymentMethod: 'mobile-money' });
    expect(cns).toHaveLength(1);
    expect(pending.some((d: any) => d.type === 'credit_note')).toBe(true);
    expect((await owner.agent.get('/company/fne/documents?status=pending&type=invoice')).body.every((d: any) => d.type === 'invoice')).toBe(true);
    expect((await owner.agent.get('/company/fne/documents?status=certified&q=SOLEMAR')).body.length).toBeGreaterThan(0);

    const sum = (l: any[]) => l.reduce((a, d) => a + d.totalTtc, 0);
    const b = (await owner.agent.get('/company/fne/dashboard')).body;
    expect(b).toMatchObject({ environment: 'test', keySet: true, stickerBalance: 170 });
    expect(b.invoices.certified).toEqual({ count: inv.length, amount: sum(inv) });
    expect(b.invoices.today).toEqual(b.invoices.certified);
    expect(b.creditNotes.certified).toEqual({ count: 1, amount: sum(cns) });
    const pInv = pending.filter((d: any) => d.type === 'invoice');
    expect(b.invoices.pending).toEqual({ count: pInv.length, amount: sum(pInv) });
    expect(b.invoices.rate).toBe(Math.round((inv.length / (inv.length + pInv.length)) * 100));
    expect(b.totals.certified).toBe(sum(inv) - sum(cns));

    const a = (await owner.agent.get(`/company/fne/analysis?from=${new Date().toISOString().slice(0, 10)}`)).body;
    expect(a.months).toHaveLength(1);
    expect(a.months[0]).toMatchObject({ invoices: inv.length, creditNotes: 1 });
    expect(a.byTemplate.reduce((x: number, r: any) => x + r.count, 0)).toBe(certified.length);
    expect(a.bySite[0].amount).toBe(sum(inv) - sum(cns));
    expect((await owner.agent.get('/company/fne/analysis')).status).toBe(400);
    // Le commercial suit la FNE (lecture des ventes).
    expect((await rep.get('/company/fne/dashboard')).status).toBe(200);
  });
});
