import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { sql } from 'kysely';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { badRequest, conflict, notFound } from '../../common/errors';
import { RequireFeature } from '../../common/features';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import { AuditService } from '../audit/audit.service';
import { isoDate } from '../sales/sales.controller';
import { AccountingService, LineInput } from './accounting.service';

const round = (n: number) => Math.round(n * 100) / 100;
const Period = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'Mois attendu : AAAA-MM' });
const Kind = z.enum(['vat', 'payroll_tax']);
type Kind = z.infer<typeof Kind>;
/** Jour d'échéance indicatif du mois suivant ; il dépend du centre des impôts et de l'activité, à vérifier. */
const DUE_DAY = 15;
const VAT_DUE = '444100', VAT_CREDIT = '444900';

const bounds = (period: string) => {
  const [y, m] = period.split('-').map(Number);
  const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const due = new Date(Date.UTC(y, m, DUE_DAY)).toISOString().slice(0, 10);
  return { from: `${period}-01`, to: end, due };
};

/**
 * Déclarations fiscales mensuelles (Côte d'Ivoire, régime du réel) :
 * - TVA : chiffre d'affaires par taux (bases déduites de la TVA facturée), TVA brute (4431), TVA déductible (445),
 *   crédit du mois précédent (4449), TVA nette due ou crédit à reporter ; l'établissement passe l'écriture de liquidation
 *   qui solde les comptes du mois vers 4441 (TVA due) ou 4449 (crédit de TVA à reporter) ;
 * - ITS et taxes sur salaires : repris des bulletins des paies validées du mois, rapprochés du compte 447.
 * Les montants sont une aide à la déclaration : ils se vérifient avant le dépôt sur e-impôts.
 */
@ApiTags('Comptabilité')
@Controller('company/accounting/tax-returns')
@RequireFeature('tax_returns')
export class TaxReturnsController {
  constructor(private readonly db: DatabaseService, private readonly accounting: AccountingService, private readonly audit: AuditService) {}

  /** Calendrier de l'année : chaque mois, l'état des deux déclarations. */
  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get()
  year(@Tenant() t: TenantInfo, @Query() query: unknown) {
    const { year } = parse(z.object({ year: z.coerce.number().int().min(2000).max(2100) }), query);
    return this.db.tenant(t.ctx, async (trx) => {
      const returns = await trx.selectFrom('tax_return').select(['kind', 'period', 'amount', 'credit', 'reference', 'filed_on as filedOn'])
        .where('period', 'like', `${year}-%`).execute();
      const company = await trx.selectFrom('company').select(['tax_id', 'tax_regime', 'created_at']).where('id', '=', t.companyId).executeTakeFirstOrThrow();
      // Début de l'activité suivie : première écriture validée, ou création de l'entreprise si elle est antérieure.
      const first = await trx.selectFrom('journal_entry').select(sql<string | null>`min(date)::text`.as('d')).where('status', '=', 'posted').executeTakeFirstOrThrow();
      const created = new Date(company.created_at).toISOString().slice(0, 7);
      const start = first.d && first.d.slice(0, 7) < created ? first.d.slice(0, 7) : created;
      const today = new Date().toISOString().slice(0, 10);
      const months = Array.from({ length: 12 }, (_, i) => {
        const period = `${year}-${String(i + 1).padStart(2, '0')}`, b = bounds(period);
        const of = (k: Kind) => {
          const r = returns.find((x) => x.kind === k && x.period === period);
          const status = r?.filedOn ? 'filed' : r ? 'prepared' : period < start ? 'before' : b.to < today ? 'todo' : 'upcoming';
          return { status, amount: r ? Number(r.amount) : null, credit: r ? Number(r.credit) : null, reference: r?.reference ?? null, filedOn: r?.filedOn ?? null, late: !r?.filedOn && period >= start && b.due < today };
        };
        return { period, due: b.due, vat: of('vat'), payroll: of('payroll_tax') };
      });
      return { year, taxId: company.tax_id, taxRegime: company.tax_regime, dueDay: DUE_DAY, start, months };
    });
  }

  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get(':period/:kind')
  get(@Tenant() t: TenantInfo, @Param('period') period: string, @Param('kind') kind: string) {
    const p = parse(Period, period), k = parse(Kind, kind);
    return this.db.tenant(t.ctx, async (trx) => {
      const saved = await this.saved(trx, k, p);
      const live = k === 'vat' ? await this.vat(trx, p) : await this.payroll(trx, p);
      let entry: { id: string; number: string | null } | null = null;
      if (saved?.entry_id) entry = (await trx.selectFrom('journal_entry').select(['id', 'number']).where('id', '=', saved.entry_id).executeTakeFirst()) ?? null;
      return {
        period: p, kind: k, ...bounds(p), live,
        saved: saved ? { amount: Number(saved.amount), credit: Number(saved.credit), details: saved.details, reference: saved.reference, filedOn: saved.filed_on, createdAt: saved.created_at, entry } : null,
        // Écart entre les montants établis et la comptabilité d'aujourd'hui (pièce saisie après coup, paie revalidée…).
        changed: saved ? Number(saved.amount) !== live.amount || Number(saved.credit) !== live.credit : false,
      };
    });
  }

