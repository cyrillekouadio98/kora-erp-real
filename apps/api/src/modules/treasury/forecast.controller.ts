import { Controller, Get, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { sql } from 'kysely';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { RequireFeature } from '../../common/features';
import { inScope } from '../../common/sites';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { DatabaseService } from '../../db/database.service';

const round = (n: number) => Math.round(n * 100) / 100;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (d: string, n: number) => iso(new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400_000));
const monday = (d: string) => addDays(d, -((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7));
const monthStart = (d: string, n = 0) => iso(new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1 + n, 1)));

const Query_ = z.object({
  view: z.enum(['weeks', 'months']).default('weeks'),
  /** Factures en retard : comptées dans la première période (par défaut) ou laissées de côté. */
  late: z.enum(['include', 'exclude']).default('include'),
});

export interface ForecastItem { id: string; side: 'in' | 'out'; number: string | null; contact: string; dueDate: string; amount: number; late: boolean; period: number | null }

/**
 * Trésorerie prévisionnelle : soldes des comptes de trésorerie aujourd'hui, puis encaissements (factures clients non soldées)
 * et décaissements (factures fournisseurs non soldées) à leur échéance, par semaine sur 13 semaines ou par mois sur 12 mois.
 * Une facture sans échéance est attendue à sa date ; une facture en retard est comptée dans la première période.
 */
@ApiTags('Trésorerie')
@Controller('company/treasury/forecast')
@RequireFeature('cash_forecast')
export class CashForecastController {
  constructor(private readonly db: DatabaseService) {}

  @Permission('cash.read') @AllowWhenReadOnly()
  @Get()
  forecast(@Tenant() t: TenantInfo, @Query() query: unknown) {
    const q = parse(Query_, query);
    return this.db.tenant(t.ctx, async (trx) => {
      const today = iso(new Date());
      const periods = q.view === 'weeks'
        ? Array.from({ length: 13 }, (_, i) => ({ from: addDays(monday(today), 7 * i), to: addDays(monday(today), 7 * i + 6) }))
        : Array.from({ length: 12 }, (_, i) => ({ from: monthStart(today, i), to: addDays(monthStart(today, i + 1), -1) }));
      const horizon = periods[periods.length - 1].to;

      // Soldes du jour des comptes actifs (mouvements validés), dans le périmètre de sites de l'utilisateur.
      const accounts = await inScope(trx.selectFrom('treasury_account').select(['id', 'kind', 'name', 'opening_balance']).where('archived_at', 'is', null), t, 'site_id').orderBy('created_at').execute();
      const moves = accounts.length ? await trx.selectFrom('treasury_movement').select(['account_id', sql<string>`sum(CASE WHEN direction = 'in' THEN amount ELSE -amount END)`.as('net')])
        .where('status', '=', 'posted').where('date', '<=', today).where('account_id', 'in', accounts.map((a) => a.id)).groupBy('account_id').execute() : [];
      const balances = accounts.map((a) => ({ id: a.id, kind: a.kind, name: a.name, balance: round(Number(a.opening_balance) + Number(moves.find((m) => m.account_id === a.id)?.net ?? 0)) }));
      const opening = round(balances.reduce((s, a) => s + a.balance, 0));

      const sales = await inScope(trx.selectFrom('sales_document as d').innerJoin('contact as c', 'c.id', 'd.contact_id')
        .select(['d.id', 'd.number', 'c.name', 'd.issue_date', 'd.due_date', sql<string>`d.total_ttc - d.paid_amount - d.credited_amount - d.retention_held`.as('due')])
        .where('d.type', '=', 'invoice').where('d.status', 'in', ['issued', 'partially_paid']), t, 'd.site_id').execute();
      const purchases = await inScope(trx.selectFrom('purchase_document as d').innerJoin('contact as c', 'c.id', 'd.contact_id')
        .select(['d.id', 'd.number', 'c.name', 'd.issue_date', 'd.due_date', sql<string>`d.total_ttc - d.paid_amount`.as('due')])
        .where('d.type', '=', 'invoice').where('d.status', 'in', ['to_pay', 'partially_paid']), t, 'd.site_id').execute();

      const items: ForecastItem[] = [];
      for (const [side, rows] of [['in', sales], ['out', purchases]] as const) {
        for (const r of rows) {
          const amount = round(Number(r.due));
          if (amount <= 0) continue;
          const dueDate = r.due_date ?? r.issue_date;
          const late = dueDate < today;
          const at = late ? (q.late === 'include' ? periods[0].from : null) : dueDate;
          const period = at === null ? null : at > horizon ? null : periods.findIndex((p) => at >= p.from && at <= p.to);
          items.push({ id: r.id, side, number: r.number, contact: r.name, dueDate, amount, late, period });
        }
      }
      items.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || b.amount - a.amount);

      let balance = opening;
      const rows = periods.map((p, i) => {
        const mine = items.filter((x) => x.period === i);
        const sum = (side: 'in' | 'out', late?: boolean) => round(mine.filter((x) => x.side === side && (late === undefined || x.late === late)).reduce((s, x) => s + x.amount, 0));
        const cashIn = sum('in'), cashOut = sum('out');
        balance = round(balance + cashIn - cashOut);
        return { ...p, in: cashIn, out: cashOut, net: round(cashIn - cashOut), closing: balance, lateIn: sum('in', true), lateOut: sum('out', true) };
      });
      const total = (side: 'in' | 'out', test: (x: ForecastItem) => boolean) => round(items.filter((x) => x.side === side && test(x)).reduce((s, x) => s + x.amount, 0));
      const low = rows.reduce<(typeof rows)[number] | null>((m, r) => (!m || r.closing < m.closing ? r : m), null);
      return {
        date: today, view: q.view, late: q.late, opening, accounts: balances, periods: rows, items,
        // Hors période : échéances au-delà de l'horizon, et retards laissés de côté.
        beyond: { in: total('in', (x) => x.period === null && !x.late), out: total('out', (x) => x.period === null && !x.late) },
        excludedLate: { in: total('in', (x) => x.period === null && x.late), out: total('out', (x) => x.period === null && x.late) },
        lowest: low ? { from: low.from, to: low.to, closing: low.closing } : null,
        firstNegative: rows.find((r) => r.closing < 0)?.from ?? null,
      };
    });
  }
}
