import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { ThrottlerGuard } from '@nestjs/throttler';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Public, Tenant } from '../../common/decorators';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { isoDate } from '../sales/sales.controller';
import { CASH_IN_CATEGORIES, CASH_OUT_CATEGORIES, PosService } from './pos.service';

/** Montants en francs CFA entiers. */
const amount = z.coerce.number().min(0, { message: 'Le montant ne peut pas être négatif' }).max(1e13).transform((v) => Math.round(v));
const positive = z.coerce.number().positive({ message: 'Le montant doit être positif' }).max(1e13).transform((v) => Math.round(v));
const qty = z.coerce.number().positive({ message: 'La quantité doit être positive' }).max(1e6).transform((v) => Math.round(v * 1000) / 1000);
const uuid = (msg: string) => z.string().uuid({ message: msg });
const text = (max: number) => z.string().trim().max(max).transform((v) => v || null).nullable().optional();
const pin = z.string().regex(/^\d{4,6}$/, { message: 'Le code responsable compte 4 à 6 chiffres' });

const ConfigSchema = z.object({
  name: z.string().trim().min(2, { message: 'Le nom de la caisse doit contenir au moins 2 caractères' }).max(60),
  siteId: uuid('Site introuvable').nullable().optional(),
  warehouseId: uuid('Entrepôt introuvable').nullable().optional(),
  cashAccountId: uuid('Compte de caisse introuvable').nullable().optional(),
  ticketPrefix: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{1,6}$/, { message: 'Préfixe des tickets : 1 à 6 lettres ou chiffres' }).optional(),
  maxDiscountPct: z.coerce.number().min(0).max(100, { message: 'La remise maximale est un pourcentage de 0 à 100' }).optional(),
  printerWidth: z.union([z.literal(58), z.literal(80)], { message: 'Largeur du ticket : 58 ou 80 mm' }).optional(),
  autoPrint: z.boolean().optional(),
  receiptHeader: text(300), receiptFooter: text(300),
  paymentMethodIds: z.array(uuid('Moyen de paiement introuvable')).min(1).max(20).optional(),
}).strict();

const MethodSchema = z.object({
  name: z.string().trim().min(2, { message: 'Le nom doit contenir au moins 2 caractères' }).max(40),
  type: z.enum(['card', 'mobile_money', 'bank_transfer'], { message: 'Type : carte, mobile money ou virement' }),
  operator: z.enum(['orange', 'mtn', 'moov', 'wave'], { message: 'Opérateur : Orange, MTN, Moov ou Wave' }).nullable().optional(),
  treasuryAccountId: uuid('Compte de trésorerie introuvable').nullable().optional(),
}).strict();

const PaymentSchema = z.object({ methodId: uuid('Moyen de paiement introuvable'), amount, reference: text(100) }).strict();
const OrderSchema = z.object({
  clientUuid: uuid('Identifiant de vente invalide'),
  seq: z.number().int().positive().max(2e9).optional(),
  soldAt: z.string().datetime({ offset: true, message: 'Heure de vente invalide' }).optional(),
  contactId: uuid('Client introuvable').nullable().optional(),
  lines: z.array(z.object({
    productId: uuid('Article introuvable'), quantity: qty, unitPrice: amount.optional(),
    discountPct: z.coerce.number().min(0).max(100, { message: 'La remise est un pourcentage de 0 à 100' }).optional(), discountAmount: amount.optional(),
  }).strict()).min(1, { message: 'Le ticket est vide' }).max(300),
  payments: z.array(PaymentSchema).max(10),
  approval: z.object({ userId: uuid('Responsable introuvable'), pin }).strict().nullable().optional(),
  tabId: uuid('Addition introuvable').nullable().optional(),
  deposit: z.boolean().optional(),
}).strict();

@ApiTags('Point de vente')
@Controller('company/pos')
export class PosController {
  constructor(private readonly pos: PosService) {}

  // ---------------------------------------------------------------- moyens de paiement
  @Permission('pos.read') @AllowWhenReadOnly()
  @Get('payment-methods')
  methods(@Tenant() t: TenantInfo) { return this.pos.methods(t); }