  /** Établit la déclaration : fige les montants ; pour la TVA, passe l'écriture de liquidation au dernier jour du mois. */
  @Permission('accounting.validate')
  @Post(':period/:kind')
  prepare(@Tenant() t: TenantInfo, @Param('period') period: string, @Param('kind') kind: string) {
    const p = parse(Period, period), k = parse(Kind, kind);
    return this.db.tenant(t.ctx, async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`tax_return:${t.companyId}:${k}`}))`.execute(trx);
      if (await this.saved(trx, k, p)) throw conflict('Cette déclaration est déjà établie : annulez-la pour la refaire.', 'return_exists');
      const b = bounds(p);
      if (b.to >= new Date().toISOString().slice(0, 10)) throw badRequest('Le mois n’est pas terminé : la déclaration s’établit après sa fin.', undefined, 'period_open');
      const live = k === 'vat' ? await this.vat(trx, p) : await this.payroll(trx, p);
      if (k === 'vat') {
        // Mois suivant déjà liquidé : son crédit antérieur ne tiendrait plus compte de celui-ci.
        const later = await trx.selectFrom('tax_return').select('period').where('kind', '=', 'vat').where('period', '>', p).orderBy('period').executeTakeFirst();
        if (later) throw conflict(`La TVA de ${later.period} est déjà établie : annulez-la d'abord, les déclarations se suivent.`, 'later_return');
      }
      const r = await trx.insertInto('tax_return').values({ company_id: t.companyId, kind: k, period: p, amount: live.amount, credit: live.credit, details: JSON.stringify(live), created_by: t.ctx.userId })
        .returning('id').executeTakeFirstOrThrow();
      if (k === 'vat' && 'collected' in live) {
        const lines: LineInput[] = [];
        const label = `Liquidation de la TVA de ${p}`;
        for (const a of live.collectedAccounts) lines.push({ account: a.account, label, ...(a.amount > 0 ? { debit: a.amount } : { credit: -a.amount }) });
        for (const a of live.deductible) lines.push({ account: a.account, label, ...(a.amount > 0 ? { credit: a.amount } : { debit: -a.amount }) });
        const delta = round(live.credit - live.priorCredit);
        if (delta) lines.push({ account: VAT_CREDIT, label: delta > 0 ? `${label} — crédit à reporter` : `${label} — imputation du crédit antérieur`, ...(delta > 0 ? { debit: delta } : { credit: -delta }) });
        if (live.amount) lines.push({ account: VAT_DUE, label: `${label} — TVA due`, credit: live.amount });
        if (lines.length >= 2) {
          const e = await this.accounting.postEntry(trx, t, { journal: 'OD', date: b.to, label, reference: `TVA ${p}`, sourceType: 'tax_return', sourceId: r.id, lines });
          await trx.updateTable('tax_return').set({ entry_id: e.id }).where('id', '=', r.id).execute();
        }
      }
      await this.audit.tenant(trx, t.ctx, { action: 'tax_return.prepared', entityType: 'tax_return', entityId: r.id, data: { kind: k, period: p, amount: live.amount, credit: live.credit } });
      return { ok: true, id: r.id, amount: live.amount, credit: live.credit };
    });
  }

  /** Dépôt : référence de la déclaration sur e-impôts et date ; filedOn null le retire. */
  @Permission('accounting.validate')
  @Patch(':period/:kind')
  file(@Tenant() t: TenantInfo, @Param('period') period: string, @Param('kind') kind: string, @Body() body: unknown) {
    const p = parse(Period, period), k = parse(Kind, kind);
    const b = parse(z.object({ filedOn: isoDate.nullable(), reference: z.string().trim().max(60).transform((v) => v || null).nullable().optional() }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      const r = await this.saved(trx, k, p);
      if (!r) throw notFound('Déclaration');
      if (b.filedOn && b.filedOn < bounds(p).to) throw badRequest('La date de dépôt précède la fin du mois déclaré.', undefined, 'bad_date');
      await trx.updateTable('tax_return').set({ filed_on: b.filedOn, ...(b.reference !== undefined ? { reference: b.reference } : {}) }).where('id', '=', r.id).execute();
      await this.audit.tenant(trx, t.ctx, { action: b.filedOn ? 'tax_return.filed' : 'tax_return.unfiled', entityType: 'tax_return', entityId: r.id, data: { kind: k, period: p, filedOn: b.filedOn, reference: b.reference } });
      return { ok: true };
    });
  }

  /** Annule une déclaration établie et non déposée ; l'écriture de liquidation est contre-passée à sa date. */
  @Permission('accounting.validate')
  @Delete(':period/:kind')
  cancel(@Tenant() t: TenantInfo, @Param('period') period: string, @Param('kind') kind: string) {
    const p = parse(Period, period), k = parse(Kind, kind);
    return this.db.tenant(t.ctx, async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`tax_return:${t.companyId}:${k}`}))`.execute(trx);
      const r = await this.saved(trx, k, p);
      if (!r) throw notFound('Déclaration');
      if (r.filed_on) throw conflict('Cette déclaration est marquée déposée : retirez d’abord la date de dépôt.', 'return_filed');
      if (k === 'vat') {
        const later = await trx.selectFrom('tax_return').select('period').where('kind', '=', 'vat').where('period', '>', p).orderBy('period').executeTakeFirst();
        if (later) throw conflict(`La TVA de ${later.period} est établie après celle-ci : annulez-la d'abord.`, 'later_return');
      }
      if (r.entry_id) {
        const e = await trx.selectFrom('journal_entry').select(['id', 'journal_code', 'number', 'date', 'reversed_by']).where('id', '=', r.entry_id).forUpdate().executeTakeFirstOrThrow();
        if (!e.reversed_by) await this.accounting.reverseAtOwnDate(trx, t, e, `annulation de la déclaration de TVA de ${p}`);
      }
      await trx.deleteFrom('tax_return').where('id', '=', r.id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'tax_return.cancelled', entityType: 'tax_return', entityId: r.id, data: { kind: k, period: p } });
      return { ok: true };
    });
  }

  // ------------------------------------------------------------------ calculs
  private saved(trx: TenantTrx, kind: Kind, period: string) {
    return trx.selectFrom('tax_return').selectAll().where('kind', '=', kind).where('period', '=', period).executeTakeFirst();
  }

  /** Lignes des écritures validées. */
  private lines(trx: TenantTrx) {
    return trx.selectFrom('journal_line as l').innerJoin('journal_entry as e', (j) => j.onRef('e.id', '=', 'l.entry_id').onRef('e.company_id', '=', 'l.company_id'))
      .where('e.status', '=', 'posted');
  }

  private async vat(trx: TenantTrx, period: string) {
    const { from, to } = bounds(period);
    const rows = await this.lines(trx).where('e.date', '>=', from).where('e.date', '<=', to).where('e.source_type', 'not in', ['tax_return', 'year_closing'])
      // Les contre-passations des liquidations annulées s'annulent avec elles : hors calcul aussi.
      .where((eb) => eb.not(eb.exists(eb.selectFrom('journal_entry as o').select('o.id').whereRef('o.id', '=', 'e.reversal_of').whereRef('o.company_id', '=', 'e.company_id').where('o.source_type', '=', 'tax_return'))))
      .where((eb) => eb.or([eb('l.account_code', 'like', '4431%'), eb('l.account_code', 'like', '445%'), eb('l.account_code', 'like', '70%')]))
      .select(['l.account_code as account', 'l.label', 'l.debit', 'l.credit']).execute();
    const per = (prefix: string, sign: 1 | -1) => {
      const m = new Map<string, number>();
      for (const r of rows.filter((x) => x.account.startsWith(prefix))) m.set(r.account, round((m.get(r.account) ?? 0) + sign * (Number(r.credit) - Number(r.debit))));
      return [...m].filter(([, v]) => v).map(([account, amount]) => ({ account, amount })).sort((a, b) => a.account.localeCompare(b.account));
    };
    const collectedAccounts = per('4431', 1);
    const collected = round(collectedAccounts.reduce((s, a) => s + a.amount, 0));
    const deductibleRaw = per('445', -1);
    const names = deductibleRaw.length ? await trx.selectFrom('ledger_account').select(['code', 'name']).where('code', 'in', deductibleRaw.map((d) => d.account)).execute() : [];
    const deductible = deductibleRaw.map((d) => ({ ...d, name: names.find((n) => n.code === d.account)?.name ?? d.account }));
    const deductibleTotal = round(deductible.reduce((s, a) => s + a.amount, 0));
    const revenue = round(rows.filter((r) => r.account.startsWith('70')).reduce((s, r) => s + Number(r.credit) - Number(r.debit), 0));

    // Bases par taux : la TVA facturée porte son taux dans le libellé (« TVA facturée 18 % — … »).
    const byRate = new Map<string, number>();
    for (const r of rows.filter((x) => x.account.startsWith('4431'))) {
      const rate = /(\d+(?:[.,]\d+)?) ?%/.exec(r.label)?.[1]?.replace(',', '.') ?? '?';
      byRate.set(rate, round((byRate.get(rate) ?? 0) + Number(r.credit) - Number(r.debit)));
    }
    const rates = [...byRate].filter(([, v]) => v).map(([rate, vat]) => ({ rate: rate === '?' ? null : Number(rate), vat, base: rate === '?' || !Number(rate) ? null : Math.round((vat * 100) / Number(rate)) }))
      .sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1));
    const taxedBase = rates.reduce((s, r) => s + (r.base ?? 0), 0);

    // Crédit de TVA du mois précédent : solde débiteur de 4449 à la fin du mois précédent.
    const prior = await this.lines(trx).where('e.date', '<', from).where('l.account_code', 'like', '4449%')
      .select(sql<string>`coalesce(sum(l.debit - l.credit), 0)`.as('v')).executeTakeFirstOrThrow();
    const priorCredit = round(Math.max(0, Number(prior.v)));
    const net = round(collected - deductibleTotal - priorCredit);

    // Points d'attention : brouillons du mois touchant la TVA, comptes de TVA de mois antérieurs non liquidés.
    const drafts = await trx.selectFrom('journal_entry as e').select(sql<number>`count(DISTINCT e.id)::int`.as('n'))
      .innerJoin('journal_line as l', (j) => j.onRef('l.entry_id', '=', 'e.id').onRef('l.company_id', '=', 'e.company_id'))
      .where('e.status', '=', 'draft').where('e.date', '>=', from).where('e.date', '<=', to)
      .where((eb) => eb.or([eb('l.account_code', 'like', '4431%'), eb('l.account_code', 'like', '445%')])).executeTakeFirstOrThrow();
    const before = await this.lines(trx).where('e.date', '<', from).where('e.source_type', '!=', 'year_closing')
      .where((eb) => eb.or([eb('l.account_code', 'like', '4431%'), eb('l.account_code', 'like', '445%')]))
      .select(sql<string>`coalesce(sum(l.credit - l.debit) FILTER (WHERE l.account_code LIKE '4431%'), 0)`.as('c'))
      .select(sql<string>`coalesce(sum(l.debit - l.credit) FILTER (WHERE l.account_code LIKE '445%'), 0)`.as('d')).executeTakeFirstOrThrow();
    const warnings = [
      ...(drafts.n ? [`${drafts.n} écriture(s) en brouillon du mois portent de la TVA : elles ne sont pas comptées tant qu'elles ne sont pas validées.`] : []),
      ...(round(Number(before.c)) || round(Number(before.d)) ? [`Les comptes de TVA gardent un solde des mois précédents (TVA facturée ${round(Number(before.c)).toLocaleString('fr-FR')}, récupérable ${round(Number(before.d)).toLocaleString('fr-FR')}) : établissez d'abord les déclarations antérieures ou soldez ces comptes.`] : []),
      ...(byRate.has('?') ? ['Une partie de la TVA facturée n’indique pas son taux : sa base n’est pas calculée.'] : []),
    ];
    return {
      revenue, rates, untaxed: round(Math.max(0, revenue - taxedBase)), collected, collectedAccounts, deductible, deductibleTotal, priorCredit,
      amount: Math.max(0, net), credit: Math.max(0, -net), warnings,
    };
  }

  private async payroll(trx: TenantTrx, period: string) {
    const { from, to } = bounds(period);
    const run = await trx.selectFrom('payroll_run').select(['id', 'status']).where('period', '=', period).executeTakeFirst();
    const slips = run?.status === 'validated' ? await trx.selectFrom('payslip').select(['totals', 'taxable']).where('run_id', '=', run.id).execute() : [];
    const tot = (k: string) => round(slips.reduce((s, p) => s + Number((p.totals as any)[k] ?? 0), 0));
    const lines = [
      { code: 'ITS', label: 'Impôt sur les traitements et salaires (retenu)', amount: tot('its') },
      { code: 'CE', label: 'Contribution employeur sur salaires', amount: tot('employerTax') },
      { code: 'TA', label: "Taxe d'apprentissage", amount: tot('apprenticeship') },
      { code: 'FPC', label: 'Taxe additionnelle à la formation professionnelle continue', amount: tot('training') },
    ];
    const amount = round(lines.reduce((s, l) => s + l.amount, 0));
    const ledger = await this.lines(trx).where('e.date', '>=', from).where('e.date', '<=', to).where('l.account_code', 'like', '447%')
      .select(sql<string>`coalesce(sum(l.credit - l.debit) FILTER (WHERE l.credit > 0), 0)`.as('v')).executeTakeFirstOrThrow();
    const booked = round(Number(ledger.v));
    const warnings = [
      ...(!run ? [`Aucune paie pour ${period} : ITS et taxes sur salaires à zéro.`] : run.status !== 'validated' ? [`La paie de ${period} n'est pas validée : elle n'est pas comptée.`] : []),
      ...(booked !== amount ? [`Le compte 447 a été crédité de ${booked.toLocaleString('fr-FR')} sur le mois, pour ${amount.toLocaleString('fr-FR')} calculés sur les bulletins : vérifiez les écritures du compte 447.`] : []),
    ];
    return { employees: slips.length, taxable: round(slips.reduce((s, p) => s + Number(p.taxable), 0)), lines, amount, credit: 0, booked, warnings };
  }
}
