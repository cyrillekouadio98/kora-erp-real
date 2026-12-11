import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { sql } from 'kysely';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors';
import { RequireFeature } from '../../common/features';
import { isUuid } from '../../common/ids';
import type { TenantInfo } from '../../common/request-context';
import { assertSiteAccess } from '../../common/sites';
import { parse } from '../../common/validation';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import { AuditService } from '../audit/audit.service';
import { TreasuryService } from '../treasury/treasury.service';

const round = (n: number) => Math.round(n * 100) / 100;
const today = () => new Date().toISOString().slice(0, 10);
const uuid = (msg: string) => z.string().uuid({ message: msg });
const ACCOUNTS: Record<'customer' | 'supplier', { code: string; name: string; category: string }> = {
  customer: { code: '419400', name: 'Clients, dettes pour emballages et matériel consignés', category: 'deposit_customer' },
  supplier: { code: '409400', name: 'Fournisseurs, créances pour emballages et matériel à rendre', category: 'deposit_supplier' },
};
const LABELS = {
  customer: { out: 'Emballages prêtés au client', return: 'Vides rendus par le client' },
  supplier: { out: 'Emballages reçus du fournisseur', return: 'Vides rendus au fournisseur' },
};

const ItemSchema = z.object({ name: z.string().trim().min(2).max(80), unitPrice: z.coerce.number().min(0).max(1e9).transform(Math.round) }).strict();
const MoveSchema = z.object({
  side: z.enum(['customer', 'supplier']), kind: z.enum(['out', 'return']),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  contactId: uuid('Tiers introuvable').nullable().optional(),
  lines: z.array(z.object({ itemId: uuid('Emballage introuvable'), quantity: z.coerce.number().int().positive().max(100000), unitPrice: z.coerce.number().min(0).max(1e9).transform(Math.round).optional() }).strict()).min(1).max(20),
  // Règlement : tiroir de la caisse (session ouverte), compte de trésorerie, ou aucun (quantités seules).
  configId: uuid('Caisse introuvable').optional(), accountId: uuid('Compte introuvable').optional(),
  note: z.string().trim().max(200).optional(),
}).strict();

/**
 * Consignes d'emballages : types d'emballages (casier, bouteille) et mouvements avec les clients et les fournisseurs.
 * « out » : emballages reçus du fournisseur (consigne payée) ou prêtés au client (consigne encaissée) ; « return » : vides rendus.
 */
@ApiTags('Point de vente')
@Controller('company/pos/deposits')
@RequireFeature('deposits')
export class DepositsController {
  constructor(private readonly db: DatabaseService, private readonly treasury: TreasuryService, private readonly audit: AuditService) {}

