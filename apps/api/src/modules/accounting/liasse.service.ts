import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { TenantInfo } from '../../common/request-context';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import { AuditService } from '../audit/audit.service';
import { LINES as CASH_FLOW_LINES, CashFlowService } from './cash-flow.service';
import { Balances, balanceSheet, fixedAssetNotes, incomeStatement, Movement } from './dsf';
import { cashJournal, smtEligibility, smtStatements } from './smt';
import { compareNotes, emptyContent, isFilled, MANUAL_NOTES, ManualContent, movementNotes, synthesis } from './liasse-notes';

const round = (n: number) => Math.round(n * 100) / 100;
export const DSF_FEATURE = 'dsf_help';
const noteOrder = (k: string) => parseInt(k, 10) * 10 + (k.match(/[A-Z]$/) ? k.charCodeAt(k.length - 1) - 64 : 0);

/**
 * Liasse fiscale SYSCOHADA révisé (système normal) d'un exercice civil : fiche d'identification, bilan, compte de résultat,
 * tableau des flux de trésorerie, notes annexes calculables, fiche de synthèse, résultats des cinq derniers exercices et
 * contrôles. Calculée depuis les écritures validées ; archivée (figée) à la clôture de l'exercice.
 */
@Injectable()
export class LiasseService {
  constructor(private readonly db: DatabaseService, private readonly cashFlow: CashFlowService, private readonly audit: AuditService) {}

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

  /** Note 31 : chiffres caractéristiques des cinq derniers exercices (ceux qui ont une activité). */
  private async history(trx: TenantTrx, year: number) {
    const rows = await trx.selectFrom('journal_line as l').innerJoin('journal_entry as e', (j) => j.onRef('e.id', '=', 'l.entry_id').onRef('e.company_id', '=', 'l.company_id'))
      .where('e.status', '=', 'posted').where('e.source_type', '<>', 'year_closing').where('e.date', '>=', `${year - 4}-01-01`).where('e.date', '<=', `${year}-12-31`)
      .select([
        sql<number>`extract(year from e.date)::int`.as('y'),
        sql<string>`sum(l.credit - l.debit) FILTER (WHERE l.account_code LIKE '70%')`.as('revenue'),
        sql<string>`sum(l.credit - l.debit) FILTER (WHERE l.account_code ~ '^[678]')`.as('result'),
        sql<string>`sum(l.debit - l.credit) FILTER (WHERE l.account_code LIKE '89%')`.as('tax'),
        sql<string>`sum(l.debit - l.credit) FILTER (WHERE l.account_code LIKE '66%')`.as('staffCosts'),
      ]).groupBy(sql`1`).execute();
    const out = [];
    for (let y = year - 4; y <= year; y++) {
      const r = rows.find((x) => Number(x.y) === y);
      if (!r || (!Number(r.revenue) && !Number(r.result))) continue;
      const capital = await trx.selectFrom('journal_line as l').innerJoin('journal_entry as e', (j) => j.onRef('e.id', '=', 'l.entry_id').onRef('e.company_id', '=', 'l.company_id'))
        .where('e.status', '=', 'posted').where('e.date', '<=', `${y}-12-31`).where('l.account_code', '~', '^10[1-4]')
        .select(sql<string>`sum(l.credit - l.debit)`.as('v')).executeTakeFirst();
      const staff = await trx.selectFrom('employee').select(sql<number>`count(*)::int`.as('n')).where('hire_date', '<=', `${y}-12-31`)
        .where((eb) => eb.or([eb('end_date', 'is', null), eb('end_date', '>=', `${y}-12-31`)])).executeTakeFirst();
      const result = round(Number(r.result ?? 0)), tax = round(Number(r.tax ?? 0));
      const appr = await trx.selectFrom('result_appropriation').select(['data', 'decided_on']).where('year', '=', y).where('cancelled_at', 'is', null).executeTakeFirst();
      const ad = (appr?.data ?? null) as Record<string, number> | null;
      const appropriation = ad ? { decidedOn: appr!.decided_on, dividends: ad.dividends ?? 0, reserves: round((ad.legalReserve ?? 0) + (ad.statutoryReserves ?? 0) + (ad.otherReserves ?? 0)),
        retainedEarnings: round((ad.retainedEarnings ?? 0) - (ad.toDeficit ?? 0)), owner: ad.owner ?? 0 } : null;
      out.push({ appropriation, year: y, capital: round(Number(capital?.v ?? 0)), revenue: round(Number(r.revenue ?? 0)), resultBeforeTax: round(result + tax), tax, netResult: result,
        staffCosts: round(Number(r.staffCosts ?? 0)), staff: staff?.n ?? 0 });
    }
    return out;
  }

