import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { badRequest } from '../../common/errors';
import { RequireFeature } from '../../common/features';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { COMMISSIONS, CommissionsService } from './commissions.service';

const Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'Mois invalide (AAAA-MM)' });
const Rate = z.number({ message: 'Taux de commission' }).min(0, { message: 'Le taux ne peut pas être négatif' }).max(100, { message: 'Le taux ne peut pas dépasser 100 %' })
  .transform((v) => Math.round(v * 100) / 100);
const Plan = z.object({
  rate: Rate,
  active: z.boolean().default(true),
  exceptions: z.array(z.object({ categoryId: z.string().min(1, { message: 'Choisissez une catégorie' }), rate: Rate }).strict()).max(50).default([]),
}).strict();
const month = (v: string) => { const r = Month.safeParse(v); if (!r.success) throw badRequest('Mois invalide (AAAA-MM).', undefined, 'bad_period'); return v; };

/** Commissions des commerciaux : barèmes, commercial des pièces, états mensuels sur l'encaissé et report en paie. */
@ApiTags('Ventes')
@Controller('company/commissions')
@RequireFeature(COMMISSIONS)
export class CommissionsController {
  constructor(private readonly commissions: CommissionsService) {}

  @Permission('sales.read') @AllowWhenReadOnly()
  @Get('salespeople')
  salespeople(@Tenant() t: TenantInfo) { return this.commissions.salespeople(t); }

  @Permission('sales.read') @AllowWhenReadOnly()
  @Get('mine')
  mine(@Tenant() t: TenantInfo) { return this.commissions.mine(t); }

  @Permission('sales.validate') @AllowWhenReadOnly()
  @Get('settings')
  settings(@Tenant() t: TenantInfo) { return this.commissions.settings(t); }

  @Permission('sales.validate')
  @Put('plans/:employeeId')
  setPlan(@Tenant() t: TenantInfo, @Param('employeeId') employeeId: string, @Body() body: unknown) {
    return this.commissions.setPlan(t, employeeId, parse(Plan, body));
  }

  @Permission('sales.validate') @HttpCode(200)
  @Put('documents/:id/salesperson')
  async setSalesperson(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ salespersonId: z.string().nullable() }).strict(), body);
    await this.commissions.setDocumentSalesperson(t, id, b.salespersonId);
    return { ok: true };
  }

  @Permission('sales.validate') @AllowWhenReadOnly()
  @Get('statements')
  statements(@Tenant() t: TenantInfo, @Query() query: unknown) {
    return this.commissions.statements(t, parse(z.object({ period: Month }), query).period);
  }

  @Permission('sales.validate') @AllowWhenReadOnly()
  @Get('statements/:employeeId/:period')
  statement(@Tenant() t: TenantInfo, @Param('employeeId') employeeId: string, @Param('period') period: string) {
    return this.commissions.statement(t, employeeId, month(period));
  }

  @Permission('sales.validate') @HttpCode(200)
  @Post('statements/:employeeId/:period/approve')
  approve(@Tenant() t: TenantInfo, @Param('employeeId') employeeId: string, @Param('period') period: string, @Body() body: unknown) {
    const b = parse(z.object({ payrollPeriod: Month.optional() }).strict(), body ?? {});
    return this.commissions.approve(t, employeeId, month(period), b.payrollPeriod);
  }

  @Permission('sales.validate')
  @Delete('statements/:employeeId/:period')
  unapprove(@Tenant() t: TenantInfo, @Param('employeeId') employeeId: string, @Param('period') period: string) {
    return this.commissions.unapprove(t, employeeId, month(period));
  }
}
