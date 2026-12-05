import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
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
import { AccountingService, ACCOUNTS, LineInput } from './accounting.service';
import { CURRENCIES, FIXED_RATES, MULTI_CURRENCY, rateAt, round2 } from './fx';

const Currency = z.string().trim().toUpperCase().refine((c) => CURRENCIES.some((x) => x.code === c), { message: 'Devise non prise en charge' });
const Rate = z.coerce.number().positive({ message: 'Le cours doit être positif' }).max(1e7).transform((v) => Math.round(v * 1e6) / 1e6);
const Year = z.coerce.number().int().min(2000).max(2100);

/** Cours de change de l'entreprise : francs CFA pour une unité de devise, à une date. */
@ApiTags('Multi-devises')
@Controller('company/fx')
@RequireFeature(MULTI_CURRENCY)
export class ExchangeRatesController {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  /** Devises proposées (avec leur dernier cours) et historique des cours saisis. */
  @Permission(null) @AllowWhenReadOnly()
  @Get('rates')
  list(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const rows = await trx.selectFrom('exchange_rate as r').leftJoin('user_account as u', 'u.id', 'r.created_by')
        .select(['r.id', 'r.currency', 'r.date', 'r.rate', 'u.full_name as by']).orderBy('r.date', 'desc').orderBy('r.currency').limit(500).execute();
      const latest = new Map<string, { rate: number; date: string }>();
      for (const r of rows) if (!latest.has(r.currency)) latest.set(r.currency, { rate: Number(r.rate), date: r.date });
      return {
        currencies: CURRENCIES.map((c) => ({ ...c, fixed: !!FIXED_RATES[c.code], rate: FIXED_RATES[c.code] ?? latest.get(c.code)?.rate ?? null, date: latest.get(c.code)?.date ?? null })),
        rates: rows.map((r) => ({ ...r, rate: Number(r.rate) })),
      };
    });
  }

  /** Cours en vigueur à une date (parité fixe, sinon dernier cours saisi à cette date ou avant). */
  @Permission(null) @AllowWhenReadOnly()
  @Get('rate')
  rate(@Tenant() t: TenantInfo, @Query() query: unknown) {
    const q = parse(z.object({ currency: Currency, date: isoDate.optional() }), query);
    return this.db.tenant(t.ctx, async (trx) => ({ currency: q.currency, ...((await rateAt(trx, q.currency, q.date ?? new Date().toISOString().slice(0, 10))) ?? { rate: null, date: null, fixed: false }) }));
  }

  /** Enregistre (ou corrige) le cours d'une devise à une date. */
  @Permission('accounting.create')
  @Put('rates')
  save(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const b = parse(z.object({ currency: Currency, date: isoDate, rate: Rate }).strict(), body);
    if (FIXED_RATES[b.currency]) throw badRequest(`Le ${b.currency} a une parité fixe avec le franc CFA (${FIXED_RATES[b.currency].toLocaleString('fr-FR')}) : pas de cours à saisir.`, undefined, 'fixed_rate');
    return this.db.tenant(t.ctx, async (trx) => {
      const r = await trx.insertInto('exchange_rate').values({ company_id: t.companyId, currency: b.currency, date: b.date, rate: b.rate, created_by: t.ctx.userId })
        .onConflict((oc) => oc.columns(['company_id', 'currency', 'date']).doUpdateSet({ rate: b.rate, created_by: t.ctx.userId })).returning('id').executeTakeFirstOrThrow();
      await this.audit.tenant(trx, t.ctx, { action: 'exchange_rate.saved', entityType: 'exchange_rate', entityId: r.id, data: b });
      return { id: r.id, ...b };
    });
  }

  @Permission('accounting.create')
  @Delete('rates/:id')
  remove(@Tenant() t: TenantInfo, @Param('id') id: string) {
    if (!isUuid(id)) throw notFound('Cours');
    return this.db.tenant(t.ctx, async (trx) => {
      const r = await trx.deleteFrom('exchange_rate').where('id', '=', id).returning(['currency', 'date', 'rate']).executeTakeFirst();
      if (!r) throw notFound('Cours');
      await this.audit.tenant(trx, t.ctx, { action: 'exchange_rate.deleted', entityType: 'exchange_rate', entityId: id, data: r });
      return { ok: true };
    });
  }
}

interface OpenItem {
  side: 'customer' | 'supplier'; id: string; number: string | null; contactId: string; contactName: string; currency: string; docRate: number; fxOpen: number; xofOpen: number;
}

