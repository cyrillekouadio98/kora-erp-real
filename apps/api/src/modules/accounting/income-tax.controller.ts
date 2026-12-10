import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { sql } from 'kysely';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { badRequest, conflict } from '../../common/errors';
import { RequireFeature } from '../../common/features';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import { AuditService } from '../audit/audit.service';
import { AccountingService, LineInput } from './accounting.service';

const round = (n: number) => Math.round(n * 100) / 100;
const yearSchema = z.coerce.number().int().min(2000).max(2100);
const amount = z.coerce.number().min(0).max(1e13).default(0);

/** Taux proposés (Côte d'Ivoire, réel normal) : modifiables à chaque calcul, à faire confirmer par l'expert-comptable. */
export const TAX_DEFAULTS = { isRate: 25, imfRate: 0.5, imfMin: 3_000_000, imfMax: 35_000_000 };
const ACCOUNTS: Record<string, string> = { '891000': "Impôts sur les bénéfices de l'exercice", '895000': 'Impôt minimum forfaitaire (IMF)', '441000': 'État, impôt sur les bénéfices' };

const InputSchema = z.object({
  addBacks: amount, deductions: amount, priorDeficits: amount,
  revenueTtc: z.coerce.number().min(0).max(1e14),
  isRate: z.coerce.number().min(0).max(60), imfRate: z.coerce.number().min(0).max(10),
  imfMin: amount, imfMax: amount, imfExempt: z.boolean().default(false),
}).strict();
export type IncomeTaxInput = z.infer<typeof InputSchema>;

/** Calcul pur : résultat fiscal, IS, IMF (borné), impôt dû = le plus élevé des deux. */
export function computeIncomeTax(resultBeforeTax: number, i: IncomeTaxInput) {
  const fiscalBefore = round(resultBeforeTax + i.addBacks - i.deductions);
  const deficitsUsed = fiscalBefore > 0 ? Math.min(i.priorDeficits, fiscalBefore) : 0;
  const fiscalResult = round(fiscalBefore - deficitsUsed);
  const incomeTax = fiscalResult > 0 ? Math.round(fiscalResult * i.isRate / 100) : 0;
  const imfRaw = i.revenueTtc * i.imfRate / 100;
  const imf = i.imfExempt ? 0 : Math.round(Math.min(Math.max(imfRaw, i.imfMin), i.imfMax || Infinity));
  const kind: 'is' | 'imf' = incomeTax >= imf ? 'is' : 'imf';
  const taxDue = Math.max(incomeTax, imf);
  return { fiscalBefore, deficitsUsed, fiscalResult, deficitCarriedForward: round(Math.max(0, i.priorDeficits - deficitsUsed) + (fiscalBefore < 0 ? -fiscalBefore : 0)), incomeTax, imf, kind, taxDue };
}

/**
 * Impôt sur le résultat d'un exercice non clôturé : du résultat comptable avant impôt au résultat fiscal, IS / BIC et IMF,
 * puis écriture au 31/12 (891 ou 895 par 441). Annulable par contre-passation tant que l'exercice n'est pas clôturé.
 */
@ApiTags('Comptabilité')
@Controller('company/accounting/income-tax')
@RequireFeature('income_tax')
export class IncomeTaxController {
  constructor(private readonly db: DatabaseService, private readonly accounting: AccountingService, private readonly audit: AuditService) {}

  private async situation(trx: TenantTrx, year: number) {
    const start = `${year}-01-01`, end = `${year}-12-31`;
    const closed = !!(await trx.selectFrom('fiscal_year_closing').select('year').where('year', '=', year).executeTakeFirst());
    const history = await trx.selectFrom('income_tax_computation as c').leftJoin('journal_entry as e', 'e.id', 'c.entry_id').leftJoin('user_account as u', 'u.id', 'c.created_by')
      .select(['c.id', 'c.data', 'c.tax_due as taxDue', 'c.created_at as createdAt', 'c.cancelled_at as cancelledAt', 'e.number as entryNumber', 'u.full_name as createdBy'])
      .where('c.year', '=', year).orderBy('c.created_at', 'desc').execute();
    const active = history.find((h) => !h.cancelledAt) ?? null;
    // Mouvements de l'exercice, hors clôture et hors écriture d'impôt de ce module
    const r = await trx.selectFrom('journal_line as l').innerJoin('journal_entry as e', (j) => j.onRef('e.id', '=', 'l.entry_id').onRef('e.company_id', '=', 'l.company_id'))
      .where('e.status', '=', 'posted').where('e.date', '>=', start).where('e.date', '<=', end).where('e.source_type', 'not in', ['year_closing', 'income_tax'])
      // ni l'écriture d'impôt ni sa contre-passation (sinon son 441 compterait comme un acompte)
      .where(({ not, exists, selectFrom }) => not(exists(selectFrom('journal_entry as o').select('o.id').whereRef('o.id', '=', 'e.reversal_of').where('o.source_type', '=', 'income_tax'))))
      .select([
        sql<string>`coalesce(sum(l.credit - l.debit) FILTER (WHERE l.account_code ~ '^[678]' AND l.account_code !~ '^89'), 0)`.as('result'),
        sql<string>`coalesce(sum(l.debit - l.credit) FILTER (WHERE l.account_code ~ '^89'), 0)`.as('otherTax'),
        sql<string>`coalesce(sum(l.credit - l.debit) FILTER (WHERE l.account_code ~ '^70'), 0)`.as('revenue'),
        sql<string>`coalesce(sum(l.credit - l.debit) FILTER (WHERE l.account_code ~ '^443'), 0)`.as('vat'),
        sql<string>`coalesce(sum(l.debit) FILTER (WHERE l.account_code ~ '^441'), 0)`.as('paid'),
      ]).executeTakeFirstOrThrow();
    const resultBeforeTax = round(Number(r.result));
    const revenue = round(Number(r.revenue));
    const vat = round(Math.max(0, Number(r.vat)));
    const firstYear = !(await trx.selectFrom('journal_entry').select('id').where('status', '=', 'posted').where('date', '<', start).where('source_type', '!=', 'treasury_opening').executeTakeFirst());
    return {
      year, closed, resultBeforeTax, otherTax: round(Number(r.otherTax)), revenue, vat, revenueTtc: round(revenue + vat), installmentsPaid: round(Number(r.paid)),
      firstYear, defaults: TAX_DEFAULTS,
      active: active ? { ...active, taxDue: Number(active.taxDue) } : null,
      history: history.map((h) => ({ ...h, taxDue: Number(h.taxDue) })),
    };
  }

  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get(':year')
  get(@Tenant() t: TenantInfo, @Param('year') year: string) {
    const y = parse(yearSchema, year);
    return this.db.tenant(t.ctx, (trx) => this.situation(trx, y));
  }

