import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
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
import { GROUPS, isIncome, managementLines, sectionLines } from './analytic-lines';

const round = (n: number) => Math.round(n * 100) / 100;
const sum = (a: number[]) => round(a.reduce((s, v) => s + v, 0));
const uuid = z.string().uuid({ message: 'Identifiant invalide' });
const Year = z.coerce.number().int().min(2000).max(2100);
/** Compte ou racine de charge ou de produit ; les zéros de fin sont retirés (622000 → 622), deux chiffres au moins. */
const Account = z.string().trim().regex(/^[678]\d{1,5}$/, { message: 'Compte de charge ou de produit (6, 7 ou 8), 2 à 6 chiffres' })
  .transform((a) => a.replace(/0+$/, '').padEnd(2, '0'));
const Months = z.array(z.coerce.number().min(0, { message: 'Montant positif ou nul' }).max(1e13)).length(12, { message: 'Douze montants mensuels' });
/** Racine d'un compte réel pour l'initialisation : zéros de fin retirés, deux chiffres au moins. */
const root = (account: string) => account.replace(/0+$/, '').padEnd(2, '0');

type Budget = { id: string; name: string; year: number; axis_id: string | null; section_id: string | null; archived_at: Date | null };

/**
 * Budgets : prévisions annuelles de charges et de produits par compte ou racine de compte (622 couvre 622100, 622200…),
 * en montants mensuels, pour toute l'entreprise ou pour une section analytique. Le suivi rapproche le réalisé des écritures
 * validées (hors écriture de clôture) : chaque ligne réelle va à la racine budgétée la plus longue, le reste est « hors budget ».
 */
