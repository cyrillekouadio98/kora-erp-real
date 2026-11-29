import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import { randomBytes } from 'crypto';
import type { Response } from 'express';
import { parseImage } from '../../common/images';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { OPENING_COUNTERPARTS } from '../accounting/accounting.service';
import { isoDate } from './sales.controller';
import { productUnits, UNITS } from './units';
import { RequireFeature } from '../../common/features';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors';
import { isUuid } from '../../common/ids';
import { assertSiteAccess, siteScope } from '../../common/sites';
import { nextNumber, peekNumber } from '../../common/numbering';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import { AuditService } from '../audit/audit.service';
import { StockService } from '../stock/stock.service';

/** Taux de TVA applicables en Côte d'Ivoire : normal, réduit, exonéré. */
export const VAT_RATES = [18, 9, 0];

const money = z.coerce.number().min(0, { message: 'Le montant ne peut pas être négatif' }).max(1e13);
const ProductSchema = z.object({
  kind: z.enum(['good', 'service']).optional(),
  name: z.string().trim().min(2, { message: 'Le nom doit contenir au moins 2 caractères' }).max(160),
  description: z.string().trim().max(2000).transform((v) => v || null).nullable().optional(),
  unit: z.string().trim().min(1).max(20).optional(),
  salePrice: money,
  purchasePrice: money.nullable().optional(),
  vatRate: z.coerce.number().refine((v) => VAT_RATES.includes(v), { message: 'Taux de TVA : 18 %, 9 % ou 0 %' }),
  /** Site de l'article (null = tous les sites). */
  siteId: z.string().uuid({ message: 'Site inconnu' }).nullable().optional(),
  barcode: z.string().trim().max(40).regex(/^[A-Za-z0-9._-]*$/, { message: 'Code-barres : chiffres et lettres uniquement, sans espace' }).transform((v) => v || null).nullable().optional(),
  /** Catégorie : valeurs par défaut et onglet de la grille de la caisse. */
  categoryId: z.string().uuid({ message: 'Catégorie inconnue' }).nullable().optional(),
  /** Fournisseur habituel. */
  supplierId: z.string().uuid({ message: 'Fournisseur inconnu' }).nullable().optional(),
  /** Proposé à la caisse. */
  posAvailable: z.boolean().optional(),
}).strict();

/**
 * Création simplifiée depuis la caisse (téléphone) : nom, prix TTC entier, catégorie, code-barres, stock initial.
 * L'identifiant vient de l'appareil : un article créé hors ligne puis renvoyé n'est créé qu'une fois.
 */
export const QuickProductSchema = z.object({
  id: z.string().uuid({ message: 'Identifiant invalide' }),
  name: z.string().trim().min(2, { message: 'Le nom doit contenir au moins 2 caractères' }).max(160, { message: 'Le nom : 160 caractères au plus' }),
  priceTtc: z.coerce.number().int({ message: 'Le prix est un nombre entier de francs' }).min(0, { message: 'Le prix ne peut pas être négatif' }).max(1e12),
  categoryId: z.string().uuid({ message: 'Catégorie inconnue' }).nullable().optional(),
  barcode: z.string().trim().max(40).regex(/^[A-Za-z0-9._-]*$/, { message: 'Code-barres : chiffres et lettres uniquement, sans espace' }).transform((v) => v || null).nullable().optional(),
  trackStock: z.boolean().default(true),
  openingQty: z.coerce.number().min(0, { message: 'La quantité ne peut pas être négative' }).max(1e9).optional(),
  /** Caisse d'où l'article est créé : son entrepôt reçoit le stock initial et son site l'article. */
  configId: z.string().uuid({ message: 'Caisse inconnue' }).nullable().optional(),
  purchasePrice: money.nullable().optional(),
  supplierId: z.string().uuid({ message: 'Fournisseur inconnu' }).nullable().optional(),
  unit: z.string().trim().min(1).max(20).optional(),
  minStock: z.coerce.number().min(0).max(1e9).nullable().optional(),
  trackLots: z.boolean().optional(),
  vatRate: z.coerce.number().refine((v) => VAT_RATES.includes(v), { message: 'Taux de TVA : 18 %, 9 % ou 0 %' }).optional(),
}).strict();

