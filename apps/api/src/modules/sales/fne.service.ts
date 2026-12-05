import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { sql } from 'kysely';
import QRCode from 'qrcode';
import { config } from '../../config';
import { decrypt, encrypt } from '../../common/crypto';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../common/errors';
import { isUuid } from '../../common/ids';
import type { TenantInfo } from '../../common/request-context';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import type { FneTemplate, PaymentMethod } from '../../db/schema';
import { AuditService } from '../audit/audit.service';

/** Facture normalisée électronique (FNE) de la DGI : certification des factures et avoirs par API. */
export const FNE = 'fne';

/** Modes de paiement de la plateforme FNE (annexe 1 de la procédure d'interfaçage). */
export const FNE_PAYMENT_METHODS = ['cash', 'card', 'check', 'mobile-money', 'transfer', 'deferred'] as const;
export type FnePaymentMethod = (typeof FNE_PAYMENT_METHODS)[number];
const FROM_KORA: Record<PaymentMethod, FnePaymentMethod> = { cash: 'cash', card: 'card', cheque: 'check', mobile_money: 'mobile-money', bank_transfer: 'transfer' };

/** Code DGI du taux de TVA : 18 % normal, 9 % réduit ; 0 % exonéré (conventionnel ou légal selon l'entreprise). */
export function vatCode(rate: number, zero: 'TVAC' | 'TVAD'): string {
  if (rate === 18) return 'TVA';
  if (rate === 9) return 'TVAB';
  if (rate === 0) return zero;
  throw badRequest(`Taux de TVA de ${rate} % inconnu de la plateforme FNE (18 %, 9 % ou 0 %).`, undefined, 'fne_vat_rate');
}

/** Type de facturation : administration publique (B2G), client étranger (B2F), entreprise avec NCC (B2B), sinon particulier (B2C). */
export function templateOf(c: { public_body?: boolean | null; country_code: string; tax_id: string | null }, companyCountry: string): FneTemplate {
  if (c.public_body) return 'B2G';
  if (c.country_code && c.country_code !== companyCountry) return 'B2F';
  return c.tax_id?.trim() ? 'B2B' : 'B2C';
}

/** Mode de paiement proposé : celui des encaissements s'ils sont tous du même mode, sinon « à terme ». */
export function defaultPaymentMethod(methods: PaymentMethod[]): FnePaymentMethod {
  const set = [...new Set(methods)];
  return set.length === 1 ? FROM_KORA[set[0]] : 'deferred';
}

/** Remise de la ligne en % (la FNE ne connaît que les pourcentages) : la remise en montant est convertie. */
export function lineDiscountPct(l: { quantity: string; unit_price: string; discount_pct: string; discount_amount: string; total_ht: string }) {
  if (Number(l.discount_amount) === 0) return Number(l.discount_pct);
  const gross = Number(l.quantity) * Number(l.unit_price);
  return gross > 0 ? Math.round((1 - Number(l.total_ht) / gross) * 1e6) / 1e4 : 0;
}

/** Sticker FNE d'une pièce certifiée, pour l'affichage et l'impression (QR code du lien de vérification). */
export async function fneView(d: { fne_reference?: string | null; fne_verify_url?: string | null; fne_environment?: string | null; fne_certified_at?: Date | null; fne_template?: string | null; fne_payment_method?: string | null }) {
  if (!d.fne_reference) return null;
  const url = d.fne_verify_url ?? null;
  return {
    reference: d.fne_reference, verifyUrl: url, environment: d.fne_environment, certifiedAt: d.fne_certified_at, template: d.fne_template, paymentMethod: d.fne_payment_method,
    qr: url ? await QRCode.toDataURL(url, { errorCorrectionLevel: 'M', margin: 1, width: 240 }) : null,
  };
}

/** Numéro au format local attendu par la FNE (ex. 0709080765) : chiffres seuls, sans l'indicatif 225. */
export const localPhone = (v: string) => {
  const d = v.replace(/\D/g, '');
  return d.startsWith('225') && d.length === 13 ? d.slice(3) : d;
};

