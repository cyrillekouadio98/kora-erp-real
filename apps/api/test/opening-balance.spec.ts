import { INestApplication } from '@nestjs/common';
import { createApp, platformUser, resetDb, signup, TIERS } from './helpers';

describe("Import de la balance d'ouverture", () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let client: string, fournisseur: string;
  const year = Number(new Date().toISOString().slice(0, 4));
  const date = `${year}-01-01`;
  const send = (body: object) => owner.agent.post('/company/accounting/opening-balance').send(body);
  const balance = (lines: unknown[]) => send({ date, lines });

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    client = (await owner.agent.post('/company/contacts').send({ kind: 'customer', name: 'Client Ouverture', ...TIERS })).body.id;
    fournisseur = (await owner.agent.post('/company/contacts').send({ kind: 'supplier', name: 'Fournisseur Ouverture', ...TIERS, taxId: '7654321B' })).body.id;
    // Un à-nouveau déjà passé à l'ouverture (solde initial de la banque, contrepartie capital).
    const an = await owner.agent.post('/company/accounting/entries').send({ journal: 'AN', date, label: 'Solde initial banque', lines: [
      { account: '521000', label: 'Banque', debit: 300000 }, { account: '101000', label: 'Capital', credit: 300000 }] });
    await owner.agent.post(`/company/accounting/entries/${an.body.id}/post`);
  });
  afterAll(async () => { await app.close(); });

  const FILE = () => [
    { line: 2, account: '101000', name: 'Capital social', credit: 1_000_000 },
    { line: 3, account: '521000', name: 'Banques', debit: 500_000 },
    { line: 4, account: '521800', name: 'Banque Atlantique', debit: 100_000 },
    { line: 5, account: '241000', name: 'Matériel', debit: 400_000 },
    { line: 6, account: '411000', name: 'Clients', contactId: client, debit: 200_000 },
    { line: 7, account: '401000', name: 'Fournisseurs', contactId: fournisseur, credit: 150_000 },
    { line: 8, account: '601000', name: 'Achats', debit: 50_000 },
    { line: 9, account: '701000', name: 'Ventes', credit: 100_000 },
  ];

  it("reste fermé tant que la fonctionnalité n'est pas activée", async () => {
    expect((await balance(FILE())).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    expect((await sales.agent.put(`/platform/companies/${owner.companyId}/features/opening_balance_import`).send({ enabled: true })).body).toEqual({ ok: true });
  });

  it('refuse une balance déséquilibrée, un compte sans parent ou un tiers hors classe 4', async () => {
    const unbalanced = await balance([...FILE(), { line: 10, account: '571000', debit: 1 }]);
    expect(unbalanced.body.error.code).toBe('unbalanced_balance');
    const bad = await balance([...FILE(), { line: 10, account: '991000', debit: 5 }, { line: 11, account: '601000', contactId: client, credit: 5 }]);
    expect(bad.body.error.code).toBe('invalid_balance');
    expect(bad.body.error.message).toMatch(/ligne 10.*classe 9/);
    expect(bad.body.error.message).toMatch(/ligne 11.*classe 4/);
  });

  it("crée l'écriture d'à-nouveaux en brouillon : comptes créés, gestion en résultat, à-nouveaux existants déduits", async () => {
    const before = (await owner.agent.get('/company/accounting/opening-balance').query({ date })).body;
    expect(before.imported).toBeNull();
    expect(before.existing).toEqual(expect.arrayContaining([expect.objectContaining({ account: '521000', balance: 300000 })]));

    const r = await balance(FILE());
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ accountsCreated: [{ code: '521800', name: 'Banque Atlantique' }], result: 50_000, deducted: 2, totalDebit: 1_250_000, totalCredit: 1_250_000 });

    const e = (await owner.agent.get(`/company/accounting/entries/${r.body.id}`)).body;
    expect(e).toMatchObject({ journal: 'AN', status: 'draft', reference: 'BALANCE-OUVERTURE' });
    const net = (acc: string) => e.lines.filter((l: any) => l.account === acc).reduce((s: number, l: any) => s + l.debit - l.credit, 0);
    expect(net('521000')).toBe(200_000); // 500 000 au fichier − 300 000 déjà passés
    expect(net('101000')).toBe(-700_000);
    expect(net('131000')).toBe(-50_000); // bénéfice : 100 000 de ventes − 50 000 d'achats
    expect(net('601000')).toBe(0);
    expect(e.lines.find((l: any) => l.account === '411000').contactId).toBe(client);

    // Une seule balance par date tant que la première n'est pas supprimée.
    expect((await balance(FILE())).body.error.code).toBe('opening_exists');

    // Validée, la balance donne au jour d'ouverture exactement les soldes du fichier.
    expect((await owner.agent.post(`/company/accounting/entries/${r.body.id}/post`)).body.status).toBe('posted');
    const tb = (await owner.agent.get('/company/accounting/trial-balance').query({ from: date, to: date })).body;
    const solde = (acc: string) => { const a = tb.accounts.find((x: any) => x.account === acc); return a ? a.closingDebit - a.closingCredit : 0; };
    expect([solde('101000'), solde('521000'), solde('521800'), solde('241000'), solde('411000'), solde('401000'), solde('131000')])
      .toEqual([-1_000_000, 500_000, 100_000, 400_000, 200_000, -150_000, -50_000]);
    const tiers = (await owner.agent.get('/company/accounting/third-party-ledger').query({ kind: 'customer', from: date, to: date })).body;
    expect(tiers.parties.find((p: any) => p.id === client).closing).toBe(200_000);
  });

  it('refuse une date dans une période clôturée', async () => {
    await owner.agent.post('/company/accounting/lock').send({ until: `${year - 1}-12-31` });
    expect((await send({ date: `${year - 1}-06-30`, lines: FILE() })).body.error.code).toBe('period_locked');
  });
});
