import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { toCsv } from '../exports/export.controller';
import { VAT_RATES } from './products.controller';
import { SalesService } from './sales.service';

export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'Date attendue au format AAAA-MM-JJ' });
const type = z.enum(['quote', 'order', 'invoice'], { message: 'Type de document : devis, bon de commande ou facture' });
const anyType = z.enum(['quote', 'order', 'invoice', 'credit_note'], { message: 'Type de document : devis, bon de commande, facture ou avoir' });

/** Paiement reçu ou versé : le compte de trésorerie est facultatif (compte par défaut du mode de paiement). */
/** Devise d'un document (multi-devises) et cours en francs CFA pour une unité. */
export const FxFields = {
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, { message: 'Devise invalide' }).optional(),
  fxRate: z.coerce.number().positive({ message: 'Le cours doit être positif' }).max(1e7).transform((v) => Math.round(v * 1e6) / 1e6).nullable().optional(),
};
export const PaymentSchema = z.object({
  /** Montant en francs CFA ; pour une facture en devise, montant dans la devise (fxAmount) et cours du jour (fxRate). */
  amount: z.coerce.number().positive({ message: 'Le montant doit être positif' }).max(1e13).transform((v) => Math.round(v)).optional(),
  fxAmount: z.coerce.number().positive({ message: 'Le montant doit être positif' }).max(1e13).transform((v) => Math.round(v * 100) / 100).optional(),
  fxRate: z.coerce.number().positive({ message: 'Le cours doit être positif' }).max(1e7).transform((v) => Math.round(v * 1e6) / 1e6).optional(),
  paidOn: isoDate.optional(),
  method: z.enum(['cash', 'mobile_money', 'bank_transfer', 'cheque', 'card'], { message: 'Mode de paiement invalide' }),
  reference: z.string().trim().max(100).transform((v) => v || null).nullable().optional(),
  accountId: z.string().uuid({ message: 'Compte de trésorerie invalide' }).nullable().optional(),
}).strict();

export const LineObject = z.object({
  productId: z.string().uuid({ message: 'Article invalide' }).nullable().optional(),
  /** Autre unité de l'article (fonctionnalité « Unités de mesure ») ; vide : unité de l'article. */
  unitId: z.string().uuid({ message: 'Unité invalide' }).nullable().optional(),
  description: z.string().trim().min(1, { message: 'Chaque ligne doit avoir une désignation' }).max(500),
  quantity: z.coerce.number().positive({ message: 'La quantité doit être positive' }).max(1e9).transform((v) => Math.round(v * 1000) / 1000),
  unit: z.string().trim().max(20).nullable().optional(),
  unitPrice: z.coerce.number().min(0, { message: 'Le prix ne peut pas être négatif' }).max(1e13).transform((v) => Math.round(v * 100) / 100),
  discountPct: z.coerce.number().min(0).max(100, { message: 'La remise ne peut pas dépasser 100 %' }).optional(),
  /** Remise en montant (FCFA) sur le total HT de la ligne. */
  discountAmount: z.coerce.number().min(0, { message: 'La remise ne peut pas être négative' }).max(1e13).transform((v) => Math.round(v * 100) / 100).optional(),
  vatRate: z.coerce.number().refine((v) => VAT_RATES.includes(v), { message: 'Taux de TVA : 18 %, 9 % ou 0 %' }),
}).strict();
/** La remise ne dépasse pas le montant de la ligne. */
export const discountFits = (l: { discountAmount?: number; quantity: number; unitPrice: number; discountPct?: number }) => !l.discountAmount || l.discountAmount <= l.quantity * l.unitPrice * (1 - (l.discountPct ?? 0) / 100) + 0.5;
export const discountError = { message: 'La remise dépasse le montant de la ligne', path: ['discountAmount'] };
export const LineSchema = LineObject.refine(discountFits, discountError);

const DocSchema = z.object({
  contactId: z.string().min(1, { message: 'Choisissez un client' }),
  issueDate: isoDate.optional(),
  dueDate: isoDate.nullable().optional(),
  validUntil: isoDate.nullable().optional(),
  deliveryDate: isoDate.nullable().optional(),
  customerRef: z.string().trim().max(60).transform((v) => v || null).nullable().optional(),
  notes: z.string().trim().max(2000).transform((v) => v || null).nullable().optional(),
  warehouseId: z.string().uuid({ message: 'Entrepôt introuvable' }).nullable().optional(),
  restock: z.boolean().optional(),
  /** Commercial de la pièce (fonctionnalité « Commissions ») ; à défaut, celui du client. */
  salespersonId: z.string().uuid({ message: 'Commercial inconnu' }).nullable().optional(),
  ...FxFields,
  lines: z.array(LineSchema).min(1, { message: 'Ajoutez au moins une ligne' }).max(200),
}).strict();

@ApiTags('Ventes')
@Controller('company/sales')
export class SalesController {
  constructor(private readonly sales: SalesService) {}