const unavailable = (message: string, code: string) => new AppError(HttpStatus.BAD_GATEWAY, code, message);
const httpUrl = (v: unknown) => {
  if (typeof v !== 'string') return null;
  try { const u = new URL(v); return ['http:', 'https:'].includes(u.protocol) ? u.toString() : null; } catch { return null; }
};

interface FneItem { id: string; quantity: number }
interface FneLine { id: string; position: number; description: string; quantity: string; unit: string | null; unit_price: string; discount_pct: string; discount_amount: string; vat_rate: string; total_ht: string; product_id: string | null }

@Injectable()
export class FneService {
  private readonly log = new Logger('FNE');
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  // ------------------------------------------------------------------ paramètres
  private async settingsRow(trx: TenantTrx) {
    return trx.selectFrom('fne_settings').selectAll().executeTakeFirst();
  }

  async settings(t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const s = await this.settingsRow(trx);
      const sites = await trx.selectFrom('site as s').leftJoin('fne_site as f', (j) => j.onRef('f.site_id', '=', 's.id').onRef('f.company_id', '=', 's.company_id'))
        .select(['s.id as siteId', 's.name as siteName', 'f.establishment', 'f.point_of_sale as pointOfSale']).where('s.archived_at', 'is', null).orderBy('s.is_default', 'desc').orderBy('s.name').execute();
      return {
        environment: s?.environment ?? 'test', keySet: !!s?.api_key_enc, keyHint: s?.api_key_hint ?? null, zeroVatCode: s?.zero_vat_code ?? 'TVAD',
        prodAvailable: !!config.fne.prodUrl, stickerBalance: s?.sticker_balance ?? null, stickerWarning: s?.sticker_warning ?? false, balanceAt: s?.balance_at ?? null, sites,
      };
    });
  }

  async saveSettings(t: TenantInfo, input: { environment?: 'test' | 'prod'; apiKey?: string | null; zeroVatCode?: 'TVAC' | 'TVAD'; sites?: { siteId: string; establishment: string | null; pointOfSale: string | null }[] }) {
    if (input.environment === 'prod' && !config.fne.prodUrl) {
      throw conflict("L'adresse de production de la plateforme FNE n'est pas encore configurée dans Kora : contactez le support Kora une fois l'interfaçage validé par la DGI.", 'fne_prod_unavailable');
    }
    await this.db.tenant(t.ctx, async (trx) => {
      const before = await this.settingsRow(trx);
      const patch = {
        ...(input.environment ? { environment: input.environment } : {}),
        ...(input.zeroVatCode ? { zero_vat_code: input.zeroVatCode } : {}),
        ...(input.apiKey !== undefined ? { api_key_enc: input.apiKey ? encrypt(input.apiKey) : null, api_key_hint: input.apiKey ? input.apiKey.slice(-4) : null } : {}),
        updated_by: t.ctx.userId, updated_at: new Date(),
      };
      // Changement d'environnement ou de clé : le solde de stickers affiché n'est plus celui du compte utilisé.
      const reset = (input.environment && input.environment !== (before?.environment ?? 'test')) || input.apiKey !== undefined ? { sticker_balance: null, sticker_warning: false, balance_at: null } : {};
      if (before) await trx.updateTable('fne_settings').set({ ...patch, ...reset }).execute();
      else await trx.insertInto('fne_settings').values({ company_id: t.companyId, ...patch, ...reset } as any).execute();
      if (input.sites) {
        const ids = input.sites.map((s) => s.siteId);
        if (!ids.every(isUuid)) throw badRequest('Site inconnu.', undefined, 'unknown_site');
        const known = ids.length ? await trx.selectFrom('site').select('id').where('id', 'in', ids).execute() : [];
        if (known.length !== new Set(ids).size) throw badRequest('Site inconnu.', undefined, 'unknown_site');
        for (const s of input.sites) {
          if (s.establishment && s.pointOfSale) {
            await trx.insertInto('fne_site').values({ company_id: t.companyId, site_id: s.siteId, establishment: s.establishment, point_of_sale: s.pointOfSale })
              .onConflict((oc) => oc.columns(['company_id', 'site_id']).doUpdateSet({ establishment: s.establishment!, point_of_sale: s.pointOfSale! })).execute();
          } else if (!s.establishment && !s.pointOfSale) {
            await trx.deleteFrom('fne_site').where('site_id', '=', s.siteId).execute();
          } else throw badRequest("Indiquez à la fois l'établissement et le point de vente FNE du site (ou aucun des deux).", undefined, 'fne_site_incomplete');
        }
      }
      // La clé n'est jamais inscrite au journal, seulement le fait qu'elle a changé.
      await this.audit.tenant(trx, t.ctx, { action: 'fne.settings_updated', entityType: 'company', entityId: t.companyId,
        data: { environment: input.environment, zeroVatCode: input.zeroVatCode, apiKey: input.apiKey === undefined ? undefined : input.apiKey ? 'remplacée' : 'supprimée', sites: input.sites?.length } });
    });
    return this.settings(t);
  }

  // ------------------------------------------------------------------ certification
  private async load(trx: TenantTrx, id: string, lock: boolean) {
    if (!isUuid(id)) throw notFound('Document');
    const d = await trx.selectFrom('sales_document').selectAll().where('id', '=', id).$if(lock, (q) => q.forUpdate()).executeTakeFirst();
    if (!d) throw notFound('Document');
    return d;
  }
  private lines(trx: TenantTrx, id: string) {
    return trx.selectFrom('sales_document_line').select(['id', 'position', 'description', 'quantity', 'unit', 'unit_price', 'discount_pct', 'discount_amount', 'vat_rate', 'total_ht', 'product_id'])
      .where('document_id', '=', id).orderBy('position').execute() as Promise<FneLine[]>;
  }

  /** Tout ce que la certification enverra, et ce qui l'empêche encore. */
  private async prepare(trx: TenantTrx, t: TenantInfo, d: Awaited<ReturnType<FneService['load']>>, paymentMethod?: FnePaymentMethod) {
    const problems: string[] = [];
    if (!['invoice', 'credit_note'].includes(d.type)) throw conflict('Seules les factures et les avoirs se certifient sur la plateforme FNE.', 'fne_not_certifiable');
    if (d.status === 'draft') throw conflict("Émettez d'abord la pièce : seule une facture ou un avoir émis se certifie.", 'fne_draft');
    const s = await this.settingsRow(trx);
    const environment = s?.environment ?? 'test';
    if (!s?.api_key_enc) problems.push("La clé API de l'espace FNE n'est pas saisie (Fiche entreprise › Facture normalisée électronique).");
    if (environment === 'prod' && !config.fne.prodUrl) problems.push("L'adresse de production de la plateforme FNE n'est pas configurée dans Kora.");
    const company = await trx.selectFrom('company').select(['tax_id', 'country_code']).where('id', '=', t.companyId).executeTakeFirstOrThrow();
    if (!company.tax_id) problems.push("Le NCC de l'entreprise n'est pas renseigné sur la fiche entreprise.");
    const site = await trx.selectFrom('fne_site as f').innerJoin('site as s', (j) => j.onRef('s.id', '=', 'f.site_id').onRef('s.company_id', '=', 'f.company_id'))
      .select(['f.establishment', 'f.point_of_sale', 's.name']).where('f.site_id', '=', d.site_id).executeTakeFirst();
    if (d.type === 'invoice' && !site) {
      const name = (await trx.selectFrom('site').select('name').where('id', '=', d.site_id).executeTakeFirst())?.name;
      problems.push(`Le site « ${name ?? '?'} » n'est rattaché à aucun établissement ni point de vente FNE (Fiche entreprise › Facture normalisée électronique).`);
    }
    const contact = await trx.selectFrom('contact').select(['name', 'tax_id', 'email', 'phone', 'country_code', 'public_body']).where('id', '=', d.contact_id).executeTakeFirstOrThrow();
    const frozen = (d.customer ?? {}) as { name?: string; taxId?: string | null; email?: string | null; phone?: string | null };
    const customer = { name: frozen.name || contact.name, ncc: frozen.taxId || contact.tax_id, email: frozen.email || contact.email, phone: frozen.phone || contact.phone };
    const template = templateOf(contact, company.country_code);
    if (d.type === 'invoice') {
      if (!customer.email) problems.push(`L'e-mail du client ${customer.name} est obligatoire pour la FNE : complétez sa fiche.`);
      if (!customer.phone) problems.push(`Le téléphone du client ${customer.name} est obligatoire pour la FNE : complétez sa fiche.`);
      if (template === 'B2B' && !customer.ncc) problems.push(`Le NCC du client ${customer.name} est obligatoire en B2B.`);
    }
    const payments = await trx.selectFrom('sales_payment').select('method').where('document_id', '=', d.id).execute();
    const method = paymentMethod ?? defaultPaymentMethod(payments.map((p) => p.method));

    let source: Awaited<ReturnType<FneService['load']>> | null = null;
    if (d.type === 'credit_note') {
      source = d.source_invoice_id ? await this.load(trx, d.source_invoice_id, false) : null;
      if (!source?.fne_invoice_id) problems.push(`La facture d'origine ${source?.number ?? ''} n'est pas certifiée FNE : certifiez-la d'abord, l'avoir s'appuie sur elle.`);
      else if (source.fne_environment !== environment) problems.push(`La facture d'origine ${source.number} a été certifiée sur l'environnement ${source.fne_environment === 'test' ? 'de test' : 'de production'} : l'avoir doit l'être sur le même.`);
    }
    return { s, environment, problems, template, customer, method, site, source };
  }

  async preview(t: TenantInfo, id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const d = await this.load(trx, id, false);
      if (d.fne_reference) return { certified: true, problems: [], template: d.fne_template, paymentMethod: d.fne_payment_method, environment: d.fne_environment };
      const p = await this.prepare(trx, t, d);
      if (d.type === 'credit_note' && p.source?.fne_invoice_id && !p.problems.length) {
        try { await this.refundItems(trx, d, p.source); } catch (e) { if (e instanceof AppError) p.problems.push((e.getResponse() as any).error.message); else throw e; }
      }
      return { certified: false, problems: p.problems, template: p.template, paymentMethod: p.method, environment: p.environment, customer: p.customer,
        site: p.site ? { establishment: p.site.establishment, pointOfSale: p.site.point_of_sale } : null, stickerBalance: p.s?.sticker_balance ?? null };
    });
  }

  /**
   * Certifie une facture ou un avoir émis : un sticker est consommé, la plateforme attribue le numéro FNE et le lien
   * de vérification. La pièce est verrouillée pendant l'appel : deux clics simultanés ne la certifient pas deux fois.
   */
  async certify(t: TenantInfo, id: string, paymentMethod?: FnePaymentMethod) {
    await this.db.tenant(t.ctx, async (trx) => {
      const d = await this.load(trx, id, true);
      if (d.fne_reference) throw conflict(`Cette pièce est déjà certifiée FNE (${d.fne_reference}).`, 'fne_certified');
      const p = await this.prepare(trx, t, d, paymentMethod);
      if (p.problems.length) throw badRequest(p.problems.join(' '), { problems: p.problems }, 'fne_incomplete');
      const base = (p.environment === 'prod' ? config.fne.prodUrl! : config.fne.testUrl).replace(/\/+$/, '');
      const key = decrypt(p.s!.api_key_enc!);
      const lines = await this.lines(trx, d.id);

      let res: any, items: unknown;
      if (d.type === 'invoice') {
        const zero = p.s!.zero_vat_code;
        const products = new Map((await trx.selectFrom('product').select(['id', 'code']).where('id', 'in', [...new Set(lines.map((l) => l.product_id).filter((x): x is string => !!x)), '00000000-0000-0000-0000-000000000000']).execute()).map((x) => [x.id, x.code]));
        const seller = d.salesperson_id ? await trx.selectFrom('employee').select(['first_name', 'last_name']).where('id', '=', d.salesperson_id).executeTakeFirst() : null;
        const body = {
          invoiceType: 'sale', paymentMethod: p.method, template: p.template, isRne: false,
          ...(p.template === 'B2B' ? { clientNcc: p.customer.ncc } : {}),
          clientCompanyName: p.customer.name, clientPhone: localPhone(p.customer.phone!), clientEmail: p.customer.email,
          ...(seller ? { clientSellerName: `${seller.first_name} ${seller.last_name}` } : {}),
          pointOfSale: p.site!.point_of_sale, establishment: p.site!.establishment,
          foreignCurrency: d.fx_rate ? d.currency : '', foreignCurrencyRate: d.fx_rate ? Number(d.fx_rate) : 0,
          items: lines.map((l) => ({
            taxes: [vatCode(Number(l.vat_rate), zero)], customTaxes: [],
            ...(l.product_id && products.get(l.product_id) ? { reference: products.get(l.product_id) } : {}),
            description: l.description, quantity: Number(l.quantity), amount: Number(l.unit_price), discount: lineDiscountPct(l),
            ...(l.unit ? { measurementUnit: l.unit } : {}),
          })),
          customTaxes: [], discount: 0,
        };
        res = await this.call(`${base}/external/invoices/sign`, key, body);
        // Identifiants FNE des lignes, dans l'ordre de la facture : les avoirs les reprennent.
        const fneItems: any[] = Array.isArray(res?.invoice?.items) ? res.invoice.items : [];
        items = lines.map((l, i) => {
          const match = fneItems[i]?.description === l.description ? fneItems[i] : fneItems.find((x) => x?.description === l.description && Number(x?.quantity) === Number(l.quantity));
          return { position: l.position, id: typeof match?.id === 'string' ? match.id : null, quantity: Number(l.quantity) };
        });
      } else {
        const refund = await this.refundItems(trx, d, p.source!);
        res = await this.call(`${base}/external/invoices/${encodeURIComponent(p.source!.fne_invoice_id!)}/refund`, key, { items: refund });
        items = refund;
      }

      const reference = typeof res?.reference === 'string' && /^[A-Z0-9]{6,40}$/i.test(res.reference) ? res.reference : null;
      if (!reference) throw unavailable('La plateforme FNE a répondu sans numéro de facture : la pièce n’est pas certifiée. Réessayez plus tard ou contactez support.fne@dgi.gouv.ci.', 'fne_bad_response');
      // Trace technique avant l'enregistrement : le sticker est consommé, la réponse doit pouvoir être retrouvée.
      this.log.log(`Pièce ${d.id} (${d.number}) certifiée ${p.environment} : ${reference}`);
      await trx.updateTable('sales_document').set({
        fne_reference: reference, fne_verify_url: httpUrl(res.token), fne_invoice_id: typeof res?.invoice?.id === 'string' ? res.invoice.id : null,
        fne_items: JSON.stringify(items), fne_environment: p.environment, fne_template: d.type === 'invoice' ? p.template : (p.source!.fne_template ?? null),
        fne_payment_method: d.type === 'invoice' ? p.method : null, fne_amount: typeof res?.invoice?.amount === 'number' ? res.invoice.amount : null,
        fne_certified_at: new Date(), fne_certified_by: t.ctx.userId,
      }).where('id', '=', d.id).execute();
      if (typeof res?.balance_sticker === 'number') {
        await trx.updateTable('fne_settings').set({ sticker_balance: res.balance_sticker, sticker_warning: res.warning === true || res.warning === 'true', balance_at: new Date() }).execute();
      }
      await this.audit.tenant(trx, t.ctx, { action: `${d.type}.fne_certified`, entityType: 'sales_document', entityId: d.id,
        data: { number: d.number, reference, environment: p.environment, template: p.template, paymentMethod: d.type === 'invoice' ? p.method : undefined } });
    });
  }

  /**
   * Lignes d'un avoir pour la FNE : chacune doit reprendre un article de la facture certifiée (même désignation, prix,
   * remise et TVA), en quantité au plus égale à ce qui n'a pas déjà été repris par un avoir certifié.
   */
  private async refundItems(trx: TenantTrx, cn: { id: string }, inv: { id: string; number: string | null; fne_items?: unknown }): Promise<FneItem[]> {
    const invLines = await this.lines(trx, inv.id);
    const ids = new Map(((inv.fne_items as { position: number; id: string | null }[] | null) ?? []).map((x) => [x.position, x.id]));
    const earlier = await trx.selectFrom('sales_document').select('fne_items').where('source_invoice_id', '=', inv.id).where('fne_reference', 'is not', null).where('id', '!=', cn.id).execute();
    const taken = new Map<string, number>();
    for (const e of earlier) for (const x of (e.fne_items as FneItem[] | null) ?? []) taken.set(x.id, (taken.get(x.id) ?? 0) + Number(x.quantity));
    const sig = (l: FneLine) => [l.description.trim(), Number(l.unit_price), Number(l.discount_pct), Number(l.vat_rate)].join('|');
    const out = new Map<string, number>();
    for (const l of await this.lines(trx, cn.id)) {
      const candidates = invLines.filter((x) => sig(x) === sig(l) && ids.get(x.position));
      if (!candidates.length) {
        throw badRequest(`La ligne « ${l.description} » de l'avoir ne reprend pas un article de la facture ${inv.number} au même prix, à la même remise et au même taux de TVA. La FNE n'accepte que des retours d'articles en quantité : pour une baisse de prix, établissez un avoir sur la quantité concernée.`, undefined, 'fne_credit_mismatch');
      }
      let left = Number(l.quantity);
      for (const c of candidates) {
        const id = ids.get(c.position)!;
        const room = Number(c.quantity) - (taken.get(id) ?? 0) - (out.get(id) ?? 0);
        const q = Math.min(room, left);
        if (q > 0) { out.set(id, (out.get(id) ?? 0) + q); left -= q; }
        if (left <= 0) break;
      }
      if (left > 1e-9) throw badRequest(`La quantité reprise de « ${l.description} » dépasse ce qui reste à reprendre sur la facture ${inv.number}.`, undefined, 'fne_credit_quantity');
    }
    if (!out.size) throw badRequest("L'avoir ne reprend aucun article.", undefined, 'fne_credit_empty');
    return [...out].map(([id, quantity]) => ({ id, quantity }));
  }

  // ------------------------------------------------------------------ tableau de bord, suivi et analyse
  /** Pièces concernées par la FNE : factures et avoirs émis (ni brouillon, ni annulés). */
  private certifiable(trx: TenantTrx) {
    return trx.selectFrom('sales_document as d').where('d.type', 'in', ['invoice', 'credit_note']).where('d.status', 'not in', ['draft', 'cancelled']);
  }

  /** Tableau de bord : pièces certifiées, en attente et certifiées du jour, par type, avec le solde de stickers. */
  async dashboard(t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const s = await this.settingsRow(trx);
      const rows = await this.certifiable(trx).select((eb) => [
        'd.type',
        sql<string>`count(*) filter (where d.fne_reference is not null)`.as('certified'),
        sql<string>`coalesce(sum(d.total_ttc) filter (where d.fne_reference is not null), 0)`.as('certified_amount'),
        sql<string>`count(*) filter (where d.fne_reference is null)`.as('pending'),
        sql<string>`coalesce(sum(d.total_ttc) filter (where d.fne_reference is null), 0)`.as('pending_amount'),
        sql<string>`count(*) filter (where d.fne_certified_at >= date_trunc('day', now()))`.as('today'),
        sql<string>`coalesce(sum(d.total_ttc) filter (where d.fne_certified_at >= date_trunc('day', now())), 0)`.as('today_amount'),
      ]).groupBy('d.type').execute();
      const block = (type: string) => {
        const r = rows.find((x) => x.type === type);
        const certified = Number(r?.certified ?? 0), pending = Number(r?.pending ?? 0);
        return {
          certified: { count: certified, amount: Number(r?.certified_amount ?? 0) }, pending: { count: pending, amount: Number(r?.pending_amount ?? 0) },
          today: { count: Number(r?.today ?? 0), amount: Number(r?.today_amount ?? 0) },
          rate: certified + pending ? Math.round((certified / (certified + pending)) * 100) : null,
        };
      };
      const invoices = block('invoice'), creditNotes = block('credit_note');
      return {
        environment: s?.environment ?? 'test', keySet: !!s?.api_key_enc, stickerBalance: s?.sticker_balance ?? null, stickerWarning: s?.sticker_warning ?? false, balanceAt: s?.balance_at ?? null,
        invoices, creditNotes,
        // Chiffre d'affaires TTC net : factures moins avoirs.
        totals: {
          certified: invoices.certified.amount - creditNotes.certified.amount,
          pending: invoices.pending.amount - creditNotes.pending.amount,
          all: invoices.certified.amount + invoices.pending.amount - creditNotes.certified.amount - creditNotes.pending.amount,
        },
      };
    });
  }

  /** Factures et avoirs émis, en attente de certification ou certifiés, les plus récents d'abord. */
  async documents(t: TenantInfo, f: { status: 'pending' | 'certified'; type?: 'invoice' | 'credit_note'; q?: string; from?: string; to?: string }) {
    return this.db.tenant(t.ctx, async (trx) => {
      const rows = await this.certifiable(trx)
        .innerJoin('site as s', (j) => j.onRef('s.id', '=', 'd.site_id').onRef('s.company_id', '=', 'd.company_id'))
        .innerJoin('contact as c', (j) => j.onRef('c.id', '=', 'd.contact_id').onRef('c.company_id', '=', 'd.company_id'))
        .select(['d.id', 'd.type', 'd.number', 'd.issue_date as issueDate', 'd.status', 'd.total_ttc as totalTtc', 's.name as siteName',
          sql<string>`coalesce(nullif(d.customer->>'name', ''), c.name)`.as('customerName'),
          'd.fne_reference as fneReference', 'd.fne_certified_at as certifiedAt', 'd.fne_template as template', 'd.fne_environment as environment', 'd.fne_payment_method as paymentMethod'])
        .where('d.fne_reference', f.status === 'pending' ? 'is' : 'is not', null)
        .$if(!!f.type, (q) => q.where('d.type', '=', f.type!))
        .$if(!!f.from, (q) => q.where(f.status === 'pending' ? 'd.issue_date' : sql`d.fne_certified_at::date`, '>=', f.from!))
        .$if(!!f.to, (q) => q.where(f.status === 'pending' ? 'd.issue_date' : sql`d.fne_certified_at::date`, '<=', f.to!))
        .$if(!!f.q, (q) => q.where((eb) => eb.or([eb('d.number', 'ilike', `%${f.q}%`), eb('c.name', 'ilike', `%${f.q}%`), eb('d.fne_reference', 'ilike', `%${f.q}%`)])))
        .orderBy(f.status === 'pending' ? 'd.issue_date' : 'd.fne_certified_at', 'desc').orderBy('d.number', 'desc').limit(500).execute();
      return rows.map((r) => ({ ...r, totalTtc: Number(r.totalTtc) }));
    });
  }

  /** Analyse des certifications depuis une date : par mois, par type de facturation, par mode de paiement et par site. */
  async analysis(t: TenantInfo, from: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const base = () => this.certifiable(trx).where('d.fne_reference', 'is not', null).where(sql`d.fne_certified_at::date`, '>=', from);
      const signed = sql<string>`coalesce(sum(case when d.type = 'credit_note' then -d.total_ttc else d.total_ttc end), 0)`;
      const months = await base().select([
        sql<string>`to_char(d.fne_certified_at, 'YYYY-MM')`.as('month'),
        sql<string>`count(*) filter (where d.type = 'invoice')`.as('invoices'),
        sql<string>`coalesce(sum(d.total_ttc) filter (where d.type = 'invoice'), 0)`.as('invoice_amount'),
        sql<string>`count(*) filter (where d.type = 'credit_note')`.as('credit_notes'),
        sql<string>`coalesce(sum(d.total_ttc) filter (where d.type = 'credit_note'), 0)`.as('credit_amount'),
      ]).groupBy(sql`1`).orderBy(sql`1`).execute();
      const by = async (col: any) => (await base().select([sql<string>`${col}`.as('key'), sql<string>`count(*)`.as('count'), signed.as('amount')]).groupBy(sql`1`).orderBy(sql`3`, 'desc').execute())
        .map((r) => ({ key: r.key, count: Number(r.count), amount: Number(r.amount) }));
      const bySite = await base().innerJoin('site as s', (j) => j.onRef('s.id', '=', 'd.site_id').onRef('s.company_id', '=', 'd.company_id'))
        .select(['s.name as key', sql<string>`count(*)`.as('count'), signed.as('amount')]).groupBy('s.name').orderBy(sql`3`, 'desc').execute();
      // Mois sans certification inclus, pour un graphique continu.
      const list: string[] = [];
      for (let d = new Date(`${from.slice(0, 7)}-01T00:00:00Z`); d <= new Date(); d.setUTCMonth(d.getUTCMonth() + 1)) list.push(d.toISOString().slice(0, 7));
      return {
        months: list.map((m) => { const r = months.find((x) => x.month === m);
          return { month: m, invoices: Number(r?.invoices ?? 0), invoiceAmount: Number(r?.invoice_amount ?? 0), creditNotes: Number(r?.credit_notes ?? 0), creditAmount: Number(r?.credit_amount ?? 0) }; }),
        byTemplate: await by(sql`d.fne_template`),
        byPayment: await by(sql`coalesce(d.fne_payment_method, 'refund')`),
        bySite: bySite.map((r) => ({ key: r.key, count: Number(r.count), amount: Number(r.amount) })),
      };
    });
  }

  /** Appel à la plateforme FNE (POST JSON, jeton « Bearer »), avec des erreurs lisibles. */
  private async call(url: string, key: string, body: unknown): Promise<any> {
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify(body), signal: AbortSignal.timeout(config.fne.timeoutMs), redirect: 'error',
      });
    } catch (e) {
      this.log.warn(`Plateforme FNE injoignable : ${(e as Error).message}`);
      throw unavailable("La plateforme FNE ne répond pas : la pièce n'est pas certifiée. Réessayez dans quelques minutes.", 'fne_unreachable');
    }
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* réponse non JSON */ }
    if (res.ok) return json;
    const detail = [json?.message, Array.isArray(json?.errors) ? json.errors.join(', ') : typeof json?.errors === 'object' && json?.errors && Object.keys(json.errors).length ? JSON.stringify(json.errors) : null]
      .filter((x) => typeof x === 'string' && x).join(' — ').slice(0, 500);
    this.log.warn(`Plateforme FNE ${res.status} : ${detail || text.slice(0, 200)}`);
    if (res.status === 401 || res.status === 403) throw forbidden("La plateforme FNE refuse la clé API : vérifiez la clé saisie et l'environnement (test ou production).", 'fne_unauthorized');
    if (res.status >= 400 && res.status < 500) throw badRequest(`La plateforme FNE refuse la pièce${detail ? ` : ${detail}` : '.'}`, undefined, 'fne_rejected');
    throw unavailable("La plateforme FNE est indisponible : la pièce n'est pas certifiée. Réessayez plus tard.", 'fne_unavailable');
  }
}