  /** Parc par emballage, encours par tiers, derniers mouvements. */
  private async overview(trx: TenantTrx, contactId?: string) {
    const items = await trx.selectFrom('deposit_item').selectAll().orderBy('archived_at', 'desc').orderBy('name').execute();
    const sums = await trx.selectFrom('deposit_move').where('cancelled_at', 'is', null)
      .select(['item_id', 'side', 'contact_id', sql<string>`sum(CASE WHEN kind = 'out' THEN quantity ELSE -quantity END)`.as('q'), sql<string>`sum(CASE WHEN kind = 'out' THEN amount ELSE -amount END)`.as('v')])
      .groupBy(['item_id', 'side', 'contact_id']).execute();
    const contacts = await trx.selectFrom('contact').select(['id', 'name']).where('id', 'in', [...new Set(sums.map((s) => s.contact_id).filter(Boolean) as string[]), '00000000-0000-0000-0000-000000000000']).execute();
    const total = (itemId: string, side: string) => sums.filter((s) => s.item_id === itemId && s.side === side).reduce((a, s) => a + Number(s.q), 0);
    const moves = await trx.selectFrom('deposit_move as m').innerJoin('deposit_item as i', (j) => j.onRef('i.id', '=', 'm.item_id').onRef('i.company_id', '=', 'm.company_id'))
      .leftJoin('contact as c', 'c.id', 'm.contact_id').leftJoin('user_account as u', 'u.id', 'm.created_by')
      .select(['m.id', 'm.date', 'm.side', 'm.kind', 'm.quantity', 'm.unit_price as unitPrice', 'm.amount', 'm.note', 'm.cancelled_at as cancelledAt', 'm.created_at as createdAt',
        'm.account_id as accountId', 'm.pos_session_id as posSessionId', 'm.pos_order_id as posOrderId', 'm.contact_id as contactId', 'i.name as item', 'c.name as contact', 'u.full_name as createdBy'])
      .$if(!!contactId, (q) => q.where('m.contact_id', '=', contactId!))
      .orderBy('m.created_at', 'desc').limit(100).execute();
    const links = await trx.selectFrom('product_deposit as d').innerJoin('product as p', (j) => j.onRef('p.id', '=', 'd.product_id').onRef('p.company_id', '=', 'd.company_id'))
      .select(['d.product_id as productId', 'p.name as product', 'p.unit', 'd.item_id as itemId', 'd.quantity']).orderBy('p.name').execute();
    return {
      links: links.map((l) => ({ ...l, quantity: Number(l.quantity), item: items.find((i) => i.id === l.itemId)?.name ?? '' })),
      items: items.map((i) => {
        const fromSuppliers = total(i.id, 'supplier'), atCustomers = total(i.id, 'customer');
        return { id: i.id, name: i.name, unitPrice: Number(i.unit_price), archived: !!i.archived_at, fromSuppliers, atCustomers, onHand: fromSuppliers - atCustomers };
      }),
      balances: sums.filter((s) => Number(s.q) !== 0 || Number(s.v) !== 0).map((s) => ({
        side: s.side, contactId: s.contact_id, contact: contacts.find((c) => c.id === s.contact_id)?.name ?? null,
        itemId: s.item_id, item: items.find((i) => i.id === s.item_id)?.name ?? '', quantity: Number(s.q), amount: round(Number(s.v)),
      })).sort((a, b) => a.side.localeCompare(b.side) || (a.contact ?? '').localeCompare(b.contact ?? '')),
      moves: moves.map((m) => ({ ...m, fromTicket: !!m.posOrderId, unitPrice: Number(m.unitPrice), amount: Number(m.amount), settlement: m.posSessionId ? 'register' : m.accountId ? 'account' : 'none', label: LABELS[m.side][m.kind] })),
    };
  }

  @Permission('pos.read') @AllowWhenReadOnly()
  @Get()
  get(@Tenant() t: TenantInfo, @Query() query: unknown) {
    const q = parse(z.object({ contactId: uuid('Tiers introuvable').optional() }), query);
    return this.db.tenant(t.ctx, (trx) => this.overview(trx, q.contactId));
  }

