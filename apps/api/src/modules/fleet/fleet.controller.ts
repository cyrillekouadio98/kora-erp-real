import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { sql } from 'kysely';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors';
import { RequireFeature } from '../../common/features';
import { isUuid } from '../../common/ids';
import type { TenantInfo } from '../../common/request-context';
import { assertSiteAccess, inScope, workingSite } from '../../common/sites';
import { parse } from '../../common/validation';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import { AuditService } from '../audit/audit.service';
import { isoDate } from '../sales/sales.controller';
import { TreasuryService } from '../treasury/treasury.service';
import { consumption } from './consumption';

const FEATURE = 'fleet';
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (d: string, n: number) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
/** Une échéance est signalée 30 jours avant son expiration ; une vidange 1 000 km avant le seuil. */
export const DOC_WARNING_DAYS = 30;
export const SERVICE_WARNING_KM = 1000;

export const VEHICLE_KINDS = ['car', 'pickup', 'van', 'truck', 'motorbike', 'machine', 'other'] as const;
export const FUELS = ['diesel', 'petrol', 'electric', 'hybrid', 'other'] as const;
export const DOC_KINDS = ['insurance', 'inspection', 'vignette', 'transport_permit', 'parking', 'other'] as const;
export const COST_KINDS = ['fuel', 'service', 'repair', 'tires', 'insurance', 'tax', 'fine', 'toll', 'other'] as const;
const DOC_LABEL: Record<string, string> = { insurance: 'Assurance', inspection: 'Visite technique', vignette: 'Vignette', transport_permit: 'Carte de transport', parking: 'Carte de stationnement', other: 'Autre document' };

/** Catégorie de la dépense de trésorerie (et donc compte de charge) selon la nature de la dépense ; l'assurance va en 625. */
const TREASURY: Record<string, { category: string; counterpart?: string }> = {
  fuel: { category: 'fuel' }, service: { category: 'maintenance' }, repair: { category: 'maintenance' }, tires: { category: 'maintenance' },
  insurance: { category: 'other_expense', counterpart: '625000' }, tax: { category: 'taxes' }, toll: { category: 'transport' }, fine: { category: 'other_expense' }, other: { category: 'other_expense' },
};

const text = (max: number) => z.string().trim().max(max).transform((v) => v || null).nullable().optional();
const VehicleSchema = z.object({
  plate: z.string().trim().min(2, { message: "Indiquez l'immatriculation" }).max(20).transform((v) => v.toUpperCase()),
  kind: z.enum(VEHICLE_KINDS).default('car'),
  make: text(60), model: text(60),
  fuel: z.enum(FUELS).default('diesel'),
  year: z.coerce.number().int().min(1950).max(2100).nullable().optional(),
  siteId: z.string().uuid({ message: 'Site introuvable' }).nullable().optional(),
  driverId: z.string().uuid({ message: 'Conducteur introuvable' }).nullable().optional(),
  fixedAssetId: z.string().uuid({ message: 'Immobilisation introuvable' }).nullable().optional(),
  initialOdometer: z.coerce.number().int().min(0).max(10_000_000).default(0),
  serviceIntervalKm: z.coerce.number().int().min(500, { message: 'Intervalle de vidange : 500 km au moins' }).max(200_000).nullable().optional(),
  status: z.enum(['active', 'repair', 'retired']).default('active'),
  notes: text(2000),
}).strict();

const DocumentSchema = z.object({
  kind: z.enum(DOC_KINDS, { message: "Nature d'échéance inconnue" }),
  label: text(120), reference: text(60),
  startDate: isoDate.nullable().optional(), expiresOn: isoDate,
}).strict();

const CostSchema = z.object({
  date: isoDate,
  kind: z.enum(COST_KINDS, { message: 'Nature de dépense inconnue' }),
  label: z.string().trim().min(2, { message: 'Décrivez la dépense' }).max(200),
  amount: z.coerce.number().positive({ message: 'Le montant doit être positif' }).max(1e10).transform((v) => Math.round(v)),
  liters: z.coerce.number().positive().max(100_000).nullable().optional(),
  odometer: z.coerce.number().int().min(0).max(10_000_000).nullable().optional(),
  supplier: text(120),
  /** Compte de trésorerie qui a payé : la dépense y est enregistrée. Sans compte : dépense déjà comptabilisée ailleurs (facture fournisseur, note de frais…). */
  accountId: z.string().uuid({ message: 'Compte de paiement introuvable' }).nullable().optional(),
}).strict();

const ReadingSchema = z.object({
  date: isoDate,
  odometer: z.coerce.number({ message: 'Indiquez le kilométrage' }).int({ message: 'Kilométrage en km entiers' }).min(0).max(10_000_000),
  note: text(200),
}).strict();