  @Permission('accounting.close') @HttpCode(200)
  @Post(':year')
  compute(@Tenant() t: TenantInfo, @Param('year') year: string, @Body() body: unknown) {
    const y = parse(yearSchema, year);
    const input = parse(InputSchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      const s = await this.situation(trx, y);
      if (s.closed) throw conflict(`L'exercice ${y} est clôturé : son impôt ne peut plus être comptabilisé.`, 'year_closed');
      if (s.active) throw conflict(`L'impôt ${y} est déjà comptabilisé (écriture ${s.active.entryNumber ?? ''}) : annulez ce calcul pour en passer un autre.`, 'already_computed');
      if (`${y}-12-31` >= new Date().toISOString().slice(0, 10)) throw badRequest(`L'exercice ${y} n'est pas terminé : l'impôt se calcule après le 31/12/${y}.`, undefined, 'year_not_ended');
      const co = await trx.selectFrom('company').select('accounting_locked_until').where('id', '=', t.companyId).executeTakeFirstOrThrow();
      if (co.accounting_locked_until && `${y}-12-31` <= co.accounting_locked_until) throw badRequest(`La période est clôturée jusqu'au ${co.accounting_locked_until.split('-').reverse().join('/')} : l'écriture du 31/12/${y} ne peut pas être passée.`, undefined, 'period_locked');
      const c = computeIncomeTax(s.resultBeforeTax, input);
      const data = { ...input, resultBeforeTax: s.resultBeforeTax, revenue: s.revenue, installmentsPaid: s.installmentsPaid, ...c, balance: round(c.taxDue - s.installmentsPaid) };

      const row = await trx.insertInto('income_tax_computation').values({ company_id: t.companyId, year: y, data: JSON.stringify(data), tax_due: c.taxDue, created_by: t.ctx.userId })
        .returning('id').executeTakeFirstOrThrow();
      let entryId: string | null = null;
      if (c.taxDue > 0) {
        const charge = c.kind === 'is' ? '891000' : '895000';
        const label = c.kind === 'is' ? `Impôt sur les bénéfices ${y}` : `Impôt minimum forfaitaire ${y}`;
        const lines: LineInput[] = [{ account: charge, label, debit: c.taxDue }, { account: '441000', label, credit: c.taxDue }];
        const known = (await trx.selectFrom('ledger_account').select('code').where('code', 'in', [charge, '441000']).execute()).map((x) => x.code);
        const missing = [charge, '441000'].filter((x) => !known.includes(x));
        if (missing.length) await trx.insertInto('ledger_account').values(missing.map((code) => ({ company_id: t.companyId, code, name: ACCOUNTS[code] }))).execute();
        const entry = await this.accounting.postEntry(trx, t, { journal: 'OD', date: `${y}-12-31`, label, reference: `IMPOT-${y}`, sourceType: 'income_tax', sourceId: row.id, lines });
        entryId = entry.id;
        await trx.updateTable('income_tax_computation').set({ entry_id: entryId }).where('id', '=', row.id).execute();
      }
      await this.audit.tenant(trx, t.ctx, { action: 'accounting.income_tax_computed', entityType: 'income_tax_computation', entityId: row.id, data: { year: y, kind: c.kind, taxDue: c.taxDue, incomeTax: c.incomeTax, imf: c.imf } });
      return this.situation(trx, y);
    });
  }

  /** Annule le calcul actif : son écriture est contre-passée (refusé une fois l'exercice clôturé). */
  @Permission('accounting.close') @HttpCode(200)
  @Post(':year/cancel')
  cancel(@Tenant() t: TenantInfo, @Param('year') year: string) {
    const y = parse(yearSchema, year);
    return this.db.tenant(t.ctx, async (trx) => {
      if (await trx.selectFrom('fiscal_year_closing').select('year').where('year', '=', y).executeTakeFirst()) throw conflict(`L'exercice ${y} est clôturé : son impôt ne peut plus être annulé.`, 'year_closed');
      const a = await trx.selectFrom('income_tax_computation').select(['id', 'entry_id']).where('year', '=', y).where('cancelled_at', 'is', null).executeTakeFirst();
      if (!a) throw conflict(`Aucun calcul d'impôt actif pour l'exercice ${y}.`, 'not_computed');
      if (a.entry_id) await this.accounting.reverseSource(trx, t, 'income_tax', a.id, `annulation du calcul de l'impôt ${y}`);
      await trx.updateTable('income_tax_computation').set({ cancelled_at: new Date(), cancelled_by: t.ctx.userId }).where('id', '=', a.id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'accounting.income_tax_cancelled', entityType: 'income_tax_computation', entityId: a.id, data: { year: y } });
      return this.situation(trx, y);
    });
  }
}