/** Clé de contrôle EAN-13 des 12 premiers chiffres. */
export function ean13Check(d12: string) {
  const sum = [...d12].reduce((a, c, i) => a + Number(c) * (i % 2 ? 3 : 1), 0);
  return String((10 - (sum % 10)) % 10);
}

/** Stock initial saisi avec l'article (quantité, coût unitaire HT, entrepôt). */
const OpeningStockSchema = z.object({
  quantity: z.coerce.number().positive({ message: 'La quantité en stock doit être positive' }).max(1e9),
  unitCost: money.optional(),
  warehouseId: z.string().uuid({ message: 'Entrepôt inconnu' }).nullable().optional(),
  counterpart: z.enum(OPENING_COUNTERPARTS, { message: 'Compte de contrepartie non proposé' }).optional(),
  lotNumber: z.string().trim().max(60).transform((v) => v || null).nullable().optional(), expiryDate: isoDate.nullable().optional(),
  /** Date du stock initial (reprise d'un autre logiciel) ; aujourd'hui par défaut. */
  date: isoDate.optional(),
}).strict();

const COLUMNS = { kind: 'kind', name: 'name', description: 'description', unit: 'unit', salePrice: 'sale_price', purchasePrice: 'purchase_price', vatRate: 'vat_rate', barcode: 'barcode', siteId: 'site_id', categoryId: 'category_id', supplierId: 'supplier_id', posAvailable: 'pos_available' } as const;
const SELECT = ['id', 'code', 'kind', 'name', 'description', 'unit', 'sale_price as salePrice', 'purchase_price as purchasePrice', 'vat_rate as vatRate', 'archived_at as archivedAt',
  'track_stock as trackStock', 'track_lots as trackLots', 'stock_qty as stockQty', 'barcode', 'site_id as siteId', 'category_id as categoryId', 'supplier_id as supplierId', 'pos_available as posAvailable', 'min_stock as minStock'] as const;

const toNumbers = <T extends { salePrice: string; purchasePrice: string | null; vatRate: string; stockQty: string; minStock?: string | null }>(p: T) =>
  ({ ...p, salePrice: Number(p.salePrice), purchasePrice: p.purchasePrice === null ? null : Number(p.purchasePrice), vatRate: Number(p.vatRate), stockQty: Number(p.stockQty),
    minStock: p.minStock == null ? null : Number(p.minStock) });

