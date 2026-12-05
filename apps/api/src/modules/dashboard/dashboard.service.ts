import { Injectable } from '@nestjs/common';
import { inScope, NONE, siteScope } from '../../common/sites';
import { sql } from 'kysely';
import type { TenantInfo } from '../../common/request-context';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import { AccountingService } from '../accounting/accounting.service';
import { EvaluationsService } from '../evaluations/evaluations.service';

const today = () => new Date().toISOString().slice(0, 10);
const round = (n: number) => Math.round(n);

/** Les N derniers mois, du plus ancien au mois en cours : « 2026-10 ». */
export function lastMonths(n: number, now = today()) {
  const y = Number(now.slice(0, 4)), m = Number(now.slice(5, 7)) - 1;
  return Array.from({ length: n }, (_, i) => {
    const d = new Date(Date.UTC(y, m - (n - 1 - i), 1));
    return d.toISOString().slice(0, 7);
  });
}
const monthEnd = (p: string) => new Date(Date.UTC(Number(p.slice(0, 4)), Number(p.slice(5, 7)), 0)).toISOString().slice(0, 10);

export interface Alert { kind: string; severity: 'critical' | 'warning' | 'info'; label: string; count: number; amount?: number; href: string }

/**
 * Tableau de bord : séries mensuelles, palmarès et alertes. Chaque section n'est calculée que si
 * l'utilisateur a la permission de la voir et que la formule inclut le module correspondant.
 */
@Injectable()
export class DashboardService {
  constructor(private readonly db: DatabaseService, private readonly accounting: AccountingService, private readonly evaluations: EvaluationsService) {}

