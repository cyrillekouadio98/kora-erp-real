import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { Permission, Tenant } from '../../common/decorators';
import { badRequest, conflict, notFound } from '../../common/errors';
import { RequireFeature } from '../../common/features';
import { isUuid } from '../../common/ids';
import type { TenantInfo } from '../../common/request-context';
import { assertSiteAccess } from '../../common/sites';
import { parse } from '../../common/validation';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import { AuditService } from '../audit/audit.service';
import { lineAmounts } from './pos.service';

const qty = z.coerce.number().positive({ message: 'La quantité doit être positive' }).max(1e6).transform((v) => Math.round(v * 1000) / 1000);
const amount = z.coerce.number().min(0).max(1e13).transform((v) => Math.round(v));
const LineSchema = z.object({
  productId: z.string().uuid({ message: 'Article introuvable' }), quantity: qty, unitPrice: amount.optional(),
  discountPct: z.coerce.number().min(0).max(100).optional(), discountAmount: amount.optional(),
}).strict();
const TabSchema = z.object({
  name: z.string().trim().min(1, { message: "Donnez un nom à l'addition (table, client…)" }).max(60),
  contactId: z.string().uuid().nullable().optional(),
  lines: z.array(LineSchema).max(300),
}).strict();
type TabInput = z.infer<typeof TabSchema>;
export type TabLine = z.infer<typeof LineSchema> & { name: string; unit: string; totalTtc: number };

/**
 * Additions ouvertes du point de vente : une table ou un client garde son addition, partagée par les caisses du site ;
 * elle est soldée par la vente qui l'encaisse (pos.service, champ tabId) ou annulée avec un motif.
 */
@ApiTags('Point de vente')
@Controller('company/pos')
@RequireFeature('pos_tabs')
export class PosTabsController {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  private async configOf(trx: TenantTrx, t: TenantInfo, id: string) {
    if (!isUuid(id)) throw notFound('Caisse');
    const c = await trx.selectFrom('pos_config').select(['id', 'site_id']).where('id', '=', id).where('archived_at', 'is', null).executeTakeFirst();
    if (!c) throw notFound('Caisse');
    assertSiteAccess(t, c.site_id);
    return c;
  }

  /** Lignes complétées (nom, unité, montant TTC) à partir des articles ; le prix est recalculé à l'encaissement. */
  private async priced(trx: TenantTrx, lines: TabInput['lines']) {
    const ids = [...new Set(lines.map((l) => l.productId))];
    const products = ids.length ? await trx.selectFrom('product').select(['id', 'name', 'unit', 'sale_price', 'vat_rate', 'archived_at']).where('id', 'in', ids).execute() : [];
    const out: TabLine[] = lines.map((l) => {
      const p = products.find((x) => x.id === l.productId);
      if (!p || p.archived_at) throw badRequest('Un article est introuvable ou archivé.', undefined, 'unknown_product');
      const vatRate = Number(p.vat_rate);
      const listPrice = Math.round(Number(p.sale_price) * (1 + vatRate / 100));
      const a = lineAmounts({ quantity: l.quantity, listPrice, unitPrice: l.unitPrice ?? listPrice, discountPct: l.discountPct, discountAmount: l.discountAmount, vatRate });
      return { ...l, name: p.name, unit: p.unit, totalTtc: a.ttc };
    });
    return { lines: out, total: out.reduce((s, l) => s + l.totalTtc, 0) };
  }

  private view(r: any) {
    return { id: r.id, name: r.name, contactId: r.contact_id, lines: r.lines, totalTtc: Number(r.total_ttc), status: r.status, orderId: r.order_id,
      openedAt: r.opened_at, openedBy: r.opened_by_name ?? null, updatedAt: r.updated_at, configId: r.config_id };
  }

  private rows(trx: TenantTrx) {
    return trx.selectFrom('pos_tab as b').leftJoin('user_account as u', 'u.id', 'b.opened_by').selectAll('b').select('u.full_name as opened_by_name');
  }