  /** Liasse complète de l'exercice, dans une transaction ouverte. */
  async build(trx: TenantTrx, companyId: string, year: number) {
    const start = `${year}-01-01`, end = `${year}-12-31`;
    const fig = await this.figures(trx, year);
    const sheet = balanceSheet(fig.closing, fig.opening);
    const income = incomeStatement(fig.pl, fig.plPrev);
    const fixedAssets = fixedAssetNotes(fig.mv);
    const notes = [...compareNotes(fig), ...movementNotes(fig.mv)].sort((a, b) => noteOrder(a.key) - noteOrder(b.key));
    const cashFlow = { lines: CASH_FLOW_LINES, current: await this.cashFlow.period(trx, start, end), previous: await this.cashFlow.period(trx, `${year - 1}-01-01`, `${year - 1}-12-31`) };

    const co = await trx.selectFrom('company').select(['name', 'legal_form', 'rccm', 'tax_id', 'tax_regime', 'address', 'city', 'phone', 'email', 'activity', 'cnps_employer_number', 'accounting_locked_until', 'currency']).where('id', '=', companyId).executeTakeFirstOrThrow();
    const staff = await trx.selectFrom('employee').select(sql<number>`count(*)::int`.as('n')).where('hire_date', '<=', end)
      .where((eb) => eb.or([eb('end_date', 'is', null), eb('end_date', '>=', end)])).executeTakeFirst();
    const closing = await trx.selectFrom('journal_entry').select(['number', 'date']).where('source_type', '=', 'year_closing').where('date', '=', end).where('status', '=', 'posted').where('reversed_by', 'is', null).executeTakeFirst();
    const drafts = await trx.selectFrom('journal_entry').select(sql<number>`count(*)::int`.as('n')).where('status', '=', 'draft').where('date', '>=', start).where('date', '<=', end).executeTakeFirstOrThrow();

    const ref = (rows: { ref: string; net: number }[], r: string) => rows.find((x) => x.ref === r)?.net ?? 0;
    const totalAssets = ref(sheet.assets, 'BZ'), totalLiabilities = ref(sheet.liabilities, 'DZ');
    const suspense = [...fig.closing].filter(([c, v]) => v && c.startsWith('47') && !c.startsWith('476') && !c.startsWith('477') && !c.startsWith('478') && !c.startsWith('479'));
    const fmt = (n: number) => n.toLocaleString('fr-FR');
    const treasuryOk = cashFlow.current.balanced;
    const manualNotes = await this.manualNotes(trx, year, round(ref(income.rows, 'XI') + ref(income.rows, 'RS')));
    const unfilled = manualNotes.filter((m) => !m.filled);
    const checks = [
      { key: 'balanced', label: 'Bilan équilibré (BZ = DZ)', ok: totalAssets === totalLiabilities, detail: totalAssets === totalLiabilities ? `${fmt(totalAssets)}` : `Actif ${fmt(totalAssets)} · passif ${fmt(totalLiabilities)}` },
      { key: 'result', label: 'Résultat du bilan = résultat du compte de résultat (CJ = XI)', ok: ref(sheet.liabilities, 'CJ') === income.result, detail: `CJ ${fmt(ref(sheet.liabilities, 'CJ'))} · XI ${fmt(income.result)}` },
      { key: 'cashflow', label: 'Tableau des flux : trésorerie de clôture retrouvée (ZH)', ok: treasuryOk, detail: `ZH ${fmt(cashFlow.current.ZH)} · trésorerie au 31/12 ${fmt(cashFlow.current.closingTreasury)}` },
      { key: 'drafts', label: "Aucune écriture en brouillon sur l'exercice", ok: drafts.n === 0, detail: drafts.n ? `${drafts.n} brouillon(s) non repris` : '' },
      { key: 'suspense', label: "Comptes d'attente (47) soldés", ok: !suspense.length, detail: suspense.map(([c, v]) => `${c} : ${fmt(v)}`).join(' · ') },
      { key: 'mapped', label: 'Tous les comptes sont repris dans une rubrique', ok: !sheet.unmapped.length && !income.unmapped.length,
        detail: [...sheet.unmapped, ...income.unmapped].map((u) => `${u.account} (${fmt(u.balance)})`).join(' · ') },
      { key: 'manual', label: 'Notes annexes à saisir complétées', ok: !unfilled.length, warning: true,
        detail: unfilled.length ? `${manualNotes.length - unfilled.length} sur ${manualNotes.length} · à compléter : ${unfilled.map((m) => m.key).join(', ')} (laissez vide une note sans objet)` : `${manualNotes.length} notes complétées` },
      { key: 'closed', label: "Exercice clôturé dans Kora", ok: !!closing, warning: true, detail: closing ? `Écriture ${closing.number}` : "Le résultat est calculé ; il sera porté au 13 par la clôture de l'exercice." },
      { key: 'locked', label: 'Période verrouillée au 31/12', ok: !!co.accounting_locked_until && co.accounting_locked_until >= end, warning: true, detail: co.accounting_locked_until ? `Clôturée jusqu'au ${co.accounting_locked_until.split('-').reverse().join('/')}` : 'Aucune période verrouillée' },
    ];

    // Système minimal de trésorerie : états simplifiés et recettes-dépenses de trésorerie de l'exercice
    const cashLines = await trx.selectFrom('journal_line as l').innerJoin('journal_entry as e', (j) => j.onRef('e.id', '=', 'l.entry_id').onRef('e.company_id', '=', 'l.company_id'))
      .select(['l.entry_id as entry', 'l.account_code as account', 'l.debit', 'l.credit'])
      .where('e.status', '=', 'posted').where('e.date', '>=', start).where('e.date', '<=', end).where('e.journal_code', '!=', 'AN').where('e.source_type', '!=', 'year_closing')
      .where('l.entry_id', 'in', (eb) => eb.selectFrom('journal_line as c').select('c.entry_id').where('c.account_code', 'like', '5%')).execute();
    const pick = (r: string) => ({ ref: r, net: ref(sheet.assets, r) || ref(sheet.liabilities, r), previous: (sheet.assets.find((x) => x.ref === r) ?? sheet.liabilities.find((x) => x.ref === r))?.previous ?? 0 });
    const smtBase = smtStatements(sheet.assets, sheet.liabilities, income.rows);
    const smt = {
      eligibility: smtEligibility(ref(income.rows, 'XB'), co.activity),
      ...smtBase,
      cash: cashJournal(cashLines.map((l) => ({ entry: l.entry, account: l.account, debit: Number(l.debit), credit: Number(l.credit) })), cashFlow.current.ZA, cashFlow.current.closingTreasury),
      debts: [
        { label: 'Clients', ...pick('BI') }, { label: 'Fournisseurs, avances versées et autres créances', net: round(ref(sheet.assets, 'BH') + ref(sheet.assets, 'BJ')), previous: round(pick('BH').previous + pick('BJ').previous) },
        { label: 'Fournisseurs', ...pick('DJ') }, { label: 'Dettes fiscales et sociales', ...pick('DK') },
        { label: 'Autres dettes (clients créditeurs, HAO, divers)', net: round(ref(sheet.liabilities, 'DH') + ref(sheet.liabilities, 'DI') + ref(sheet.liabilities, 'DM')), previous: round(pick('DH').previous + pick('DI').previous + pick('DM').previous) },
      ].map((x) => ({ label: x.label, net: x.net, previous: x.previous })),
    };
    checks.push({ key: 'smt', label: 'SMT : bilan équilibré et résultat identique au système normal', warning: true,
      ok: smtBase.assets.at(-1)!.net === smtBase.liabilities.at(-1)!.net && smtBase.income.result.net === income.result,
      detail: `Actif ${fmt(smtBase.assets.at(-1)!.net)} · passif ${fmt(smtBase.liabilities.at(-1)!.net)} · résultat ${fmt(smtBase.income.result.net)}` } as any);

    return {
      year, from: start, to: end, currency: co.currency, smt,
      identification: {
        name: co.name, legalForm: co.legal_form, taxId: co.tax_id, rccm: co.rccm, taxRegime: co.tax_regime, cnpsNumber: co.cnps_employer_number ?? null,
        address: [co.address, co.city].filter(Boolean).join(', ') || null, phone: co.phone, email: co.email, activity: co.activity,
        fiscalYear: { start, end, months: 12 }, staff: staff?.n ?? 0, revenue: ref(income.rows, 'XB'), result: income.result,
      },
      assets: sheet.assets, liabilities: sheet.liabilities, income: income.rows, fixedAssets, cashFlow, notes,
      synthesis: synthesis(sheet.assets, sheet.liabilities, income.rows), history: await this.history(trx, year),
      manualNotes, checks,
    };
  }