/**
 * Réévaluation de fin d'exercice (SYSCOHADA) : les créances et dettes en devise encore ouvertes au 31/12 sont
 * converties au cours de clôture. Écart défavorable (perte latente) en 478 (écart de conversion actif), écart
 * favorable (gain latent) en 479 (écart de conversion passif) ; l'écriture est extournée au 1er janvier.
 * Les pertes latentes sont provisionnées (697 / 194) ; la provision se reprend l'exercice suivant.
 */
@ApiTags('Multi-devises')
@Controller('company/accounting/fx-revaluation')
@RequireFeature(MULTI_CURRENCY)
export class FxRevaluationController {
  constructor(private readonly db: DatabaseService, private readonly accounting: AccountingService, private readonly audit: AuditService) {}

  /** Factures en devise ouvertes au 31/12 (parités fixes exclues : pas d'écart possible). */
  private async openItems(trx: TenantTrx, date: string): Promise<OpenItem[]> {
    const fixed = Object.keys(FIXED_RATES);
    const sales = await sql<any>`
      SELECT d.id, d.number, d.currency, d.fx_rate, d.contact_id, c.name,
        d.fx_total_ttc - coalesce((SELECT sum(p.fx_amount) FROM sales_payment p WHERE p.company_id = d.company_id AND p.document_id = d.id AND p.paid_on <= ${date}), 0)
          - coalesce((SELECT sum(n.fx_total_ttc) FROM sales_document n WHERE n.company_id = d.company_id AND n.source_invoice_id = d.id AND n.type = 'credit_note' AND n.status <> 'draft' AND n.issue_date <= ${date}), 0) AS fx_open,
        d.total_ttc - coalesce((SELECT sum(p.amount - p.fx_difference) FROM sales_payment p WHERE p.company_id = d.company_id AND p.document_id = d.id AND p.paid_on <= ${date}), 0)
          - coalesce((SELECT sum(n.total_ttc) FROM sales_document n WHERE n.company_id = d.company_id AND n.source_invoice_id = d.id AND n.type = 'credit_note' AND n.status <> 'draft' AND n.issue_date <= ${date}), 0) AS xof_open
      FROM sales_document d JOIN contact c ON c.company_id = d.company_id AND c.id = d.contact_id
      WHERE d.type = 'invoice' AND d.status <> 'draft' AND d.fx_rate IS NOT NULL AND d.issue_date <= ${date} AND d.currency <> ALL(${fixed})
      ORDER BY d.issue_date, d.number`.execute(trx);
    const purchases = await sql<any>`
      SELECT d.id, d.number, d.currency, d.fx_rate, d.contact_id, c.name,
        d.fx_total_ttc - coalesce((SELECT sum(p.fx_amount) FROM purchase_payment p WHERE p.company_id = d.company_id AND p.document_id = d.id AND p.paid_on <= ${date}), 0) AS fx_open,
        d.total_ttc - coalesce((SELECT sum(p.amount - p.fx_difference) FROM purchase_payment p WHERE p.company_id = d.company_id AND p.document_id = d.id AND p.paid_on <= ${date}), 0) AS xof_open
      FROM purchase_document d JOIN contact c ON c.company_id = d.company_id AND c.id = d.contact_id
      WHERE d.type = 'invoice' AND d.status <> 'draft' AND d.fx_rate IS NOT NULL AND d.issue_date <= ${date} AND d.currency <> ALL(${fixed})
      ORDER BY d.issue_date, d.number`.execute(trx);
    const map = (side: OpenItem['side']) => (r: any): OpenItem => ({
      side, id: r.id, number: r.number, contactId: r.contact_id, contactName: r.name, currency: r.currency, docRate: Number(r.fx_rate), fxOpen: round2(Number(r.fx_open)), xofOpen: Math.round(Number(r.xof_open)),
    });
    return [...sales.rows.map(map('customer')), ...purchases.rows.map(map('supplier'))].filter((i) => i.fxOpen > 0.004 && i.xofOpen > 0);
  }

  /** Écart de chaque facture au cours de clôture ; un cours manquant est signalé (cours à saisir). */
  private evaluate(items: OpenItem[], rates: Record<string, number>) {
    const rows = items.map((i) => {
      const rate = rates[i.currency];
      if (!rate) return { ...i, closingRate: null, revalued: null, difference: 0, kind: null as 'loss' | 'gain' | null };
      const revalued = Math.round(i.fxOpen * rate);
      const difference = revalued - i.xofOpen;
      // Créance qui baisse ou dette qui monte : perte latente.
      const kind = !difference ? null : (i.side === 'customer') === (difference < 0) ? 'loss' as const : 'gain' as const;
      return { ...i, closingRate: rate, revalued, difference, kind };
    });
    const loss = rows.filter((r) => r.kind === 'loss').reduce((s, r) => s + Math.abs(r.difference), 0);
    const gain = rows.filter((r) => r.kind === 'gain').reduce((s, r) => s + Math.abs(r.difference), 0);
    return { rows, loss, gain, missing: [...new Set(rows.filter((r) => r.closingRate === null).map((r) => r.currency))] };
  }

