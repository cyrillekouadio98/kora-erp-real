import { Injectable } from '@nestjs/common';
import { assertSiteAccess, inScope, workingSite } from '../../common/sites';
import { badRequest, conflict, notFound } from '../../common/errors';
import { isUuid } from '../../common/ids';
import { nextNumber } from '../../common/numbering';
import type { TenantInfo } from '../../common/request-context';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import type { PaymentMethod, PurchaseDocStatus, PurchaseDocType } from '../../db/schema';
import { AuditService } from '../audit/audit.service';
import { AccountingService } from '../accounting/accounting.service';
import { StockService } from '../stock/stock.service';
import { TreasuryService } from '../treasury/treasury.service';
import { addDays, computeTotals, fxCopy, fxLineView, fxView, LineInput, today } from '../sales/sales.service';
import { convertLines, fxDocColumns, PaymentAmounts, paymentAmounts, resolveFx, round2 } from '../accounting/fx';
import { resolveLineUnits } from '../sales/units';
import { PurchaseApprovalsService } from './approvals.service';

export interface PurchaseInput {
  contactId: string; supplierRef?: string | null; issueDate?: string; dueDate?: string | null; expectedDate?: string | null; notes?: string | null; warehouseId?: string | null; lines: PurchaseLineInput[];
  /** Multi-devises : devise du document (XOF par défaut) et cours ; les prix des lignes sont dans la devise. */
  currency?: string; fxRate?: number | null;
}
/** Ligne d'achat : lot et date limite des articles suivis par lots (fonctionnalité stock_lots). */
export type PurchaseLineInput = LineInput & { lotNumber?: string | null; expiryDate?: string | null };

const PREFIX: Record<PurchaseDocType, string> = { order: 'BC', invoice: 'ACH' };
const LABEL: Record<PurchaseDocType, string> = { order: 'Le bon de commande', invoice: 'La facture fournisseur' };
const OPEN: PurchaseDocStatus[] = ['to_pay', 'partially_paid'];
const remainingOf = (d: { total_ttc: string; paid_amount: string }) => Math.max(0, Number(d.total_ttc) - Number(d.paid_amount));