@ApiTags('Articles')
@Controller('company/products')
export class ProductsController {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, private readonly stock: StockService) {}

  /** Site d'un article : actif, et permis à l'utilisateur. */
  private async assertSite(trx: TenantTrx, t: TenantInfo, siteId: string | null | undefined) {
    if (!siteId) return;
    if (!(await trx.selectFrom('site').select('id').where('id', '=', siteId).where('archived_at', 'is', null).executeTakeFirst())) throw badRequest('Site introuvable.', undefined, 'unknown_site');
    assertSiteAccess(t, siteId);
  }

  /** Code d'un nouvel article, toujours attribué par N° de séquence (ART-00001…) ; un code déjà pris (ancienne saisie manuelle) est sauté. */
  private async nextCode(trx: TenantTrx, t: TenantInfo, siteId: string | null | undefined) {
    const taken = async (c: string) => !!(await trx.selectFrom('product').select('id').where('code', '=', c).executeTakeFirst());
    const seq = await this.codeSequence(trx, siteId);
    for (;;) {
      const next = await nextNumber(trx, t.companyId, seq.docType, seq.prefix);
      if (!(await taken(next))) return next;
    }
  }

  /** Un code-barres désigne un seul article : la caisse doit savoir lequel vendre. */
  private async assertBarcodeFree(trx: TenantTrx, barcode: string | null | undefined, exceptId?: string) {
    if (!barcode) return;
    const other = await trx.selectFrom('product').select(['code', 'name']).where('barcode', '=', barcode).$if(!!exceptId, (q) => q.where('id', '!=', exceptId!)).executeTakeFirst();
    if (other) throw conflict(`Le code-barres ${barcode} est déjà celui de ${other.code} « ${other.name} ».`, 'barcode_taken');
  }

  /** Catégorie active de l'entreprise (ses valeurs par défaut s'appliquent à la création). */
  private async category(trx: TenantTrx, id: string | null | undefined) {
    if (!id) return null;
    const c = await trx.selectFrom('product_category').selectAll().where('id', '=', id).executeTakeFirst();
    if (!c || c.archived_at) throw badRequest('Catégorie introuvable ou archivée.', undefined, 'unknown_category');
    return c;
  }

  private async assertSupplier(trx: TenantTrx, id: string | null | undefined) {
    if (!id) return;
    const c = await trx.selectFrom('contact').select(['kind', 'archived_at']).where('id', '=', id).executeTakeFirst();
    if (!c || c.archived_at || c.kind === 'customer') throw badRequest('Fournisseur introuvable ou archivé.', undefined, 'unknown_supplier');
  }

  /** Photo de chaque article (adresse versionnée, null sans photo). */
  static photoUrl(id: string, at: Date | string | null | undefined) { return at ? `/company/products/${id}/photo?v=${new Date(at).getTime()}` : null; }

  /** Code que recevra le prochain article (aperçu du formulaire, rien n'est réservé). */
  @Permission('products.read') @AllowWhenReadOnly()
  @Get('next-code')
  nextCodePreview(@Tenant() t: TenantInfo, @Query('siteId') siteId?: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const seq = await this.codeSequence(trx, siteId && isUuid(siteId) ? siteId : null);
      return { code: await peekNumber(trx, seq.docType, seq.prefix) };
    });
  }

  /** Article d'un code-barres (scan en caisse) : connu, ou introuvable (proposer de le créer). */
  @Permission('products.read') @AllowWhenReadOnly()
  @Get('lookup')
  lookup(@Tenant() t: TenantInfo, @Query('barcode') barcode?: string) {
    const code = String(barcode ?? '').trim().slice(0, 40);
    if (!code) throw badRequest('Indiquez le code-barres.', undefined, 'barcode_required');
    return this.db.tenant(t.ctx, async (trx) => {
      const p = await trx.selectFrom('product').select(SELECT).where('barcode', '=', code).executeTakeFirst();
      return { barcode: code, product: p ? toNumbers(p) : null };
    });
  }

  /**
   * Code-barres interne libre : EAN-13 commençant par 20 (plage GS1 réservée à l'usage interne, jamais
   * celle d'un produit du commerce), unique dans l'entreprise. Rien n'est réservé : l'unicité est revérifiée à l'enregistrement.
   */
  @Permission('products.create') @AllowWhenReadOnly()
  @Get('new-barcode')
  newBarcode(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      for (;;) {
        const d12 = `20${Array.from(randomBytes(10), (b) => String(b % 10)).join('')}`;
        const code = d12 + ean13Check(d12);
        if (!(await trx.selectFrom('product').select('id').where('barcode', '=', code).executeTakeFirst())) return { barcode: code };
      }
    });
  }

  /**
   * Nouvel article depuis la caisse. Valeurs héritées de la catégorie : nature, TVA, unité (et comptes, à la
   * comptabilisation) ; le prix TTC saisi devient un prix HT ; le coût est le prix d'achat s'il est donné.
   * La quantité en stock entre comme stock initial dans l'entrepôt de la caisse.
   */
  @Permission('products.create')
  @Post('quick')
  quick(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const input = parse(QuickProductSchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      const existing = await trx.selectFrom('product').select(SELECT).where('id', '=', input.id).executeTakeFirst();
      if (existing) return { ...toNumbers(existing), duplicate: true };
      const cat = await this.category(trx, input.categoryId);
      await this.assertBarcodeFree(trx, input.barcode);
      await this.assertSupplier(trx, input.supplierId);
      const kind = cat?.kind ?? 'good';
      const vatRate = input.vatRate ?? (cat ? Number(cat.vat_rate) : 18);
      const trackStock = kind === 'good' && input.trackStock;
      const qty = input.openingQty ?? 0;
      if (qty > 0 && !trackStock) throw badRequest(kind === 'service' ? 'Un service ne se stocke pas.' : 'Activez « Suivre le stock » pour saisir une quantité.', undefined, 'not_tracked');
      if (input.trackLots) {
        if (!t.features.has('stock_lots')) throw forbidden("Le suivi par lots n'est pas activé pour votre entreprise.", 'feature_not_enabled');
        if (!trackStock) throw badRequest('Seule une marchandise suivie en stock peut être suivie par lots.', undefined, 'not_tracked');
        if (qty > 0) throw badRequest("Un article suivi par lots entre en stock avec son numéro de lot : enregistrez la quantité par une réception.", undefined, 'lot_required');
      }
      let siteId: string | null = null, warehouseId: string | null = null;
      if (input.configId) {
        const c = await trx.selectFrom('pos_config').select(['site_id', 'warehouse_id']).where('id', '=', input.configId).executeTakeFirst();
        if (!c) throw badRequest('Caisse introuvable.', undefined, 'unknown_register');
        assertSiteAccess(t, c.site_id);
        const multiSite = Number((await trx.selectFrom('site').select((eb) => eb.fn.countAll<string>().as('n')).where('archived_at', 'is', null).executeTakeFirstOrThrow()).n) > 1;
        siteId = multiSite ? c.site_id : null;
        warehouseId = c.warehouse_id;
      }
      const code = await this.nextCode(trx, t, siteId);
      // Prix HT au centime : recalculé TTC et arrondi au franc, il redonne exactement le prix saisi.
      const salePrice = Math.round((input.priceTtc / (1 + vatRate / 100)) * 100) / 100;
      const p = await trx.insertInto('product').values({
        company_id: t.companyId, id: input.id, code, kind, name: input.name, unit: input.unit ?? cat?.unit ?? 'Unité', sale_price: salePrice, purchase_price: input.purchasePrice ?? null,
        vat_rate: vatRate, barcode: input.barcode ?? null, site_id: siteId, category_id: cat?.id ?? null, supplier_id: input.supplierId ?? null, pos_available: true,
        track_stock: trackStock, track_lots: !!input.trackLots, min_stock: input.minStock ?? null, created_by: t.ctx.userId, description: null, archived_at: null,
      }).returning('id').executeTakeFirstOrThrow();
      await this.audit.tenant(trx, t.ctx, { action: 'product.created', entityType: 'product', entityId: p.id, data: { code, name: input.name, priceTtc: input.priceTtc, category: cat?.name ?? null, source: 'pos' } });
      if (qty > 0) await this.stock.recordOpening(trx, t, p.id, { quantity: qty, unitCost: input.purchasePrice ?? 0, warehouseId });
      return { ...toNumbers(await trx.selectFrom('product').select(SELECT).where('id', '=', p.id).executeTakeFirstOrThrow()), category: cat?.name ?? null, duplicate: false };
    });
  }

  @Permission('products.read') @AllowWhenReadOnly()
  @Get(':id/photo')
  async photo(@Tenant() t: TenantInfo, @Param('id') id: string, @Res() res: Response) {
    if (!isUuid(id)) throw notFound('Photo');
    const ph = await this.db.tenant(t.ctx, (trx) => trx.selectFrom('product_photo').select(['mime', 'data']).where('product_id', '=', id).executeTakeFirst());
    if (!ph) throw notFound('Photo');
    res.setHeader('Content-Type', ph.mime);
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.send(ph.data);
  }

  /** Photo de l'article (déjà réduite par le téléphone) ; null la retire. */
  @Permission('products.create')
  @Put(':id/photo')
  setPhoto(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    if (!isUuid(id)) throw notFound('Article');
    const { photo } = parse(z.object({ photo: z.string().max(420_000, { message: 'Photo trop lourde' }).nullable() }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      const p = await trx.selectFrom('product').select(['id', 'code']).where('id', '=', id).executeTakeFirst();
      if (!p) throw notFound('Article');
      if (photo) {
        const { mime, data } = parseImage(photo);
        await trx.insertInto('product_photo').values({ company_id: t.companyId, product_id: id, mime, data })
          .onConflict((oc) => oc.columns(['company_id', 'product_id']).doUpdateSet({ mime, data, updated_at: new Date() })).execute();
      } else await trx.deleteFrom('product_photo').where('product_id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: photo ? 'product.photo_updated' : 'product.photo_removed', entityType: 'product', entityId: id, data: { code: p.code } });
      const ph = await trx.selectFrom('product_photo').select('updated_at').where('product_id', '=', id).executeTakeFirst();
      return { photo: ProductsController.photoUrl(id, ph?.updated_at) };
    });
  }

  /** Séquence des codes : une par site (ART-S02-00001…), et une pour les articles communs (ART-00001…). */
  private async codeSequence(trx: TenantTrx, siteId: string | null | undefined) {
    const site = siteId ? await trx.selectFrom('site').select(['id', 'code']).where('id', '=', siteId).executeTakeFirst() : undefined;
    if (!site) return { docType: 'product', prefix: 'ART' };
    return { docType: `product_site_${site.id}`, prefix: `ART-${site.code.toUpperCase().replace(/[^A-Z0-9]/g, '') || 'SITE'}` };
  }

  @Permission('products.read') @AllowWhenReadOnly()
  @Get()
  async index(@Tenant() t: TenantInfo, @Query() query: unknown) {
    const q = parse(z.object({ q: z.string().trim().max(100).optional(), archived: z.enum(['false', 'true', 'all']).default('false') }), query);
    const rows = await this.db.tenant(t.ctx, (trx) => {
      let qb = trx.selectFrom('product').select(SELECT).orderBy('name').limit(1000);
      // Site affiché : ses articles et les articles communs à tous les sites.
      const scope = siteScope(t);
      if (scope) qb = qb.where((eb) => eb.or([eb('site_id', 'is', null), ...(scope.length ? [eb('site_id', 'in', scope)] : [])]));
      if (q.archived === 'false') qb = qb.where('archived_at', 'is', null);
      if (q.archived === 'true') qb = qb.where('archived_at', 'is not', null);
      if (q.q) {
        const like = `%${q.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        qb = qb.where((eb) => eb.or([eb('name', 'ilike', like), eb('code', 'ilike', like), eb('description', 'ilike', like), eb('barcode', '=', q.q!)]));
      }
      return qb.execute();
    });
    // Unités de mesure (fonctionnalité activée) : autres unités de chaque article, pour les éditeurs.
    const units = t.features.has(UNITS) ? await this.db.tenant(t.ctx, (trx) => productUnits(trx)) : null;
    return rows.map((r) => ({ ...toNumbers(r), ...(units ? { units: units.get(r.id) ?? [] } : {}) }));
  }

  /** Autres unités d'un article (sac, carton…) avec leur coefficient vers l'unité de l'article. */
  @Permission('products.read') @RequireFeature(UNITS) @AllowWhenReadOnly()
  @Get(':id/units')
  units(@Tenant() t: TenantInfo, @Param('id') id: string) {
    if (!isUuid(id)) throw notFound('Article');
    return this.db.tenant(t.ctx, async (trx) => (await productUnits(trx, [id])).get(id) ?? []);
  }

  /**
   * Remplace les unités d'un article. Une unité retirée est archivée : les documents qui l'utilisent
   * gardent son nom et son coefficient. Le coefficient d'une unité existante ne change pas
   * (créez une nouvelle unité) : les lignes déjà saisies resteraient sinon fausses.
   */
  @Permission('products.update') @RequireFeature(UNITS) @HttpCode(200)
  @Put(':id/units')
  setUnits(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    if (!isUuid(id)) throw notFound('Article');
    const price = z.coerce.number().min(0, { message: 'Le prix ne peut pas être négatif' }).max(1e13).transform((v) => Math.round(v * 100) / 100).nullable().optional();
    const { units } = parse(z.object({ units: z.array(z.object({
      id: z.string().uuid().optional(),
      name: z.string().trim().min(1, { message: "Indiquez le nom de l'unité" }).max(20),
      factor: z.coerce.number().positive({ message: 'Le coefficient doit être positif' }).max(1e6),
      salePrice: price, purchasePrice: price,
    }).strict()).max(20) }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      const p = await trx.selectFrom('product').select(['id', 'name', 'unit', 'kind']).where('id', '=', id).executeTakeFirst();
      if (!p) throw notFound('Article');
      const names = units.map((u) => u.name.toLowerCase());
      if (new Set(names).size !== names.length) throw badRequest('Deux unités portent le même nom.', undefined, 'duplicate_unit');
      if (p.unit && names.includes(p.unit.toLowerCase())) throw badRequest(`« ${p.unit} » est déjà l'unité de l'article.`, undefined, 'duplicate_unit');
      const current = await trx.selectFrom('product_unit').selectAll().where('product_id', '=', id).execute();
      for (const u of units) {
        const prev = u.id ? current.find((c) => c.id === u.id) : current.find((c) => c.name.toLowerCase() === u.name.toLowerCase());
        if (prev && Number(prev.factor) !== u.factor && !u.id) throw conflict(`L'unité « ${u.name} » a déjà existé avec un autre coefficient : donnez-lui un autre nom.`, 'unit_factor_locked');
        if (prev && Number(prev.factor) !== u.factor) throw conflict(`Le coefficient de « ${prev.name} » ne peut pas changer : créez une nouvelle unité.`, 'unit_factor_locked');
        if (prev) {
          await trx.updateTable('product_unit').set({ name: u.name, sale_price: u.salePrice ?? null, purchase_price: u.purchasePrice ?? null, archived_at: null }).where('id', '=', prev.id).execute();
        } else {
          await trx.insertInto('product_unit').values({ company_id: t.companyId, product_id: id, name: u.name, factor: u.factor, sale_price: u.salePrice ?? null, purchase_price: u.purchasePrice ?? null }).execute();
        }
      }
      const kept = new Set(units.map((u) => (u.id ?? current.find((c) => c.name.toLowerCase() === u.name.toLowerCase())?.id)).filter(Boolean));
      for (const c of current) if (!kept.has(c.id) && !c.archived_at) await trx.updateTable('product_unit').set({ archived_at: new Date() }).where('id', '=', c.id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'product.units_updated', entityType: 'product', entityId: id, data: { name: p.name, units: units.map((u) => `${u.name} = ${u.factor} ${p.unit ?? ''}`.trim()) } });
      return (await productUnits(trx, [id])).get(id) ?? [];
    });
  }

  @Permission('products.create')
  @Post()
  create(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const { openingStock, ...input } = parse(ProductSchema.extend({ openingStock: OpeningStockSchema.optional() }), body);
    if (openingStock) {
      if (!t.permissions.has('stock.admin')) throw forbidden("Saisir un stock initial demande la permission d'administrer les stocks.");
      if ((input.kind ?? 'good') !== 'good') throw badRequest('Un service ne se stocke pas.', undefined, 'service_not_stockable');
    }
    return this.db.tenant(t.ctx, async (trx) => {
      await this.assertBarcodeFree(trx, input.barcode);
      await this.category(trx, input.categoryId);
      await this.assertSupplier(trx, input.supplierId);
      // Site : celui choisi ; à défaut, celui de l'entrepôt qui reçoit le stock initial ; sans stock, tous les sites.
      const wh = openingStock ? await this.stock.warehouseFor(trx, t, openingStock.warehouseId, input.siteId ?? undefined) : null;
      // Une entreprise à un seul site n'a que des articles communs.
      const multiSite = Number((await trx.selectFrom('site').select((eb) => eb.fn.countAll<string>().as('n')).where('archived_at', 'is', null).executeTakeFirstOrThrow()).n) > 1;
      if (input.siteId === undefined) input.siteId = wh && multiSite ? wh.site_id : null;
      await this.assertSite(trx, t, input.siteId);
      if (wh && input.siteId && wh.site_id !== input.siteId) throw badRequest(`L'entrepôt « ${wh.name} » n'est pas sur le site choisi pour l'article.`, undefined, 'warehouse_other_site');
      if (openingStock) openingStock.warehouseId = wh!.id;
      const code = await this.nextCode(trx, t, input.siteId);
      const values: Record<string, unknown> = {};
      for (const [k, col] of Object.entries(COLUMNS)) if ((input as any)[k] !== undefined) values[col] = (input as any)[k];
      // Les biens sont suivis en stock dès leur création ; les services ne le sont jamais.
      const p = await trx.insertInto('product').values({ ...values, code, company_id: t.companyId, created_by: t.ctx.userId, track_stock: (input.kind ?? 'good') === 'good' } as any).returning(SELECT).executeTakeFirstOrThrow();
      await this.audit.tenant(trx, t.ctx, { action: 'product.created', entityType: 'product', entityId: p.id, data: { code, name: p.name, salePrice: Number(p.salePrice) } });
      if (openingStock) {
        // Coût unitaire non saisi : prix d'achat de l'article.
        await this.stock.recordOpening(trx, t, p.id, { ...openingStock, unitCost: openingStock.unitCost ?? input.purchasePrice ?? 0 });
        return toNumbers(await trx.selectFrom('product').select(SELECT).where('id', '=', p.id).executeTakeFirstOrThrow());
      }
      return toNumbers(p);
    });
  }

  @Permission('products.update')
  @Patch(':id')
  update(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    if (!isUuid(id)) throw notFound('Article');
    const { openingStock, ...input } = parse(ProductSchema.partial().extend({ openingStock: OpeningStockSchema.optional() }), body);
    if (openingStock && !t.permissions.has('stock.admin')) throw forbidden("Saisir un stock initial demande la permission d'administrer les stocks.");
    return this.db.tenant(t.ctx, async (trx) => {
      const before = await trx.selectFrom('product').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
      if (!before) throw notFound('Article');
      if (before.archived_at) throw conflict('Cet article est archivé : restaurez-le avant de le modifier.', 'product_archived');
      await this.assertBarcodeFree(trx, input.barcode, id);
      if (input.categoryId) await this.category(trx, input.categoryId);
      if (input.supplierId) await this.assertSupplier(trx, input.supplierId);
      if (input.siteId !== undefined) await this.assertSite(trx, t, input.siteId);
      const patch: Record<string, unknown> = {};
      for (const [k, col] of Object.entries(COLUMNS)) if ((input as any)[k] !== undefined) patch[col] = (input as any)[k];
      // Un bien est suivi en stock, un service jamais : changer de type n'est possible qu'à stock vide.
      if (input.kind && input.kind !== before.kind) {
        if (Number(before.stock_qty) !== 0) throw conflict(`« ${before.name} » a encore ${Number(before.stock_qty).toLocaleString('fr-FR')} en stock : soldez-le par un inventaire avant de changer son type.`, 'stock_not_empty');
        patch.track_stock = input.kind === 'good';
      }
      if (Object.keys(patch).length) {
        const after = await trx.updateTable('product').set(patch).where('id', '=', id).returning(SELECT).executeTakeFirstOrThrow();
        const changes = Object.fromEntries(Object.keys(patch).filter((c) => String((before as any)[c]) !== String(patch[c])).map((c) => [c, { from: (before as any)[c], to: patch[c] }]));
        await this.audit.tenant(trx, t.ctx, { action: 'product.updated', entityType: 'product', entityId: id, data: { code: after.code, changes } });
      }
      // Stock initial saisi après coup (article encore sans mouvement) : même règle de site qu'à la création.
      if (openingStock) {
        if ((input.kind ?? before.kind) !== 'good') throw badRequest('Un service ne se stocke pas.', undefined, 'service_not_stockable');
        const site = input.siteId !== undefined ? input.siteId : before.site_id;
        const wh = await this.stock.warehouseFor(trx, t, openingStock.warehouseId, site ?? undefined);
        if (site && wh.site_id !== site) throw badRequest(`L'entrepôt « ${wh.name} » n'est pas sur le site de l'article.`, undefined, 'warehouse_other_site');
        const cost = input.purchasePrice !== undefined ? input.purchasePrice : before.purchase_price === null ? null : Number(before.purchase_price);
        await this.stock.recordOpening(trx, t, id, { ...openingStock, warehouseId: wh.id, unitCost: openingStock.unitCost ?? cost ?? 0 });
      }
      return toNumbers(await trx.selectFrom('product').select(SELECT).where('id', '=', id).executeTakeFirstOrThrow());
    });
  }

  /**
   * Suppression définitive d'un article jamais utilisé (créé par erreur, en double…). Dès qu'il figure dans un
   * devis, une facture, un achat, un bon ou un mouvement de stock (stock initial compris), il s'archive à la place :
   * l'historique et la comptabilité restent intacts.
   */
  @Permission('products.cancel') @HttpCode(200)
  @Delete(':id')
  remove(@Tenant() t: TenantInfo, @Param('id') id: string) {
    if (!isUuid(id)) throw notFound('Article');
    return this.db.tenant(t.ctx, async (trx) => {
      const p = await trx.selectFrom('product').select(['id', 'code', 'name', 'stock_qty']).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!p) throw notFound('Article');
      const used = async (table: 'sales_document_line' | 'purchase_document_line' | 'stock_movement' | 'stock_document_line') =>
        !!(await trx.selectFrom(table).select('product_id').where('product_id', '=', id).limit(1).executeTakeFirst());
      const uses = [
        (await used('sales_document_line')) && 'des devis ou factures',
        (await used('purchase_document_line')) && 'des achats',
        ((await used('stock_movement')) || (await used('stock_document_line'))) && 'des mouvements de stock',
      ].filter(Boolean) as string[];
      if (uses.length) {
        throw conflict(`« ${p.name} » figure déjà dans ${uses.join(', ').replace(/, ([^,]*)$/, ' et $1')} : il ne peut pas être supprimé sans effacer cet historique. Archivez-le : il disparaîtra des listes et des ventes.`, 'product_in_use');
      }
      await trx.deleteFrom('stock_level').where('product_id', '=', id).execute();
      await trx.deleteFrom('product').where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'product.deleted', entityType: 'product', entityId: id, data: { code: p.code, name: p.name } });
      return { ok: true };
    });
  }

  @Permission('products.cancel') @HttpCode(200)
  @Post(':id/archive')
  archive(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.setArchived(t, id, true); }

  @Permission('products.cancel') @HttpCode(200)
  @Post(':id/restore')
  restore(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.setArchived(t, id, false); }

  private setArchived(t: TenantInfo, id: string, archived: boolean) {
    if (!isUuid(id)) throw notFound('Article');
    return this.db.tenant(t.ctx, async (trx) => {
      const p = await trx.updateTable('product').set({ archived_at: archived ? new Date() : null })
        .where('id', '=', id).where('archived_at', archived ? 'is' : 'is not', null).returning(SELECT).executeTakeFirst();
      if (!p) throw notFound('Article');
      await this.audit.tenant(trx, t.ctx, { action: archived ? 'product.archived' : 'product.restored', entityType: 'product', entityId: id, data: { code: p.code, name: p.name } });
      return toNumbers(p);
    });
  }
}
