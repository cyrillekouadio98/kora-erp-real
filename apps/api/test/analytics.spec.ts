import { INestApplication } from '@nestjs/common';
import { createApp, ownerClient, platformUser, resetDb, signup } from './helpers';

describe('Comptabilité analytique', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  const year = Number(new Date().toISOString().slice(0, 4)) - 1;
  const from = `${year}-01-01`, to = `${year}-12-31`;
  let axis: string, nord: string, sud: string;
  async function entry(date: string, label: string, lines: { account: string; debit?: number; credit?: number }[]) {
    const e = await owner.agent.post('/company/accounting/entries').send({ date, label, lines: lines.map((l) => ({ label, ...l })) });
    await owner.agent.post(`/company/accounting/entries/${e.body.id}/post`);
    return e.body.id as string;
  }

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    await entry(`${year}-03-01`, 'Vente agence nord', [{ account: '571100', debit: 800_000 }, { account: '701000', credit: 800_000 }]);
    await entry(`${year}-03-02`, 'Vente agence sud', [{ account: '571100', debit: 300_000 }, { account: '706000', credit: 300_000 }]);
    await entry(`${year}-03-05`, 'Loyer', [{ account: '622200', debit: 200_000 }, { account: '571100', credit: 200_000 }]);
    await entry(`${year}-03-31`, 'Salaires', [{ account: '661000', debit: 400_000 }, { account: '422000', credit: 400_000 }]);
    // Une écriture contre-passée et sa contre-passation sont hors analytique.
    const wrong = await entry(`${year}-04-01`, 'Erreur', [{ account: '605000', debit: 99_000 }, { account: '571100', credit: 99_000 }]);
    await owner.agent.post(`/company/accounting/entries/${wrong}/reverse`).send({ reason: 'Saisie en double' });
  });
  afterAll(async () => { await app.close(); });

  it("reste fermée tant que la fonctionnalité n'est pas activée", async () => {
    expect((await owner.agent.get('/company/accounting/analytics/axes')).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    await sales.agent.put(`/platform/companies/${owner.companyId}/features/analytics`).send({ enabled: true });
  });

  it('crée un axe et ses sections', async () => {
    axis = (await owner.agent.post('/company/accounting/analytics/axes').send({ name: 'Agences' })).body.id;
    expect((await owner.agent.post('/company/accounting/analytics/axes').send({ name: 'agences' })).body.error.code).toBe('axis_exists');
    nord = (await owner.agent.post(`/company/accounting/analytics/axes/${axis}/sections`).send({ code: 'nord', name: 'Agence Nord' })).body.id;
    sud = (await owner.agent.post(`/company/accounting/analytics/axes/${axis}/sections`).send({ code: 'SUD', name: 'Agence Sud' })).body.id;
    expect((await owner.agent.post(`/company/accounting/analytics/axes/${axis}/sections`).send({ code: 'NORD', name: 'Doublon' })).body.error.code).toBe('section_exists');
    const axes = (await owner.agent.get('/company/accounting/analytics/axes')).body;
    expect(axes[0].sections.map((s: any) => s.code)).toEqual(['NORD', 'SUD']);
  });

  it('ventile des lignes entières, répartit une ligne, applique les règles', async () => {
    const lines = (await owner.agent.get('/company/accounting/analytics/lines').query({ axisId: axis, from, to })).body;
    expect(lines.map((l: any) => l.account).sort()).toEqual(['605000', '622200', '661000', '701000', '706000']); // sans la contre-passation
    const id = (acc: string) => lines.find((l: any) => l.account === acc).id;

    expect((await owner.agent.post('/company/accounting/analytics/allocate').send({ axisId: axis, sectionId: nord, lineIds: [id('701000'), id('605000')] })).body).toEqual({ ok: true, lines: 2 });
    // Le loyer : 150 000 au nord, 50 000 au sud ; trop réparti, refusé.
    expect((await owner.agent.put(`/company/accounting/analytics/lines/${id('622200')}`).send({ axisId: axis, parts: [{ sectionId: nord, amount: 150_000 }, { sectionId: sud, amount: 60_000 }] })).body.error.code).toBe('over_allocated');
    expect((await owner.agent.put(`/company/accounting/analytics/lines/${id('622200')}`).send({ axisId: axis, parts: [{ sectionId: nord, amount: 150_000 }, { sectionId: sud, amount: 50_000 }] })).body).toMatchObject({ allocated: 200_000, open: 0 });
    // Règle : les comptes 706 vont au sud.
    expect((await owner.agent.post('/company/accounting/analytics/rules').send({ axisId: axis, account: '706000', sectionId: sud })).body.account).toBe('706');
    expect((await owner.agent.post('/company/accounting/analytics/rules/apply').send({ axisId: axis, from, to })).body).toMatchObject({ lines: 1, remaining: 1 });

    const open = (await owner.agent.get('/company/accounting/analytics/lines').query({ axisId: axis, from, to })).body;
    expect(open.map((l: any) => l.account)).toEqual(['661000']);
  });

  it('résultat par section : la somme des sections et du non-ventilé égale le compte de résultat', async () => {
    const r = (await owner.agent.get('/company/accounting/analytics/report').query({ axisId: axis, from, to })).body;
    const col = (code: string | null) => r.columns.find((c: any) => c.code === code);
    // L'écriture erronée (605) est contre-passée l'année suivante : elle reste une charge de l'exercice, ventilée au nord.
    expect(col('NORD')).toMatchObject({ income: 800_000, charges: 249_000, result: 551_000 });
    expect(col('SUD')).toMatchObject({ income: 300_000, charges: 50_000, result: 250_000 });
    expect(col(null)).toMatchObject({ name: 'Non ventilé', income: 0, charges: 400_000, result: -400_000 });
    expect(r.total).toMatchObject({ income: 1_100_000, charges: 699_000, result: 401_000 });
    const is = (await owner.agent.get('/company/accounting/income-statement').query({ from, to })).body;
    expect(is.result).toBe(r.total.result);
    expect(r.coverage).toBe(78); // 400 000 non ventilés sur 1 799 000

    // Sur une période qui contient aussi la contre-passation, elle reprend la ventilation en sens inverse : le nord retrouve 150 000.
    const both = (await owner.agent.get('/company/accounting/analytics/report').query({ axisId: axis, from, to: new Date().toISOString().slice(0, 10) })).body;
    expect(both.columns.find((c: any) => c.code === 'NORD')).toMatchObject({ charges: 150_000 });
    expect(both.columns.find((c: any) => c.code === null)).toMatchObject({ charges: 400_000 });
  });

  it('une ligne ventilée reste verrouillée ; une ligne en brouillon ne se ventile pas', async () => {
    const d = await owner.agent.post('/company/accounting/entries').send({ date: `${year}-05-01`, label: 'Brouillon', lines: [
      { account: '622200', label: 'x', debit: 10 }, { account: '571100', label: 'x', credit: 10 }] });
    const draftLine = d.body.lines[0].id;
    expect((await owner.agent.post('/company/accounting/analytics/allocate').send({ axisId: axis, sectionId: nord, lineIds: [draftLine] })).body.error.code).toBe('line_not_posted');
    const c = await ownerClient();
    try { expect((await c.query("SELECT count(*)::int AS n FROM analytic_allocation")).rows[0].n).toBe(5); } finally { await c.end(); }
  });
});
