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
/** Formes sociales tenues de doter la réserve légale (OHADA : sociétés anonymes et SARL, y compris unipersonnelles). */
const LEGAL_RESERVE_FORMS = /\b(SA|SAS|SASU|SARL|SARLU)\b/i;

/** Comptes de l'affectation ; créés dans le plan de l'entreprise s'ils n'y sont pas encore. */
const ACCOUNTS: Record<string, string> = {
  '104000': "Compte de l'exploitant", '111000': 'Réserve légale', '112000': 'Réserves statutaires ou contractuelles', '118000': 'Autres réserves',
  '121000': 'Report à nouveau créditeur', '129000': 'Report à nouveau débiteur', '131000': 'Résultat net : bénéfice', '139000': 'Résultat net : perte',
  '447000': 'État, impôts retenus à la source', '465000': 'Associés, dividendes à payer',
};

const ProfitSchema = z.object({
  decidedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  clearDeficit: amount, legalReserve: amount, statutoryReserves: amount, otherReserves: amount, retainedEarnings: amount, dividends: amount, owner: amount,
  irvmRate: z.coerce.number().min(0).max(50).default(0),
}).strict();
const LossSchema = z.object({
  decidedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  fromRetainedEarnings: amount, fromReserves: amount, toDeficit: amount,
}).strict();

/**
 * Affectation du résultat d'un exercice clôturé, décidée par l'assemblée qui approuve les comptes : écriture d'OD à la date
 * de la décision qui solde le 131 (bénéfice) ou le 139 (perte). Annulable par contre-passation.
 */
@ApiTags('Comptabilité')
@Controller('company/accounting/appropriation')
@RequireFeature('result_appropriation')
export class AppropriationController {
  constructor(private readonly db: DatabaseService, private readonly accounting: AccountingService, private readonly audit: AuditService) {}

  private async balances(trx: TenantTrx) {
    const rows = await trx.selectFrom('journal_line as l').innerJoin('journal_entry as e', (j) => j.onRef('e.id', '=', 'l.entry_id').onRef('e.company_id', '=', 'l.company_id'))
      .where('e.status', '=', 'posted').where('l.account_code', '~', '^(10[1-4]|11|12|13)')
      .select(['l.account_code as code', sql<string>`sum(l.credit - l.debit)`.as('v')]).groupBy('l.account_code').execute();
    const sum = (re: RegExp) => round(rows.filter((r) => re.test(r.code)).reduce((s, r) => s + Number(r.v), 0));
    return {
      capital: sum(/^10[1-3]/), owner: sum(/^104/), legalReserve: sum(/^111/), otherReserves: sum(/^11[2-8]/),
      retainedCredit: Math.max(0, sum(/^121/)), retainedDebit: Math.max(0, -sum(/^129/)), freeReserves: Math.max(0, sum(/^118/)),
    };
  }

  /** Situation de l'exercice : résultat à affecter, soldes utiles, proposition de réserve légale, affectations passées. */
  private async situation(trx: TenantTrx, companyId: string, year: number) {
    const closing = await trx.selectFrom('fiscal_year_closing').select(['result']).where('year', '=', year).executeTakeFirst();
    const co = await trx.selectFrom('company').select(['legal_form', 'accounting_locked_until']).where('id', '=', companyId).executeTakeFirstOrThrow();
    const history = await trx.selectFrom('result_appropriation as a').leftJoin('journal_entry as e', 'e.id', 'a.entry_id').leftJoin('user_account as u', 'u.id', 'a.created_by')
      .select(['a.id', 'a.decided_on as decidedOn', 'a.result', 'a.data', 'a.created_at as createdAt', 'a.cancelled_at as cancelledAt', 'e.number as entryNumber', 'u.full_name as createdBy'])
      .where('a.year', '=', year).orderBy('a.created_at', 'desc').execute();
    const b = await this.balances(trx);
    const result = closing ? Number(closing.result) : null;
    const legalForm = co.legal_form ?? '';
    const reserveRequired = LEGAL_RESERVE_FORMS.test(legalForm);
    // Réserve légale : 1/10 du bénéfice diminué des pertes antérieures, jusqu'à ce qu'elle atteigne 1/5 du capital.
    const base = result && result > 0 ? Math.max(0, result - b.retainedDebit) : 0;
    // Capital absent des comptes 101 à 103 : plafond inconnu, on propose le dixième sans plafond.
    const cap = b.capital > 0 ? Math.max(0, b.capital / 5 - b.legalReserve) : Infinity;
    const legalReserve = reserveRequired ? Math.round(Math.min(base / 10, cap)) : 0;
    return {
      year, closed: !!closing, result, legalForm, reserveRequired, lockedUntil: co.accounting_locked_until,
      balances: b, suggestion: { legalReserve, clearDeficit: result && result > 0 ? round(Math.min(result, b.retainedDebit)) : 0 },
      active: history.find((h) => !h.cancelledAt) ?? null,
      history: history.map((h) => ({ ...h, result: Number(h.result) })),
    };
  }

  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get(':year')
  get(@Tenant() t: TenantInfo, @Param('year') year: string) {
    const y = parse(yearSchema, year);
    return this.db.tenant(t.ctx, (trx) => this.situation(trx, t.companyId, y));
  }