  /**
   * Notes saisies de l'exercice, avec leur définition. Une note jamais enregistrée reçoit une proposition tirée des données
   * de Kora : immobilisations sorties (3D), effectif par catégorie (27B), résultat comptable avant impôt (37).
   */
  async manualNotes(trx: TenantTrx, year: number, resultBeforeTax: number) {
    const end = `${year}-12-31`;
    const saved = await trx.selectFrom('financial_statement_note as n').leftJoin('user_account as u', 'u.id', 'n.updated_by')
      .select(['n.note_key', 'n.content', 'n.updated_at', 'u.full_name']).where('n.year', '=', year).execute();
    const suggestions: Record<string, ManualContent['rows']> = {};
    const disposed = await trx.selectFrom('fixed_asset').select(['id', 'name', 'disposed_on', 'cost', 'prior_depreciation'])
      .where('disposed_on', '>=', `${year}-01-01`).where('disposed_on', '<=', end).orderBy('disposed_on').execute();
    if (disposed.length) {
      const deps = await trx.selectFrom('fixed_asset_depreciation').select(['asset_id', sql<string>`sum(amount)`.as('total')]).where('asset_id', 'in', disposed.map((a) => a.id)).groupBy('asset_id').execute();
      suggestions['3D'] = disposed.map((a) => {
        const dep = round(Number(a.prior_depreciation) + Number(deps.find((d) => d.asset_id === a.id)?.total ?? 0));
        return { label: a.name, date: a.disposed_on, cost: Number(a.cost), depreciation: dep, nbv: round(Number(a.cost) - dep), price: null, gain: null };
      });
    }
    const staff = await trx.selectFrom('employee').select([sql<string>`coalesce(nullif(trim(category), ''), 'Non classé')`.as('category'), sql<number>`count(*)::int`.as('n')])
      .where('hire_date', '<=', end).where((eb) => eb.or([eb('end_date', 'is', null), eb('end_date', '>=', end)])).groupBy(sql`1`).orderBy(sql`1`).execute();
    if (staff.length) suggestions['27B'] = staff.map((s) => ({ label: s.category, national: null, foreign: null, total: s.n, payroll: null, external: null }));
    const tax = await trx.selectFrom('income_tax_computation').select('data').where('year', '=', year).where('cancelled_at', 'is', null).executeTakeFirst();
    const td = tax?.data as Record<string, number> | undefined;
    const taxRows = td ? [td.resultBeforeTax, td.addBacks, td.deductions + td.deficitsUsed, td.fiscalResult, td.incomeTax, td.imf, td.taxDue] : null;
    suggestions['37'] = MANUAL_NOTES.find((d) => d.key === '37')!.rows!.map((l, i) => ({ label: l, amount: taxRows ? taxRows[i] ?? null : i === 0 ? resultBeforeTax : null }));

    return MANUAL_NOTES.map((def) => {
      const s = saved.find((x) => x.note_key === def.key);
      const content: ManualContent = s ? (s.content as ManualContent) : { ...emptyContent(def), ...(suggestions[def.key] ? { rows: suggestions[def.key] } : {}) };
      return { ...def, content, saved: !!s, filled: isFilled(content), updatedAt: s?.updated_at ?? null, updatedBy: s?.full_name ?? null };
    });
  }