  @Permission('sales.read') @AllowWhenReadOnly()
  @Get('summary')
  summary(@Tenant() t: TenantInfo) { return this.sales.summary(t); }

  /** Créances clients par ancienneté (balance âgée), pour organiser les relances. */
  @Permission('sales.read') @AllowWhenReadOnly()
  @Get('receivables')
  receivables(@Tenant() t: TenantInfo) { return this.sales.receivables(t); }

  @Permission('sales.read') @AllowWhenReadOnly()
  @Get('documents')
  list(@Tenant() t: TenantInfo, @Query() query: unknown) {
    return this.sales.list(t, parse(z.object({ type: anyType, status: z.string().max(20).optional(), q: z.string().trim().max(100).optional() }), query));
  }

  /** Journal des ventes au format CSV (point-virgule, UTF-8), ouvrable dans Excel. */
  @Permission('sales.export') @AllowWhenReadOnly()
  @Get('documents/export')
  async export(@Tenant() t: TenantInfo, @Query() query: unknown, @Res() res: Response) {
    const q = parse(z.object({ type: anyType }), query);
    const rows = await this.sales.exportRows(t, q.type);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${{ invoice: 'factures', quote: 'devis', order: 'commandes-clients', credit_note: 'avoirs' }[q.type]}-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(toCsv(rows));
  }

  @Permission('sales.read') @AllowWhenReadOnly()
  @Get('documents/:id')
  get(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.sales.get(t, id); }

  @Permission('sales.create')
  @Post('documents')
  create(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const { type: docType, ...rest } = parse(DocSchema.extend({ type }), body);
    return this.sales.create(t, docType, rest);
  }

  @Permission('sales.update')
  @Patch('documents/:id')
  update(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) { return this.sales.update(t, id, parse(DocSchema.partial(), body)); }

  @Permission('sales.cancel')
  @Delete('documents/:id')
  remove(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.sales.remove(t, id); }

  @Permission('sales.validate') @HttpCode(200)
  @Post('documents/:id/validate')
  validate(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.sales.validate(t, id); }

  @Permission('sales.validate') @HttpCode(200)
  @Post('documents/:id/reset-to-draft')
  resetToDraft(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.sales.resetToDraft(t, id); }

  @Permission('sales.validate') @HttpCode(200)
  @Post('documents/:id/accept')
  accept(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.sales.decideQuote(t, id, true); }

  @Permission('sales.validate') @HttpCode(200)
  @Post('documents/:id/refuse')
  refuse(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.sales.decideQuote(t, id, false); }

  /** Devis envoyé ou accepté → brouillon de bon de commande client. */
  @Permission('sales.create') @HttpCode(200)
  @Post('documents/:id/order')
  toOrder(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.sales.toOrder(t, id); }

  /** Devis ou bon de commande confirmé → brouillon de facture. */
  @Permission('sales.create') @HttpCode(200)
  @Post('documents/:id/convert')
  convert(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.sales.convert(t, id); }

  @Permission('sales.cancel') @HttpCode(200)
  @Post('documents/:id/cancel')
  cancel(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.sales.cancelOrder(t, id); }

  /** Envoi du document au client par e-mail, avec un lien de consultation valable 90 jours. */
  @Permission('sales.update') @HttpCode(200)
  @Post('documents/:id/send')
  send(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    return this.sales.send(t, id, parse(z.object({
      to: z.string().trim().toLowerCase().email({ message: 'Adresse e-mail invalide' }).nullable().optional(),
      message: z.string().trim().max(5000).nullable().optional(),
    }).strict(), body ?? {}));
  }

  /** Avoir sur une facture émise : brouillon reprenant ses lignes, à valider ensuite. */
  @Permission('sales.create') @HttpCode(200)
  @Post('documents/:id/credit-note')
  creditNote(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.sales.createCreditNote(t, id); }

  @Permission('sales.update')
  @Post('documents/:id/reminders')
  remind(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    return this.sales.addReminder(t, id, parse(z.object({
      channel: z.enum(['phone', 'whatsapp', 'sms', 'email', 'letter', 'visit'], { message: 'Moyen de relance invalide' }),
      note: z.string().trim().max(1000).transform((v) => v || null).nullable().optional(),
      promisedOn: isoDate.nullable().optional(),
      sendEmail: z.boolean().optional(),
      message: z.string().trim().max(5000).nullable().optional(),
      to: z.string().trim().toLowerCase().email({ message: 'Adresse e-mail invalide' }).nullable().optional(),
    }).strict(), body));
  }

  /** Remboursement au client du trop-perçu d'une facture (après avoir). */
  @Permission('cash.create')
  @Post('documents/:id/refunds')
  refund(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    return this.sales.refund(t, id, parse(PaymentSchema, body));
  }

  /** Encaissement d'une facture : réservé aux personnes autorisées à saisir en caisse. */
  @Permission('cash.create')
  @Post('documents/:id/payments')
  pay(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    return this.sales.addPayment(t, id, parse(PaymentSchema, body));
  }
}
