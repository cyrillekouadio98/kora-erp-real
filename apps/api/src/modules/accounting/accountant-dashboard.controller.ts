import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { sql } from 'kysely';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { inScope } from '../../common/sites';
import { RequireFeature } from '../../common/features';
import type { TenantInfo } from '../../common/request-context';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import { AccountingService } from './accounting.service';

const round = (n: number) => Math.round(n * 100) / 100;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const days = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86400_000);
const BUCKETS = [
  { key: 'current', label: 'Non échu' }, { key: 'd30', label: '1 à 30 jours' }, { key: 'd60', label: '31 à 60 jours' },
  { key: 'd90', label: '61 à 90 jours' }, { key: 'older', label: 'Plus de 90 jours' },
] as const;
type Bucket = (typeof BUCKETS)[number]['key'];
const addDays = (d: string, n: number) => iso(new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400_000));
/** Lundi de la semaine d'une date. */
const monday = (d: string) => addDays(d, -((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7));
const bucketOf = (late: number): Bucket => (late <= 0 ? 'current' : late <= 30 ? 'd30' : late <= 60 ? 'd60' : late <= 90 ? 'd90' : 'older');

export interface Todo { key: string; severity: 'critical' | 'warning' | 'info' | 'ok'; label: string; detail?: string; count?: number; amount?: number; tab?: string; href?: string }

/**
 * Tableau de bord du comptable : chiffres clés (trésorerie, créances, dettes, résultat de l'exercice, TVA due), travaux en
 * attente (brouillons, opérations à comptabiliser, comptes d'attente, rapprochement bancaire, lettrage, déclarations,
 * clôtures), balance âgée clients et fournisseurs, activité des six derniers mois.
 */
@ApiTags('Comptabilité')
@Controller('company/accounting/dashboard')
@RequireFeature('accountant_dashboard')
export class AccountantDashboardController {
  constructor(private readonly db: DatabaseService, private readonly accounting: AccountingService) {}

  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get()
  dashboard(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const today = iso(new Date());
      const year = Number(today.slice(0, 4));
      return {
        date: today,
        kpis: await this.kpis(trx, today, year),
        todos: await this.todos(trx, t, today, year),
        aging: { customers: await this.aging(trx, 'sales', today), suppliers: await this.aging(trx, 'purchases', today) },
        months: await this.months(trx, today),
        journals: { customers: await this.dueWeeks(trx, 'sales', today), suppliers: await this.dueWeeks(trx, 'purchases', today) },
        accounts: await this.accounts(trx, t, today),
      };
    });
  }

  private posted(trx: TenantTrx) {
    return trx.selectFrom('journal_line as l').innerJoin('journal_entry as e', (j) => j.onRef('e.id', '=', 'l.entry_id').onRef('e.company_id', '=', 'l.company_id'))
      .where('e.status', '=', 'posted');
  }

  private async kpis(trx: TenantTrx, today: string, year: number) {
    const b = await this.posted(trx).where('e.date', '<=', today).select([
      sql<string>`coalesce(sum(l.debit - l.credit) FILTER (WHERE l.account_code LIKE '52%' OR l.account_code LIKE '53%' OR l.account_code LIKE '57%'), 0)`.as('cash'),
      sql<string>`coalesce(sum(l.debit - l.credit) FILTER (WHERE l.account_code LIKE '41%' AND l.account_code NOT LIKE '419%'), 0)`.as('receivables'),
      sql<string>`coalesce(sum(l.credit - l.debit) FILTER (WHERE l.account_code LIKE '40%' AND l.account_code NOT LIKE '409%'), 0)`.as('payables'),
      sql<string>`coalesce(sum(l.credit - l.debit) FILTER (WHERE l.account_code LIKE '4441%'), 0)`.as('vatDue'),
      sql<string>`coalesce(sum(l.credit - l.debit) FILTER (WHERE (l.account_code LIKE '6%' OR l.account_code LIKE '7%' OR l.account_code LIKE '8%') AND e.date >= ${`${year}-01-01`} AND e.source_type <> 'year_closing'), 0)`.as('result'),
      sql<string>`coalesce(sum(l.credit - l.debit) FILTER (WHERE l.account_code LIKE '70%' AND e.date >= ${`${year}-01-01`}), 0)`.as('revenue'),
    ]).executeTakeFirstOrThrow();
    return {
      cash: round(Number(b.cash)), receivables: round(Number(b.receivables)), payables: round(Number(b.payables)),
      vatDue: round(Number(b.vatDue)), result: round(Number(b.result)), revenue: round(Number(b.revenue)), year,
    };
  }

  private async todos(trx: TenantTrx, t: TenantInfo, today: string, year: number): Promise<Todo[]> {
    const out: Todo[] = [];
    const has = (f: string) => t.features.has(f);

    // Brouillons d'écritures
    const drafts = await trx.selectFrom('journal_entry').select([sql<number>`count(*)::int`.as('n'), sql<string | null>`min(date)::text`.as('oldest')]).where('status', '=', 'draft').executeTakeFirstOrThrow();
    out.push(drafts.n
      ? { key: 'drafts', severity: 'warning', label: 'Écritures en brouillon à valider', count: drafts.n, detail: `la plus ancienne au ${drafts.oldest}`, tab: 'entries' }
      : { key: 'drafts', severity: 'ok', label: 'Aucune écriture en brouillon' });

    // Opérations (factures, mouvements de trésorerie) non comptabilisées
    const pending = await this.accounting.pending(trx);
    if (pending.length) out.push({ key: 'pending', severity: 'critical', label: 'Opérations non comptabilisées', count: pending.length, detail: `la plus ancienne au ${pending[0].date}`, tab: 'entries' });

    // Comptes d'attente (471 à 475) non soldés
    const suspense = await this.posted(trx).where((eb) => eb.or(['471', '472', '473', '474', '475'].map((p) => eb('l.account_code', 'like', `${p}%`))))
      .select(['l.account_code as account', sql<string>`sum(l.debit - l.credit)`.as('v')]).groupBy('l.account_code').execute();
    const open = suspense.filter((s) => round(Number(s.v)));
    out.push(open.length
      ? { key: 'suspense', severity: 'warning', label: "Comptes d'attente non soldés", count: open.length, amount: round(open.reduce((s, x) => s + Math.abs(Number(x.v)), 0)), detail: open.map((s) => s.account).join(', '), tab: 'ledger' }
      : { key: 'suspense', severity: 'ok', label: "Comptes d'attente soldés" });

    // Rapprochement bancaire
    if (has('bank_reconciliation')) {
      const r = await trx.selectFrom('bank_statement_line').select([sql<number>`count(*)::int`.as('n'), sql<string | null>`min(date)::text`.as('oldest'), sql<string>`coalesce(sum(abs(amount)), 0)`.as('amount')])
        .where('movement_id', 'is', null).where('ignored_at', 'is', null).executeTakeFirstOrThrow();
      out.push(r.n
        ? { key: 'bank', severity: r.oldest && days(r.oldest, today) > 30 ? 'warning' : 'info', label: 'Lignes de relevé bancaire à rapprocher', count: r.n, amount: round(Number(r.amount)), detail: `la plus ancienne au ${r.oldest}`, href: '/app/tresorerie' }
        : { key: 'bank', severity: 'ok', label: 'Relevés bancaires rapprochés' });
    }

    // Lettrage des comptes clients et fournisseurs : lignes non lettrées de plus de 60 jours
    if (has('lettering')) {
      const limit = iso(new Date(Date.now() - 60 * 86400_000));
      const r = await this.posted(trx).where('e.date', '<', limit).where('l.contact_id', 'is not', null)
        .where((eb) => eb.or([eb('l.account_code', 'like', '411%'), eb('l.account_code', 'like', '401%')]))
        .where((eb) => eb.not(eb.exists(eb.selectFrom('lettering_line as x').select('x.line_id').whereRef('x.line_id', '=', 'l.id').whereRef('x.company_id', '=', 'l.company_id'))))
        .select(sql<number>`count(*)::int`.as('n')).executeTakeFirstOrThrow();
      if (r.n) out.push({ key: 'lettering', severity: 'info', label: 'Lignes clients et fournisseurs non lettrées de plus de 60 jours', count: r.n, tab: 'lettering' });
    }

    // Déclarations fiscales du mois écoulé
    const prev = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);
    const due = `${today.slice(0, 7)}-15`;
    if (has('tax_returns')) {
      const returns = await trx.selectFrom('tax_return').select(['kind', 'filed_on']).where('period', '=', prev).execute();
      const kinds: [string, string][] = [['vat', 'TVA'], ['payroll_tax', 'ITS et taxes sur salaires']];
      for (const [k, label] of kinds) {
        const r = returns.find((x) => x.kind === k);
        if (r?.filed_on) continue;
        out.push({ key: `tax_${k}`, severity: today > due ? 'critical' : 'warning', label: `${label} de ${prev} ${r ? 'établie, à déposer' : 'à établir'}`, detail: `échéance indicative le ${due}`, tab: 'taxes' });
      }
      if (returns.filter((r) => r.filed_on).length === 2) out.push({ key: 'tax', severity: 'ok', label: `Déclarations de ${prev} déposées` });
    } else {
      out.push({ key: 'tax', severity: 'info', label: `TVA de ${prev} à déclarer`, detail: `échéance indicative le ${due}`, tab: 'vat' });
    }

    // Verrouillage des périodes : tout mois antérieur au précédent devrait être clôturé
    const company = await trx.selectFrom('company').select('accounting_locked_until').where('id', '=', t.companyId).executeTakeFirstOrThrow();
    const lockTarget = iso(new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 0)));
    const locked = company.accounting_locked_until;
    const firstEntry = await trx.selectFrom('journal_entry').select(sql<string | null>`min(date)::text`.as('d')).where('status', '=', 'posted').executeTakeFirstOrThrow();
    if (firstEntry.d && firstEntry.d <= lockTarget && (!locked || locked < lockTarget)) {
      out.push({ key: 'lock', severity: 'info', label: 'Périodes à clôturer', detail: locked ? `comptabilité verrouillée jusqu'au ${locked} ; les mois jusqu'au ${lockTarget} peuvent l'être` : `aucune période verrouillée ; les mois jusqu'au ${lockTarget} peuvent l'être`, tab: 'closing' });
    }

    // Exercice précédent non clôturé
    const lastYear = year - 1;
    const closed = await trx.selectFrom('fiscal_year_closing').select('year').where('year', '=', lastYear).executeTakeFirst();
    if (!closed && firstEntry.d && firstEntry.d <= `${lastYear}-12-31`) {
      out.push({ key: 'year', severity: today > `${year}-04-30` ? 'warning' : 'info', label: `Exercice ${lastYear} à clôturer`, detail: has('dsf_help') ? 'contrôlez la DSF puis clôturez l’exercice' : 'inventaire, régularisations puis clôture', tab: 'closing' });
    }

    const rank = { critical: 0, warning: 1, info: 2, ok: 3 };
    return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
  }

  /** Balance âgée sur les factures restant dues, par retard à l'échéance ; les cinq tiers les plus en retard. */
  private async aging(trx: TenantTrx, kind: 'sales' | 'purchases', today: string) {
    const rows = kind === 'sales'
      ? await trx.selectFrom('sales_document as d').innerJoin('contact as c', (j) => j.onRef('c.id', '=', 'd.contact_id').onRef('c.company_id', '=', 'd.company_id'))
        .select(['c.id as contactId', 'c.name', 'd.issue_date', 'd.due_date', sql<string>`d.total_ttc - d.paid_amount - d.credited_amount - d.retention_held`.as('due')])
        .where('d.type', '=', 'invoice').where('d.status', 'in', ['issued', 'partially_paid']).execute()
      : await trx.selectFrom('purchase_document as d').innerJoin('contact as c', (j) => j.onRef('c.id', '=', 'd.contact_id').onRef('c.company_id', '=', 'd.company_id'))
        .select(['c.id as contactId', 'c.name', 'd.issue_date', 'd.due_date', sql<string>`d.total_ttc - d.paid_amount`.as('due')])
        .where('d.type', '=', 'invoice').where('d.status', 'in', ['to_pay', 'partially_paid']).execute();
    const totals = Object.fromEntries(BUCKETS.map((b) => [b.key, 0])) as Record<Bucket, number>;
    const byContact = new Map<string, { contactId: string; name: string; total: number; overdue: number; oldest: number }>();
    let count = 0;
    for (const r of rows) {
      const due = round(Number(r.due));
      if (due <= 0) continue;
      count++;
      const late = days(r.due_date ?? r.issue_date, today);
      const k = bucketOf(late);
      totals[k] = round(totals[k] + due);
      const c = byContact.get(r.contactId) ?? { contactId: r.contactId, name: r.name, total: 0, overdue: 0, oldest: 0 };
      c.total = round(c.total + due);
      if (late > 0) { c.overdue = round(c.overdue + due); c.oldest = Math.max(c.oldest, late); }
      byContact.set(r.contactId, c);
    }
    const total = round(Object.values(totals).reduce((s, v) => s + v, 0));
    return {
      buckets: BUCKETS.map((b) => ({ ...b, amount: totals[b.key] })), total, overdue: round(total - totals.current), invoices: count,
      top: [...byContact.values()].filter((c) => c.overdue > 0).sort((a, b) => b.overdue - a.overdue || b.oldest - a.oldest).slice(0, 5),
    };
  }

  /**
   * Factures restant dues par semaine d'échéance : échues avant la semaine dernière, semaine dernière, cette semaine,
   * les deux suivantes, puis plus tard ; nombre et montant des factures non payées et en retard.
   */
  private async dueWeeks(trx: TenantTrx, kind: 'sales' | 'purchases', today: string) {
    const rows = kind === 'sales'
      ? await trx.selectFrom('sales_document').select(['issue_date', 'due_date', sql<string>`total_ttc - paid_amount - credited_amount - retention_held`.as('due')])
        .where('type', '=', 'invoice').where('status', 'in', ['issued', 'partially_paid']).execute()
      : await trx.selectFrom('purchase_document').select(['issue_date', 'due_date', sql<string>`total_ttc - paid_amount`.as('due')])
        .where('type', '=', 'invoice').where('status', 'in', ['to_pay', 'partially_paid']).execute();
    const w0 = monday(today);
    const weeks = [
      { key: 'overdue', from: null as string | null, to: addDays(w0, -8) },
      { key: 'last', from: addDays(w0, -7), to: addDays(w0, -1) },
      { key: 'this', from: w0, to: addDays(w0, 6) },
      { key: 'next', from: addDays(w0, 7), to: addDays(w0, 13) },
      { key: 'after', from: addDays(w0, 14), to: addDays(w0, 20) },
      { key: 'later', from: addDays(w0, 21), to: null as string | null },
    ].map((w) => ({ ...w, amount: 0, count: 0 }));
    const unpaid = { count: 0, amount: 0 }, late = { count: 0, amount: 0 };
    for (const r of rows) {
      const due = round(Number(r.due));
      if (due <= 0) continue;
      const d = r.due_date ?? r.issue_date;
      const w = weeks.find((x) => (!x.from || d >= x.from) && (!x.to || d <= x.to))!;
      w.amount = round(w.amount + due); w.count++;
      unpaid.count++; unpaid.amount = round(unpaid.amount + due);
      if (d < today) { late.count++; late.amount = round(late.amount + due); }
    }
    return { unpaid, late, weeks };
  }

  /** Comptes de trésorerie actifs : solde du jour et solde en fin de chacune des douze dernières semaines. */
  private async accounts(trx: TenantTrx, t: TenantInfo, today: string) {
    const accounts = await inScope(trx.selectFrom('treasury_account').select(['id', 'kind', 'name', 'bank_name', 'opening_balance']).where('archived_at', 'is', null), t, 'site_id').orderBy('created_at').execute();
    if (!accounts.length) return [];
    const moves = await trx.selectFrom('treasury_movement').select(['account_id', 'direction', 'amount', 'date']).where('status', '=', 'posted')
      .where('account_id', 'in', accounts.map((a) => a.id)).execute();
    const points = [...Array.from({ length: 11 }, (_, i) => addDays(monday(today), -7 * (10 - i) - 1)), today];
    return accounts.map((a) => {
      const mine = moves.filter((m) => m.account_id === a.id);
      const at = (d: string) => round(Number(a.opening_balance) + mine.filter((m) => m.date <= d).reduce((s, m) => s + (m.direction === 'in' ? 1 : -1) * Number(m.amount), 0));
      return { id: a.id, kind: a.kind, name: a.name, bankName: a.bank_name, balance: at(today), series: points.map((d) => ({ date: d, balance: at(d) })) };
    });
  }

  /** Chiffre d'affaires (70), charges et résultat des six derniers mois, écritures validées hors clôture. */
  private async months(trx: TenantTrx, today: string) {
    const start = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 6, 1));
    const rows = await this.posted(trx).where('e.date', '>=', iso(start)).where('e.date', '<=', today).where('e.source_type', '<>', 'year_closing')
      .where((eb) => eb.or([eb('l.account_code', 'like', '6%'), eb('l.account_code', 'like', '7%'), eb('l.account_code', 'like', '8%')]))
      .select([sql<string>`to_char(e.date, 'YYYY-MM')`.as('m'),
        sql<string>`coalesce(sum(l.credit - l.debit) FILTER (WHERE l.account_code LIKE '70%'), 0)`.as('revenue'),
        sql<string>`coalesce(sum(l.credit - l.debit), 0)`.as('result')])
      .groupBy(sql`to_char(e.date, 'YYYY-MM')`).execute();
    return Array.from({ length: 6 }, (_, i) => {
      const m = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 1)).toISOString().slice(0, 7);
      const r = rows.find((x) => x.m === m);
      return { month: m, revenue: round(Number(r?.revenue ?? 0)), result: round(Number(r?.result ?? 0)) };
    });
  }
}
