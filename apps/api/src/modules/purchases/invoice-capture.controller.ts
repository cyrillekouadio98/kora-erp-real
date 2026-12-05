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
import { readInvoice } from './invoice-reader';

const FEATURE = 'supplier_invoice_capture';
const MAX_PER_DOCUMENT = 5;

const ReadSchema = z.object({ lines: z.array(z.array(z.string().max(500)).max(40)).max(3000) });

/**
 * Chargement des factures fournisseurs : le texte du PDF est extrait dans le navigateur et envoyé ici ligne par ligne ;
 * Kora propose le brouillon (fournisseur, numéro, dates, lignes, TVA). Le fichier lui-même reste joint au document d'achat.
 * Aucun service extérieur n'intervient.
 */
@ApiTags('Achats')
@Controller('company/purchases')
@RequireFeature(FEATURE)
export class InvoiceCaptureController {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  /** Lecture du texte de la facture : proposition de brouillon, à vérifier avant l'enregistrement. */
  @Permission('purchases.create')
  @Post('documents/read')
  read(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const input = parse(ReadSchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      const [suppliers, products, own] = await Promise.all([
        trx.selectFrom('contact').select(['id', 'name', 'code', 'tax_id as taxId']).where('kind', 'in', ['supplier', 'both']).where('archived_at', 'is', null).execute(),
        trx.selectFrom('product').select(['id', 'name', 'code']).where('archived_at', 'is', null).execute(),
        trx.selectFrom('company').select(['name', 'tax_id as taxId']).where('id', '=', t.companyId).executeTakeFirstOrThrow(),
      ]);
      const r = readInvoice(input.lines, { suppliers, products, own });
      let duplicate: { id: string; number: string | null; status: string } | null = null;
      if (r.supplier.contactId && r.supplierRef) {
        duplicate = (await trx.selectFrom('purchase_document').select(['id', 'number', 'status']).where('type', '=', 'invoice').where('contact_id', '=', r.supplier.contactId)
          .where('status', '!=', 'cancelled')
          .where((eb) => eb(eb.fn('lower', [eb.fn('trim', ['supplier_ref'])]), '=', r.supplierRef!.trim().toLowerCase())).executeTakeFirst()) ?? null;
        if (duplicate) r.warnings.unshift(`Cette facture semble déjà enregistrée${duplicate.number ? ` (${duplicate.number})` : ' (brouillon)'}.`);
      }
      return { ...r, duplicate };
    });
  }

  private present(a: { id: string; file_name: string; mime: string; size: number; created_at: Date; uploader?: string | null }) {
    return { id: a.id, name: a.file_name, mime: a.mime, size: a.size, createdAt: a.created_at, uploadedBy: a.uploader ?? null, url: `/company/purchases/attachments/${a.id}` };
  }

  private async document(trx: TenantTrx, id: string) {
    if (!isUuid(id)) throw notFound('Document');
    const d = await trx.selectFrom('purchase_document').select(['id', 'number', 'status']).where('id', '=', id).executeTakeFirst();
    if (!d) throw notFound('Document');
    return d;
  }

  @Permission('purchases.read') @AllowWhenReadOnly()
  @Get('documents/:id/attachments')
  list(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      await this.document(trx, id);
      const rows = await trx.selectFrom('purchase_attachment as a').leftJoin('user_account as u', 'u.id', 'a.uploaded_by')
        .select(['a.id', 'a.file_name', 'a.mime', 'a.size', 'a.created_at', 'u.full_name as uploader']).where('a.document_id', '=', id).orderBy('a.created_at').execute();
      return rows.map((r) => this.present(r));
    });
  }

  /** Ajout du fichier de la facture : corps binaire (PDF, JPEG, PNG ou WebP, 5 Mo au plus), nom dans l'adresse. */
  @Permission('purchases.create')
  @Post('documents/:id/attachments')
  add(@Tenant() t: TenantInfo, @Param('id') id: string, @Headers('content-type') type: string, @Body() body: unknown, @Query() query: unknown) {
    const q = parse(z.object({ name: z.string().max(400).optional() }), query);
    const file = parseFile(type, body, q.name);
    return this.db.tenant(t.ctx, async (trx) => {
      const d = await this.document(trx, id);
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`purchase_attachment:${t.companyId}:${id}`}))`.execute(trx);
      const n = await trx.selectFrom('purchase_attachment').select(sql<number>`count(*)::int`.as('n')).where('document_id', '=', id).executeTakeFirstOrThrow();
      if (n.n >= MAX_PER_DOCUMENT) throw conflict(`Un document d'achat porte ${MAX_PER_DOCUMENT} fichiers au plus.`, 'too_many_attachments');
      const a = await trx.insertInto('purchase_attachment').values({ company_id: t.companyId, document_id: id, ...file, uploaded_by: t.ctx.userId })
        .returning(['id', 'file_name', 'mime', 'size', 'created_at']).executeTakeFirstOrThrow();
      await this.audit.tenant(trx, t.ctx, { action: 'purchases.attachment_added', entityType: 'purchase_document', entityId: id, data: { number: d.number, file: a.file_name, size: a.size } });
      return this.present(a);
    });
  }

  @Permission('purchases.read') @AllowWhenReadOnly()
  @Get('attachments/:id')
  async file(@Tenant() t: TenantInfo, @Param('id') id: string, @Query('download') download: string | undefined, @Res() res: Response) {
    if (!isUuid(id)) throw notFound('Fichier');
    const f = await this.db.tenant(t.ctx, (trx) => trx.selectFrom('purchase_attachment').select(['file_name', 'mime', 'data']).where('id', '=', id).executeTakeFirst());
    if (!f) throw notFound('Fichier');
    res.setHeader('Content-Type', f.mime);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(f.file_name)}`);
    res.send(f.data);
  }

  /** Retrait d'un fichier, seulement tant que le document est en brouillon : ensuite il reste archivé avec la facture. */
  @Permission('purchases.update')
  @Delete('attachments/:id')
  remove(@Tenant() t: TenantInfo, @Param('id') id: string) {
    if (!isUuid(id)) throw notFound('Fichier');
    return this.db.tenant(t.ctx, async (trx) => {
      const a = await trx.selectFrom('purchase_attachment').select(['id', 'document_id', 'file_name']).where('id', '=', id).executeTakeFirst();
      if (!a) throw notFound('Fichier');
      const d = await this.document(trx, a.document_id);
      if (d.status !== 'draft') throw conflict(`Le document ${d.number ?? ''} est validé : son fichier reste archivé avec lui.`.replace('  ', ' '), 'document_not_draft');
      await trx.deleteFrom('purchase_attachment').where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'purchases.attachment_removed', entityType: 'purchase_document', entityId: a.document_id, data: { number: d.number, file: a.file_name } });
      return { ok: true };
    });
  }
}
