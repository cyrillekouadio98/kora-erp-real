import { assertModuleOn } from '../../common/modules';
import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { assertSiteAccess, inScope, workingSite } from '../../common/sites';
import { badRequest, conflict, notFound, paymentRequired } from '../../common/errors';
import { isUuid, uuidv7 } from '../../common/ids';
import type { TenantInfo } from '../../common/request-context';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import type { MovementSource, PaymentMethod, TreasuryKind } from '../../db/schema';
import { AccountingService, DEFAULT_OPENING_COUNTERPART, OpeningCounterpart } from '../accounting/accounting.service';
import { AuditService } from '../audit/audit.service';

/** Catégories saisissables à la main (les autres sont posées par les ventes, achats, virements et arrêtés). */
export const EXPENSE_CATEGORIES = ['rent', 'electricity', 'water', 'fuel', 'transport', 'telecom', 'supplies', 'maintenance', 'salaries', 'taxes', 'bank_fees', 'owner_withdrawal', 'other_expense'];
export const INCOME_CATEGORIES = ['capital', 'loan', 'other_income'];

/** Compte utilisé par défaut selon le mode de paiement. */
const KIND_FOR_METHOD: Record<PaymentMethod, TreasuryKind> = { cash: 'cash', mobile_money: 'mobile_money', bank_transfer: 'bank', cheque: 'bank', card: 'bank' };

export interface MovementInput {
  accountId: string; date: string; direction: 'in' | 'out'; amount: number; category: string; label: string;
  contactId?: string | null; sourceType: MovementSource; sourceId?: string | null; transferId?: string | null; reversalOf?: string | null; reference?: string | null;
  /** Contrepartie comptable imposée (constitution) au lieu de celle de la catégorie. */
  counterpart?: string | null;
  /** Règlement en devise : francs CFA reçus ou versés − part soldée de la facture (gain ou perte de change). */
  fxDifference?: number | null;
}

const today = () => new Date().toISOString().slice(0, 10);

const MANUAL_SOURCES: string[] = ['expense', 'income', 'transfer'];
export type EditInput =
  | { accountId: string; date?: string; amount: number; category: string; label: string; contactId?: string | null; reference?: string | null }
  | { fromAccountId: string; toAccountId: string; amount: number; date?: string; label?: string | null; reference?: string | null };

export type ManualInput = { kind: 'expense' | 'income'; accountId: string; date?: string; amount: number; category: string; label: string; contactId?: string | null; reference?: string | null };

