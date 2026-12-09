import { Injectable } from '@nestjs/common';
import { assertSiteAccess, inScope, workingSite } from '../../common/sites';
import { config } from '../../config';
import { randomToken, safeEqual, sha256 } from '../../common/crypto';
import { badRequest, conflict, notFound } from '../../common/errors';
import { isUuid } from '../../common/ids';
import { releaseNumber, takeNumber } from '../../common/numbering';
import type { TenantInfo } from '../../common/request-context';
import { DatabaseService, setTenantContext, TenantTrx } from '../../db/database.service';
import { assertSalesperson, COMMISSIONS } from './commissions.service';
import type { PaymentMethod, ReminderChannel, SalesDocStatus, SalesDocType } from '../../db/schema';
import { AuditService } from '../audit/audit.service';
import { resolveLineUnits } from './units';
import { customerTariff, PRICE_LISTS, tariffPrice } from './price-lists';
import { AccountingService } from '../accounting/accounting.service';
import { convertLines, fxDocColumns, PaymentAmounts, paymentAmounts, resolveFx, round2 } from '../accounting/fx';
import { logoDataUrl } from '../companies/company-logo';
import { MailService } from '../mail/mail.service';
import { StockService } from '../stock/stock.service';
import { fneView } from './fne.service';
import { TreasuryService } from '../treasury/treasury.service';

/** Acceptation des devis en ligne depuis le lien de consultation. */
export const QUOTE_ACCEPTANCE = 'quote_acceptance';

export interface LineInput { productId?: string | null; description: string; quantity: number; unit?: string | null; unitPrice: number; discountPct?: number; discountAmount?: number; vatRate: number; unitId?: string | null }
export interface DocInput {
  contactId: string; issueDate?: string; dueDate?: string | null; validUntil?: string | null; deliveryDate?: string | null; customerRef?: string | null;
  notes?: string | null; restock?: boolean; warehouseId?: string | null; salespersonId?: string | null; lines: LineInput[];
  /** Multi-devises : devise du document (XOF par défaut) et cours (francs CFA pour une unité). Les prix des lignes sont dans la devise. */
  currency?: string; fxRate?: number | null;
}

const PREFIX: Record<SalesDocType, string> = { quote: 'DEV', order: 'CMD', invoice: 'FAC', credit_note: 'AV' };
const LABEL: Record<SalesDocType, string> = { quote: 'Devis', order: 'Bon de commande', invoice: 'Facture', credit_note: 'Avoir' };
export const OPEN_INVOICE: SalesDocStatus[] = ['issued', 'partially_paid'];
const QUOTE_VALIDITY_DAYS = 30;

export const today = () => new Date().toISOString().slice(0, 10);
export const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);

/** Montants en francs CFA entiers : chaque ligne est arrondie, puis les lignes sont additionnées. */
export function computeLine(l: Pick<LineInput, 'quantity' | 'unitPrice' | 'discountPct' | 'discountAmount' | 'vatRate'>) {
  // Remise en % puis remise en montant, sans descendre sous zéro.
  const ht = Math.max(0, Math.round(l.quantity * l.unitPrice * (1 - (l.discountPct ?? 0) / 100) - (l.discountAmount ?? 0)));
  return { ht, vat: Math.round((ht * l.vatRate) / 100) };
}
/** Statut d'une facture émise d'après ce qui a été encaissé et crédité par avoir. */
export function invoiceStatus(total: number, paid: number, credited: number): SalesDocStatus {
  if (credited >= total) return 'credited';
  if (paid + credited >= total) return 'paid';
  return paid > 0 || credited > 0 ? 'partially_paid' : 'issued';
}
/**
 * Prix présenté sur le document et remise totale de la ligne. Si l'article a été vendu sous son prix catalogue
 * (prix modifié à la main), le prix catalogue est affiché et l'écart compte dans la remise, avec la remise saisie.
 */
export const shownPrice = (l: { quantity: string; unit_price: string; total_ht: string; list_price?: string | null }) => {
  const unit = Number(l.unit_price), list = Number(l.list_price ?? 0);
  const base = list > unit ? list : unit;
  return { listPrice: list > unit ? list : null, discount: Math.max(0, Math.round(Number(l.quantity) * base) - Number(l.total_ht)) };
};
/** Reste à payer et trop-perçu (le client a payé plus que ce qui reste dû après avoir). */
/** Reste à payer d'une facture ; une retenue de garantie non libérée n'est pas encore exigible. */
export const balance = (d: { total_ttc: string; paid_amount: string; credited_amount: string; refunded_amount?: string; retention_held?: string | null }) => {
  const due = Number(d.total_ttc) - Number(d.paid_amount) - Number(d.credited_amount) + Number(d.refunded_amount ?? 0) - Number(d.retention_held ?? 0);
  return { remaining: Math.max(0, due), refundDue: Math.max(0, -due) };
};

/** Retenue de garantie d'une facture : montant figé à l'émission (estimé sur le TTC tant qu'elle est en brouillon). */
export const retentionOf = (d: { total_ttc: string; retention_pct?: string | null }) => Math.round(Number(d.total_ttc) * Number(d.retention_pct ?? 0) / 100);
export function retentionView(d: { type: string; status: string; total_ttc: string; retention_pct?: string | null; retention_amount?: string; retention_released_at?: Date | null }) {
  if (d.type !== 'invoice' || !d.retention_pct) return null;
  const amount = d.status === 'draft' ? retentionOf(d) : Number(d.retention_amount ?? 0);
  return { pct: Number(d.retention_pct), amount, held: d.retention_released_at ? 0 : amount, releasedAt: d.retention_released_at ?? null, netToPay: Number(d.total_ttc) - amount };
}

export function computeTotals(lines: LineInput[]) {
  const totals = lines.map(computeLine);
  const ht = totals.reduce((s, x) => s + x.ht, 0);
  const vat = totals.reduce((s, x) => s + x.vat, 0);
  return { lines: totals, ht, vat, ttc: ht + vat };
}

type SalesDocumentRow = Awaited<ReturnType<SalesService['doc']>>;

/** Devise, cours et totaux en devise repris d'un document à l'autre (devis → commande → facture → avoir). */
export const fxCopy = (src: { currency: string; fx_rate: string | null; fx_total_ht: string | null; fx_total_vat: string | null; fx_total_ttc: string | null }) =>
  ({ currency: src.currency, fx_rate: src.fx_rate, fx_total_ht: src.fx_total_ht, fx_total_vat: src.fx_total_vat, fx_total_ttc: src.fx_total_ttc });

/** Bloc « devise » de la lecture d'un document (vide en francs CFA). */
export const fxView = (d: { currency: string; fx_rate: string | null; fx_total_ht: string | null; fx_total_vat: string | null; fx_total_ttc: string | null; fx_paid_amount: string; fx_credited_amount?: string }) => d.fx_rate ? {
  currency: d.currency, rate: Number(d.fx_rate), totalHt: Number(d.fx_total_ht), totalVat: Number(d.fx_total_vat), totalTtc: Number(d.fx_total_ttc),
  paidAmount: Number(d.fx_paid_amount), creditedAmount: Number(d.fx_credited_amount ?? 0),
  remaining: Math.max(0, round2(Number(d.fx_total_ttc) - Number(d.fx_paid_amount) - Number(d.fx_credited_amount ?? 0))),
} : null;
/** Montants d'une ligne dans la devise du document. */
export const fxLineView = (l: { fx_unit_price: string | null; fx_discount_amount: string | null; fx_total_ht: string | null; fx_total_vat: string | null }) => l.fx_unit_price === null ? null : {
  unitPrice: Number(l.fx_unit_price), discountAmount: Number(l.fx_discount_amount ?? 0), totalHt: Number(l.fx_total_ht), totalVat: Number(l.fx_total_vat),
};

