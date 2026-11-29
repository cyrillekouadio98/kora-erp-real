import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { sql } from 'kysely';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { badRequest, conflict, notFound } from '../../common/errors';
import { isUuid } from '../../common/ids';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import { AuditService } from '../audit/audit.service';
import { VAT_RATES } from './products.controller';

/** Comptes SYSCOHADA proposés : ventes de marchandises, de produits finis, services, produits accessoires ; achats correspondants. */
export const SALES_ACCOUNTS = { '701000': 'Ventes de marchandises', '702000': 'Ventes de produits finis', '706000': 'Services vendus', '707000': 'Produits accessoires' } as const;
export const PURCHASE_ACCOUNTS = { '601000': 'Achats de marchandises', '602000': 'Achats de matières premières', '604000': 'Achats stockés de matières et fournitures', '605000': 'Autres achats' } as const;

const name = z.string().trim().min(1, { message: 'Indiquez le nom de la catégorie' }).max(40, { message: 'Le nom : 40 caractères au plus' });
const Fields = z.object({
  kind: z.enum(['good', 'service'], { message: 'Nature : bien ou service' }),
  vatRate: z.coerce.number().refine((v) => VAT_RATES.includes(v), { message: 'Taux de TVA : 18 %, 9 % ou 0 %' }),
  unit: z.string().trim().min(1).max(20),
  salesAccount: z.enum(Object.keys(SALES_ACCOUNTS) as [string, ...string[]], { message: 'Compte de vente non proposé' }),
  purchaseAccount: z.enum(Object.keys(PURCHASE_ACCOUNTS) as [string, ...string[]], { message: "Compte d'achat non proposé" }),
}).partial();

const SELECT = ['c.id', 'c.name', 'c.kind', 'c.vat_rate as vatRate', 'c.unit', 'c.sales_account as salesAccount', 'c.purchase_account as purchaseAccount', 'c.position', 'c.archived_at as archivedAt'] as const;

/**
 * Catégories d'articles : onglets de la caisse et valeurs par défaut des articles qu'on y crée
 * (nature, TVA, unité, compte de vente et compte d'achat).
 */
@ApiTags('Articles')
@Controller('company/product-categories')
export class ProductCategoriesController {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  private rows(trx: TenantTrx) {
    return trx.selectFrom('product_category as c').select([...SELECT,
      (eb) => eb.selectFrom('product as p').select(eb.fn.countAll<string>().as('n')).whereRef('p.category_id', '=', 'c.id').whereRef('p.company_id', '=', 'c.company_id').where('p.archived_at', 'is', null).as('products')]);
  }
  private out = (c: any) => ({ ...c, vatRate: Number(c.vatRate), products: Number(c.products ?? 0) });

  @Permission('products.read') @AllowWhenReadOnly()
  @Get()
  async list(@Tenant() t: TenantInfo, @Query('archived') archived?: string) {
    const rows = await this.db.tenant(t.ctx, (trx) => this.rows(trx).$if(archived !== 'true', (q) => q.where('c.archived_at', 'is', null)).orderBy('c.position').orderBy('c.name').execute());
    return { categories: rows.map(this.out), salesAccounts: SALES_ACCOUNTS, purchaseAccounts: PURCHASE_ACCOUNTS };
  }

  /** Nouvelle catégorie, au besoin depuis la caisse (« + Nouvelle ») : le nom suffit, le reste prend les valeurs par défaut. */
  @Permission('products.create')
  @Post()
  create(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const input = parse(Fields.extend({ name }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      const same = await trx.selectFrom('product_category').select(['id', 'archived_at']).where(sql<boolean>`lower(trim(name)) = lower(${input.name})`).executeTakeFirst();
      if (same && !same.archived_at) throw conflict(`La catégorie « ${input.name} » existe déjà.`, 'category_exists');
      if (same) throw conflict(`La catégorie « ${input.name} » est archivée : restaurez-la dans Articles.`, 'category_archived');
      const max = await trx.selectFrom('product_category').select(sql<number>`coalesce(max(position), 0)`.as('p')).executeTakeFirstOrThrow();
      const c = await trx.insertInto('product_category').values({
        company_id: t.companyId, name: input.name, position: Number(max.p) + 1,
        ...(input.kind ? { kind: input.kind } : {}), ...(input.vatRate !== undefined ? { vat_rate: input.vatRate } : {}), ...(input.unit ? { unit: input.unit } : {}),
        ...(input.salesAccount ? { sales_account: input.salesAccount } : input.kind === 'service' ? { sales_account: '706000' } : {}),
        ...(input.purchaseAccount ? { purchase_account: input.purchaseAccount } : input.kind === 'service' ? { purchase_account: '605000' } : {}),
      }).returning('id').executeTakeFirstOrThrow();
      await this.audit.tenant(trx, t.ctx, { action: 'product_category.created', entityType: 'product_category', entityId: c.id, data: { name: input.name } });
      return this.out(await this.rows(trx).where('c.id', '=', c.id).executeTakeFirstOrThrow());
    });
  }

  /** Valeurs par défaut des prochains articles ; les articles existants gardent leur TVA et leur unité. */
  @Permission('products.update')
  @Patch(':id')
  update(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    if (!isUuid(id)) throw notFound('Catégorie');
    const input = parse(Fields.extend({ name: name.optional(), archived: z.boolean().optional(), position: z.number().int().min(0).max(10000).optional() }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      const c = await trx.selectFrom('product_category').selectAll().where('id', '=', id).executeTakeFirst();
      if (!c) throw notFound('Catégorie');
      if (input.name && input.name.toLowerCase() !== c.name.toLowerCase()) {
        if (await trx.selectFrom('product_category').select('id').where(sql<boolean>`lower(trim(name)) = lower(${input.name})`).where('id', '!=', id).executeTakeFirst()) {
          throw conflict(`La catégorie « ${input.name} » existe déjà.`, 'category_exists');
        }
      }
      if (input.kind === 'service' && input.salesAccount && input.salesAccount !== '706000' && input.salesAccount !== '707000') {
        throw badRequest('Une catégorie de services vend en 706 (services) ou 707 (produits accessoires).', undefined, 'account_kind');
      }
      const map = { name: 'name', kind: 'kind', vatRate: 'vat_rate', unit: 'unit', salesAccount: 'sales_account', purchaseAccount: 'purchase_account', position: 'position' } as const;
      const patch: Record<string, unknown> = {};
      for (const [k, col] of Object.entries(map)) if ((input as any)[k] !== undefined) patch[col] = (input as any)[k];
      if (input.archived !== undefined) patch.archived_at = input.archived ? new Date() : null;
      if (Object.keys(patch).length) {
        await trx.updateTable('product_category').set(patch).where('id', '=', id).execute();
        await this.audit.tenant(trx, t.ctx, { action: 'product_category.updated', entityType: 'product_category', entityId: id, data: { name: c.name, fields: Object.keys(patch) } });
      }
      return this.out(await this.rows(trx).where('c.id', '=', id).executeTakeFirstOrThrow());
    });
  }
}
