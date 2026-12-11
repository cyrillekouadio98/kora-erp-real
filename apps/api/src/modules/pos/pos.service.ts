import { Injectable } from '@nestjs/common';
import { hash, verify } from '@node-rs/argon2';
import { sql } from 'kysely';
import { createHmac } from 'crypto';
import { safeEqual, sha256 } from '../../common/crypto';
import { badRequest, conflict, forbidden, locked, notFound } from '../../common/errors';
import { isUuid, uuidv7 } from '../../common/ids';
import { nextNumber } from '../../common/numbering';
import type { TenantInfo } from '../../common/request-context';
import { assertSiteAccess, inScope, workingSite } from '../../common/sites';
import { config as appConfig } from '../../config';
import { DatabaseService, setTenantContext, TenantTrx } from '../../db/database.service';
import type { MobileOperator, PosMethodType } from '../../db/schema';
import { ACCOUNTS, AccountingService, LineInput, POS_SALES, salesAccount } from '../accounting/accounting.service';
import { AuditService } from '../audit/audit.service';
import { logoDataUrl } from '../companies/company-logo';
import { MailService } from '../mail/mail.service';
import { today } from '../sales/sales.service';
import { StockService } from '../stock/stock.service';
import { EXPENSE_CATEGORIES, TreasuryService } from '../treasury/treasury.service';

const n = (v: string | number | null | undefined) => (v == null ? 0 : Number(v));
const franc = (v: number) => Math.round(v);
const round3 = (v: number) => Math.round(v * 1000) / 1000;
const fcfa = (v: number) => `${Math.round(v).toLocaleString('fr-FR')} FCFA`;

/** Mouvements de caisse : catégories de trésorerie proposées (la catégorie donne la contrepartie comptable). */
export const CASH_IN_CATEGORIES = ['transfer', 'other_income'] as const;
export const CASH_OUT_CATEGORIES = ['transfer', ...EXPENSE_CATEGORIES] as const;

export const OPERATORS: Record<MobileOperator, string> = { orange: 'Orange Money', mtn: 'MTN MoMo', moov: 'Moov Money', wave: 'Wave' };
const TYPE_KIND = { card: 'bank', bank_transfer: 'bank', mobile_money: 'mobile_money' } as const;

export interface ConfigInput {
  name: string; siteId?: string | null; warehouseId?: string | null; cashAccountId?: string | null; ticketPrefix?: string; maxDiscountPct?: number;
  printerWidth?: 58 | 80; autoPrint?: boolean; receiptHeader?: string | null; receiptFooter?: string | null; paymentMethodIds?: string[];
}
export interface MethodInput { name: string; type: Exclude<PosMethodType, 'cash'>; operator?: MobileOperator | null; treasuryAccountId?: string | null }
export interface OrderLineInput { productId: string; quantity: number; unitPrice?: number; discountPct?: number; discountAmount?: number }
export interface PaymentInput { methodId: string; amount: number; reference?: string | null }
export interface OrderInput {
  clientUuid: string; seq?: number; soldAt?: string; offline?: boolean; contactId?: string | null;
  lines: OrderLineInput[]; payments: PaymentInput[]; approval?: { userId: string; pin: string } | null; tabId?: string | null;
  /** Vente à emporter : la consigne des emballages liés aux articles est ajoutée au ticket. */
  deposit?: boolean;
}
export interface RefundInput {
  clientUuid: string; sessionId: string; reason: string; restock: boolean; lines: { lineId: string; quantity: number }[]; payments?: PaymentInput[];
  /** Moyen qui rembourse la totalité (à défaut de paiements détaillés ; espèces par défaut). */
  methodId?: string;
  seq?: number;
}

type Line = { productId: string; kind: 'good' | 'service'; description: string; unit: string | null; quantity: number; listPrice: number; unitPrice: number;
  discountPct: number; discountAmount: number; vatRate: number; ht: number; vat: number; ttc: number; originLineId?: string | null };

/**
 * Montants d'une ligne, prix TTC en francs entiers : brut = prix × quantité, remise (montant, sinon pourcentage),
 * TTC net, HT = TTC / (1 + taux) arrondi au franc, TVA = TTC − HT. La remise totale se mesure contre le prix catalogue.
 */
export function lineAmounts(l: { quantity: number; listPrice: number; unitPrice: number; discountPct?: number; discountAmount?: number; vatRate: number }) {
  const gross = franc(l.unitPrice * l.quantity);
  const discount = Math.min(gross, l.discountAmount ? franc(l.discountAmount) : franc((gross * (l.discountPct ?? 0)) / 100));
  const ttc = gross - discount;
  const ht = franc(ttc / (1 + l.vatRate / 100));
  const list = franc(l.listPrice * l.quantity);
  return { gross, discount, ttc, ht, vat: ttc - ht, reduction: Math.max(0, list - ttc), reductionPct: list ? (Math.max(0, list - ttc) / list) * 100 : 0 };
}

/**
 * Point de vente. Une vente de caisse (ticket) est enregistrée telle quelle, sans toucher au stock ni à la
 * comptabilité ; la clôture de la session sort le stock vendu, inscrit les encaissements nets en trésorerie et
 * passe une écriture récapitulative au journal des caisses. Rien de ce qui est vendu ne se modifie : un retour
 * (avoir) corrige un ticket.
 */