@Injectable()
export class SalesService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, private readonly treasury: TreasuryService, private readonly accounting: AccountingService, private readonly stock: StockService, private readonly mail: MailService) {}

  private async doc(trx: TenantTrx, id: string, lock = false) {
    if (!isUuid(id)) throw notFound('Document');
    const d = await trx.selectFrom('sales_document').selectAll().where('id', '=', id).$if(lock, (q) => q.forUpdate()).executeTakeFirst();
    if (!d) throw notFound('Document');
    return d;
  }

  private async customer(trx: TenantTrx, contactId: string) {
    if (!isUuid(contactId)) throw badRequest('Client introuvable.', undefined, 'unknown_contact');
    const c = await trx.selectFrom('contact').selectAll().where('id', '=', contactId).executeTakeFirst();
    if (!c) throw badRequest('Client introuvable.', undefined, 'unknown_contact');
    if (c.archived_at) throw conflict(`Le contact ${c.code} est archivé.`, 'contact_archived');
    if (c.kind === 'supplier') throw badRequest(`${c.name} est enregistré comme fournisseur uniquement : modifiez sa fiche pour en faire aussi un client.`, undefined, 'not_a_customer');
    return c;
  }

  private async writeLines(trx: TenantTrx, t: TenantInfo, documentId: string, lines: LineInput[], contactId?: string | null, rate: number | null = null) {
    const productIds = [...new Set(lines.map((l) => l.productId).filter((x): x is string => !!x))];
    const prices = new Map<string, string>();
    if (productIds.length) {
      if (!productIds.every(isUuid)) throw badRequest('Article introuvable.', undefined, 'unknown_product');
      const found = await trx.selectFrom('product').select(['id', 'sale_price']).where('id', 'in', productIds).execute();
      if (found.length !== productIds.length) throw badRequest('Un ou plusieurs articles sont introuvables.', undefined, 'unknown_product');
      for (const p of found) prices.set(p.id, p.sale_price);
    }
    const units = await resolveLineUnits(trx, t, lines);
    // Liste de prix du client (fonctionnalité activée) : prix de référence de la ligne pour l'affichage des remises.
    const tariff = t.features.has(PRICE_LISTS) ? await customerTariff(trx, contactId) : null;
    // Document en devise : prix saisis dans la devise, montants en francs CFA convertis au cours du document.
    const conv = rate ? convertLines(lines, rate) : null;
    const totals = conv ? conv.xof : computeTotals(lines);
    await trx.deleteFrom('sales_document_line').where('document_id', '=', documentId).execute();
    await trx.insertInto('sales_document_line').values(lines.map((l, i) => ({
      company_id: t.companyId, document_id: documentId, position: i + 1, product_id: l.productId ?? null, description: l.description,
      quantity: l.quantity, unit: (l.unitId && units.get(l.unitId)?.name) || (l.unit ?? null), unit_price: conv ? conv.columns[i].unit_price : l.unitPrice, discount_pct: l.discountPct ?? 0,
      discount_amount: conv ? conv.columns[i].discount_amount : l.discountAmount ?? 0, vat_rate: l.vatRate,
      unit_factor: l.unitId ? units.get(l.unitId)!.factor : 1,
      fx_unit_price: conv?.columns[i].fx_unit_price ?? null, fx_discount_amount: conv?.columns[i].fx_discount_amount ?? null,
      fx_total_ht: conv?.columns[i].fx_total_ht ?? null, fx_total_vat: conv?.columns[i].fx_total_vat ?? null,
      // Prix de référence : catalogue de l'unité vendue (son prix propre, sinon article × coefficient),
      // ramené au prix de la liste du client quand il en a une.
      list_price: (() => {
        if (!l.productId || conv) return null;
        const u = l.unitId ? units.get(l.unitId)! : null;
        const base = prices.has(l.productId) ? Number(prices.get(l.productId)) : null;
        const catalogue = u ? u.salePrice ?? (base === null ? null : Math.round(base * u.factor)) : base;
        return catalogue === null ? null : tariffPrice(tariff, l.productId, l.unitId ?? null, l.quantity, catalogue);
      })(),
      total_ht: totals.lines[i].ht, total_vat: totals.lines[i].vat,
    }))).execute();
    return { ...totals, doc: { total_ht: totals.ht, total_vat: totals.vat, total_ttc: totals.ttc, ...fxDocColumns(rate, conv?.fx) } };
  }

  async list(t: TenantInfo, f: { type: SalesDocType; status?: string; q?: string }) {
    return this.db.tenant(t.ctx, async (trx) => {
      let q = trx.selectFrom('sales_document as d').innerJoin('contact as c', (j) => j.onRef('c.id', '=', 'd.contact_id').onRef('c.company_id', '=', 'd.company_id'))
        .select(['d.id', 'd.type', 'd.status', 'd.number', 'd.issue_date as issueDate', 'd.due_date as dueDate', 'd.valid_until as validUntil',
          'd.total_ht as totalHt', 'd.total_vat as totalVat', 'd.total_ttc as totalTtc', 'd.paid_amount as paidAmount', 'd.credited_amount as creditedAmount', 'd.refunded_amount as refundedAmount', 'd.retention_held as retentionHeld', 'd.currency', 'd.fx_total_ttc as fxTotalTtc',
          'd.delivery_date as deliveryDate', 'd.customer_ref as customerRef', 'd.created_at as createdAt', 'd.validated_at as validatedAt',
          'c.id as contactId', 'c.name as contactName', 'c.code as contactCode', 'd.site_id as siteId',
          (eb) => eb.selectFrom('site as s').select('s.name').whereRef('s.id', '=', 'd.site_id').whereRef('s.company_id', '=', 'd.company_id').as('siteName')])
        .where('d.type', '=', f.type).orderBy('d.created_at', 'desc').limit(1000);
      q = inScope(q, t, 'd.site_id');
      if (f.status) q = q.where('d.status', '=', f.status as any);
      if (f.q) {
        const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        q = q.where((eb) => eb.or([eb('d.number', 'ilike', like), eb('c.name', 'ilike', like), eb('c.code', 'ilike', like)]));
      }
      const rows = await q.execute();
      // Articles de chaque pièce (« Riz 25 kg × 2, Huile 5 L × 1 »), dans l'ordre des lignes.
      const lines = rows.length ? await trx.selectFrom('sales_document_line').select(['document_id', 'description', 'quantity'])
        .where('document_id', 'in', rows.map((r) => r.id)).orderBy('document_id').orderBy('position').execute() : [];
      const items = new Map<string, string[]>();
      for (const l of lines) items.set(l.document_id, [...(items.get(l.document_id) ?? []), `${l.description} × ${Number(l.quantity).toLocaleString('fr-FR')}`]);
      const now = today();
      return rows.map((r) => ({
        items: items.get(r.id)?.join(', ') ?? '',
        ...r, totalHt: Number(r.totalHt), totalVat: Number(r.totalVat), totalTtc: Number(r.totalTtc), paidAmount: Number(r.paidAmount), creditedAmount: Number(r.creditedAmount),
        fxTotalTtc: r.fxTotalTtc === null ? null : Number(r.fxTotalTtc),
        remaining: r.type === 'invoice' && r.status !== 'draft' ? balance({ total_ttc: r.totalTtc, paid_amount: r.paidAmount, credited_amount: r.creditedAmount, refunded_amount: r.refundedAmount, retention_held: r.retentionHeld }).remaining : 0,
        retentionHeld: Number(r.retentionHeld ?? 0),
        overdue: r.type === 'invoice' && OPEN_INVOICE.includes(r.status) && !!r.dueDate && r.dueDate < now
          && balance({ total_ttc: r.totalTtc, paid_amount: r.paidAmount, credited_amount: r.creditedAmount, refunded_amount: r.refundedAmount, retention_held: r.retentionHeld }).remaining > 0,
      }));
    });
  }

  async get(t: TenantInfo, id: string) {
    return this.db.tenant(t.ctx, (trx) => this.view(trx, id));
  }

  /** Lecture complète d'un document dans une transaction déjà ouverte (espace entreprise ou lien de consultation). */
  async view(trx: TenantTrx, id: string) {
    const d = await this.doc(trx, id);
    const contact = await trx.selectFrom('contact').select(['id', 'code', 'name', 'tax_id as taxId', 'rccm', 'email', 'phone', 'address', 'city', 'payment_terms_days as paymentTermsDays'])
      .where('id', '=', d.contact_id).executeTakeFirstOrThrow();
    const lines = await trx.selectFrom('sales_document_line').selectAll().where('document_id', '=', id).orderBy('position').execute();
    const payments = await trx.selectFrom('sales_payment as p')
      .leftJoin('treasury_movement as m', (j) => j.onRef('m.source_id', '=', 'p.id').onRef('m.company_id', '=', 'p.company_id'))
      .leftJoin('treasury_account as a', (j) => j.onRef('a.id', '=', 'm.account_id').onRef('a.company_id', '=', 'm.company_id'))
      .select(['p.id', 'p.amount', 'p.paid_on as paidOn', 'p.method', 'p.reference', 'p.created_at as createdAt', 'a.name as accountName', 'p.fx_amount', 'p.fx_rate', 'p.fx_difference'])
      .where('p.document_id', '=', id).orderBy('p.paid_on').orderBy('p.created_at').execute();
    const refunds = await trx.selectFrom('treasury_movement as m')
      .innerJoin('treasury_account as a', (j) => j.onRef('a.id', '=', 'm.account_id').onRef('a.company_id', '=', 'm.company_id'))
      .select(['m.id', 'm.amount', 'm.date', 'm.reference', 'a.name as accountName']).where('m.source_type', '=', 'sales_refund').where('m.source_id', '=', id).orderBy('m.date').execute();
    // Chaîne du document : devis → bon de commande → facture → avoirs (en amont et en aval)
    const upstream = [d.source_quote_id, d.source_order_id, d.source_invoice_id].filter((x): x is string => !!x);
    const related = await trx.selectFrom('sales_document').select(['id', 'type', 'number', 'status', 'total_ttc as totalTtc'])
      .where((eb) => eb.or([
        ...(upstream.length ? [eb('id', 'in', upstream)] : []), eb('source_quote_id', '=', id), eb('source_order_id', '=', id), eb('source_invoice_id', '=', id),
      ])).where('id', '!=', id).orderBy('created_at').execute();
    const reminders = await trx.selectFrom('sales_reminder as r').leftJoin('user_account as u', 'u.id', 'r.created_by')
      .select(['r.id', 'r.channel', 'r.note', 'r.promised_on as promisedOn', 'r.created_at as createdAt', 'u.full_name as by'])
      .where('r.document_id', '=', id).orderBy('r.created_at', 'desc').execute();
    const vatBreakdown = Object.values(lines.reduce<Record<string, { rate: number; base: number; vat: number }>>((acc, l) => {
      const k = String(Number(l.vat_rate));
      acc[k] ??= { rate: Number(l.vat_rate), base: 0, vat: 0 };
      acc[k].base += Number(l.total_ht); acc[k].vat += Number(l.total_vat);
      return acc;
    }, {})).sort((a, b) => b.rate - a.rate);
    const fx = fxView(d);
    return {
      fx, id: d.id, type: d.type, status: d.status, number: d.number, issueDate: d.issue_date, dueDate: d.due_date, validUntil: d.valid_until,
      siteId: d.site_id, siteName: (await trx.selectFrom('site').select('name').where('id', '=', d.site_id).executeTakeFirst())?.name ?? null,
      currency: d.currency, notes: d.notes, restock: d.restock, validatedAt: d.validated_at, sourceQuoteId: d.source_quote_id, sourceOrderId: d.source_order_id,
      deliveryDate: d.delivery_date, customerRef: d.customer_ref, warehouseId: d.warehouse_id, salespersonId: d.salesperson_id ?? null,
      onlineDecision: d.online_decision_at ? { at: d.online_decision_at, name: d.online_decision_name, comment: d.online_decision_comment } : null,
      project: d.project_id ? await trx.selectFrom('project').select(['id', 'number', 'title']).where('id', '=', d.project_id).executeTakeFirst() ?? null : null,
      contract: d.contract_id ? { id: d.contract_id, number: (await trx.selectFrom('sales_contract').select('number').where('id', '=', d.contract_id).executeTakeFirst())?.number ?? null, periodStart: d.period_start, periodEnd: d.period_end } : null,
      salespersonName: d.salesperson_id ? await trx.selectFrom('employee').select(['first_name', 'last_name']).where('id', '=', d.salesperson_id).executeTakeFirst().then((e) => e ? `${e.first_name} ${e.last_name}` : null) : null,
      customer: d.status === 'draft' ? contact : { ...contact, ...(d.customer as object) }, contact,
      totalHt: Number(d.total_ht), totalVat: Number(d.total_vat), totalTtc: Number(d.total_ttc), paidAmount: Number(d.paid_amount), creditedAmount: Number(d.credited_amount), refundedAmount: Number(d.refunded_amount),
      refunds: refunds.map((r) => ({ ...r, amount: Number(r.amount) })),
      ...(d.type === 'invoice' ? balance(d) : { remaining: 0, refundDue: 0 }), sourceInvoiceId: d.source_invoice_id, vatBreakdown, reminders,
      retention: retentionView(d), advanceRecovery: Number(d.advance_recovery ?? 0), fne: await fneView(d),
      related: related.map((r) => ({ ...r, totalTtc: Number(r.totalTtc) })),
      lines: lines.map((l) => ({ id: l.id, productId: l.product_id, description: l.description, quantity: Number(l.quantity), unit: l.unit, unitFactor: Number(l.unit_factor),
        unitPrice: Number(l.unit_price), discountPct: Number(l.discount_pct), discountAmount: Number(l.discount_amount), vatRate: Number(l.vat_rate), totalHt: Number(l.total_ht), totalVat: Number(l.total_vat),
        // Remise totale de la ligne en FCFA (pourcentage et montant confondus).
        ...shownPrice(l), fx: fxLineView(l) })),
      payments: payments.map(({ fx_amount, fx_rate, fx_difference, ...p }) => ({ ...p, amount: Number(p.amount),
        fx: fx_amount === null ? null : { amount: Number(fx_amount), rate: Number(fx_rate), difference: Number(fx_difference) } })),
      lastPaidOn: payments.at(-1)?.paidOn ?? null,
    };
  }

  /** Site et entrepôt d'un nouveau document : ceux de l'entrepôt choisi, sinon le site affiché (le site principal à défaut). */
  private async placement(trx: TenantTrx, t: TenantInfo, warehouseId?: string | null) {
    if (warehouseId) {
      const w = await this.stock.warehouseFor(trx, t, warehouseId);
      assertSiteAccess(t, w.site_id);
      return { warehouse_id: w.id, site_id: w.site_id };
    }
    const site = workingSite(t);
    return { warehouse_id: null, ...(site ? { site_id: site } : {}) };
  }

  async create(t: TenantInfo, type: SalesDocType, input: DocInput) {
    const id = await this.db.tenant(t.ctx, async (trx) => {
      const contact = await this.customer(trx, input.contactId);
      // Commercial : celui choisi, sinon le commercial attitré du client (fonctionnalité « Commissions »).
      await assertSalesperson(trx, t, input.salespersonId);
      const attitre = t.features.has(COMMISSIONS) && contact.salesperson_id
        ? (await trx.selectFrom('commission_plan').select('employee_id').where('employee_id', '=', contact.salesperson_id).where('active', '=', true).executeTakeFirst())?.employee_id ?? null : null;
      const salesperson = input.salespersonId !== undefined ? input.salespersonId : attitre;
      const fx = await resolveFx(trx, t, input, input.issueDate ?? today());
      const d = await trx.insertInto('sales_document').values({
        company_id: t.companyId, type, contact_id: input.contactId, issue_date: input.issueDate ?? today(), currency: fx.currency, fx_rate: fx.rate, due_date: type === 'invoice' ? input.dueDate ?? null : null,
        valid_until: type === 'quote' ? input.validUntil ?? null : null, notes: input.notes ?? null, number: null, source_quote_id: null, validated_by: null, created_by: t.ctx.userId,
        salesperson_id: salesperson,
        ...(type === 'order' ? { delivery_date: input.deliveryDate ?? null, customer_ref: input.customerRef ?? null } : {}),
        ...(await this.placement(trx, t, input.warehouseId)),
      }).returning('id').executeTakeFirstOrThrow();
      const totals = await this.writeLines(trx, t, d.id, input.lines, input.contactId, fx.rate);
      await trx.updateTable('sales_document').set(totals.doc).where('id', '=', d.id).execute();
      await this.audit.tenant(trx, t.ctx, { action: `${type}.created`, entityType: 'sales_document', entityId: d.id, data: { totalTtc: totals.ttc } });
      return d.id;
    });
    return this.get(t, id);
  }

  /**
   * Brouillon de facture d'une période de contrat, dans une transaction ouverte (saisie ou tournée quotidienne).
   * Commercial : celui attitré du client (fonctionnalité « Commissions »), s'il est actif.
   */
  async draftFromContract(trx: TenantTrx, t: TenantInfo, c: { contractId?: string | null; leaseId?: string | null; dueDate?: string | null; projectId?: string | null; contactId: string; siteId: string | null; issueDate: string;
    periodStart?: string | null; periodEnd?: string | null; notes: string | null; lines: LineInput[]; createdBy: string | null; retentionPct?: number | null; advanceRecovery?: number }) {
    const contact = await this.customer(trx, c.contactId);
    const salesperson = t.features.has(COMMISSIONS) && contact.salesperson_id
      ? (await trx.selectFrom('commission_plan').select('employee_id').where('employee_id', '=', contact.salesperson_id).where('active', '=', true).executeTakeFirst())?.employee_id ?? null : null;
    const d = await trx.insertInto('sales_document').values({
      company_id: t.companyId, type: 'invoice', contact_id: c.contactId, issue_date: c.issueDate, due_date: c.dueDate ?? null, valid_until: null, notes: c.notes, number: null,
      source_quote_id: null, validated_by: null, created_by: c.createdBy, salesperson_id: salesperson, contract_id: c.contractId ?? null, ...(c.leaseId ? { lease_id: c.leaseId } : {}), period_start: c.periodStart ?? null, period_end: c.periodEnd ?? null,
      project_id: c.projectId ?? null, retention_pct: c.retentionPct ?? null, advance_recovery: c.advanceRecovery ?? 0,
      ...(c.siteId ? { site_id: c.siteId } : {}),
    }).returning('id').executeTakeFirstOrThrow();
    const totals = await this.writeLines(trx, t, d.id, c.lines, c.contactId);
    await trx.updateTable('sales_document').set(totals.doc).where('id', '=', d.id).execute();
    await this.audit.tenant(trx, t.ctx, { action: 'invoice.created', entityType: 'sales_document', entityId: d.id, data: { totalTtc: totals.ttc, ...(c.contractId ? { contractId: c.contractId, period: [c.periodStart, c.periodEnd] } : {}), ...(c.projectId ? { projectId: c.projectId } : {}) } });
    return { id: d.id, totalTtc: totals.ttc };
  }

  async update(t: TenantInfo, id: string, input: Partial<DocInput>) {
    await this.db.tenant(t.ctx, async (trx) => {
      const d = await this.doc(trx, id, true);
      if (d.status !== 'draft') throw conflict(`${LABEL[d.type]} ${d.number} est validé(e) : il n'est plus modifiable.`, 'document_locked');
      if (d.type === 'credit_note' && input.contactId && input.contactId !== d.contact_id) throw badRequest("Le client d'un avoir est celui de la facture d'origine.", undefined, 'credit_note_contact');
      if (input.contactId) await this.customer(trx, input.contactId);
      const patch: Record<string, unknown> = {};
      if (input.contactId) patch.contact_id = input.contactId;
      if (input.salespersonId !== undefined && input.salespersonId !== d.salesperson_id) {
        await assertSalesperson(trx, t, input.salespersonId, d.salesperson_id);
        patch.salesperson_id = input.salespersonId;
      }
      if (input.issueDate) patch.issue_date = input.issueDate;
      if (input.notes !== undefined) patch.notes = input.notes;
      if (d.type === 'invoice' && input.dueDate !== undefined) patch.due_date = input.dueDate;
      if (d.type === 'quote' && input.validUntil !== undefined) patch.valid_until = input.validUntil;
      if (d.type === 'order' && input.deliveryDate !== undefined) patch.delivery_date = input.deliveryDate;
      if (d.type === 'order' && input.customerRef !== undefined) patch.customer_ref = input.customerRef;
      if (d.type === 'credit_note' && input.restock !== undefined) patch.restock = input.restock;
      if (input.warehouseId !== undefined) {
        const w = input.warehouseId ? await this.stock.warehouseFor(trx, t, input.warehouseId) : null;
        if (w && w.site_id !== d.site_id) throw badRequest("Cet entrepôt appartient à un autre site que le document.", undefined, 'warehouse_other_site');
        patch.warehouse_id = w?.id ?? null;
      }
      // Changer de devise ou de cours recalcule les lignes : elles doivent accompagner la modification.
      const fx = await resolveFx(trx, t, input, (patch.issue_date as string | undefined) ?? d.issue_date, d);
      if (d.type === 'credit_note' && fx.currency !== d.currency) throw badRequest("La devise d'un avoir est celle de la facture d'origine.", undefined, 'credit_note_currency');
      if ((fx.currency !== d.currency || (fx.rate ?? null) !== (d.fx_rate === null ? null : Number(d.fx_rate))) && !input.lines) {
        throw badRequest('Envoyez les lignes avec le changement de devise ou de cours.', undefined, 'lines_required');
      }
      if (input.lines) {
        const totals = await this.writeLines(trx, t, id, input.lines, (patch.contact_id as string | undefined) ?? d.contact_id, fx.rate);
        Object.assign(patch, { currency: fx.currency, ...totals.doc });
      }
      if (Object.keys(patch).length) await trx.updateTable('sales_document').set(patch).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: `${d.type}.updated`, entityType: 'sales_document', entityId: id, data: { fields: Object.keys(patch) } });
    });
    return this.get(t, id);
  }

  async remove(t: TenantInfo, id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const d = await this.doc(trx, id, true);
      if (d.status !== 'draft') throw conflict('Seul un brouillon peut être supprimé. Une facture émise se corrige par un avoir.', 'document_locked');
      // Pièce remise en brouillon après émission : elle libère son numéro (repris par la prochaine pièce émise).
      let released: 'rewound' | 'kept' | null = null;
      if (d.number) {
        const paid = await trx.selectFrom('sales_payment').select('id').where('document_id', '=', id).executeTakeFirst();
        if (paid) throw conflict(`${LABEL[d.type]} ${d.number} a déjà reçu un encaissement : elle ne peut pas être supprimée. Corrigez-la par un avoir.`, 'document_paid');
        const credit = await trx.selectFrom('sales_document').select('number').where('source_invoice_id', '=', id).executeTakeFirst();
        if (credit) throw conflict(`Un avoir${credit.number ? ` (${credit.number})` : ''} est rattaché à la facture ${d.number} : supprimez-le d'abord.`, 'credit_note_pending');
        await trx.deleteFrom('sales_reminder').where('document_id', '=', id).execute();
        await trx.deleteFrom('document_share').where('document_id', '=', id).execute();
      }
      await trx.deleteFrom('sales_document').where('id', '=', id).execute();
      if (d.number) released = await releaseNumber(trx, t.companyId, d.type, d.number, t.ctx.userId);
      // Le document d'origine redevient transformable : la commande redevient à facturer, le devis à commander.
      if (d.type === 'invoice' && d.source_order_id) {
        await trx.updateTable('sales_document').set({ status: 'confirmed' }).where('id', '=', d.source_order_id).where('status', '=', 'invoiced').execute();
        if (d.source_quote_id) await trx.updateTable('sales_document').set({ status: 'ordered' }).where('id', '=', d.source_quote_id).where('status', '=', 'invoiced').execute();
      } else if (d.source_quote_id && (d.type === 'invoice' || d.type === 'order')) {
        await trx.updateTable('sales_document').set({ status: 'accepted' }).where('id', '=', d.source_quote_id).where('status', 'in', ['invoiced', 'ordered']).execute();
      }
      await this.audit.tenant(trx, t.ctx, { action: `${d.type}.deleted`, entityType: 'sales_document', entityId: id, data: { totalTtc: Number(d.total_ttc), ...(d.number ? { number: d.number, released } : {}) } });
      return { ok: true, number: d.number ?? null, released };
    });
  }

  /** Valide le brouillon : numéro définitif, date du jour, coordonnées du client figées, échéance calculée. */
  async validate(t: TenantInfo, id: string) {
    await this.db.tenant(t.ctx, async (trx) => {
      const d = await this.doc(trx, id, true);
      if (d.status !== 'draft') throw conflict('Ce document est déjà validé.', 'already_validated');
      const lines = await trx.selectFrom('sales_document_line').select('id').where('document_id', '=', id).execute();
      if (!lines.length) throw badRequest('Ajoutez au moins une ligne avant de valider.', undefined, 'no_lines');
      const c = d.type === 'credit_note'
        ? await trx.selectFrom('contact').selectAll().where('id', '=', d.contact_id).executeTakeFirstOrThrow()
        : await this.customer(trx, d.contact_id);
      if (d.type === 'credit_note') await this.applyCreditNote(trx, d);
      // Une facture remise en brouillon reprend son numéro et sa date.
      const issue = d.number ? d.issue_date : today();
      const number = d.number ?? await takeNumber(trx, t.companyId, d.type, PREFIX[d.type], Number(issue.slice(0, 4)));
      const customer = { code: c.code, name: c.name, taxId: c.tax_id, rccm: c.rccm, address: c.address, city: c.city, email: c.email, phone: c.phone };
      const dates = d.type === 'invoice' ? { due_date: d.due_date && d.due_date >= issue ? d.due_date : addDays(issue, c.payment_terms_days) }
        : d.type === 'quote' ? { valid_until: d.valid_until && d.valid_until >= issue ? d.valid_until : addDays(issue, QUOTE_VALIDITY_DAYS) } : {};
      await trx.updateTable('sales_document').set({
        status: d.type === 'quote' ? 'sent' : d.type === 'order' ? 'confirmed' : 'issued', number, issue_date: issue, customer: JSON.stringify(customer), validated_at: new Date(), validated_by: t.ctx.userId, ...dates,
        // Retenue de garantie : son montant est figé à l'émission, sur le TTC définitif.
        ...(d.type === 'invoice' && d.retention_pct ? { retention_amount: retentionOf(d) } : {}),
      }).where('id', '=', id).execute();
      await this.stock.applySalesDocument(trx, t, id);
      await this.accounting.postSalesDocument(trx, t, id);
      await this.audit.tenant(trx, t.ctx, { action: `${d.type}.validated`, entityType: 'sales_document', entityId: id, data: { number, customer: c.name, totalTtc: Number(d.total_ttc) } });
    });
    return this.get(t, id);
  }

  /**
   * Remet en brouillon une facture émise sans encaissement ni avoir, pour la corriger : son écriture est
   * contre-passée, la marchandise rentre en stock, et elle garde son numéro pour la nouvelle émission.
   */
  async resetToDraft(t: TenantInfo, id: string) {
    await this.db.tenant(t.ctx, async (trx) => {
      const d = await this.doc(trx, id, true);
      if (d.fne_reference) throw conflict(`${d.type === 'invoice' ? 'La facture' : "L'avoir"} ${d.number} est certifié${d.type === 'invoice' ? 'e' : ''} FNE (${d.fne_reference}) : ${d.type === 'invoice' ? 'corrigez-la par un avoir' : 'il ne peut plus être remis en brouillon'}.`, 'fne_certified');
      if (d.type === 'credit_note') return this.resetCreditNote(trx, t, d);
      if (d.type !== 'invoice') throw conflict('Seule une facture ou un avoir se remet en brouillon.', 'invalid_state');
      if (d.status === 'draft') throw conflict('Cette facture est déjà en brouillon.', 'already_draft');
      if (d.status !== 'issued' || Number(d.paid_amount) > 0) throw conflict(`La facture ${d.number} a déjà reçu un encaissement ou un avoir : elle ne peut plus être remise en brouillon. Corrigez-la par un avoir.`, 'invoice_settled');
      const cn = await trx.selectFrom('sales_document').select('id').where('source_invoice_id', '=', id).executeTakeFirst();
      if (cn) throw conflict(`Un avoir est en préparation sur la facture ${d.number} : supprimez-le d'abord.`, 'credit_note_pending');
      if (d.retention_released_at) throw conflict(`La retenue de garantie de la facture ${d.number} est libérée : corrigez-la par un avoir.`, 'retention_released');
      const reason = `facture ${d.number} remise en brouillon`;
      await this.stock.revertSource(trx, t, id, `Annulation de la vente ${d.number}`);
      await this.accounting.reverseSource(trx, t, 'sales_document', id, reason);
      await trx.updateTable('sales_document').set({ status: 'draft', validated_at: null, validated_by: null, retention_amount: 0 }).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'invoice.reset_to_draft', entityType: 'sales_document', entityId: id, data: { number: d.number, totalTtc: Number(d.total_ttc) } });
    });
    return this.get(t, id);
  }

  /**
   * Avoir remis en brouillon : son écriture est contre-passée, la marchandise reprise ressort du stock,
   * la facture d'origine retrouve son reste à payer ; il garde son numéro. Refusé s'il a déjà été remboursé.
   */
  private async resetCreditNote(trx: TenantTrx, t: TenantInfo, d: SalesDocumentRow) {
    if (d.status === 'draft') throw conflict('Cet avoir est déjà en brouillon.', 'already_draft');
    if (Number(d.refunded_amount) > 0) throw conflict(`L'avoir ${d.number} a déjà été remboursé : il ne peut plus être remis en brouillon.`, 'credit_note_refunded');
    await this.stock.revertSource(trx, t, d.id, `Annulation du retour ${d.number}`, { blocked: ` La marchandise reprise par l'avoir ${d.number} est déjà ressortie du stock : il ne peut plus être remis en brouillon.` });
    await this.accounting.reverseSource(trx, t, 'sales_document', d.id, `avoir ${d.number} remis en brouillon`);
    if (d.source_invoice_id) {
      const inv = await this.doc(trx, d.source_invoice_id, true);
      if (Number(inv.refunded_amount) > 0) throw conflict(`La facture ${inv.number} a déjà fait l'objet d'un remboursement : l'avoir ${d.number} ne peut plus être remis en brouillon.`, 'invoice_refunded');
      const credited = Math.max(0, Number(inv.credited_amount) - Number(d.total_ttc));
      await trx.updateTable('sales_document').set({ credited_amount: credited, status: invoiceStatus(Number(inv.total_ttc), Number(inv.paid_amount), credited),
        ...(d.fx_total_ttc ? { fx_credited_amount: Math.max(0, round2(Number(inv.fx_credited_amount) - Number(d.fx_total_ttc))) } : {}) }).where('id', '=', inv.id).execute();
    }
    await trx.updateTable('sales_document').set({ status: 'draft', validated_at: null, validated_by: null }).where('id', '=', d.id).execute();
    await this.audit.tenant(trx, t.ctx, { action: 'credit_note.reset_to_draft', entityType: 'sales_document', entityId: d.id, data: { number: d.number, totalTtc: Number(d.total_ttc) } });
  }

  async decideQuote(t: TenantInfo, id: string, accepted: boolean) {
    await this.db.tenant(t.ctx, async (trx) => {
      const d = await this.doc(trx, id, true);
      if (d.type !== 'quote' || d.status !== 'sent') throw conflict("Seul un devis envoyé peut être accepté ou refusé.", 'invalid_state');
      await trx.updateTable('sales_document').set({ status: accepted ? 'accepted' : 'refused' }).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: accepted ? 'quote.accepted' : 'quote.refused', entityType: 'sales_document', entityId: id, data: { number: d.number } });
    });
    return this.get(t, id);
  }

  /** Copie un document (lignes et totaux) en brouillon d'un autre type : rien n'est ressaisi. */
  private async copyAs(trx: TenantTrx, t: TenantInfo, src: SalesDocumentRow, type: 'order' | 'invoice', links: { source_quote_id: string | null; source_order_id?: string | null }) {
    await this.customer(trx, src.contact_id);
    const doc = await trx.insertInto('sales_document').values({
      company_id: t.companyId, type, contact_id: src.contact_id, issue_date: today(), notes: src.notes, warehouse_id: src.warehouse_id, site_id: src.site_id, ...links,
      total_ht: src.total_ht, total_vat: src.total_vat, total_ttc: src.total_ttc, number: null, due_date: null, valid_until: null, validated_by: null, created_by: t.ctx.userId,
      ...fxCopy(src), salesperson_id: src.salesperson_id ?? null,
      ...(type === 'order' ? { delivery_date: null, customer_ref: null } : {}),
    }).returning('id').executeTakeFirstOrThrow();
    const lines = await trx.selectFrom('sales_document_line').selectAll().where('document_id', '=', src.id).orderBy('position').execute();
    await trx.insertInto('sales_document_line').values(lines.map(({ id: _id, document_id: _d, ...l }) => ({ ...l, document_id: doc.id }))).execute();
    return doc.id;
  }

  /** Devis envoyé ou accepté → brouillon de bon de commande client reprenant ses lignes. */
  async toOrder(t: TenantInfo, id: string) {
    const orderId = await this.db.tenant(t.ctx, async (trx) => {
      const q = await this.doc(trx, id, true);
      if (q.type !== 'quote' || !['sent', 'accepted'].includes(q.status)) {
        throw conflict(q.type === 'quote' && q.status === 'ordered' ? `Le devis ${q.number} a déjà un bon de commande.` : 'Seul un devis envoyé ou accepté peut devenir un bon de commande.', 'invalid_state');
      }
      const orderId = await this.copyAs(trx, t, q, 'order', { source_quote_id: q.id });
      await trx.updateTable('sales_document').set({ status: 'ordered' }).where('id', '=', q.id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'quote.ordered', entityType: 'sales_document', entityId: q.id, data: { number: q.number, orderDraft: orderId } });
      return orderId;
    });
    return this.get(t, orderId);
  }

  /**
   * Brouillon de facture reprenant les lignes : depuis un devis envoyé ou accepté, ou depuis un bon de
   * commande confirmé (la facture garde alors le lien vers la commande et vers le devis d'origine).
   */
  async convert(t: TenantInfo, id: string) {
    const invoiceId = await this.db.tenant(t.ctx, async (trx) => {
      const src = await this.doc(trx, id, true);
      if (src.type === 'order') {
        if (src.status !== 'confirmed') throw conflict(src.status === 'invoiced' ? 'Ce bon de commande est déjà facturé.' : 'Seul un bon de commande confirmé peut être facturé.', 'invalid_state');
        const invoiceId = await this.copyAs(trx, t, src, 'invoice', { source_quote_id: src.source_quote_id, source_order_id: src.id });
        await trx.updateTable('sales_document').set({ status: 'invoiced' }).where('id', '=', src.id).execute();
        if (src.source_quote_id) await trx.updateTable('sales_document').set({ status: 'invoiced' }).where('id', '=', src.source_quote_id).where('status', '=', 'ordered').execute();
        await this.audit.tenant(trx, t.ctx, { action: 'order.invoiced', entityType: 'sales_document', entityId: src.id, data: { number: src.number, invoiceDraft: invoiceId } });
        return invoiceId;
      }
      if (src.type !== 'quote' || !['sent', 'accepted'].includes(src.status)) {
        throw conflict(src.type === 'quote' && src.status === 'ordered' ? 'Ce devis a un bon de commande : facturez depuis la commande.' : 'Seul un devis envoyé ou accepté peut être facturé.', 'invalid_state');
      }
      const invoiceId = await this.copyAs(trx, t, src, 'invoice', { source_quote_id: src.id });
      await trx.updateTable('sales_document').set({ status: 'invoiced' }).where('id', '=', src.id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'quote.invoiced', entityType: 'sales_document', entityId: src.id, data: { number: src.number, invoiceDraft: invoiceId } });
      return invoiceId;
    });
    return this.get(t, invoiceId);
  }

  /** Annule un bon de commande confirmé non facturé ; son devis redevient transformable. */
  async cancelOrder(t: TenantInfo, id: string) {
    await this.db.tenant(t.ctx, async (trx) => {
      const o = await this.doc(trx, id, true);
      if (o.type !== 'order' || o.status !== 'confirmed') throw conflict('Seul un bon de commande confirmé et non facturé peut être annulé (un brouillon se supprime).', 'invalid_state');
      await trx.updateTable('sales_document').set({ status: 'cancelled' }).where('id', '=', id).execute();
      if (o.source_quote_id) await trx.updateTable('sales_document').set({ status: 'accepted' }).where('id', '=', o.source_quote_id).where('status', '=', 'ordered').execute();
      await this.audit.tenant(trx, t.ctx, { action: 'order.cancelled', entityType: 'sales_document', entityId: id, data: { number: o.number } });
    });
    return this.get(t, id);
  }

  async addPayment(t: TenantInfo, id: string, p: PaymentAmounts & { paidOn?: string; method: PaymentMethod; reference?: string | null; accountId?: string | null }) {
    await this.db.tenant(t.ctx, async (trx) => {
      const d = await this.doc(trx, id, true);
      if (d.type !== 'invoice' || !OPEN_INVOICE.includes(d.status)) throw conflict("Un encaissement s'enregistre sur une facture émise et non soldée.", 'invalid_state');
      const paidOn = p.paidOn ?? today();
      if (paidOn > today()) throw badRequest("La date d'encaissement ne peut pas être dans le futur.", undefined, 'future_date');
      // En devise : francs CFA reçus au cours du jour, part soldée au cours de la facture, écart de change en 676 / 776.
      const { amount, booked, fx } = await paymentAmounts(trx, d, p, balance(d).remaining, paidOn);
      const account = await this.treasury.resolveAccount(trx, p.accountId, p.method, d.site_id);
      const pay = await trx.insertInto('sales_payment').values({ company_id: t.companyId, document_id: id, amount, paid_on: paidOn, method: p.method, reference: p.reference ?? null, created_by: t.ctx.userId,
        fx_amount: fx?.amount ?? null, fx_rate: fx?.rate ?? null, fx_difference: fx?.difference ?? 0 }).returning('id').executeTakeFirstOrThrow();
      await this.treasury.record(trx, t, { accountId: account.id, date: paidOn, direction: 'in', amount, category: 'customer_payment', label: `Encaissement ${d.number}${fx ? ` (${fx.amount.toLocaleString('fr-FR')} ${d.currency})` : ''}`,
        contactId: d.contact_id, sourceType: 'sales_payment', sourceId: pay.id, reference: p.reference, fxDifference: fx?.difference });
      const paid = Number(d.paid_amount) + booked;
      await trx.updateTable('sales_document').set({ paid_amount: paid, status: invoiceStatus(Number(d.total_ttc), paid, Number(d.credited_amount)),
        ...(fx ? { fx_paid_amount: round2(Number(d.fx_paid_amount) + fx.amount) } : {}) }).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'invoice.payment_recorded', entityType: 'sales_document', entityId: id, data: { number: d.number, amount, method: p.method, ...(fx ? { currency: d.currency, fxAmount: fx.amount, fxRate: fx.rate, fxDifference: fx.difference } : {}) } });
    });
    return this.get(t, id);
  }

  /** Rembourse au client tout ou partie du trop-perçu d'une facture (après avoir). */
  async refund(t: TenantInfo, id: string, r: { amount?: number; method: PaymentMethod; accountId?: string | null; paidOn?: string; reference?: string | null }) {
    await this.db.tenant(t.ctx, async (trx) => {
      const d = await this.doc(trx, id, true);
      if (d.type !== 'invoice' || d.status === 'draft') throw conflict('Un remboursement se rattache à une facture émise.', 'invalid_state');
      const { refundDue } = balance(d);
      if (refundDue <= 0) throw conflict(`La facture ${d.number} n'a pas de trop-perçu à rembourser.`, 'nothing_to_refund');
      if (!r.amount) throw badRequest('Indiquez le montant du remboursement (en francs CFA).', undefined, 'amount_required');
      if (r.amount > refundDue) throw badRequest(`Le remboursement dépasse le trop-perçu (${refundDue.toLocaleString('fr-FR')} FCFA).`, undefined, 'amount_too_high');
      const account = await this.treasury.resolveAccount(trx, r.accountId, r.method, d.site_id);
      await this.treasury.record(trx, t, { accountId: account.id, date: r.paidOn ?? today(), direction: 'out', amount: r.amount, category: 'customer_refund',
        label: `Remboursement du trop-perçu ${d.number}`, contactId: d.contact_id, sourceType: 'sales_refund', sourceId: d.id, reference: r.reference });
      await trx.updateTable('sales_document').set({ refunded_amount: Number(d.refunded_amount) + r.amount }).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'invoice.refund_recorded', entityType: 'sales_document', entityId: id, data: { number: d.number, amount: r.amount, account: account.name } });
    });
    return this.get(t, id);
  }

  /** L'avoir validé diminue le reste à payer de sa facture ; il ne peut pas dépasser ce qui n'a pas encore été crédité. */
  private async applyCreditNote(trx: TenantTrx, cn: { source_invoice_id: string | null; total_ttc: string; fx_total_ttc: string | null }) {
    const inv = await this.doc(trx, cn.source_invoice_id!, true);
    const creditable = Number(inv.total_ttc) - Number(inv.credited_amount);
    if (Number(cn.total_ttc) > creditable) {
      throw badRequest(`L'avoir (${Number(cn.total_ttc).toLocaleString('fr-FR')} FCFA) dépasse le montant encore créditable de la facture ${inv.number} (${creditable.toLocaleString('fr-FR')} FCFA).`, undefined, 'credit_too_high');
    }
    const credited = Number(inv.credited_amount) + Number(cn.total_ttc);
    await trx.updateTable('sales_document').set({ credited_amount: credited, status: invoiceStatus(Number(inv.total_ttc), Number(inv.paid_amount), credited),
      ...(cn.fx_total_ttc ? { fx_credited_amount: round2(Number(inv.fx_credited_amount) + Number(cn.fx_total_ttc)) } : {}) }).where('id', '=', inv.id).execute();
  }

  /** Prépare un avoir reprenant les lignes de la facture (à réduire pour un avoir partiel). */
  async createCreditNote(t: TenantInfo, invoiceId: string) {
    const id = await this.db.tenant(t.ctx, async (trx) => {
      const inv = await this.doc(trx, invoiceId, true);
      if (inv.type !== 'invoice' || inv.status === 'draft') throw conflict("Un avoir s'établit sur une facture émise. Un brouillon se modifie ou se supprime.", 'invalid_state');
      if (Number(inv.credited_amount) >= Number(inv.total_ttc)) throw conflict(`La facture ${inv.number} est déjà entièrement annulée par avoir.`, 'already_credited');
      const pending = await trx.selectFrom('sales_document').select('id').where('source_invoice_id', '=', inv.id).where('status', '=', 'draft').executeTakeFirst();
      if (pending) return pending.id;
      const cn = await trx.insertInto('sales_document').values({
        company_id: t.companyId, type: 'credit_note', contact_id: inv.contact_id, issue_date: today(), source_invoice_id: inv.id, notes: `Avoir sur la facture ${inv.number}`, site_id: inv.site_id,
        total_ht: inv.total_ht, total_vat: inv.total_vat, total_ttc: inv.total_ttc, number: null, due_date: null, valid_until: null, source_quote_id: null, validated_by: null, created_by: t.ctx.userId,
        ...fxCopy(inv),
      }).returning('id').executeTakeFirstOrThrow();
      const lines = await trx.selectFrom('sales_document_line').selectAll().where('document_id', '=', inv.id).orderBy('position').execute();
      await trx.insertInto('sales_document_line').values(lines.map(({ id: _id, document_id: _d, ...l }) => ({ ...l, document_id: cn.id }))).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'credit_note.created', entityType: 'sales_document', entityId: cn.id, data: { invoice: inv.number } });
      return cn.id;
    });
    return this.get(t, id);
  }

  // ------------------------------------------------------------------ envoi par e-mail et lien de consultation
  /** Lien de consultation sans compte, valable 90 jours : seul son empreinte est conservée. */
  private async shareLink(trx: TenantTrx, t: TenantInfo, documentId: string) {
    const secret = randomToken(24);
    const share = await trx.insertInto('document_share').values({
      company_id: t.companyId, document_id: documentId, token_hash: sha256(secret), expires_at: new Date(Date.now() + 90 * 86400_000), created_by: t.ctx.userId, last_viewed_at: null,
    }).returning('id').executeTakeFirstOrThrow();
    return `${config.webUrl}/document?token=${encodeURIComponent(`${t.companyId}.${share.id}.${secret}`)}`;
  }

  private async sender(trx: TenantTrx, t: TenantInfo) {
    const company = await trx.selectFrom('company').select(['name', 'email']).where('id', '=', t.companyId).executeTakeFirstOrThrow();
    const user = await trx.selectFrom('user_account').select(['full_name', 'email']).where('id', '=', t.ctx.userId).executeTakeFirstOrThrow();
    return { company, user, replyTo: company.email ?? user.email };
  }

  /** Envoie un devis, une facture ou un avoir au client, avec un lien vers sa version consultable et imprimable. */
  async send(t: TenantInfo, id: string, input: { to?: string | null; message?: string | null }) {
    const sent = await this.db.tenant(t.ctx, async (trx) => {
      const d = await this.doc(trx, id);
      if (d.status === 'draft') throw conflict("Un brouillon ne s'envoie pas : validez-le d'abord.", 'document_draft');
      const contact = await trx.selectFrom('contact').select(['name', 'email']).where('id', '=', d.contact_id).executeTakeFirstOrThrow();
      const to = input.to ?? contact.email;
      if (!to) throw badRequest(`Aucune adresse e-mail pour ${contact.name} : indiquez-en une ou complétez sa fiche.`, undefined, 'no_email');
      const { company, user, replyTo } = await this.sender(trx, t);
      const url = await this.shareLink(trx, t, id);
      const online = d.type === 'quote' && d.status === 'sent' && t.features.has(QUOTE_ACCEPTANCE);
      const amount = `${Number(d.total_ttc).toLocaleString('fr-FR')} FCFA TTC`;
      const fr = (iso: string | null) => (iso ? new Date(`${iso}T00:00:00Z`).toLocaleDateString('fr-FR', { timeZone: 'UTC' }) : '');
      const intro = {
        quote: `Veuillez trouver notre devis ${d.number} d'un montant de ${amount}, valable jusqu'au ${fr(d.valid_until)}.${online ? ' Vous pouvez l\'accepter ou le refuser en ligne depuis le lien ci-dessous.' : ''}`,
        order: `Nous vous confirmons votre commande ${d.number}${d.customer_ref ? ` (votre référence ${d.customer_ref})` : ''} d'un montant de ${amount}${d.delivery_date ? `, livraison prévue le ${fr(d.delivery_date)}` : ''}.`,
        invoice: `Veuillez trouver notre facture ${d.number} d'un montant de ${amount}${d.due_date ? `, à régler au plus tard le ${fr(d.due_date)}` : ''}.`,
        credit_note: `Veuillez trouver notre avoir ${d.number} d'un montant de ${amount}.`,
      }[d.type];
      await this.mail.enqueue(trx, {
        companyId: t.companyId, to, kind: 'sales_document', entityId: id, fromName: company.name, replyTo, createdBy: t.ctx.userId,
        subject: `${LABEL[d.type]} ${d.number} — ${company.name}`,
        paragraphs: [`Bonjour ${contact.name},`, intro, ...(input.message ? [input.message] : []), `Cordialement,\n${user.full_name}\n${company.name}`],
        action: { label: online ? 'Consulter et accepter le devis' : `Consulter ${{ invoice: 'la facture', quote: 'le devis', order: 'le bon de commande', credit_note: "l'avoir" }[d.type]}`, url },
      });
      await this.audit.tenant(trx, t.ctx, { action: 'sales_document.sent', entityType: 'sales_document', entityId: id, data: { number: d.number, to } });
      return { to, url };
    });
    return { ...(await this.get(t, id)), sentTo: sent.to };
  }

  /** Page de consultation d'un document par son destinataire (lien reçu par e-mail). */
  /** Ouvre un lien de consultation (jeton reçu par e-mail) dans une transaction placée dans l'entreprise du document. */
  private openShare<T>(token: string, fn: (tt: TenantTrx, share: { id: string; document_id: string; created_by: string | null; views: number }, companyId: string) => Promise<T>) {
    const [companyId, shareId, secret] = (token ?? '').split('.');
    if (!isUuid(companyId) || !isUuid(shareId) || !secret) throw notFound('Document');
    return this.db.identity(async (trx) => {
      const tt = await setTenantContext(trx, companyId, '00000000-0000-0000-0000-000000000000');
      const share = await tt.selectFrom('document_share').selectAll().where('id', '=', shareId).executeTakeFirst();
      if (!share || !safeEqual(share.token_hash, sha256(secret)) || new Date(share.expires_at) < new Date()) throw notFound('Document');
      return fn(tt, share, companyId);
    });
  }

  /** Décision en ligne possible : fonctionnalité activée, devis envoyé et encore valable. */
  private async quoteDecision(tt: TenantTrx, d: SalesDocumentRow) {
    if (d.type !== 'quote') return null;
    const enabled = !!(await tt.selectFrom('company_feature').select('feature').where('feature', '=', QUOTE_ACCEPTANCE).executeTakeFirst());
    const expired = !!d.valid_until && d.valid_until < today();
    const decision = d.online_decision_at ? { status: d.status, at: d.online_decision_at, name: d.online_decision_name, comment: d.online_decision_comment } : null;
    if (!enabled && !decision) return null;
    return { canDecide: enabled && d.status === 'sent' && !expired, expired: d.status === 'sent' && expired, decision };
  }

  async publicView(token: string) {
    return this.openShare(token, async (tt, share, companyId) => {
      await tt.updateTable('document_share').set({ views: share.views + 1, last_viewed_at: new Date() }).where('id', '=', share.id).execute();
      const company = { ...await tt.selectFrom('company').select(['name', 'address', 'city', 'phone', 'email', 'rccm', 'tax_id as taxId', 'tax_regime as taxRegime'])
        .where('id', '=', companyId).executeTakeFirstOrThrow(), logo: await logoDataUrl(tt) };
      const v = await this.view(tt, share.document_id);
      // Seul ce qui figure sur le document imprimé est montré : ni relances, ni historique interne.
      return {
        company, type: v.type, number: v.number, status: v.status, issueDate: v.issueDate, dueDate: v.dueDate, validUntil: v.validUntil, deliveryDate: v.deliveryDate, customerRef: v.customerRef, customer: v.customer, notes: v.notes,
        lines: v.lines, vatBreakdown: v.vatBreakdown, totalHt: v.totalHt, totalVat: v.totalVat, totalTtc: v.totalTtc, paidAmount: v.paidAmount,
        creditedAmount: v.creditedAmount, remaining: v.remaining, lastPaidOn: v.lastPaidOn, fx: v.fx, retention: v.retention, fne: v.fne,
        payments: v.payments.map((p) => ({ paidOn: p.paidOn, amount: p.amount, fx: p.fx ? { amount: p.fx.amount } : null })),
        quote: await this.quoteDecision(tt, await this.doc(tt, share.document_id)),
      };
    });
  }

  /**
   * Le client accepte (« Bon pour accord ») ou refuse un devis depuis son lien : nom, date et commentaire sont conservés,
   * et l'expéditeur du devis est prévenu par e-mail.
   */
  async publicDecide(token: string, accepted: boolean, input: { name: string; comment: string | null }) {
    await this.openShare(token, async (tt, share, companyId) => {
      const d = await this.doc(tt, share.document_id, true);
      const q = await this.quoteDecision(tt, d);
      if (!q) throw notFound('Document');
      if (q.decision) throw conflict(`Ce devis a déjà été ${d.status === 'accepted' ? 'accepté' : 'refusé'} en ligne.`, 'already_decided');
      if (q.expired) throw conflict("Ce devis n'est plus valable : demandez-en une mise à jour à votre fournisseur.", 'quote_expired');
      if (!q.canDecide) throw conflict("Ce devis ne peut plus être accepté ou refusé en ligne : contactez votre fournisseur.", 'invalid_state');
      await tt.updateTable('sales_document').set({ status: accepted ? 'accepted' : 'refused', online_decision_at: new Date(), online_decision_name: input.name, online_decision_comment: input.comment })
        .where('id', '=', d.id).execute();
      await tt.insertInto('audit_log').values({ company_id: companyId, actor_type: 'system', actor_id: null, action: accepted ? 'quote.accepted_online' : 'quote.refused_online',
        entity_type: 'sales_document', entity_id: d.id, data: JSON.stringify({ number: d.number, name: input.name, comment: input.comment }), ip: null }).execute();
      // Prévenir celui qui a envoyé le devis, sinon celui qui l'a créé, sinon l'adresse de l'entreprise.
      const company = await tt.selectFrom('company').select(['name', 'email']).where('id', '=', companyId).executeTakeFirstOrThrow();
      const senderId = share.created_by ?? d.created_by;
      const user = senderId ? await tt.selectFrom('user_account').select(['full_name', 'email']).where('id', '=', senderId).executeTakeFirst() : undefined;
      const to = user?.email ?? company.email;
      const contact = await tt.selectFrom('contact').select('name').where('id', '=', d.contact_id).executeTakeFirstOrThrow();
      if (to) {
        const amount = `${Number(d.total_ttc).toLocaleString('fr-FR')} FCFA TTC`;
        await this.mail.enqueue(tt, {
          companyId, to, kind: 'quote_decision', entityId: d.id, fromName: 'Kora ERP', createdBy: null,
          subject: `Devis ${d.number} ${accepted ? 'accepté' : 'refusé'} par ${contact.name}`,
          paragraphs: [
            `Bonjour${user ? ` ${user.full_name}` : ''},`,
            accepted ? `${input.name} a accepté en ligne le devis ${d.number} de ${contact.name} (${amount}), avec la mention « Bon pour accord ».`
              : `${input.name} a refusé en ligne le devis ${d.number} de ${contact.name} (${amount}).`,
            ...(input.comment ? [`Son commentaire : « ${input.comment} »`] : []),
            accepted ? 'Vous pouvez maintenant le transformer en bon de commande ou en facture.' : 'Vous pouvez le recontacter pour en savoir plus ou lui proposer un nouveau devis.',
          ],
          action: { label: 'Ouvrir le devis', url: `${config.webUrl}/app/ventes/${d.id}` },
        });
      }
    });
    return this.publicView(token);
  }


  async addReminder(t: TenantInfo, id: string, r: { channel: ReminderChannel; note?: string | null; promisedOn?: string | null; sendEmail?: boolean; message?: string | null; to?: string | null }) {
    await this.db.tenant(t.ctx, async (trx) => {
      const d = await this.doc(trx, id);
      if (d.type !== 'invoice' || !OPEN_INVOICE.includes(d.status)) throw conflict('Seule une facture émise et non soldée peut être relancée.', 'invalid_state');
      if (r.promisedOn && r.promisedOn < today()) throw badRequest('La date de paiement promise ne peut pas être passée.', undefined, 'past_date');
      if (r.sendEmail) {
        // Relance envoyée par Kora : le message préparé part avec un lien vers la facture.
        const contact = await trx.selectFrom('contact').select(['name', 'email']).where('id', '=', d.contact_id).executeTakeFirstOrThrow();
        const to = r.to ?? contact.email;
        if (!to) throw badRequest(`Aucune adresse e-mail pour ${contact.name} : indiquez-en une ou complétez sa fiche.`, undefined, 'no_email');
        if (!r.message?.trim()) throw badRequest('Le message de relance est vide.', undefined, 'empty_message');
        const { company, replyTo } = await this.sender(trx, t);
        await this.mail.enqueue(trx, {
          companyId: t.companyId, to, kind: 'reminder', entityId: id, fromName: company.name, replyTo, createdBy: t.ctx.userId,
          subject: `Relance — facture ${d.number} — ${company.name}`, paragraphs: r.message.split(/\n{2,}/), action: { label: 'Consulter la facture', url: await this.shareLink(trx, t, id) },
        });
        r = { ...r, channel: 'email', note: [r.note, `E-mail envoyé à ${to}`].filter(Boolean).join(' — ') };
      }
      await trx.insertInto('sales_reminder').values({ company_id: t.companyId, document_id: id, channel: r.channel, note: r.note ?? null, promised_on: r.promisedOn ?? null, created_by: t.ctx.userId }).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'invoice.reminder_recorded', entityType: 'sales_document', entityId: id, data: { number: d.number, channel: r.channel } });
    });
    return this.get(t, id);
  }

  /** Créances clients : factures non soldées, ancienneté du retard et dernière relance. */
  async receivables(t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const now = today();
      const rows = await trx.selectFrom('sales_document as d').innerJoin('contact as c', (j) => j.onRef('c.id', '=', 'd.contact_id').onRef('c.company_id', '=', 'd.company_id'))
        .select((eb) => ['d.id', 'd.number', 'd.issue_date', 'd.due_date', 'd.total_ttc', 'd.paid_amount', 'd.credited_amount', 'd.refunded_amount', 'd.retention_held', 'c.id as contactId', 'c.code as contactCode', 'c.name as contactName', 'c.phone', 'c.email',
          eb.selectFrom('sales_reminder as r').whereRef('r.document_id', '=', 'd.id').select(eb.fn.countAll<string>().as('n')).as('reminderCount'),
          eb.selectFrom('sales_reminder as r').whereRef('r.document_id', '=', 'd.id').select((e) => e.fn.max('r.created_at').as('m')).as('lastReminderAt'),
          eb.selectFrom('sales_reminder as r').whereRef('r.document_id', '=', 'd.id').where('r.promised_on', 'is not', null).orderBy('r.created_at', 'desc').limit(1).select('r.promised_on').as('promisedOn')])
        .where('d.type', '=', 'invoice').where('d.status', 'in', OPEN_INVOICE).$call((q) => inScope(q, t, 'd.site_id')).orderBy('d.due_date').execute();
      // Une facture dont il ne reste que la retenue de garantie non libérée n'est pas à relancer.
      const invoices = rows.filter((r) => balance(r).remaining > 0).map((r) => {
        const daysLate = r.due_date ? Math.floor((Date.parse(now) - Date.parse(r.due_date)) / 86400_000) : 0;
        return {
          id: r.id, number: r.number, issueDate: r.issue_date, dueDate: r.due_date, daysLate, remaining: balance(r).remaining,
          bucket: daysLate <= 0 ? 'not_due' : daysLate <= 30 ? 'd30' : daysLate <= 60 ? 'd60' : daysLate <= 90 ? 'd90' : 'over90',
          contact: { id: r.contactId, code: r.contactCode, name: r.contactName, phone: r.phone, email: r.email },
          reminderCount: Number(r.reminderCount), lastReminderAt: r.lastReminderAt, promisedOn: r.promisedOn,
        };
      });
      const totals = { not_due: 0, d30: 0, d60: 0, d90: 0, over90: 0 } as Record<string, number>;
      for (const i of invoices) totals[i.bucket] += i.remaining;
      return { invoices, totals, total: invoices.reduce((s, i) => s + i.remaining, 0) };
    });
  }

  /** Indicateurs du tableau de bord : chiffre d'affaires, encaissements et créances. */
  async summary(t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const now = today();
      const monthStart = `${now.slice(0, 7)}-01`;
      const inv = await trx.selectFrom('sales_document').select(['status', 'issue_date', 'due_date', 'total_ht', 'total_ttc', 'paid_amount', 'credited_amount', 'refunded_amount'])
        .where('type', '=', 'invoice').where('status', '!=', 'draft').execute();
      const credits = await trx.selectFrom('sales_document').select('total_ht').where('type', '=', 'credit_note').where('status', '=', 'issued').where('issue_date', '>=', monthStart).execute();
      const pay = await trx.selectFrom('sales_payment').select('amount').where('paid_on', '>=', monthStart).execute();
      const quotes = await trx.selectFrom('sales_document').select((eb) => eb.fn.countAll<string>().as('c')).where('type', '=', 'quote').where('status', 'in', ['sent', 'accepted']).executeTakeFirstOrThrow();
      const orders = await trx.selectFrom('sales_document').select('total_ttc').where('type', '=', 'order').where('status', '=', 'confirmed').execute();
      const open = inv.filter((i) => OPEN_INVOICE.includes(i.status));
      const overdue = open.filter((i) => i.due_date && i.due_date < now);
      const due = (rows: typeof inv) => rows.reduce((s, i) => s + balance(i).remaining, 0);
      return {
        // Chiffre d'affaires net : factures émises dans le mois moins avoirs émis dans le mois.
        revenueMonthHt: inv.filter((i) => i.issue_date >= monthStart).reduce((s, i) => s + Number(i.total_ht), 0) - credits.reduce((s, c) => s + Number(c.total_ht), 0),
        collectedMonth: pay.reduce((s, p) => s + Number(p.amount), 0), outstanding: due(open), overdueAmount: due(overdue), overdueCount: overdue.length, openQuotes: Number(quotes.c),
        ordersToInvoice: orders.length, ordersToInvoiceAmount: orders.reduce((s, o) => s + Number(o.total_ttc), 0),
      };
    });
  }

  async exportRows(t: TenantInfo, type: SalesDocType) {
    const rows = await this.list(t, { type });
    await this.db.tenant(t.ctx, (trx) => this.audit.tenant(trx, t.ctx, { action: `${type}.exported`, data: { count: rows.length } }));
    return rows.filter((r) => r.number).map((r) => ({
      numero: r.number, date: r.issueDate, ...(r.type === 'credit_note' ? {} : r.type === 'order' ? { livraison_prevue: r.deliveryDate, reference_client: r.customerRef } : { echeance: r.type === 'invoice' ? r.dueDate : r.validUntil }),
      client_code: r.contactCode, client: r.contactName,
      statut: r.status, total_ht: r.totalHt, tva: r.totalVat, total_ttc: r.totalTtc,
      ...(r.type === 'invoice' ? { encaisse: r.paidAmount, avoirs: r.creditedAmount, reste_a_payer: r.remaining } : {}),
    }));
  }
}
