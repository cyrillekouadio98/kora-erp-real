import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { sql } from 'kysely';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { badRequest, conflict, notFound } from '../../common/errors';
import { RequireFeature } from '../../common/features';
import { isUuid } from '../../common/ids';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import { AuditService } from '../audit/audit.service';
import { isoDate } from '../sales/sales.controller';

const round = (n: number) => Math.round(n * 100) / 100;
const uuid = z.string().uuid({ message: 'Identifiant invalide' });
const Period = z.object({ from: isoDate, to: isoDate }).refine((p) => p.from <= p.to, { message: 'La date de début doit précéder la date de fin.' });
const SectionCode = z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9_-]{0,19}$/, { message: 'Code de section : lettres, chiffres, tiret, 20 caractères au plus' });

/** Libellé de la classe de charge ou de produit (deux premiers chiffres du compte). */
const GROUPS: Record<string, string> = {
  60: 'Achats', 61: 'Transports', 62: 'Services extérieurs A', 63: 'Services extérieurs B', 64: 'Impôts et taxes', 65: 'Autres charges', 66: 'Charges de personnel',
  67: 'Frais financiers', 68: 'Dotations aux amortissements', 69: 'Dotations aux provisions', 70: 'Ventes', 71: "Subventions d'exploitation", 72: 'Production immobilisée',
  73: 'Variation des stocks de biens produits', 75: 'Autres produits', 77: 'Revenus financiers', 78: 'Transferts de charges', 79: 'Reprises de provisions',
  81: 'Valeurs comptables des cessions', 82: 'Produits des cessions', 83: 'Charges HAO', 84: 'Produits HAO', 85: 'Dotations HAO', 86: 'Reprises HAO', 87: 'Participation des travailleurs', 88: 'Subventions d’équilibre', 89: 'Impôts sur le résultat',
};

/**
 * Comptabilité analytique : axes et sections, ventilation des lignes de charges et de produits validées, règles par compte,
 * résultat par section. Les écritures contre-passées et leurs contre-passations (qui s'annulent) et l'écriture de clôture
 * sont hors analytique : la somme des sections et du non-ventilé égale le compte de résultat de la période.
 */
