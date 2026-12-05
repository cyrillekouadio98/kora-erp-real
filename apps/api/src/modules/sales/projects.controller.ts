import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { RequireFeature } from '../../common/features';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { VAT_RATES } from './products.controller';
import { PROJECTS, ProjectsService } from './projects.service';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'Date invalide (AAAA-MM-JJ)' });
const amount = z.coerce.number().positive({ message: 'Le montant doit être positif' }).max(1e13).transform((v) => Math.round(v * 100) / 100);
const Milestone = z.object({
  label: z.string().trim().min(1, { message: 'Nommez chaque jalon' }).max(120),
  pct: z.coerce.number().positive({ message: 'Le pourcentage doit être positif' }).max(100, { message: 'Un jalon ne dépasse pas 100 %' }).transform((v) => Math.round(v * 100) / 100),
}).strict();
const Project = z.object({
  contactId: z.string().min(1, { message: 'Choisissez un client' }),
  title: z.string().trim().min(2, { message: 'Donnez un intitulé au projet' }).max(120),
  billingMode: z.enum(['fixed', 'time'], { message: 'Facturation : forfait ou régie' }),
  fixedAmount: amount.nullable().optional(),
  hourlyRate: amount.nullable().optional(),
  vatRate: z.coerce.number().refine((v) => VAT_RATES.includes(v), { message: 'Taux de TVA : 18 %, 9 % ou 0 %' }),
  budgetHours: z.coerce.number().positive().max(1e6).nullable().optional(),
  startDate: isoDate,
  endDate: isoDate.nullable().optional(),
  notes: z.string().trim().max(2000).transform((v) => v || null).nullable().optional(),
  retentionPct: z.coerce.number().positive({ message: 'Taux de retenue positif' }).max(20, { message: 'Retenue de garantie : 20 % au plus' }).nullable().optional(),
  advancePct: z.coerce.number().positive({ message: "Taux d'avance positif" }).max(50, { message: 'Avance de démarrage : 50 % au plus' }).nullable().optional(),
  receptionDate: isoDate.nullable().optional(),
  retentionReleaseDate: isoDate.nullable().optional(),
}).strict();
const Kind = z.enum(['invoice', 'purchase', 'stock', 'expense'], { message: 'Type de document inconnu' });

/** Projets et suivi du temps : forfait par jalons ou régie, heures saisies par chacun, coûts et marge. */
@ApiTags('Ventes')
@Controller('company/projects')
@RequireFeature(PROJECTS)
export class ProjectsController {
  constructor(private readonly projects: ProjectsService) {}

  @Permission('sales.read') @AllowWhenReadOnly()
  @Get()
  list(@Tenant() t: TenantInfo, @Query() query: unknown) {
    return this.projects.list(t, parse(z.object({ status: z.enum(['active', 'closed', 'all']).optional() }), query).status);
  }

  /** Projets en cours (saisie des heures, notes de frais) : tout utilisateur. */
  @Permission(null) @AllowWhenReadOnly()
  @Get('options')
  options(@Tenant() t: TenantInfo) { return this.projects.options(t); }

  // ------------------------------------------------------------------ temps passés
  @Permission(null) @AllowWhenReadOnly()
  @Get('time')
  timesheet(@Tenant() t: TenantInfo, @Query() query: unknown) {
    const f = parse(z.object({ from: isoDate, to: isoDate, scope: z.enum(['mine', 'all']).default('mine'), employeeId: z.string().optional(), projectId: z.string().optional() }), query);
    return this.projects.timesheet(t, f);
  }

  @Permission(null)
  @Post('time')
  addTime(@Tenant() t: TenantInfo, @Body() body: unknown) {
    return this.projects.addTime(t, parse(z.object({
      projectId: z.string().min(1, { message: 'Choisissez un projet' }),
      employeeId: z.string().uuid({ message: 'Employé introuvable' }).nullable().optional(),
      date: isoDate,
      hours: z.coerce.number().positive({ message: 'Indiquez un nombre d’heures' }).max(24, { message: '24 heures au plus' }).transform((v) => Math.round(v * 100) / 100),
      note: z.string().trim().max(300).transform((v) => v || null).nullable().optional(),
      billable: z.boolean().optional(),
    }).strict(), body));
  }

