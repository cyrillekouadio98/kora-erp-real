import { INestApplication } from '@nestjs/common';
import { computeCashFlow } from '../src/modules/accounting/cash-flow.service';
import { createApp, platformUser, resetDb, signup, TIERS } from './helpers';

describe('Tableau des flux de trésorerie', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let customer: string;
  const year = Number(new Date().toISOString().slice(0, 4)) - 1; // exercice passé : pas de date future
  const d = (md: string) => `${year}-${md}`;

  async function entry(date: string, label: string, lines: any[], journal = 'OD') {
    const e = await owner.agent.post('/company/accounting/entries').send({ journal, date, label, lines });
    expect(e.status).toBe(201);
    const p = await owner.agent.post(`/company/accounting/entries/${e.body.id}/post`);
    expect(p.body.status).toBe('posted');
  }

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    customer = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'Client Flux' })).body.id;
  });
  afterAll(async () => { await app.close(); });

  it('range chaque mouvement dans sa rubrique ; la variation égale celle de la trésorerie', () => {
    const m = (code: string, debit: number, credit: number) => ({ code, debit, credit });
    const r = computeCashFlow([
      m('701000', 0, 1000), m('601000', 400, 0), m('681300', 100, 0), m('284400', 0, 100), // résultat 500, dotation 100
      m('411000', 1000, 700), m('401000', 300, 400), m('310000', 50, 0), m('603100', 0, 50),
      m('244000', 600, 0), m('162000', 200, 500), m('101000', 0, 1000),
      m('521000', 1000 + 700 + 500, 300 + 600 + 200), // trésorerie : ignorée par le calcul
    ]);
    expect(r.result).toBe(550); // 1000 − 400 + 50 (variation de stock) − 100
    expect(r.values).toMatchObject({ FA: 650, FC: -50, FD: -300, FE: 100, FG: -600, FO: 500, FQ: -200, FK: 1000 });
    expect(r.ZB).toBe(400);
    expect(r.ZG).toBe(1100); // = 2200 − 1100 au compte 521
  });

  it("reste fermé tant que la fonctionnalité n'est pas activée", async () => {
    const q = { from: d('01-01'), to: d('12-31') };
    expect((await owner.agent.get('/company/accounting/cash-flow').query(q)).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    expect((await sales.agent.put(`/platform/companies/${owner.companyId}/features/cash_flow`).send({ enabled: true })).body).toEqual({ ok: true });
    expect((await owner.agent.get('/company/accounting/cash-flow').query(q)).status).toBe(200);
  });

  it("calcule le TFT d'un exercice à partir des écritures et concorde avec la trésorerie du bilan", async () => {
    await entry(d('01-01'), 'À-nouveaux', [{ account: '521000', label: 'Banque', debit: 1000000 }, { account: '101000', label: 'Capital', credit: 1000000 }], 'AN');
    await entry(d('02-10'), 'Facture', [{ account: '411000', contactId: customer, label: 'Facture', debit: 500000 }, { account: '701000', label: 'Ventes', credit: 500000 }]);
    await entry(d('03-05'), 'Encaissement', [{ account: '521000', label: 'Encaissement', debit: 300000 }, { account: '411000', contactId: customer, label: 'Encaissement', credit: 300000 }]);
    await entry(d('04-01'), 'Achats', [{ account: '601000', label: 'Achats', debit: 200000 }, { account: '401000', label: 'Fournisseur', credit: 200000 }]);
    await entry(d('04-20'), 'Paiement fournisseur', [{ account: '401000', label: 'Fournisseur', debit: 150000 }, { account: '521000', label: 'Banque', credit: 150000 }]);
    await entry(d('05-02'), 'Matériel', [{ account: '244000', label: 'Ordinateurs', debit: 600000 }, { account: '521000', label: 'Banque', credit: 600000 }]);
    await entry(d('06-01'), 'Emprunt', [{ account: '521000', label: 'Fonds reçus', debit: 400000 }, { account: '162000', label: 'Emprunt', credit: 400000 }]);
    await entry(d('09-01'), 'Remboursement', [{ account: '162000', label: 'Échéance', debit: 100000 }, { account: '521000', label: 'Banque', credit: 100000 }]);
    await entry(d('12-31'), 'Dotation', [{ account: '681300', label: 'Dotation', debit: 120000 }, { account: '284400', label: 'Amortissement', credit: 120000 }]);

    const r = (await owner.agent.get('/company/accounting/cash-flow').query({ from: d('01-01'), to: d('12-31') })).body;
    const n = r.current;
    expect(n.ZA).toBe(1000000); // l'à-nouveau ouvre la trésorerie
    expect(n.result).toBe(180000); // 500 000 − 200 000 − 120 000
    expect(n.values).toMatchObject({ FA: 300000, FD: -200000, FE: 50000, FG: -600000, FO: 400000, FQ: -100000, FK: 0 });
    expect(n.ZB).toBe(150000);
    expect(n.ZC).toBe(-600000);
    expect(n.ZF).toBe(300000);
    expect(n.ZG).toBe(-150000);
    expect(n.ZH).toBe(850000);
    expect(n.closingTreasury).toBe(850000);
    expect(n.balanced).toBe(true);
    expect(r.previous).toMatchObject({ ZA: 0, ZG: 0, ZH: 0 });
    expect(r.lines.map((l: any) => l.key)).toHaveLength(17);

    expect((await owner.agent.get('/company/accounting/cash-flow').query({ from: d('12-31'), to: d('01-01') })).body.error.code).toBe('invalid_period');
  });
});
