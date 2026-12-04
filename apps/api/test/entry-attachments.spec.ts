import { INestApplication } from '@nestjs/common';
import { createApp, platformUser, resetDb, signup } from './helpers';

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);

describe('Pièces justificatives des écritures', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  const year = Number(new Date().toISOString().slice(0, 4)) - 1;

  async function entry(date: string, label: string, post = true) {
    const e = await owner.agent.post('/company/accounting/entries').send({ date, label, lines: [
      { account: '622200', label, debit: 100000 }, { account: '401000', label, credit: 100000 }] });
    if (post) await owner.agent.post(`/company/accounting/entries/${e.body.id}/post`);
    return e.body.id as string;
  }
  const attach = (id: string, buf: Buffer, type: string, name: string) =>
    owner.agent.post(`/company/accounting/entries/${id}/attachments`).query({ name }).set('content-type', type).send(buf);

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
  });
  afterAll(async () => { await app.close(); });

  it("reste fermé tant que la fonctionnalité n'est pas activée", async () => {
    const id = await entry(`${year}-03-01`, 'Loyer de mars');
    expect((await attach(id, PDF, 'application/pdf', 'loyer.pdf')).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    expect((await sales.agent.put(`/platform/companies/${owner.companyId}/features/entry_attachments`).send({ enabled: true })).body).toEqual({ ok: true });
  });

  it('joint, liste, ouvre et retire une pièce ; contrôle le type ; compte les pièces dans la liste des écritures', async () => {
    const id = await entry(`${year}-04-01`, 'Loyer avril');
    const a = await attach(id, PDF, 'application/pdf', 'Quittance avril.pdf');
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ name: 'Quittance avril.pdf', mime: 'application/pdf', size: PDF.length });
    expect((await attach(id, PNG, 'image/png', 'recu.png')).status).toBe(201);
    expect((await attach(id, PDF, 'image/png', 'faux.png')).body.error.code).toBe('invalid_attachment');

    const list = (await owner.agent.get(`/company/accounting/entries/${id}/attachments`)).body;
    expect(list.map((x: any) => x.name)).toEqual(['Quittance avril.pdf', 'recu.png']);
    const file = await owner.agent.get(`/api${list[0].url}`.replace('/api', '')).buffer(true).parse((res, cb) => { const d: Buffer[] = []; res.on('data', (c: Buffer) => d.push(c)); res.on('end', () => cb(null, Buffer.concat(d))); });
    expect(file.headers['content-type']).toBe('application/pdf');
    expect(Buffer.compare(file.body, PDF)).toBe(0);

    const entries = (await owner.agent.get('/company/accounting/entries').query({ q: 'Loyer avril' })).body;
    expect(entries[0].attachments).toBe(2);

    expect((await owner.agent.delete(`/company/accounting/attachments/${list[1].id}`)).body).toEqual({ ok: true });
    expect((await owner.agent.get(`/company/accounting/entries/${id}/attachments`)).body).toHaveLength(1);
  });

  it('la copie remise en brouillon garde ses pièces ; une période clôturée archive les pièces', async () => {
    const id = await entry(`${year}-05-01`, 'Loyer mai');
    await attach(id, PDF, 'application/pdf', 'mai.pdf');
    const copy = await owner.agent.post(`/company/accounting/entries/${id}/reset-to-draft`);
    expect(copy.body.status).toBe('draft');
    expect((await owner.agent.get(`/company/accounting/entries/${copy.body.id}/attachments`)).body.map((x: any) => x.name)).toEqual(['mai.pdf']);

    expect((await owner.agent.delete(`/company/accounting/entries/${copy.body.id}`)).body).toEqual({ ok: true }); // la pièce part avec le brouillon
    const locked = await owner.agent.post('/company/accounting/lock').send({ until: `${year}-06-30` });
    expect(locked.body.error).toBeUndefined();
    const old = (await owner.agent.get(`/company/accounting/entries/${id}/attachments`)).body[0];
    expect((await owner.agent.delete(`/company/accounting/attachments/${old.id}`)).body.error.code).toBe('period_locked');
    // Ajouter une pièce à une écriture d'une période clôturée reste possible (archivage).
    expect((await attach(id, PNG, 'image/png', 'complement.png')).status).toBe(201);
  });
});