  @Permission('pos.admin')
  @Post('payment-methods')
  createMethod(@Tenant() t: TenantInfo, @Body() body: unknown) { return this.pos.createMethod(t, parse(MethodSchema, body)); }

  @Permission('pos.admin')
  @Patch('payment-methods/:id')
  updateMethod(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    return this.pos.updateMethod(t, id, parse(z.object({ name: MethodSchema.shape.name.optional(), treasuryAccountId: uuid('Compte de trésorerie introuvable').optional(), archived: z.boolean().optional(), position: z.number().int().min(0).max(1000).optional() }).strict(), body));
  }

  // ---------------------------------------------------------------- caisses
  @Permission('pos.read') @AllowWhenReadOnly()
  @Get('configs')
  configs(@Tenant() t: TenantInfo, @Query('archived') archived?: string) { return this.pos.configs(t, archived === 'true'); }

  @Permission('pos.admin')
  @Post('configs')
  createConfig(@Tenant() t: TenantInfo, @Body() body: unknown) { return this.pos.createConfig(t, parse(ConfigSchema, body)); }

  @Permission('pos.read') @AllowWhenReadOnly()
  @Get('configs/:id')
  config(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.pos.getConfig(t, id); }

  @Permission('pos.admin')
  @Patch('configs/:id')
  updateConfig(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    return this.pos.updateConfig(t, id, parse(ConfigSchema.partial().extend({ archived: z.boolean().optional() }).strict(), body));
  }

  @Permission('pos.sell') @AllowWhenReadOnly()
  @Get('configs/:id/catalog')
  catalog(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.pos.catalog(t, id); }

  // ---------------------------------------------------------------- sessions
  @Permission('pos.sell')
  @Post('configs/:id/sessions')
  open(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    return this.pos.openSession(t, id, parse(z.object({ openingFloat: amount.default(0) }).strict(), body ?? {}));
  }

  @Permission('pos.read') @AllowWhenReadOnly()
  @Get('sessions')
  sessions(@Tenant() t: TenantInfo, @Query() query: unknown) {
    return this.pos.sessions(t, parse(z.object({ configId: uuid('Caisse introuvable').optional(), status: z.enum(['open', 'closing', 'closed']).optional(), from: isoDate.optional(), to: isoDate.optional() }), query));
  }

  @Permission('pos.sell') @AllowWhenReadOnly()
  @Get('sessions/:id')
  session(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.pos.sessionKit(t, id); }

  @Permission('pos.read') @AllowWhenReadOnly()
  @Get('sessions/:id/z-report')
  zReport(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.pos.zReport(t, id); }

  @Permission('pos.sell') @HttpCode(200)
  @Post('sessions/:id/count')
  count(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    return this.pos.countSession(t, id, parse(z.object({ countedCash: amount, note: text(300) }).strict(), body));
  }

  @Permission('pos.sell') @HttpCode(200)
  @Post('sessions/:id/reopen')
  reopen(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.pos.reopenSession(t, id); }

  @Permission('pos.session_close') @HttpCode(200)
  @Post('sessions/:id/close')
  close(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.pos.closeSession(t, id); }

  @Permission('pos.read') @AllowWhenReadOnly()
  @Get('sessions/:id/cash-moves')
  cashMoves(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.pos.cashMoves(t, id); }

  @Permission('pos.sell')
  @Post('sessions/:id/cash-moves')
  addCashMove(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    return this.pos.addCashMove(t, id, parse(z.object({
      direction: z.enum(['in', 'out'], { message: 'Sens : entrée ou sortie' }),
      category: z.enum([...new Set([...CASH_IN_CATEGORIES, ...CASH_OUT_CATEGORIES])] as [string, ...string[]], { message: 'Catégorie de mouvement inconnue' }),
      amount: positive, reason: z.string().trim().min(2, { message: 'Indiquez le motif du mouvement' }).max(200),
    }).strict(), body));
  }

  // ---------------------------------------------------------------- ventes
  @Permission('pos.sell')
  @Post('sessions/:id/orders')
  sell(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) { return this.pos.sell(t, id, parse(OrderSchema, body)); }