  /** Enregistre une note saisie (texte et tableau limités aux champs de sa définition). */
  async saveManualNote(trx: TenantTrx, t: TenantInfo, year: number, key: string, content: ManualContent) {
    const def = MANUAL_NOTES.find((d) => d.key === key)!;
    const texts = Object.fromEntries((def.texts ?? []).map((f) => [f.key, (content.texts?.[f.key] ?? '').trim()]).filter(([, v]) => v));
    const rows = (def.columns ? content.rows ?? [] : []).map((r) => Object.fromEntries(def.columns!.map((c) => {
      const v = r[c.key];
      if (v === null || v === undefined || v === '') return [c.key, null];
      return [c.key, c.type === 'number' ? (Number.isFinite(Number(v)) ? round(Number(v)) : null) : String(v).trim()];
    }))).filter((r) => Object.values(r).some((v) => v !== null && v !== ''));
    const clean = JSON.stringify({ texts, rows });
    await trx.insertInto('financial_statement_note').values({ company_id: t.companyId, year, note_key: key, content: clean, updated_by: t.ctx.userId })
      .onConflict((oc) => oc.columns(['company_id', 'year', 'note_key']).doUpdateSet({ content: clean, updated_by: t.ctx.userId, updated_at: new Date() })).execute();
    await this.audit.tenant(trx, t.ctx, { action: 'accounting.liasse_note_saved', entityType: 'financial_statement_note', entityId: `${year}-${key}`, data: { year, note: key } });
  }

