import { Controller, Get, Query, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { RequireFeature } from '../../common/features';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { DatabaseService } from '../../db/database.service';
import { AuditService } from '../audit/audit.service';
import { isoDate } from '../sales/sales.controller';
import { SAGE_COLUMNS, SageLine, sageCsv, sagePnm, toCp1252 } from './sage-export';

const Query_ = z.object({
  from: isoDate, to: isoDate, format: z.enum(['csv', 'pnm']).default('csv'),
  withOpening: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
}).refine((q) => q.from <= q.to, { message: 'La date de début doit précéder la date de fin.' });

/** Export des écritures validées vers Sage 100 Comptabilité : format paramétrable (« ; ») ou format Sage (.PNM). */
@ApiTags('Comptabilité')
@Controller('company/accounting/sage-export')
@RequireFeature('sage_export')
export class SageExportController {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  /** Colonnes du format paramétrable, pour configurer le modèle d'import dans Sage. */
  @Permission('accounting.export') @AllowWhenReadOnly()
  @Get('columns')
  columns() { return SAGE_COLUMNS; }

  @Permission('accounting.export') @AllowWhenReadOnly()
  @Get()
  async export(@Tenant() t: TenantInfo, @Query() query: unknown, @Res() res: Response) {
    const q = parse(Query_, query);
    const { lines, company } = await this.db.tenant(t.ctx, async (trx) => {
      const rows = await trx.selectFrom('journal_line as l')
        .innerJoin('journal_entry as e', (j) => j.onRef('e.id', '=', 'l.entry_id').onRef('e.company_id', '=', 'l.company_id'))
        .leftJoin('contact as c', (j) => j.onRef('c.id', '=', 'l.contact_id').onRef('c.company_id', '=', 'l.company_id'))
        .where('e.status', '=', 'posted').where('e.date', '>=', q.from).where('e.date', '<=', q.to)
        .$if(!q.withOpening, (x) => x.where('e.journal_code', '!=', 'AN'))
        .select(['e.journal_code as journal', 'e.date', 'e.number', 'e.reference', 'l.account_code as account', 'c.code as contactCode', 'l.label', 'l.debit', 'l.credit'])
        .orderBy('e.date').orderBy('e.journal_code').orderBy('e.number').orderBy('l.position').execute();
      const co = await trx.selectFrom('company').select('name').where('id', '=', t.companyId).executeTakeFirstOrThrow();
      await this.audit.tenant(trx, t.ctx, { action: 'accounting.exported', data: { format: `sage_${q.format}`, lines: rows.length, from: q.from, to: q.to } });
      return { company: co.name, lines: rows.map((r): SageLine => ({ ...r, debit: Number(r.debit), credit: Number(r.credit) })) };
    });
    const text = q.format === 'pnm' ? sagePnm(company, lines) : sageCsv(lines);
    const name = `sage-${q.from}-${q.to}.${q.format === 'pnm' ? 'pnm' : 'txt'}`;
    res.setHeader('Content-Type', 'text/plain; charset=windows-1252');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.send(toCp1252(text));
  }
}
