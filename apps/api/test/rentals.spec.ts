import { INestApplication } from '@nestjs/common';
import { leasePeriod } from '../src/modules/rentals/lease-period';
import { createApp, ownerClient, platformUser, resetDb, signup, TIERS } from './helpers';

/** Premier jour du mois, décalé de n mois par rapport au mois courant. */
const monthStart = (n: number) => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1)).toISOString().slice(0, 10); };
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

/** Gestion locative : biens, lots, baux, appels de loyer, impayés, quittances et cautions. */
describe('Gestion locative', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let sales: Awaited<ReturnType<typeof platformUser>>;
  const acc: Record<string, string> = {};
  let tenantA: string, tenantB: string, building: string, apt: string, shop: string, parking: string, leaseA: string, leaseB: string;
  let callsA: any[] = [];

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    sales = await platformUser(app, 'sales_admin');
    for (const a of (await owner.agent.get('/company/treasury/accounts')).body) acc[a.kind] = a.id;
    await owner.agent.patch(`/company/treasury/accounts/${acc.cash}`).send({ openingBalance: 100_000, openingDate: day(-200) });
    tenantA = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'Aya Koné' })).body.id;
    tenantB = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'customer', name: 'Pharmacie du Plateau' })).body.id;
  });
  afterAll(async () => { await app.close(); });

  it('calendrier : périodes mensuelles et trimestrielles, dernière période au prorata', () => {
    expect(leasePeriod({ start_date: '2026-01-31', end_date: null, periodicity: 'monthly' }, 1)).toEqual({ start: '2026-02-28', end: '2026-03-30', months: 1 });
    expect(leasePeriod({ start_date: '2026-01-01', end_date: '2026-03-15', periodicity: 'monthly' }, 2)).toEqual({ start: '2026-03-01', end: '2026-03-15', months: 0.484 });
    expect(leasePeriod({ start_date: '2026-01-01', end_date: '2026-02-15', periodicity: 'quarterly' }, 0)).toEqual({ start: '2026-01-01', end: '2026-02-15', months: 1.533 });
  });

  it("reste fermée tant que la fonctionnalité n'est pas activée", async () => {
    expect((await owner.agent.get('/company/rentals')).body.error.code).toBe('feature_not_enabled');
  });

  it('enregistre un immeuble et ses lots', async () => {
    await sales.agent.put(`/platform/companies/${owner.companyId}/features/rentals`).send({ enabled: true });
    building = (await owner.agent.post('/company/rentals/properties').send({ name: 'Résidence Les Palmiers', address: 'Rue des Jardins', city: 'Cocody' })).body.id;
    apt = (await owner.agent.post(`/company/rentals/properties/${building}/units`).send({ name: 'Appartement A1', kind: 'apartment', area: 85, rent: 150_000, charges: 20_000 })).body.id;
    shop = (await owner.agent.post(`/company/rentals/properties/${building}/units`).send({ name: 'Magasin RDC', kind: 'shop' })).body.id;
    parking = (await owner.agent.post(`/company/rentals/properties/${building}/units`).send({ name: 'Parking 3', kind: 'parking' })).body.id;
    expect((await owner.agent.post(`/company/rentals/properties/${building}/units`).send({ name: 'Parking 3' })).body.error.code).toBe('duplicate_unit');
    const d = (await owner.agent.get('/company/rentals')).body;
    expect(d.properties[0].units.map((u: any) => [u.name, u.state])).toEqual([['Appartement A1', 'vacant'], ['Magasin RDC', 'vacant'], ['Parking 3', 'vacant']]);
  });

  it('signe des baux, refuse un bail qui chevauche', async () => {
    const a = await owner.agent.post('/company/rentals/leases').send({ unitId: apt, contactId: tenantA, startDate: monthStart(-2), rent: 150_000, charges: 20_000, deposit: 300_000 });
    expect(a.body.number).toBe('BAIL-00001');
    leaseA = a.body.id;
    leaseB = (await owner.agent.post('/company/rentals/leases').send({ unitId: shop, contactId: tenantB, startDate: monthStart(-1), periodicity: 'quarterly', rent: 400_000, vatRate: 18, paymentDays: 10 })).body.id;
    expect((await owner.agent.post('/company/rentals/leases').send({ unitId: apt, contactId: tenantB, startDate: monthStart(0), rent: 1000 })).body.error.code).toBe('unit_taken');
    expect((await owner.agent.patch(`/company/rentals/units/${apt}`).send({ archived: true })).body.error.code).toBe('unit_leased');
    const d = (await owner.agent.get('/company/rentals')).body;
    expect(d.totals).toMatchObject({ units: 3, occupied: 2, vacant: 1, occupancy: 67, rentRoll: 570_000, dueCalls: 2, drafts: 0 });
  });

  it('prépare les appels de loyer en brouillon : un par période commencée, une seule fois', async () => {
    const r = (await owner.agent.post('/company/rentals/run').send({})).body;
    expect(r.created).toBe(4);
    expect((await owner.agent.post('/company/rentals/run').send({})).body.created).toBe(0);
    const drafts = (await owner.agent.get('/company/rentals/drafts')).body;
    expect(drafts.map((x: any) => [x.lease.number, x.periodStart, x.totalTtc])).toEqual([
      ['BAIL-00001', monthStart(-2), 170_000], ['BAIL-00001', monthStart(-1), 170_000], ['BAIL-00002', monthStart(-1), 1_416_000], ['BAIL-00001', monthStart(0), 170_000],
    ]);
    expect(drafts[0].dueDate).toBe(new Date(Date.parse(monthStart(-2)) + 5 * 86_400_000).toISOString().slice(0, 10));
    const doc = (await owner.agent.get(`/company/sales/documents/${drafts[2].id}`)).body;
    expect(doc.lines.map((l: any) => [l.description.split(' du ')[0], Number(l.quantity), Number(l.unitPrice), Number(l.vatRate)])).toEqual([['Loyer', 3, 400_000, 18]]);
    callsA = drafts.filter((x: any) => x.lease.id === leaseA);
    for (const c of callsA) expect((await owner.agent.post(`/company/sales/documents/${c.id}/validate`)).body.status).toBe('issued');
  });

  it('suit les impayés et délivre la quittance une fois le loyer payé', async () => {
    const [oct, nov] = callsA;
    // Appels émis aujourd'hui pour rattraper le retard : on remet l'échéance de novembre à sa date normale (passée).
    const db = await ownerClient();
    await db.query('BEGIN; ALTER TABLE sales_document DISABLE TRIGGER USER;');
    await db.query('UPDATE sales_document SET due_date = $2 WHERE id = $1', [nov.id, nov.dueDate]);
    await db.query('ALTER TABLE sales_document ENABLE TRIGGER USER; COMMIT;');
    await db.end();
    expect((await owner.agent.get(`/company/rentals/receipts/${oct.id}`)).body.error.code).toBe('not_paid');
    await owner.agent.post(`/company/sales/documents/${oct.id}/payments`).send({ amount: 170_000, method: 'cash' });
    const q = (await owner.agent.get(`/company/rentals/receipts/${oct.id}`)).body;
    expect(q).toMatchObject({ lease: 'BAIL-00001', unit: 'Appartement A1', periodStart: monthStart(-2), totalTtc: 170_000, tenant: { name: 'Aya Koné' }, property: { name: 'Résidence Les Palmiers' } });
    expect(q.lines.map((l: any) => l.ht)).toEqual([150_000, 20_000]);
    expect(q.payments).toHaveLength(1);
    const unpaid = (await owner.agent.get('/company/rentals/unpaid')).body;
    expect(unpaid.invoices.map((i: any) => i.id)).toContain(nov.id);
    expect(unpaid.invoices.map((i: any) => i.id)).not.toContain(oct.id);
    expect(unpaid.invoices.find((i: any) => i.id === nov.id)).toMatchObject({ balance: 170_000, tenant: { name: 'Aya Koné' } });
    const lease = (await owner.agent.get(`/company/rentals/leases/${leaseA}`)).body;
    expect(lease.invoices.find((i: any) => i.id === oct.id).receipt).toBe(true);
    expect(lease.invoices.find((i: any) => i.id === nov.id)).toMatchObject({ overdue: true, receipt: false });
    // Loyer comptabilisé en 706 (services vendus).
    const c = await ownerClient();
    const rows = (await c.query(`SELECT l.account_code, sum(l.credit)::int AS credit FROM journal_line l JOIN journal_entry e ON e.company_id = l.company_id AND e.id = l.entry_id
      WHERE e.source_type = 'sales_document' AND e.source_id = $1 AND l.credit > 0 GROUP BY 1`, [oct.id])).rows;
    await c.end();
    expect(rows).toEqual([{ account_code: '706000', credit: 170_000 }]);
  });

  it('encaisse la caution (compte 165) et la restitue au départ du locataire', async () => {
    expect((await owner.agent.post(`/company/rentals/leases/${leaseB}/deposit`).send({ accountId: acc.cash })).body.error.code).toBe('no_deposit');
    const dep = (await owner.agent.post(`/company/rentals/leases/${leaseA}/deposit`).send({ accountId: acc.cash })).body;
    expect((await owner.agent.post(`/company/rentals/leases/${leaseA}/deposit`).send({ accountId: acc.cash })).body.error.code).toBe('deposit_received');
    expect((await owner.agent.patch(`/company/rentals/leases/${leaseA}`).send({ deposit: 1 })).body.error.code).toBe('deposit_received');
    const c = await ownerClient();
    const lines = (await c.query(`SELECT l.account_code, l.credit::int AS credit FROM journal_line l JOIN journal_entry e ON e.company_id = l.company_id AND e.id = l.entry_id
      WHERE e.source_type = 'treasury_movement' AND e.source_id = $1 AND l.credit > 0`, [dep.movementId])).rows;
    await c.end();
    expect(lines).toEqual([{ account_code: '165000', credit: 300_000 }]);
    expect((await owner.agent.get('/company/rentals')).body.totals.deposits).toBe(300_000);

    expect((await owner.agent.post(`/company/rentals/leases/${leaseA}/deposit-refund`).send({ accountId: acc.cash })).body.error.code).toBe('lease_not_ending');
    expect((await owner.agent.post(`/company/rentals/leases/${leaseA}/end`).send({ endDate: monthStart(0) })).body.error.code).toBe('end_before_billed');
    const end = new Date(Date.parse(monthStart(1)) + 14 * 86_400_000).toISOString().slice(0, 10);
    expect((await owner.agent.post(`/company/rentals/leases/${leaseA}/end`).send({ endDate: end })).body).toEqual({ ok: true, ended: false });
    const before = (await owner.agent.get('/company/treasury/accounts')).body.find((a: any) => a.id === acc.cash).balance;
    expect((await owner.agent.post(`/company/rentals/leases/${leaseA}/deposit-refund`).send({ accountId: acc.cash })).body.ok).toBe(true);
    const after = (await owner.agent.get('/company/treasury/accounts')).body.find((a: any) => a.id === acc.cash).balance;
    expect(before - after).toBe(300_000);
    const lease = (await owner.agent.get(`/company/rentals/leases/${leaseA}`)).body;
    expect(lease).toMatchObject({ endDate: end, deposit: { amount: 300_000, received: { account: expect.any(String) }, refunded: { account: expect.any(String) } } });
    expect((await owner.agent.get('/company/rentals')).body.totals.deposits).toBe(0);
  });

  it('révise le loyer pour les prochains appels et liste les baux', async () => {
    expect((await owner.agent.patch(`/company/rentals/leases/${leaseB}`).send({ rent: 420_000 })).body).toEqual({ ok: true });
    const list = (await owner.agent.get('/company/rentals/leases')).body;
    expect(list.map((l: any) => [l.number, l.unit, l.tenant, l.rent])).toEqual([['BAIL-00001', 'Appartement A1', 'Aya Koné', 150_000], ['BAIL-00002', 'Magasin RDC', 'Pharmacie du Plateau', 420_000]]);
    expect(list[0].unpaid).toBeGreaterThanOrEqual(170_000);
    expect((await owner.agent.get('/company/rentals')).body.properties[0].units.find((u: any) => u.id === parking).state).toBe('vacant');
  });

  it("supprime un bail créé par erreur, tant qu'aucun appel n'est émis ni caution en trésorerie", async () => {
    const c = (await owner.agent.post('/company/rentals/leases').send({ unitId: parking, contactId: tenantA, startDate: monthStart(0), rent: 25_000, deposit: 50_000 })).body.id;
    expect((await owner.agent.post('/company/rentals/run').send({ leaseId: c })).body.created).toBe(1);
    const dep = (await owner.agent.post(`/company/rentals/leases/${c}/deposit`).send({ accountId: acc.cash })).body;
    expect((await owner.agent.delete(`/company/rentals/leases/${c}`)).body.error.code).toBe('deposit_received');
    await owner.agent.post(`/company/treasury/movements/${dep.movementId}/reverse`).send({ reason: 'bail saisi par erreur' });
    // Un bail avec un appel émis ne se supprime pas : on y met fin.
    expect((await owner.agent.delete(`/company/rentals/leases/${leaseA}`)).body.error.code).toBe('lease_invoiced');
    expect((await owner.agent.delete(`/company/rentals/leases/${c}`)).body).toEqual({ ok: true, drafts: 1 });
    expect((await owner.agent.get(`/company/rentals/leases/${c}`)).status).toBe(404);
    expect((await owner.agent.get('/company/rentals/drafts')).body.some((d: any) => d.lease.id === c)).toBe(false);
    expect((await owner.agent.get('/company/rentals')).body.properties[0].units.find((u: any) => u.id === parking).state).toBe('vacant');
  });

  it("supprime un lot ou un bien saisi par erreur, tant qu'aucun bail n'y a été signé", async () => {
    const villa = (await owner.agent.post('/company/rentals/properties').send({ name: 'Villa erronée' })).body.id;
    const u1 = (await owner.agent.post(`/company/rentals/properties/${villa}/units`).send({ name: 'Studio 1', kind: 'studio' })).body.id;
    await owner.agent.post(`/company/rentals/properties/${villa}/units`).send({ name: 'Studio 2', kind: 'studio' });
    let d = (await owner.agent.get('/company/rentals')).body;
    expect(d.properties.find((p: any) => p.id === building).units.find((u: any) => u.id === apt).hasLeases).toBe(true);
    expect(d.properties.find((p: any) => p.id === villa).units.map((u: any) => u.hasLeases)).toEqual([false, false]);
    // Un lot ou un bien qui a connu un bail se garde (archivage).
    expect((await owner.agent.delete(`/company/rentals/units/${apt}`)).body.error.code).toBe('unit_has_leases');
    expect((await owner.agent.delete(`/company/rentals/properties/${building}`)).body.error.code).toBe('property_has_leases');
    expect((await owner.agent.delete(`/company/rentals/units/${u1}`)).body).toEqual({ ok: true });
    expect((await owner.agent.delete(`/company/rentals/properties/${villa}`)).body).toEqual({ ok: true, units: 1 });
    d = (await owner.agent.get('/company/rentals')).body;
    expect(d.properties.some((p: any) => p.id === villa)).toBe(false);
  });

  it('ne se désactive plus une fois utilisée', async () => {
    expect((await sales.agent.put(`/platform/companies/${owner.companyId}/features/rentals`).send({ enabled: false })).body.error.code).toBe('feature_in_use');
  });
});