@Injectable()
export class TreasuryService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, private readonly accounting: AccountingService) {}

  private async account(trx: TenantTrx, id: string, lock = false) {
    if (!isUuid(id)) throw notFound('Compte de trésorerie');
    const a = await trx.selectFrom('treasury_account').selectAll().where('id', '=', id).$if(lock, (q) => q.forUpdate()).executeTakeFirst();
    if (!a) throw notFound('Compte de trésorerie');
    return a;
  }

  /** Comptes bancaires (virements, chèques, cartes) : réservés aux formules qui incluent le module Banque. */
  private assertBank(t: TenantInfo, kind: TreasuryKind) {
    if (kind === 'bank' && !t.entitlements.modules.includes('bank')) {
      throw paymentRequired("La banque n'est pas incluse dans votre formule : réglez en espèces ou par mobile money, ou passez à une formule supérieure.", 'module_not_in_plan', { module: 'bank' });
    }
    if (kind === 'bank') assertModuleOn(t, 'bank');
  }

  /** Solde courant (solde d'ouverture + entrées − sorties), éventuellement arrêté à une date. */
  async balance(trx: TenantTrx, accountId: string, until?: string) {
    const a = await this.account(trx, accountId);
    const rows = await trx.selectFrom('treasury_movement').select(['direction', 'amount']).where('account_id', '=', accountId).where('status', '=', 'posted')
      .$if(!!until, (q) => q.where('date', '<=', until!)).execute();
    return Number(a.opening_balance) + rows.reduce((s, m) => s + (m.direction === 'in' ? 1 : -1) * Number(m.amount), 0);
  }

  /** Compte indiqué, ou compte actif par défaut pour ce mode de paiement. */
  /** Compte indiqué, sinon le premier compte actif du bon type — de préférence celui du site de l'opération. */
  async resolveAccount(trx: TenantTrx, accountId: string | null | undefined, method: PaymentMethod, siteId?: string | null) {
    if (accountId) {
      const a = await this.account(trx, accountId);
      if (a.archived_at) throw conflict(`Le compte « ${a.name} » est archivé.`, 'account_archived');
      return a;
    }
    const kind = KIND_FOR_METHOD[method];
    const a = await trx.selectFrom('treasury_account').selectAll().where('kind', '=', kind).where('archived_at', 'is', null)
      .$if(!!siteId, (q) => q.orderBy(sql`site_id = ${siteId}`, 'desc')).orderBy('created_at').executeTakeFirst();
    if (!a) throw badRequest(`Aucun compte ${kind === 'cash' ? 'de caisse' : kind === 'bank' ? 'bancaire' : 'mobile money'} actif : créez-en un dans Trésorerie ou choisissez le compte.`, undefined, 'no_account');
    return a;
  }

  /**
   * Inscrit un mouvement dans la transaction de l'opération qui le provoque.
   * La caisse ne peut jamais devenir négative : on ne sort pas d'espèces qu'on n'a pas.
   */
  async record(trx: TenantTrx, t: TenantInfo, m: MovementInput) {
    const a = await this.assertBookable(trx, t, m);
    const row = await trx.insertInto('treasury_movement').values({
      company_id: t.companyId, account_id: a.id, date: m.date, direction: m.direction, amount: m.amount, category: m.category, label: m.label,
      contact_id: m.contactId ?? null, source_type: m.sourceType, source_id: m.sourceId ?? null, transfer_id: m.transferId ?? null,
      reversal_of: m.reversalOf ?? null, reversed_by: null, reference: m.reference ?? null, counterpart_code: m.counterpart ?? null, fx_difference: m.fxDifference ?? 0, created_by: t.ctx.userId,
    }).returning(['id']).executeTakeFirstOrThrow();
    await this.accounting.postMovement(trx, t, row.id);
    return row;
  }

  /** Contrôles communs à l'inscription et à la revalidation d'un mouvement : compte actif, dates, espèces disponibles. */
  private async assertBookable(trx: TenantTrx, t: TenantInfo, m: { accountId: string; date: string; direction: 'in' | 'out'; amount: number; reversalOf?: string | null }) {
    const a = await this.account(trx, m.accountId, true);
    if (a.archived_at) throw conflict(`Le compte « ${a.name} » est archivé.`, 'account_archived');
    // Après un passage à une formule sans banque, l'historique reste consultable et se corrige (contre-passation).
    if (!m.reversalOf) this.assertBank(t, a.kind);
    if (m.date > today()) throw badRequest('La date du mouvement ne peut pas être dans le futur.', undefined, 'future_date');
    if (m.date < a.opening_date) throw badRequest(`La date est antérieure à l'ouverture du compte « ${a.name} » (${a.opening_date}).`, undefined, 'before_opening');
    if (m.direction === 'out' && a.kind === 'cash') {
      const available = await this.balance(trx, a.id);
      if (m.amount > available) {
        throw conflict(`Solde insuffisant dans « ${a.name} » : ${available.toLocaleString('fr-FR')} FCFA disponibles pour une sortie de ${m.amount.toLocaleString('fr-FR')} FCFA.`, 'insufficient_cash');
      }
    }
    return a;
  }

  // ------------------------------------------------------------------ comptes
  async accounts(t: TenantInfo, includeArchived = false) {
    return this.db.tenant(t.ctx, async (trx) => {
      const accounts = await inScope(trx.selectFrom('treasury_account').selectAll().$if(!includeArchived, (q) => q.where('archived_at', 'is', null)), t, 'site_id').orderBy('created_at').execute();
      const sums = await trx.selectFrom('treasury_movement').select(['account_id', 'direction', 'amount', 'date']).where('status', '=', 'posted').execute();
      const now = today();
      const monthStart = `${now.slice(0, 7)}-01`;
      return accounts.map((a) => {
        const mine = sums.filter((m) => m.account_id === a.id);
        const signed = (m: { direction: string; amount: string }) => (m.direction === 'in' ? 1 : -1) * Number(m.amount);
        return {
          id: a.id, kind: a.kind, name: a.name, bankName: a.bank_name, accountNumber: a.account_number, ledgerCode: a.ledger_code, openingBalance: Number(a.opening_balance), openingDate: a.opening_date, openingCounterpart: a.opening_counterpart,
          archivedAt: a.archived_at, siteId: a.site_id, balance: Number(a.opening_balance) + mine.reduce((s, m) => s + signed(m), 0),
          monthIn: mine.filter((m) => m.date >= monthStart && m.direction === 'in').reduce((s, m) => s + Number(m.amount), 0),
          monthOut: mine.filter((m) => m.date >= monthStart && m.direction === 'out').reduce((s, m) => s + Number(m.amount), 0),
        };
      });
    });
  }

  async createAccount(t: TenantInfo, input: { kind: TreasuryKind; name: string; bankName?: string | null; accountNumber?: string | null; openingBalance?: number; openingDate?: string; openingCounterpart?: OpeningCounterpart; siteId?: string | null }) {
    this.assertBank(t, input.kind);
    const siteId = input.siteId ?? workingSite(t);
    assertSiteAccess(t, siteId);
    if (input.kind === 'cash' && (input.openingBalance ?? 0) < 0) throw badRequest("Le solde d'ouverture d'une caisse ne peut pas être négatif.", undefined, 'negative_cash');
    return this.db.tenant(t.ctx, (trx) => this.createAccountIn(trx, t, input, siteId));
  }

  /** Création d'un compte dans une transaction existante (moyen de paiement de caisse activé, par exemple). */
  async createAccountIn(trx: TenantTrx, t: TenantInfo, input: { kind: TreasuryKind; name: string; bankName?: string | null; accountNumber?: string | null; openingBalance?: number; openingDate?: string; openingCounterpart?: OpeningCounterpart }, siteId?: string | null) {
    this.assertBank(t, input.kind);
    {
      const exists = await trx.selectFrom('treasury_account').select('id').where('name', '=', input.name).executeTakeFirst();
      if (exists) throw conflict(`Un compte s'appelle déjà « ${input.name} ».`, 'account_name_taken');
      // Sous-compte comptable suivant, sur 6 chiffres : 571100, 571200… (caisse), 521100… (banque), 552100… (mobile money)
      const root = { cash: '571', bank: '521', mobile_money: '552' }[input.kind];
      const used = new Set((await trx.selectFrom('ledger_account').select('code').where('code', 'like', `${root}%`).execute()).map((u) => u.code));
      const suffixes = [...Array.from({ length: 9 }, (_, i) => (i + 1) * 100), ...Array.from({ length: 999 }, (_, i) => i + 1)];
      const ledgerCode = suffixes.map((n) => `${root}${String(n).padStart(3, '0')}`).find((c) => !used.has(c) && c !== `${root}000`);
      if (!ledgerCode) throw conflict(`Plus aucun sous-compte ${root} disponible.`, 'no_ledger_code');
      await trx.insertInto('ledger_account').values({ company_id: t.companyId, code: ledgerCode, name: input.name, is_system: true }).execute();
      const a = await trx.insertInto('treasury_account').values({
        company_id: t.companyId, kind: input.kind, name: input.name, bank_name: input.bankName ?? null, account_number: input.accountNumber ?? null, ledger_code: ledgerCode,
        opening_balance: input.openingBalance ?? 0, opening_date: input.openingDate ?? today(), opening_counterpart: input.openingCounterpart ?? DEFAULT_OPENING_COUNTERPART, ...(siteId ? { site_id: siteId } : {}),
      }).returning('id').executeTakeFirstOrThrow();
      await this.accounting.postOpening(trx, t, a.id);
      await this.audit.tenant(trx, t.ctx, { action: 'treasury_account.created', entityType: 'treasury_account', entityId: a.id, data: { name: input.name, kind: input.kind, openingBalance: input.openingBalance ?? 0 } });
      return a;
    }
  }

  async updateAccount(t: TenantInfo, id: string, input: { name?: string; bankName?: string | null; accountNumber?: string | null; openingBalance?: number; openingDate?: string; openingCounterpart?: OpeningCounterpart }) {
    return this.db.tenant(t.ctx, async (trx) => {
      const a = await this.account(trx, id, true);
      if (input.name && input.name !== a.name) {
        const exists = await trx.selectFrom('treasury_account').select('id').where('name', '=', input.name).executeTakeFirst();
        if (exists) throw conflict(`Un compte s'appelle déjà « ${input.name} ».`, 'account_name_taken');
      }
      if (a.kind === 'cash' && (input.openingBalance ?? 0) < 0) throw badRequest("Le solde d'ouverture d'une caisse ne peut pas être négatif.", undefined, 'negative_cash');
      if (input.openingDate) {
        const first = await trx.selectFrom('treasury_movement').select('date').where('account_id', '=', id).orderBy('date').limit(1).executeTakeFirst();
        if (first && first.date < input.openingDate) throw badRequest(`Des mouvements existent dès le ${first.date} : la date d'ouverture ne peut pas être postérieure.`, undefined, 'opening_after_movements');
      }
      const patch: Record<string, unknown> = {};
      if (input.name) {
        patch.name = input.name;
        await trx.updateTable('ledger_account').set({ name: input.name }).where('code', '=', a.ledger_code).execute();
      }
      if (input.bankName !== undefined) patch.bank_name = input.bankName;
      if (input.accountNumber !== undefined) patch.account_number = input.accountNumber;
      if (input.openingBalance !== undefined) patch.opening_balance = input.openingBalance;
      if (input.openingDate) patch.opening_date = input.openingDate;
      // La contrepartie vaut pour les prochains écarts du solde d'ouverture ; le déjà passé se reclasse depuis la comptabilité.
      if (input.openingCounterpart) patch.opening_counterpart = input.openingCounterpart;
      if (Object.keys(patch).length) await trx.updateTable('treasury_account').set(patch).where('id', '=', id).execute();
      if (input.openingBalance !== undefined || input.openingDate) await this.accounting.postOpening(trx, t, id);
      // Le solde d'ouverture change tout l'historique du compte : il est tracé avec sa valeur précédente.
      await this.audit.tenant(trx, t.ctx, { action: 'treasury_account.updated', entityType: 'treasury_account', entityId: id, data: {
        name: input.name ?? a.name, ...(input.openingBalance !== undefined ? { openingBalance: { from: Number(a.opening_balance), to: input.openingBalance } } : {}),
      } });
      return { ok: true };
    });
  }

  async setArchived(t: TenantInfo, id: string, archived: boolean) {
    return this.db.tenant(t.ctx, async (trx) => {
      const a = await this.account(trx, id, true);
      if (archived && a.archived_at) throw conflict('Ce compte est déjà archivé.', 'invalid_state');
      if (!archived && !a.archived_at) throw conflict("Ce compte n'est pas archivé.", 'invalid_state');
      if (archived) {
        const bal = await this.balance(trx, id);
        if (bal !== 0) throw conflict(`Le compte « ${a.name} » a encore un solde de ${bal.toLocaleString('fr-FR')} FCFA : videz-le par un virement avant de l'archiver.`, 'account_not_empty');
      }
      await trx.updateTable('treasury_account').set({ archived_at: archived ? new Date() : null }).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: archived ? 'treasury_account.archived' : 'treasury_account.restored', entityType: 'treasury_account', entityId: id, data: { name: a.name } });
      return { ok: true };
    });
  }

  // ------------------------------------------------------------------ mouvements
  async movements(t: TenantInfo, f: { accountId?: string; kind?: TreasuryKind; from?: string; to?: string; category?: string; q?: string }) {
    return this.db.tenant(t.ctx, async (trx) => {
      let q = trx.selectFrom('treasury_movement as m')
        .innerJoin('treasury_account as a', (j) => j.onRef('a.id', '=', 'm.account_id').onRef('a.company_id', '=', 'm.company_id'))
        .leftJoin('contact as c', (j) => j.onRef('c.id', '=', 'm.contact_id').onRef('c.company_id', '=', 'm.company_id'))
        .leftJoin('user_account as u', 'u.id', 'm.created_by')
        .leftJoin('treasury_movement as o', (j) => j.onRef('o.id', '=', 'm.reversal_of').onRef('o.company_id', '=', 'm.company_id'))
        .select(['m.id', 'm.date', 'o.source_type as originType', 'm.direction', 'm.amount', 'm.category', 'm.label', 'm.reference', 'm.source_type as sourceType', 'm.source_id as sourceId',
          'm.transfer_id as transferId', 'm.reversal_of as reversalOf', 'm.reversed_by as reversedBy', 'm.status', 'm.created_at as createdAt',
          'a.id as accountId', 'a.name as accountName', 'a.kind as accountKind', 'c.id as contactId', 'c.name as contactName', 'u.full_name as by'])
        .$call((qb) => inScope(qb, t, 'a.site_id'))
        .orderBy('m.date').orderBy('m.created_at').limit(5000);
      if (f.accountId) q = q.where('m.account_id', '=', f.accountId);
      if (f.kind) q = q.where('a.kind', '=', f.kind);
      if (f.from) q = q.where('m.date', '>=', f.from);
      if (f.to) q = q.where('m.date', '<=', f.to);
      if (f.category) q = q.where('m.category', '=', f.category);
      if (f.q) {
        const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        q = q.where((eb) => eb.or([eb('m.label', 'ilike', like), eb('m.reference', 'ilike', like), eb('c.name', 'ilike', like)]));
      }
      const rows = await this.withItems(trx, (await q.execute()).map((r) => ({ ...r, amount: Number(r.amount) })));
      // Solde progressif quand on consulte un seul compte sans autre filtre que la période.
      if (f.accountId && !f.category && !f.q) {
        let running = f.from ? await this.balance(trx, f.accountId, addDaysIso(f.from, -1)) : Number((await this.account(trx, f.accountId)).opening_balance);
        const opening = running;
        const withBalance = rows.map((r) => ({ ...r, balanceAfter: (running += r.status === 'draft' ? 0 : (r.direction === 'in' ? 1 : -1) * r.amount) }));
        return { opening, movements: withBalance.reverse(), closing: running };
      }
      return { opening: null, movements: rows.reverse(), closing: null };
    });
  }

  /**
   * Articles de la pièce réglée par chaque mouvement (« Riz 25 kg × 2, Huile 5 L × 1 ») : encaissements de factures
   * et tickets de caisse, remboursements clients, règlements fournisseurs.
   */
  private async withItems<R extends { sourceType: string | null; sourceId: string | null }>(trx: TenantTrx, rows: R[]) {
    const ids = (type: string) => [...new Set(rows.filter((r) => r.sourceType === type && r.sourceId).map((r) => r.sourceId!))];
    const fmt = (l: { description: string; quantity: string }) => `${l.description} × ${Number(l.quantity).toLocaleString('fr-FR')}`;
    const items = new Map<string, string>();
    const add = (key: string, lines: { description: string; quantity: string }[]) => { if (lines.length) items.set(key, lines.map(fmt).join(', ')); };
    const group = <L extends { key: string; description: string; quantity: string }>(ls: L[]) => {
      const by = new Map<string, L[]>();
      for (const l of ls) by.set(l.key, [...(by.get(l.key) ?? []), l]);
      return by;
    };
    const sales = ids('sales_payment');
    if (sales.length) {
      const ls = await trx.selectFrom('sales_payment as p').innerJoin('sales_document_line as l', (j) => j.onRef('l.document_id', '=', 'p.document_id').onRef('l.company_id', '=', 'p.company_id'))
        .select(['p.id as key', 'l.description', 'l.quantity']).where('p.id', 'in', sales).orderBy('l.position').execute();
      for (const [k, v] of group(ls)) add(`sales_payment:${k}`, v);
    }
    const refunds = ids('sales_refund');
    if (refunds.length) {
      const ls = await trx.selectFrom('sales_document_line as l').select(['l.document_id as key', 'l.description', 'l.quantity']).where('l.document_id', 'in', refunds).orderBy('l.position').execute();
      for (const [k, v] of group(ls)) add(`sales_refund:${k}`, v);
    }
    const purchases = ids('purchase_payment');
    if (purchases.length) {
      const ls = await trx.selectFrom('purchase_payment as p').innerJoin('purchase_document_line as l', (j) => j.onRef('l.document_id', '=', 'p.document_id').onRef('l.company_id', '=', 'p.company_id'))
        .select(['p.id as key', 'l.description', 'l.quantity']).where('p.id', 'in', purchases).orderBy('l.position').execute();
      for (const [k, v] of group(ls)) add(`purchase_payment:${k}`, v);
    }
    return rows.map((r) => ({ ...r, items: r.sourceId ? items.get(`${r.sourceType}:${r.sourceId}`) ?? null : null }));
  }

  async addManual(t: TenantInfo, input: ManualInput) {
    return this.db.tenant(t.ctx, (trx) => this.addManualIn(trx, t, input));
  }

  async addManualIn(trx: TenantTrx, t: TenantInfo, input: ManualInput) {
    const allowed = input.kind === 'expense' ? EXPENSE_CATEGORIES : INCOME_CATEGORIES;
    if (!allowed.includes(input.category)) throw badRequest('Catégorie inconnue.', undefined, 'unknown_category');
    if (input.contactId) {
      if (!isUuid(input.contactId) || !(await trx.selectFrom('contact').select('id').where('id', '=', input.contactId).executeTakeFirst())) throw badRequest('Contact introuvable.', undefined, 'unknown_contact');
    }
    const m = await this.record(trx, t, {
      accountId: input.accountId, date: input.date ?? today(), direction: input.kind === 'expense' ? 'out' : 'in', amount: input.amount,
      category: input.category, label: input.label, contactId: input.contactId, sourceType: input.kind, reference: input.reference,
    });
    await this.audit.tenant(trx, t.ctx, { action: `treasury.${input.kind}_recorded`, entityType: 'treasury_movement', entityId: m.id, data: { amount: input.amount, category: input.category, label: input.label } });
    return m;
  }

  /**
   * Modification d'une dépense ou d'une recette : le mouvement d'origine est contre-passé (la loi interdit de le modifier)
   * et le mouvement corrigé est enregistré, dans la même transaction.
   */
  async correct(t: TenantInfo, id: string, input: Omit<ManualInput, 'kind'>) {
    return this.db.tenant(t.ctx, async (trx) => {
      if (!isUuid(id)) throw notFound('Mouvement');
      const m = await trx.selectFrom('treasury_movement').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
      if (!m) throw notFound('Mouvement');
      if (m.reversed_by) throw conflict('Ce mouvement est déjà contre-passé : il ne se modifie plus.', 'already_reversed');
      if (m.status === 'draft') throw conflict('Ce mouvement est en brouillon : modifiez-le directement.', 'is_draft');
      if (!['expense', 'income'].includes(m.source_type)) throw conflict("Seules les dépenses et les recettes se modifient ici ; un virement se contre-passe, un règlement se corrige depuis sa facture.", 'not_editable');
      await this.reverseIn(trx, t, m, 'modification');
      const fresh = await this.addManualIn(trx, t, { ...input, kind: m.source_type as 'expense' | 'income' });
      await this.audit.tenant(trx, t.ctx, { action: 'treasury.movement_corrected', entityType: 'treasury_movement', entityId: id, data: { replacement: fresh.id, amount: input.amount, label: input.label } });
      return fresh;
    });
  }

  // ------------------------------------------------------------------ brouillon, modification, suppression
  /** Mouvement saisi à la main (dépense, recette, virement) avec ses jambes non contre-passées, verrouillés. */
  private async manualLegs(trx: TenantTrx, id: string) {
    if (!isUuid(id)) throw notFound('Mouvement');
    const m = await trx.selectFrom('treasury_movement').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
    if (!m) throw notFound('Mouvement');
    if (!MANUAL_SOURCES.includes(m.source_type)) {
      throw conflict('Ce mouvement provient d’une facture, de la paie, du point de vente ou d’un arrêté de caisse : il se corrige depuis son document.', 'not_editable');
    }
    if (m.reversed_by) throw conflict('Ce mouvement est contre-passé : il ne se modifie plus (un administrateur peut supprimer la paire).', 'already_reversed');
    const legs = m.transfer_id
      ? await trx.selectFrom('treasury_movement').selectAll().where('transfer_id', '=', m.transfer_id).where('reversed_by', 'is', null).orderBy('direction', 'desc').forUpdate().execute()
      : [m];
    return { m, legs };
  }

  /** Brouillon : le mouvement sort du solde et son écriture comptable est contre-passée à sa propre date. */
  private async draftIn(trx: TenantTrx, t: TenantInfo, legs: { id: string; status: string }[]) {
    for (const leg of legs.filter((l) => l.status === 'posted')) {
      await this.accounting.reverseSource(trx, t, 'treasury_movement', leg.id, 'remise en brouillon du mouvement de trésorerie');
      await trx.updateTable('treasury_movement').set({ status: 'draft' }).where('id', '=', leg.id).execute();
    }
  }

  /** Validation d'un brouillon : mêmes contrôles qu'une saisie, puis nouvelle écriture comptable. */
  private async postIn(trx: TenantTrx, t: TenantInfo, ids: string[]) {
    // Les entrées d'abord : un virement de la banque vers la caisse ne bute pas sur le solde de la caisse.
    const legs = await trx.selectFrom('treasury_movement').selectAll().where('id', 'in', ids).orderBy('direction').execute();
    for (const leg of legs.filter((l) => l.status === 'draft')) {
      await this.assertBookable(trx, t, { accountId: leg.account_id, date: leg.date, direction: leg.direction, amount: Number(leg.amount) });
      await trx.updateTable('treasury_movement').set({ status: 'posted' }).where('id', '=', leg.id).execute();
      await this.accounting.postMovement(trx, t, leg.id);
    }
  }

  async toDraft(t: TenantInfo, id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const { m, legs } = await this.manualLegs(trx, id);
      if (m.status === 'draft') throw conflict('Ce mouvement est déjà en brouillon.', 'is_draft');
      await this.draftIn(trx, t, legs);
      await this.audit.tenant(trx, t.ctx, { action: 'treasury.movement_drafted', entityType: 'treasury_movement', entityId: id, data: { label: m.label, amount: Number(m.amount) } });
      return { ok: true };
    });
  }

  async validateDraft(t: TenantInfo, id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const { m, legs } = await this.manualLegs(trx, id);
      if (m.status !== 'draft') throw conflict('Ce mouvement est déjà validé.', 'already_posted');
      await this.postIn(trx, t, legs.map((l) => l.id));
      await this.audit.tenant(trx, t.ctx, { action: 'treasury.movement_posted', entityType: 'treasury_movement', entityId: id, data: { label: m.label, amount: Number(m.amount) } });
      return { ok: true };
    });
  }

  /**
   * Modification sur place. Un mouvement validé passe par le brouillon (contre-passation de son écriture)
   * et est revalidé avec ses nouvelles données ; un brouillon reste en brouillon.
   */
  async update(t: TenantInfo, id: string, input: EditInput) {
    return this.db.tenant(t.ctx, async (trx) => {
      const { m, legs } = await this.manualLegs(trx, id);
      const wasPosted = m.status === 'posted';
      await this.draftIn(trx, t, legs);
      if (m.transfer_id) {
        if (!('fromAccountId' in input)) throw badRequest('Un virement se modifie avec ses comptes de départ et d’arrivée.', undefined, 'transfer_fields');
        if (input.fromAccountId === input.toAccountId) throw badRequest('Choisissez deux comptes différents.', undefined, 'same_account');
        const from = await this.account(trx, input.fromAccountId), to = await this.account(trx, input.toAccountId);
        const common = { amount: input.amount, date: input.date ?? m.date, label: input.label || `Virement de ${from.name} vers ${to.name}`, reference: input.reference ?? null };
        for (const leg of legs) {
          await trx.updateTable('treasury_movement').set({ ...common, account_id: leg.direction === 'out' ? from.id : to.id }).where('id', '=', leg.id).execute();
        }
      } else {
        if ('fromAccountId' in input) throw badRequest('Seul un virement a des comptes de départ et d’arrivée.', undefined, 'not_transfer');
        const allowed = m.source_type === 'expense' ? EXPENSE_CATEGORIES : INCOME_CATEGORIES;
        if (!allowed.includes(input.category)) throw badRequest('Catégorie inconnue.', undefined, 'unknown_category');
        if (input.contactId && (!isUuid(input.contactId) || !(await trx.selectFrom('contact').select('id').where('id', '=', input.contactId).executeTakeFirst()))) {
          throw badRequest('Contact introuvable.', undefined, 'unknown_contact');
        }
        await this.account(trx, input.accountId);
        await trx.updateTable('treasury_movement').set({
          account_id: input.accountId, amount: input.amount, date: input.date ?? m.date, category: input.category, label: input.label,
          contact_id: input.contactId ?? null, reference: input.reference ?? null,
        }).where('id', '=', m.id).execute();
      }
      if (wasPosted) await this.postIn(trx, t, legs.map((l) => l.id));
      await this.audit.tenant(trx, t.ctx, { action: 'treasury.movement_updated', entityType: 'treasury_movement', entityId: id, data: { label: m.label, from: Number(m.amount), to: input.amount } });
      return { ok: true };
    });
  }

  /**
   * Suppression (administrateur) : un mouvement validé est d'abord remis en brouillon, ce qui contre-passe son écriture
   * comptable ; une paire déjà contre-passée disparaît du journal de trésorerie, la comptabilité gardant l'écriture et son inverse.
   */
  async remove(t: TenantInfo, id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      if (!isUuid(id)) throw notFound('Mouvement');
      let m = await trx.selectFrom('treasury_movement').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
      if (!m) throw notFound('Mouvement');
      if (m.source_type === 'reversal' && m.reversal_of) m = await trx.selectFrom('treasury_movement').selectAll().where('id', '=', m.reversal_of).forUpdate().executeTakeFirstOrThrow();
      if (!MANUAL_SOURCES.includes(m.source_type)) {
        throw conflict('Ce mouvement provient d’une facture, de la paie, du point de vente ou d’un arrêté de caisse : il se corrige depuis son document.', 'not_editable');
      }
      const originals = m.transfer_id ? await trx.selectFrom('treasury_movement').selectAll().where('transfer_id', '=', m.transfer_id).forUpdate().execute() : [m];
      await this.draftIn(trx, t, originals.filter((o) => !o.reversed_by));
      const ids = originals.map((o) => o.id);
      const reversals = await trx.selectFrom('treasury_movement').select('id').where('reversal_of', 'in', ids).execute();
      await trx.deleteFrom('treasury_movement').where('id', 'in', [...ids, ...reversals.map((r) => r.id)]).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'treasury.movement_deleted', entityType: 'treasury_movement', entityId: m.id, data: { label: m.label, amount: Number(m.amount), date: m.date, legs: ids.length, reversals: reversals.length } });
      return { ok: true };
    });
  }

  /** Virement interne : une sortie et une entrée liées, dans la même transaction. */
  async transfer(t: TenantInfo, input: { fromAccountId: string; toAccountId: string; amount: number; date?: string; label?: string | null; reference?: string | null }) {
    if (input.fromAccountId === input.toAccountId) throw badRequest('Choisissez deux comptes différents.', undefined, 'same_account');
    return this.db.tenant(t.ctx, async (trx) => {
      const from = await this.account(trx, input.fromAccountId);
      const to = await this.account(trx, input.toAccountId);
      const transferId = uuidv7();
      const date = input.date ?? today();
      const label = input.label || `Virement de ${from.name} vers ${to.name}`;
      await this.record(trx, t, { accountId: from.id, date, direction: 'out', amount: input.amount, category: 'transfer', label, sourceType: 'transfer', transferId, reference: input.reference });
      await this.record(trx, t, { accountId: to.id, date, direction: 'in', amount: input.amount, category: 'transfer', label, sourceType: 'transfer', transferId, reference: input.reference });
      await this.audit.tenant(trx, t.ctx, { action: 'treasury.transfer_recorded', entityType: 'treasury_movement', entityId: transferId, data: { from: from.name, to: to.name, amount: input.amount } });
      return { transferId };
    });
  }

  /** Arrêté de caisse : le montant compté devient le solde ; l'écart éventuel est inscrit comme mouvement. */
  async cashCount(t: TenantInfo, accountId: string, input: { counted: number; note?: string | null }) {
    return this.db.tenant(t.ctx, async (trx) => {
      const a = await this.account(trx, accountId, true);
      if (a.kind !== 'cash') throw badRequest("L'arrêté de caisse ne concerne que les comptes de caisse.", undefined, 'not_cash');
      const expected = await this.balance(trx, accountId);
      const diff = input.counted - expected;
      if (diff !== 0) {
        await this.record(trx, t, {
          accountId, date: today(), direction: diff > 0 ? 'in' : 'out', amount: Math.abs(diff), category: 'cash_difference', sourceType: 'cash_count',
          label: `Écart d'arrêté de caisse (compté ${input.counted.toLocaleString('fr-FR')}, attendu ${expected.toLocaleString('fr-FR')})${input.note ? ` — ${input.note}` : ''}`,
        });
      }
      await this.audit.tenant(trx, t.ctx, { action: 'treasury.cash_counted', entityType: 'treasury_account', entityId: accountId, data: { account: a.name, expected, counted: input.counted, difference: diff } });
      return { expected, counted: input.counted, difference: diff };
    });
  }

  /** Contre-passation : annule un mouvement saisi à la main par un mouvement inverse. Les paiements se corrigent depuis leur facture. */
  async reverse(t: TenantInfo, id: string, reason: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      if (!isUuid(id)) throw notFound('Mouvement');
      const m = await trx.selectFrom('treasury_movement').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
      if (!m) throw notFound('Mouvement');
      if (m.reversed_by) throw conflict('Ce mouvement est déjà contre-passé.', 'already_reversed');
      if (m.status === 'draft') throw conflict('Un brouillon ne se contre-passe pas : supprimez-le ou validez-le.', 'is_draft');
      if (m.source_type === 'reversal') throw conflict('Une contre-passation ne se contre-passe pas.', 'invalid_state');
      if (!['expense', 'income', 'transfer'].includes(m.source_type)) throw conflict('Ce mouvement provient d’une facture ou d’un arrêté de caisse : il ne se contre-passe pas ici.', 'not_reversible');
      const legs = m.transfer_id
        ? await trx.selectFrom('treasury_movement').selectAll().where('transfer_id', '=', m.transfer_id).where('reversed_by', 'is', null).forUpdate().execute()
        : [m];
      await this.reverseIn(trx, t, m, reason);
      await this.audit.tenant(trx, t.ctx, { action: 'treasury.movement_reversed', entityType: 'treasury_movement', entityId: id, data: { label: m.label, amount: Number(m.amount), reason } });
      return { ok: true };
    });
  }

  /**
   * Contre-passation d'un mouvement (et de l'autre jambe d'un virement), datée du jour.
   * Sert aussi aux autres modules qui annulent un mouvement qu'ils ont créé (achat comptant d'un bon de stock).
   */
  async reverseIn(trx: TenantTrx, t: TenantInfo, m: { id: string; transfer_id: string | null }, reason: string) {
    const legs = m.transfer_id
      ? await trx.selectFrom('treasury_movement').selectAll().where('transfer_id', '=', m.transfer_id).where('reversed_by', 'is', null).forUpdate().execute()
      : await trx.selectFrom('treasury_movement').selectAll().where('id', '=', m.id).where('reversed_by', 'is', null).forUpdate().execute();
    // Un virement s'annule en entier (ses deux jambes) ; la caisse refusera si les espèces ont déjà été dépensées.
    for (const leg of legs) {
      const r = await this.record(trx, t, {
        accountId: leg.account_id, date: today(), direction: leg.direction === 'in' ? 'out' : 'in', amount: Number(leg.amount), category: leg.category,
        label: `Contre-passation : ${leg.label} — ${reason}`, contactId: leg.contact_id, sourceType: 'reversal', reversalOf: leg.id, reference: leg.reference, counterpart: leg.counterpart_code,
      });
      await trx.updateTable('treasury_movement').set({ reversed_by: r.id }).where('id', '=', leg.id).execute();
    }
  }

  async summary(t: TenantInfo) {
    const accounts = await this.accounts(t);
    const by = (k: TreasuryKind) => accounts.filter((a) => a.kind === k).reduce((s, a) => s + a.balance, 0);
    return {
      total: accounts.reduce((s, a) => s + a.balance, 0), cash: by('cash'), bank: by('bank'), mobileMoney: by('mobile_money'),
      monthIn: accounts.reduce((s, a) => s + a.monthIn, 0), monthOut: accounts.reduce((s, a) => s + a.monthOut, 0),
      accounts: accounts.map((a) => ({ id: a.id, name: a.name, kind: a.kind, balance: a.balance })),
    };
  }
}

function addDaysIso(d: string, n: number) { return new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10); }