  async build(t: TenantInfo, months: number) {
    const can = (perm: string, module?: string) => t.permissions.has(perm) && (!module || (t.entitlements.modules.includes(module) && !t.disabledModules.has(module)));
    const periods = lastMonths(months);
    const from = `${periods[0]}-01`;
    return this.db.tenant(t.ctx, async (trx) => {
      const sales = can('sales.read', 'sales');
      const purchases = can('purchases.read', 'purchases');
      const cash = can('cash.read', 'cash');
      const monthly = periods.map((p) => ({ month: p, revenueHt: 0, purchasesHt: 0, collected: 0, cashEnd: null as number | null }));
      const at = (p: string) => monthly.find((m) => m.month === p)!;

      if (sales) {
        // Chiffre d'affaires net : factures émises moins avoirs, au mois d'émission.
        const docs = await trx.selectFrom('sales_document').select([sql<string>`to_char(issue_date, 'YYYY-MM')`.as('m'), 'type', (eb) => eb.fn.sum<string>('total_ht').as('ht')])
          .where('type', 'in', ['invoice', 'credit_note']).where('status', '!=', 'draft').where('issue_date', '>=', from).$call((q) => inScope(q, t, 'site_id')).groupBy(['m', 'type']).execute();
        for (const d of docs) if (at(d.m)) at(d.m).revenueHt += (d.type === 'credit_note' ? -1 : 1) * Number(d.ht);
        const pays = await trx.selectFrom('sales_payment as p').innerJoin('sales_document as d', (j) => j.onRef('d.id', '=', 'p.document_id').onRef('d.company_id', '=', 'p.company_id'))
          .select([sql<string>`to_char(p.paid_on, 'YYYY-MM')`.as('m'), (eb) => eb.fn.sum<string>('p.amount').as('a')])
          .where('p.paid_on', '>=', from).$call((q) => inScope(q, t, 'd.site_id')).groupBy('m').execute();
        for (const p of pays) if (at(p.m)) at(p.m).collected += Number(p.a);
        // Ventes de caisse : réglées sur-le-champ, retours déduits.
        const pos = await trx.selectFrom('pos_order as o').select([sql<string>`to_char(o.sold_at, 'YYYY-MM')`.as('m'),
          sql<string>`sum(case when o.type = 'sale' then o.total_ht else -o.total_ht end)`.as('ht'), sql<string>`sum(case when o.type = 'sale' then o.total_ttc else -o.total_ttc end)`.as('ttc')])
          .where(sql`o.sold_at::date`, '>=', from).$call((q) => inScope(q, t, 'o.site_id')).groupBy('m').execute();
        for (const p of pos) if (at(p.m)) { at(p.m).revenueHt += Number(p.ht); at(p.m).collected += Number(p.ttc); }
      }
      if (purchases) {
        const bills = await trx.selectFrom('purchase_document').select([sql<string>`to_char(issue_date, 'YYYY-MM')`.as('m'), (eb) => eb.fn.sum<string>('total_ht').as('ht')])
          .where('type', '=', 'invoice').where('status', '!=', 'draft').where('issue_date', '>=', from).$call((q) => inScope(q, t, 'site_id')).groupBy('m').execute();
        for (const b of bills) if (at(b.m)) at(b.m).purchasesHt += Number(b.ht);
      }
      if (cash) {
        // Solde de trésorerie en fin de mois : soldes d'ouverture + mouvements jusqu'à cette date.
        const accounts = await inScope(trx.selectFrom('treasury_account').select(['opening_balance', 'opening_date']), t, 'site_id').execute();
        const moves = await inScope(trx.selectFrom('treasury_movement as m').innerJoin('treasury_account as a', (j) => j.onRef('a.id', '=', 'm.account_id').onRef('a.company_id', '=', 'm.company_id'))
          .select(['m.date', 'm.direction', 'm.amount']).where('m.status', '=', 'posted'), t, 'a.site_id').execute();
        for (const m of monthly) {
          const end = monthEnd(m.month);
          if (end < from) continue;
          m.cashEnd = round(accounts.filter((a) => a.opening_date <= end).reduce((s, a) => s + Number(a.opening_balance), 0)
            + moves.filter((x) => x.date <= end).reduce((s, x) => s + (x.direction === 'in' ? 1 : -1) * Number(x.amount), 0));
        }
      }

      // Palmarès de la période : clients et articles (hors taxes, avoirs déduits)
      let topCustomers: { name: string; amount: number }[] = [];
      let topProducts: { name: string; amount: number; quantity: number; unit: string | null }[] = [];
      if (sales) {
        const sign = sql<number>`case when d.type = 'credit_note' then -1 else 1 end`;
        topCustomers = (await trx.selectFrom('sales_document as d').innerJoin('contact as c', (j) => j.onRef('c.id', '=', 'd.contact_id').onRef('c.company_id', '=', 'd.company_id'))
          .select(['c.name', sql<string>`sum(${sign} * d.total_ht)`.as('amount')])
          .where('d.type', 'in', ['invoice', 'credit_note']).where('d.status', '!=', 'draft').where('d.issue_date', '>=', from).$call((q) => inScope(q, t, 'd.site_id'))
          .groupBy('c.name').orderBy('amount', 'desc').limit(5).execute()).map((r) => ({ name: r.name, amount: round(Number(r.amount)) })).filter((r) => r.amount > 0);
        topProducts = (await trx.selectFrom('sales_document_line as l')
          .innerJoin('sales_document as d', (j) => j.onRef('d.id', '=', 'l.document_id').onRef('d.company_id', '=', 'l.company_id'))
          .innerJoin('product as p', (j) => j.onRef('p.id', '=', 'l.product_id').onRef('p.company_id', '=', 'l.company_id'))
          .select(['p.name', 'p.unit', sql<string>`sum(${sign} * l.total_ht)`.as('amount'), sql<string>`sum(${sign} * l.quantity * l.unit_factor)`.as('quantity')])
          .where('d.type', 'in', ['invoice', 'credit_note']).where('d.status', '!=', 'draft').where('d.issue_date', '>=', from).$call((q) => inScope(q, t, 'd.site_id'))
          .groupBy(['p.name', 'p.unit']).execute())
          .map((r) => ({ name: r.name, unit: r.unit, amount: Number(r.amount), quantity: Number(r.quantity) }));
        const pos = await trx.selectFrom('pos_order_line as l').innerJoin('pos_order as o', (j) => j.onRef('o.id', '=', 'l.order_id').onRef('o.company_id', '=', 'l.company_id'))
          .innerJoin('product as p', (j) => j.onRef('p.id', '=', 'l.product_id').onRef('p.company_id', '=', 'l.company_id'))
          .select(['p.name', 'p.unit', sql<string>`sum(case when o.type = 'sale' then l.total_ht else -l.total_ht end)`.as('amount'), sql<string>`sum(case when o.type = 'sale' then l.quantity else -l.quantity end)`.as('quantity')])
          .where(sql`o.sold_at::date`, '>=', from).$call((q) => inScope(q, t, 'o.site_id')).groupBy(['p.name', 'p.unit']).execute();
        for (const r of pos) {
          const cur = topProducts.find((x) => x.name === r.name && x.unit === r.unit);
          if (cur) { cur.amount += Number(r.amount); cur.quantity += Number(r.quantity); } else topProducts.push({ name: r.name, unit: r.unit, amount: Number(r.amount), quantity: Number(r.quantity) });
        }
        topProducts = topProducts.sort((a, b) => b.amount - a.amount).slice(0, 5).map((r) => ({ ...r, amount: round(r.amount) })).filter((r) => r.amount > 0);
      }

      return {
        months: periods, monthly, topCustomers, topProducts, alerts: await this.alerts(trx, t, can),
        sections: { sales, purchases, cash },
      };
    });
  }