  @Permission('pos.session_close')
  @Post('items')
  addItem(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const input = parse(ItemSchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      if (await trx.selectFrom('deposit_item').select('id').where(sql<boolean>`lower(trim(name)) = lower(${input.name})`).executeTakeFirst()) throw conflict(`L'emballage « ${input.name} » existe déjà.`, 'item_exists');
      const r = await trx.insertInto('deposit_item').values({ company_id: t.companyId, name: input.name, unit_price: input.unitPrice }).returning('id').executeTakeFirstOrThrow();
      await this.audit.tenant(trx, t.ctx, { action: 'deposit.item_created', entityType: 'deposit_item', entityId: r.id, data: input });
      return this.overview(trx);
    });
  }

  @Permission('pos.session_close')
  @Patch('items/:id')
  updateItem(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(ItemSchema.partial().extend({ archived: z.boolean().optional() }).strict(), body);
    if (!isUuid(id)) throw notFound('Emballage');
    return this.db.tenant(t.ctx, async (trx) => {
      const i = await trx.selectFrom('deposit_item').select(['id', 'name']).where('id', '=', id).executeTakeFirst();
      if (!i) throw notFound('Emballage');
      if (input.name && await trx.selectFrom('deposit_item').select('id').where('id', '!=', id).where(sql<boolean>`lower(trim(name)) = lower(${input.name})`).executeTakeFirst()) throw conflict(`L'emballage « ${input.name} » existe déjà.`, 'item_exists');
      await trx.updateTable('deposit_item').set({
        ...(input.name ? { name: input.name } : {}), ...(input.unitPrice !== undefined ? { unit_price: input.unitPrice } : {}),
        ...(input.archived !== undefined ? { archived_at: input.archived ? new Date() : null } : {}),
      }).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'deposit.item_updated', entityType: 'deposit_item', entityId: id, data: input });
      return this.overview(trx);
    });
  }

  /** Enregistre un mouvement d'emballages (plusieurs lignes), réglé au tiroir, sur un compte, ou sans argent. */
  @Permission('pos.sell') @HttpCode(200)
  @Post('moves')
  move(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const input = parse(MoveSchema, body);
    if (input.side === 'supplier' && !t.permissions.has('pos.session_close')) throw forbidden('Les consignes avec les fournisseurs sont réservées aux responsables.');
    if (input.side === 'supplier' && !input.contactId) throw badRequest('Choisissez le fournisseur.', undefined, 'contact_required');
    if (input.configId && input.accountId) throw badRequest('Choisissez le tiroir de la caisse ou un compte, pas les deux.', undefined, 'invalid_settlement');
    if (input.side === 'supplier' && input.configId) throw badRequest('Les consignes des fournisseurs se règlent sur un compte de trésorerie.', undefined, 'invalid_settlement');
    const date = input.date ?? today();
    if (date > today()) throw badRequest('La date ne peut pas être dans le futur.', undefined, 'invalid_date');
    return this.db.tenant(t.ctx, async (trx) => {
      if (input.contactId) {
        const c = await trx.selectFrom('contact').select(['id', 'kind']).where('id', '=', input.contactId).executeTakeFirst();
        if (!c) throw notFound('Tiers');
      }
      const items = await trx.selectFrom('deposit_item').selectAll().where('id', 'in', input.lines.map((l) => l.itemId)).execute();
      const now = await trx.selectFrom('deposit_move').where('cancelled_at', 'is', null).where('side', '=', input.side)
        .$if(!!input.contactId, (q) => q.where('contact_id', '=', input.contactId!)).$if(!input.contactId, (q) => q.where('contact_id', 'is', null))
        .select(['item_id', sql<string>`sum(CASE WHEN kind = 'out' THEN quantity ELSE -quantity END)`.as('q')]).groupBy('item_id').execute();
      const lines = input.lines.map((l) => {
        const i = items.find((x) => x.id === l.itemId);
        if (!i) throw notFound('Emballage');
        if (i.archived_at && input.kind === 'out') throw conflict(`L'emballage « ${i.name} » est archivé.`, 'item_archived');
        if (input.kind === 'return') {
          const outstanding = Number(now.find((x) => x.item_id === i.id)?.q ?? 0);
          if (l.quantity > outstanding) throw conflict(`${input.side === 'customer' ? (input.contactId ? 'Ce client' : 'Les clients de passage') : 'Ce fournisseur'} ${input.side === 'customer' ? 'n’a' : 'n’attend'} que ${outstanding} « ${i.name} » ${input.side === 'customer' ? 'en consigne' : 'à rendre'}.`, 'too_many_returned');
        }
        const unitPrice = l.unitPrice ?? Number(i.unit_price);
        return { item: i, quantity: l.quantity, unitPrice, amount: l.quantity * unitPrice };
      });
      const amount = lines.reduce((a, l) => a + l.amount, 0);
      const acc = ACCOUNTS[input.side];
      // L'argent entre quand le client consigne ou que le fournisseur rembourse les vides ; il sort dans l'autre cas.
      const direction: 'in' | 'out' = (input.side === 'customer') === (input.kind === 'out') ? 'in' : 'out';
      const label = `${LABELS[input.side][input.kind]} : ${lines.map((l) => `${l.quantity} ${l.item.name}`).join(', ')}`;

      let treasuryMovementId: string | null = null, posCashMoveId: string | null = null, sessionId: string | null = null, accountId: string | null = null;
      if (amount > 0 && input.configId) {
        const c = await trx.selectFrom('pos_config').select(['id', 'site_id', 'name']).where('id', '=', input.configId).executeTakeFirst();
        if (!c) throw notFound('Caisse');
        assertSiteAccess(t, c.site_id);
        const s = await trx.selectFrom('pos_session').select(['id']).where('config_id', '=', c.id).where('status', '=', 'open').executeTakeFirst();
        if (!s) throw conflict(`Aucune session ouverte sur « ${c.name} » : ouvrez la caisse ou réglez sur un compte.`, 'no_open_session');
        await this.ensureAccount(trx, t, acc);
        const m = await trx.insertInto('pos_cash_move').values({ company_id: t.companyId, site_id: c.site_id, session_id: s.id, direction, category: acc.category, amount, reason: label.slice(0, 200), created_by: t.ctx.userId })
          .returning('id').executeTakeFirstOrThrow();
        posCashMoveId = m.id; sessionId = s.id;
      } else if (amount > 0 && input.accountId) {
        await this.ensureAccount(trx, t, acc);
        const m = await this.treasury.record(trx, t, { accountId: input.accountId, date, direction, amount, category: acc.category, label, contactId: input.contactId ?? null, sourceType: 'deposit' });
        treasuryMovementId = m.id; accountId = input.accountId;
      }
      const ids: string[] = [];
      for (const [k, l] of lines.entries()) {
        // Le règlement est porté par la première ligne ; les autres en partagent la référence.
        const r = await trx.insertInto('deposit_move').values({
          company_id: t.companyId, date, side: input.side, kind: input.kind, contact_id: input.contactId ?? null, item_id: l.item.id, quantity: l.quantity, unit_price: l.unitPrice, amount: l.amount,
          account_id: accountId, treasury_movement_id: k === 0 ? treasuryMovementId : null, pos_session_id: sessionId, pos_cash_move_id: k === 0 ? posCashMoveId : null, note: input.note ?? null, created_by: t.ctx.userId,
        }).returning('id').executeTakeFirstOrThrow();
        ids.push(r.id);
      }
      // Les lignes d'un même mouvement se retrouvent par leur heure de création et leur règlement.
      await this.audit.tenant(trx, t.ctx, { action: 'deposit.moved', entityType: 'deposit_move', entityId: ids[0], data: { side: input.side, kind: input.kind, contactId: input.contactId ?? null, amount, lines: lines.map((l) => ({ item: l.item.name, quantity: l.quantity, unitPrice: l.unitPrice })), settlement: posCashMoveId ? 'register' : treasuryMovementId ? 'account' : 'none' } });
      return this.overview(trx);
    });
  }

  /**
   * Annule un mouvement (toutes ses lignes) : contre-passation du règlement sur le compte, ou mouvement inverse au tiroir
   * tant que la session est ouverte. Refusé si les emballages rendus depuis ne le permettent plus.
   */
  @Permission('pos.session_close') @HttpCode(200)
  @Post('moves/:id/cancel')
  cancel(@Tenant() t: TenantInfo, @Param('id') id: string) {
    if (!isUuid(id)) throw notFound('Mouvement');
    return this.db.tenant(t.ctx, async (trx) => {
      const m = await trx.selectFrom('deposit_move').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
      if (!m) throw notFound('Mouvement');
      if (m.cancelled_at) throw conflict('Ce mouvement est déjà annulé.', 'already_cancelled');
      if (m.pos_order_id) throw conflict('Consigne encaissée avec un ticket de caisse : quand le client rapporte les vides, enregistrez un retour du client.', 'linked_to_ticket');
      // Lignes sœurs : même création, même règlement.
      const group = await trx.selectFrom('deposit_move').selectAll().where(sql<boolean>`(created_at, created_by) = (SELECT created_at, created_by FROM deposit_move WHERE id = ${id})`).where('side', '=', m.side)
        .where('kind', '=', m.kind).where('cancelled_at', 'is', null).forUpdate().execute();
      if (m.kind === 'out') {
        for (const g of group) {
          const left = await trx.selectFrom('deposit_move').where('cancelled_at', 'is', null).where('side', '=', g.side).where('item_id', '=', g.item_id)
            .$if(!!g.contact_id, (q) => q.where('contact_id', '=', g.contact_id!)).$if(!g.contact_id, (q) => q.where('contact_id', 'is', null))
            .select(sql<string>`sum(CASE WHEN kind = 'out' THEN quantity ELSE -quantity END)`.as('q')).executeTakeFirstOrThrow();
          if (Number(left.q) < g.quantity) throw conflict('Des emballages de ce mouvement ont déjà été rendus : annulez d’abord ces retours.', 'already_returned');
        }
      }
      const payer = group.find((g) => g.treasury_movement_id || g.pos_cash_move_id);
      if (payer?.treasury_movement_id) {
        await this.treasury.reverseIn(trx, t, { id: payer.treasury_movement_id, transfer_id: null }, 'annulation du mouvement de consignes');
      } else if (payer?.pos_cash_move_id) {
        const cm = await trx.selectFrom('pos_cash_move').selectAll().where('id', '=', payer.pos_cash_move_id).executeTakeFirstOrThrow();
        const s = await trx.selectFrom('pos_session').select(['status', 'number']).where('id', '=', cm.session_id).executeTakeFirstOrThrow();
        if (s.status !== 'open') throw conflict(`La session ${s.number} n'est plus ouverte : l'argent de cette consigne est déjà compté. Corrigez par un nouveau mouvement.`, 'session_closed');
        await trx.insertInto('pos_cash_move').values({ company_id: t.companyId, site_id: cm.site_id, session_id: cm.session_id, direction: cm.direction === 'in' ? 'out' : 'in', category: cm.category,
          amount: cm.amount, reason: `Annulation : ${cm.reason}`.slice(0, 200), created_by: t.ctx.userId }).execute();
      }
      await trx.updateTable('deposit_move').set({ cancelled_at: new Date(), cancelled_by: t.ctx.userId }).where('id', 'in', group.map((g) => g.id)).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'deposit.cancelled', entityType: 'deposit_move', entityId: id, data: { lines: group.length } });
      return this.overview(trx);
    });
  }

  /** Lie un article à son emballage consigné (quantité par unité vendue), ou retire le lien (itemId null). */
  @Permission('pos.session_close')
  @Post('products/:productId')
  link(@Tenant() t: TenantInfo, @Param('productId') productId: string, @Body() body: unknown) {
    const input = parse(z.object({ itemId: uuid('Emballage introuvable').nullable(), quantity: z.coerce.number().positive().max(1000).default(1) }).strict(), body);
    if (!isUuid(productId)) throw notFound('Article');
    return this.db.tenant(t.ctx, async (trx) => {
      const p = await trx.selectFrom('product').select(['id', 'name', 'kind']).where('id', '=', productId).executeTakeFirst();
      if (!p) throw notFound('Article');
      if (p.kind !== 'good') throw badRequest('Seul un article stocké (pas un service) peut porter une consigne.', undefined, 'not_a_good');
      if (input.itemId === null) await trx.deleteFrom('product_deposit').where('product_id', '=', productId).execute();
      else {
        const i = await trx.selectFrom('deposit_item').select(['id', 'archived_at']).where('id', '=', input.itemId).executeTakeFirst();
        if (!i || i.archived_at) throw notFound('Emballage');
        await trx.insertInto('product_deposit').values({ company_id: t.companyId, product_id: productId, item_id: input.itemId, quantity: input.quantity })
          .onConflict((oc) => oc.columns(['company_id', 'product_id']).doUpdateSet({ item_id: input.itemId!, quantity: input.quantity, updated_at: new Date() })).execute();
      }
      await this.audit.tenant(trx, t.ctx, { action: 'deposit.product_linked', entityType: 'product', entityId: productId, data: { product: p.name, ...input } });
      return this.overview(trx);
    });
  }

  private async ensureAccount(trx: TenantTrx, t: TenantInfo, acc: { code: string; name: string }) {
    if (!(await trx.selectFrom('ledger_account').select('code').where('code', '=', acc.code).executeTakeFirst())) {
      await trx.insertInto('ledger_account').values({ company_id: t.companyId, code: acc.code, name: acc.name }).execute();
    }
  }
}
