import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { RequireFeature } from '../../common/features';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { CONTRACTS, ContractsService } from './contracts.service';
import { VAT_RATES } from './products.controller';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'Date invalide (AAAA-MM-JJ)' });
const Line = z.object({
  productId: z.string().uuid({ message: 'Article introuvable' }).nullable().optional(),
  description: z.string().trim().min(1, { message: 'Désignation obligatoire' }).max(500),
  quantity: z.coerce.number().positive({ message: 'La quantité doit être positive' }).max(1e9),
  unitPrice: z.coerce.number().min(0, { message: 'Le prix ne peut pas être négatif' }).max(1e13).transform((v) => Math.round(v * 100) / 100),
  discountPct: z.coerce.number().min(0).max(100, { message: 'La remise ne peut pas dépasser 100 %' }).optional(),
  vatRate: z.coerce.number().refine((v) => VAT_RATES.includes(v), { message: 'Taux de TVA : 18 %, 9 % ou 0 %' }),
}).strict();
const Contract = z.object({
  contactId: z.string().min(1, { message: 'Choisissez un client' }),
  title: z.string().trim().min(2, { message: 'Donnez un intitulé au contrat' }).max(120),
  periodicity: z.enum(['monthly', 'quarterly', 'semiannual', 'yearly'], { message: 'Périodicité : mensuelle, trimestrielle, semestrielle ou annuelle' }),
  startDate: isoDate,
  endDate: isoDate.nullable().optional(),
  notes: z.string().trim().max(2000).transform((v) => v || null).nullable().optional(),
  lines: z.array(Line).min(1, { message: 'Ajoutez au moins une ligne' }).max(50),
}).strict();

/** Contrats et abonnements clients : factures préparées en brouillon au début de chaque période. */
@ApiTags('Ventes')
@Controller('company/contracts')
@RequireFeature(CONTRACTS)
export class ContractsController {
  constructor(private readonly contracts: ContractsService) {}

  @Permission('sales.read') @AllowWhenReadOnly()
  @Get()
  list(@Tenant() t: TenantInfo, @Query() query: unknown) {
    return this.contracts.list(t, parse(z.object({ status: z.enum(['active', 'suspended', 'ended', 'all']).optional() }), query).status);
  }

  @Permission('sales.read') @AllowWhenReadOnly()
  @Get('drafts')
  drafts(@Tenant() t: TenantInfo) { return this.contracts.drafts(t); }

  @Permission('sales.create') @HttpCode(200)
  @Post('run')
  run(@Tenant() t: TenantInfo) { return this.contracts.run(t); }

  @Permission('sales.read') @AllowWhenReadOnly()
  @Get(':id')
  get(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.contracts.get(t, id); }

  @Permission('sales.create')
  @Post()
  create(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const input = parse(Contract.refine((c) => !c.endDate || c.endDate >= c.startDate, { message: 'La fin du contrat précède son début', path: ['endDate'] }), body);
    return this.contracts.create(t, input);
  }

  @Permission('sales.update')
  @Patch(':id')
  update(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) { return this.contracts.update(t, id, parse(Contract.partial(), body)); }

  @Permission('sales.create') @HttpCode(200)
  @Post(':id/run')
  runOne(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.contracts.run(t, id); }

  @Permission('sales.update') @HttpCode(200)
  @Post(':id/suspend')
  suspend(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.contracts.setStatus(t, id, 'suspend'); }

  @Permission('sales.update') @HttpCode(200)
  @Post(':id/resume')
  resume(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.contracts.setStatus(t, id, 'resume'); }

  @Permission('sales.cancel') @HttpCode(200)
  @Post(':id/end')
  end(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    return this.contracts.setStatus(t, id, 'end', parse(z.object({ endDate: isoDate.optional() }).strict(), body ?? {}).endDate);
  }
}
