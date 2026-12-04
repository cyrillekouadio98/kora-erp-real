import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { badRequest, conflict, notFound } from '../../common/errors';
import { RequireFeature } from '../../common/features';
import { isUuid } from '../../common/ids';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import { AuditService } from '../audit/audit.service';
import { AccountingService, LineInput } from './accounting.service';

const round = (n: number) => Math.round(n * 100) / 100;

type Kind = 'prepaid_expense' | 'deferred_revenue' | 'supplier_pending' | 'customer_pending' | 'accrued_expense';
/**
 * Types de régularisation. « side » : compte régularisé de charge (6) ou de produit (7) ;
 * « reduce » : la régularisation retire la charge ou le produit de l'exercice (constaté d'avance), sinon elle l'ajoute.
 */
export const KINDS: Record<Kind, { short: string; label: string; side: 'expense' | 'revenue'; reduce: boolean; counterparts: string[]; party?: 'supplier' | 'customer' }> = {
  prepaid_expense: { short: 'CCA', label: "Charge constatée d'avance", side: 'expense', reduce: true, counterparts: ['476000'] },
  deferred_revenue: { short: 'PCA', label: "Produit constaté d'avance", side: 'revenue', reduce: true, counterparts: ['477000'] },
  supplier_pending: { short: 'FNP', label: 'Facture non parvenue', side: 'expense', reduce: false, counterparts: ['408000'], party: 'supplier' },
  customer_pending: { short: 'FAE', label: 'Facture à établir', side: 'revenue', reduce: false, counterparts: ['418000'], party: 'customer' },
  accrued_expense: { short: 'CAP', label: 'Autre charge à payer', side: 'expense', reduce: false, counterparts: ['428600', '438600', '448600'] },
};

const accountCode = z.string().trim().regex(/^[67]\d{1,5}$/, { message: 'Indiquez un compte de charge (6) ou de produit (7)' }).transform((c) => c.padEnd(6, '0'));
const Year = z.coerce.number().int().min(2000).max(2100);
const Base = z.object({
  kind: z.enum(Object.keys(KINDS) as [Kind, ...Kind[]]),
  account: accountCode,
  counterpart: z.string().regex(/^4\d{5}$/).optional(),
  contactId: z.string().uuid().nullable().optional(),
  label: z.string().trim().min(2, { message: 'Décrivez la régularisation' }).max(200),
  amount: z.coerce.number().positive({ message: 'Indiquez un montant positif' }).max(1e13),
});
const CreateSchema = Base.extend({ year: Year }).strict();
const PatchSchema = Base.partial().strict();

type Row = { id: string; year: number; kind: Kind; account_code: string; counterpart_code: string; contact_id: string | null; label: string; amount: string; status: 'draft' | 'posted'; entry_id: string | null; reversal_entry_id: string | null };

/**
 * Régularisations de fin d'exercice : charges et produits constatés d'avance (476, 477), factures non parvenues (408),
 * factures à établir (418) et autres charges à payer (4286, 4386, 4486). Chacune est passée au 31/12 de l'exercice, au
 * journal des opérations diverses, et extournée au 01/01 suivant ; elle s'annule tant que l'exercice n'est pas clôturé.
 */
@ApiTags('Comptabilité')
@Controller('company/accounting/adjustments')
@RequireFeature('year_end_adjustments')
export class YearEndController {
  constructor(private readonly db: DatabaseService, private readonly accounting: AccountingService, private readonly audit: AuditService) {}

  /** Écriture au 31/12 ; l'extourne au 01/01 est l'écriture inverse. */
  static lines(a: { kind: Kind; account: string; counterpart: string; contactId: string | null; label: string; amount: number }): LineInput[] {
    const k = KINDS[a.kind];
    const debitAccount = (k.side === 'expense') !== k.reduce; // charge ajoutée ou produit retiré : le compte de gestion est débité
    const managed = { account: a.account, label: a.label }, reg = { account: a.counterpart, contactId: a.contactId, label: a.label };
    return debitAccount ? [{ ...managed, debit: a.amount }, { ...reg, credit: a.amount }] : [{ ...reg, debit: a.amount }, { ...managed, credit: a.amount }];
  }

  private async closed(trx: TenantTrx, year: number) {
    return !!(await trx.selectFrom('fiscal_year_closing').select('year').where('year', '=', year).executeTakeFirst());
  }

  private async assertOpenYear(trx: TenantTrx, year: number) {
    if (await this.closed(trx, year)) throw conflict(`L'exercice ${year} est clôturé : ses régularisations ne se modifient plus.`, 'year_closed');
  }

