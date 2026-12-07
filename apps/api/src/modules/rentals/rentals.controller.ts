import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { sql } from 'kysely';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { badRequest, conflict, notFound } from '../../common/errors';
import { RequireFeature } from '../../common/features';
import { isUuid } from '../../common/ids';
import { nextNumber } from '../../common/numbering';
import type { TenantInfo } from '../../common/request-context';
import { assertSiteAccess, inScope, workingSite } from '../../common/sites';
import { parse } from '../../common/validation';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import { AuditService } from '../audit/audit.service';
import { isoDate } from '../sales/sales.controller';
import { SalesService } from '../sales/sales.service';
import { TreasuryService } from '../treasury/treasury.service';
import { addDays, daysBetween, fr, leasePeriod, money, today } from './lease-period';

const FEATURE = 'rentals';
/** Dépôts et cautionnements reçus (SYSCOHADA). */
export const DEPOSIT_ACCOUNT = '165000';
/** Articles de service créés à la première facture de loyer (compte 706) ; l'entreprise peut les renommer. */
const RENT_PRODUCT = { code: 'LOC-LOYER', name: 'Loyer' };
const CHARGES_PRODUCT = { code: 'LOC-CHARGES', name: 'Charges locatives' };
/** Rattrapage au plus de 24 périodes d'un coup (bail saisi avec une date de début ancienne). */
const MAX_CATCH_UP = 24;
/** Fin de bail signalée 60 jours avant. */
export const ENDING_WARNING_DAYS = 60;

export const UNIT_KINDS = ['apartment', 'house', 'studio', 'room', 'shop', 'office', 'warehouse', 'land', 'parking', 'other'] as const;

const text = (max: number) => z.string().trim().max(max).transform((v) => v || null).nullable().optional();
const amount = z.coerce.number().min(0).max(1e12).transform(money);
const PropertySchema = z.object({
  name: z.string().trim().min(2, { message: 'Indiquez le nom du bien' }).max(120),
  address: text(200), city: text(80), notes: text(2000),
  siteId: z.string().uuid({ message: 'Site introuvable' }).nullable().optional(),
}).strict();
const UnitSchema = z.object({
  name: z.string().trim().min(1, { message: 'Indiquez le nom du lot' }).max(80),
  kind: z.enum(UNIT_KINDS).default('apartment'),
  area: z.coerce.number().positive().max(1e7).nullable().optional(),
  rent: amount.nullable().optional(), charges: amount.nullable().optional(), notes: text(1000),
  archived: z.boolean().optional(),
}).strict();
const LeaseSchema = z.object({
  unitId: z.string().uuid({ message: 'Lot introuvable' }),
  contactId: z.string().uuid({ message: 'Locataire introuvable' }),
  startDate: isoDate, endDate: isoDate.nullable().optional(),
  periodicity: z.enum(['monthly', 'quarterly']).default('monthly'),
  rent: z.coerce.number().positive({ message: 'Le loyer doit être positif' }).max(1e12).transform(money),
  charges: amount.default(0),
  vatRate: z.coerce.number().min(0).max(100).default(0),
  paymentDays: z.coerce.number().int().min(0).max(60).default(5),
  deposit: amount.default(0),
  notes: text(2000),
}).strict();
const LeaseUpdateSchema = LeaseSchema.pick({ rent: true, charges: true, vatRate: true, paymentDays: true, deposit: true, notes: true }).partial().strict();
const PayFrom = z.object({ accountId: z.string().uuid({ message: 'Choisissez le compte' }), date: isoDate.optional() }).strict();

