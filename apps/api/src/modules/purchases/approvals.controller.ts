import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { RequireFeature } from '../../common/features';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { PURCHASE_APPROVALS, PurchaseApprovalsService } from './approvals.service';
import { PurchasesService } from './purchases.service';

const Comment = z.object({ comment: z.string().trim().max(1000).transform((v) => v || null).nullable().optional() }).strict();
const Levels = z.object({
  levels: z.array(z.object({
    minAmount: z.number({ message: 'Montant du palier' }).positive({ message: 'Le montant d\'un palier doit être positif' }).max(1e15),
    roleId: z.string().min(1, { message: 'Choisissez le rôle qui approuve ce palier' }),
  }).strict()).max(5, { message: 'Cinq paliers au plus' }),
}).strict();

/** Validation des achats : paliers d'approbation, demande, accord ou refus, documents en attente. */
@ApiTags('Achats')
@Controller('company/purchases')
@RequireFeature(PURCHASE_APPROVALS)
export class PurchaseApprovalsController {
  constructor(private readonly approvals: PurchaseApprovalsService, private readonly purchases: PurchasesService) {}

  @Permission('purchases.read') @AllowWhenReadOnly()
  @Get('approval-levels')
  settings(@Tenant() t: TenantInfo) { return this.approvals.settings(t); }

  @Permission('settings.admin')
  @Put('approval-levels')
  setLevels(@Tenant() t: TenantInfo, @Body() body: unknown) { return this.approvals.setLevels(t, parse(Levels, body).levels); }

  @Permission('purchases.read') @AllowWhenReadOnly()
  @Get('approvals')
  pending(@Tenant() t: TenantInfo) { return this.approvals.pending(t); }

  @Permission('purchases.create') @HttpCode(200)
  @Post('documents/:id/submit-approval')
  async submit(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    await this.approvals.submit(t, id, parse(Comment, body ?? {}).comment);
    return this.purchases.get(t, id);
  }

  @Permission('purchases.read') @HttpCode(200)
  @Post('documents/:id/approve')
  async approve(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    await this.approvals.decide(t, id, true, parse(Comment, body ?? {}).comment);
    return this.purchases.get(t, id);
  }

  @Permission('purchases.read') @HttpCode(200)
  @Post('documents/:id/reject')
  async reject(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    await this.approvals.decide(t, id, false, parse(Comment, body ?? {}).comment);
    return this.purchases.get(t, id);
  }
}