  @Permission(null)
  @Delete('time/:entryId')
  deleteTime(@Tenant() t: TenantInfo, @Param('entryId') entryId: string) { return this.projects.deleteTime(t, entryId); }

  // ------------------------------------------------------------------ coûts horaires
  @Permission('sales.validate') @AllowWhenReadOnly()
  @Get('cost-rates')
  costRates(@Tenant() t: TenantInfo) { return this.projects.costRates(t); }

  @Permission('sales.validate')
  @Put('cost-rates/:employeeId')
  setCostRate(@Tenant() t: TenantInfo, @Param('employeeId') employeeId: string, @Body() body: unknown) {
    const { hourlyCost } = parse(z.object({ hourlyCost: z.coerce.number().min(0, { message: 'Le coût ne peut pas être négatif' }).max(1e9).transform((v) => Math.round(v * 100) / 100).nullable() }).strict(), body);
    return this.projects.setCostRate(t, employeeId, hourlyCost);
  }

  // ------------------------------------------------------------------ projets
  @Permission('sales.read') @AllowWhenReadOnly()
  @Get(':id')
  get(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.projects.get(t, id); }

  @Permission('sales.create')
  @Post()
  create(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const input = parse(Project.extend({ milestones: z.array(Milestone).max(30).optional() })
      .refine((p) => !p.endDate || p.endDate >= p.startDate, { message: 'La fin du projet précède son début', path: ['endDate'] }), body);
    return this.projects.create(t, input);
  }

  @Permission('sales.update')
  @Patch(':id')
  update(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) { return this.projects.update(t, id, parse(Project.partial(), body)); }

  @Permission('sales.update') @HttpCode(200)
  @Post(':id/close')
  close(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.projects.setStatus(t, id, 'closed'); }

  @Permission('sales.update') @HttpCode(200)
  @Post(':id/reopen')
  reopen(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.projects.setStatus(t, id, 'active'); }

  @Permission('sales.cancel')
  @Delete(':id')
  remove(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.projects.remove(t, id); }

  @Permission('sales.update')
  @Put(':id/milestones')
  milestones(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    return this.projects.setMilestones(t, id, parse(z.object({ milestones: z.array(Milestone).max(30) }).strict(), body).milestones);
  }

  @Permission('sales.create') @HttpCode(200)
  @Post(':id/milestones/:milestoneId/invoice')
  invoiceMilestone(@Tenant() t: TenantInfo, @Param('id') id: string, @Param('milestoneId') milestoneId: string) { return this.projects.invoiceMilestone(t, id, milestoneId); }

  @Permission('sales.create') @HttpCode(200)
  @Post(':id/advance-invoice')
  invoiceAdvance(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.projects.invoiceAdvance(t, id); }

  /** Libération de la retenue de garantie : elle devient exigible et passe en comptabilité de 411700 à 411000. */
  @Permission('sales.validate') @HttpCode(200)
  @Post(':id/release-retention')
  releaseRetention(@Tenant() t: TenantInfo, @Param('id') id: string) { return this.projects.releaseRetention(t, id); }

  @Permission('sales.create') @HttpCode(200)
  @Post(':id/invoice-time')
  invoiceTime(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    return this.projects.invoiceTime(t, id, parse(z.object({ through: isoDate.optional() }).strict(), body ?? {}).through);
  }

  @Permission('sales.update') @AllowWhenReadOnly()
  @Get(':id/attachable')
  attachable(@Tenant() t: TenantInfo, @Param('id') id: string, @Query() query: unknown) {
    return this.projects.attachable(t, id, parse(z.object({ kind: Kind }), query).kind);
  }

  @Permission('sales.update') @HttpCode(200)
  @Post(':id/attach')
  attach(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ kind: Kind, documentId: z.string() }).strict(), body);
    return this.projects.attach(t, id, b.kind, b.documentId, true);
  }

  @Permission('sales.update') @HttpCode(200)
  @Post(':id/detach')
  detach(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ kind: Kind, documentId: z.string() }).strict(), body);
    return this.projects.attach(t, id, b.kind, b.documentId, false);
  }
}
