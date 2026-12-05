import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { RequireFeature } from '../../common/features';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { FNE, FNE_PAYMENT_METHODS, FneService } from './fne.service';
import { SalesService } from './sales.service';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'Date attendue au format AAAA-MM-JJ' });
const name = z.string().trim().max(120).transform((v) => v || null).nullable();

/** Facture normalisée électronique : paramètres de l'espace FNE et certification des factures et avoirs. */
@ApiTags('Ventes')
@Controller('company/fne')
@RequireFeature(FNE)
export class FneController {
  constructor(private readonly fne: FneService, private readonly sales: SalesService) {}

  @Permission('settings.tax') @AllowWhenReadOnly()
  @Get('settings')
  settings(@Tenant() t: TenantInfo) { return this.fne.settings(t); }

  @Permission('settings.tax')
  @Put('settings')
  save(@Tenant() t: TenantInfo, @Body() body: unknown) {
    return this.fne.saveSettings(t, parse(z.object({
      environment: z.enum(['test', 'prod'], { message: 'Environnement : test ou production' }).optional(),
      apiKey: z.string().trim().min(8, { message: 'Clé API trop courte' }).max(512).regex(/^[\x21-\x7e]+$/, { message: 'La clé API ne contient ni espace ni accent' }).nullable().optional(),
      zeroVatCode: z.enum(['TVAC', 'TVAD']).optional(),
      sites: z.array(z.object({ siteId: z.string(), establishment: name, pointOfSale: name }).strict()).max(200).optional(),
    }).strict(), body));
  }

  /** Tableau de bord FNE : pièces certifiées, en attente, du jour et solde de stickers. */
  @Permission('sales.read') @AllowWhenReadOnly()
  @Get('dashboard')
  dashboard(@Tenant() t: TenantInfo) { return this.fne.dashboard(t); }

  /** Factures et avoirs émis, en attente de certification ou certifiés. */
  @Permission('sales.read') @AllowWhenReadOnly()
  @Get('documents')
  documents(@Tenant() t: TenantInfo, @Query() query: unknown) {
    return this.fne.documents(t, parse(z.object({
      status: z.enum(['pending', 'certified']).default('pending'), type: z.enum(['invoice', 'credit_note']).optional(),
      q: z.string().trim().max(80).optional().transform((v) => v || undefined), from: day.optional(), to: day.optional(),
    }), query));
  }

  /** Analyse des certifications depuis une date. */
  @Permission('sales.read') @AllowWhenReadOnly()
  @Get('analysis')
  analysis(@Tenant() t: TenantInfo, @Query() query: unknown) {
    return this.fne.analysis(t, parse(z.object({ from: day }), query).from);
  }

  /** Ce que la certification enverra (type de client, mode de paiement) et ce qui manque encore. */
  @Permission('sales.read') @AllowWhenReadOnly()
  @Get('documents/:id')
  preview(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.fne.preview(t, id); }

  /** Certifie une facture ou un avoir émis : un sticker est consommé, la pièce reçoit son numéro FNE et son QR code. */
  @Permission('sales.validate') @HttpCode(200)
  @Post('documents/:id/certify')
  async certify(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const { paymentMethod } = parse(z.object({ paymentMethod: z.enum(FNE_PAYMENT_METHODS, { message: 'Mode de paiement inconnu' }).optional() }).strict(), body ?? {});
    await this.fne.certify(t, id, paymentMethod);
    return this.sales.get(t, id);
  }
}