/** Gestion locative des biens de l'entreprise : immeubles, lots, baux, appels de loyer, quittances, impayés et cautions. */
@ApiTags('Gestion locative')
@Controller('company/rentals')
export class RentalsController {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, private readonly sales: SalesService, private readonly treasury: TreasuryService) {}

  // ------------------------------------------------------------------ outils
  private async property(trx: TenantTrx, t: TenantInfo, id: string) {
    if (!isUuid(id)) throw notFound('Bien');
    const p = await trx.selectFrom('rental_property').selectAll().where('id', '=', id).executeTakeFirst();
    if (!p) throw notFound('Bien');
    assertSiteAccess(t, p.site_id);
    return p;
  }

  private async unit(trx: TenantTrx, t: TenantInfo, id: string) {
    if (!isUuid(id)) throw notFound('Lot');
    const u = await trx.selectFrom('rental_unit as u').innerJoin('rental_property as p', (j) => j.onRef('p.id', '=', 'u.property_id').onRef('p.company_id', '=', 'u.company_id'))
      .selectAll('u').select(['p.name as property_name', 'p.site_id']).where('u.id', '=', id).executeTakeFirst();
    if (!u) throw notFound('Lot');
    assertSiteAccess(t, u.site_id);
    return u;
  }

  private async lease(trx: TenantTrx, t: TenantInfo, id: string, lock = false) {
    if (!isUuid(id)) throw notFound('Bail');
    const l = await trx.selectFrom('rental_lease').selectAll().where('id', '=', id).$if(lock, (q) => q.forUpdate()).executeTakeFirst();
    if (!l) throw notFound('Bail');
    assertSiteAccess(t, l.site_id);
    return l;
  }

  /** Un lot n'a qu'un bail à la fois : refus d'un bail qui chevauche un autre bail du même lot. */
  private async assertFree(trx: TenantTrx, unitId: string, start: string, end: string | null, selfId?: string) {
    const other = await trx.selectFrom('rental_lease').select(['number', 'start_date', 'end_date']).where('unit_id', '=', unitId)
      .$if(!!selfId, (q) => q.where('id', '<>', selfId!))
      .where((w) => w.or([w('end_date', 'is', null), w('end_date', '>=', start)]))
      .$if(!!end, (q) => q.where('start_date', '<=', end!)).executeTakeFirst();
    if (other) throw conflict(`Ce lot est déjà loué sur cette période (bail ${other.number} depuis le ${fr(other.start_date)}${other.end_date ? ` jusqu'au ${fr(other.end_date)}` : ''}).`, 'unit_taken');
  }

  /** Articles « Loyer » et « Charges locatives » (services, compte 706), créés une fois. */
  private async products(trx: TenantTrx, t: TenantInfo) {
    const out: Record<string, string> = {};
    for (const def of [RENT_PRODUCT, CHARGES_PRODUCT]) {
      let p = await trx.selectFrom('product').select('id').where('code', '=', def.code).executeTakeFirst();
      if (!p) {
        p = await trx.insertInto('product').values({
          company_id: t.companyId, code: def.code, kind: 'service', name: def.name, unit: 'Mois', sale_price: 0, purchase_price: null, vat_rate: 0, track_stock: false,
          created_by: t.ctx.userId, description: null, archived_at: null,
        } as any).returning('id').executeTakeFirstOrThrow();
      }
      out[def.code] = p.id;
    }
    return out;
  }

  // ------------------------------------------------------------------ tableau de bord
  /** Biens, lots et leur occupation, chiffres clés et points d'attention. */
  @Permission('sales.read') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get()
  index(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const day = today();
      const properties = await inScope(trx.selectFrom('rental_property').selectAll(), t, 'site_id').orderBy('name').execute();
      const pids = properties.map((p) => p.id);
      const units = pids.length ? await trx.selectFrom('rental_unit').selectAll().where('property_id', 'in', pids).orderBy('name').execute() : [];
      const leases = await inScope(trx.selectFrom('rental_lease as l').innerJoin('contact as c', (j) => j.onRef('c.id', '=', 'l.contact_id').onRef('c.company_id', '=', 'l.company_id'))
        .selectAll('l').select(['c.name as tenant']), t, 'l.site_id')
        .where((w) => w.or([w('l.end_date', 'is', null), w('l.end_date', '>=', day), w('l.status', '=', 'active')])).orderBy('l.start_date').execute();
      const open = await this.openInvoices(trx, t);
      // Lots ayant (ou ayant eu) un bail : ils s'archivent, ils ne se suppriment pas.
      const leased = new Set((units.length ? await trx.selectFrom('rental_lease').select('unit_id').distinct().where('unit_id', 'in', units.map((u) => u.id)).execute() : []).map((r) => r.unit_id));
      const monthStart = `${day.slice(0, 7)}-01`;
      const billed = await inScope(trx.selectFrom('sales_document').select([sql<string>`coalesce(sum(total_ttc), 0)`.as('ttc')])
        .where('lease_id', 'is not', null).where('type', '=', 'invoice').where('status', 'not in', ['draft', 'cancelled']).where('period_start', '>=', monthStart), t, 'site_id').executeTakeFirstOrThrow();
      const collected = await inScope(trx.selectFrom('sales_payment as y').innerJoin('sales_document as d', (j) => j.onRef('d.id', '=', 'y.document_id').onRef('d.company_id', '=', 'y.company_id'))
        .select([sql<string>`coalesce(sum(y.amount), 0)`.as('amount')]).where('d.lease_id', 'is not', null).where('y.paid_on', '>=', monthStart), t, 'd.site_id').executeTakeFirstOrThrow();
      const drafts = await inScope(trx.selectFrom('sales_document').select(sql<string>`count(*)`.as('n')).where('lease_id', 'is not', null).where('status', '=', 'draft'), t, 'site_id').executeTakeFirstOrThrow();

      const unitView = (u: (typeof units)[number]) => {
        const current = leases.find((l) => l.unit_id === u.id && l.start_date <= day && (!l.end_date || l.end_date >= day));
        const next = leases.find((l) => l.unit_id === u.id && l.start_date > day);
        const unpaid = current ? open.filter((o) => o.leaseId === current.id && o.overdue).reduce((s, o) => s + o.balance, 0) : 0;
        return {
          id: u.id, name: u.name, kind: u.kind, area: u.area === null ? null : Number(u.area), rent: u.rent === null ? null : Number(u.rent), charges: u.charges === null ? null : Number(u.charges),
          notes: u.notes, archived: !!u.archived_at, hasLeases: leased.has(u.id),
          state: current ? (current.end_date && current.end_date <= addDays(day, ENDING_WARNING_DAYS) ? 'ending' : 'occupied') : 'vacant',
          lease: current ? { id: current.id, number: current.number, tenant: current.tenant, rent: Number(current.rent), charges: Number(current.charges), endDate: current.end_date, unpaid } : null,
          upcoming: next ? { id: next.id, number: next.number, tenant: next.tenant, startDate: next.start_date } : null,
        };
      };
      const tree = properties.map((p) => ({ id: p.id, name: p.name, address: p.address, city: p.city, notes: p.notes, siteId: p.site_id,
        units: units.filter((u) => u.property_id === p.id).map(unitView) }));
      const live = tree.flatMap((p) => p.units).filter((u) => !u.archived);
      const occupied = live.filter((u) => u.state !== 'vacant').length;
      const due = leases.filter((l) => l.status === 'active' && l.next_date <= day && (!l.end_date || l.next_date <= l.end_date)).length;
      return {
        properties: tree,
        totals: {
          units: live.length, occupied, vacant: live.length - occupied, occupancy: live.length ? Math.round((occupied / live.length) * 100) : null,
          rentRoll: live.reduce((s, u) => s + (u.lease ? u.lease.rent + u.lease.charges : 0), 0),
          billedThisMonth: Number(billed.ttc), collectedThisMonth: Number(collected.amount),
          unpaid: open.filter((o) => o.overdue).reduce((s, o) => s + o.balance, 0), unpaidLeases: new Set(open.filter((o) => o.overdue).map((o) => o.leaseId)).size,
          deposits: leases.filter((l) => l.deposit_movement_id && !l.deposit_refund_movement_id).reduce((s, l) => s + Number(l.deposit), 0),
          dueCalls: due, drafts: Number(drafts.n),
          ending: live.filter((u) => u.state === 'ending').length,
        },
      };
    });
  }

  /** Factures de loyer émises non soldées, avec leur reste dû et leur retard. */
  private async openInvoices(trx: TenantTrx, t: TenantInfo, leaseId?: string) {
    const day = today();
    const rows = await inScope(trx.selectFrom('sales_document as d')
      .innerJoin('rental_lease as l', (j) => j.onRef('l.id', '=', 'd.lease_id').onRef('l.company_id', '=', 'd.company_id'))
      .innerJoin('rental_unit as u', (j) => j.onRef('u.id', '=', 'l.unit_id').onRef('u.company_id', '=', 'l.company_id'))
      .innerJoin('rental_property as p', (j) => j.onRef('p.id', '=', 'u.property_id').onRef('p.company_id', '=', 'u.company_id'))
      .innerJoin('contact as c', (j) => j.onRef('c.id', '=', 'd.contact_id').onRef('c.company_id', '=', 'd.company_id'))
      .select(['d.id', 'd.number', 'd.due_date', 'd.period_start', 'd.period_end', 'd.total_ttc', 'd.paid_amount', 'd.credited_amount', 'l.id as lease_id', 'l.number as lease_number',
        'u.name as unit', 'p.name as property', 'c.id as contact_id', 'c.name as tenant', 'c.phone'])
      .where('d.type', '=', 'invoice').where('d.status', 'in', ['issued', 'partially_paid']).$if(!!leaseId, (q) => q.where('d.lease_id', '=', leaseId!)), t, 'd.site_id')
      .orderBy('d.due_date').execute();
    return rows.map((r) => {
      const balance = money(Number(r.total_ttc) - Number(r.paid_amount) - Number(r.credited_amount));
      const late = r.due_date ? Math.max(0, daysBetween(r.due_date, day) - 1) : 0;
      return { id: r.id, number: r.number, dueDate: r.due_date, periodStart: r.period_start, periodEnd: r.period_end, totalTtc: Number(r.total_ttc), balance,
        overdue: !!r.due_date && r.due_date < day, daysLate: late, leaseId: r.lease_id, leaseNumber: r.lease_number, unit: r.unit, property: r.property,
        tenant: { id: r.contact_id, name: r.tenant, phone: r.phone } };
    }).filter((r) => r.balance > 0);
  }

  /** Listes des formulaires : sites, locataires possibles (clients), comptes de trésorerie. */
  @Permission('sales.read') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get('options')
  options(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const sites = await inScope(trx.selectFrom('site').select(['id', 'name', 'is_default']), t, 'id').orderBy('name').execute();
      const tenants = await trx.selectFrom('contact').select(['id', 'code', 'name', 'phone']).where('kind', '<>', 'supplier').where('archived_at', 'is', null).orderBy('name').limit(2000).execute();
      const canCash = t.permissions.has('cash.create') && !t.readOnly;
      const accounts = canCash ? await inScope(trx.selectFrom('treasury_account').select(['id', 'name', 'kind']).where('archived_at', 'is', null), t, 'site_id').orderBy('kind').orderBy('name').execute() : [];
      return { sites: sites.map((s) => ({ id: s.id, name: s.name })), defaultSiteId: workingSite(t) ?? sites.find((s) => s.is_default)?.id ?? sites[0]?.id ?? null, tenants, accounts, canCash };
    });
  }

  // ------------------------------------------------------------------ biens et lots
  @Permission('sales.create') @RequireFeature(FEATURE)
  @Post('properties')
  createProperty(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const input = parse(PropertySchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      const siteId = input.siteId ?? workingSite(t);
      if (siteId) assertSiteAccess(t, siteId);
      const p = await trx.insertInto('rental_property').values({ company_id: t.companyId, name: input.name, address: input.address ?? null, city: input.city ?? null, notes: input.notes ?? null,
        ...(siteId ? { site_id: siteId } : {}), created_by: t.ctx.userId }).returning('id').executeTakeFirstOrThrow();
      await this.audit.tenant(trx, t.ctx, { action: 'rental.property_created', entityType: 'rental_property', entityId: p.id, data: { name: input.name } });
      return { id: p.id };
    });
  }

  @Permission('sales.update') @RequireFeature(FEATURE)
  @Patch('properties/:id')
  updateProperty(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(PropertySchema.partial().strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      await this.property(trx, t, id);
      if (input.siteId) assertSiteAccess(t, input.siteId);
      const patch = Object.fromEntries(Object.entries({ name: input.name, address: input.address, city: input.city, notes: input.notes, site_id: input.siteId ?? undefined }).filter(([, v]) => v !== undefined));
      if (Object.keys(patch).length) await trx.updateTable('rental_property').set(patch).where('id', '=', id).execute();
      return { ok: true };
    });
  }

  @Permission('sales.create') @RequireFeature(FEATURE)
  @Post('properties/:id/units')
  createUnit(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(UnitSchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      const p = await this.property(trx, t, id);
      if (await trx.selectFrom('rental_unit').select('id').where('property_id', '=', id).where('name', '=', input.name).executeTakeFirst()) throw conflict(`Le lot « ${input.name} » existe déjà dans ${p.name}.`, 'duplicate_unit');
      const u = await trx.insertInto('rental_unit').values({ company_id: t.companyId, property_id: id, name: input.name, kind: input.kind, area: input.area ?? null,
        rent: input.rent ?? null, charges: input.charges ?? null, notes: input.notes ?? null }).returning('id').executeTakeFirstOrThrow();
      await this.audit.tenant(trx, t.ctx, { action: 'rental.unit_created', entityType: 'rental_unit', entityId: u.id, data: { property: p.name, name: input.name } });
      return { id: u.id };
    });
  }

  @Permission('sales.update') @RequireFeature(FEATURE)
  @Patch('units/:id')
  updateUnit(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(UnitSchema.partial().strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      const u = await this.unit(trx, t, id);
      if (input.name && input.name !== u.name && await trx.selectFrom('rental_unit').select('id').where('property_id', '=', u.property_id).where('name', '=', input.name).executeTakeFirst()) {
        throw conflict(`Le lot « ${input.name} » existe déjà dans ${u.property_name}.`, 'duplicate_unit');
      }
      if (input.archived) {
        const busy = await trx.selectFrom('rental_lease').select('number').where('unit_id', '=', id).where((w) => w.or([w('end_date', 'is', null), w('end_date', '>=', today())])).executeTakeFirst();
        if (busy) throw conflict(`Ce lot est loué (bail ${busy.number}) : terminez le bail avant de l'archiver.`, 'unit_leased');
      }
      const patch: Record<string, unknown> = Object.fromEntries(Object.entries({ name: input.name, kind: input.kind, area: input.area, rent: input.rent, charges: input.charges, notes: input.notes }).filter(([, v]) => v !== undefined));
      if (input.archived !== undefined) patch.archived_at = input.archived ? new Date() : null;
      if (Object.keys(patch).length) await trx.updateTable('rental_unit').set(patch).where('id', '=', id).execute();
      return { ok: true };
    });
  }

  /** Suppression d'un lot saisi par erreur : seulement s'il n'a jamais eu de bail (sinon on l'archive, pour garder l'historique). */
  @Permission('sales.cancel') @RequireFeature(FEATURE)
  @Delete('units/:id')
  removeUnit(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const u = await this.unit(trx, t, id);
      const l = await trx.selectFrom('rental_lease').select('number').where('unit_id', '=', id).executeTakeFirst();
      if (l) throw conflict(`Le lot « ${u.name} » a déjà eu un bail (${l.number}) : archivez-le plutôt, pour garder son historique.`, 'unit_has_leases');
      await trx.deleteFrom('rental_unit').where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'rental.unit_deleted', entityType: 'rental_unit', entityId: id, data: { property: u.property_name, name: u.name } });
      return { ok: true };
    });
  }

  /** Suppression d'un bien saisi par erreur, avec ses lots : seulement si aucun de ses lots n'a jamais eu de bail. */
  @Permission('sales.cancel') @RequireFeature(FEATURE)
  @Delete('properties/:id')
  removeProperty(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const p = await this.property(trx, t, id);
      const l = await trx.selectFrom('rental_lease as l').innerJoin('rental_unit as u', (j) => j.onRef('u.id', '=', 'l.unit_id').onRef('u.company_id', '=', 'l.company_id'))
        .select(['l.number', 'u.name']).where('u.property_id', '=', id).executeTakeFirst();
      if (l) throw conflict(`Le lot « ${l.name} » de ce bien a déjà eu un bail (${l.number}) : le bien ne se supprime plus. Archivez ses lots plutôt.`, 'property_has_leases');
      const units = await trx.deleteFrom('rental_unit').where('property_id', '=', id).returning('id').execute();
      await trx.deleteFrom('rental_property').where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'rental.property_deleted', entityType: 'rental_property', entityId: id, data: { name: p.name, units: units.length } });
      return { ok: true, units: units.length };
    });
  }

  // ------------------------------------------------------------------ baux
  @Permission('sales.read') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get('leases')
  leases(@Tenant() t: TenantInfo, @Query() query: unknown) {
    const { status } = parse(z.object({ status: z.enum(['active', 'ended', 'all']).default('active') }), query);
    return this.db.tenant(t.ctx, async (trx) => {
      const rows = await inScope(trx.selectFrom('rental_lease as l')
        .innerJoin('rental_unit as u', (j) => j.onRef('u.id', '=', 'l.unit_id').onRef('u.company_id', '=', 'l.company_id'))
        .innerJoin('rental_property as p', (j) => j.onRef('p.id', '=', 'u.property_id').onRef('p.company_id', '=', 'u.company_id'))
        .innerJoin('contact as c', (j) => j.onRef('c.id', '=', 'l.contact_id').onRef('c.company_id', '=', 'l.company_id'))
        .selectAll('l').select(['u.name as unit', 'p.name as property', 'c.name as tenant']), t, 'l.site_id')
        .$if(status !== 'all', (q) => q.where('l.status', '=', status as 'active' | 'ended')).orderBy('p.name').orderBy('u.name').execute();
      const open = await this.openInvoices(trx, t);
      const day = today();
      return rows.map((l) => ({
        id: l.id, number: l.number, unit: l.unit, property: l.property, tenant: l.tenant, startDate: l.start_date, endDate: l.end_date, periodicity: l.periodicity,
        rent: Number(l.rent), charges: Number(l.charges), vatRate: Number(l.vat_rate), status: l.status, nextDate: l.status === 'active' ? l.next_date : null,
        due: l.status === 'active' && l.next_date <= day && (!l.end_date || l.next_date <= l.end_date),
        unpaid: open.filter((o) => o.leaseId === l.id && o.overdue).reduce((s, o) => s + o.balance, 0),
        deposit: Number(l.deposit), depositState: l.deposit_refund_movement_id ? 'refunded' : l.deposit_movement_id ? 'held' : Number(l.deposit) > 0 ? 'expected' : 'none',
      }));
    });
  }

  @Permission('sales.create') @RequireFeature(FEATURE)
  @Post('leases')
  createLease(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const input = parse(LeaseSchema, body);
    if (input.endDate && input.endDate < input.startDate) throw badRequest('La fin du bail précède son début.', undefined, 'bad_period');
    return this.db.tenant(t.ctx, async (trx) => {
      const u = await this.unit(trx, t, input.unitId);
      if (u.archived_at) throw conflict('Ce lot est archivé.', 'unit_archived');
      const c = await trx.selectFrom('contact').select(['kind', 'archived_at', 'code']).where('id', '=', input.contactId).executeTakeFirst();
      if (!c) throw badRequest('Locataire introuvable.', undefined, 'unknown_contact');
      if (c.archived_at) throw conflict(`Le contact ${c.code} est archivé.`, 'contact_archived');
      if (c.kind === 'supplier') throw badRequest('Ce contact est enregistré comme fournisseur uniquement.', undefined, 'not_a_customer');
      await this.assertFree(trx, input.unitId, input.startDate, input.endDate ?? null);
      const number = await nextNumber(trx, t.companyId, 'rental_lease', 'BAIL');
      const l = await trx.insertInto('rental_lease').values({
        company_id: t.companyId, number, unit_id: input.unitId, contact_id: input.contactId, site_id: u.site_id, start_date: input.startDate, end_date: input.endDate ?? null,
        periodicity: input.periodicity, rent: input.rent, charges: input.charges, vat_rate: input.vatRate, payment_days: input.paymentDays, deposit: input.deposit,
        deposit_movement_id: null, deposit_refund_movement_id: null, next_date: input.startDate, notes: input.notes ?? null, created_by: t.ctx.userId,
      }).returning('id').executeTakeFirstOrThrow();
      await this.audit.tenant(trx, t.ctx, { action: 'rental.lease_created', entityType: 'rental_lease', entityId: l.id, data: { number, unit: `${u.property_name} — ${u.name}`, rent: input.rent } });
      return { id: l.id, number };
    });
  }

  @Permission('sales.read') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get('leases/:id')
  showLease(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const l = await this.lease(trx, t, id);
      const u = await this.unit(trx, t, l.unit_id);
      const tenant = await trx.selectFrom('contact').select(['id', 'code', 'name', 'phone', 'email']).where('id', '=', l.contact_id).executeTakeFirstOrThrow();
      const invoices = await trx.selectFrom('sales_document').select(['id', 'number', 'status', 'issue_date', 'due_date', 'period_start', 'period_end', 'total_ttc', 'paid_amount', 'credited_amount'])
        .where('lease_id', '=', id).where('type', '=', 'invoice').orderBy('period_start', 'desc').execute();
      const movement = async (mid: string | null) => mid ? await trx.selectFrom('treasury_movement as m').innerJoin('treasury_account as a', (j) => j.onRef('a.id', '=', 'm.account_id').onRef('a.company_id', '=', 'm.company_id'))
        .select(['m.date', 'm.amount', 'a.name as account']).where('m.id', '=', mid).executeTakeFirst() : null;
      const [dIn, dOut] = [await movement(l.deposit_movement_id), await movement(l.deposit_refund_movement_id)];
      const active = l.status === 'active' && (!l.end_date || l.next_date <= l.end_date);
      const day = today();
      return {
        id: l.id, number: l.number, status: l.status, startDate: l.start_date, endDate: l.end_date, periodicity: l.periodicity, rent: Number(l.rent), charges: Number(l.charges),
        vatRate: Number(l.vat_rate), paymentDays: l.payment_days, notes: l.notes, nextDate: active ? l.next_date : null, nextPeriod: active ? leasePeriod(l, l.periods_billed) : null,
        due: active && l.next_date <= day,
        unit: { id: u.id, name: u.name, kind: u.kind, property: { id: u.property_id, name: u.property_name } }, tenant,
        deposit: { amount: Number(l.deposit), received: dIn ? { date: dIn.date, account: dIn.account } : null, refunded: dOut ? { date: dOut.date, account: dOut.account } : null },
        invoices: invoices.map((i) => {
          const balance = money(Number(i.total_ttc) - Number(i.paid_amount) - Number(i.credited_amount));
          return { id: i.id, number: i.number, status: i.status, issueDate: i.issue_date, dueDate: i.due_date, periodStart: i.period_start, periodEnd: i.period_end,
            totalTtc: Number(i.total_ttc), balance, overdue: i.status !== 'draft' && i.status !== 'cancelled' && balance > 0 && !!i.due_date && i.due_date < day,
            receipt: i.status !== 'draft' && i.status !== 'cancelled' && balance <= 0 && Number(i.paid_amount) > 0 };
        }),
      };
    });
  }

  /** Révision du loyer, des charges, de la TVA, du délai de paiement ou de la caution : vaut pour les prochains appels. */
  @Permission('sales.update') @RequireFeature(FEATURE)
  @Patch('leases/:id')
  updateLease(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(LeaseUpdateSchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      const l = await this.lease(trx, t, id, true);
      if (l.status === 'ended') throw conflict(`Le bail ${l.number} est terminé.`, 'lease_ended');
      if (input.deposit !== undefined && l.deposit_movement_id && input.deposit !== Number(l.deposit)) throw conflict('La caution est déjà encaissée : son montant ne change plus.', 'deposit_received');
      const patch: Record<string, unknown> = Object.fromEntries(Object.entries({ rent: input.rent, charges: input.charges, vat_rate: input.vatRate, payment_days: input.paymentDays, deposit: input.deposit, notes: input.notes })
        .filter(([, v]) => v !== undefined));
      if (!Object.keys(patch).length) return { ok: true };
      await trx.updateTable('rental_lease').set({ ...patch, updated_at: new Date() }).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'rental.lease_updated', entityType: 'rental_lease', entityId: id, data: { number: l.number, before: { rent: Number(l.rent), charges: Number(l.charges) }, changes: input } });
      return { ok: true };
    });
  }

  /** Fin du bail (départ du locataire) : plus d'appel de loyer après la date de fin. */
  @Permission('sales.update') @RequireFeature(FEATURE) @HttpCode(200)
  @Post('leases/:id/end')
  endLease(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const { endDate } = parse(z.object({ endDate: isoDate }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      const l = await this.lease(trx, t, id, true);
      if (l.status === 'ended') throw conflict(`Le bail ${l.number} est déjà terminé.`, 'lease_ended');
      if (endDate < l.start_date) throw badRequest('La fin du bail précède son début.', undefined, 'bad_period');
      const billedTo = l.periods_billed ? leasePeriod({ ...l, end_date: null }, l.periods_billed - 1).end : null;
      if (billedTo && endDate < billedTo) throw badRequest(`Les loyers sont appelés jusqu'au ${fr(billedTo)} : choisissez une fin postérieure, ou faites un avoir sur le dernier appel.`, undefined, 'end_before_billed');
      // Terminé tout de suite si plus aucune période n'est à appeler ; sinon à l'appel de la dernière période (au prorata).
      const ended = l.next_date > endDate;
      await trx.updateTable('rental_lease').set({ end_date: endDate, ...(ended ? { status: 'ended' } : {}), updated_at: new Date() }).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'rental.lease_ended', entityType: 'rental_lease', entityId: id, data: { number: l.number, endDate } });
      return { ok: true, ended };
    });
  }

  /**
   * Suppression d'un bail créé par erreur : possible tant qu'aucun appel de loyer n'a reçu de numéro et que la caution n'est pas
   * (ou plus) en trésorerie. Les appels encore en brouillon sont supprimés avec lui ; le lot redevient libre.
   */
  @Permission('sales.cancel') @RequireFeature(FEATURE)
  @Delete('leases/:id')
  removeLease(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const l = await this.lease(trx, t, id, true);
      const docs = await trx.selectFrom('sales_document').select(['id', 'status', 'number']).where('lease_id', '=', id).execute();
      const issued = docs.filter((d) => d.status !== 'draft' || d.number);
      if (issued.length) throw conflict(`Le bail ${l.number} a déjà ${issued.length > 1 ? `${issued.length} appels de loyer émis` : 'un appel de loyer émis'} : il ne se supprime plus. Mettez-y fin à la date de départ du locataire, et annulez au besoin les appels par un avoir.`, 'lease_invoiced');
      for (const mId of [l.deposit_movement_id, l.deposit_refund_movement_id]) {
        if (!mId) continue;
        const m = await trx.selectFrom('treasury_movement').select('reversed_by').where('id', '=', mId).executeTakeFirst();
        if (m && !m.reversed_by) throw conflict('La caution de ce bail est enregistrée en trésorerie : contre-passez son mouvement depuis la trésorerie avant de supprimer le bail.', 'deposit_received');
      }
      if (docs.length) await trx.deleteFrom('sales_document').where('lease_id', '=', id).where('status', '=', 'draft').where('number', 'is', null).execute();
      await trx.deleteFrom('rental_lease').where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'rental.lease_deleted', entityType: 'rental_lease', entityId: id, data: { number: l.number, contactId: l.contact_id, unitId: l.unit_id, drafts: docs.length } });
      return { ok: true, drafts: docs.length };
    });
  }

  /** Encaissement de la caution : dépôt reçu (D trésorerie / C 165). */
  @Permission('cash.create') @RequireFeature(FEATURE) @HttpCode(200)
  @Post('leases/:id/deposit')
  receiveDeposit(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(PayFrom, body);
    return this.db.tenant(t.ctx, async (trx) => {
      const l = await this.lease(trx, t, id, true);
      if (Number(l.deposit) <= 0) throw conflict("Ce bail ne prévoit pas de caution.", 'no_deposit');
      if (l.deposit_movement_id) throw conflict('La caution est déjà encaissée.', 'deposit_received');
      const u = await this.unit(trx, t, l.unit_id);
      const m = await this.treasury.record(trx, t, { accountId: input.accountId, date: input.date ?? today(), direction: 'in', amount: Number(l.deposit), category: 'other_income',
        counterpart: DEPOSIT_ACCOUNT, contactId: l.contact_id, label: `Caution bail ${l.number} — ${u.property_name}, ${u.name}`, sourceType: 'income', reference: l.number });
      await trx.updateTable('rental_lease').set({ deposit_movement_id: m.id, updated_at: new Date() }).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'rental.deposit_received', entityType: 'rental_lease', entityId: id, data: { number: l.number, amount: Number(l.deposit), movementId: m.id } });
      return { ok: true, movementId: m.id };
    });
  }

  /** Restitution de la caution au départ du locataire (D 165 / C trésorerie). */
  @Permission('cash.create') @RequireFeature(FEATURE) @HttpCode(200)
  @Post('leases/:id/deposit-refund')
  refundDeposit(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(PayFrom, body);
    return this.db.tenant(t.ctx, async (trx) => {
      const l = await this.lease(trx, t, id, true);
      if (!l.deposit_movement_id) throw conflict("La caution n'a pas été encaissée.", 'deposit_not_received');
      if (l.deposit_refund_movement_id) throw conflict('La caution est déjà restituée.', 'deposit_refunded');
      if (!l.end_date) throw conflict('Indiquez d’abord la fin du bail : la caution se restitue au départ du locataire.', 'lease_not_ending');
      const u = await this.unit(trx, t, l.unit_id);
      const m = await this.treasury.record(trx, t, { accountId: input.accountId, date: input.date ?? today(), direction: 'out', amount: Number(l.deposit), category: 'other_expense',
        counterpart: DEPOSIT_ACCOUNT, contactId: l.contact_id, label: `Restitution caution bail ${l.number} — ${u.property_name}, ${u.name}`, sourceType: 'expense', reference: l.number });
      await trx.updateTable('rental_lease').set({ deposit_refund_movement_id: m.id, updated_at: new Date() }).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'rental.deposit_refunded', entityType: 'rental_lease', entityId: id, data: { number: l.number, amount: Number(l.deposit), movementId: m.id } });
      return { ok: true, movementId: m.id };
    });
  }

  // ------------------------------------------------------------------ appels de loyer
  /** Prépare en brouillon les appels de loyer des périodes commencées (tous les baux, ou un seul). */
  @Permission('sales.create') @RequireFeature(FEATURE) @HttpCode(200)
  @Post('run')
  run(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const { leaseId } = parse(z.object({ leaseId: z.string().uuid().optional() }).strict(), body ?? {});
    return this.db.tenant(t.ctx, async (trx) => {
      const now = today();
      const due = await inScope(trx.selectFrom('rental_lease').selectAll().where('status', '=', 'active').where('next_date', '<=', now), t, 'site_id')
        .$if(!!leaseId, (q) => q.where('id', '=', leaseId!)).orderBy('next_date').forUpdate().execute();
      const products = due.length ? await this.products(trx, t) : {};
      const created: { id: string; lease: string; periodStart: string; totalTtc: number }[] = [];
      for (const l of due) {
        const u = await this.unit(trx, t, l.unit_id);
        let k = l.periods_billed;
        for (let n = 0; n < MAX_CATCH_UP; n++, k++) {
          const p = leasePeriod(l, k);
          if (p.start > now || (l.end_date && p.start > l.end_date)) break;
          const exists = await trx.selectFrom('sales_document').select('id').where('lease_id', '=', l.id).where('period_start', '=', p.start).executeTakeFirst();
          if (exists) continue;
          const where = `${u.property_name}, ${u.name}`;
          const span = `du ${fr(p.start)} au ${fr(p.end)}`;
          const vat = Number(l.vat_rate);
          const lines = [{ productId: products[RENT_PRODUCT.code], description: `Loyer ${span} — ${where}`, quantity: p.months, unit: 'Mois', unitPrice: Number(l.rent), vatRate: vat }];
          if (Number(l.charges) > 0) lines.push({ productId: products[CHARGES_PRODUCT.code], description: `Charges locatives ${span}`, quantity: p.months, unit: 'Mois', unitPrice: Number(l.charges), vatRate: vat });
          const d = await this.sales.draftFromContract(trx, t, {
            leaseId: l.id, contactId: l.contact_id, siteId: l.site_id, issueDate: now, periodStart: p.start, periodEnd: p.end, dueDate: addDays(p.start, l.payment_days), createdBy: t.ctx.userId,
            notes: `Appel de loyer ${span} — ${where} (bail ${l.number}).${l.notes ? `\n\n${l.notes}` : ''}`, lines,
          });
          created.push({ id: d.id, lease: l.number, periodStart: p.start, totalTtc: d.totalTtc });
        }
        const next = leasePeriod(l, k).start;
        const ended = !!l.end_date && next > l.end_date;
        await trx.updateTable('rental_lease').set({ periods_billed: k, next_date: next, ...(ended ? { status: 'ended' } : {}), updated_at: new Date() }).where('id', '=', l.id).execute();
      }
      return { created: created.length, invoices: created };
    });
  }

  /** Appels de loyer en brouillon, à vérifier puis émettre. */
  @Permission('sales.read') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get('drafts')
  drafts(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => (await inScope(trx.selectFrom('sales_document as d')
      .innerJoin('rental_lease as l', (j) => j.onRef('l.id', '=', 'd.lease_id').onRef('l.company_id', '=', 'd.company_id'))
      .innerJoin('rental_unit as u', (j) => j.onRef('u.id', '=', 'l.unit_id').onRef('u.company_id', '=', 'l.company_id'))
      .innerJoin('rental_property as p', (j) => j.onRef('p.id', '=', 'u.property_id').onRef('p.company_id', '=', 'u.company_id'))
      .innerJoin('contact as c', (j) => j.onRef('c.id', '=', 'd.contact_id').onRef('c.company_id', '=', 'd.company_id'))
      .select(['d.id', 'd.period_start', 'd.period_end', 'd.due_date', 'd.total_ttc', 'l.id as lease_id', 'l.number as lease_number', 'u.name as unit', 'p.name as property', 'c.name as tenant'])
      .where('d.status', '=', 'draft').where('d.type', '=', 'invoice'), t, 'd.site_id').orderBy('d.period_start').orderBy('p.name').orderBy('u.name').execute())
      .map((r) => ({ id: r.id, periodStart: r.period_start, periodEnd: r.period_end, dueDate: r.due_date, totalTtc: Number(r.total_ttc), lease: { id: r.lease_id, number: r.lease_number },
        unit: r.unit, property: r.property, tenant: r.tenant })));
  }

  /** Loyers impayés (échéance dépassée), par locataire. */
  @Permission('sales.read') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get('unpaid')
  unpaid(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const open = (await this.openInvoices(trx, t)).filter((o) => o.overdue);
      return { invoices: open, total: open.reduce((s, o) => s + o.balance, 0) };
    });
  }

  /** Quittance de loyer d'un appel entièrement réglé. */
  @Permission('sales.read') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get('receipts/:documentId')
  receipt(@Tenant() t: TenantInfo, @Param('documentId') documentId: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      if (!isUuid(documentId)) throw notFound('Quittance');
      const d = await trx.selectFrom('sales_document').selectAll().where('id', '=', documentId).where('type', '=', 'invoice').executeTakeFirst();
      if (!d || !d.lease_id) throw notFound('Quittance');
      assertSiteAccess(t, d.site_id);
      const balance = money(Number(d.total_ttc) - Number(d.paid_amount) - Number(d.credited_amount));
      if (d.status === 'draft' || d.status === 'cancelled' || balance > 0 || Number(d.paid_amount) <= 0) {
        throw conflict("La quittance n'est délivrée qu'une fois le loyer entièrement payé.", 'not_paid');
      }
      const l = await this.lease(trx, t, d.lease_id);
      const u = await this.unit(trx, t, l.unit_id);
      const p = await trx.selectFrom('rental_property').select(['name', 'address', 'city']).where('id', '=', u.property_id).executeTakeFirstOrThrow();
      const company = await trx.selectFrom('company').select(['name', 'legal_form', 'rccm', 'tax_id', 'address', 'city', 'phone', 'email']).where('id', '=', t.companyId).executeTakeFirstOrThrow();
      const tenant = await trx.selectFrom('contact').select(['name', 'address', 'city', 'phone']).where('id', '=', l.contact_id).executeTakeFirstOrThrow();
      const lines = await trx.selectFrom('sales_document_line').select(['description', 'total_ht', 'total_vat', 'product_id']).where('document_id', '=', d.id).orderBy('position').execute();
      const payments = await trx.selectFrom('sales_payment').select(['paid_on', 'amount', 'method']).where('document_id', '=', d.id).orderBy('paid_on').execute();
      return {
        number: d.number, lease: l.number, periodStart: d.period_start, periodEnd: d.period_end, totalTtc: Number(d.total_ttc), credited: Number(d.credited_amount),
        company, tenant, property: { name: p.name, address: p.address, city: p.city }, unit: u.name,
        lines: lines.map((x) => ({ description: x.description, ht: Number(x.total_ht), vat: Number(x.total_vat) })),
        payments: payments.map((y) => ({ date: y.paid_on, amount: Number(y.amount), method: y.method })),
        paidOn: payments.length ? payments[payments.length - 1].paid_on : null,
      };
    });
  }
}
