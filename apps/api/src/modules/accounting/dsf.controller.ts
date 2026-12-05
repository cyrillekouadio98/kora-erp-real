import { Controller, Get, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { sql } from 'kysely';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { RequireFeature } from '../../common/features';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import { Balances, balanceSheet, fixedAssetNotes, incomeStatement, Movement } from './dsf';

const round = (n: number) => Math.round(n * 100) / 100;

/**
 * Aide à la déclaration statistique et fiscale (DSF) : fiche d'identification, bilan, compte de résultat aux références de la
 * liasse SYSCOHADA révisé (système normal), note sur l'actif immobilisé et contrôles de cohérence, pour un exercice civil.
 * Les montants sont ceux des écritures validées ; le tableau des flux de trésorerie reste dans son onglet.
 */
@ApiTags('Comptabilité')
@Controller('company/accounting/dsf')
@RequireFeature('dsf_help')
export class DsfController {
  constructor(private readonly db: DatabaseService) {}

  /**
   * Par compte : solde de clôture N, solde d'ouverture N (= clôture N-1, à-nouveaux du 01/01 compris), mouvements de gestion
   * de N et de N-1 (hors écriture de clôture), mouvements débit et crédit de N hors à-nouveaux.
   */
  private async figures(trx: TenantTrx, year: number) {
    const start = `${year}-01-01`, end = `${year}-12-31`, pStart = `${year - 1}-01-01`, pEnd = `${year - 1}-12-31`;
    const opening = sql<boolean>`(e.date < ${start} OR (e.journal_code = 'AN' AND e.date = ${start}))`;
    const inYear = sql<boolean>`(e.date BETWEEN ${start} AND ${end} AND NOT (e.journal_code = 'AN' AND e.date = ${start}))`;
    const rows = await trx.selectFrom('journal_line as l').innerJoin('journal_entry as e', (j) => j.onRef('e.id', '=', 'l.entry_id').onRef('e.company_id', '=', 'l.company_id'))
      .where('e.status', '=', 'posted').where('e.date', '<=', end)
      .select([
        'l.account_code as account',
        sql<string>`sum(l.debit - l.credit)`.as('closing'),
        sql<string>`sum(l.debit - l.credit) FILTER (WHERE ${opening})`.as('opening'),
        sql<string>`sum(l.debit) FILTER (WHERE ${inYear})`.as('debit'),
        sql<string>`sum(l.credit) FILTER (WHERE ${inYear})`.as('credit'),
        sql<string>`sum(l.debit - l.credit) FILTER (WHERE e.date BETWEEN ${start} AND ${end} AND e.source_type <> 'year_closing')`.as('pl'),
        sql<string>`sum(l.debit - l.credit) FILTER (WHERE e.date BETWEEN ${pStart} AND ${pEnd} AND e.source_type <> 'year_closing')`.as('plPrev'),
      ]).groupBy('l.account_code').execute();
    const map = (k: 'closing' | 'opening' | 'pl' | 'plPrev'): Balances => new Map(rows.map((r) => [r.account, round(Number(r[k] ?? 0))]));
    const mv = new Map<string, Movement>(rows.map((r) => [r.account, { opening: round(Number(r.opening ?? 0)), debit: round(Number(r.debit ?? 0)), credit: round(Number(r.credit ?? 0)) }]));
    return { closing: map('closing'), opening: map('opening'), pl: map('pl'), plPrev: map('plPrev'), mv };
  }

  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get()
  dsf(@Tenant() t: TenantInfo, @Query() query: unknown) {
    const { year } = parse(z.object({ year: z.coerce.number().int().min(2000).max(2100) }), query);
    return this.db.tenant(t.ctx, async (trx) => {
      const start = `${year}-01-01`, end = `${year}-12-31`;
      const fig = await this.figures(trx, year);
      const sheet = balanceSheet(fig.closing, fig.opening);
      const income = incomeStatement(fig.pl, fig.plPrev);
      const notes = fixedAssetNotes(fig.mv);

      const co = await trx.selectFrom('company').select(['name', 'legal_form', 'rccm', 'tax_id', 'tax_regime', 'address', 'city', 'phone', 'email', 'activity', 'cnps_employer_number', 'accounting_locked_until', 'currency']).where('id', '=', t.companyId).executeTakeFirstOrThrow();
      const staff = await trx.selectFrom('employee').select(sql<number>`count(*)::int`.as('n')).where('hire_date', '<=', end)
        .where((eb) => eb.or([eb('end_date', 'is', null), eb('end_date', '>=', end)])).executeTakeFirst();
      const closing = await trx.selectFrom('journal_entry').select(['number', 'date']).where('source_type', '=', 'year_closing').where('date', '=', end).where('status', '=', 'posted').where('reversed_by', 'is', null).executeTakeFirst();
      const drafts = await trx.selectFrom('journal_entry').select(sql<number>`count(*)::int`.as('n')).where('status', '=', 'draft').where('date', '>=', start).where('date', '<=', end).executeTakeFirstOrThrow();

      const ref = (rows: { ref: string; net: number }[], r: string) => rows.find((x) => x.ref === r)?.net ?? 0;
      const totalAssets = ref(sheet.assets, 'BZ'), totalLiabilities = ref(sheet.liabilities, 'DZ');
      const suspense = [...fig.closing].filter(([c, v]) => v && c.startsWith('47') && !c.startsWith('476') && !c.startsWith('477') && !c.startsWith('478') && !c.startsWith('479'));
      const fmt = (n: number) => n.toLocaleString('fr-FR');
      const checks = [
        { key: 'balanced', label: 'Bilan équilibré (BZ = DZ)', ok: totalAssets === totalLiabilities, detail: totalAssets === totalLiabilities ? `${fmt(totalAssets)}` : `Actif ${fmt(totalAssets)} · passif ${fmt(totalLiabilities)}` },
        { key: 'result', label: 'Résultat du bilan = résultat du compte de résultat (CJ = XI)', ok: ref(sheet.liabilities, 'CJ') === income.result, detail: `CJ ${fmt(ref(sheet.liabilities, 'CJ'))} · XI ${fmt(income.result)}` },
        { key: 'drafts', label: "Aucune écriture en brouillon sur l'exercice", ok: drafts.n === 0, detail: drafts.n ? `${drafts.n} brouillon(s) non repris` : '' },
        { key: 'suspense', label: "Comptes d'attente (47) soldés", ok: !suspense.length, detail: suspense.map(([c, v]) => `${c} : ${fmt(v)}`).join(' · ') },
        { key: 'mapped', label: 'Tous les comptes sont repris dans une rubrique', ok: !sheet.unmapped.length && !income.unmapped.length,
          detail: [...sheet.unmapped, ...income.unmapped].map((u) => `${u.account} (${fmt(u.balance)})`).join(' · ') },
        { key: 'closed', label: "Exercice clôturé dans Kora", ok: !!closing, warning: true, detail: closing ? `Écriture ${closing.number}` : "Le résultat est calculé ; il sera porté au 13 par la clôture de l'exercice." },
        { key: 'locked', label: 'Période verrouillée au 31/12', ok: !!co.accounting_locked_until && co.accounting_locked_until >= end, warning: true, detail: co.accounting_locked_until ? `Clôturée jusqu'au ${co.accounting_locked_until.split('-').reverse().join('/')}` : 'Aucune période verrouillée' },
      ];

      return {
        year, from: start, to: end, currency: co.currency,
        identification: {
          name: co.name, legalForm: co.legal_form, taxId: co.tax_id, rccm: co.rccm, taxRegime: co.tax_regime, cnpsNumber: co.cnps_employer_number ?? null,
          address: [co.address, co.city].filter(Boolean).join(', ') || null, phone: co.phone, email: co.email, activity: co.activity,
          fiscalYear: { start, end, months: 12 }, staff: staff?.n ?? 0, revenue: ref(income.rows, 'XB'), result: income.result,
        },
        assets: sheet.assets, liabilities: sheet.liabilities, income: income.rows, fixedAssets: notes, checks,
      };
    });
  }
}