const docState = (expiresOn: string, day = today()) => (expiresOn < day ? 'expired' : expiresOn <= addDays(day, DOC_WARNING_DAYS) ? 'soon' : 'ok');

/** Gestion de flotte : véhicules, échéances administratives, dépenses par véhicule et analyse des coûts. */
@ApiTags('Flotte')
@Controller('company/fleet')
export class FleetController {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, private readonly treasury: TreasuryService) {}

  private async vehicle(trx: TenantTrx, t: TenantInfo, id: string, lock = false) {
    if (!isUuid(id)) throw notFound('Véhicule');
    let q = trx.selectFrom('fleet_vehicle').selectAll().where('id', '=', id);
    if (lock) q = q.forUpdate();
    const v = await q.executeTakeFirst();
    if (!v) throw notFound('Véhicule');
    assertSiteAccess(t, v.site_id);
    return v;
  }

  /** Contrôle des liens d'un véhicule : site permis, conducteur et immobilisation de l'entreprise, plaque libre. */
  private async checkLinks(trx: TenantTrx, t: TenantInfo, input: { plate?: string; siteId?: string | null; driverId?: string | null; fixedAssetId?: string | null }, selfId?: string) {
    if (input.siteId) {
      assertSiteAccess(t, input.siteId);
      if (!(await trx.selectFrom('site').select('id').where('id', '=', input.siteId).executeTakeFirst())) throw badRequest('Site introuvable.', undefined, 'unknown_site');
    }
    if (input.driverId && !(await trx.selectFrom('employee').select('id').where('id', '=', input.driverId).executeTakeFirst())) throw badRequest('Conducteur introuvable.', undefined, 'unknown_driver');
    if (input.fixedAssetId) {
      if (!t.features.has('fixed_assets') || !(await trx.selectFrom('fixed_asset').select('id').where('id', '=', input.fixedAssetId).executeTakeFirst())) throw badRequest('Immobilisation introuvable.', undefined, 'unknown_asset');
    }
    if (input.plate) {
      const key = input.plate.replace(/\s/g, '').toUpperCase();
      const dup = await trx.selectFrom('fleet_vehicle').select('id').where(sql<string>`upper(regexp_replace(plate, '\\s', '', 'g'))`, '=', key)
        .$if(!!selfId, (q) => q.where('id', '<>', selfId!)).executeTakeFirst();
      if (dup) throw conflict(`Un véhicule immatriculé ${input.plate} existe déjà.`, 'duplicate_plate');
    }
  }

  /** Véhicules du périmètre avec leur kilométrage, leurs échéances en cours, leur prochaine vidange et leurs dépenses du mois et de l'année. */
  private async overview(trx: TenantTrx, t: TenantInfo, onlyId?: string) {
    const day = today();
    const vehicles = await inScope(trx.selectFrom('fleet_vehicle as v')
      .innerJoin('site as s', (j) => j.onRef('s.id', '=', 'v.site_id').onRef('s.company_id', '=', 'v.company_id'))
      .leftJoin('employee as e', (j) => j.onRef('e.id', '=', 'v.driver_id').onRef('e.company_id', '=', 'v.company_id'))
      .selectAll('v').select(['s.name as site_name', sql<string | null>`e.first_name || ' ' || e.last_name`.as('driver_name')]), t, 'v.site_id')
      .$if(!!onlyId, (q) => q.where('v.id', '=', onlyId!))
      .orderBy(sql`v.status = 'retired'`).orderBy('v.plate').execute();
    const ids = vehicles.map((v) => v.id);
    if (!ids.length) return [];
    const docs = await trx.selectFrom('fleet_document').select(['id', 'vehicle_id', 'kind', 'label', 'reference', 'expires_on'])
      .where('vehicle_id', 'in', ids).orderBy('expires_on', 'desc').execute();
    const odo = await trx.selectFrom('fleet_cost').select(['vehicle_id', sql<number | null>`max(odometer)`.as('max_odo'), sql<number | null>`max(odometer) FILTER (WHERE kind = 'service')`.as('service_odo')])
      .where('vehicle_id', 'in', ids).groupBy('vehicle_id').execute();
    const readings = await trx.selectFrom('fleet_odometer').select(['vehicle_id', sql<number>`max(odometer)`.as('max_odo')]).where('vehicle_id', 'in', ids).groupBy('vehicle_id').execute();
    // Dernier relevé connu : relevé de compteur ou dépense avec compteur.
    const last = await sql<{ vehicle_id: string; date: string; odometer: number }>`
      SELECT DISTINCT ON (vehicle_id) vehicle_id, to_char(date, 'YYYY-MM-DD') AS date, odometer FROM (
        SELECT vehicle_id, date, odometer, created_at FROM fleet_odometer WHERE vehicle_id = ANY(${ids}::uuid[])
        UNION ALL SELECT vehicle_id, date, odometer, created_at FROM fleet_cost WHERE odometer IS NOT NULL AND vehicle_id = ANY(${ids}::uuid[])
      ) r ORDER BY vehicle_id, date DESC, odometer DESC`.execute(trx);
    const month = `${day.slice(0, 7)}-01`, year = `${day.slice(0, 4)}-01-01`;
    const costs = await trx.selectFrom('fleet_cost').select(['vehicle_id',
      sql<string>`coalesce(sum(amount) FILTER (WHERE date >= ${month}), 0)`.as('month'), sql<string>`coalesce(sum(amount) FILTER (WHERE date >= ${year}), 0)`.as('year')])
      .where('vehicle_id', 'in', ids).where('date', '>=', year).groupBy('vehicle_id').execute();
    return vehicles.map((v) => {
      const o = odo.find((x) => x.vehicle_id === v.id);
      const odometer = Math.max(v.initial_odometer, Number(o?.max_odo ?? 0), Number(readings.find((x) => x.vehicle_id === v.id)?.max_odo ?? 0));
      const lr = last.rows.find((x) => x.vehicle_id === v.id);
      // Échéance en cours de chaque nature : la plus lointaine (un renouvellement prolonge la précédente).
      const current: Record<string, { id: string; label: string; reference: string | null; expiresOn: string; state: string }> = {};
      for (const d of docs.filter((x) => x.vehicle_id === v.id)) {
        if (!current[d.kind]) current[d.kind] = { id: d.id, label: d.label ?? DOC_LABEL[d.kind], reference: d.reference, expiresOn: d.expires_on, state: docState(d.expires_on, day) };
      }
      let service = null as null | { dueKm: number; remainingKm: number; state: string };
      if (v.service_interval_km) {
        const dueKm = Math.max(v.initial_odometer, Number(o?.service_odo ?? 0)) + v.service_interval_km;
        const remainingKm = dueKm - odometer;
        service = { dueKm, remainingKm, state: remainingKm <= 0 ? 'expired' : remainingKm <= SERVICE_WARNING_KM ? 'soon' : 'ok' };
      }
      const c = costs.find((x) => x.vehicle_id === v.id);
      return {
        id: v.id, plate: v.plate, kind: v.kind, make: v.make, model: v.model, fuel: v.fuel, year: v.year, status: v.status, notes: v.notes,
        site: { id: v.site_id, name: v.site_name }, driver: v.driver_id ? { id: v.driver_id, name: v.driver_name } : null, fixedAssetId: v.fixed_asset_id,
        initialOdometer: v.initial_odometer, serviceIntervalKm: v.service_interval_km, odometer, lastReading: lr ? { date: lr.date, odometer: lr.odometer } : null, service, documents: current,
        monthCost: Number(c?.month ?? 0), yearCost: Number(c?.year ?? 0),
      };
    });
  }

  /** Alertes : échéances expirées ou proches et vidanges dues, des véhicules en service. */
  private alerts(list: Awaited<ReturnType<FleetController['overview']>>) {
    const out: { vehicleId: string; plate: string; type: 'document' | 'service'; kind: string; label: string; state: string; expiresOn?: string; remainingKm?: number }[] = [];
    for (const v of list.filter((x) => x.status !== 'retired')) {
      for (const [kind, d] of Object.entries(v.documents)) if (d.state !== 'ok') out.push({ vehicleId: v.id, plate: v.plate, type: 'document', kind, label: d.label, state: d.state, expiresOn: d.expiresOn });
      if (v.service && v.service.state !== 'ok') out.push({ vehicleId: v.id, plate: v.plate, type: 'service', kind: 'service', label: 'Vidange / révision', state: v.service.state, remainingKm: v.service.remainingKm });
    }
    return out.sort((a, b) => (a.state === b.state ? (a.expiresOn ?? '9').localeCompare(b.expiresOn ?? '9') : a.state === 'expired' ? -1 : 1));
  }

  @Permission('purchases.read') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get()
  index(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const vehicles = await this.overview(trx, t);
      const inService = vehicles.filter((v) => v.status !== 'retired');
      return {
        vehicles, alerts: this.alerts(vehicles),
        totals: { vehicles: inService.length, active: inService.filter((v) => v.status === 'active').length, repair: inService.filter((v) => v.status === 'repair').length,
          monthCost: vehicles.reduce((s, v) => s + v.monthCost, 0), yearCost: vehicles.reduce((s, v) => s + v.yearCost, 0) },
      };
    });
  }

  /** Listes des formulaires : sites, employés (conducteurs), immobilisations de matériel de transport, comptes de trésorerie. */
  @Permission('purchases.read') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get('options')
  options(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const sites = await inScope(trx.selectFrom('site').select(['id', 'name', 'is_default']), t, 'id').orderBy('name').execute();
      const employees = await inScope(trx.selectFrom('employee').select(['id', 'first_name', 'last_name', 'job_title']).where((w) => w.or([w('end_date', 'is', null), w('end_date', '>=', today())])), t, 'site_id')
        .orderBy('last_name').orderBy('first_name').execute();
      const assets = t.features.has('fixed_assets')
        ? await trx.selectFrom('fixed_asset').select(['id', 'code', 'name']).where('category', '=', 'vehicles').where('disposed_on', 'is', null).orderBy('code').execute() : [];
      const canPay = t.permissions.has('cash.create') && !t.readOnly;
      const accounts = canPay ? await inScope(trx.selectFrom('treasury_account').select(['id', 'name', 'kind']).where('archived_at', 'is', null), t, 'site_id').orderBy('kind').orderBy('name').execute() : [];
      return {
        sites: sites.map((s) => ({ id: s.id, name: s.name, isDefault: s.is_default })), defaultSiteId: workingSite(t) ?? sites.find((s) => s.is_default)?.id ?? sites[0]?.id ?? null,
        drivers: employees.map((e) => ({ id: e.id, name: `${e.first_name} ${e.last_name}`, jobTitle: e.job_title })),
        assets: assets.map((a) => ({ id: a.id, code: a.code, name: a.name })), accounts, canPay,
      };
    });
  }

  @Permission('purchases.create') @RequireFeature(FEATURE)
  @Post('vehicles')
  create(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const input = parse(VehicleSchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      await this.checkLinks(trx, t, input);
      const v = await trx.insertInto('fleet_vehicle').values({
        company_id: t.companyId, plate: input.plate, kind: input.kind, make: input.make ?? null, model: input.model ?? null, fuel: input.fuel, year: input.year ?? null,
        ...((input.siteId ?? workingSite(t)) ? { site_id: (input.siteId ?? workingSite(t))! } : {}),
        driver_id: input.driverId ?? null, fixed_asset_id: input.fixedAssetId ?? null, initial_odometer: input.initialOdometer, service_interval_km: input.serviceIntervalKm ?? null,
        status: input.status, notes: input.notes ?? null, created_by: t.ctx.userId,
      }).returning('id').executeTakeFirstOrThrow();
      await this.audit.tenant(trx, t.ctx, { action: 'fleet.vehicle_created', entityType: 'fleet_vehicle', entityId: v.id, data: { plate: input.plate } });
      return { id: v.id };
    });
  }

  @Permission('purchases.read') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get('vehicles/:id')
  show(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      await this.vehicle(trx, t, id);
      const [v] = await this.overview(trx, t, id);
      const documents = await trx.selectFrom('fleet_document').selectAll().where('vehicle_id', '=', id).orderBy('expires_on', 'desc').execute();
      const costs = await trx.selectFrom('fleet_cost as c').leftJoin('treasury_movement as m', (j) => j.onRef('m.id', '=', 'c.movement_id').onRef('m.company_id', '=', 'c.company_id'))
        .leftJoin('treasury_account as a', (j) => j.onRef('a.id', '=', 'm.account_id').onRef('a.company_id', '=', 'm.company_id'))
        .selectAll('c').select('a.name as account_name').where('c.vehicle_id', '=', id).orderBy('c.date', 'desc').orderBy('c.created_at', 'desc').limit(500).execute();
      const odometerReadings = await trx.selectFrom('fleet_odometer').selectAll().where('vehicle_id', '=', id).orderBy('date', 'desc').orderBy('odometer', 'desc').limit(200).execute();
      const currentIds = new Set(Object.values(v.documents).map((d) => d.id));
      // Indicateurs sur les 12 derniers mois.
      const from = addDays(today(), -365);
      const recent = costs.filter((c) => c.date >= from);
      const readings = [...recent.map((c) => c.odometer), ...odometerReadings.filter((r) => r.date >= from).map((r) => r.odometer)].filter((o): o is number => o !== null);
      const km = readings.length >= 2 ? Math.max(...readings) - Math.min(...readings) : 0;
      const total = recent.reduce((s, c) => s + Number(c.amount), 0);
      return {
        ...v,
        documentsHistory: documents.map((d) => ({ id: d.id, kind: d.kind, label: d.label ?? DOC_LABEL[d.kind], reference: d.reference, startDate: d.start_date, expiresOn: d.expires_on,
          state: docState(d.expires_on), current: currentIds.has(d.id) })),
        costs: costs.map((c) => ({ id: c.id, date: c.date, kind: c.kind, label: c.label, amount: Number(c.amount), liters: c.liters === null ? null : Number(c.liters), odometer: c.odometer,
          supplier: c.supplier, paidFrom: c.movement_id ? c.account_name : null, movementId: c.movement_id })),
        readings: odometerReadings.map((r) => ({ id: r.id, date: r.date, odometer: r.odometer, note: r.note })),
        stats: {
          from, total, km, costPerKm: km > 0 ? Math.round(total / km) : null,
          liters: recent.reduce((s, c) => s + (c.kind === 'fuel' && c.liters ? Number(c.liters) : 0), 0),
          consumption: consumption(recent.filter((c) => c.kind === 'fuel').map((c) => ({ odometer: c.odometer, liters: c.liters === null ? null : Number(c.liters) }))),
        },
      };
    });
  }

  @Permission('purchases.create') @RequireFeature(FEATURE)
  @Patch('vehicles/:id')
  update(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(VehicleSchema.partial().strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      const v = await this.vehicle(trx, t, id, true);
      await this.checkLinks(trx, t, { ...input, plate: input.plate && input.plate !== v.plate ? input.plate : undefined }, id);
      const patch: Record<string, unknown> = {};
      const map: Record<string, string> = { plate: 'plate', kind: 'kind', make: 'make', model: 'model', fuel: 'fuel', year: 'year', siteId: 'site_id', driverId: 'driver_id',
        fixedAssetId: 'fixed_asset_id', initialOdometer: 'initial_odometer', serviceIntervalKm: 'service_interval_km', status: 'status', notes: 'notes' };
      for (const [k, col] of Object.entries(map)) if ((input as Record<string, unknown>)[k] !== undefined) patch[col] = (input as Record<string, unknown>)[k];
      if (patch.site_id === null) delete patch.site_id;
      if (!Object.keys(patch).length) return { ok: true };
      await trx.updateTable('fleet_vehicle').set({ ...patch, updated_at: new Date() }).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'fleet.vehicle_updated', entityType: 'fleet_vehicle', entityId: id, data: { plate: v.plate, changes: Object.keys(patch) } });
      return { ok: true };
    });
  }

  /**
   * Suppression d'un véhicule créé par erreur : refusée tant qu'une de ses dépenses est enregistrée en trésorerie (à contre-passer d'abord).
   * Ses échéances, dépenses de suivi et relevés de compteur sont supprimés avec lui. Un véhicule réel qui quitte la flotte se « sort » plutôt.
   */
  @Permission('purchases.cancel') @RequireFeature(FEATURE)
  @Delete('vehicles/:id')
  remove(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const v = await this.vehicle(trx, t, id, true);
      const paid = await trx.selectFrom('fleet_cost as c').innerJoin('treasury_movement as m', (j) => j.onRef('m.id', '=', 'c.movement_id').onRef('m.company_id', '=', 'c.company_id'))
        .select((eb) => eb.fn.countAll<string>().as('n')).where('c.vehicle_id', '=', id).where('m.reversed_by', 'is', null).executeTakeFirst();
      const n = Number(paid?.n ?? 0);
      if (n) throw conflict(`${n > 1 ? `${n} dépenses de ce véhicule sont enregistrées` : 'Une dépense de ce véhicule est enregistrée'} en trésorerie : contre-passez-${n > 1 ? 'les' : 'la'} depuis la trésorerie avant de supprimer le véhicule, ou sortez-le simplement de la flotte.`, 'vehicle_in_treasury');
      const count = async (table: 'fleet_cost' | 'fleet_document' | 'fleet_odometer') =>
        Number((await trx.selectFrom(table).select((eb) => eb.fn.countAll<string>().as('n')).where('vehicle_id', '=', id).executeTakeFirst())?.n ?? 0);
      const removed = { costs: await count('fleet_cost'), documents: await count('fleet_document'), readings: await count('fleet_odometer') };
      await trx.deleteFrom('fleet_vehicle').where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'fleet.vehicle_deleted', entityType: 'fleet_vehicle', entityId: id, data: { plate: v.plate, ...removed } });
      return { ok: true, ...removed };
    });
  }

  @Permission('purchases.create') @RequireFeature(FEATURE)
  @Post('vehicles/:id/documents')
  addDocument(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(DocumentSchema, body);
    if (input.startDate && input.startDate > input.expiresOn) throw badRequest("La date d'expiration précède la date de début.", undefined, 'invalid_period');
    return this.db.tenant(t.ctx, async (trx) => {
      const v = await this.vehicle(trx, t, id);
      const d = await trx.insertInto('fleet_document').values({ company_id: t.companyId, vehicle_id: id, kind: input.kind, label: input.label ?? null, reference: input.reference ?? null,
        start_date: input.startDate ?? null, expires_on: input.expiresOn, created_by: t.ctx.userId }).returning('id').executeTakeFirstOrThrow();
      await this.audit.tenant(trx, t.ctx, { action: 'fleet.document_added', entityType: 'fleet_vehicle', entityId: id, data: { plate: v.plate, kind: input.kind, expiresOn: input.expiresOn } });
      return { id: d.id };
    });
  }

  @Permission('purchases.create') @RequireFeature(FEATURE)
  @Delete('documents/:id')
  removeDocument(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      if (!isUuid(id)) throw notFound('Échéance');
      const d = await trx.selectFrom('fleet_document').selectAll().where('id', '=', id).executeTakeFirst();
      if (!d) throw notFound('Échéance');
      const v = await this.vehicle(trx, t, d.vehicle_id);
      await trx.deleteFrom('fleet_document').where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'fleet.document_removed', entityType: 'fleet_vehicle', entityId: v.id, data: { plate: v.plate, kind: d.kind, expiresOn: d.expires_on } });
      return { ok: true };
    });
  }

  /** Dépense d'un véhicule ; payée depuis un compte de Kora, elle y est enregistrée comme dépense de trésorerie (écriture comptable comprise). */
  @Permission('purchases.create') @RequireFeature(FEATURE)
  @Post('vehicles/:id/costs')
  addCost(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(CostSchema, body);
    if (input.date > today()) throw badRequest('La date de la dépense ne peut pas être dans le futur.', undefined, 'future_date');
    if (input.accountId && !t.permissions.has('cash.create')) throw forbidden("Vous n'avez pas le droit d'enregistrer une dépense en trésorerie.", 'cash_forbidden');
    return this.db.tenant(t.ctx, async (trx) => {
      const v = await this.vehicle(trx, t, id);
      if (v.status === 'retired') throw conflict('Ce véhicule est sorti de la flotte.', 'vehicle_retired');
      let movementId: string | null = null;
      if (input.accountId) {
        const map = TREASURY[input.kind];
        const label = `${v.plate} — ${input.label}`;
        const m = await this.treasury.record(trx, t, { accountId: input.accountId, date: input.date, direction: 'out', amount: input.amount, category: map.category, counterpart: map.counterpart ?? null,
          label, sourceType: 'expense', reference: v.plate });
        await this.audit.tenant(trx, t.ctx, { action: 'treasury.expense_recorded', entityType: 'treasury_movement', entityId: m.id, data: { amount: input.amount, category: map.category, label } });
        movementId = m.id;
      }
      const c = await trx.insertInto('fleet_cost').values({ company_id: t.companyId, vehicle_id: id, date: input.date, kind: input.kind, label: input.label, amount: input.amount,
        liters: input.kind === 'fuel' ? input.liters ?? null : null, odometer: input.odometer ?? null, supplier: input.supplier ?? null, movement_id: movementId, created_by: t.ctx.userId })
        .returning('id').executeTakeFirstOrThrow();
      await this.audit.tenant(trx, t.ctx, { action: 'fleet.cost_added', entityType: 'fleet_vehicle', entityId: id, data: { plate: v.plate, kind: input.kind, amount: input.amount, movementId } });
      return { id: c.id, movementId };
    });
  }

  /** Relevé du compteur kilométrique : met à jour le kilométrage du véhicule et le décompte avant la prochaine vidange. */
  @Permission('purchases.create') @RequireFeature(FEATURE)
  @Post('vehicles/:id/odometer')
  addReading(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(ReadingSchema, body);
    if (input.date > today()) throw badRequest('La date du relevé ne peut pas être dans le futur.', undefined, 'future_date');
    return this.db.tenant(t.ctx, async (trx) => {
      const v = await this.vehicle(trx, t, id);
      if (v.status === 'retired') throw conflict('Ce véhicule est sorti de la flotte.', 'vehicle_retired');
      if (input.odometer < v.initial_odometer) throw badRequest(`Le compteur était déjà à ${v.initial_odometer.toLocaleString('fr-FR')} km à la mise en flotte.`, undefined, 'odometer_backwards');
      // Un compteur ne recule pas : le relevé doit rester entre ceux des dates qui l'encadrent.
      const around = await sql<{ before: number | null; after: number | null }>`
        SELECT max(odometer) FILTER (WHERE date <= ${input.date}) AS before, min(odometer) FILTER (WHERE date > ${input.date}) AS after FROM (
          SELECT date, odometer FROM fleet_odometer WHERE vehicle_id = ${id}
          UNION ALL SELECT date, odometer FROM fleet_cost WHERE vehicle_id = ${id} AND odometer IS NOT NULL) r`.execute(trx);
      const { before, after } = around.rows[0] ?? { before: null, after: null };
      if (before !== null && input.odometer < before) throw badRequest(`Un relevé antérieur indique déjà ${Number(before).toLocaleString('fr-FR')} km : le compteur ne peut pas reculer.`, undefined, 'odometer_backwards');
      if (after !== null && input.odometer > after) throw badRequest(`Un relevé plus récent indique ${Number(after).toLocaleString('fr-FR')} km : vérifiez la date ou le kilométrage.`, undefined, 'odometer_backwards');
      const r = await trx.insertInto('fleet_odometer').values({ company_id: t.companyId, vehicle_id: id, date: input.date, odometer: input.odometer, note: input.note ?? null, created_by: t.ctx.userId })
        .returning('id').executeTakeFirstOrThrow();
      await this.audit.tenant(trx, t.ctx, { action: 'fleet.odometer_recorded', entityType: 'fleet_vehicle', entityId: id, data: { plate: v.plate, date: input.date, odometer: input.odometer } });
      const [o] = await this.overview(trx, t, id);
      return { id: r.id, odometer: o.odometer, service: o.service };
    });
  }

  @Permission('purchases.create') @RequireFeature(FEATURE)
  @Delete('odometer/:id')
  removeReading(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      if (!isUuid(id)) throw notFound('Relevé');
      const r = await trx.selectFrom('fleet_odometer').selectAll().where('id', '=', id).executeTakeFirst();
      if (!r) throw notFound('Relevé');
      const v = await this.vehicle(trx, t, r.vehicle_id);
      await trx.deleteFrom('fleet_odometer').where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'fleet.odometer_removed', entityType: 'fleet_vehicle', entityId: v.id, data: { plate: v.plate, date: r.date, odometer: r.odometer } });
      return { ok: true };
    });
  }

  /** Retrait d'une dépense saisie par erreur ; celle payée en trésorerie se corrige d'abord là-bas (contre-passation). */
  @Permission('purchases.create') @RequireFeature(FEATURE)
  @Delete('costs/:id')
  removeCost(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      if (!isUuid(id)) throw notFound('Dépense');
      const c = await trx.selectFrom('fleet_cost').selectAll().where('id', '=', id).executeTakeFirst();
      if (!c) throw notFound('Dépense');
      const v = await this.vehicle(trx, t, c.vehicle_id);
      if (c.movement_id) {
        const m = await trx.selectFrom('treasury_movement').select(['reversed_by']).where('id', '=', c.movement_id).executeTakeFirst();
        if (m && !m.reversed_by) throw conflict('Cette dépense est enregistrée en trésorerie : contre-passez-la depuis la trésorerie avant de la retirer.', 'cost_in_treasury');
      }
      await trx.deleteFrom('fleet_cost').where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'fleet.cost_removed', entityType: 'fleet_vehicle', entityId: v.id, data: { plate: v.plate, kind: c.kind, amount: Number(c.amount) } });
      return { ok: true };
    });
  }

  /** Toutes les dépenses de la flotte sur une période, avec filtres. */
  @Permission('purchases.read') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get('costs')
  costs(@Tenant() t: TenantInfo, @Query() query: unknown) {
    const f = parse(z.object({ from: isoDate, to: isoDate.optional(), vehicleId: z.string().uuid().optional(), kind: z.enum(COST_KINDS).optional() }), query);
    return this.db.tenant(t.ctx, async (trx) => {
      const rows = await inScope(trx.selectFrom('fleet_cost as c').innerJoin('fleet_vehicle as v', (j) => j.onRef('v.id', '=', 'c.vehicle_id').onRef('v.company_id', '=', 'c.company_id'))
        .leftJoin('treasury_movement as m', (j) => j.onRef('m.id', '=', 'c.movement_id').onRef('m.company_id', '=', 'c.company_id'))
        .leftJoin('treasury_account as a', (j) => j.onRef('a.id', '=', 'm.account_id').onRef('a.company_id', '=', 'm.company_id'))
        .selectAll('c').select(['v.plate', 'a.name as account_name']), t, 'v.site_id')
        .where('c.date', '>=', f.from).$if(!!f.to, (q) => q.where('c.date', '<=', f.to!))
        .$if(!!f.vehicleId, (q) => q.where('c.vehicle_id', '=', f.vehicleId!)).$if(!!f.kind, (q) => q.where('c.kind', '=', f.kind!))
        .orderBy('c.date', 'desc').orderBy('c.created_at', 'desc').limit(1000).execute();
      return rows.map((c) => ({ id: c.id, vehicleId: c.vehicle_id, plate: c.plate, date: c.date, kind: c.kind, label: c.label, amount: Number(c.amount),
        liters: c.liters === null ? null : Number(c.liters), odometer: c.odometer, supplier: c.supplier, paidFrom: c.movement_id ? c.account_name : null }));
    });
  }

  /** Analyse des coûts depuis une date : par mois et par nature, et par véhicule (kilomètres, coût au km, consommation). */
  @Permission('purchases.read') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get('analysis')
  analysis(@Tenant() t: TenantInfo, @Query() query: unknown) {
    const { from } = parse(z.object({ from: isoDate }), query);
    return this.db.tenant(t.ctx, async (trx) => {
      const rows = await inScope(trx.selectFrom('fleet_cost as c').innerJoin('fleet_vehicle as v', (j) => j.onRef('v.id', '=', 'c.vehicle_id').onRef('v.company_id', '=', 'c.company_id'))
        .select(['c.vehicle_id', 'v.plate', 'v.make', 'v.model', 'c.date', 'c.kind', 'c.amount', 'c.liters', 'c.odometer']), t, 'v.site_id').where('c.date', '>=', from).execute();
      const extra = await inScope(trx.selectFrom('fleet_odometer as r').innerJoin('fleet_vehicle as v', (j) => j.onRef('v.id', '=', 'r.vehicle_id').onRef('v.company_id', '=', 'r.company_id'))
        .select(['r.vehicle_id', 'r.odometer']), t, 'v.site_id').where('r.date', '>=', from).execute();
      const months: Record<string, Record<string, number>> = {};
      for (let d = `${from.slice(0, 7)}-01`; d <= today(); ) {
        months[d.slice(0, 7)] = {};
        const x = new Date(`${d}T00:00:00Z`); x.setUTCMonth(x.getUTCMonth() + 1); d = x.toISOString().slice(0, 10);
      }
      const byKind: Record<string, number> = {};
      const byVehicle = new Map<string, { id: string; plate: string; name: string; total: number; byKind: Record<string, number>; readings: number[]; fills: { odometer: number | null; liters: number | null }[]; liters: number }>();
      for (const r of rows) {
        const amount = Number(r.amount);
        const m = (months[r.date.slice(0, 7)] ??= {});
        m[r.kind] = (m[r.kind] ?? 0) + amount;
        byKind[r.kind] = (byKind[r.kind] ?? 0) + amount;
        const v = byVehicle.get(r.vehicle_id) ?? { id: r.vehicle_id, plate: r.plate, name: [r.make, r.model].filter(Boolean).join(' '), total: 0, byKind: {}, readings: [], fills: [], liters: 0 };
        v.total += amount; v.byKind[r.kind] = (v.byKind[r.kind] ?? 0) + amount;
        if (r.odometer !== null) v.readings.push(r.odometer);
        if (r.kind === 'fuel') { const l = r.liters === null ? null : Number(r.liters); v.fills.push({ odometer: r.odometer, liters: l }); v.liters += l ?? 0; }
        byVehicle.set(r.vehicle_id, v);
      }
      for (const r of extra) byVehicle.get(r.vehicle_id)?.readings.push(r.odometer);
      const vehicles = [...byVehicle.values()].map(({ readings, fills, ...v }) => {
        const km = readings.length >= 2 ? Math.max(...readings) - Math.min(...readings) : 0;
        return { ...v, km, costPerKm: km > 0 ? Math.round(v.total / km) : null, consumption: consumption(fills) };
      }).sort((a, b) => b.total - a.total);
      return {
        months: Object.entries(months).sort(([a], [b]) => a.localeCompare(b)).map(([month, k]) => ({ month, ...Object.fromEntries(COST_KINDS.map((c) => [c, k[c] ?? 0])), total: Object.values(k).reduce((s, x) => s + x, 0) })),
        byKind: COST_KINDS.map((k) => ({ key: k, amount: byKind[k] ?? 0 })).filter((k) => k.amount > 0).sort((a, b) => b.amount - a.amount),
        vehicles, total: rows.reduce((s, r) => s + Number(r.amount), 0),
      };
    });
  }
}