  @Permission('pos.sell') @HttpCode(200)
  @Post('orders/sync')
  sync(@Tenant() t: TenantInfo, @Body() body: unknown) {
    return this.pos.sync(t, parse(z.object({ orders: z.array(OrderSchema.extend({ sessionId: uuid('Session introuvable') })).min(1).max(200) }).strict(), body).orders);
  }

  @Permission('pos.read') @AllowWhenReadOnly()
  @Get('orders')
  orders(@Tenant() t: TenantInfo, @Query() query: unknown) {
    return this.pos.orders(t, parse(z.object({
      sessionId: uuid('Session introuvable').optional(), configId: uuid('Caisse introuvable').optional(), from: isoDate.optional(), to: isoDate.optional(),
      q: z.string().trim().max(100).optional(), type: z.enum(['sale', 'refund']).optional(),
    }), query));
  }

  @Permission('pos.read') @AllowWhenReadOnly()
  @Get('orders/:id')
  order(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.pos.order(t, id); }

  @Permission('pos.refund')
  @Post('orders/:id/refund')
  refund(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    return this.pos.refund(t, id, parse(z.object({
      clientUuid: uuid('Identifiant de retour invalide'), sessionId: uuid('Session introuvable'), seq: z.number().int().positive().max(2e9).optional(),
      reason: z.string().trim().min(2, { message: 'Indiquez le motif du retour' }).max(300), restock: z.boolean().default(true),
      lines: z.array(z.object({ lineId: uuid('Ligne introuvable'), quantity: qty }).strict()).min(1, { message: 'Choisissez au moins un article rendu' }).max(300),
      payments: z.array(PaymentSchema).max(10).optional(), methodId: uuid('Moyen de paiement introuvable').optional(),
    }).strict(), body));
  }

  @Permission('pos.read') @AllowWhenReadOnly()
  @Get('orders/:id/share')
  share(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.pos.shareLink(t, id); }

  @Permission('pos.sell') @HttpCode(200)
  @Post('orders/:id/send')
  send(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    return this.pos.sendEmail(t, id, parse(z.object({ email: z.string().trim().toLowerCase().email({ message: 'Adresse e-mail invalide' }).max(200) }).strict(), body).email);
  }

  // ---------------------------------------------------------------- réglages
  @Permission('pos.read') @AllowWhenReadOnly()
  @Get('settings')
  settings(@Tenant() t: TenantInfo) { return this.pos.settings(t); }

  @Permission('pos.admin')
  @Put('settings')
  setSettings(@Tenant() t: TenantInfo, @Body() body: unknown) { return this.pos.setSettings(t, parse(z.object({ cashierCreatesProducts: z.boolean() }).strict(), body)); }

  // ---------------------------------------------------------------- remises hors plafond
  @Permission('pos.sell') @AllowWhenReadOnly()
  @Get('managers')
  managers(@Tenant() t: TenantInfo) { return this.pos.managers(t); }

  @Permission('pos.sell') @HttpCode(200) @UseGuards(ThrottlerGuard)
  @Post('discount-approvals')
  approve(@Tenant() t: TenantInfo, @Body() body: unknown) { return this.pos.approve(t, parse(z.object({ userId: uuid('Responsable introuvable'), pin }).strict(), body)); }

  @Permission('pos.discount_override')
  @Put('pin')
  setPin(@Tenant() t: TenantInfo, @Body() body: unknown) { return this.pos.setPin(t, parse(z.object({ pin }).strict(), body).pin); }

  // ---------------------------------------------------------------- rapports
  @Permission('pos.read') @AllowWhenReadOnly()
  @Get('reports/sales')
  salesReport(@Tenant() t: TenantInfo, @Query() query: unknown) {
    return this.pos.salesReport(t, parse(z.object({ from: isoDate, to: isoDate, by: z.enum(['day', 'product', 'cashier', 'method']).default('day'), configId: uuid('Caisse introuvable').optional() }), query));
  }
}

/** Ticket consulté par le client grâce au lien reçu par e-mail ou WhatsApp. */
@ApiTags('Consultation publique')
@Controller('public')
export class PosPublicController {
  constructor(private readonly pos: PosService) {}

  @Public() @UseGuards(ThrottlerGuard)
  @Get('receipt')
  receipt(@Query('token') token: string) { return this.pos.publicReceipt(String(token ?? '').slice(0, 300)); }
}