  /** Ce qui demande une action, regroupé, du plus urgent au moins urgent. */
  /**
   * Pouls du jour (écran d'accueil) : ventes du jour, heure par heure, comparées au même jour de la semaine
   * dernière à la même heure ; espèces en caisse ; caisses ouvertes ; ce qui demande une action. Chaque bloc
   * n'apparaît que si l'utilisateur a le droit de le voir (ventes : factures et/ou tickets de caisse).
   */
  async pulse(t: TenantInfo) {
    const can = (perm: string, module?: string) => t.permissions.has(perm) && (!module || (t.entitlements.modules.includes(module) && !t.disabledModules.has(module)));
    const now = new Date();
    const day = today();
    const lastWeek = new Date(now.getTime() - 7 * 86400_000);
    const lastDay = lastWeek.toISOString().slice(0, 10);
    const hourNow = now.getUTCHours();
    const invoices = can('sales.read', 'sales'), pos = can('pos.read', 'sales') && !t.disabledModules.has('pos');
    return this.db.tenant(t.ctx, async (trx) => {
      let sales: null | { today: number; lastWeek: number; lastWeekSameTime: number; tickets: number; invoices: number; hourly: number[]; lastWeekHourly: number[] } = null;
      if (invoices || pos) {
        const hourly = Array(24).fill(0), lastHourly = Array(24).fill(0);
        let tickets = 0, docs = 0;
        // Ventes datées à la minute : validation de la facture (avoirs déduits), heure du ticket (retours déduits).
        const add = (rows: { d: string; h: string; v: string }[]) => {
          for (const r of rows) (r.d === day ? hourly : lastHourly)[Number(r.h)] += Number(r.v);
        };
        if (invoices) {
          const rows = await inScope(trx.selectFrom('sales_document').where('type', 'in', ['invoice', 'credit_note']).where('status', 'not in', ['draft', 'cancelled']).where('validated_at', 'is not', null)
            .where(sql`validated_at::date`, 'in', [day, lastDay])
            .select([sql<string>`to_char(validated_at, 'YYYY-MM-DD')`.as('d'), sql<string>`extract(hour from validated_at)::int`.as('h'),
              sql<string>`sum(case when type = 'invoice' then total_ttc else -total_ttc end)`.as('v'), sql<string>`count(*) filter (where type = 'invoice')`.as('n')])
            .groupBy(['d', 'h']), t, 'site_id').execute();
          add(rows); docs = rows.filter((r) => r.d === day).reduce((a, r) => a + Number(r.n), 0);
        }
        if (pos) {
          const rows = await inScope(trx.selectFrom('pos_order as o').where(sql`o.sold_at::date`, 'in', [day, lastDay])
            .select([sql<string>`to_char(o.sold_at, 'YYYY-MM-DD')`.as('d'), sql<string>`extract(hour from o.sold_at)::int`.as('h'),
              sql<string>`sum(case when o.type = 'sale' then o.total_ttc else -o.total_ttc end)`.as('v'), sql<string>`count(*) filter (where o.type = 'sale')`.as('n')])
            .groupBy(['d', 'h']), t, 'o.site_id').execute();
          add(rows); tickets = rows.filter((r) => r.d === day).reduce((a, r) => a + Number(r.n), 0);
        }
        const cumul = (xs: number[]) => xs.reduce<number[]>((acc, v, i) => [...acc, round((acc[i - 1] ?? 0) + v)], []);
        const c = cumul(hourly), l = cumul(lastHourly);
        sales = { today: c[23], lastWeek: l[23], lastWeekSameTime: l[hourNow], tickets, invoices: docs, hourly: c.slice(0, hourNow + 1), lastWeekHourly: l };
      }
      let cash: null | { balance: number; inDrawers: number; accounts: number } = null;
      if (can('cash.read', 'cash')) {
        const accounts = await inScope(trx.selectFrom('treasury_account as a').select(['a.id', 'a.opening_balance']).where('a.kind', '=', 'cash').where('a.archived_at', 'is', null), t, 'a.site_id').execute();
        const moves = accounts.length ? await trx.selectFrom('treasury_movement').select([sql<string>`coalesce(sum(case when direction = 'in' then amount else -amount end), 0)`.as('v')])
          .where('account_id', 'in', accounts.map((a) => a.id)).where('status', '=', 'posted').executeTakeFirstOrThrow() : { v: '0' };
        // Espèces encaissées par les sessions de caisse pas encore clôturées : déjà dans les tiroirs, pas encore en trésorerie.
        const drawers = await inScope(trx.selectFrom('pos_payment as p').innerJoin('pos_order as o', (j) => j.onRef('o.id', '=', 'p.order_id').onRef('o.company_id', '=', 'p.company_id'))
          .innerJoin('pos_session as x', (j) => j.onRef('x.id', '=', 'o.session_id').onRef('x.company_id', '=', 'o.company_id'))
          .innerJoin('payment_method as m', (j) => j.onRef('m.id', '=', 'p.payment_method_id').onRef('m.company_id', '=', 'p.company_id'))
          .select(sql<string>`coalesce(sum(case when o.type = 'sale' then p.amount else -p.amount end), 0)`.as('v')).where('x.status', '!=', 'closed').where('m.type', '=', 'cash'), t, 'x.site_id').executeTakeFirstOrThrow();
        const inDrawers = round(Number(drawers.v));
        cash = { balance: round(accounts.reduce((a, x) => a + Number(x.opening_balance), 0) + Number(moves.v)) + inDrawers, inDrawers, accounts: accounts.length };
      }
      const registers = pos ? (await inScope(trx.selectFrom('pos_session as x').innerJoin('pos_config as c', (j) => j.onRef('c.id', '=', 'x.config_id').onRef('c.company_id', '=', 'x.company_id'))
        .select(['c.id as configId', 'c.name', 'x.status', 'x.opened_by as openedBy']).where('x.status', '!=', 'closed'), t, 'x.site_id').orderBy('c.name').execute())
        .map((r) => ({ configId: r.configId, name: r.name, status: r.status, mine: r.openedBy === t.ctx.userId })) : null;
      return { date: day, hour: hourNow, sales, cash, registers, alerts: (await this.alerts(trx, t, can)).slice(0, 5) };
    });
  }