@Injectable()
export class PurchasesService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, private readonly treasury: TreasuryService, private readonly accounting: AccountingService, private readonly stock: StockService, private readonly approvals: PurchaseApprovalsService) {}

  private async doc(trx: TenantTrx, id: string, lock = false) {
    if (!isUuid(id)) throw notFound('Document');
    const d = await trx.selectFrom('purchase_document').selectAll().where('id', '=', id).$if(lock, (q) => q.forUpdate()).executeTakeFirst();
    if (!d) throw notFound('Document');
    return d;
  }

  private async supplier(trx: TenantTrx, contactId: string) {
    if (!isUuid(contactId)) throw badRequest('Fournisseur introuvable.', undefined, 'unknown_contact');
    const c = await trx.selectFrom('contact').selectAll().where('id', '=', contactId).executeTakeFirst();
    if (!c) throw badRequest('Fournisseur introuvable.', undefined, 'unknown_contact');
    if (c.archived_at) throw conflict(`Le contact ${c.code} est archivé.`, 'contact_archived');
    if (c.kind === 'customer') throw badRequest(`${c.name} est enregistré comme client uniquement : modifiez sa fiche pour en faire aussi un fournisseur.`, undefined, 'not_a_supplier');
    return c;
  }

  private async writeLines(trx: TenantTrx, t: TenantInfo, documentId: string, lines: PurchaseLineInput[], rate: number | null = null) {
    const productIds = [...new Set(lines.map((l) => l.productId).filter((x): x is string => !!x))];
    if (productIds.length) {
      if (!productIds.every(isUuid)) throw badRequest('Article introuvable.', undefined, 'unknown_product');
      const found = await trx.selectFrom('product').select('id').where('id', 'in', productIds).execute();
      if (found.length !== productIds.length) throw badRequest('Un ou plusieurs articles sont introuvables.', undefined, 'unknown_product');
    }
    const units = await resolveLineUnits(trx, t, lines);
    // Document en devise : prix saisis dans la devise, montants (et coûts de stock) en francs CFA au cours du document.
    const conv = rate ? convertLines(lines, rate) : null;
    const totals = conv ? conv.xof : computeTotals(lines);
    await trx.deleteFrom('purchase_document_line').where('document_id', '=', documentId).execute();
    await trx.insertInto('purchase_document_line').values(lines.map((l, i) => ({
      company_id: t.companyId, document_id: documentId, position: i + 1, product_id: l.productId ?? null, description: l.description,
      quantity: l.quantity, unit: (l.unitId && units.get(l.unitId)?.name) || (l.unit ?? null), unit_factor: l.unitId ? units.get(l.unitId)!.factor : 1,
      unit_price: conv ? conv.columns[i].unit_price : l.unitPrice, discount_pct: l.discountPct ?? 0, discount_amount: conv ? conv.columns[i].discount_amount : l.discountAmount ?? 0, vat_rate: l.vatRate,
      total_ht: totals.lines[i].ht, total_vat: totals.lines[i].vat, lot_number: l.lotNumber?.trim() || null, expiry_date: l.expiryDate ?? null,
      fx_unit_price: conv?.columns[i].fx_unit_price ?? null, fx_discount_amount: conv?.columns[i].fx_discount_amount ?? null,
      fx_total_ht: conv?.columns[i].fx_total_ht ?? null, fx_total_vat: conv?.columns[i].fx_total_vat ?? null,
    }))).execute();
    return { ...totals, doc: { total_ht: totals.ht, total_vat: totals.vat, total_ttc: totals.ttc, ...fxDocColumns(rate, conv?.fx) } };
  }

  /** Refuse d'enregistrer deux fois la même facture d'un fournisseur. */
  private async assertNotDuplicate(trx: TenantTrx, contactId: string, ref: string, exceptId: string) {
    const dup = await trx.selectFrom('purchase_document').select(['number']).where('type', '=', 'invoice').where('status', '!=', 'draft')
      .where('contact_id', '=', contactId).where('id', '!=', exceptId)
      .where((eb) => eb(eb.fn('lower', [eb.fn('trim', ['supplier_ref'])]), '=', ref.trim().toLowerCase())).executeTakeFirst();
    if (dup) throw conflict(`Cette facture fournisseur (réf. ${ref}) est déjà enregistrée sous le numéro ${dup.number}.`, 'duplicate_supplier_invoice');
  }

  async list(t: TenantInfo, f: { type: PurchaseDocType; status?: string; q?: string }) {
    return this.db.tenant(t.ctx, async (trx) => {
      let q = trx.selectFrom('purchase_document as d').innerJoin('contact as c', (j) => j.onRef('c.id', '=', 'd.contact_id').onRef('c.company_id', '=', 'd.company_id'))
        .select(['d.id', 'd.type', 'd.status', 'd.number', 'd.supplier_ref as supplierRef', 'd.issue_date as issueDate', 'd.due_date as dueDate', 'd.expected_date as expectedDate',
          'd.total_ht as totalHt', 'd.total_vat as totalVat', 'd.total_ttc as totalTtc', 'd.paid_amount as paidAmount', 'd.currency', 'd.fx_total_ttc as fxTotalTtc', 'c.id as contactId', 'c.name as contactName', 'c.code as contactCode', 'd.site_id as siteId', 'd.approval_status as approvalStatus'])
        .where('d.type', '=', f.type).orderBy('d.created_at', 'desc').limit(1000);
      q = inScope(q, t, 'd.site_id');
      if (f.status) q = q.where('d.status', '=', f.status as PurchaseDocStatus);
      if (f.q) {
        const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        q = q.where((eb) => eb.or([eb('d.number', 'ilike', like), eb('d.supplier_ref', 'ilike', like), eb('c.name', 'ilike', like), eb('c.code', 'ilike', like)]));
      }
      const now = today();
      return (await q.execute()).map((r) => ({
        ...r, totalHt: Number(r.totalHt), totalVat: Number(r.totalVat), totalTtc: Number(r.totalTtc), paidAmount: Number(r.paidAmount),
        fxTotalTtc: r.fxTotalTtc === null ? null : Number(r.fxTotalTtc),
        remaining: r.type === 'invoice' && r.status !== 'draft' ? Math.max(0, Number(r.totalTtc) - Number(r.paidAmount)) : 0,
        overdue: r.type === 'invoice' && OPEN.includes(r.status) && !!r.dueDate && r.dueDate < now,
      }));
    });
  }

  async get(t: TenantInfo, id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const d = await this.doc(trx, id);
      const contact = await trx.selectFrom('contact').select(['id', 'code', 'name', 'tax_id as taxId', 'rccm', 'email', 'phone', 'address', 'city', 'payment_terms_days as paymentTermsDays'])
        .where('id', '=', d.contact_id).executeTakeFirstOrThrow();
      const lines = await trx.selectFrom('purchase_document_line').selectAll().where('document_id', '=', id).orderBy('position').execute();
      const payments = await trx.selectFrom('purchase_payment as p')
        .leftJoin('treasury_movement as m', (j) => j.onRef('m.source_id', '=', 'p.id').onRef('m.company_id', '=', 'p.company_id'))
        .leftJoin('treasury_account as a', (j) => j.onRef('a.id', '=', 'm.account_id').onRef('a.company_id', '=', 'm.company_id'))
        .select(['p.id', 'p.amount', 'p.paid_on as paidOn', 'p.method', 'p.reference', 'p.created_at as createdAt', 'a.name as accountName', 'p.fx_amount', 'p.fx_rate', 'p.fx_difference'])
        .where('p.document_id', '=', id).orderBy('p.paid_on').orderBy('p.created_at').execute();
      const related = await trx.selectFrom('purchase_document').select(['id', 'type', 'number', 'status'])
        .where((eb) => eb.or([eb('id', '=', d.source_order_id ?? id), eb('source_order_id', '=', id)])).where('id', '!=', id).execute();
      const vatBreakdown = Object.values(lines.reduce<Record<string, { rate: number; base: number; vat: number }>>((acc, l) => {
        const k = String(Number(l.vat_rate));
        acc[k] ??= { rate: Number(l.vat_rate), base: 0, vat: 0 };
        acc[k].base += Number(l.total_ht); acc[k].vat += Number(l.total_vat);
        return acc;
      }, {})).sort((a, b) => b.rate - a.rate);
      return {
        fx: fxView(d), id: d.id, type: d.type, status: d.status, number: d.number, supplierRef: d.supplier_ref, issueDate: d.issue_date, dueDate: d.due_date, expectedDate: d.expected_date,
        currency: d.currency, notes: d.notes, validatedAt: d.validated_at, sourceOrderId: d.source_order_id, warehouseId: d.warehouse_id,
        siteId: d.site_id, siteName: (await trx.selectFrom('site').select('name').where('id', '=', d.site_id).executeTakeFirst())?.name ?? null,
        supplier: d.status === 'draft' ? contact : { ...contact, ...(d.supplier as object) }, contact,
        totalHt: Number(d.total_ht), totalVat: Number(d.total_vat), totalTtc: Number(d.total_ttc), paidAmount: Number(d.paid_amount),
        remaining: d.type === 'invoice' && d.status !== 'draft' ? remainingOf(d) : 0, vatBreakdown, related,
        approval: await this.approvals.view(trx, t, d),
        lines: lines.map((l) => ({ id: l.id, productId: l.product_id, description: l.description, quantity: Number(l.quantity), unit: l.unit,
          unitPrice: Number(l.unit_price), discountPct: Number(l.discount_pct), discountAmount: Number(l.discount_amount), vatRate: Number(l.vat_rate), totalHt: Number(l.total_ht), totalVat: Number(l.total_vat), unitFactor: Number(l.unit_factor), lotNumber: l.lot_number, expiryDate: l.expiry_date,
          discount: Math.max(0, Math.round(Number(l.quantity) * Number(l.unit_price)) - Number(l.total_ht)), fx: fxLineView(l) })),
        payments: payments.map(({ fx_amount, fx_rate, fx_difference, ...p }) => ({ ...p, amount: Number(p.amount),
          fx: fx_amount === null ? null : { amount: Number(fx_amount), rate: Number(fx_rate), difference: Number(fx_difference) } })),
      };
    });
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

  async create(t: TenantInfo, type: PurchaseDocType, input: PurchaseInput) {
    if (input.issueDate && input.issueDate > today()) throw badRequest('La date du document ne peut pas être dans le futur.', undefined, 'future_date');
    const id = await this.db.tenant(t.ctx, async (trx) => {
      await this.supplier(trx, input.contactId);
      const fx = await resolveFx(trx, t, input, input.issueDate ?? today());
      const d = await trx.insertInto('purchase_document').values({
        company_id: t.companyId, type, contact_id: input.contactId, issue_date: input.issueDate ?? today(), currency: fx.currency, fx_rate: fx.rate, notes: input.notes ?? null, number: null,
        supplier_ref: type === 'invoice' ? input.supplierRef ?? null : null, due_date: type === 'invoice' ? input.dueDate ?? null : null,
        expected_date: type === 'order' ? input.expectedDate ?? null : null, source_order_id: null, validated_by: null, created_by: t.ctx.userId,
        ...(await this.placement(trx, t, input.warehouseId)),
      }).returning('id').executeTakeFirstOrThrow();
      const totals = await this.writeLines(trx, t, d.id, input.lines, fx.rate);
      await trx.updateTable('purchase_document').set(totals.doc).where('id', '=', d.id).execute();
      await this.audit.tenant(trx, t.ctx, { action: `purchase_${type}.created`, entityType: 'purchase_document', entityId: d.id, data: { totalTtc: totals.ttc } });
      return d.id;
    });
    return this.get(t, id);
  }

  async update(t: TenantInfo, id: string, input: Partial<PurchaseInput>) {
    if (input.issueDate && input.issueDate > today()) throw badRequest('La date du document ne peut pas être dans le futur.', undefined, 'future_date');
    await this.db.tenant(t.ctx, async (trx) => {
      const d = await this.doc(trx, id, true);
      if (d.status !== 'draft') throw conflict(`${LABEL[d.type]} ${d.number} est validé(e) : il n'est plus modifiable.`, 'document_locked');
      if (input.contactId) await this.supplier(trx, input.contactId);
      const patch: Record<string, unknown> = {};
      if (input.contactId) patch.contact_id = input.contactId;
      if (input.issueDate) patch.issue_date = input.issueDate;
      if (input.notes !== undefined) patch.notes = input.notes;
      if (d.type === 'invoice' && input.supplierRef !== undefined) patch.supplier_ref = input.supplierRef;
      if (d.type === 'invoice' && input.dueDate !== undefined) patch.due_date = input.dueDate;
      if (d.type === 'order' && input.expectedDate !== undefined) patch.expected_date = input.expectedDate;
      if (input.warehouseId !== undefined) {
        const w = input.warehouseId ? await this.stock.warehouseFor(trx, t, input.warehouseId) : null;
        if (w && w.site_id !== d.site_id) throw badRequest("Cet entrepôt appartient à un autre site que le document.", undefined, 'warehouse_other_site');
        patch.warehouse_id = w?.id ?? null;
      }
      // Changer de devise ou de cours recalcule les lignes : elles doivent accompagner la modification.
      const fx = await resolveFx(trx, t, input, (patch.issue_date as string | undefined) ?? d.issue_date, d);
      if ((fx.currency !== d.currency || (fx.rate ?? null) !== (d.fx_rate === null ? null : Number(d.fx_rate))) && !input.lines) {
        throw badRequest('Envoyez les lignes avec le changement de devise ou de cours.', undefined, 'lines_required');
      }
      if (input.lines) {
        const totals = await this.writeLines(trx, t, id, input.lines, fx.rate);
        Object.assign(patch, { currency: fx.currency, ...totals.doc });
      }
      if (Object.keys(patch).length) await trx.updateTable('purchase_document').set(patch).where('id', '=', id).execute();
      // Validation des achats : les accords portaient sur la version précédente du brouillon.
      if (Object.keys(patch).length && await this.approvals.resetOnEdit(trx, d)) patch.approval_status = null;
      await this.audit.tenant(trx, t.ctx, { action: `purchase_${d.type}.updated`, entityType: 'purchase_document', entityId: id, data: { fields: Object.keys(patch) } });
    });
    return this.get(t, id);
  }

  async remove(t: TenantInfo, id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const d = await this.doc(trx, id, true);
      if (d.status !== 'draft') throw conflict('Seul un brouillon peut être supprimé.', 'document_locked');
      if (d.number) throw conflict(`${LABEL[d.type]} ${d.number} a déjà reçu son numéro : elle ne se supprime plus, pour garder une numérotation continue.`, 'document_numbered');
      await trx.deleteFrom('purchase_document').where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: `purchase_${d.type}.deleted`, entityType: 'purchase_document', entityId: id, data: { totalTtc: Number(d.total_ttc) } });
      return { ok: true };
    });
  }

  /**
   * Valide le brouillon : numéro interne, fournisseur figé.
   * Commande : datée du jour. Facture : garde la date du fournisseur, exige sa référence et refuse un doublon.
   */
  async validate(t: TenantInfo, id: string) {
    await this.db.tenant(t.ctx, async (trx) => {
      const d = await this.doc(trx, id, true);
      if (d.status !== 'draft') throw conflict('Ce document est déjà validé.', 'already_validated');
      const lines = await trx.selectFrom('purchase_document_line').select('id').where('document_id', '=', id).execute();
      if (!lines.length) throw badRequest('Ajoutez au moins une ligne avant de valider.', undefined, 'no_lines');
      const c = await this.supplier(trx, d.contact_id);
      if (d.type === 'invoice') {
        if (!d.supplier_ref?.trim()) throw badRequest('Indiquez le numéro de la facture du fournisseur avant de la valider.', undefined, 'supplier_ref_required');
        await this.assertNotDuplicate(trx, d.contact_id, d.supplier_ref, id);
      }
      await this.approvals.assertApproved(trx, t, d);
      const now = today();
      const issue = d.type === 'order' ? now : d.issue_date;
      const number = d.number ?? await nextNumber(trx, t.companyId, `purchase_${d.type}`, PREFIX[d.type], Number(now.slice(0, 4)));
      const supplier = { code: c.code, name: c.name, taxId: c.tax_id, rccm: c.rccm, address: c.address, city: c.city, email: c.email, phone: c.phone };
      await trx.updateTable('purchase_document').set({
        status: d.type === 'order' ? 'sent' : 'to_pay', number, issue_date: issue, supplier: JSON.stringify(supplier), validated_at: new Date(), validated_by: t.ctx.userId,
        ...(d.type === 'invoice' ? { due_date: d.due_date ?? addDays(issue, c.payment_terms_days) } : {}),
      }).where('id', '=', id).execute();
      if (d.type === 'invoice') await this.stock.applyPurchaseInvoice(trx, t, id);
      await this.accounting.postPurchaseDocument(trx, t, id);
      await this.audit.tenant(trx, t.ctx, { action: `purchase_${d.type}.validated`, entityType: 'purchase_document', entityId: id, data: { number, supplier: c.name, supplierRef: d.supplier_ref, totalTtc: Number(d.total_ttc) } });
    });
    return this.get(t, id);
  }

  /**
   * Remet en brouillon une facture fournisseur sans règlement, pour la corriger : son écriture est contre-passée,
   * la marchandise ressort du stock (si elle y est encore), et elle garde son numéro interne.
   */
  async resetToDraft(t: TenantInfo, id: string) {
    await this.db.tenant(t.ctx, async (trx) => {
      const d = await this.doc(trx, id, true);
      if (d.type !== 'invoice') throw conflict('Seule une facture fournisseur se remet en brouillon.', 'invalid_state');
      if (d.status === 'draft') throw conflict('Cette facture est déjà en brouillon.', 'already_draft');
      if (d.status !== 'to_pay' || Number(d.paid_amount) > 0) throw conflict(`La facture ${d.number} a déjà reçu un règlement : elle ne peut plus être remise en brouillon.`, 'invoice_settled');
      await this.stock.revertSource(trx, t, id, `Annulation de l'achat ${d.number}`);
      await this.accounting.reverseSource(trx, t, 'purchase_document', id, `facture ${d.number} remise en brouillon`);
      await trx.updateTable('purchase_document').set({ status: 'draft', validated_at: null, validated_by: null }).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'purchase_invoice.reset_to_draft', entityType: 'purchase_document', entityId: id, data: { number: d.number, supplierRef: d.supplier_ref, totalTtc: Number(d.total_ttc) } });
    });
    return this.get(t, id);
  }

  async cancelOrder(t: TenantInfo, id: string) {
    await this.db.tenant(t.ctx, async (trx) => {
      const d = await this.doc(trx, id, true);
      if (d.type !== 'order' || d.status !== 'sent') throw conflict('Seul un bon de commande envoyé peut être annulé.', 'invalid_state');
      await trx.updateTable('purchase_document').set({ status: 'cancelled' }).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'purchase_order.cancelled', entityType: 'purchase_document', entityId: id, data: { number: d.number } });
    });
    return this.get(t, id);
  }

  /** Prépare la facture fournisseur correspondant à un bon de commande envoyé (lignes reprises, à ajuster selon la facture reçue). */
  async convert(t: TenantInfo, id: string) {
    const invoiceId = await this.db.tenant(t.ctx, async (trx) => {
      const o = await this.doc(trx, id, true);
      if (o.type !== 'order' || o.status !== 'sent') throw conflict('Seul un bon de commande envoyé peut être facturé.', 'invalid_state');
      await this.supplier(trx, o.contact_id);
      const inv = await trx.insertInto('purchase_document').values({
        company_id: t.companyId, type: 'invoice', contact_id: o.contact_id, issue_date: today(), notes: o.notes, source_order_id: o.id, warehouse_id: o.warehouse_id, site_id: o.site_id,
        total_ht: o.total_ht, total_vat: o.total_vat, total_ttc: o.total_ttc, number: null, supplier_ref: null, due_date: null, expected_date: null, validated_by: null, created_by: t.ctx.userId,
        ...fxCopy(o),
      }).returning('id').executeTakeFirstOrThrow();
      const lines = await trx.selectFrom('purchase_document_line').selectAll().where('document_id', '=', o.id).orderBy('position').execute();
      await trx.insertInto('purchase_document_line').values(lines.map(({ id: _id, document_id: _d, ...l }) => ({ ...l, document_id: inv.id }))).execute();
      await trx.updateTable('purchase_document').set({ status: 'invoiced' }).where('id', '=', o.id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'purchase_order.invoiced', entityType: 'purchase_document', entityId: o.id, data: { number: o.number, invoiceDraft: inv.id } });
      return inv.id;
    });
    return this.get(t, invoiceId);
  }

  async addPayment(t: TenantInfo, id: string, p: PaymentAmounts & { paidOn?: string; method: PaymentMethod; reference?: string | null; accountId?: string | null }) {
    await this.db.tenant(t.ctx, async (trx) => {
      const d = await this.doc(trx, id, true);
      if (d.type !== 'invoice' || !OPEN.includes(d.status)) throw conflict("Un règlement s'enregistre sur une facture fournisseur validée et non soldée.", 'invalid_state');
      const paidOn = p.paidOn ?? today();
      if (paidOn > today()) throw badRequest('La date du règlement ne peut pas être dans le futur.', undefined, 'future_date');
      // En devise : francs CFA versés au cours du jour, part soldée au cours de la facture, écart de change en 676 / 776.
      const { amount, booked, fx } = await paymentAmounts(trx, d, p, remainingOf(d), paidOn);
      const account = await this.treasury.resolveAccount(trx, p.accountId, p.method, d.site_id);
      const pay = await trx.insertInto('purchase_payment').values({ company_id: t.companyId, document_id: id, amount, paid_on: paidOn, method: p.method, reference: p.reference ?? null, created_by: t.ctx.userId,
        fx_amount: fx?.amount ?? null, fx_rate: fx?.rate ?? null, fx_difference: fx?.difference ?? 0 }).returning('id').executeTakeFirstOrThrow();
      await this.treasury.record(trx, t, { accountId: account.id, date: paidOn, direction: 'out', amount, category: 'supplier_payment',
        label: `Règlement ${d.number}${d.supplier_ref ? ` (réf. ${d.supplier_ref})` : ''}${fx ? ` (${fx.amount.toLocaleString('fr-FR')} ${d.currency})` : ''}`,
        contactId: d.contact_id, sourceType: 'purchase_payment', sourceId: pay.id, reference: p.reference, fxDifference: fx?.difference });
      const paid = Number(d.paid_amount) + booked;
      await trx.updateTable('purchase_document').set({ paid_amount: paid, status: paid >= Number(d.total_ttc) ? 'paid' : 'partially_paid',
        ...(fx ? { fx_paid_amount: round2(Number(d.fx_paid_amount) + fx.amount) } : {}) }).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'purchase_invoice.payment_recorded', entityType: 'purchase_document', entityId: id, data: { number: d.number, amount, method: p.method, ...(fx ? { currency: d.currency, fxAmount: fx.amount, fxRate: fx.rate, fxDifference: fx.difference } : {}) } });
    });
    return this.get(t, id);
  }

  /** Dettes fournisseurs : factures non soldées, classées par ancienneté de l'échéance. */
  async payables(t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const now = today();
      const rows = await trx.selectFrom('purchase_document as d').innerJoin('contact as c', (j) => j.onRef('c.id', '=', 'd.contact_id').onRef('c.company_id', '=', 'd.company_id'))
        .select(['d.id', 'd.number', 'd.supplier_ref', 'd.issue_date', 'd.due_date', 'd.total_ttc', 'd.paid_amount', 'c.id as contactId', 'c.code as contactCode', 'c.name as contactName', 'c.phone'])
        .where('d.type', '=', 'invoice').where('d.status', 'in', OPEN).$call((q) => inScope(q, t, 'd.site_id')).orderBy('d.due_date').execute();
      const invoices = rows.map((r) => {
        const daysLate = r.due_date ? Math.floor((Date.parse(now) - Date.parse(r.due_date)) / 86400_000) : 0;
        return {
          id: r.id, number: r.number, supplierRef: r.supplier_ref, issueDate: r.issue_date, dueDate: r.due_date, daysLate, remaining: remainingOf(r),
          bucket: daysLate <= 0 ? 'not_due' : daysLate <= 30 ? 'd30' : daysLate <= 60 ? 'd60' : daysLate <= 90 ? 'd90' : 'over90',
          contact: { id: r.contactId, code: r.contactCode, name: r.contactName, phone: r.phone },
        };
      });
      const totals = { not_due: 0, d30: 0, d60: 0, d90: 0, over90: 0 } as Record<string, number>;
      for (const i of invoices) totals[i.bucket] += i.remaining;
      // Échéancier : ce qui arrive à échéance dans les 7 et 30 prochains jours
      const dueWithin = (days: number) => invoices.filter((i) => i.dueDate && i.dueDate >= now && i.dueDate <= addDays(now, days)).reduce((s, i) => s + i.remaining, 0);
      return { invoices, totals, total: invoices.reduce((s, i) => s + i.remaining, 0), dueIn7Days: dueWithin(7), dueIn30Days: dueWithin(30) };
    });
  }

  async summary(t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const now = today();
      const monthStart = `${now.slice(0, 7)}-01`;
      const inv = await trx.selectFrom('purchase_document').select(['status', 'issue_date', 'due_date', 'total_ht', 'total_ttc', 'paid_amount'])
        .where('type', '=', 'invoice').where('status', '!=', 'draft').execute();
      const paid = await trx.selectFrom('purchase_payment').select('amount').where('paid_on', '>=', monthStart).execute();
      const orders = await trx.selectFrom('purchase_document').select('id').where('type', '=', 'order').where('status', '=', 'sent').execute();
      const open = inv.filter((i) => OPEN.includes(i.status));
      const overdue = open.filter((i) => i.due_date && i.due_date < now);
      return {
        purchasesMonthHt: inv.filter((i) => i.issue_date >= monthStart).reduce((s, i) => s + Number(i.total_ht), 0),
        paidMonth: paid.reduce((s, p) => s + Number(p.amount), 0),
        payable: open.reduce((s, i) => s + remainingOf(i), 0),
        overdueAmount: overdue.reduce((s, i) => s + remainingOf(i), 0), overdueCount: overdue.length, openOrders: orders.length,
      };
    });
  }

  async exportRows(t: TenantInfo, type: PurchaseDocType) {
    const rows = await this.list(t, { type });
    await this.db.tenant(t.ctx, (trx) => this.audit.tenant(trx, t.ctx, { action: `purchase_${type}.exported`, data: { count: rows.length } }));
    return rows.filter((r) => r.number).map((r) => ({
      numero: r.number, ...(type === 'invoice' ? { ref_fournisseur: r.supplierRef } : {}), date: r.issueDate,
      [type === 'invoice' ? 'echeance' : 'livraison_prevue']: type === 'invoice' ? r.dueDate : r.expectedDate,
      fournisseur_code: r.contactCode, fournisseur: r.contactName, statut: r.status, total_ht: r.totalHt, tva: r.totalVat, total_ttc: r.totalTtc,
      ...(type === 'invoice' ? { regle: r.paidAmount, reste_a_payer: r.remaining } : {}),
    }));
  }
}