  @Permission('accounting.close') @HttpCode(200)
  @Post(':year')
  appropriate(@Tenant() t: TenantInfo, @Param('year') year: string, @Body() body: unknown) {
    const y = parse(yearSchema, year);
    return this.db.tenant(t.ctx, async (trx) => {
      const s = await this.situation(trx, t.companyId, y);
      if (!s.closed || s.result === null) throw conflict(`L'exercice ${y} n'est pas clôturé : clôturez-le avant d'affecter son résultat.`, 'year_not_closed');
      if (s.active) throw conflict(`Le résultat ${y} est déjà affecté (écriture ${s.active.entryNumber ?? ''}) : annulez cette affectation pour en passer une autre.`, 'already_appropriated');
      if (!s.result) throw conflict(`Le résultat ${y} est nul : il n'y a rien à affecter.`, 'nothing_to_appropriate');
      const profit = s.result > 0;
      const input = profit ? parse(ProfitSchema, body) : parse(LossSchema, body);
      if (input.decidedOn <= `${y}-12-31`) throw badRequest(`La décision d'affectation est postérieure à la clôture : choisissez une date après le 31/12/${y}.`, undefined, 'invalid_date');
      if (s.lockedUntil && input.decidedOn <= s.lockedUntil) throw badRequest(`La période est clôturée jusqu'au ${s.lockedUntil.split('-').reverse().join('/')} : choisissez une date postérieure.`, undefined, 'period_locked');
      if (input.decidedOn > new Date().toISOString().slice(0, 10)) throw badRequest("La date de l'assemblée ne peut pas être dans le futur.", undefined, 'invalid_date');

      const label = `Affectation du résultat ${y}`;
      const lines: LineInput[] = [];
      const add = (account: string, side: 'debit' | 'credit', v: number, l = label) => { if (v > 0) lines.push({ account, label: l, [side]: round(v) }); };
      let data: Record<string, number>;
      if (profit) {
        const p = input as z.infer<typeof ProfitSchema>;
        const total = round(p.clearDeficit + p.legalReserve + p.statutoryReserves + p.otherReserves + p.retainedEarnings + p.dividends + p.owner);
        if (total !== round(s.result)) throw badRequest(`La répartition (${total.toLocaleString('fr-FR')}) doit être égale au bénéfice à affecter (${s.result.toLocaleString('fr-FR')}).`, undefined, 'unbalanced');
        if (p.clearDeficit > s.balances.retainedDebit) throw badRequest(`Le report à nouveau débiteur à apurer n'est que de ${s.balances.retainedDebit.toLocaleString('fr-FR')}.`, undefined, 'too_much_deficit');
        const irvm = round(p.dividends * p.irvmRate / 100);
        add('131000', 'debit', s.result);
        add('129000', 'credit', p.clearDeficit, `${label} : apurement du report à nouveau débiteur`);
        add('111000', 'credit', p.legalReserve, `${label} : réserve légale`);
        add('112000', 'credit', p.statutoryReserves, `${label} : réserves statutaires`);
        add('118000', 'credit', p.otherReserves, `${label} : autres réserves`);
        add('121000', 'credit', p.retainedEarnings, `${label} : report à nouveau`);
        add('104000', 'credit', p.owner, `${label} : compte de l'exploitant`);
        add('465000', 'credit', p.dividends, `${label} : dividendes`);
        add('465000', 'debit', irvm, `Retenue IRVM sur les dividendes ${y}`);
        add('447000', 'credit', irvm, `Retenue IRVM sur les dividendes ${y}`);
        data = { ...p, irvm, netDividends: round(p.dividends - irvm) } as any;
      } else {
        const p = input as z.infer<typeof LossSchema>;
        const loss = round(-s.result);
        const total = round(p.fromRetainedEarnings + p.fromReserves + p.toDeficit);
        if (total !== loss) throw badRequest(`L'imputation (${total.toLocaleString('fr-FR')}) doit être égale à la perte (${loss.toLocaleString('fr-FR')}).`, undefined, 'unbalanced');
        if (p.fromRetainedEarnings > s.balances.retainedCredit) throw badRequest(`Le report à nouveau créditeur disponible n'est que de ${s.balances.retainedCredit.toLocaleString('fr-FR')}.`, undefined, 'too_much_retained');
        if (p.fromReserves > s.balances.freeReserves) throw badRequest(`Les autres réserves disponibles ne sont que de ${s.balances.freeReserves.toLocaleString('fr-FR')}.`, undefined, 'too_much_reserves');
        add('121000', 'debit', p.fromRetainedEarnings, `${label} : imputation sur le report à nouveau créditeur`);
        add('118000', 'debit', p.fromReserves, `${label} : imputation sur les réserves`);
        add('129000', 'debit', p.toDeficit, `${label} : report à nouveau débiteur`);
        add('139000', 'credit', loss);
        data = { ...p } as any;
      }

      // Comptes de l'affectation absents du plan de l'entreprise
      const codes = [...new Set(lines.map((l) => l.account))];
      const known = (await trx.selectFrom('ledger_account').select('code').where('code', 'in', codes).execute()).map((r) => r.code);
      const missing = codes.filter((c) => !known.includes(c));
      if (missing.length) await trx.insertInto('ledger_account').values(missing.map((code) => ({ company_id: t.companyId, code, name: ACCOUNTS[code] ?? code }))).execute();

      const row = await trx.insertInto('result_appropriation').values({ company_id: t.companyId, year: y, decided_on: input.decidedOn, result: s.result, data: JSON.stringify(data), created_by: t.ctx.userId })
        .returning('id').executeTakeFirstOrThrow();
      const entry = await this.accounting.postEntry(trx, t, { journal: 'OD', date: input.decidedOn, label, reference: `AFFECT-${y}`, sourceType: 'result_appropriation', sourceId: row.id, lines });
      await trx.updateTable('result_appropriation').set({ entry_id: entry.id }).where('id', '=', row.id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'accounting.result_appropriated', entityType: 'result_appropriation', entityId: row.id, data: { year: y, result: s.result, ...data } });
      return this.situation(trx, t.companyId, y);
    });
  }

  /** Annule l'affectation active : son écriture est contre-passée à sa date (refusé si cette période est clôturée). */
  @Permission('accounting.close') @HttpCode(200)
  @Post(':year/cancel')
  cancel(@Tenant() t: TenantInfo, @Param('year') year: string) {
    const y = parse(yearSchema, year);
    return this.db.tenant(t.ctx, async (trx) => {
      const a = await trx.selectFrom('result_appropriation').select(['id']).where('year', '=', y).where('cancelled_at', 'is', null).executeTakeFirst();
      if (!a) throw conflict(`Aucune affectation active pour l'exercice ${y}.`, 'not_appropriated');
      await this.accounting.reverseSource(trx, t, 'result_appropriation', a.id, `annulation de l'affectation du résultat ${y}`);
      await trx.updateTable('result_appropriation').set({ cancelled_at: new Date(), cancelled_by: t.ctx.userId }).where('id', '=', a.id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'accounting.result_appropriation_cancelled', entityType: 'result_appropriation', entityId: a.id, data: { year: y } });
      return this.situation(trx, t.companyId, y);
    });
  }
}