  private async preview(trx: TenantTrx, year: number, given?: Record<string, number>) {
    const date = `${year}-12-31`;
    const items = await this.openItems(trx, date);
    const currencies = [...new Set(items.map((i) => i.currency))].sort();
    const rates: Record<string, number> = {};
    const suggested: Record<string, { rate: number; date: string | null } | null> = {};
    for (const c of currencies) {
      const r = await rateAt(trx, c, date);
      suggested[c] = r ? { rate: r.rate, date: r.date } : null;
      const v = given?.[c] ?? r?.rate;
      if (v) rates[c] = v;
    }
    return { year, date, currencies: currencies.map((c) => ({ currency: c, rate: rates[c] ?? null, suggested: suggested[c] })), ...this.evaluate(items, rates) };
  }

  private async saved(trx: TenantTrx, year: number) {
    const r = await trx.selectFrom('fx_revaluation as v')
      .leftJoin('journal_entry as e', (j) => j.onRef('e.id', '=', 'v.entry_id').onRef('e.company_id', '=', 'v.company_id'))
      .leftJoin('journal_entry as x', (j) => j.onRef('x.id', '=', 'v.reversal_id').onRef('x.company_id', '=', 'v.company_id'))
      .leftJoin('journal_entry as p', (j) => j.onRef('p.id', '=', 'v.provision_entry_id').onRef('p.company_id', '=', 'v.company_id'))
      .leftJoin('user_account as u', 'u.id', 'v.created_by')
      .select(['v.id', 'v.year', 'v.rates', 'v.details', 'v.created_at as createdAt', 'u.full_name as by', 'e.number as entryNumber', 'x.number as reversalNumber', 'p.number as provisionNumber'])
      .where('v.year', '=', year).executeTakeFirst();
    return r ?? null;
  }

  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get(':year')
  get(@Tenant() t: TenantInfo, @Param('year') year: string) {
    const y = parse(Year, year);
    return this.db.tenant(t.ctx, async (trx) => {
      const saved = await this.saved(trx, y);
      return saved ? { year: y, date: `${y}-12-31`, saved } : { ...(await this.preview(trx, y)), saved: null };
    });
  }