  /** Fige la liasse de l'exercice dans une nouvelle version d'archive. */
  async archive(trx: TenantTrx, t: TenantInfo, year: number, trigger: 'closing' | 'manual') {
    const data = await this.build(trx, t.companyId, year);
    const last = await trx.selectFrom('financial_statement_archive').select(sql<number>`coalesce(max(version), 0)::int`.as('v')).where('year', '=', year).executeTakeFirstOrThrow();
    const row = await trx.insertInto('financial_statement_archive')
      .values({ company_id: t.companyId, year, version: last.v + 1, data: JSON.stringify(data), trigger, generated_by: t.ctx.userId })
      .returning(['id', 'version']).executeTakeFirstOrThrow();
    await this.audit.tenant(trx, t.ctx, { action: 'accounting.liasse_archived', entityType: 'financial_statement_archive', entityId: row.id, data: { year, version: row.version, trigger } });
    return row;
  }

  /** À la clôture : archive la liasse si l'entreprise a l'aide à la DSF. */
  async archiveOnClosing(trx: TenantTrx, t: TenantInfo, year: number) {
    const on = await trx.selectFrom('company_feature').select('feature').where('feature', '=', DSF_FEATURE).executeTakeFirst();
    return on ? this.archive(trx, t, year, 'closing') : null;
  }
}