@ApiTags('Comptabilité')
@Controller('company/accounting/analytics')
@RequireFeature('analytics')
export class AnalyticsController {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  // ------------------------------------------------------------------ axes et sections
  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get('axes')
  axes(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const axes = await trx.selectFrom('analytic_axis').select(['id', 'name', 'archived_at as archivedAt']).orderBy('created_at').execute();
      const sections = await trx.selectFrom('analytic_section').select(['id', 'axis_id', 'code', 'name', 'archived_at as archivedAt']).orderBy('code').execute();
      const rules = await trx.selectFrom('analytic_rule').select(['id', 'axis_id', 'account', 'section_id as sectionId']).orderBy('account').execute();
      return axes.map((a) => ({
        ...a, sections: sections.filter((s) => s.axis_id === a.id).map(({ axis_id: _a, ...s }) => s),
        rules: rules.filter((r) => r.axis_id === a.id).map(({ axis_id: _a, ...r }) => r),
      }));
    });
  }

  @Permission('accounting.admin')
  @Post('axes')
  createAxis(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const b = parse(z.object({ name: z.string().trim().min(2).max(60) }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      const n = await trx.selectFrom('analytic_axis').select(sql<number>`count(*)::int`.as('n')).where('archived_at', 'is', null).executeTakeFirstOrThrow();
      if (n.n >= 5) throw conflict('Cinq axes analytiques au plus : archivez un axe inutilisé.', 'too_many_axes');
      if (await trx.selectFrom('analytic_axis').select('id').where(sql`lower(name)`, '=', b.name.toLowerCase()).executeTakeFirst()) throw conflict(`L'axe « ${b.name} » existe déjà.`, 'axis_exists');
      const a = await trx.insertInto('analytic_axis').values({ company_id: t.companyId, name: b.name }).returning(['id', 'name']).executeTakeFirstOrThrow();
      await this.audit.tenant(trx, t.ctx, { action: 'analytics.axis_created', entityType: 'analytic_axis', entityId: a.id, data: { name: a.name } });
      return a;
    });
  }

  @Permission('accounting.admin')
  @Patch('axes/:id')
  updateAxis(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ name: z.string().trim().min(2).max(60).optional(), archived: z.boolean().optional() }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      await this.axis(trx, id);
      await trx.updateTable('analytic_axis').set({ ...(b.name ? { name: b.name } : {}), ...(b.archived !== undefined ? { archived_at: b.archived ? new Date() : null } : {}) }).where('id', '=', id).execute();
      return { ok: true };
    });
  }

  @Permission('accounting.admin')
  @Post('axes/:id/sections')
  createSection(@Tenant() t: TenantInfo, @Param('id') axisId: string, @Body() body: unknown) {
    const b = parse(z.object({ code: SectionCode, name: z.string().trim().min(2).max(80) }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      await this.axis(trx, axisId);
      if (await trx.selectFrom('analytic_section').select('id').where('axis_id', '=', axisId).where('code', '=', b.code).executeTakeFirst()) throw conflict(`La section ${b.code} existe déjà sur cet axe.`, 'section_exists');
      return trx.insertInto('analytic_section').values({ company_id: t.companyId, axis_id: axisId, code: b.code, name: b.name }).returning(['id', 'code', 'name']).executeTakeFirstOrThrow();
    });
  }

  @Permission('accounting.admin')
  @Patch('sections/:id')
  updateSection(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ name: z.string().trim().min(2).max(80).optional(), archived: z.boolean().optional() }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      if (!isUuid(id) || !(await trx.selectFrom('analytic_section').select('id').where('id', '=', id).executeTakeFirst())) throw notFound('Section');
      await trx.updateTable('analytic_section').set({ ...(b.name ? { name: b.name } : {}), ...(b.archived !== undefined ? { archived_at: b.archived ? new Date() : null } : {}) }).where('id', '=', id).execute();
      return { ok: true };
    });
  }

  private async axis(trx: TenantTrx, id: string) {
    if (!isUuid(id)) throw notFound('Axe analytique');
    const a = await trx.selectFrom('analytic_axis').select(['id', 'name', 'archived_at']).where('id', '=', id).executeTakeFirst();
    if (!a) throw notFound('Axe analytique');
    return a;
  }

  private async section(trx: TenantTrx, axisId: string, id: string) {
    const s = await trx.selectFrom('analytic_section').select(['id', 'code', 'archived_at']).where('id', '=', id).where('axis_id', '=', axisId).executeTakeFirst();
    if (!s) throw badRequest("Cette section n'appartient pas à l'axe choisi.", undefined, 'wrong_section');
    if (s.archived_at) throw badRequest(`La section ${s.code} est archivée.`, undefined, 'section_archived');
    return s;
  }

  // ------------------------------------------------------------------ lignes à ventiler
  /**
   * Lignes de gestion validées de la période, hors écriture de clôture. withReversals : y compris les contre-passations,
   * qui ne se ventilent pas elles-mêmes mais reprennent en sens inverse la ventilation de l'écriture d'origine.
   */
  private linesQuery(trx: TenantTrx, from: string, to: string, withReversals = false) {
    return trx.selectFrom('journal_line as l').innerJoin('journal_entry as e', (j) => j.onRef('e.id', '=', 'l.entry_id').onRef('e.company_id', '=', 'l.company_id'))
      .where('e.status', '=', 'posted').where('e.date', '>=', from).where('e.date', '<=', to)
      .$if(!withReversals, (x) => x.where('e.reversal_of', 'is', null)).where('e.source_type', '!=', 'year_closing')
      .where((eb) => eb.or([eb('l.account_code', 'like', '6%'), eb('l.account_code', 'like', '7%'), eb('l.account_code', 'like', '8%')]));
  }

  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get('lines')
  lines(@Tenant() t: TenantInfo, @Query() query: unknown) {
    const q = parse(z.object({ axisId: uuid, from: isoDate, to: isoDate, account: z.string().regex(/^[678]\d{0,5}$/).optional(), show: z.enum(['open', 'all']).default('open'), q: z.string().trim().max(100).optional() }), query);
    return this.db.tenant(t.ctx, async (trx) => {
      await this.axis(trx, q.axisId);
      const rows = await this.linesQuery(trx, q.from, q.to)
        .$if(!!q.account, (x) => x.where('l.account_code', 'like', `${q.account}%`))
        .$if(!!q.q, (x) => x.where((eb) => eb.or([eb('l.label', 'ilike', `%${q.q}%`), eb('e.label', 'ilike', `%${q.q}%`), eb('e.number', 'ilike', `%${q.q}%`)])))
        .select(['l.id', 'e.id as entryId', 'e.date', 'e.number', 'e.journal_code as journal', 'l.account_code as account', 'l.label', 'l.debit', 'l.credit'])
        .orderBy('e.date').orderBy('e.number').orderBy('l.position').limit(2000).execute();
      const ids = rows.map((r) => r.id);
      const allocs = ids.length ? await trx.selectFrom('analytic_allocation as a').innerJoin('analytic_section as s', (j) => j.onRef('s.id', '=', 'a.section_id').onRef('s.company_id', '=', 'a.company_id'))
        .select(['a.line_id', 'a.section_id as sectionId', 's.code', 'a.amount', 'a.auto']).where('a.axis_id', '=', q.axisId).where('a.line_id', 'in', ids).execute() : [];
      const out = rows.map((r) => {
        const amount = round(Math.abs(Number(r.debit) - Number(r.credit)));
        const parts = allocs.filter((a) => a.line_id === r.id).map((a) => ({ sectionId: a.sectionId, code: a.code, amount: Number(a.amount), auto: a.auto }));
        const allocated = round(parts.reduce((s, p) => s + p.amount, 0));
        return { id: r.id, entryId: r.entryId, date: r.date, number: r.number, journal: r.journal, account: r.account, label: r.label, kind: r.account.startsWith('6') || /^8[13579]/.test(r.account) ? 'charge' : 'income',
          amount, allocated, open: round(amount - allocated), parts };
      });
      return q.show === 'open' ? out.filter((l) => l.open > 0) : out;
    });
  }

  /** Lignes à verrouiller et à contrôler : validées, de gestion, hors contre-passations. */
  private async lineAmounts(trx: TenantTrx, ids: string[]) {
    const rows = await trx.selectFrom('journal_line as l').innerJoin('journal_entry as e', (j) => j.onRef('e.id', '=', 'l.entry_id').onRef('e.company_id', '=', 'l.company_id'))
      .select(['l.id', 'l.account_code as account', 'l.debit', 'l.credit', 'e.status', 'e.reversal_of', 'e.source_type']).where('l.id', 'in', ids).execute();
    if (rows.length !== new Set(ids).size) throw notFound('Ligne d’écriture');
    for (const r of rows) {
      if (r.status !== 'posted') throw badRequest('Seules les lignes validées se ventilent.', undefined, 'line_not_posted');
      if (!/^[678]/.test(r.account)) throw badRequest(`Le compte ${r.account} n'est pas un compte de charge ou de produit.`, undefined, 'not_management');
      if (r.reversal_of || r.source_type === 'year_closing') throw badRequest("Une contre-passation reprend la ventilation de l'écriture d'origine ; une écriture de clôture ne se ventile pas.", undefined, 'line_excluded');
    }
    return new Map(rows.map((r) => [r.id, round(Math.abs(Number(r.debit) - Number(r.credit)))]));
  }

  /** Ventile des lignes entières sur une section (remplace leur ventilation sur cet axe). */
  @Permission('accounting.validate') @HttpCode(200)
  @Post('allocate')
  allocate(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const b = parse(z.object({ axisId: uuid, sectionId: uuid, lineIds: z.array(uuid).min(1).max(2000) }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      await this.axis(trx, b.axisId);
      const s = await this.section(trx, b.axisId, b.sectionId);
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`analytics:${t.companyId}:${b.axisId}`}))`.execute(trx);
      const amounts = await this.lineAmounts(trx, b.lineIds);
      await trx.deleteFrom('analytic_allocation').where('axis_id', '=', b.axisId).where('line_id', 'in', b.lineIds).execute();
      const values = [...amounts].filter(([, a]) => a > 0).map(([lineId, amount]) => ({ company_id: t.companyId, line_id: lineId, axis_id: b.axisId, section_id: b.sectionId, amount, created_by: t.ctx.userId }));
      for (let i = 0; i < values.length; i += 500) await trx.insertInto('analytic_allocation').values(values.slice(i, i + 500)).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'analytics.allocated', entityType: 'analytic_axis', entityId: b.axisId, data: { section: s.code, lines: values.length } });
      return { ok: true, lines: values.length };
    });
  }

  /** Répartition d'une ligne sur plusieurs sections (montants ; le reste éventuel demeure non ventilé). */
  @Permission('accounting.validate')
  @Put('lines/:id')
  split(@Tenant() t: TenantInfo, @Param('id') lineId: string, @Body() body: unknown) {
    const b = parse(z.object({ axisId: uuid, parts: z.array(z.object({ sectionId: uuid, amount: z.coerce.number().positive().max(1e13) }).strict()).max(50) }).strict(), body);
    if (!isUuid(lineId)) throw notFound('Ligne d’écriture');
    return this.db.tenant(t.ctx, async (trx) => {
      await this.axis(trx, b.axisId);
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`analytics:${t.companyId}:${b.axisId}`}))`.execute(trx);
      const amount = (await this.lineAmounts(trx, [lineId])).get(lineId)!;
      if (new Set(b.parts.map((p) => p.sectionId)).size !== b.parts.length) throw badRequest('Une section apparaît deux fois dans la répartition.', undefined, 'duplicate_section');
      for (const p of b.parts) await this.section(trx, b.axisId, p.sectionId);
      const total = round(b.parts.reduce((s, p) => s + p.amount, 0));
      if (total > amount) throw badRequest(`La répartition (${total.toLocaleString('fr-FR')}) dépasse le montant de la ligne (${amount.toLocaleString('fr-FR')}).`, undefined, 'over_allocated');
      await trx.deleteFrom('analytic_allocation').where('axis_id', '=', b.axisId).where('line_id', '=', lineId).execute();
      if (b.parts.length) await trx.insertInto('analytic_allocation').values(b.parts.map((p) => ({ company_id: t.companyId, line_id: lineId, axis_id: b.axisId, section_id: p.sectionId, amount: round(p.amount), created_by: t.ctx.userId }))).execute();
      return { ok: true, allocated: total, open: round(amount - total) };
    });
  }

  // ------------------------------------------------------------------ règles
  @Permission('accounting.admin')
  @Post('rules')
  createRule(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const b = parse(z.object({ axisId: uuid, account: z.string().trim().regex(/^[678]\d{1,5}$/, { message: 'Compte de charge ou de produit (6, 7 ou 8), 2 à 6 chiffres' }), sectionId: uuid }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      await this.axis(trx, b.axisId);
      await this.section(trx, b.axisId, b.sectionId);
      const account = b.account.replace(/0+$/, '') || b.account;
      if (await trx.selectFrom('analytic_rule').select('id').where('axis_id', '=', b.axisId).where('account', '=', account).executeTakeFirst()) throw conflict(`Une règle existe déjà pour le compte ${account} sur cet axe.`, 'rule_exists');
      return trx.insertInto('analytic_rule').values({ company_id: t.companyId, axis_id: b.axisId, account, section_id: b.sectionId }).returning(['id', 'account', 'section_id as sectionId']).executeTakeFirstOrThrow();
    });
  }

  @Permission('accounting.admin')
  @Delete('rules/:id')
  deleteRule(@Tenant() t: TenantInfo, @Param('id') id: string) {
    if (!isUuid(id)) throw notFound('Règle');
    return this.db.tenant(t.ctx, async (trx) => {
      const r = await trx.deleteFrom('analytic_rule').where('id', '=', id).returning('id').executeTakeFirst();
      if (!r) throw notFound('Règle');
      return { ok: true };
    });
  }

  /** Applique les règles de l'axe aux lignes de la période qui n'y sont pas encore ventilées (la racine la plus longue l'emporte). */
  @Permission('accounting.validate') @HttpCode(200)
  @Post('rules/apply')
  applyRules(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const b = parse(z.object({ axisId: uuid, from: isoDate, to: isoDate }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      await this.axis(trx, b.axisId);
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`analytics:${t.companyId}:${b.axisId}`}))`.execute(trx);
      const rules = (await trx.selectFrom('analytic_rule as r').innerJoin('analytic_section as s', (j) => j.onRef('s.id', '=', 'r.section_id').onRef('s.company_id', '=', 'r.company_id'))
        .select(['r.account', 'r.section_id']).where('r.axis_id', '=', b.axisId).where('s.archived_at', 'is', null).execute()).sort((x, y) => y.account.length - x.account.length);
      if (!rules.length) throw badRequest("Aucune règle sur cet axe : ajoutez-en dans « Axes et sections ».", undefined, 'no_rules');
      const rows = await this.linesQuery(trx, b.from, b.to)
        .where((eb) => eb.not(eb.exists(eb.selectFrom('analytic_allocation as a').select('a.id').whereRef('a.line_id', '=', 'l.id').where('a.axis_id', '=', b.axisId))))
        .select(['l.id', 'l.account_code as account', 'l.debit', 'l.credit']).execute();
      const values = rows.flatMap((r) => {
        const rule = rules.find((x) => r.account.startsWith(x.account));
        const amount = round(Math.abs(Number(r.debit) - Number(r.credit)));
        return rule && amount ? [{ company_id: t.companyId, line_id: r.id, axis_id: b.axisId, section_id: rule.section_id, amount, auto: true, created_by: t.ctx.userId }] : [];
      });
      for (let i = 0; i < values.length; i += 500) await trx.insertInto('analytic_allocation').values(values.slice(i, i + 500)).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'analytics.rules_applied', entityType: 'analytic_axis', entityId: b.axisId, data: { from: b.from, to: b.to, lines: values.length } });
      return { ok: true, lines: values.length, remaining: rows.length - values.length };
    });
  }

  // ------------------------------------------------------------------ résultat analytique
  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get('report')
  report(@Tenant() t: TenantInfo, @Query() query: unknown) {
    const q = parse(Period.and(z.object({ axisId: uuid })), query);
    return this.db.tenant(t.ctx, async (trx) => {
      const axis = await this.axis(trx, q.axisId);
      const sections = await trx.selectFrom('analytic_section').select(['id', 'code', 'name', 'archived_at']).where('axis_id', '=', q.axisId).orderBy('code').execute();
      // Montant signé de chaque ligne (produit positif, charge négative) et part ventilée par section.
      const rows = await this.linesQuery(trx, q.from, q.to, true)
        .select(['l.id', 'l.account_code as account', 'l.contact_id as contact', 'l.debit', 'l.credit', 'e.reversal_of as reversalOf']).execute();
      const originals = [...new Set(rows.map((r) => r.reversalOf).filter((x): x is string => !!x))];
      const origLines = originals.length ? await trx.selectFrom('journal_line').select(['id', 'entry_id', 'account_code', 'contact_id', 'debit', 'credit']).where('entry_id', 'in', originals).execute() : [];
      const ids = [...rows.filter((r) => !r.reversalOf).map((r) => r.id), ...origLines.map((l) => l.id)];
      const allocs = ids.length ? await trx.selectFrom('analytic_allocation').select(['line_id', 'section_id', 'amount']).where('axis_id', '=', q.axisId).where('line_id', 'in', ids).execute() : [];
      const partsOf = (lineId: string) => allocs.filter((a) => a.line_id === lineId).map((a) => ({ section: a.section_id, amount: Number(a.amount) }));
      const lines = new Map<string, { account: string; signed: number; parts: { section: string; amount: number }[] }>();
      for (const r of rows) {
        const signed = round(Number(r.credit) - Number(r.debit));
        let parts = partsOf(r.id);
        if (r.reversalOf) {
          // Contre-passation : la ventilation des lignes d'origine du même compte et du même tiers, au prorata.
          const same = origLines.filter((o) => o.entry_id === r.reversalOf && o.account_code === r.account && o.contact_id === r.contact);
          const base = same.reduce((s, o) => s + Math.abs(Number(o.debit) - Number(o.credit)), 0);
          const bySection = new Map<string, number>();
          for (const o of same) for (const p of partsOf(o.id)) bySection.set(p.section, (bySection.get(p.section) ?? 0) + p.amount);
          parts = base ? [...bySection].map(([section, amount]) => ({ section, amount: round((amount * Math.abs(signed)) / base) })) : [];
        }
        lines.set(r.id, { account: r.account, signed, parts });
      }
      // Cumul par section (et « non ventilé ») et par classe de deux chiffres.
      const NONE = '';
      const cells = new Map<string, Map<string, number>>(); // section → groupe → montant signé
      const add = (section: string, group: string, v: number) => {
        const m = cells.get(section) ?? new Map<string, number>();
        m.set(group, round((m.get(group) ?? 0) + v)); cells.set(section, m);
      };
      for (const l of lines.values()) {
        const group = l.account.slice(0, 2), sign = Math.sign(l.signed) || 1;
        let rest = Math.abs(l.signed);
        for (const p of l.parts) { add(p.section, group, sign * p.amount); rest = round(rest - p.amount); }
        if (rest > 0) add(NONE, group, sign * rest);
      }
      const groups = [...new Set([...cells.values()].flatMap((m) => [...m.keys()]))].sort();
      const column = (id: string) => {
        const m = cells.get(id) ?? new Map<string, number>();
        const income = round([...m].filter(([g]) => g.startsWith('7') || /^8[2468]/.test(g)).reduce((s, [, v]) => s + v, 0));
        const charges = round(-[...m].filter(([g]) => !(g.startsWith('7') || /^8[2468]/.test(g))).reduce((s, [, v]) => s + v, 0));
        return { groups: Object.fromEntries(groups.map((g) => [g, m.get(g) ?? 0])), income, charges, result: round(income - charges) };
      };
      const columns = [...sections.filter((s) => !s.archived_at || cells.has(s.id)).map((s) => ({ id: s.id, code: s.code, name: s.name, ...column(s.id) })),
        ...(cells.has(NONE) ? [{ id: null, code: null, name: 'Non ventilé', ...column(NONE) }] : [])];
      const total = column('__all__');
      for (const c of columns) { for (const g of groups) total.groups[g] = round(total.groups[g] + c.groups[g]); total.income = round(total.income + c.income); total.charges = round(total.charges + c.charges); }
      total.result = round(total.income - total.charges);
      const open = columns.find((c) => c.id === null);
      return {
        axis: { id: axis.id, name: axis.name }, from: q.from, to: q.to,
        groups: groups.map((g) => ({ code: g, label: GROUPS[g] ?? `Comptes ${g}`, kind: g.startsWith('7') || /^8[2468]/.test(g) ? 'income' : 'charge' })),
        columns, total, coverage: total.income + total.charges ? Math.round(100 * (1 - ((open?.income ?? 0) + (open?.charges ?? 0)) / (total.income + total.charges))) : 100,
      };
    });
  }
}
