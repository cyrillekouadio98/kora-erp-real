import { Body, Controller, Delete, Get, Headers, Param, Post, Query, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { conflict, notFound } from '../../common/errors';
import { RequireFeature } from '../../common/features';
import { parseFile } from '../../common/files';
import { isUuid } from '../../common/ids';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import { AuditService } from '../audit/audit.service';

const FEATURE = 'entry_attachments';
const MAX_PER_ENTRY = 10;

/**
 * Pièces justificatives des écritures : photo ou PDF joint à une écriture, brouillon ou validée. La pièce ne modifie pas
 * l'écriture. Elle se retire tant que la période n'est pas clôturée ; après, elle reste archivée avec l'écriture.
 */
@ApiTags('Comptabilité')
@Controller('company/accounting')
@RequireFeature(FEATURE)
export class AttachmentsController {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  private present(a: { id: string; file_name: string; mime: string; size: number; created_at: Date; uploader?: string | null }) {
    return { id: a.id, name: a.file_name, mime: a.mime, size: a.size, createdAt: a.created_at, uploadedBy: a.uploader ?? null, url: `/company/accounting/attachments/${a.id}` };
  }

  private async entry(trx: TenantTrx, id: string) {
    if (!isUuid(id)) throw notFound('Écriture');
    const e = await trx.selectFrom('journal_entry').select(['id', 'number', 'label', 'date', 'status']).where('id', '=', id).executeTakeFirst();
    if (!e) throw notFound('Écriture');
    return e;
  }

  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get('entries/:id/attachments')
  list(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      await this.entry(trx, id);
      const rows = await trx.selectFrom('journal_attachment as a').leftJoin('user_account as u', 'u.id', 'a.uploaded_by')
        .select(['a.id', 'a.file_name', 'a.mime', 'a.size', 'a.created_at', 'u.full_name as uploader']).where('a.entry_id', '=', id).orderBy('a.created_at').execute();
      return rows.map((r) => this.present(r));
    });
  }

  /** Ajout d'une pièce : corps binaire (JPEG, PNG, WebP ou PDF, 5 Mo au plus), nom du fichier dans l'adresse. */
  @Permission('accounting.create')
  @Post('entries/:id/attachments')
  add(@Tenant() t: TenantInfo, @Param('id') id: string, @Headers('content-type') type: string, @Body() body: unknown, @Query() query: unknown) {
    const q = parse(z.object({ name: z.string().max(400).optional() }), query);
    const file = parseFile(type, body, q.name);
    return this.db.tenant(t.ctx, async (trx) => {
      const e = await this.entry(trx, id);
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`journal_attachment:${t.companyId}:${id}`}))`.execute(trx);
      const n = await trx.selectFrom('journal_attachment').select(sql<number>`count(*)::int`.as('n')).where('entry_id', '=', id).executeTakeFirstOrThrow();
      if (n.n >= MAX_PER_ENTRY) throw conflict(`Une écriture porte ${MAX_PER_ENTRY} pièces justificatives au plus.`, 'too_many_attachments');
      const a = await trx.insertInto('journal_attachment').values({ company_id: t.companyId, entry_id: id, ...file, uploaded_by: t.ctx.userId })
        .returning(['id', 'file_name', 'mime', 'size', 'created_at']).executeTakeFirstOrThrow();
      await this.audit.tenant(trx, t.ctx, { action: 'accounting.attachment_added', entityType: 'journal_entry', entityId: id, data: { number: e.number, file: a.file_name, size: a.size } });
      return this.present(a);
    });
  }

  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get('attachments/:id')
  async file(@Tenant() t: TenantInfo, @Param('id') id: string, @Query('download') download: string | undefined, @Res() res: Response) {
    if (!isUuid(id)) throw notFound('Pièce justificative');
    const f = await this.db.tenant(t.ctx, (trx) => trx.selectFrom('journal_attachment').select(['file_name', 'mime', 'data']).where('id', '=', id).executeTakeFirst());
    if (!f) throw notFound('Pièce justificative');
    res.setHeader('Content-Type', f.mime);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(f.file_name)}`);
    res.send(f.data);
  }

  /** Retrait d'une pièce, sauf si l'écriture est validée dans une période clôturée. */
  @Permission('accounting.update')
  @Delete('attachments/:id')
  remove(@Tenant() t: TenantInfo, @Param('id') id: string) {
    if (!isUuid(id)) throw notFound('Pièce justificative');
    return this.db.tenant(t.ctx, async (trx) => {
      const a = await trx.selectFrom('journal_attachment').select(['id', 'entry_id', 'file_name']).where('id', '=', id).executeTakeFirst();
      if (!a) throw notFound('Pièce justificative');
      const e = await this.entry(trx, a.entry_id);
      const c = await trx.selectFrom('company').select('accounting_locked_until').where('id', '=', t.companyId).executeTakeFirstOrThrow();
      if (e.status === 'posted' && c.accounting_locked_until && e.date <= c.accounting_locked_until) {
        throw conflict(`L'écriture ${e.number} appartient à une période clôturée : ses pièces justificatives sont archivées et ne se retirent plus.`, 'period_locked');
      }
      await trx.deleteFrom('journal_attachment').where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'accounting.attachment_removed', entityType: 'journal_entry', entityId: a.entry_id, data: { number: e.number, file: a.file_name } });
      return { ok: true };
    });
  }
}