  async alerts(trx: TenantTrx, t: TenantInfo, can: (perm: string, module?: string) => boolean): Promise<Alert[]> {
    const now = today();
    const out: Alert[] = [];
    const sumDue = (rows: { total_ttc: string; paid_amount: string; credited_amount?: string; retention_held?: string }[]) =>
      round(rows.reduce((s, r) => s + Number(r.total_ttc) - Number(r.paid_amount) - Number(r.credited_amount ?? 0) - Number(r.retention_held ?? 0), 0));

    if (can('sales.read', 'sales')) {
      const late = await trx.selectFrom('sales_document').select(['total_ttc', 'paid_amount', 'credited_amount', 'retention_held'])
        .where('type', '=', 'invoice').where('status', 'in', ['issued', 'partially_paid']).where('due_date', '<', now)
        .where(sql`total_ttc - paid_amount - credited_amount - retention_held`, '>', 0).$call((q) => inScope(q, t, 'site_id')).execute();
      if (late.length) out.push({ kind: 'overdue_invoices', severity: 'critical', label: 'Factures clients en retard', count: late.length, amount: sumDue(late), href: '/app/ventes/relances' });
      const drafts = await trx.selectFrom('sales_document').select('id').where('status', '=', 'draft').where('created_at', '<', new Date(Date.now() - 7 * 86400_000)).$call((q) => inScope(q, t, 'site_id')).execute();
      const orders = await trx.selectFrom('sales_document').select('total_ttc').where('type', '=', 'order').where('status', '=', 'confirmed').$call((q) => inScope(q, t, 'site_id')).execute();
      if (orders.length) out.push({ kind: 'orders_to_invoice', severity: 'info', label: 'Bons de commande clients à facturer', count: orders.length, amount: round(orders.reduce((s, o) => s + Number(o.total_ttc), 0)), href: '/app/ventes/commandes' });
      if (drafts.length) out.push({ kind: 'old_drafts', severity: 'info', label: 'Brouillons de vente de plus de 7 jours', count: drafts.length, href: '/app/ventes/factures' });
    }
    if (can('purchases.read', 'purchases')) {
      const soon = new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10);
      const due = await trx.selectFrom('purchase_document').select(['total_ttc', 'paid_amount', 'due_date'])
        .where('type', '=', 'invoice').where('status', 'in', ['to_pay', 'partially_paid']).where('due_date', '<=', soon).$call((q) => inScope(q, t, 'site_id')).execute();
      const overdue = due.filter((d) => d.due_date! < now), upcoming = due.filter((d) => d.due_date! >= now);
      if (overdue.length) out.push({ kind: 'overdue_bills', severity: 'critical', label: 'Factures fournisseurs échues', count: overdue.length, amount: sumDue(overdue), href: '/app/achats/echeancier' });
      if (upcoming.length) out.push({ kind: 'upcoming_bills', severity: 'warning', label: 'Factures fournisseurs à payer sous 7 jours', count: upcoming.length, amount: sumDue(upcoming), href: '/app/achats/echeancier' });
    }
    if (can('products.read')) {
      // Avec un site affiché : quantités de ses entrepôts seulement.
      const scope = siteScope(t);
      const stock = scope
        ? await trx.selectFrom('product as p').select(['p.min_stock', sql<string>`coalesce((select sum(l.quantity) from stock_level l join warehouse w on w.company_id = l.company_id and w.id = l.warehouse_id
            where l.company_id = p.company_id and l.product_id = p.id and w.site_id = any(${sql.val(scope.length ? scope : [NONE])}::uuid[])), 0)`.as('stock_qty')])
          .where('p.track_stock', '=', true).where('p.archived_at', 'is', null).execute()
        : await trx.selectFrom('product').select(['stock_qty', 'min_stock']).where('track_stock', '=', true).where('archived_at', 'is', null).execute();
      const out0 = stock.filter((p) => Number(p.stock_qty) === 0).length;
      const low = stock.filter((p) => Number(p.stock_qty) > 0 && p.min_stock !== null && Number(p.stock_qty) <= Number(p.min_stock)).length;
      if (out0) out.push({ kind: 'out_of_stock', severity: 'warning', label: 'Articles en rupture de stock', count: out0, href: '/app/stocks' });
      if (low) out.push({ kind: 'low_stock', severity: 'warning', label: "Articles sous le seuil d'alerte", count: low, href: '/app/stocks' });
    }
    if (can('leave.validate', 'hr')) {
      const pending = await inScope(trx.selectFrom('leave_request as r').innerJoin('employee as e', (j) => j.onRef('e.id', '=', 'r.employee_id').onRef('e.company_id', '=', 'r.company_id'))
        .select('r.id').where('r.status', '=', 'pending'), t, 'e.site_id').execute();
      if (pending.length) out.push({ kind: 'pending_leave', severity: 'info', label: 'Demandes de congé à traiter', count: pending.length, href: '/app/conges' });
    }
    if (can('calendar.read')) {
      // Rendez-vous du jour où l'on est participant (journée en heure locale ivoirienne, GMT).
      const mine = await trx.selectFrom('appointment as a').innerJoin('appointment_attendee as x', (j) => j.onRef('x.appointment_id', '=', 'a.id').onRef('x.company_id', '=', 'a.company_id'))
        .select('a.id').where('x.user_id', '=', t.ctx.userId).where('a.status', '=', 'planned')
        .where('a.start_at', '<', new Date(`${now}T23:59:59.999Z`)).where('a.end_at', '>=', new Date(`${now}T00:00:00Z`)).execute();
      if (mine.length) out.push({ kind: 'appointments_today', severity: 'info', label: "Rendez-vous aujourd'hui", count: mine.length, href: '/app/calendrier' });
    }
    if (can('evaluations.read', 'hr')) {
      const e = await this.evaluations.pending(trx, t);
      if (e.toFill) out.push({ kind: 'evaluations_to_fill', severity: 'info', label: 'Évaluations à remplir', count: e.toFill, href: '/app/evaluations' });
      if (e.toDecide) out.push({ kind: 'evaluations_to_decide', severity: 'info', label: 'Évaluations à approuver', count: e.toDecide, href: '/app/evaluations' });
    }
    if (can('accounting.read', 'accounting')) {
      const pending = (await this.accounting.pending(trx)).length;
      if (pending) out.push({ kind: 'pending_accounting', severity: 'warning', label: 'Opérations non comptabilisées', count: pending, href: '/app/comptabilite' });
    }
    if (t.features.has('todo')) {
      // Tâches confiées à l'utilisateur (sa propre liste comprise) : en retard, puis pour aujourd'hui.
      const r = await trx.selectFrom('task').select([sql<string>`count(*) FILTER (WHERE due_date < ${now})`.as('late'), sql<string>`count(*) FILTER (WHERE due_date = ${now})`.as('today')])
        .where('assignee_id', '=', t.ctx.userId).where('done_at', 'is', null).executeTakeFirstOrThrow();
      if (Number(r.late)) out.push({ kind: 'tasks_overdue', severity: 'warning', label: 'Tâches en retard', count: Number(r.late), href: '/app/taches' });
      if (Number(r.today)) out.push({ kind: 'tasks_today', severity: 'info', label: "Tâches pour aujourd'hui", count: Number(r.today), href: '/app/taches' });
    }
    const rank = { critical: 0, warning: 1, info: 2 };
    return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
  }
}
