import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { consumption } from '../src/modules/fleet/consumption';
import { createApp, ownerClient, platformUser, resetDb, signup, uniqueEmail } from './helpers';

const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

/** Gestion de flotte : véhicules, échéances, dépenses (payées en trésorerie ou non) et analyse. */
describe('Gestion de flotte', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let sales: Awaited<ReturnType<typeof platformUser>>;
  let reader: ReturnType<typeof request.agent>;
  const acc: Record<string, string> = {};
  let driver: string, hilux: string, moto: string;

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    sales = await platformUser(app, 'sales_admin');
    await owner.agent.post('/company/subscription/change').send({ planCode: 'premium', billingCycle: 'monthly' });
    for (const a of (await owner.agent.get('/company/treasury/accounts')).body) acc[a.kind] = a.id;
    await owner.agent.patch(`/company/treasury/accounts/${acc.cash}`).send({ openingBalance: 500_000, openingDate: day(-200) });
    driver = (await owner.agent.post('/company/employees').send({ firstName: 'Koffi', lastName: 'Yao', hireDate: '2024-01-15', baseSalary: 150_000 })).body.id;
    const role = await owner.agent.post('/company/roles').send({ name: 'Logistique (lecture)', permissions: ['purchases.read'] });
    const inv = await owner.agent.post('/company/invitations').send({ email: uniqueEmail('logistique'), roleIds: [role.body.id] });
    reader = request.agent(app.getHttpServer());
    await reader.post('/invitations/accept').send({ token: new URL(inv.body.inviteUrl).searchParams.get('token'), fullName: 'Awa Bamba', password: 'MotDePasse123' });
  });
  afterAll(async () => { await app.close(); });

  it('consommation aux 100 km : litres après le premier plein sur les km parcourus', () => {
    expect(consumption([{ odometer: 10_000, liters: 50 }, { odometer: 10_500, liters: 40 }, { odometer: 11_000, liters: 45 }])).toBe(8.5);
    expect(consumption([{ odometer: 10_000, liters: 50 }])).toBeNull();
    expect(consumption([{ odometer: null, liters: 50 }, { odometer: 10_000, liters: 30 }])).toBeNull();
  });

  it("reste fermée tant que la fonctionnalité n'est pas activée", async () => {
    expect((await owner.agent.get('/company/fleet')).body.error.code).toBe('feature_not_enabled');
  });

  it('enregistre les véhicules, refuse une immatriculation en double', async () => {
    await sales.agent.put(`/platform/companies/${owner.companyId}/features/fleet`).send({ enabled: true });
    const opts = (await owner.agent.get('/company/fleet/options')).body;
    expect(opts.drivers.map((d: any) => d.name)).toEqual(['Koffi Yao']);
    expect(opts.canPay).toBe(true);
    expect(opts.defaultSiteId).toBeTruthy();
    const h = await owner.agent.post('/company/fleet/vehicles').send({ plate: '1234 ab 01', kind: 'pickup', make: 'Toyota', model: 'Hilux', fuel: 'diesel', year: 2021, driverId: driver, initialOdometer: 40_000, serviceIntervalKm: 5000 });
    expect(h.status).toBe(201);
    hilux = h.body.id;
    expect((await owner.agent.post('/company/fleet/vehicles').send({ plate: '1234AB01' })).body.error.code).toBe('duplicate_plate');
    expect((await owner.agent.post('/company/fleet/vehicles').send({ plate: 'X1', driverId: '00000000-0000-4000-8000-000000000000' })).body.error.code).toBe('unknown_driver');
    moto = (await owner.agent.post('/company/fleet/vehicles').send({ plate: 'MOTO 77', kind: 'motorbike', fuel: 'petrol' })).body.id;
    expect((await reader.post('/company/fleet/vehicles').send({ plate: 'ZZ 99' })).status).toBe(403);
    const list = (await reader.get('/company/fleet')).body;
    expect(list.vehicles.map((v: any) => [v.plate, v.driver?.name ?? null, v.odometer, v.site.name ? 'site' : null])).toEqual([['1234 AB 01', 'Koffi Yao', 40_000, 'site'], ['MOTO 77', null, 0, 'site']]);
    expect(list.totals).toMatchObject({ vehicles: 2, active: 2, monthCost: 0 });
  });

  it('suit les échéances : la plus récente fait foi, alerte 30 jours avant', async () => {
    expect((await owner.agent.post(`/company/fleet/vehicles/${hilux}/documents`).send({ kind: 'insurance', startDate: day(10), expiresOn: day(5) })).body.error.code).toBe('invalid_period');
    await owner.agent.post(`/company/fleet/vehicles/${hilux}/documents`).send({ kind: 'insurance', reference: 'POL-1', expiresOn: day(-3) });
    await owner.agent.post(`/company/fleet/vehicles/${hilux}/documents`).send({ kind: 'inspection', expiresOn: day(12) });
    await owner.agent.post(`/company/fleet/vehicles/${moto}/documents`).send({ kind: 'vignette', expiresOn: day(200) });
    let alerts = (await owner.agent.get('/company/fleet')).body.alerts;
    expect(alerts.map((a: any) => [a.plate, a.kind, a.state])).toEqual([['1234 AB 01', 'insurance', 'expired'], ['1234 AB 01', 'inspection', 'soon']]);
    // Renouvellement de l'assurance : l'ancienne reste dans l'historique, l'alerte disparaît.
    await owner.agent.post(`/company/fleet/vehicles/${hilux}/documents`).send({ kind: 'insurance', reference: 'POL-2', startDate: day(-2), expiresOn: day(363) });
    alerts = (await owner.agent.get('/company/fleet')).body.alerts;
    expect(alerts.map((a: any) => a.kind)).toEqual(['inspection']);
    const v = (await owner.agent.get(`/company/fleet/vehicles/${hilux}`)).body;
    expect(v.documents.insurance).toMatchObject({ reference: 'POL-2', state: 'ok' });
    expect(v.documentsHistory.map((d: any) => [d.reference, d.current])).toEqual([['POL-2', true], [null, true], ['POL-1', false]]);
  });

  it('enregistre les dépenses ; payées depuis la caisse, elles passent en trésorerie et en comptabilité', async () => {
    const before = (await owner.agent.get('/company/treasury/accounts')).body.find((a: any) => a.id === acc.cash).balance;
    const fuel1 = await owner.agent.post(`/company/fleet/vehicles/${hilux}/costs`).send({ date: day(-40), kind: 'fuel', label: 'Plein gasoil', amount: 40_000, liters: 55, odometer: 41_000, supplier: 'Total Cocody', accountId: acc.cash });
    expect(fuel1.body.movementId).toBeTruthy();
    await owner.agent.post(`/company/fleet/vehicles/${hilux}/costs`).send({ date: day(-20), kind: 'fuel', label: 'Plein gasoil', amount: 36_000, liters: 50, odometer: 41_600 });
    await owner.agent.post(`/company/fleet/vehicles/${hilux}/costs`).send({ date: day(-10), kind: 'service', label: 'Vidange + filtres', amount: 45_000, odometer: 45_500 });
    await owner.agent.post(`/company/fleet/vehicles/${hilux}/costs`).send({ date: day(-5), kind: 'fuel', label: 'Plein gasoil', amount: 33_000, liters: 46, odometer: 46_100 });
    const ins = await owner.agent.post(`/company/fleet/vehicles/${hilux}/costs`).send({ date: day(-2), kind: 'insurance', label: 'Assurance annuelle', amount: 120_000, accountId: acc.cash });
    expect((await owner.agent.post(`/company/fleet/vehicles/${hilux}/costs`).send({ date: day(2), kind: 'fuel', label: 'Plein', amount: 1000 })).body.error.code).toBe('future_date');
    expect((await reader.post(`/company/fleet/vehicles/${hilux}/costs`).send({ date: day(-1), kind: 'fuel', label: 'Plein', amount: 1000 })).status).toBe(403);

    const after = (await owner.agent.get('/company/treasury/accounts')).body.find((a: any) => a.id === acc.cash).balance;
    expect(before - after).toBe(160_000);
    const mv = (await owner.agent.get('/company/treasury/movements').query({ accountId: acc.cash })).body.movements;
    expect(mv.slice(0, 2).map((m: any) => [m.label, m.category])).toEqual([['1234 AB 01 — Assurance annuelle', 'other_expense'], ['1234 AB 01 — Plein gasoil', 'fuel']]);
    const c = await ownerClient();
    const lines = (await c.query(`SELECT l.account_code, l.debit FROM journal_line l JOIN journal_entry e ON e.company_id = l.company_id AND e.id = l.entry_id
      WHERE e.source_type = 'treasury_movement' AND e.source_id = ANY($1) AND l.debit > 0 ORDER BY l.debit`, [[fuel1.body.movementId, ins.body.movementId]])).rows;
    await c.end();
    expect(lines.map((l: any) => [l.account_code, Number(l.debit)])).toEqual([['605300', 40_000], ['625000', 120_000]]);

    // Dépense payée en trésorerie : elle ne se retire pas d'ici.
    expect((await owner.agent.delete(`/company/fleet/costs/${ins.body.id}`)).body.error.code).toBe('cost_in_treasury');
    const typo = (await owner.agent.post(`/company/fleet/vehicles/${hilux}/costs`).send({ date: day(-1), kind: 'toll', label: 'Péage erroné', amount: 2_000 })).body.id;
    expect((await owner.agent.delete(`/company/fleet/costs/${typo}`)).body).toEqual({ ok: true });

    const v = (await owner.agent.get(`/company/fleet/vehicles/${hilux}`)).body;
    expect(v.odometer).toBe(46_100);
    expect(v.service).toEqual({ dueKm: 50_500, remainingKm: 4_400, state: 'ok' });
    expect(v.stats).toMatchObject({ total: 274_000, km: 5_100, costPerKm: 54, liters: 151, consumption: 1.9 });
    expect(v.costs[0]).toMatchObject({ kind: 'insurance', paidFrom: expect.any(String) });
  });

  it('signale la vidange due et sort un véhicule de la flotte', async () => {
    await owner.agent.patch(`/company/fleet/vehicles/${hilux}`).send({ serviceIntervalKm: 1000 });
    let alerts = (await owner.agent.get('/company/fleet')).body.alerts;
    expect(alerts.find((a: any) => a.kind === 'service')).toMatchObject({ state: 'soon', remainingKm: 400 });
    await owner.agent.patch(`/company/fleet/vehicles/${hilux}`).send({ serviceIntervalKm: 500 });
    alerts = (await owner.agent.get('/company/fleet')).body.alerts;
    expect(alerts.find((a: any) => a.kind === 'service')).toMatchObject({ state: 'expired', remainingKm: -100 });
    expect((await owner.agent.patch(`/company/fleet/vehicles/${moto}`).send({ plate: '1234AB01' })).body.error.code).toBe('duplicate_plate');
    expect((await owner.agent.patch(`/company/fleet/vehicles/${moto}`).send({ status: 'retired' })).body).toEqual({ ok: true });
    expect((await owner.agent.post(`/company/fleet/vehicles/${moto}/costs`).send({ date: day(-1), kind: 'fuel', label: 'Plein', amount: 5000 })).body.error.code).toBe('vehicle_retired');
    expect((await owner.agent.get('/company/fleet')).body.totals.vehicles).toBe(1);
  });

  it('liste et analyse les dépenses par mois, par nature et par véhicule', async () => {
    const list = (await reader.get('/company/fleet/costs').query({ from: day(-30), kind: 'fuel' })).body;
    expect(list.map((c: any) => c.amount)).toEqual([33_000, 36_000]);
    expect((await reader.get('/company/fleet/analysis')).status).toBe(400);
    const a = (await reader.get('/company/fleet/analysis').query({ from: day(-60) })).body;
    expect(a.total).toBe(274_000);
    expect(a.byKind[0]).toEqual({ key: 'insurance', amount: 120_000 });
    expect(a.vehicles).toHaveLength(1);
    expect(a.vehicles[0]).toMatchObject({ plate: '1234 AB 01', total: 274_000, km: 5_100, costPerKm: 54, consumption: 1.9, liters: 151 });
    expect(a.months.reduce((s: number, m: any) => s + m.total, 0)).toBe(274_000);
  });

  it('relève le compteur et décompte les km restants avant la prochaine vidange', async () => {
    await owner.agent.patch(`/company/fleet/vehicles/${hilux}`).send({ serviceIntervalKm: 5000 });
    const r = await owner.agent.post(`/company/fleet/vehicles/${hilux}/odometer`).send({ date: day(0), odometer: 47_300, note: 'Retour de mission' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ odometer: 47_300, service: { dueKm: 50_500, remainingKm: 3_200, state: 'ok' } });
    // Le compteur ne recule pas, ni avant ni après les relevés existants.
    expect((await owner.agent.post(`/company/fleet/vehicles/${hilux}/odometer`).send({ date: day(0), odometer: 46_000 })).body.error.code).toBe('odometer_backwards');
    expect((await owner.agent.post(`/company/fleet/vehicles/${hilux}/odometer`).send({ date: day(-30), odometer: 50_000 })).body.error.code).toBe('odometer_backwards');
    expect((await owner.agent.post(`/company/fleet/vehicles/${hilux}/odometer`).send({ date: day(-30), odometer: 39_000 })).body.error.code).toBe('odometer_backwards');
    expect((await owner.agent.post(`/company/fleet/vehicles/${hilux}/odometer`).send({ date: day(1), odometer: 48_000 })).body.error.code).toBe('future_date');
    expect((await owner.agent.post(`/company/fleet/vehicles/${moto}/odometer`).send({ date: day(0), odometer: 100 })).body.error.code).toBe('vehicle_retired');
    expect((await reader.post(`/company/fleet/vehicles/${hilux}/odometer`).send({ date: day(0), odometer: 48_000 })).status).toBe(403);
    const list = (await reader.get('/company/fleet')).body.vehicles;
    expect(list[0]).toMatchObject({ odometer: 47_300, lastReading: { date: day(0), odometer: 47_300 }, service: { remainingKm: 3_200 } });
    const v = (await reader.get(`/company/fleet/vehicles/${hilux}`)).body;
    expect(v.readings).toEqual([{ id: r.body.id, date: day(0), odometer: 47_300, note: 'Retour de mission' }]);
    expect(v.stats.km).toBe(6_300);
    // Relevé saisi par erreur : retiré, le compteur revient au dernier plein.
    expect((await owner.agent.delete(`/company/fleet/odometer/${r.body.id}`)).body).toEqual({ ok: true });
    expect((await owner.agent.get(`/company/fleet/vehicles/${hilux}`)).body).toMatchObject({ odometer: 46_100, lastReading: { date: day(-5), odometer: 46_100 } });
  });

  it("supprime un véhicule créé par erreur, sauf s'il a des dépenses en trésorerie", async () => {
    const x = (await owner.agent.post('/company/fleet/vehicles').send({ plate: 'ERR 001', initialOdometer: 1000 })).body.id;
    await owner.agent.post(`/company/fleet/vehicles/${x}/documents`).send({ kind: 'insurance', expiresOn: day(100) });
    await owner.agent.post(`/company/fleet/vehicles/${x}/odometer`).send({ date: day(0), odometer: 1200 });
    await owner.agent.post(`/company/fleet/vehicles/${x}/costs`).send({ date: day(-1), kind: 'toll', label: 'Péage', amount: 1_000 });
    const paid = (await owner.agent.post(`/company/fleet/vehicles/${x}/costs`).send({ date: day(-1), kind: 'fuel', label: 'Plein', amount: 10_000, accountId: acc.cash })).body;
    expect((await reader.delete(`/company/fleet/vehicles/${x}`)).status).toBe(403);
    expect((await owner.agent.delete(`/company/fleet/vehicles/${x}`)).body.error.code).toBe('vehicle_in_treasury');
    await owner.agent.post(`/company/treasury/movements/${paid.movementId}/reverse`).send({ reason: 'véhicule saisi par erreur' });
    expect((await owner.agent.delete(`/company/fleet/vehicles/${x}`)).body).toEqual({ ok: true, costs: 2, documents: 1, readings: 1 });
    expect((await owner.agent.get(`/company/fleet/vehicles/${x}`)).status).toBe(404);
    expect((await owner.agent.get('/company/fleet')).body.vehicles.some((v: any) => v.id === x)).toBe(false);
    // Le même numéro d'immatriculation peut être ressaisi correctement.
    expect((await owner.agent.post('/company/fleet/vehicles').send({ plate: 'ERR 001' })).status).toBe(201);
  });

  it('ne se désactive plus une fois utilisée', async () => {
    expect((await sales.agent.put(`/platform/companies/${owner.companyId}/features/fleet`).send({ enabled: false })).body.error.code).toBe('feature_in_use');
  });
});