@ApiTags('Comptabilité')
@Controller('company/accounting/budgets')
@RequireFeature('budgets')
export class BudgetsController {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get()
  list(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const budgets = await trx.selectFrom('budget as b')
        .leftJoin('analytic_section as s', (j) => j.onRef('s.id', '=', 'b.section_id').onRef('s.company_id', '=', 'b.company_id'))
        .leftJoin('analytic_axis as a', (j) => j.onRef('a.id', '=', 'b.axis_id').onRef('a.company_id', '=', 'b.company_id'))
        .select(['b.id', 'b.name', 'b.year', 'b.archived_at as archivedAt', 'b.section_id as sectionId', 's.code as sectionCode', 's.name as sectionName', 'a.name as axisName'])
        .orderBy('b.year', 'desc').orderBy('b.name').execute();
      const lines = await trx.selectFrom('budget_line').select(['budget_id', 'account', 'months']).execute();
      return budgets.map((b) => {
        const own = lines.filter((l) => l.budget_id === b.id);
        const total = (income: boolean) => sum(own.filter((l) => isIncome(l.account) === income).map((l) => sum(l.months.map(Number))));
        return { ...b, lines: own.length, income: total(true), charges: total(false) };
      });
    });
  }

  @Permission('accounting.validate')
  @Post()
  create(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const b = parse(z.object({
      name: z.string().trim().min(2).max(80), year: Year, sectionId: uuid.optional(),
      source: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('empty') }).strict(),
        z.object({ kind: z.literal('actual'), year: Year, rate: z.coerce.number().min(-100).max(1000).default(0) }).strict(),
        z.object({ kind: z.literal('budget'), budgetId: uuid, rate: z.coerce.number().min(-100).max(1000).default(0) }).strict(),
      ]).default({ kind: 'empty' }),
    }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      if (await trx.selectFrom('budget').select('id').where('year', '=', b.year).where(sql`lower(name)`, '=', b.name.toLowerCase()).executeTakeFirst()) throw conflict(`Le budget « ${b.name} » ${b.year} existe déjà.`, 'budget_exists');
      let axisId: string | null = null;
      if (b.sectionId) {
        const s = await trx.selectFrom('analytic_section').select(['axis_id', 'archived_at']).where('id', '=', b.sectionId).executeTakeFirst();
        if (!s || s.archived_at) throw badRequest('Section analytique introuvable ou archivée.', undefined, 'wrong_section');
        axisId = s.axis_id;
      }
      const budget = await trx.insertInto('budget').values({ company_id: t.companyId, name: b.name, year: b.year, axis_id: axisId, section_id: b.sectionId ?? null, created_by: t.ctx.userId })
        .returning(['id', 'name', 'year', 'axis_id', 'section_id', 'archived_at']).executeTakeFirstOrThrow();
      let lines: { account: string; months: number[] }[] = [];
      if (b.source.kind === 'actual') {
        const factor = 1 + b.source.rate / 100;
        const byRoot = new Map<string, number[]>();
        for (const a of await this.actuals(trx, budget, `${b.source.year}-01-01`, `${b.source.year}-12-31`)) {
          const r = root(a.account), m = byRoot.get(r) ?? Array<number>(12).fill(0);
          m[a.month - 1] += a.amount; byRoot.set(r, m);
        }
        lines = [...byRoot].map(([account, m]) => ({ account, months: m.map((v) => Math.max(0, Math.round(v * factor))) })).filter((l) => l.months.some((v) => v > 0));
      } else if (b.source.kind === 'budget') {
        const factor = 1 + b.source.rate / 100;
        const src = await trx.selectFrom('budget_line').select(['account', 'months']).where('budget_id', '=', b.source.budgetId).orderBy('position').execute();
        if (!src.length && !(await trx.selectFrom('budget').select('id').where('id', '=', b.source.budgetId).executeTakeFirst())) throw notFound('Budget');
        lines = src.map((l) => ({ account: l.account, months: l.months.map((v) => Math.max(0, Math.round(Number(v) * factor))) }));
      }
      await this.writeLines(trx, t.companyId, budget.id, lines);
      await this.audit.tenant(trx, t.ctx, { action: 'budget.created', entityType: 'budget', entityId: budget.id, data: { name: b.name, year: b.year, source: b.source.kind, lines: lines.length } });
      return { id: budget.id, lines: lines.length };
    });
  }

  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get(':id')
  get(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const b = await this.budget(trx, id);
      const lines = await trx.selectFrom('budget_line').select(['id', 'account', 'months']).where('budget_id', '=', id).orderBy('account').execute();
      const names = await this.names(trx, lines.map((l) => l.account));
      return {
        ...(await this.header(trx, b)),
        lines: lines.map((l) => {
          const months = l.months.map(Number);
          return { id: l.id, account: l.account, name: names(l.account), kind: isIncome(l.account) ? 'income' : 'charge', months, total: sum(months) };
        }),
      };
    });
  }

  @Permission('accounting.validate')
  @Patch(':id')
  update(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ name: z.string().trim().min(2).max(80).optional(), archived: z.boolean().optional() }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      const cur = await this.budget(trx, id);
      if (b.name && b.name.toLowerCase() !== cur.name.toLowerCase()
        && await trx.selectFrom('budget').select('id').where('year', '=', cur.year).where(sql`lower(name)`, '=', b.name.toLowerCase()).executeTakeFirst()) throw conflict(`Le budget « ${b.name} » ${cur.year} existe déjà.`, 'budget_exists');
      await trx.updateTable('budget').set({ ...(b.name ? { name: b.name } : {}), ...(b.archived !== undefined ? { archived_at: b.archived ? new Date() : null } : {}) }).where('id', '=', id).execute();
      return { ok: true };
    });
  }

  @Permission('accounting.admin')
  @Delete(':id')
  remove(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const b = await this.budget(trx, id);
      await trx.deleteFrom('budget').where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'budget.deleted', entityType: 'budget', entityId: id, data: { name: b.name, year: b.year } });
      return { ok: true };
    });
  }

  /** Remplace les lignes du budget (saisie de la grille). */
  @Permission('accounting.validate')
  @Put(':id/lines')
  saveLines(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ lines: z.array(z.object({ account: Account, months: Months }).strict()).max(2000) }).strict(), body);
    const dup = b.lines.map((l) => l.account).find((a, i, all) => all.indexOf(a) !== i);
    if (dup) throw badRequest(`Le compte ${dup} apparaît deux fois dans le budget.`, undefined, 'duplicate_account');
    return this.db.tenant(t.ctx, async (trx) => {
      const cur = await this.budget(trx, id);
      if (cur.archived_at) throw badRequest('Ce budget est archivé : rétablissez-le pour le modifier.', undefined, 'budget_archived');
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`budget:${t.companyId}:${id}`}))`.execute(trx);
      await trx.deleteFrom('budget_line').where('budget_id', '=', id).execute();
      await this.writeLines(trx, t.companyId, id, b.lines.map((l) => ({ account: l.account, months: l.months.map(round) })));
      await this.audit.tenant(trx, t.ctx, { action: 'budget.updated', entityType: 'budget', entityId: id, data: { lines: b.lines.length } });
      return { ok: true, lines: b.lines.length };
    });
  }

  /**
   * Suivi budget / réalisé du 1er janvier à la fin du mois choisi : budget à date (mois écoulés), réalisé, écart favorable
   * (positif quand la charge est sous le budget ou le produit au-dessus), taux de réalisation, réalisé hors budget.
   */
  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get(':id/compare')
  compare(@Tenant() t: TenantInfo, @Param('id') id: string, @Query() query: unknown) {
    const q = parse(z.object({ month: z.coerce.number().int().min(1).max(12).optional() }), query);
    return this.db.tenant(t.ctx, async (trx) => {
      const b = await this.budget(trx, id);
      const today = new Date().toISOString().slice(0, 10), thisYear = Number(today.slice(0, 4));
      const month = q.month ?? (b.year === thisYear ? Number(today.slice(5, 7)) : 12);
      const end = new Date(Date.UTC(b.year, month, 0)).toISOString().slice(0, 10);
      const lines = await trx.selectFrom('budget_line').select(['id', 'account', 'months']).where('budget_id', '=', id).execute();
      const roots = lines.map((l) => l.account).sort((x, y) => y.length - x.length);
      const actual = new Map<string, number[]>(); // racine budgétée, ou « hors budget » par classe de deux chiffres
      for (const a of await this.actuals(trx, b, `${b.year}-01-01`, end)) {
        const key = roots.find((r) => a.account.startsWith(r)) ?? `out:${a.account.slice(0, 2)}`;
        const m = actual.get(key) ?? Array<number>(12).fill(0);
        m[a.month - 1] = round(m[a.month - 1] + a.amount); actual.set(key, m);
      }
      const names = await this.names(trx, lines.map((l) => l.account));
      const row = (kind: 'income' | 'charge', annual: number, budget: number, real: number) => ({
        annual, budget, actual: real, variance: round(kind === 'income' ? real - budget : budget - real), rate: budget ? Math.round((real / budget) * 100) : null,
      });
      const rows = lines.map((l) => {
        const months = l.months.map(Number), real = actual.get(l.account) ?? Array<number>(12).fill(0), kind = isIncome(l.account) ? 'income' as const : 'charge' as const;
        return { id: l.id, account: l.account, name: names(l.account), kind, ...row(kind, sum(months), sum(months.slice(0, month)), sum(real)), monthly: { budget: months, actual: real } };
      }).sort((x, y) => (x.kind === y.kind ? x.account.localeCompare(y.account) : x.kind === 'income' ? -1 : 1));
      const unbudgeted = [...actual].filter(([k, m]) => k.startsWith('out:') && m.some((v) => v)).map(([k, m]) => {
        const group = k.slice(4), kind = isIncome(group) ? 'income' as const : 'charge' as const;
        return { group, label: GROUPS[group] ?? `Comptes ${group}`, kind, actual: sum(m), monthly: m };
      }).sort((x, y) => (x.kind === y.kind ? x.group.localeCompare(y.group) : x.kind === 'income' ? -1 : 1));
      const totals = (kind: 'income' | 'charge') => {
        const r = rows.filter((x) => x.kind === kind), u = unbudgeted.filter((x) => x.kind === kind);
        return row(kind, sum(r.map((x) => x.annual)), sum(r.map((x) => x.budget)), sum([...r.map((x) => x.actual), ...u.map((x) => x.actual)]));
      };
      const income = totals('income'), charges = totals('charge');
      const result = { annual: round(income.annual - charges.annual), budget: round(income.budget - charges.budget), actual: round(income.actual - charges.actual) };
      const alerts = [
        ...rows.filter((r) => r.kind === 'charge' && r.actual > r.budget).map((r) => ({ account: r.account, name: r.name, kind: 'over' as const, amount: round(r.actual - r.budget) })),
        ...unbudgeted.filter((u) => u.kind === 'charge' && u.actual > 0).map((u) => ({ account: u.group, name: u.label, kind: 'unbudgeted' as const, amount: u.actual })),
      ];
      return {
        ...(await this.header(trx, b)), month, from: `${b.year}-01-01`, to: end, rows, unbudgeted,
        totals: { income, charges, result: { ...result, variance: round(result.actual - result.budget) } }, alerts,
      };
    });
  }

  // ------------------------------------------------------------------ outils
  private async budget(trx: TenantTrx, id: string): Promise<Budget> {
    if (!isUuid(id)) throw notFound('Budget');
    const b = await trx.selectFrom('budget').select(['id', 'name', 'year', 'axis_id', 'section_id', 'archived_at']).where('id', '=', id).executeTakeFirst();
    if (!b) throw notFound('Budget');
    return b as Budget;
  }

  private async header(trx: TenantTrx, b: Budget) {
    const section = b.section_id ? await trx.selectFrom('analytic_section as s').innerJoin('analytic_axis as a', (j) => j.onRef('a.id', '=', 's.axis_id').onRef('a.company_id', '=', 's.company_id'))
      .select(['s.id', 's.code', 's.name', 'a.name as axisName']).where('s.id', '=', b.section_id).executeTakeFirst() : null;
    return { id: b.id, name: b.name, year: b.year, archivedAt: b.archived_at, section: section ?? null };
  }

  /** Intitulé d'une racine : le compte du plan à six chiffres s'il existe, sinon la classe. */
  private async names(trx: TenantTrx, roots: string[]) {
    const codes = [...new Set(roots.map((r) => r.padEnd(6, '0')))];
    const accounts = codes.length ? await trx.selectFrom('ledger_account').select(['code', 'name']).where('code', 'in', codes).execute() : [];
    const map = new Map(accounts.map((a) => [a.code, a.name]));
    return (r: string) => map.get(r.padEnd(6, '0')) ?? GROUPS[r.slice(0, 2)] ?? `Comptes ${r}`;
  }

  private async writeLines(trx: TenantTrx, companyId: string, budgetId: string, lines: { account: string; months: number[] }[]) {
    const values = lines.map((l, i) => ({ company_id: companyId, budget_id: budgetId, position: i, account: l.account, months: l.months }));
    for (let i = 0; i < values.length; i += 500) await trx.insertInto('budget_line').values(values.slice(i, i + 500)).execute();
  }

  /**
   * Réalisé par compte et par mois, en sens naturel (charge au débit, produit au crédit, positifs) ; pour un budget de section,
   * la seule part ventilée sur cette section (les contre-passations reprennent la ventilation d'origine).
   */
  private async actuals(trx: TenantTrx, b: Budget, from: string, to: string): Promise<{ account: string; month: number; amount: number }[]> {
    const natural = (account: string, signed: number) => (isIncome(account) ? signed : -signed);
    if (b.axis_id && b.section_id) {
      const out = new Map<string, number>();
      for (const l of await sectionLines(trx, b.axis_id, from, to)) {
        const part = l.parts.filter((p) => p.section === b.section_id).reduce((s, p) => s + p.amount, 0);
        if (!part) continue;
        const key = `${l.account}|${Number(l.date.slice(5, 7))}`;
        out.set(key, (out.get(key) ?? 0) + natural(l.account, Math.sign(l.signed) * part));
      }
      return [...out].map(([k, amount]) => ({ account: k.split('|')[0], month: Number(k.split('|')[1]), amount: round(amount) }));
    }
    const rows = await managementLines(trx, from, to, true)
      .select(['l.account_code as account', sql<number>`extract(month from e.date)::int`.as('month'), sql<string>`sum(l.credit - l.debit)`.as('signed')])
      .groupBy(['l.account_code', sql`extract(month from e.date)`]).execute();
    return rows.map((r) => ({ account: r.account, month: Number(r.month), amount: round(natural(r.account, Number(r.signed))) })).filter((r) => r.amount !== 0);
  }
}
