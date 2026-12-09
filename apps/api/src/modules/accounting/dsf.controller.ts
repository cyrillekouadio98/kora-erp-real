import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { conflict, notFound } from '../../common/errors';
import { RequireFeature } from '../../common/features';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { DatabaseService } from '../../db/database.service';
import { DSF_FEATURE, LiasseService } from './liasse.service';
import { MANUAL_NOTES } from './liasse-notes';

const yearSchema = z.coerce.number().int().min(2000).max(2100);
const NoteSchema = z.object({
  texts: z.record(z.string(), z.string().max(10_000)).default({}),
  rows: z.array(z.record(z.string(), z.union([z.string().max(500), z.number(), z.null()]))).max(200).default([]),
}).strict();

/**
 * Aide à la déclaration statistique et fiscale (DSF) : liasse SYSCOHADA révisé (système normal) d'un exercice civil —
 * identification, bilan, compte de résultat, tableau des flux, notes annexes, fiche de synthèse, contrôles — calculée
 * depuis les écritures validées, et ses archives figées à la clôture.
 */
@ApiTags('Comptabilité')
@Controller('company/accounting/dsf')
@RequireFeature(DSF_FEATURE)
export class DsfController {
  constructor(private readonly db: DatabaseService, private readonly liasse: LiasseService) {}

  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get()
  dsf(@Tenant() t: TenantInfo, @Query() query: unknown) {
    const { year } = parse(z.object({ year: yearSchema }), query);
    return this.db.tenant(t.ctx, (trx) => this.liasse.build(trx, t.companyId, year));
  }

  /** Notes annexes à saisir de l'exercice : définition, contenu enregistré ou proposé. */
  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get('notes')
  notes(@Tenant() t: TenantInfo, @Query() query: unknown) {
    const { year } = parse(z.object({ year: yearSchema }), query);
    return this.db.tenant(t.ctx, async (trx) => (await this.liasse.build(trx, t.companyId, year)).manualNotes);
  }

  /** Enregistre une note saisie ; elle sera reprise dans la prochaine archive de la liasse. */
  @Permission('accounting.update')
  @Put('notes/:year/:key')
  saveNote(@Tenant() t: TenantInfo, @Param('year') year: string, @Param('key') key: string, @Body() body: unknown) {
    const y = parse(yearSchema, year);
    if (!MANUAL_NOTES.some((d) => d.key === key)) throw notFound('Note annexe');
    const content = parse(NoteSchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      await this.liasse.saveManualNote(trx, t, y, key, content);
      return (await this.liasse.build(trx, t.companyId, y)).manualNotes.find((n) => n.key === key);
    });
  }

  /** Liasses archivées (toutes versions), les plus récentes d'abord. */
  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get('archives')
  archives(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, (trx) => trx.selectFrom('financial_statement_archive as a').leftJoin('user_account as u', 'u.id', 'a.generated_by')
      .select(['a.id', 'a.year', 'a.version', 'a.trigger', 'a.generated_at as generatedAt', 'u.full_name as generatedBy'])
      .orderBy('a.year', 'desc').orderBy('a.version', 'desc').execute());
  }

  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get('archives/:id')
  archive(@Tenant() t: TenantInfo, @Param('id', ParseUUIDPipe) id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const a = await trx.selectFrom('financial_statement_archive as a').leftJoin('user_account as u', 'u.id', 'a.generated_by')
        .select(['a.id', 'a.year', 'a.version', 'a.trigger', 'a.generated_at as generatedAt', 'u.full_name as generatedBy', 'a.data']).where('a.id', '=', id).executeTakeFirst();
      if (!a) throw notFound('Liasse archivée');
      return a;
    });
  }

  /** Nouvelle version figée de la liasse d'un exercice déjà clôturé (après une régularisation, ou clôture antérieure). */
  @Permission('accounting.close') @HttpCode(200)
  @Post('archives/:year')
  generate(@Tenant() t: TenantInfo, @Param('year') year: string) {
    const y = parse(yearSchema, year);
    return this.db.tenant(t.ctx, async (trx) => {
      const closed = await trx.selectFrom('fiscal_year_closing').select('year').where('year', '=', y).executeTakeFirst();
      if (!closed) throw conflict(`L'exercice ${y} n'est pas clôturé : la liasse est archivée à sa clôture.`, 'year_not_closed');
      return this.liasse.archive(trx, t, y, 'manual');
    });
  }
}
