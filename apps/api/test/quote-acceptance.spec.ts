import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { createApp, ownerClient, platformUser, resetDb, signup, TIERS } from './helpers';

describe('Acceptation des devis en ligne', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let customer: string;
  const pub = () => request(app.getHttpServer());
  /** Devis validé et envoyé : jeton du lien de consultation tiré de l'e-mail. */
  const sendQuote = async () => {
    const q = await owner.agent.post('/company/sales/documents').send({ type: 'quote', contactId: customer, lines: [{ description: 'Installation réseau', quantity: 1, unitPrice: 500000, vatRate: 18 }] });
    await owner.agent.post(`/company/sales/documents/${q.body.id}/validate`);
    await owner.agent.post(`/company/sales/documents/${q.body.id}/send`).send({});
    const c = await ownerClient();
    const m = (await c.query(`SELECT text_body FROM email_message WHERE kind = 'sales_document' AND entity_id = $1 ORDER BY created_at DESC LIMIT 1`, [q.body.id])).rows[0];
    await c.end();
    return { id: q.body.id as string, token: decodeURIComponent(/\/document\?token=([^\s]+)/.exec(m.text_body)![1]), text: m.text_body as string };
  };
  const mails = async (id: string) => {
    const c = await ownerClient();
    try { return (await c.query(`SELECT to_address, subject, text_body FROM email_message WHERE kind = 'quote_decision' AND entity_id = $1`, [id])).rows; } finally { await c.end(); }
  };

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    customer = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'Clinique Les Palmiers', email: 'direction@palmiers.ci' })).body.id;
  });
  afterAll(async () => { await app.close(); });

  it("sans la fonctionnalité, le lien reste en lecture seule", async () => {
    const q = await sendQuote();
    expect((await pub().get('/public/document').query({ token: q.token })).body.quote).toBeNull();
    expect((await pub().post('/public/document/accept').send({ token: q.token, name: 'Dr Koné', consent: true })).status).toBe(404);
    const sales = await platformUser(app, 'sales_admin');
    expect((await sales.agent.put(`/platform/companies/${owner.companyId}/features/quote_acceptance`).send({ enabled: true })).body).toEqual({ ok: true });
  });

  it('le client accepte avec « Bon pour accord » ; la décision est conservée et le vendeur prévenu', async () => {
    const q = await sendQuote();
    expect(q.text).toContain('Vous pouvez l\'accepter ou le refuser en ligne');
    expect((await pub().get('/public/document').query({ token: q.token })).body.quote).toEqual({ canDecide: true, expired: false, decision: null });
    expect((await pub().post('/public/document/accept').send({ token: q.token, name: 'Dr Koné' })).status).toBe(400);
    expect((await pub().post('/public/document/accept').send({ token: q.token.slice(0, -2) + 'xx', name: 'Dr Koné', consent: true })).status).toBe(404);

    const r = await pub().post('/public/document/accept').send({ token: q.token, name: 'Dr Aïcha Koné', comment: 'Intervention le 15 si possible', consent: true });
    expect(r.body).toMatchObject({ status: 'accepted', quote: { canDecide: false, decision: { status: 'accepted', name: 'Dr Aïcha Koné', comment: 'Intervention le 15 si possible' } } });
    expect((await pub().post('/public/document/refuse').send({ token: q.token, name: 'Dr Aïcha Koné' })).body.error.code).toBe('already_decided');

    const doc = (await owner.agent.get(`/company/sales/documents/${q.id}`)).body;
    expect(doc).toMatchObject({ status: 'accepted', onlineDecision: { name: 'Dr Aïcha Koné', comment: 'Intervention le 15 si possible' } });
    const [m] = await mails(q.id);
    expect(m.subject).toMatch(/^Devis DEV-.* accepté par Clinique Les Palmiers$/);
    expect(m.text_body).toContain('« Intervention le 15 si possible »');
    // Le devis accepté se transforme comme d'habitude.
    expect((await owner.agent.post(`/company/sales/documents/${q.id}/order`)).body.type).toBe('order');
  });

  it('refus motivé facultatif ; devis expiré ou déjà traité en interne', async () => {
    const q = await sendQuote();
    const r = await pub().post('/public/document/refuse').send({ token: q.token, name: 'M. Yao' });
    expect(r.body).toMatchObject({ status: 'refused', quote: { decision: { status: 'refused', name: 'M. Yao', comment: null } } });
    expect((await mails(q.id))[0].subject).toMatch(/refusé par Clinique Les Palmiers$/);

    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const old = await sendQuote();
    const c = await ownerClient();
    await c.query('UPDATE sales_document SET valid_until = $1 WHERE id = $2', [yesterday, old.id]);
    await c.end();
    expect((await pub().get('/public/document').query({ token: old.token })).body.quote).toMatchObject({ canDecide: false, expired: true });
    expect((await pub().post('/public/document/accept').send({ token: old.token, name: 'M. Yao', consent: true })).body.error.code).toBe('quote_expired');

    const internal = await sendQuote();
    await owner.agent.post(`/company/sales/documents/${internal.id}/accept`);
    expect((await pub().post('/public/document/accept').send({ token: internal.token, name: 'M. Yao', consent: true })).body.error.code).toBe('invalid_state');
  });
});