  /** Additions ouvertes du site de la caisse (toutes ses caisses), les plus anciennes d'abord. */
  @Permission('pos.sell')
  @Get('configs/:id/tabs')
  list(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const c = await this.configOf(trx, t, id);
      return (await this.rows(trx).where('b.site_id', '=', c.site_id).where('b.status', '=', 'open').orderBy('b.opened_at').execute()).map((r) => this.view(r));
    });
  }

  @Permission('pos.sell')
  @Post('configs/:id/tabs')
  create(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(TabSchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      const c = await this.configOf(trx, t, id);
      const same = await trx.selectFrom('pos_tab').select('id').where('site_id', '=', c.site_id).where('status', '=', 'open').where('name', 'ilike', input.name).executeTakeFirst();
      if (same) throw conflict(`Une addition « ${input.name} » est déjà ouverte : reprenez-la ou choisissez un autre nom.`, 'tab_exists');
      const { lines, total } = await this.priced(trx, input.lines);
      const r = await trx.insertInto('pos_tab').values({ company_id: t.companyId, site_id: c.site_id, config_id: c.id, name: input.name, contact_id: input.contactId ?? null,
        lines: JSON.stringify(lines), total_ttc: total, opened_by: t.ctx.userId, updated_by: t.ctx.userId }).returning('id').executeTakeFirstOrThrow();
      await this.audit.tenant(trx, t.ctx, { action: 'pos.tab_opened', entityType: 'pos_tab', entityId: r.id, data: { name: input.name, totalTtc: total } });
      return this.view(await this.rows(trx).where('b.id', '=', r.id).executeTakeFirstOrThrow());
    });
  }

  private async openTab(trx: TenantTrx, t: TenantInfo, id: string) {
    if (!isUuid(id)) throw notFound('Addition');
    const b = await trx.selectFrom('pos_tab').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
    if (!b) throw notFound('Addition');
    assertSiteAccess(t, b.site_id);
    if (b.status !== 'open') throw conflict(`L'addition « ${b.name} » est ${b.status === 'paid' ? 'déjà encaissée' : 'annulée'}.`, 'tab_closed');
    return b;
  }

  /** Remplace les lignes de l'addition ; `updatedAt` doit être celui lu, sinon une autre caisse l'a modifiée entre-temps. */
  @Permission('pos.sell')
  @Put('tabs/:id')
  update(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(TabSchema.extend({ updatedAt: z.string() }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      const b = await this.openTab(trx, t, id);
      if (new Date(input.updatedAt).getTime() !== new Date(b.updated_at).getTime()) {
        throw conflict(`L'addition « ${b.name} » a été modifiée sur une autre caisse : rouvrez-la pour voir ses articles à jour.`, 'tab_changed');
      }
      if (input.name.toLowerCase() !== b.name.toLowerCase()) {
        const same = await trx.selectFrom('pos_tab').select('id').where('site_id', '=', b.site_id).where('status', '=', 'open').where('id', '!=', b.id).where('name', 'ilike', input.name).executeTakeFirst();
        if (same) throw conflict(`Une addition « ${input.name} » est déjà ouverte.`, 'tab_exists');
      }
      const { lines, total } = await this.priced(trx, input.lines);
      await trx.updateTable('pos_tab').set({ name: input.name, contact_id: input.contactId ?? null, lines: JSON.stringify(lines), total_ttc: total, updated_by: t.ctx.userId, updated_at: new Date() })
        .where('id', '=', b.id).execute();
      return this.view(await this.rows(trx).where('b.id', '=', b.id).executeTakeFirstOrThrow());
    });
  }

  /** Annule une addition non encaissée : une addition avec des articles demande un motif. */
  @Permission('pos.sell') @HttpCode(200)
  @Post('tabs/:id/cancel')
  cancel(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(z.object({ reason: z.string().trim().max(200).optional() }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      const b = await this.openTab(trx, t, id);
      const hasLines = (b.lines as unknown[]).length > 0;
      if (hasLines && !input.reason) throw badRequest("L'addition contient des articles : indiquez le motif de l'annulation.", undefined, 'reason_required');
      await trx.updateTable('pos_tab').set({ status: 'cancelled', reason: input.reason || null, closed_by: t.ctx.userId, closed_at: new Date() }).where('id', '=', b.id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'pos.tab_cancelled', entityType: 'pos_tab', entityId: b.id, data: { name: b.name, totalTtc: Number(b.total_ttc), reason: input.reason ?? null } });
      return { ok: true };
    });
  }
}