@Injectable()
export class PosService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, private readonly stock: StockService,
    private readonly accounting: AccountingService, private readonly treasury: TreasuryService, private readonly mail: MailService) {}

  // ================================================================== moyens de paiement
  /** Moyens par défaut, créés au premier accès : espèces et carte actifs, opérateurs mobile money et virement à activer. */
  async ensureMethods(trx: TenantTrx, t: TenantInfo) {
    const existing = await trx.selectFrom('payment_method').select('id').limit(1).execute();
    if (!existing.length) {
      const bank = t.entitlements.modules.includes('bank')
        ? await trx.selectFrom('treasury_account').select('id').where('kind', '=', 'bank').where('archived_at', 'is', null).orderBy('created_at').executeTakeFirst() : undefined;
      const rows: { name: string; type: PosMethodType; operator: MobileOperator | null; treasury_account_id: string | null; archived: boolean }[] = [
        { name: 'Espèces', type: 'cash', operator: null, treasury_account_id: null, archived: false },
        { name: 'Carte bancaire', type: 'card', operator: null, treasury_account_id: bank?.id ?? null, archived: !bank },
        ...(Object.entries(OPERATORS) as [MobileOperator, string][]).map(([op, name]) => ({ name, type: 'mobile_money' as const, operator: op, treasury_account_id: null, archived: true })),
        { name: 'Virement', type: 'bank_transfer', operator: null, treasury_account_id: bank?.id ?? null, archived: true },
      ];
      await trx.insertInto('payment_method').values(rows.map((r, i) => ({
        company_id: t.companyId, name: r.name, type: r.type, operator: r.operator, treasury_account_id: r.treasury_account_id, position: i, archived_at: r.archived ? new Date() : null,
      }))).onConflict((oc) => oc.doNothing()).execute(); // deux écrans ouverts en même temps : une seule création
    }
    // Caisse sans moyen autorisé (caisse reprise de l'ancien point de vente) : tous les moyens actifs.
    const bare = await trx.selectFrom('pos_config as c').select('c.id')
      .where((eb) => eb.not(eb.exists(eb.selectFrom('pos_config_payment_method as m').select('m.config_id').whereRef('m.config_id', '=', 'c.id').whereRef('m.company_id', '=', 'c.company_id')))).execute();
    if (bare.length) {
      const active = await trx.selectFrom('payment_method').select('id').where('archived_at', 'is', null).execute();
      if (active.length) await trx.insertInto('pos_config_payment_method').values(bare.flatMap((c) => active.map((m) => ({ company_id: t.companyId, config_id: c.id, payment_method_id: m.id })))).onConflict((oc) => oc.doNothing()).execute();
    }
  }

  private async methodRows(trx: TenantTrx) {
    return trx.selectFrom('payment_method as m').leftJoin('treasury_account as a', (j) => j.onRef('a.id', '=', 'm.treasury_account_id').onRef('a.company_id', '=', 'm.company_id'))
      .select(['m.id', 'm.name', 'm.type', 'm.operator', 'm.treasury_account_id as treasuryAccountId', 'a.name as accountName', 'a.ledger_code as ledgerCode', 'm.position', 'm.archived_at as archivedAt'])
      .orderBy('m.position').orderBy('m.name').execute();
  }

  async methods(t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => { await this.ensureMethods(trx, t); return this.methodRows(trx); });
  }

  /** Compte de trésorerie d'un moyen : celui indiqué (du bon type), ou un compte créé à son nom (« Wave », 552xxx). */
  private async methodAccount(trx: TenantTrx, t: TenantInfo, type: Exclude<PosMethodType, 'cash'>, name: string, accountId?: string | null) {
    const kind = TYPE_KIND[type];
    if (accountId) {
      if (!isUuid(accountId)) throw badRequest('Compte de trésorerie introuvable.', undefined, 'unknown_account');
      const a = await trx.selectFrom('treasury_account').select(['id', 'kind', 'name', 'archived_at']).where('id', '=', accountId).executeTakeFirst();
      if (!a || a.archived_at) throw badRequest('Compte de trésorerie introuvable ou archivé.', undefined, 'unknown_account');
      if (a.kind !== kind) throw badRequest(`« ${a.name} » n'est pas un compte ${kind === 'bank' ? 'bancaire' : 'mobile money'} : choisissez un compte du bon type.`, undefined, 'wrong_account_kind');
      return a.id;
    }
    if (kind === 'bank') throw badRequest('Choisissez le compte bancaire qui reçoit ces paiements.', undefined, 'account_required');
    const same = await trx.selectFrom('treasury_account').select('id').where('kind', '=', kind).where('name', '=', name).where('archived_at', 'is', null).executeTakeFirst();
    if (same) return same.id;
    return (await this.treasury.createAccountIn(trx, t, { kind, name }, workingSite(t))).id;
  }

  async createMethod(t: TenantInfo, input: MethodInput) {
    return this.db.tenant(t.ctx, async (trx) => {
      await this.ensureMethods(trx, t);
      if ((input.type === 'mobile_money') !== !!input.operator) throw badRequest('Un moyen mobile money indique son opérateur (Orange, MTN, Moov, Wave), et lui seul.', undefined, 'operator_required');
      if (await trx.selectFrom('payment_method').select('id').where('name', '=', input.name).executeTakeFirst()) throw conflict(`Un moyen de paiement s'appelle déjà « ${input.name} ».`, 'method_exists');
      const accountId = await this.methodAccount(trx, t, input.type, input.name, input.treasuryAccountId);
      const max = await trx.selectFrom('payment_method').select(sql<number>`coalesce(max(position), 0)`.as('p')).executeTakeFirstOrThrow();
      const m = await trx.insertInto('payment_method').values({ company_id: t.companyId, name: input.name, type: input.type, operator: input.operator ?? null, treasury_account_id: accountId, position: n(max.p) + 1 })
        .returning('id').executeTakeFirstOrThrow();
      await this.audit.tenant(trx, t.ctx, { action: 'pos.method_created', entityType: 'payment_method', entityId: m.id, data: { name: input.name, type: input.type } });
      return (await this.methodRows(trx)).find((x) => x.id === m.id);
    });
  }

  async updateMethod(t: TenantInfo, id: string, input: { name?: string; treasuryAccountId?: string | null; archived?: boolean; position?: number }) {
    if (!isUuid(id)) throw notFound('Moyen de paiement');
    return this.db.tenant(t.ctx, async (trx) => {
      const m = await trx.selectFrom('payment_method').selectAll().where('id', '=', id).executeTakeFirst();
      if (!m) throw notFound('Moyen de paiement');
      const patch: Record<string, unknown> = {};
      if (input.name && input.name !== m.name) {
        if (await trx.selectFrom('payment_method').select('id').where('name', '=', input.name).where('id', '!=', id).executeTakeFirst()) throw conflict(`Un moyen de paiement s'appelle déjà « ${input.name} ».`, 'method_exists');
        patch.name = input.name;
      }
      if (input.position !== undefined) patch.position = input.position;
      if (m.type !== 'cash' && (input.treasuryAccountId || (input.archived === false && !m.treasury_account_id))) {
        patch.treasury_account_id = await this.methodAccount(trx, t, m.type, (input.name ?? m.name), input.treasuryAccountId);
      }
      if (input.archived !== undefined) {
        if (input.archived && m.type === 'cash') throw conflict('Les espèces ne se désactivent pas : chaque caisse les encaisse.', 'cash_required');
        patch.archived_at = input.archived ? new Date() : null;
        // Un moyen activé est proposé sur toutes les caisses ; on le retire ensuite caisse par caisse.
        if (!input.archived && m.archived_at) {
          const configs = await trx.selectFrom('pos_config').select('id').execute();
          if (configs.length) await trx.insertInto('pos_config_payment_method').values(configs.map((c) => ({ company_id: t.companyId, config_id: c.id, payment_method_id: id }))).onConflict((oc) => oc.doNothing()).execute();
        }
      }
      if (Object.keys(patch).length) {
        await trx.updateTable('payment_method').set(patch).where('id', '=', id).execute();
        await this.audit.tenant(trx, t.ctx, { action: 'pos.method_updated', entityType: 'payment_method', entityId: id, data: { name: m.name, fields: Object.keys(patch) } });
      }
      return (await this.methodRows(trx)).find((x) => x.id === id);
    });
  }

  // ================================================================== caisses
  private async config(trx: TenantTrx, t: TenantInfo, id: string) {
    if (!isUuid(id)) throw notFound('Caisse');
    const c = await trx.selectFrom('pos_config').selectAll().where('id', '=', id).executeTakeFirst();
    if (!c) throw notFound('Caisse');
    assertSiteAccess(t, c.site_id);
    return c;
  }

  /** Compte de caisse : celui choisi (une caisse), sinon la première caisse active du site, de l'entreprise à défaut. */
  private async cashAccount(trx: TenantTrx, id: string | null | undefined, siteId: string) {
    if (id) {
      if (!isUuid(id)) throw badRequest('Compte de caisse introuvable.', undefined, 'unknown_account');
      const a = await trx.selectFrom('treasury_account').selectAll().where('id', '=', id).executeTakeFirst();
      if (!a) throw badRequest('Compte de caisse introuvable.', undefined, 'unknown_account');
      if (a.kind !== 'cash') throw badRequest('Les espèces d’une caisse vont sur un compte de caisse (pas une banque ni un mobile money).', undefined, 'not_cash');
      if (a.archived_at) throw conflict(`Le compte « ${a.name} » est archivé.`, 'account_archived');
      return a;
    }
    const a = await trx.selectFrom('treasury_account').selectAll().where('kind', '=', 'cash').where('archived_at', 'is', null)
      .orderBy(sql`site_id = ${siteId}`, 'desc').orderBy('created_at').executeTakeFirst();
    if (!a) throw badRequest('Aucun compte de caisse actif : créez-en un dans Trésorerie.', undefined, 'no_account');
    return a;
  }

  private async setMethods(trx: TenantTrx, t: TenantInfo, configId: string, ids: string[]) {
    const unique = [...new Set(ids)];
    const found = unique.length ? await trx.selectFrom('payment_method').select(['id', 'type', 'archived_at']).where('id', 'in', unique).execute() : [];
    if (found.length !== unique.length || found.some((m) => m.archived_at)) throw badRequest('Un moyen de paiement est introuvable ou désactivé.', undefined, 'unknown_method');
    if (!found.some((m) => m.type === 'cash')) throw badRequest('Une caisse accepte toujours les espèces.', undefined, 'cash_required');
    await trx.deleteFrom('pos_config_payment_method').where('config_id', '=', configId).execute();
    await trx.insertInto('pos_config_payment_method').values(unique.map((m) => ({ company_id: t.companyId, config_id: configId, payment_method_id: m }))).execute();
  }

  private configRows(trx: TenantTrx, t: TenantInfo) {
    return inScope(trx.selectFrom('pos_config as r')
      .innerJoin('site as s', (j) => j.onRef('s.id', '=', 'r.site_id').onRef('s.company_id', '=', 'r.company_id'))
      .innerJoin('warehouse as w', (j) => j.onRef('w.id', '=', 'r.warehouse_id').onRef('w.company_id', '=', 'r.company_id'))
      .innerJoin('treasury_account as a', (j) => j.onRef('a.id', '=', 'r.cash_account_id').onRef('a.company_id', '=', 'r.company_id'))
      .select(['r.id', 'r.name', 'r.site_id as siteId', 's.name as siteName', 'r.warehouse_id as warehouseId', 'w.name as warehouseName', 'r.cash_account_id as cashAccountId',
        'a.name as cashAccountName', 'r.ticket_prefix as ticketPrefix', 'r.last_ticket_seq as lastTicketSeq', 'r.max_discount_pct as maxDiscountPct', 'r.printer_width as printerWidth',
        'r.auto_print as autoPrint', 'r.receipt_header as receiptHeader', 'r.receipt_footer as receiptFooter', 'r.archived_at as archivedAt',
        (eb) => eb.selectFrom('pos_config_payment_method as m').select(sql<string[]>`array_agg(m.payment_method_id)`.as('x')).whereRef('m.config_id', '=', 'r.id').whereRef('m.company_id', '=', 'r.company_id').as('paymentMethodIds')]), t, 'r.site_id');
  }

  private configOut<T extends { maxDiscountPct: string; paymentMethodIds: string[] | null }>(c: T) {
    return { ...c, maxDiscountPct: n(c.maxDiscountPct), paymentMethodIds: c.paymentMethodIds ?? [] };
  }

  async configs(t: TenantInfo, includeArchived = false) {
    return this.db.tenant(t.ctx, async (trx) => {
      await this.ensureMethods(trx, t);
      const rows = await this.configRows(trx, t).$if(!includeArchived, (q) => q.where('r.archived_at', 'is', null)).orderBy('r.name').execute();
      const open = await this.sessionRows(trx, t).where('x.status', '!=', 'closed').execute();
      return rows.map((r) => ({ ...this.configOut(r), session: this.sessionOut(open.find((o) => o.configId === r.id)) ?? null }));
    });
  }

  async getConfig(t: TenantInfo, id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      await this.config(trx, t, id);
      await this.ensureMethods(trx, t);
      return this.configOut(await this.configRows(trx, t).where('r.id', '=', id).executeTakeFirstOrThrow());
    });
  }

  private async freePrefix(trx: TenantTrx) {
    const used = new Set((await trx.selectFrom('pos_config').select('ticket_prefix').execute()).map((r) => r.ticket_prefix));
    for (let i = 1; ; i++) if (!used.has(`C${i}`)) return `C${i}`;
  }

  async createConfig(t: TenantInfo, input: ConfigInput) {
    return this.db.tenant(t.ctx, async (trx) => {
      await this.ensureMethods(trx, t);
      const siteId = input.siteId ?? workingSite(t) ?? (await trx.selectFrom('site').select('id').where('is_default', '=', true).executeTakeFirstOrThrow()).id;
      assertSiteAccess(t, siteId);
      const w = await this.stock.warehouseFor(trx, t, input.warehouseId ?? null, siteId);
      if (w.site_id !== siteId) throw badRequest('Cet entrepôt appartient à un autre site que la caisse.', undefined, 'warehouse_other_site');
      const a = await this.cashAccount(trx, input.cashAccountId, siteId);
      if (await trx.selectFrom('pos_config').select('id').where('name', '=', input.name).executeTakeFirst()) throw conflict(`Une caisse s’appelle déjà « ${input.name} ».`, 'register_exists');
      const prefix = input.ticketPrefix ?? await this.freePrefix(trx);
      if (await trx.selectFrom('pos_config').select('id').where('ticket_prefix', '=', prefix).executeTakeFirst()) throw conflict(`Le préfixe ${prefix} est déjà celui d'une autre caisse.`, 'prefix_taken');
      const r = await trx.insertInto('pos_config').values({
        company_id: t.companyId, site_id: siteId, name: input.name, warehouse_id: w.id, cash_account_id: a.id, ticket_prefix: prefix,
        max_discount_pct: input.maxDiscountPct ?? 10, printer_width: input.printerWidth ?? 80, auto_print: input.autoPrint ?? false,
        receipt_header: input.receiptHeader ?? null, receipt_footer: input.receiptFooter ?? null,
      }).returning('id').executeTakeFirstOrThrow();
      const ids = input.paymentMethodIds ?? (await trx.selectFrom('payment_method').select('id').where('archived_at', 'is', null).execute()).map((m) => m.id);
      await this.setMethods(trx, t, r.id, ids);
      await this.audit.tenant(trx, t.ctx, { action: 'pos.register_created', entityType: 'pos_config', entityId: r.id, data: { name: input.name, warehouse: w.name, cashAccount: a.name, prefix } });
      return { id: r.id };
    });
  }

  async updateConfig(t: TenantInfo, id: string, input: Partial<ConfigInput> & { archived?: boolean }) {
    return this.db.tenant(t.ctx, async (trx) => {
      const r = await this.config(trx, t, id);
      const patch: Record<string, unknown> = {};
      if (input.name && input.name !== r.name) {
        if (await trx.selectFrom('pos_config').select('id').where('name', '=', input.name).where('id', '!=', id).executeTakeFirst()) throw conflict(`Une caisse s’appelle déjà « ${input.name} ».`, 'register_exists');
        patch.name = input.name;
      }
      const busy = await trx.selectFrom('pos_session').select('number').where('config_id', '=', id).where('status', '!=', 'closed').executeTakeFirst();
      if (input.warehouseId && input.warehouseId !== r.warehouse_id) {
        // Le stock vendu sort à la clôture, de l'entrepôt de la caisse : on n'en change pas pendant une session.
        if (busy) throw conflict(`La session ${busy.number} est en cours : changez d'entrepôt après sa clôture.`, 'session_open');
        const w = await this.stock.warehouseFor(trx, t, input.warehouseId, r.site_id);
        if (w.site_id !== r.site_id) throw badRequest('Cet entrepôt appartient à un autre site que la caisse.', undefined, 'warehouse_other_site');
        patch.warehouse_id = w.id;
      }
      if (input.cashAccountId && input.cashAccountId !== r.cash_account_id) {
        if (busy) throw conflict(`La session ${busy.number} est en cours : changez de compte de caisse après sa clôture.`, 'session_open');
        patch.cash_account_id = (await this.cashAccount(trx, input.cashAccountId, r.site_id)).id;
      }
      if (input.ticketPrefix && input.ticketPrefix !== r.ticket_prefix) {
        if (r.last_ticket_seq > 0) throw conflict('Cette caisse a déjà émis des tickets : son préfixe ne change plus (les numéros doivent se suivre).', 'prefix_locked');
        if (await trx.selectFrom('pos_config').select('id').where('ticket_prefix', '=', input.ticketPrefix).executeTakeFirst()) throw conflict(`Le préfixe ${input.ticketPrefix} est déjà celui d'une autre caisse.`, 'prefix_taken');
        patch.ticket_prefix = input.ticketPrefix;
      }
      const map = { maxDiscountPct: 'max_discount_pct', printerWidth: 'printer_width', autoPrint: 'auto_print', receiptHeader: 'receipt_header', receiptFooter: 'receipt_footer' } as const;
      for (const [k, col] of Object.entries(map)) if ((input as any)[k] !== undefined) patch[col] = (input as any)[k];
      if (input.archived !== undefined) {
        if (input.archived && busy) throw conflict('Une session est en cours sur cette caisse : clôturez-la avant de l’archiver.', 'session_open');
        patch.archived_at = input.archived ? new Date() : null;
      }
      if (Object.keys(patch).length) await trx.updateTable('pos_config').set(patch).where('id', '=', id).execute();
      if (input.paymentMethodIds) await this.setMethods(trx, t, id, input.paymentMethodIds);
      if (Object.keys(patch).length || input.paymentMethodIds) {
        await this.audit.tenant(trx, t.ctx, { action: 'pos.register_updated', entityType: 'pos_config', entityId: id, data: { name: r.name, fields: [...Object.keys(patch), ...(input.paymentMethodIds ? ['payment_methods'] : [])] } });
      }
      return { id };
    });
  }

  /**
   * Catalogue de la caisse : articles actifs avec prix TTC, catégorie, code-barres et stock disponible
   * (stock de l'entrepôt moins ce que les sessions non clôturées ont déjà vendu, plus les retours remis en stock).
   */
  async catalog(t: TenantInfo, configId: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const r = await this.config(trx, t, configId);
      const rows = await trx.selectFrom('product as p')
        .leftJoin('stock_level as sl', (j) => j.onRef('sl.product_id', '=', 'p.id').onRef('sl.company_id', '=', 'p.company_id').on('sl.warehouse_id', '=', r.warehouse_id))
        .leftJoin('product_category as c', (j) => j.onRef('c.id', '=', 'p.category_id').onRef('c.company_id', '=', 'p.company_id'))
        .leftJoin('product_photo as ph', (j) => j.onRef('ph.product_id', '=', 'p.id').onRef('ph.company_id', '=', 'p.company_id'))
        .select(['p.id', 'p.code', 'p.barcode', 'p.name', 'p.kind', 'p.unit', 'c.name as category', 'p.category_id as categoryId', 'p.sale_price as salePrice', 'p.vat_rate as vatRate',
          'p.track_stock as trackStock', 'sl.quantity as stock', 'ph.updated_at as photoAt'])
        .where('p.archived_at', 'is', null).where('p.pos_available', '=', true).where((eb) => eb.or([eb('p.site_id', 'is', null), eb('p.site_id', '=', r.site_id)]))
        .orderBy('p.name').limit(5000).execute();
      const pending = await this.pendingStock(trx, r.warehouse_id);
      const links = t.features.has('deposits') ? await trx.selectFrom('product_deposit as d').innerJoin('deposit_item as i', (j) => j.onRef('i.id', '=', 'd.item_id').onRef('i.company_id', '=', 'd.company_id'))
        .select(['d.product_id', 'd.item_id', 'd.quantity', 'i.name', 'i.unit_price']).where('i.archived_at', 'is', null).execute() : [];
      return rows.map((p) => ({
        deposit: ((k) => (k ? { itemId: k.item_id, name: k.name, quantity: n(k.quantity), unitPrice: n(k.unit_price) } : null))(links.find((k) => k.product_id === p.id)),
        id: p.id, code: p.code, barcode: p.barcode, name: p.name, kind: p.kind, unit: p.unit, category: p.category, categoryId: p.categoryId, vatRate: n(p.vatRate),
        photo: p.photoAt ? `/company/products/${p.id}/photo?v=${new Date(p.photoAt).getTime()}` : null,
        price: franc(n(p.salePrice) * (1 + n(p.vatRate) / 100)),
        stock: p.kind === 'good' && p.trackStock ? round3(n(p.stock) - (pending.get(p.id) ?? 0)) : null,
      }));
    });
  }

  /** Quantités vendues (moins les retours remis en stock) par les sessions non clôturées des caisses d'un entrepôt. */
  private async pendingStock(trx: TenantTrx, warehouseId: string, productIds?: string[]) {
    const rows = await trx.selectFrom('pos_order_line as l')
      .innerJoin('pos_order as o', (j) => j.onRef('o.id', '=', 'l.order_id').onRef('o.company_id', '=', 'l.company_id'))
      .innerJoin('pos_session as s', (j) => j.onRef('s.id', '=', 'o.session_id').onRef('s.company_id', '=', 'o.company_id'))
      .innerJoin('pos_config as c', (j) => j.onRef('c.id', '=', 's.config_id').onRef('c.company_id', '=', 's.company_id'))
      .select(['l.product_id', sql<string>`sum(CASE WHEN o.type = 'sale' THEN l.quantity WHEN o.restock THEN -l.quantity ELSE 0 END)`.as('q')])
      .where('s.status', '!=', 'closed').where('c.warehouse_id', '=', warehouseId)
      .$if(!!productIds?.length, (q) => q.where('l.product_id', 'in', productIds!))
      .groupBy('l.product_id').execute();
    return new Map(rows.map((r) => [r.product_id, n(r.q)]));
  }

  // ================================================================== sessions
  private sessionRows(trx: TenantTrx, t: TenantInfo) {
    return inScope(trx.selectFrom('pos_session as x')
      .innerJoin('pos_config as r', (j) => j.onRef('r.id', '=', 'x.config_id').onRef('r.company_id', '=', 'x.company_id'))
      .innerJoin('user_account as u', 'u.id', 'x.opened_by')
      .leftJoin('user_account as cu', 'cu.id', 'x.closed_by')
      .leftJoin('user_account as ku', 'ku.id', 'x.counted_by')
      .select(['x.id', 'x.number', 'x.status', 'x.legacy', 'x.config_id as configId', 'r.name as configName', 'x.site_id as siteId', 'x.opening_float as openingFloat',
        'x.opened_by as openedById', 'u.full_name as openedBy', 'x.opened_at as openedAt', 'x.expected_cash as expectedCash', 'x.counted_cash as countedCash',
        'x.difference', 'x.closing_note as closingNote', 'ku.full_name as countedBy', 'x.counted_at as countedAt', 'cu.full_name as closedBy', 'x.closed_at as closedAt', 'x.entry_id as entryId',
        (eb) => eb.selectFrom('pos_order as o').select(eb.fn.countAll<string>().as('c')).whereRef('o.session_id', '=', 'x.id').whereRef('o.company_id', '=', 'x.company_id').where('o.type', '=', 'sale').as('tickets'),
        (eb) => eb.selectFrom('pos_order as o').select(sql<string>`coalesce(sum(CASE WHEN o.type = 'sale' THEN o.total_ttc ELSE -o.total_ttc END), 0)`.as('v'))
          .whereRef('o.session_id', '=', 'x.id').whereRef('o.company_id', '=', 'x.company_id').as('total')]), t, 'x.site_id');
  }

  private sessionOut<T extends { openingFloat: string; expectedCash: string | null; countedCash: string | null; difference: string | null; tickets: string | null; total: string | null }>(s?: T) {
    if (!s) return undefined;
    return { ...s, openingFloat: n(s.openingFloat), expectedCash: s.expectedCash == null ? null : n(s.expectedCash), countedCash: s.countedCash == null ? null : n(s.countedCash),
      difference: s.difference == null ? null : n(s.difference), tickets: n(s.tickets), total: n(s.total) };
  }

  async sessions(t: TenantInfo, f: { configId?: string; status?: 'open' | 'closing' | 'closed'; from?: string; to?: string }) {
    return this.db.tenant(t.ctx, async (trx) => {
      let q = this.sessionRows(trx, t).orderBy('x.opened_at', 'desc').limit(500);
      if (f.configId) q = q.where('x.config_id', '=', f.configId);
      if (f.status) q = q.where('x.status', '=', f.status);
      if (f.from) q = q.where(sql`x.opened_at::date`, '>=', f.from);
      if (f.to) q = q.where(sql`x.opened_at::date`, '<=', f.to);
      return (await q.execute()).map((s) => this.sessionOut(s)!);
    });
  }

  private async session(trx: TenantTrx, t: TenantInfo, id: string, lock = false) {
    if (!isUuid(id)) throw notFound('Session de caisse');
    const s = await trx.selectFrom('pos_session').selectAll().where('id', '=', id).$if(lock, (q) => q.forUpdate()).executeTakeFirst();
    if (!s) throw notFound('Session de caisse');
    assertSiteAccess(t, s.site_id);
    return s;
  }

  /** Ce que l'appareil garde pour vendre, y compris hors ligne : caisse, moyens, catalogue et dernier numéro. */
  private async deviceKit(trx: TenantTrx, t: TenantInfo, sessionId: string) {
    const s = this.sessionOut(await this.sessionRows(trx, t).where('x.id', '=', sessionId).executeTakeFirstOrThrow())!;
    const c = this.configOut(await this.configRows(trx, t).where('r.id', '=', s.configId).executeTakeFirstOrThrow());
    const methods = (await this.methodRows(trx)).filter((m) => !m.archivedAt && c.paymentMethodIds.includes(m.id)).map((m) => ({ id: m.id, name: m.name, type: m.type, operator: m.operator }));
    const site = await trx.selectFrom('site').select(['name', 'address', 'phone']).where('id', '=', c.siteId).executeTakeFirstOrThrow();
    return { session: s, config: c, methods, company: await this.header(trx, t), site };
  }

  async openSession(t: TenantInfo, configId: string, input: { openingFloat: number }) {
    return this.db.tenant(t.ctx, async (trx) => {
      const r = await this.config(trx, t, configId);
      if (r.archived_at) throw conflict(`La caisse « ${r.name} » est archivée.`, 'register_archived');
      await this.ensureMethods(trx, t);
      const open = await trx.selectFrom('pos_session as x').innerJoin('user_account as u', 'u.id', 'x.opened_by').select(['x.number', 'x.status', 'u.full_name'])
        .where('x.config_id', '=', configId).where('x.status', '!=', 'closed').executeTakeFirst();
      if (open) throw conflict(`La caisse « ${r.name} » a déjà une session ${open.status === 'open' ? 'ouverte' : 'en clôture'} (${open.number}, ${open.full_name}).`, 'session_open');
      const number = await nextNumber(trx, t.companyId, 'pos_session', 'SES', Number(today().slice(0, 4)));
      const s = await trx.insertInto('pos_session').values({
        company_id: t.companyId, site_id: r.site_id, config_id: r.id, number, opening_float: input.openingFloat, opened_by: t.ctx.userId,
        expected_cash: null, counted_cash: null, difference: null, closing_note: null, closed_by: null, closed_at: null, counted_by: null, counted_at: null, entry_id: null,
      }).returning('id').executeTakeFirstOrThrow();
      await this.audit.tenant(trx, t.ctx, { action: 'pos.session_opened', entityType: 'pos_session', entityId: s.id, data: { number, register: r.name, openingFloat: input.openingFloat } });
      return this.deviceKit(trx, t, s.id);
    });
  }

  async sessionKit(t: TenantInfo, id: string) {
    return this.db.tenant(t.ctx, async (trx) => { await this.session(trx, t, id); return this.deviceKit(trx, t, id); });
  }

  /** Espèces attendues dans le tiroir : fond + espèces des ventes − espèces rendues aux retours + entrées − sorties. */
  private async expectedCash(trx: TenantTrx, sessionId: string, openingFloat: number) {
    const pay = await trx.selectFrom('pos_payment as p')
      .innerJoin('pos_order as o', (j) => j.onRef('o.id', '=', 'p.order_id').onRef('o.company_id', '=', 'p.company_id'))
      .innerJoin('payment_method as m', (j) => j.onRef('m.id', '=', 'p.payment_method_id').onRef('m.company_id', '=', 'p.company_id'))
      .select(sql<string>`coalesce(sum(CASE WHEN o.type = 'sale' THEN p.amount ELSE -p.amount END), 0)`.as('v'))
      .where('o.session_id', '=', sessionId).where('m.type', '=', 'cash').executeTakeFirstOrThrow();
    const moves = await trx.selectFrom('pos_cash_move').select(sql<string>`coalesce(sum(CASE WHEN direction = 'in' THEN amount ELSE -amount END), 0)`.as('v'))
      .where('session_id', '=', sessionId).executeTakeFirstOrThrow();
    return openingFloat + n(pay.v) + n(moves.v);
  }

  private assertOwnOrManager(t: TenantInfo, s: { opened_by: string }, what: string) {
    if (s.opened_by !== t.ctx.userId && !t.permissions.has('pos.session_close')) throw forbidden(`Seul le caissier de la session, ou un responsable, peut ${what}.`);
  }

  /** Comptage du tiroir : la session passe « en clôture », la vente s'arrête ; un responsable valide ensuite. */
  async countSession(t: TenantInfo, id: string, input: { countedCash: number; note?: string | null }) {
    return this.db.tenant(t.ctx, async (trx) => {
      const s = await this.session(trx, t, id, true);
      if (s.status === 'closed') throw conflict(`La session ${s.number} est clôturée.`, 'session_closed');
      this.assertOwnOrManager(t, s, 'compter le tiroir');
      const expected = await this.expectedCash(trx, id, n(s.opening_float));
      const difference = franc(input.countedCash - expected);
      await trx.updateTable('pos_session').set({ status: 'closing', expected_cash: expected, counted_cash: input.countedCash, difference, closing_note: input.note ?? null, counted_by: t.ctx.userId, counted_at: new Date() })
        .where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'pos.session_counted', entityType: 'pos_session', entityId: id, data: { number: s.number, expected, counted: input.countedCash, difference } });
      return { id, status: 'closing', expectedCash: expected, countedCash: input.countedCash, difference };
    });
  }

  /** Reprise de la vente après un comptage (erreur de comptage, client de dernière minute). */
  async reopenSession(t: TenantInfo, id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const s = await this.session(trx, t, id, true);
      if (s.status !== 'closing') throw conflict(`La session ${s.number} n'est pas en clôture.`, 'invalid_state');
      this.assertOwnOrManager(t, s, 'reprendre la vente');
      await trx.updateTable('pos_session').set({ status: 'open', expected_cash: null, counted_cash: null, difference: null, counted_by: null, counted_at: null }).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'pos.session_reopened', entityType: 'pos_session', entityId: id, data: { number: s.number } });
      return { id, status: 'open' };
    });
  }

  /**
   * Validation de la clôture par un responsable : sortie du stock vendu (et rentrée des retours), encaissements nets
   * en trésorerie, écriture récapitulative au journal CA (D 571/521/552 par moyen, C 701/706 et 4431), mouvements de
   * caisse et écart de comptage. Tout se fait dans la même transaction : un stock insuffisant bloque la clôture entière.
   */
  async closeSession(t: TenantInfo, id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const s = await this.session(trx, t, id, true);
      if (s.status === 'closed') throw conflict(`La session ${s.number} est déjà clôturée.`, 'session_closed');
      if (s.status !== 'closing') throw conflict(`Le tiroir de la session ${s.number} n'est pas encore compté : le caissier saisit d'abord son comptage.`, 'not_counted');
      const r = await trx.selectFrom('pos_config').selectAll().where('id', '=', s.config_id).executeTakeFirstOrThrow();
      // Le comptage a pu précéder un retour ou un mouvement : on recalcule les espèces attendues.
      const expected = await this.expectedCash(trx, id, n(s.opening_float));
      const difference = franc(n(s.counted_cash) - expected);
      const date = today();
      const label = `${r.name} — session ${s.number}`;

      // 1. Stock : retours remis en stock d'abord, ventes ensuite (contrôle global avant tout mouvement).
      const qty = await trx.selectFrom('pos_order_line as l').innerJoin('pos_order as o', (j) => j.onRef('o.id', '=', 'l.order_id').onRef('o.company_id', '=', 'l.company_id'))
        .innerJoin('product as p', (j) => j.onRef('p.id', '=', 'l.product_id').onRef('p.company_id', '=', 'l.company_id'))
        .select(['l.product_id', 'p.name', sql<string>`sum(CASE WHEN o.type = 'sale' THEN l.quantity ELSE 0 END)`.as('sold'), sql<string>`sum(CASE WHEN o.type = 'refund' AND o.restock THEN l.quantity ELSE 0 END)`.as('back')])
        .where('o.session_id', '=', id).where('p.kind', '=', 'good').where('p.track_stock', '=', true).groupBy(['l.product_id', 'p.name']).execute();
      for (const q of qty) if (n(q.back) > 0) await this.stock.move(trx, t, { productId: q.product_id, warehouseId: r.warehouse_id, direction: 'in', quantity: round3(n(q.back)), date, reason: 'sale_return', sourceId: id, label: `Retours ${label}` });
      const short: string[] = [];
      for (const q of qty) {
        const have = n((await trx.selectFrom('stock_level').select('quantity').where('product_id', '=', q.product_id).where('warehouse_id', '=', r.warehouse_id).executeTakeFirst())?.quantity);
        if (n(q.sold) > have + 1e-9) short.push(`${q.name} (en stock ${have.toLocaleString('fr-FR')}, vendu ${n(q.sold).toLocaleString('fr-FR')})`);
      }
      if (short.length) {
        throw conflict(`Stock insuffisant pour clôturer : ${short.join(' ; ')}. Enregistrez l'achat, le transfert ou l'inventaire manquant dans Stocks, puis validez à nouveau la clôture.`, 'insufficient_stock');
      }
      for (const q of qty) if (n(q.sold) > 0) await this.stock.move(trx, t, { productId: q.product_id, warehouseId: r.warehouse_id, direction: 'out', quantity: round3(n(q.sold)), date, reason: 'sale', sourceId: id, label: `Ventes ${label}` });

      // 2. Encaissements nets par compte de trésorerie (espèces : le compte de caisse de la caisse).
      const pays = await trx.selectFrom('pos_payment as p').innerJoin('pos_order as o', (j) => j.onRef('o.id', '=', 'p.order_id').onRef('o.company_id', '=', 'p.company_id'))
        .innerJoin('payment_method as m', (j) => j.onRef('m.id', '=', 'p.payment_method_id').onRef('m.company_id', '=', 'p.company_id'))
        .select(['m.id', 'm.name', 'm.type', 'm.treasury_account_id', sql<string>`sum(CASE WHEN o.type = 'sale' THEN p.amount ELSE -p.amount END)`.as('net')])
        .where('o.session_id', '=', id).groupBy(['m.id', 'm.name', 'm.type', 'm.treasury_account_id']).execute();
      const byAccount = new Map<string, { net: number; names: string[] }>();
      for (const p of pays) {
        const acc = p.type === 'cash' ? r.cash_account_id : p.treasury_account_id;
        if (!acc) throw conflict(`Le moyen de paiement « ${p.name} » n'a pas de compte de trésorerie : choisissez-en un dans les réglages de la caisse.`, 'method_without_account');
        const cur = byAccount.get(acc) ?? { net: 0, names: [] };
        cur.net += n(p.net); cur.names.push(p.name); byAccount.set(acc, cur);
      }
      const accounts = byAccount.size ? await trx.selectFrom('treasury_account').select(['id', 'ledger_code', 'name']).where('id', 'in', [...byAccount.keys()]).execute() : [];

      // 3. Écriture récapitulative : un débit (ou crédit) par compte de trésorerie, ventes HT par nature et TVA nettes.
      const sales = await trx.selectFrom('pos_order_line as l').innerJoin('pos_order as o', (j) => j.onRef('o.id', '=', 'l.order_id').onRef('o.company_id', '=', 'l.company_id'))
        .innerJoin('product as p', (j) => j.onRef('p.id', '=', 'l.product_id').onRef('p.company_id', '=', 'l.company_id'))
        .leftJoin('product_category as c', (j) => j.onRef('c.id', '=', 'p.category_id').onRef('c.company_id', '=', 'p.company_id'))
        .select(['l.product_kind', 'c.sales_account', 'l.vat_rate', sql<string>`sum(CASE WHEN o.type = 'sale' THEN l.total_ht ELSE -l.total_ht END)`.as('ht'), sql<string>`sum(CASE WHEN o.type = 'sale' THEN l.total_vat ELSE -l.total_vat END)`.as('vat')])
        .where('o.session_id', '=', id).groupBy(['l.product_kind', 'c.sales_account', 'l.vat_rate']).execute();
      const side = (v: number) => (v >= 0 ? { debit: v } : { credit: -v });
      const lines: LineInput[] = [];
      for (const a of accounts) { const x = byAccount.get(a.id)!; lines.push({ account: a.ledger_code, label: `${label} — ${x.names.join(', ')}`, ...side(x.net) }); }
      const revenue = new Map<string, number>(); const vat = new Map<number, number>();
      for (const l of sales) {
        const acc = salesAccount({ sales_account: l.sales_account, kind: l.product_kind });
        revenue.set(acc, (revenue.get(acc) ?? 0) + n(l.ht));
        vat.set(n(l.vat_rate), (vat.get(n(l.vat_rate)) ?? 0) + n(l.vat));
      }
      for (const [acc, v] of revenue) lines.push({ account: acc, label: `${label} — ventes`, ...side(-v) });
      for (const [rate, v] of vat) lines.push({ account: ACCOUNTS.vatCollected, label: `TVA facturée ${rate} % — ${s.number}`, ...side(-v) });
      // Consignes encaissées avec les ventes : dette envers les clients (4194), pas un produit.
      const dep = n((await trx.selectFrom('pos_order').select(sql<string>`coalesce(sum(deposit_total) FILTER (WHERE type = 'sale'), 0)`.as('v')).where('session_id', '=', id).executeTakeFirstOrThrow()).v);
      if (dep) {
        if (!(await trx.selectFrom('ledger_account').select('code').where('code', '=', '419400').executeTakeFirst())) {
          await trx.insertInto('ledger_account').values({ company_id: t.companyId, code: '419400', name: 'Clients, dettes pour emballages et matériel consignés' }).execute();
        }
        lines.push({ account: '419400', label: `${label} — consignes d'emballages`, ...side(-dep) });
      }
      const entry = lines.some((l) => (l.debit ?? 0) || (l.credit ?? 0))
        ? await this.accounting.postEntry(trx, t, { journal: 'CA', date, label, reference: s.number, sourceType: 'pos_session', sourceId: id, lines }) : null;

      // 4. Trésorerie : encaissements nets (sans écriture propre), puis entrées, sorties et écart du tiroir.
      for (const a of accounts) {
        const x = byAccount.get(a.id)!;
        if (!x.net) continue;
        await this.treasury.record(trx, t, { accountId: a.id, date, direction: x.net > 0 ? 'in' : 'out', amount: Math.abs(x.net), category: POS_SALES, label: `${label} — ${x.names.join(', ')}`, sourceType: 'pos_session', sourceId: id, reference: s.number });
      }
      const moves = await trx.selectFrom('pos_cash_move').selectAll().where('session_id', '=', id).orderBy('direction').orderBy('created_at').execute();
      for (const m of moves) {
        await this.treasury.record(trx, t, { accountId: r.cash_account_id, date, direction: m.direction, amount: n(m.amount), category: m.category, label: `${m.reason} (${label})`, sourceType: 'pos_session', sourceId: id, reference: s.number });
      }
      if (difference !== 0) {
        await this.treasury.record(trx, t, {
          accountId: r.cash_account_id, date, direction: difference > 0 ? 'in' : 'out', amount: Math.abs(difference), category: 'cash_difference', sourceType: 'cash_count', sourceId: id,
          label: `Écart de caisse ${s.number} — ${r.name} (compté ${fcfa(n(s.counted_cash))}, attendu ${fcfa(expected)})${s.closing_note ? ` — ${s.closing_note}` : ''}`,
        });
      }
      await trx.updateTable('pos_session').set({ status: 'closed', expected_cash: expected, difference, closed_by: t.ctx.userId, closed_at: new Date(), entry_id: entry?.id ?? null }).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'pos.session_closed', entityType: 'pos_session', entityId: id, data: { number: s.number, register: r.name, expected, counted: n(s.counted_cash), difference, entry: entry?.number ?? null } });
      return { id, status: 'closed', expectedCash: expected, countedCash: n(s.counted_cash), difference, entryNumber: entry?.number ?? null };
    });
  }

  // ================================================================== mouvements de caisse
  async cashMoves(t: TenantInfo, sessionId: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      await this.session(trx, t, sessionId);
      return (await trx.selectFrom('pos_cash_move as m').innerJoin('user_account as u', 'u.id', 'm.created_by')
        .select(['m.id', 'm.direction', 'm.category', 'm.amount', 'm.reason', 'm.created_at as createdAt', 'u.full_name as createdBy'])
        .where('m.session_id', '=', sessionId).orderBy('m.created_at').execute()).map((m) => ({ ...m, amount: n(m.amount) }));
    });
  }

  async addCashMove(t: TenantInfo, sessionId: string, input: { direction: 'in' | 'out'; category: string; amount: number; reason: string }) {
    const allowed: readonly string[] = input.direction === 'in' ? CASH_IN_CATEGORIES : CASH_OUT_CATEGORIES;
    if (!allowed.includes(input.category)) throw badRequest('Catégorie de mouvement non proposée pour ce sens.', undefined, 'invalid_category');
    return this.db.tenant(t.ctx, async (trx) => {
      const s = await this.session(trx, t, sessionId, true);
      if (s.status !== 'open') throw conflict(`La session ${s.number} n'est pas ouverte.`, 'session_closed');
      this.assertOwnOrManager(t, s, 'saisir un mouvement de caisse');
      if (input.direction === 'out') {
        const available = await this.expectedCash(trx, sessionId, n(s.opening_float));
        if (input.amount > available) throw conflict(`Le tiroir ne contient que ${fcfa(available)} : sortie de ${fcfa(input.amount)} impossible.`, 'insufficient_cash');
      }
      const m = await trx.insertInto('pos_cash_move').values({ company_id: t.companyId, site_id: s.site_id, session_id: sessionId, direction: input.direction, category: input.category, amount: input.amount, reason: input.reason, created_by: t.ctx.userId })
        .returning('id').executeTakeFirstOrThrow();
      await this.audit.tenant(trx, t.ctx, { action: 'pos.cash_move', entityType: 'pos_session', entityId: sessionId, data: { number: s.number, direction: input.direction, category: input.category, amount: input.amount, reason: input.reason } });
      return { id: m.id };
    });
  }

  // ================================================================== réglages
  /** Les caissiers peuvent-ils créer des articles depuis la caisse ? (droit products.create du rôle standard Caissier) */
  async settings(t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const r = await trx.selectFrom('role').select('permissions').where('is_system', '=', true).where('key', '=', 'cashier').executeTakeFirst();
      return { cashierCreatesProducts: !!r?.permissions.includes('products.create') };
    });
  }

  async setSettings(t: TenantInfo, input: { cashierCreatesProducts: boolean }) {
    return this.db.tenant(t.ctx, async (trx) => {
      const r = await trx.selectFrom('role').select(['id', 'permissions']).where('is_system', '=', true).where('key', '=', 'cashier').executeTakeFirst();
      if (!r) throw notFound('Rôle Caissier');
      const has = r.permissions.includes('products.create');
      if (has !== input.cashierCreatesProducts) {
        const permissions = input.cashierCreatesProducts ? [...r.permissions, 'products.create'].sort() : r.permissions.filter((p) => p !== 'products.create');
        await trx.updateTable('role').set({ permissions, updated_at: new Date() }).where('id', '=', r.id).execute();
        await this.audit.tenant(trx, t.ctx, { action: 'pos.settings_updated', entityType: 'role', entityId: r.id, data: { cashierCreatesProducts: input.cashierCreatesProducts } });
      }
      return { cashierCreatesProducts: input.cashierCreatesProducts };
    });
  }

  // ================================================================== code responsable
  async setPin(t: TenantInfo, pin: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const pin_hash = await hash(pin);
      await trx.insertInto('pos_pin').values({ company_id: t.companyId, user_id: t.ctx.userId, pin_hash, failures: 0, locked_until: null })
        .onConflict((oc) => oc.columns(['company_id', 'user_id']).doUpdateSet({ pin_hash, failures: 0, locked_until: null, updated_at: new Date() })).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'pos.pin_set', entityType: 'user_account', entityId: t.ctx.userId, data: {} });
      return { ok: true };
    });
  }

  /** Responsables qui peuvent valider une remise sur place : droit pos.discount_override et code défini. */
  private async managerRows(trx: TenantTrx) {
    return trx.selectFrom('pos_pin as p').innerJoin('company_membership as m', (j) => j.onRef('m.user_id', '=', 'p.user_id').onRef('m.company_id', '=', 'p.company_id'))
      .innerJoin('user_account as u', 'u.id', 'p.user_id')
      .select(['u.id', 'u.full_name as name', 'p.pin_hash', 'p.failures', 'p.locked_until'])
      .where('m.status', '=', 'active')
      .where((eb) => eb.or([eb('m.is_owner', '=', true), eb.exists(eb.selectFrom('membership_role as mr').innerJoin('role as r', (j) => j.onRef('r.id', '=', 'mr.role_id').onRef('r.company_id', '=', 'mr.company_id'))
        .select('mr.role_id').whereRef('mr.membership_id', '=', 'm.id').whereRef('mr.company_id', '=', 'm.company_id').where(sql<boolean>`'pos.discount_override' = ANY (r.permissions)`))]))
      .orderBy('u.full_name').execute();
  }

  async managers(t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => (await this.managerRows(trx)).map((m) => ({ id: m.id, name: m.name })));
  }

  /** Vérifie le code d'un responsable ; 5 erreurs bloquent son code 15 minutes. */
  private async checkPin(trx: TenantTrx, t: TenantInfo, approval: { userId: string; pin: string }) {
    const m = (await this.managerRows(trx)).find((x) => x.id === approval.userId);
    if (!m) throw forbidden('Ce responsable ne peut pas valider de remise (droit ou code manquant).', 'not_a_manager');
    if (m.locked_until && new Date(m.locked_until) > new Date()) throw locked(`Le code de ${m.name} est bloqué après plusieurs erreurs : réessayez dans quelques minutes.`, 'pin_locked');
    if (!(await verify(m.pin_hash, approval.pin))) {
      const failures = m.failures + 1;
      // Le compteur doit survivre à l'échec de la vente : il est écrit hors de la transaction en cours.
      await this.db.tenant(t.ctx, (x) => x.updateTable('pos_pin').set({ failures: failures >= 5 ? 0 : failures, locked_until: failures >= 5 ? new Date(Date.now() + 15 * 60_000) : null })
        .where('user_id', '=', m.id).execute());
      throw forbidden(failures >= 5 ? 'Code incorrect : le code est bloqué 15 minutes.' : 'Code responsable incorrect.', 'wrong_pin');
    }
    if (m.failures) await trx.updateTable('pos_pin').set({ failures: 0 }).where('user_id', '=', m.id).execute();
    return m;
  }

  async approve(t: TenantInfo, approval: { userId: string; pin: string }) {
    return this.db.tenant(t.ctx, async (trx) => { const m = await this.checkPin(trx, t, approval); return { ok: true, userId: m.id, name: m.name }; });
  }

  // ================================================================== ventes
  /** Numéro du ticket : celui proposé par l'appareil s'il est libre, sinon le suivant de la caisse. */
  private async allocateSeq(trx: TenantTrx, configId: string, wanted?: number) {
    const c = await trx.selectFrom('pos_config').select(['ticket_prefix', 'last_ticket_seq']).where('id', '=', configId).forUpdate().executeTakeFirstOrThrow();
    let seq = wanted && wanted > 0 ? wanted : c.last_ticket_seq + 1;
    if (await trx.selectFrom('pos_order').select('id').where('config_id', '=', configId).where('seq', '=', seq).executeTakeFirst()) seq = c.last_ticket_seq + 1;
    while (await trx.selectFrom('pos_order').select('id').where('config_id', '=', configId).where('seq', '=', seq).executeTakeFirst()) seq++;
    if (seq > c.last_ticket_seq) await trx.updateTable('pos_config').set({ last_ticket_seq: seq }).where('id', '=', configId).execute();
    return { seq, number: `${c.ticket_prefix}-${String(seq).padStart(6, '0')}` };
  }

  private async assertContact(trx: TenantTrx, contactId?: string | null) {
    if (!contactId) return null;
    if (!isUuid(contactId)) throw badRequest('Client introuvable.', undefined, 'unknown_contact');
    const c = await trx.selectFrom('contact').select(['id', 'kind', 'archived_at']).where('id', '=', contactId).executeTakeFirst();
    if (!c || c.kind === 'supplier') throw badRequest('Client introuvable.', undefined, 'unknown_contact');
    return c.id;
  }

  /**
   * Paiements d'une vente : moyens autorisés sur la caisse, pas de crédit (le total est réglé), monnaie rendue
   * sur les espèces seulement. Renvoie les paiements à enregistrer (espèces gardées = reçu − rendu) et le rendu.
   */
  /** Consigne des emballages liés aux articles vendus : quantité arrondie à l'emballage entier, au prix de l'emballage. */
  private async depositsFor(trx: TenantTrx, lines: { productId: string; quantity: number }[]) {
    const ids = [...new Set(lines.map((l) => l.productId))];
    const links = await trx.selectFrom('product_deposit as d').innerJoin('deposit_item as i', (j) => j.onRef('i.id', '=', 'd.item_id').onRef('i.company_id', '=', 'd.company_id'))
      .select(['d.product_id', 'd.item_id', 'd.quantity', 'i.unit_price', 'i.archived_at']).where('d.product_id', 'in', ids).execute();
    const byItem = new Map<string, { quantity: number; unitPrice: number }>();
    for (const l of lines) {
      const k = links.find((x) => x.product_id === l.productId);
      if (!k || k.archived_at) continue;
      const cur = byItem.get(k.item_id) ?? { quantity: 0, unitPrice: n(k.unit_price) };
      cur.quantity += l.quantity * n(k.quantity); byItem.set(k.item_id, cur);
    }
    return [...byItem.entries()].map(([itemId, v]) => { const quantity = Math.ceil(v.quantity - 1e-9); return { itemId, quantity, unitPrice: v.unitPrice, amount: franc(quantity * v.unitPrice) }; })
      .filter((d) => d.quantity > 0 && d.amount > 0);
  }

  private async settle(trx: TenantTrx, configId: string, ttc: number, payments: PaymentInput[]) {
    const ids = [...new Set(payments.map((p) => p.methodId))];
    const methods = ids.length ? await trx.selectFrom('payment_method as m')
      .innerJoin('pos_config_payment_method as c', (j) => j.onRef('c.payment_method_id', '=', 'm.id').onRef('c.company_id', '=', 'm.company_id'))
      .select(['m.id', 'm.name', 'm.type', 'm.archived_at']).where('c.config_id', '=', configId).where('m.id', 'in', ids).execute() : [];
    for (const id of ids) if (!methods.some((m) => m.id === id)) throw badRequest("Ce moyen de paiement n'est pas accepté par cette caisse.", undefined, 'method_not_allowed');
    const type = (id: string) => methods.find((m) => m.id === id)!.type;
    const cash = payments.filter((p) => type(p.methodId) === 'cash').reduce((a, p) => a + p.amount, 0);
    const other = payments.filter((p) => type(p.methodId) !== 'cash').reduce((a, p) => a + p.amount, 0);
    if (other > ttc) throw badRequest('Carte, mobile money et virement ne peuvent pas dépasser le total : seule la monnaie en espèces se rend.', undefined, 'overpaid_non_cash');
    if (cash + other < ttc) throw badRequest(`Montant reçu insuffisant : il manque ${fcfa(ttc - cash - other)}. La vente à crédit passe par une facture dans Ventes.`, undefined, 'underpaid');
    const change = cash + other - ttc;
    const out: { methodId: string; amount: number; tendered: number | null; reference: string | null }[] = [];
    let toKeep = cash - change;
    for (const p of payments) {
      if (p.amount <= 0) continue;
      if (type(p.methodId) === 'cash') {
        const keep = Math.min(p.amount, toKeep); toKeep -= keep;
        if (keep > 0) out.push({ methodId: p.methodId, amount: keep, tendered: p.amount, reference: null });
      } else out.push({ methodId: p.methodId, amount: p.amount, tendered: null, reference: p.reference ?? null });
    }
    return { payments: out, change };
  }

  private async insertOrder(trx: TenantTrx, t: TenantInfo, o: {
    clientUuid: string; session: { id: string; site_id: string; config_id: string }; type: 'sale' | 'refund'; seq?: number; soldAt: Date; offline: boolean;
    contactId: string | null; originOrderId?: string | null; approvedBy?: string | null; reason?: string | null; restock?: boolean; lines: Line[];
    payments: { methodId: string; amount: number; tendered: number | null; reference: string | null }[]; change: number; depositTotal?: number;
  }) {
    const { seq, number } = await this.allocateSeq(trx, o.session.config_id, o.seq);
    const id = uuidv7();
    const totals = o.lines.reduce((a, l) => ({ ht: a.ht + l.ht, vat: a.vat + l.vat, ttc: a.ttc + l.ttc, discount: a.discount + l.discountAmount }), { ht: 0, vat: 0, ttc: 0, discount: 0 });
    const row = await trx.insertInto('pos_order').values({
      company_id: t.companyId, id, client_uuid: o.clientUuid, site_id: o.session.site_id, config_id: o.session.config_id, session_id: o.session.id, seq, number, type: o.type,
      origin_order_id: o.originOrderId ?? null, contact_id: o.contactId, cashier_id: t.ctx.userId, approved_by: o.approvedBy ?? null, reason: o.reason ?? null, restock: o.restock ?? true,
      total_discount: totals.discount, total_ht: totals.ht, total_vat: totals.vat, total_ttc: totals.ttc, change_given: o.change, public_token: sha256(this.shareSecret(id)), sold_at: o.soldAt, offline: o.offline,
      deposit_total: o.depositTotal ?? 0,
    }).returning('id').executeTakeFirstOrThrow();
    if (o.lines.length) await trx.insertInto('pos_order_line').values(o.lines.map((l, i) => ({
      company_id: t.companyId, order_id: row.id, position: i + 1, product_id: l.productId, product_kind: l.kind, description: l.description, unit: l.unit, quantity: l.quantity,
      list_price: l.listPrice, unit_price: l.unitPrice, discount_pct: l.discountPct, discount_amount: l.discountAmount, vat_rate: l.vatRate, total_ht: l.ht, total_vat: l.vat, total_ttc: l.ttc,
      origin_line_id: l.originLineId ?? null,
    }))).execute();
    if (o.payments.length) await trx.insertInto('pos_payment').values(o.payments.map((p) => ({ company_id: t.companyId, order_id: row.id, payment_method_id: p.methodId, amount: p.amount, tendered: p.tendered, reference: p.reference }))).execute();
    return { id: row.id, number, totals };
  }

  /** Session où l'on encaisse : ouverte, accessible ; une vente hors ligne rejouée garde sa session d'origine. */
  private async sellingSession(trx: TenantTrx, t: TenantInfo, sessionId: string) {
    const s = await this.session(trx, t, sessionId);
    if (s.status !== 'open') {
      throw conflict(s.status === 'closing' ? `Le tiroir de la session ${s.number} est compté : reprenez la vente pour encaisser.` : `La session ${s.number} est clôturée : ouvrez une nouvelle session pour vendre.`, 'session_closed');
    }
    return s;
  }

  private async existing(trx: TenantTrx, clientUuid: string) {
    return trx.selectFrom('pos_order').select(['id', 'number', 'session_id']).where('client_uuid', '=', clientUuid).executeTakeFirst();
  }

  /** Vente. Idempotente : la même vente rejouée (même identifiant d'appareil) renvoie le ticket déjà créé. */
  async sell(t: TenantInfo, sessionId: string, input: OrderInput) {
    const id = await this.db.tenant(t.ctx, (trx) => this.sellIn(trx, t, sessionId, input));
    return this.order(t, id.id);
  }

  async sellIn(trx: TenantTrx, t: TenantInfo, sessionId: string, input: OrderInput) {
    const dup = await this.existing(trx, input.clientUuid);
    if (dup) return { id: dup.id, duplicate: true };
    const s = await this.sellingSession(trx, t, sessionId);
    const r = await trx.selectFrom('pos_config').selectAll().where('id', '=', s.config_id).executeTakeFirstOrThrow();
    const contactId = await this.assertContact(trx, input.contactId);

    const ids = [...new Set(input.lines.map((l) => l.productId))];
    const products = await trx.selectFrom('product').select(['id', 'name', 'kind', 'unit', 'sale_price', 'vat_rate', 'archived_at']).where('id', 'in', ids).execute();
    const lines: Line[] = input.lines.map((l) => {
      const p = products.find((x) => x.id === l.productId);
      // Hors ligne, l'article a pu être archivé depuis : la vente a eu lieu, elle est gardée.
      if (!p || (p.archived_at && !input.offline)) throw badRequest('Un article est introuvable ou archivé.', undefined, 'unknown_product');
      const vatRate = n(p.vat_rate);
      const listPrice = franc(n(p.sale_price) * (1 + vatRate / 100));
      const unitPrice = l.unitPrice ?? listPrice;
      const a = lineAmounts({ quantity: l.quantity, listPrice, unitPrice, discountPct: l.discountPct, discountAmount: l.discountAmount, vatRate });
      return { productId: p.id, kind: p.kind, description: p.name, unit: p.unit, quantity: l.quantity, listPrice, unitPrice, discountPct: l.discountPct ?? 0,
        discountAmount: a.discount, vatRate, ht: a.ht, vat: a.vat, ttc: a.ttc, reduction: a.reduction, reductionPct: a.reductionPct } as Line & { reduction: number; reductionPct: number };
    });
    const ttc = lines.reduce((a, l) => a + l.ttc, 0);

    // Remise (prix baissé compris) au-delà du plafond de la caisse : code d'un responsable.
    const cap = n(r.max_discount_pct);
    const over = (lines as (Line & { reductionPct: number })[]).filter((l) => l.reductionPct > cap + 1e-9);
    let approvedBy: string | null = null;
    if (over.length) {
      if (!input.approval) throw forbidden(`Remise au-delà du plafond de la caisse (${cap} %) sur ${over.map((l) => l.description).join(', ')} : un responsable doit la valider.`, 'discount_needs_approval');
      approvedBy = (await this.checkPin(trx, t, input.approval)).id;
    }
    const deposits = input.deposit && t.features.has('deposits') ? await this.depositsFor(trx, lines) : [];
    const depositTotal = deposits.reduce((a, d) => a + d.amount, 0);
    const { payments, change } = await this.settle(trx, r.id, ttc + depositTotal, input.payments);
    const soldAt = input.soldAt ? new Date(input.soldAt) : new Date();
    if (soldAt.getTime() > Date.now() + 5 * 60_000) throw badRequest("L'heure de vente est dans le futur : vérifiez l'horloge de l'appareil.", undefined, 'future_sale');
    const o = await this.insertOrder(trx, t, { clientUuid: input.clientUuid, session: s, type: 'sale', seq: input.seq, soldAt, offline: !!input.offline, contactId, approvedBy, lines, payments, change, depositTotal });
    // Emballages emportés : suivis chez le client (ou les clients de passage) comme un prêt consigné réglé au tiroir.
    if (deposits.length) await trx.insertInto('deposit_move').values(deposits.map((d) => ({
      company_id: t.companyId, date: soldAt.toISOString().slice(0, 10), side: 'customer' as const, kind: 'out' as const, contact_id: contactId, item_id: d.itemId, quantity: d.quantity,
      unit_price: d.unitPrice, amount: d.amount, pos_session_id: s.id, pos_order_id: o.id, note: `Ticket ${o.number}`, created_by: t.ctx.userId,
    }))).execute();
    if (input.tabId) {
      // Addition encaissée : soldée par ce ticket. Hors ligne, la vente a eu lieu : elle est gardée même si l'addition a été soldée ailleurs.
      const tab = await trx.selectFrom('pos_tab').select(['id', 'name', 'status']).where('id', '=', input.tabId).forUpdate().executeTakeFirst();
      if (tab?.status === 'open') await trx.updateTable('pos_tab').set({ status: 'paid', order_id: o.id, closed_by: t.ctx.userId, closed_at: new Date() }).where('id', '=', tab.id).execute();
      else if (!input.offline) throw conflict(tab ? `L'addition « ${tab.name} » est ${tab.status === 'paid' ? 'déjà encaissée' : 'annulée'}.` : 'Addition introuvable.', 'tab_closed');
    }
    await this.audit.tenant(trx, t.ctx, { action: 'pos.order_sold', entityType: 'pos_order', entityId: o.id, data: { number: o.number, session: s.number, totalTtc: o.totals.ttc, discount: o.totals.discount, approvedBy, offline: !!input.offline, tabId: input.tabId ?? null } });
    return { id: o.id, duplicate: false };
  }

  /** Synchronisation des ventes faites hors ligne : chacune dans sa transaction, un échec n'empêche pas les autres. */
  async sync(t: TenantInfo, orders: (OrderInput & { sessionId: string })[]) {
    const results: { clientUuid: string; status: 'created' | 'duplicate' | 'error'; id?: string; number?: string; error?: { code: string; message: string } }[] = [];
    for (const o of orders) {
      try {
        const r = await this.db.tenant(t.ctx, (trx) => this.sellIn(trx, t, o.sessionId, { ...o, offline: true }));
        const row = await this.db.tenant(t.ctx, (trx) => trx.selectFrom('pos_order').select('number').where('id', '=', r.id).executeTakeFirstOrThrow());
        results.push({ clientUuid: o.clientUuid, status: r.duplicate ? 'duplicate' : 'created', id: r.id, number: row.number });
      } catch (e: any) {
        const body = e?.getResponse?.()?.error ?? { code: 'error', message: e?.message ?? 'Erreur' };
        results.push({ clientUuid: o.clientUuid, status: 'error', error: { code: body.code, message: body.message } });
      }
    }
    return { results };
  }

  // ================================================================== retours
  /**
   * Retour sur un ticket : lignes et quantités rendues (jamais plus que vendu moins les retours déjà faits),
   * montants au prorata de la ligne d'origine, remboursement sur la session ouverte indiquée.
   */
  async refund(t: TenantInfo, originId: string, input: RefundInput) {
    if (!isUuid(originId)) throw notFound('Ticket');
    const id = await this.db.tenant(t.ctx, async (trx) => {
      const dup = await this.existing(trx, input.clientUuid);
      if (dup) return dup.id;
      const origin = await trx.selectFrom('pos_order').selectAll().where('id', '=', originId).executeTakeFirst();
      if (!origin) throw notFound('Ticket');
      assertSiteAccess(t, origin.site_id);
      if (origin.type !== 'sale') throw badRequest('Un retour porte sur un ticket de vente.', undefined, 'not_a_sale');
      const s = await this.sellingSession(trx, t, input.sessionId);
      const originLines = await trx.selectFrom('pos_order_line').selectAll().where('order_id', '=', originId).execute();
      const done = await trx.selectFrom('pos_order_line as l').innerJoin('pos_order as o', (j) => j.onRef('o.id', '=', 'l.order_id').onRef('o.company_id', '=', 'l.company_id'))
        .select(['l.origin_line_id', sql<string>`sum(l.quantity)`.as('q'), sql<string>`sum(l.total_ttc)`.as('ttc'), sql<string>`sum(l.total_ht)`.as('ht')])
        .where('o.origin_order_id', '=', originId).groupBy('l.origin_line_id').execute();
      const lines: Line[] = [];
      for (const want of input.lines) {
        const ol = originLines.find((l) => l.id === want.lineId);
        if (!ol) throw badRequest('Une ligne du retour ne figure pas sur le ticket.', undefined, 'unknown_line');
        const prev = done.find((d) => d.origin_line_id === ol.id);
        const left = round3(n(ol.quantity) - n(prev?.q));
        if (want.quantity > left + 1e-9) throw badRequest(`« ${ol.description} » : ${left.toLocaleString('fr-FR')} au plus peut encore être rendu.`, undefined, 'refund_exceeds_sale');
        // Prorata ; la dernière unité rendue reprend le reliquat, pour rembourser exactement ce qui a été payé.
        const last = Math.abs(want.quantity - left) < 1e-9;
        const ttc = last ? n(ol.total_ttc) - n(prev?.ttc) : franc((n(ol.total_ttc) * want.quantity) / n(ol.quantity));
        const ht = last ? n(ol.total_ht) - n(prev?.ht) : franc(ttc / (1 + n(ol.vat_rate) / 100));
        lines.push({ productId: ol.product_id, kind: ol.product_kind, description: ol.description, unit: ol.unit, quantity: want.quantity, listPrice: n(ol.list_price), unitPrice: n(ol.unit_price),
          discountPct: n(ol.discount_pct), discountAmount: Math.max(0, franc(n(ol.unit_price) * want.quantity) - ttc), vatRate: n(ol.vat_rate), ht, vat: ttc - ht, ttc, originLineId: ol.id });
      }
      const ttc = lines.reduce((a, l) => a + l.ttc, 0);
      // Remboursement : en espèces par défaut ; sinon les moyens indiqués, pour le total exact (pas de rendu sur un retour).
      let payments: PaymentInput[] = input.payments ?? [];
      if (!payments.length && ttc > 0) {
        const methodId = input.methodId ?? (await trx.selectFrom('payment_method').select('id').where('type', '=', 'cash').executeTakeFirstOrThrow()).id;
        payments = [{ methodId, amount: ttc }];
      }
      const total = payments.reduce((a, p) => a + p.amount, 0);
      if (total !== ttc) throw badRequest(`Le remboursement (${fcfa(total)}) doit être égal au montant du retour (${fcfa(ttc)}).`, undefined, 'refund_amount');
      const settled = await this.settle(trx, s.config_id, ttc, payments);
      const cashOut = settled.payments.filter((p) => p.tendered != null).reduce((a, p) => a + p.amount, 0);
      if (cashOut > 0) {
        const available = await this.expectedCash(trx, s.id, n(s.opening_float));
        if (cashOut > available) throw conflict(`Le tiroir ne contient que ${fcfa(available)} : remboursement en espèces de ${fcfa(cashOut)} impossible.`, 'insufficient_cash');
      }
      const o = await this.insertOrder(trx, t, { clientUuid: input.clientUuid, session: s, type: 'refund', seq: input.seq, soldAt: new Date(), offline: false, contactId: origin.contact_id,
        originOrderId: originId, reason: input.reason, restock: input.restock, lines, payments: settled.payments.map((p) => ({ ...p, tendered: null })), change: 0 });
      await this.audit.tenant(trx, t.ctx, { action: 'pos.order_refunded', entityType: 'pos_order', entityId: o.id, data: { number: o.number, origin: origin.number, totalTtc: ttc, reason: input.reason, restock: input.restock } });
      return o.id;
    });
    return this.order(t, id);
  }

  // ================================================================== tickets
  private async header(trx: TenantTrx, t: { companyId: string }) {
    const c = await trx.selectFrom('company').select(['name', 'address', 'city', 'phone', 'tax_id as taxId', 'rccm']).where('id', '=', t.companyId).executeTakeFirstOrThrow();
    return { ...c, logo: await logoDataUrl(trx) };
  }

  private async orderView(trx: TenantTrx, id: string) {
    const o = await trx.selectFrom('pos_order as o')
      .innerJoin('pos_session as x', (j) => j.onRef('x.id', '=', 'o.session_id').onRef('x.company_id', '=', 'o.company_id'))
      .innerJoin('pos_config as r', (j) => j.onRef('r.id', '=', 'o.config_id').onRef('r.company_id', '=', 'o.company_id'))
      .innerJoin('site as s', (j) => j.onRef('s.id', '=', 'o.site_id').onRef('s.company_id', '=', 'o.company_id'))
      .innerJoin('user_account as u', 'u.id', 'o.cashier_id')
      .leftJoin('user_account as a', 'a.id', 'o.approved_by')
      .leftJoin('contact as c', (j) => j.onRef('c.id', '=', 'o.contact_id').onRef('c.company_id', '=', 'o.company_id'))
      .leftJoin('pos_order as og', (j) => j.onRef('og.id', '=', 'o.origin_order_id').onRef('og.company_id', '=', 'o.company_id'))
      .select(['o.id', 'o.number', 'o.type', 'o.sold_at as soldAt', 'o.total_ht as totalHt', 'o.total_vat as totalVat', 'o.total_ttc as totalTtc', 'o.total_discount as totalDiscount',
        'o.change_given as change', 'o.reason', 'o.restock', 'o.offline', 'o.site_id as siteId', 'o.session_id as sessionId', 'x.number as sessionNumber', 'x.status as sessionStatus',
        'r.id as configId', 'r.name as configName', 'r.printer_width as printerWidth', 'r.receipt_header as receiptHeader', 'r.receipt_footer as receiptFooter',
        's.name as siteName', 's.address as siteAddress', 's.phone as sitePhone', 'u.full_name as cashier', 'a.full_name as approvedBy',
        'o.contact_id as contactId', 'c.name as customer', 'c.email as customerEmail', 'c.phone as customerPhone', 'o.origin_order_id as originId', 'og.number as originNumber', 'o.deposit_total as depositTotal'])
      .where('o.id', '=', id).executeTakeFirst();
    if (!o) throw notFound('Ticket');
    const lines = (await trx.selectFrom('pos_order_line').selectAll().where('order_id', '=', id).orderBy('position').execute()).map((l) => ({
      id: l.id, productId: l.product_id, description: l.description, unit: l.unit, quantity: n(l.quantity), listPrice: n(l.list_price), unitPrice: n(l.unit_price),
      discountPct: n(l.discount_pct), discountAmount: n(l.discount_amount), vatRate: n(l.vat_rate), totalHt: n(l.total_ht), totalVat: n(l.total_vat), totalTtc: n(l.total_ttc), originLineId: l.origin_line_id,
    }));
    const payments = (await trx.selectFrom('pos_payment as p').innerJoin('payment_method as m', (j) => j.onRef('m.id', '=', 'p.payment_method_id').onRef('m.company_id', '=', 'p.company_id'))
      .select(['m.name as method', 'm.type', 'p.amount', 'p.tendered', 'p.reference']).where('p.order_id', '=', id).execute()).map((p) => ({ ...p, amount: n(p.amount), tendered: p.tendered == null ? null : n(p.tendered) }));
    const vat = new Map<number, { rate: number; ht: number; vat: number }>();
    for (const l of lines) { const v = vat.get(l.vatRate) ?? { rate: l.vatRate, ht: 0, vat: 0 }; v.ht += l.totalHt; v.vat += l.totalVat; vat.set(l.vatRate, v); }
    const deposits = n(o.depositTotal) ? (await trx.selectFrom('deposit_move as d').innerJoin('deposit_item as i', (j) => j.onRef('i.id', '=', 'd.item_id').onRef('i.company_id', '=', 'd.company_id'))
      .select(['i.name', 'd.quantity', 'd.unit_price', 'd.amount']).where('d.pos_order_id', '=', id).execute()).map((d) => ({ name: d.name, quantity: d.quantity, unitPrice: n(d.unit_price), amount: n(d.amount) })) : [];
    return { ...o, totalHt: n(o.totalHt), totalVat: n(o.totalVat), totalTtc: n(o.totalTtc), totalDiscount: n(o.totalDiscount), change: n(o.change), lines, payments, depositTotal: n(o.depositTotal), deposits,
      vat: [...vat.values()].sort((a, b) => b.rate - a.rate) };
  }

  async order(t: TenantInfo, id: string) {
    if (!isUuid(id)) throw notFound('Ticket');
    return this.db.tenant(t.ctx, async (trx) => {
      const v = await this.orderView(trx, id);
      assertSiteAccess(t, v.siteId);
      // Quantités encore remboursables par ligne, et retours déjà faits.
      const refunds = await trx.selectFrom('pos_order').select(['id', 'number', 'sold_at as soldAt', 'total_ttc as totalTtc']).where('origin_order_id', '=', id).orderBy('sold_at').execute();
      const done = refunds.length ? await trx.selectFrom('pos_order_line').select(['origin_line_id', sql<string>`sum(quantity)`.as('q')]).where('order_id', 'in', refunds.map((r) => r.id)).groupBy('origin_line_id').execute() : [];
      return { ...v, company: await this.header(trx, t), refunds: refunds.map((r) => ({ ...r, totalTtc: n(r.totalTtc) })),
        lines: v.lines.map((l) => ({ ...l, refundable: v.type === 'sale' ? round3(l.quantity - n(done.find((d) => d.origin_line_id === l.id)?.q)) : 0 })) };
    });
  }

  async orders(t: TenantInfo, f: { sessionId?: string; configId?: string; from?: string; to?: string; q?: string; type?: 'sale' | 'refund' }) {
    return this.db.tenant(t.ctx, async (trx) => {
      let q = inScope(trx.selectFrom('pos_order as o')
        .innerJoin('pos_session as x', (j) => j.onRef('x.id', '=', 'o.session_id').onRef('x.company_id', '=', 'o.company_id'))
        .innerJoin('pos_config as r', (j) => j.onRef('r.id', '=', 'o.config_id').onRef('r.company_id', '=', 'o.company_id'))
        .innerJoin('user_account as u', 'u.id', 'o.cashier_id')
        .leftJoin('contact as c', (j) => j.onRef('c.id', '=', 'o.contact_id').onRef('c.company_id', '=', 'o.company_id'))
        .select(['o.id', 'o.number', 'o.type', 'o.sold_at as soldAt', 'o.total_ttc as totalTtc', 'o.total_discount as totalDiscount', 'o.offline', 'x.number as sessionNumber', 'r.name as configName',
          'c.name as customer', 'u.full_name as cashier',
          (eb) => eb.selectFrom('pos_order_line as l').select(sql<string>`string_agg(l.description || ' × ' || trim(trailing '.' from trim(trailing '0' from l.quantity::text)), ', ' ORDER BY l.position)`.as('n'))
            .whereRef('l.order_id', '=', 'o.id').whereRef('l.company_id', '=', 'o.company_id').as('itemNames'),
          (eb) => eb.selectFrom('pos_payment as p').innerJoin('payment_method as m', (j) => j.onRef('m.id', '=', 'p.payment_method_id').onRef('m.company_id', '=', 'p.company_id'))
            .select(sql<string>`string_agg(DISTINCT m.name, ', ')`.as('m')).whereRef('p.order_id', '=', 'o.id').whereRef('p.company_id', '=', 'o.company_id').as('methods')]), t, 'o.site_id')
        .orderBy('o.sold_at', 'desc').limit(500);
      if (f.sessionId) q = q.where('o.session_id', '=', f.sessionId);
      if (f.configId) q = q.where('o.config_id', '=', f.configId);
      if (f.type) q = q.where('o.type', '=', f.type);
      if (f.from) q = q.where(sql`(o.sold_at AT TIME ZONE 'Africa/Abidjan')::date`, '>=', f.from);
      if (f.to) q = q.where(sql`(o.sold_at AT TIME ZONE 'Africa/Abidjan')::date`, '<=', f.to);
      if (f.q) { const like = `%${f.q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`; q = q.where((eb) => eb.or([eb('o.number', 'ilike', like), eb('c.name', 'ilike', like)])); }
      return (await q.execute()).map((x) => ({ ...x, totalTtc: n(x.totalTtc), totalDiscount: n(x.totalDiscount) }));
    });
  }

  private publicUrl(companyId: string, orderId: string, secret: string) {
    return `${appConfig.webUrl}/recu?t=${encodeURIComponent(`${companyId}.${orderId}.${secret}`)}`;
  }

  /**
   * Secret du lien de consultation d'un ticket : dérivé de l'identifiant par la clé du serveur (le ticket ne se modifie
   * pas, le lien reste donc le même à chaque envoi) ; seule son empreinte est en base.
   */
  private shareSecret(orderId: string) {
    return createHmac('sha256', appConfig.security.encryptionKey).update(`pos-receipt:${orderId}`).digest('base64url').slice(0, 32);
  }

  async shareLink(t: TenantInfo, id: string) {
    if (!isUuid(id)) throw notFound('Ticket');
    return this.db.tenant(t.ctx, async (trx) => {
      const o = await trx.selectFrom('pos_order').select(['id', 'site_id']).where('id', '=', id).executeTakeFirst();
      if (!o) throw notFound('Ticket');
      assertSiteAccess(t, o.site_id);
      return { url: this.publicUrl(t.companyId, id, this.shareSecret(id)) };
    });
  }

  async sendEmail(t: TenantInfo, id: string, to: string) {
    const { url } = await this.shareLink(t, id);
    return this.db.tenant(t.ctx, async (trx) => {
      const v = await this.orderView(trx, id);
      const company = await this.header(trx, t);
      await this.mail.enqueue(trx, {
        companyId: t.companyId, to, subject: `${v.type === 'refund' ? 'Avoir' : 'Ticket'} ${v.number} — ${company.name}`, kind: 'pos_receipt', entityId: id, createdBy: t.ctx.userId, fromName: company.name,
        paragraphs: [`Bonjour,`, `Merci pour votre achat chez ${company.name}. Voici votre ${v.type === 'refund' ? 'avoir' : 'ticket'} ${v.number} du ${new Date(v.soldAt).toLocaleDateString('fr-FR')}, d'un montant de ${fcfa(v.totalTtc)}.`],
        action: { label: 'Voir le ticket', url },
      });
      await this.audit.tenant(trx, t.ctx, { action: 'pos.receipt_sent', entityType: 'pos_order', entityId: id, data: { number: v.number, channel: 'email' } });
      return { ok: true };
    });
  }

  /** Consultation publique d'un ticket par son lien (sans compte). */
  async publicReceipt(token: string) {
    const [companyId, orderId, secret] = (token ?? '').split('.');
    if (!isUuid(companyId) || !isUuid(orderId) || !secret || !safeEqual(secret, this.shareSecret(orderId))) throw notFound('Ticket');
    return this.db.identity(async (trx) => {
      const tt = await setTenantContext(trx, companyId, '00000000-0000-0000-0000-000000000000');
      const v = await this.orderView(tt, orderId);
      return {
        company: await this.header(tt, { companyId }), number: v.number, type: v.type, soldAt: v.soldAt, configName: v.configName, siteName: v.siteName, siteAddress: v.siteAddress, sitePhone: v.sitePhone,
        cashier: v.cashier, customer: v.customer, receiptHeader: v.receiptHeader, receiptFooter: v.receiptFooter, originNumber: v.originNumber,
        lines: v.lines.map((l) => ({ description: l.description, unit: l.unit, quantity: l.quantity, unitPrice: l.unitPrice, discountAmount: l.discountAmount, vatRate: l.vatRate, totalTtc: l.totalTtc })),
        vat: v.vat, totalHt: v.totalHt, totalVat: v.totalVat, totalTtc: v.totalTtc, totalDiscount: v.totalDiscount, change: v.change,
        payments: v.payments.map((p) => ({ method: p.method, amount: p.amount, tendered: p.tendered })),
      };
    });
  }

  // ================================================================== rapports
  /** Rapport X (session en cours) ou Z (session clôturée) : ventes, retours, remises, TVA, moyens, espèces et écart. */
  async zReport(t: TenantInfo, id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const raw = await this.session(trx, t, id);
      const s = this.sessionOut(await this.sessionRows(trx, t).where('x.id', '=', id).executeTakeFirstOrThrow())!;
      const orders = await trx.selectFrom('pos_order').select(['type', 'total_ht', 'total_vat', 'total_ttc', 'total_discount', 'deposit_total']).where('session_id', '=', id).execute();
      const agg = (type: 'sale' | 'refund') => {
        const xs = orders.filter((o) => o.type === type);
        return { count: xs.length, ht: xs.reduce((a, o) => a + n(o.total_ht), 0), vat: xs.reduce((a, o) => a + n(o.total_vat), 0), ttc: xs.reduce((a, o) => a + n(o.total_ttc), 0), discount: xs.reduce((a, o) => a + n(o.total_discount), 0) };
      };
      const sales = agg('sale'), refunds = agg('refund');
      const byMethod = await trx.selectFrom('pos_payment as p').innerJoin('pos_order as o', (j) => j.onRef('o.id', '=', 'p.order_id').onRef('o.company_id', '=', 'p.company_id'))
        .innerJoin('payment_method as m', (j) => j.onRef('m.id', '=', 'p.payment_method_id').onRef('m.company_id', '=', 'p.company_id'))
        .select(['m.name as method', 'm.type', sql<string>`sum(CASE WHEN o.type = 'sale' THEN p.amount ELSE 0 END)`.as('in'), sql<string>`sum(CASE WHEN o.type = 'refund' THEN p.amount ELSE 0 END)`.as('out'), sql<string>`count(DISTINCT o.id)`.as('count')])
        .where('o.session_id', '=', id).groupBy(['m.name', 'm.type', 'm.position']).orderBy('m.position').execute();
      const byVat = await trx.selectFrom('pos_order_line as l').innerJoin('pos_order as o', (j) => j.onRef('o.id', '=', 'l.order_id').onRef('o.company_id', '=', 'l.company_id'))
        .select(['l.vat_rate as rate', sql<string>`sum(CASE WHEN o.type = 'sale' THEN l.total_ht ELSE -l.total_ht END)`.as('ht'), sql<string>`sum(CASE WHEN o.type = 'sale' THEN l.total_vat ELSE -l.total_vat END)`.as('vat')])
        .where('o.session_id', '=', id).groupBy('l.vat_rate').orderBy('l.vat_rate', 'desc').execute();
      const top = await trx.selectFrom('pos_order_line as l').innerJoin('pos_order as o', (j) => j.onRef('o.id', '=', 'l.order_id').onRef('o.company_id', '=', 'l.company_id'))
        .select(['l.description', sql<string>`sum(CASE WHEN o.type = 'sale' THEN l.quantity ELSE -l.quantity END)`.as('qty'), sql<string>`sum(CASE WHEN o.type = 'sale' THEN l.total_ttc ELSE -l.total_ttc END)`.as('ttc')])
        .where('o.session_id', '=', id).groupBy('l.description').orderBy(sql`2`, 'desc').limit(10).execute();
      const moves = await trx.selectFrom('pos_cash_move').select(['direction', 'category', 'amount', 'reason', 'created_at as createdAt']).where('session_id', '=', id).orderBy('created_at').execute();
      const expected = raw.status === 'closed' ? s.expectedCash : await this.expectedCash(trx, id, s.openingFloat);
      const entry = raw.entry_id ? await trx.selectFrom('journal_entry').select('number').where('id', '=', raw.entry_id).executeTakeFirst() : undefined;
      return {
        kind: raw.status === 'closed' ? 'Z' : 'X', session: { ...s, expectedCash: expected }, company: await this.header(trx, t), entryNumber: entry?.number ?? null,
        deposits: orders.filter((o) => o.type === 'sale').reduce((a, o) => a + n(o.deposit_total), 0),
        sales, refunds, net: { ht: sales.ht - refunds.ht, vat: sales.vat - refunds.vat, ttc: sales.ttc - refunds.ttc }, average: sales.count ? franc(sales.ttc / sales.count) : 0,
        byMethod: byMethod.map((m) => ({ method: m.method, type: m.type, in: n(m.in), out: n(m.out), net: n(m.in) - n(m.out), count: n(m.count) })),
        byVat: byVat.map((v) => ({ rate: n(v.rate), ht: n(v.ht), vat: n(v.vat) })),
        top: top.map((x) => ({ description: x.description, quantity: n(x.qty), ttc: n(x.ttc) })),
        cashMoves: moves.map((m) => ({ ...m, amount: n(m.amount) })),
        cash: { openingFloat: s.openingFloat, cashIn: moves.filter((m) => m.direction === 'in').reduce((a, m) => a + n(m.amount), 0), cashOut: moves.filter((m) => m.direction === 'out').reduce((a, m) => a + n(m.amount), 0),
          expected, counted: s.countedCash, difference: s.countedCash == null ? null : franc(s.countedCash - (expected ?? 0)) },
      };
    });
  }

  /** Ventes nettes (ventes − retours) sur une période : par jour, par article, par caissier ou par moyen de paiement. */
  async salesReport(t: TenantInfo, f: { from: string; to: string; by: 'day' | 'product' | 'cashier' | 'method'; configId?: string }) {
    return this.db.tenant(t.ctx, async (trx) => {
      const day = sql`(o.sold_at AT TIME ZONE 'Africa/Abidjan')::date`;
      const sign = (col: string) => sql<string>`sum(CASE WHEN o.type = 'sale' THEN ${sql.ref(col)} ELSE -${sql.ref(col)} END)`;
      const base = () => inScope(trx.selectFrom('pos_order as o'), t, 'o.site_id').where(day, '>=', f.from).where(day, '<=', f.to).$if(!!f.configId, (q) => q.where('o.config_id', '=', f.configId!));
      let rows: { key: string; label: string; tickets: number; quantity?: number; ht?: number; vat?: number; ttc: number; discount?: number }[];
      if (f.by === 'day' || f.by === 'cashier') {
        const q = f.by === 'day'
          ? base().select([sql<string>`to_char(${day}, 'YYYY-MM-DD')`.as('key'), sql<string>`to_char(${day}, 'YYYY-MM-DD')`.as('label')]).groupBy(day).orderBy(day)
          : base().innerJoin('user_account as u', 'u.id', 'o.cashier_id').select(['u.id as key', 'u.full_name as label']).groupBy(['u.id', 'u.full_name']).orderBy('u.full_name');
        rows = (await (q as any).select([sql<string>`count(*) FILTER (WHERE o.type = 'sale')`.as('tickets'), sign('o.total_ht').as('ht'), sign('o.total_vat').as('vat'), sign('o.total_ttc').as('ttc'), sign('o.total_discount').as('discount')]).execute())
          .map((r: any) => ({ key: r.key, label: r.label, tickets: n(r.tickets), ht: n(r.ht), vat: n(r.vat), ttc: n(r.ttc), discount: n(r.discount) }));
      } else if (f.by === 'product') {
        rows = (await base().innerJoin('pos_order_line as l', (j) => j.onRef('l.order_id', '=', 'o.id').onRef('l.company_id', '=', 'o.company_id'))
          .select(['l.product_id as key', sql<string>`max(l.description)`.as('label'), sql<string>`count(DISTINCT o.id) FILTER (WHERE o.type = 'sale')`.as('tickets'), sign('l.quantity').as('quantity'), sign('l.total_ht').as('ht'), sign('l.total_vat').as('vat'), sign('l.total_ttc').as('ttc'), sign('l.discount_amount').as('discount')])
          .groupBy('l.product_id').orderBy(sql`7`, 'desc').execute()).map((r) => ({ key: r.key, label: r.label, tickets: n(r.tickets), quantity: n(r.quantity), ht: n(r.ht), vat: n(r.vat), ttc: n(r.ttc), discount: n(r.discount) }));
      } else {
        rows = (await base().innerJoin('pos_payment as p', (j) => j.onRef('p.order_id', '=', 'o.id').onRef('p.company_id', '=', 'o.company_id'))
          .innerJoin('payment_method as m', (j) => j.onRef('m.id', '=', 'p.payment_method_id').onRef('m.company_id', '=', 'p.company_id'))
          .select(['m.id as key', 'm.name as label', sql<string>`count(DISTINCT o.id) FILTER (WHERE o.type = 'sale')`.as('tickets'), sign('p.amount').as('ttc')])
          .groupBy(['m.id', 'm.name', 'm.position']).orderBy('m.position').execute()).map((r) => ({ key: r.key, label: r.label, tickets: n(r.tickets), ttc: n(r.ttc) }));
      }
      const total = rows.reduce((a, r) => ({ tickets: a.tickets + r.tickets, ttc: a.ttc + r.ttc, ht: a.ht + (r.ht ?? 0), vat: a.vat + (r.vat ?? 0) }), { tickets: 0, ttc: 0, ht: 0, vat: 0 });
      return { from: f.from, to: f.to, by: f.by, rows, total };
    });
  }
}