  /** Aperçu avec les cours de clôture saisis à l'écran. */
  @Permission('accounting.read') @AllowWhenReadOnly() @HttpCode(200)
  @Post(':year/preview')
  previewWith(@Tenant() t: TenantInfo, @Param('year') year: string, @Body() body: unknown) {
    const y = parse(Year, year);
    const b = parse(z.object({ rates: z.record(z.string(), Rate) }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => ({ ...(await this.preview(trx, y, b.rates)), saved: null }));
  }

  /** Passe l'écriture de réévaluation au 31/12, son extourne au 01/01 et, si demandé, la provision des pertes latentes. */
  @Permission('accounting.validate')
  @Post(':year')
  create(@Tenant() t: TenantInfo, @Param('year') year: string, @Body() body: unknown) {
    const y = parse(Year, year);
    const b = parse(z.object({ rates: z.record(z.string(), Rate), provision: z.boolean().default(true) }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      if (await this.saved(trx, y)) throw conflict(`La réévaluation de ${y} est déjà passée : annulez-la pour la refaire.`, 'revaluation_exists');
      const p = await this.preview(trx, y, b.rates);
      if (p.missing.length) throw badRequest(`Indiquez le cours de clôture : ${p.missing.join(', ')}.`, { missing: p.missing }, 'rate_required');
      const moved = p.rows.filter((r) => r.difference);
      if (!moved.length) throw conflict(`Aucun écart de conversion au 31/12/${y} : rien à passer.`, 'nothing_to_revalue');
      const rates = Object.fromEntries(p.currencies.map((c) => [c.currency, c.rate]));
      const row = await trx.insertInto('fx_revaluation').values({
        company_id: t.companyId, year: y, rates: JSON.stringify(rates), details: JSON.stringify({ rows: moved, loss: p.loss, gain: p.gain }), entry_id: null, reversal_id: null, provision_entry_id: null, created_by: t.ctx.userId,
      }).returning('id').executeTakeFirstOrThrow();

      const label = `Écarts de conversion au 31/12/${y}`;
      const lines: LineInput[] = [];
      const sums: Record<string, number> = {};
      for (const r of moved) {
        const amount = Math.abs(r.difference);
        const third = r.side === 'customer' ? ACCOUNTS.customer : ACCOUNTS.supplier;
        const gap = r.side === 'customer' ? (r.kind === 'loss' ? '478100' : '479100') : (r.kind === 'loss' ? '478200' : '479200');
        const thirdLabel = `${label} — ${r.number} (${r.fxOpen.toLocaleString('fr-FR')} ${r.currency} à ${r.closingRate!.toLocaleString('fr-FR')})`;
        // Le tiers monte (débit client / crédit fournisseur) ou baisse ; l'écart de conversion fait la contrepartie.
        const thirdDebit = r.difference > 0 === (r.side === 'customer');
        lines.push({ account: third, contactId: r.contactId, label: thirdLabel, ...(thirdDebit ? { debit: amount } : { credit: amount }) });
        sums[gap] = (sums[gap] ?? 0) + (thirdDebit ? -amount : amount);
      }
      for (const [account, v] of Object.entries(sums)) lines.push({ account, label, ...(v > 0 ? { debit: v } : { credit: -v }) });
      const entry = await this.accounting.postEntry(trx, t, { journal: 'OD', date: p.date, label, reference: `CHANGE ${y}`, sourceType: 'fx_revaluation', sourceId: row.id, lines });
      // Une seule écriture par source : l'extourne et la provision sont rattachées par la réévaluation elle-même.
      const reversal = await this.accounting.postEntry(trx, t, {
        journal: 'OD', date: `${y + 1}-01-01`, label: `Extourne — ${label}`, reference: `CHANGE ${y}`, sourceType: 'fx_revaluation', sourceId: null,
        lines: lines.map((l) => ({ account: l.account, contactId: l.contactId, label: `Extourne — ${l.label}`, debit: l.credit, credit: l.debit })),
      });
      const provision = b.provision && p.loss > 0 ? await this.accounting.postEntry(trx, t, {
        journal: 'OD', date: p.date, label: `Provision pour pertes de change au 31/12/${y}`, reference: `CHANGE ${y}`, sourceType: 'fx_revaluation', sourceId: null,
        lines: [{ account: '697100', label: `Provision pour pertes de change ${y}`, debit: p.loss }, { account: '194000', label: `Provision pour pertes de change ${y}`, credit: p.loss }],
      }) : null;
      await trx.updateTable('fx_revaluation').set({ entry_id: entry.id, reversal_id: reversal.id, provision_entry_id: provision?.id ?? null }).where('id', '=', row.id).execute();
      // Les cours de clôture deviennent les cours enregistrés au 31/12.
      for (const [currency, rate] of Object.entries(rates)) {
        await trx.insertInto('exchange_rate').values({ company_id: t.companyId, currency, date: p.date, rate: rate!, created_by: t.ctx.userId })
          .onConflict((oc) => oc.columns(['company_id', 'currency', 'date']).doUpdateSet({ rate: rate!, created_by: t.ctx.userId })).execute();
      }
      await this.audit.tenant(trx, t.ctx, { action: 'fx_revaluation.posted', entityType: 'fx_revaluation', entityId: row.id, data: { year: y, rates, loss: p.loss, gain: p.gain, provision: provision?.number ?? null } });
      return { year: y, date: p.date, saved: await this.saved(trx, y) };
    });
  }

  /** Annule la réévaluation : ses écritures sont contre-passées à leur date (refusé dans une période clôturée). */
  @Permission('accounting.validate')
  @Delete(':year')
  remove(@Tenant() t: TenantInfo, @Param('year') year: string) {
    const y = parse(Year, year);
    return this.db.tenant(t.ctx, async (trx) => {
      const v = await trx.selectFrom('fx_revaluation').selectAll().where('year', '=', y).forUpdate().executeTakeFirst();
      if (!v) throw notFound('Réévaluation');
      const ids = [v.entry_id, v.reversal_id, v.provision_entry_id].filter((x): x is string => !!x);
      const entries = ids.length ? await trx.selectFrom('journal_entry').selectAll().where('id', 'in', ids).forUpdate().execute() : [];
      for (const e of entries) if (!e.reversed_by) await this.accounting.reverseAtOwnDate(trx, t, e, `annulation de la réévaluation des devises de ${y}`);
      await trx.deleteFrom('fx_revaluation').where('id', '=', v.id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'fx_revaluation.cancelled', entityType: 'fx_revaluation', entityId: v.id, data: { year: y } });
      return { ok: true };
    });
  }
}