  /** Contrôle cohérence type / compte / compte de régularisation / tiers ; renvoie la contrepartie retenue. */
  private async check(trx: TenantTrx, a: { kind: Kind; account: string; counterpart?: string; contactId?: string | null }) {
    const k = KINDS[a.kind];
    if (!a.account.startsWith(k.side === 'expense' ? '6' : '7')) {
      throw badRequest(`${k.label} : choisissez un compte de ${k.side === 'expense' ? 'charge (classe 6)' : 'produit (classe 7)'}.`, undefined, 'wrong_account_class');
    }
    const counterpart = a.counterpart ?? k.counterparts[0];
    if (!k.counterparts.includes(counterpart)) throw badRequest(`Compte de régularisation invalide pour ce type : ${k.counterparts.join(', ')}.`, undefined, 'wrong_counterpart');
    const found = await trx.selectFrom('ledger_account').select(['code', 'archived_at']).where('code', 'in', [a.account, counterpart]).execute();
    if (!found.some((f) => f.code === a.account && !f.archived_at)) throw badRequest(`Compte ${a.account} inconnu ou archivé dans le plan comptable.`, undefined, 'unknown_account');
    if (!found.some((f) => f.code === counterpart)) throw badRequest(`Compte ${counterpart} absent du plan : lancez « Comptabiliser maintenant » pour compléter le plan.`, undefined, 'unknown_account');
    if (a.contactId) {
      if (!k.party) throw badRequest('Un tiers ne se renseigne que pour une facture non parvenue ou à établir.', undefined, 'no_party');
      if (!(await trx.selectFrom('contact').select('id').where('id', '=', a.contactId).executeTakeFirst())) throw notFound('Tiers');
    }
    return counterpart;
  }

  private async load(trx: TenantTrx, id: string, lock = false) {
    if (!isUuid(id)) throw notFound('Régularisation');
    const r = await trx.selectFrom('year_end_adjustment').selectAll().where('id', '=', id).$if(lock, (q) => q.forUpdate()).executeTakeFirst();
    if (!r) throw notFound('Régularisation');
    return r as unknown as Row;
  }

  private async postOne(trx: TenantTrx, t: TenantInfo, a: Row) {
    const k = KINDS[a.kind];
    const lines = YearEndController.lines({ kind: a.kind, account: a.account_code, counterpart: a.counterpart_code, contactId: a.contact_id, label: a.label, amount: Number(a.amount) });
    const entry = await this.accounting.postEntry(trx, t, {
      journal: 'OD', date: `${a.year}-12-31`, label: `${k.short} ${a.year} — ${a.label}`, reference: `REG-${a.year}`, sourceType: 'year_end_adjustment', sourceId: a.id, lines,
    });
    const reversal = await this.accounting.postEntry(trx, t, {
      journal: 'OD', date: `${a.year + 1}-01-01`, label: `Extourne ${k.short} ${a.year} — ${a.label}`, reference: entry.number, sourceType: 'year_end_reversal', sourceId: a.id,
      lines: lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit })),
    });
    await trx.updateTable('year_end_adjustment').set({ status: 'posted', entry_id: entry.id, reversal_entry_id: reversal.id, posted_by: t.ctx.userId, posted_at: new Date() }).where('id', '=', a.id).execute();
    return { entry: entry.number, reversal: reversal.number };
  }

  /** Régularisations d'un exercice, avec les numéros de leurs écritures et les totaux par type. */
  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get()
  list(@Tenant() t: TenantInfo, @Query() query: unknown) {
    const { year } = parse(z.object({ year: Year }), query);
    return this.db.tenant(t.ctx, async (trx) => {
      const rows = await trx.selectFrom('year_end_adjustment as a')
        .leftJoin('contact as c', (j) => j.onRef('c.id', '=', 'a.contact_id').onRef('c.company_id', '=', 'a.company_id'))
        .leftJoin('ledger_account as la', (j) => j.onRef('la.code', '=', 'a.account_code').onRef('la.company_id', '=', 'a.company_id'))
        .leftJoin('journal_entry as e', (j) => j.onRef('e.id', '=', 'a.entry_id').onRef('e.company_id', '=', 'a.company_id'))
        .leftJoin('journal_entry as r', (j) => j.onRef('r.id', '=', 'a.reversal_entry_id').onRef('r.company_id', '=', 'a.company_id'))
        .select(['a.id', 'a.kind', 'a.account_code as account', 'la.name as accountName', 'a.counterpart_code as counterpart', 'a.contact_id as contactId', 'c.name as contactName',
          'a.label', 'a.amount', 'a.status', 'e.number as entryNumber', 'r.number as reversalNumber', 'a.created_at as createdAt'])
        .where('a.year', '=', year).orderBy('a.kind').orderBy('a.created_at').execute();
      const items = rows.map((r) => ({ ...r, amount: Number(r.amount) }));
      const totals = Object.fromEntries((Object.keys(KINDS) as Kind[]).map((k) => [k, round(items.filter((i) => i.kind === k).reduce((s, i) => s + i.amount, 0))]));
      // Effet sur le résultat de l'exercice des régularisations passées (+ augmente le résultat).
      const effect = round(items.filter((i) => i.status === 'posted').reduce((s, i) => {
        const k = KINDS[i.kind as Kind];
        return s + ((k.side === 'revenue') !== k.reduce ? i.amount : -i.amount);
      }, 0));
      return { year, closed: await this.closed(trx, year), items, totals, effect, drafts: items.filter((i) => i.status === 'draft').length };
    });
  }

  @Permission('accounting.create') @HttpCode(201)
  @Post()
  create(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const input = parse(CreateSchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      await this.assertOpenYear(trx, input.year);
      const counterpart = await this.check(trx, input);
      return trx.insertInto('year_end_adjustment').values({
        company_id: t.companyId, year: input.year, kind: input.kind, account_code: input.account, counterpart_code: counterpart, contact_id: input.contactId ?? null,
        label: input.label, amount: round(input.amount), created_by: t.ctx.userId,
      }).returning(['id', 'status']).executeTakeFirstOrThrow();
    });
  }

  @Permission('accounting.update') @HttpCode(200)
  @Patch(':id')
  update(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(PatchSchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      const a = await this.load(trx, id, true);
      if (a.status !== 'draft') throw conflict('Régularisation passée : annulez-la pour la modifier.', 'adjustment_posted');
      const kind = input.kind ?? a.kind;
      const merged = { kind, account: input.account ?? a.account_code, contactId: input.contactId !== undefined ? input.contactId : a.contact_id,
        counterpart: input.counterpart ?? (input.kind && input.kind !== a.kind ? undefined : a.counterpart_code) };
      if (!KINDS[kind].party) merged.contactId = null;
      const counterpart = await this.check(trx, merged);
      await trx.updateTable('year_end_adjustment').set({
        kind, account_code: merged.account, counterpart_code: counterpart, contact_id: merged.contactId ?? null,
        ...(input.label ? { label: input.label } : {}), ...(input.amount ? { amount: round(input.amount) } : {}),
      }).where('id', '=', id).execute();
      return { ok: true };
    });
  }

  @Permission('accounting.cancel') @HttpCode(200)
  @Delete(':id')
  remove(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const a = await this.load(trx, id, true);
      if (a.status !== 'draft') throw conflict('Régularisation passée : annulez-la avant de la supprimer.', 'adjustment_posted');
      await trx.deleteFrom('year_end_adjustment').where('id', '=', id).execute();
      return { ok: true };
    });
  }

  /** Passe la régularisation au 31/12 et son extourne au 01/01 suivant. */
  @Permission('accounting.validate') @HttpCode(200)
  @Post(':id/post')
  post(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const a = await this.load(trx, id, true);
      if (a.status !== 'draft') throw conflict('Cette régularisation est déjà passée.', 'adjustment_posted');
      await this.assertOpenYear(trx, a.year);
      const r = await this.postOne(trx, t, a);
      await this.audit.tenant(trx, t.ctx, { action: 'accounting.adjustment_posted', entityType: 'year_end_adjustment', entityId: id, data: { year: a.year, kind: a.kind, amount: Number(a.amount), ...r } });
      return r;
    });
  }

  /** Passe toutes les régularisations en brouillon de l'exercice. */
  @Permission('accounting.validate') @HttpCode(200)
  @Post('post-all')
  postAll(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const { year } = parse(z.object({ year: Year }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      await this.assertOpenYear(trx, year);
      const drafts = await trx.selectFrom('year_end_adjustment').selectAll().where('year', '=', year).where('status', '=', 'draft').orderBy('created_at').forUpdate().execute();
      for (const a of drafts) await this.postOne(trx, t, a as unknown as Row);
      if (drafts.length) await this.audit.tenant(trx, t.ctx, { action: 'accounting.adjustments_posted', entityType: 'fiscal_year', entityId: String(year), data: { count: drafts.length } });
      return { posted: drafts.length };
    });
  }

  /** Annule une régularisation passée : ses deux écritures sont contre-passées, elle redevient un brouillon. */
  @Permission('accounting.reverse') @HttpCode(200)
  @Post(':id/cancel')
  cancel(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const a = await this.load(trx, id, true);
      if (a.status !== 'posted') throw conflict("Cette régularisation n'est pas passée.", 'adjustment_draft');
      await this.assertOpenYear(trx, a.year);
      await this.accounting.reverseSource(trx, t, 'year_end_reversal', a.id, 'annulation de la régularisation');
      await this.accounting.reverseSource(trx, t, 'year_end_adjustment', a.id, 'annulation de la régularisation');
      await trx.updateTable('year_end_adjustment').set({ status: 'draft', entry_id: null, reversal_entry_id: null, posted_by: null, posted_at: null }).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'accounting.adjustment_cancelled', entityType: 'year_end_adjustment', entityId: id, data: { year: a.year, kind: a.kind, amount: Number(a.amount) } });
      return { ok: true };
    });
  }
}
