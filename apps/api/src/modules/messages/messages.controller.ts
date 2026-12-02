import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Post, Put, Query, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors';
import { RequireFeature } from '../../common/features';
import { isUuid } from '../../common/ids';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import { AuditService } from '../audit/audit.service';

const FEATURE = 'internal_messages';
export const MAX_ATTACHMENT = 5 * 1024 * 1024;
export const ATTACHMENT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
const today = () => new Date().toISOString().slice(0, 10);

type Emp = { id: string; first_name: string; last_name: string; job_title: string | null; manager_id: string | null; user_id: string | null; end_date: string | null };
const EMP_COLS = ['id', 'first_name', 'last_name', 'job_title', 'manager_id', 'user_id', 'end_date'] as const;
const active = (e: { end_date: string | null }) => !e.end_date || e.end_date >= today();
const name = (e: { first_name: string; last_name: string }) => `${e.first_name} ${e.last_name}`;

/** Le contenu du fichier correspond-il au type annoncé ? (signature des premiers octets) */
function sniff(mime: string, b: Buffer) {
  if (mime === 'image/jpeg') return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (mime === 'image/png') return b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (mime === 'image/webp') return b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP';
  if (mime === 'application/pdf') return b.subarray(0, 5).toString('latin1') === '%PDF-';
  return false;
}

/** Fichier envoyé tel quel (corps binaire, type dans l'en-tête Content-Type, nom dans l'adresse). */
function parseFile(contentType: string | undefined, body: unknown, fileName: unknown) {
  const mime = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (!ATTACHMENT_TYPES.includes(mime) || !Buffer.isBuffer(body)) throw badRequest('Pièce jointe non reconnue : photo JPEG, PNG, WebP ou fichier PDF.', undefined, 'invalid_attachment');
  if (!body.length) throw badRequest('Le fichier est vide.', undefined, 'invalid_attachment');
  if (body.length > MAX_ATTACHMENT) throw badRequest('Pièce jointe trop lourde (5 Mo au plus).', undefined, 'attachment_too_large');
  if (!sniff(mime, body)) throw badRequest("Le contenu du fichier ne correspond pas à son type.", undefined, 'invalid_attachment');
  const n = String(fileName ?? '').replace(/[\u0000-\u001f/\\]/g, '').trim().slice(0, 160) || (mime === 'application/pdf' ? 'document.pdf' : 'photo');
  return { mime, data: body, file_name: n, size: body.length };
}

const MessageSchema = z.object({ body: z.string().trim().min(1, { message: 'Écrivez votre message' }).max(4000, { message: 'Message trop long (4 000 caractères au plus)' }) }).strict();
const AnnouncementSchema = z.object({
  title: z.string().trim().min(1, { message: 'Indiquez le titre' }).max(160),
  body: z.string().trim().min(1, { message: "Écrivez le texte de l'annonce" }).max(8000),
}).strict();

/**
 * Messagerie interne : conversations privées entre un employé et son responsable direct, annonces d'un responsable
 * à toute sa branche, pièces jointes. On n'y accède qu'au travers de sa propre fiche employé (employee.user_id) :
 * ni le propriétaire ni les RH ne lisent les conversations des autres.
 */
@ApiTags('Messagerie')
@Controller('company/messages')
export class MessagesController {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  /** Fiche employé de l'utilisateur connecté (null : compte non rattaché ou employé sorti). */
  private async self(trx: TenantTrx, t: TenantInfo): Promise<Emp | null> {
    const e = await trx.selectFrom('employee').select(EMP_COLS).where('user_id', '=', t.ctx.userId).executeTakeFirst();
    return e && active(e) ? e : null;
  }
  private async requireSelf(trx: TenantTrx, t: TenantInfo) {
    const me = await this.self(trx, t);
    if (!me) throw forbidden("Votre compte n'est rattaché à aucune fiche employé active : demandez aux RH de vous donner accès à votre espace.", 'no_employee');
    return me;
  }

  /** Interlocuteurs : mon responsable direct et les membres actifs de mon équipe directe. */
  private async partners(trx: TenantTrx, me: Emp) {
    const manager = me.manager_id ? await trx.selectFrom('employee').select(EMP_COLS).where('id', '=', me.manager_id).executeTakeFirst() : undefined;
    const team = (await trx.selectFrom('employee').select(EMP_COLS).where('manager_id', '=', me.id).orderBy('first_name').orderBy('last_name').execute()).filter(active);
    return { manager: manager && active(manager) ? manager : null, team };
  }

  /** Paire (employé, responsable) avec un interlocuteur, si la relation hiérarchique existe aujourd'hui. */
  private async pair(trx: TenantTrx, me: Emp, partnerId: string) {
    if (!isUuid(partnerId)) throw notFound('Interlocuteur');
    const p = await trx.selectFrom('employee').select(EMP_COLS).where('id', '=', partnerId).executeTakeFirst();
    if (!p || !active(p)) throw notFound('Interlocuteur');
    if (p.id === me.manager_id) return { partner: p, employeeId: me.id, managerId: p.id };
    if (p.manager_id === me.id) return { partner: p, employeeId: p.id, managerId: me.id };
    throw forbidden('Vous échangez seulement avec votre responsable direct et les membres de votre équipe.', 'not_in_hierarchy');
  }

  /** Conversations et non-lus pour une liste d'interlocuteurs. */
  private async threads(trx: TenantTrx, me: Emp, pairs: { partner: Emp; employeeId: string; managerId: string }[]) {
    const convs = pairs.length ? await trx.selectFrom('conversation').select(['id', 'employee_id', 'manager_employee_id', 'last_message_at'])
      .where((eb) => eb.or(pairs.map((p) => eb.and([eb('employee_id', '=', p.employeeId), eb('manager_employee_id', '=', p.managerId)])))).execute() : [];
    const ids = convs.map((c) => c.id);
    const unread = ids.length ? await trx.selectFrom('conversation_message as m')
      .leftJoin('conversation_read as r', (j) => j.onRef('r.conversation_id', '=', 'm.conversation_id').on('r.employee_id', '=', me.id))
      .select(['m.conversation_id', sql<number>`count(*)::int`.as('n')])
      .where('m.conversation_id', 'in', ids).where('m.sender_employee_id', '<>', me.id)
      .where((eb) => eb.or([eb('r.last_read_at', 'is', null), eb('m.created_at', '>', eb.ref('r.last_read_at'))]))
      .groupBy('m.conversation_id').execute() : [];
    const last = ids.length ? await trx.selectFrom('conversation_message as m').distinctOn('m.conversation_id')
      .select(['m.conversation_id', 'm.body', 'm.sender_employee_id', 'm.created_at']).where('m.conversation_id', 'in', ids)
      .orderBy('m.conversation_id').orderBy('m.created_at', 'desc').execute() : [];
    return pairs.map((p) => {
      const c = convs.find((x) => x.employee_id === p.employeeId && x.manager_employee_id === p.managerId);
      const l = c && last.find((x) => x.conversation_id === c.id);
      return {
        employeeId: p.partner.id, name: name(p.partner), jobTitle: p.partner.job_title, linked: !!p.partner.user_id, isManager: p.managerId === p.partner.id,
        unread: (c && unread.find((u) => u.conversation_id === c.id)?.n) ?? 0, lastMessageAt: c?.last_message_at ?? null,
        lastMessage: l ? { body: l.body.slice(0, 120), mine: l.sender_employee_id === me.id } : null,
      };
    });
  }

  private async unreadAnnouncements(trx: TenantTrx, me: Emp) {
    const r = await trx.selectFrom('announcement_recipient as r').innerJoin('announcement as a', (j) => j.onRef('a.id', '=', 'r.announcement_id').onRef('a.company_id', '=', 'r.company_id'))
      .select(sql<number>`count(*)::int`.as('n')).where('r.employee_id', '=', me.id).where('r.read_at', 'is', null).where('a.archived_at', 'is', null).executeTakeFirstOrThrow();
    return r.n;
  }

  /** Branche d'un responsable : son équipe directe et, de proche en proche, les équipes de ses subordonnés (employés actifs). */
  private async branch(trx: TenantTrx, managerId: string) {
    const r = await sql<{ id: string }>`
      WITH RECURSIVE b AS (
        SELECT id FROM employee WHERE manager_id = ${managerId}
        UNION SELECT e.id FROM employee e JOIN b ON e.manager_id = b.id
      )
      SELECT e.id FROM b JOIN employee e ON e.id = b.id
       WHERE e.id <> ${managerId} AND (e.end_date IS NULL OR e.end_date >= current_date)`.execute(trx);
    return r.rows.map((x) => x.id);
  }

  private async attachmentsOf(trx: TenantTrx, col: 'message_id' | 'announcement_id', ids: string[]) {
    if (!ids.length) return [];
    return trx.selectFrom('message_attachment').select(['id', 'message_id', 'announcement_id', 'file_name', 'mime', 'size']).where(col, 'in', ids).orderBy('created_at').execute();
  }
  private presentAttachment(a: { id: string; file_name: string; mime: string; size: number }) {
    return { id: a.id, name: a.file_name, mime: a.mime, size: a.size, url: `/company/messages/attachments/${a.id}` };
  }

  // ------------------------------------------------------------------ vue d'ensemble et non-lus

  @Permission('messages.self') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get()
  overview(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const me = await this.self(trx, t);
      if (!me) return { me: null, manager: null, team: [], branchSize: 0, unread: { messages: 0, announcements: 0, total: 0 } };
      const { manager, team } = await this.partners(trx, me);
      const pairs = [...(manager ? [{ partner: manager, employeeId: me.id, managerId: manager.id }] : []), ...team.map((p) => ({ partner: p, employeeId: p.id, managerId: me.id }))];
      const threads = await this.threads(trx, me, pairs);
      const messages = threads.reduce((s, x) => s + x.unread, 0);
      const announcements = await this.unreadAnnouncements(trx, me);
      return {
        me: { employeeId: me.id, name: name(me), jobTitle: me.job_title },
        manager: manager ? threads[0] : null, team: manager ? threads.slice(1) : threads,
        branchSize: team.length ? (await this.branch(trx, me.id)).length : 0,
        unread: { messages, announcements, total: messages + announcements },
      };
    });
  }

  /** Pastille de la barre du haut : appelée régulièrement, elle ne lève pas d'erreur pour un compte sans fiche. */
  @Permission('messages.self') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get('unread')
  unread(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const me = await this.self(trx, t);
      if (!me) return { messages: 0, announcements: 0, total: 0 };
      const { manager, team } = await this.partners(trx, me);
      const pairs = [...(manager ? [{ partner: manager, employeeId: me.id, managerId: manager.id }] : []), ...team.map((p) => ({ partner: p, employeeId: p.id, managerId: me.id }))];
      const messages = (await this.threads(trx, me, pairs)).reduce((s, x) => s + x.unread, 0);
      const announcements = await this.unreadAnnouncements(trx, me);
      return { messages, announcements, total: messages + announcements };
    });
  }

  // ------------------------------------------------------------------ conversations

  /** Fil avec un interlocuteur (200 derniers messages) ; l'ouvrir le marque comme lu. */
  @Permission('messages.self') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get('with/:employeeId')
  thread(@Tenant() t: TenantInfo, @Param('employeeId') employeeId: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const me = await this.requireSelf(trx, t);
      const p = await this.pair(trx, me, employeeId);
      const c = await trx.selectFrom('conversation').select('id').where('employee_id', '=', p.employeeId).where('manager_employee_id', '=', p.managerId).executeTakeFirst();
      const partner = { employeeId: p.partner.id, name: name(p.partner), jobTitle: p.partner.job_title, linked: !!p.partner.user_id, isManager: p.managerId === p.partner.id };
      if (!c) return { partner, messages: [] };
      const rows = (await trx.selectFrom('conversation_message').select(['id', 'sender_employee_id', 'body', 'created_at'])
        .where('conversation_id', '=', c.id).orderBy('created_at', 'desc').limit(200).execute()).reverse();
      const files = await this.attachmentsOf(trx, 'message_id', rows.map((r) => r.id));
      // Ce que l'interlocuteur a lu : « vu » sur mes messages.
      const seen = await trx.selectFrom('conversation_read').select('last_read_at').where('conversation_id', '=', c.id).where('employee_id', '=', p.partner.id).executeTakeFirst();
      await trx.insertInto('conversation_read').values({ company_id: t.companyId, conversation_id: c.id, employee_id: me.id, last_read_at: new Date() })
        .onConflict((oc) => oc.columns(['company_id', 'conversation_id', 'employee_id']).doUpdateSet({ last_read_at: new Date() })).execute();
      return {
        partner, partnerReadAt: seen?.last_read_at ?? null,
        messages: rows.map((r) => ({ id: r.id, mine: r.sender_employee_id === me.id, body: r.body, createdAt: r.created_at,
          attachments: files.filter((f) => f.message_id === r.id).map((f) => this.presentAttachment(f)) })),
      };
    });
  }

  private async post(trx: TenantTrx, t: TenantInfo, employeeId: string, body: string) {
    const me = await this.requireSelf(trx, t);
    const p = await this.pair(trx, me, employeeId);
    const now = new Date();
    const c = await trx.insertInto('conversation').values({ company_id: t.companyId, employee_id: p.employeeId, manager_employee_id: p.managerId, last_message_at: now })
      .onConflict((oc) => oc.columns(['company_id', 'employee_id', 'manager_employee_id']).doUpdateSet({ last_message_at: now })).returning('id').executeTakeFirstOrThrow();
    const m = await trx.insertInto('conversation_message').values({ company_id: t.companyId, conversation_id: c.id, sender_employee_id: me.id, sender_user_id: t.ctx.userId, body })
      .returning(['id', 'created_at']).executeTakeFirstOrThrow();
    // Écrire, c'est avoir lu ce qui précède.
    await trx.insertInto('conversation_read').values({ company_id: t.companyId, conversation_id: c.id, employee_id: me.id, last_read_at: now })
      .onConflict((oc) => oc.columns(['company_id', 'conversation_id', 'employee_id']).doUpdateSet({ last_read_at: now })).execute();
    return m;
  }

  @Permission('messages.self') @RequireFeature(FEATURE)
  @Post('with/:employeeId')
  send(@Tenant() t: TenantInfo, @Param('employeeId') employeeId: string, @Body() body: unknown) {
    const input = parse(MessageSchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      const m = await this.post(trx, t, employeeId, input.body);
      return { id: m.id, createdAt: m.created_at };
    });
  }

  /** Envoi d'une pièce jointe : un message porteur du fichier (et d'une légende facultative). */
  @Permission('messages.self') @RequireFeature(FEATURE)
  @Post('with/:employeeId/files')
  sendFile(@Tenant() t: TenantInfo, @Param('employeeId') employeeId: string, @Headers('content-type') type: string, @Body() body: unknown, @Query() query: unknown) {
    const q = parse(z.object({ name: z.string().max(400).optional(), caption: z.string().trim().max(4000).optional() }), query);
    const file = parseFile(type, body, q.name);
    return this.db.tenant(t.ctx, async (trx) => {
      const m = await this.post(trx, t, employeeId, q.caption ?? '');
      const a = await trx.insertInto('message_attachment').values({ company_id: t.companyId, message_id: m.id, announcement_id: null, ...file }).returning('id').executeTakeFirstOrThrow();
      return { id: m.id, attachmentId: a.id, createdAt: m.created_at };
    });
  }

  // ------------------------------------------------------------------ annonces

  /** Annonces reçues (de mes responsables successifs) et, pour un responsable, celles qu'il a publiées avec le suivi des lectures. */
  @Permission('messages.self') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get('announcements')
  announcements(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const me = await this.self(trx, t);
      if (!me) return { received: [], sent: [], canPublish: false };
      const received = await trx.selectFrom('announcement_recipient as r')
        .innerJoin('announcement as a', (j) => j.onRef('a.id', '=', 'r.announcement_id').onRef('a.company_id', '=', 'r.company_id'))
        .innerJoin('employee as e', 'e.id', 'a.author_employee_id')
        .select(['a.id', 'a.title', 'a.body', 'a.created_at', 'r.read_at', 'e.first_name', 'e.last_name', 'e.job_title'])
        .where('r.employee_id', '=', me.id).where('a.archived_at', 'is', null).orderBy('a.created_at', 'desc').limit(100).execute();
      const sent = await trx.selectFrom('announcement as a')
        .select(['a.id', 'a.title', 'a.body', 'a.created_at',
          sql<number>`(SELECT count(*)::int FROM announcement_recipient r WHERE r.announcement_id = a.id)`.as('recipients'),
          sql<number>`(SELECT count(*)::int FROM announcement_recipient r WHERE r.announcement_id = a.id AND r.read_at IS NOT NULL)`.as('reads')])
        .where('a.author_employee_id', '=', me.id).where('a.archived_at', 'is', null).orderBy('a.created_at', 'desc').limit(100).execute();
      const files = await this.attachmentsOf(trx, 'announcement_id', [...received.map((a) => a.id), ...sent.map((a) => a.id)]);
      const att = (id: string) => files.filter((f) => f.announcement_id === id).map((f) => this.presentAttachment(f));
      const hasTeam = !!(await trx.selectFrom('employee').select('id').where('manager_id', '=', me.id).limit(1).executeTakeFirst());
      return {
        canPublish: hasTeam,
        received: received.map((a) => ({ id: a.id, title: a.title, body: a.body, createdAt: a.created_at, readAt: a.read_at, author: { name: name(a), jobTitle: a.job_title }, attachments: att(a.id) })),
        sent: sent.map((a) => ({ id: a.id, title: a.title, body: a.body, createdAt: a.created_at, recipients: a.recipients, reads: a.reads, attachments: att(a.id) })),
      };
    });
  }

  @Permission('messages.self') @RequireFeature(FEATURE)
  @Post('announcements')
  publish(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const input = parse(AnnouncementSchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      const me = await this.requireSelf(trx, t);
      const ids = await this.branch(trx, me.id);
      if (!ids.length) throw conflict("Personne n'est rattaché à votre équipe : une annonce s'adresse aux employés dont vous êtes le responsable.", 'no_team');
      const a = await trx.insertInto('announcement').values({ company_id: t.companyId, author_employee_id: me.id, author_user_id: t.ctx.userId, title: input.title, body: input.body })
        .returning('id').executeTakeFirstOrThrow();
      await trx.insertInto('announcement_recipient').values(ids.map((employee_id) => ({ company_id: t.companyId, announcement_id: a.id, employee_id }))).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'announcement.published', entityType: 'announcement', entityId: a.id, data: { title: input.title, recipients: ids.length } });
      return { id: a.id, recipients: ids.length };
    });
  }

  private async ownAnnouncement(trx: TenantTrx, t: TenantInfo, id: string) {
    if (!isUuid(id)) throw notFound('Annonce');
    const me = await this.requireSelf(trx, t);
    const a = await trx.selectFrom('announcement').select(['id', 'title', 'author_employee_id', 'archived_at']).where('id', '=', id).executeTakeFirst();
    if (!a || a.archived_at) throw notFound('Annonce');
    if (a.author_employee_id !== me.id) throw forbidden("Seul l'auteur de l'annonce peut la modifier.", 'not_author');
    return a;
  }

  @Permission('messages.self') @RequireFeature(FEATURE)
  @Post('announcements/:id/files')
  announcementFile(@Tenant() t: TenantInfo, @Param('id') id: string, @Headers('content-type') type: string, @Body() body: unknown, @Query() query: unknown) {
    const q = parse(z.object({ name: z.string().max(400).optional() }), query);
    const file = parseFile(type, body, q.name);
    return this.db.tenant(t.ctx, async (trx) => {
      const a = await this.ownAnnouncement(trx, t, id);
      const n = await trx.selectFrom('message_attachment').select(sql<number>`count(*)::int`.as('n')).where('announcement_id', '=', a.id).executeTakeFirstOrThrow();
      if (n.n >= 5) throw conflict('Une annonce porte 5 pièces jointes au plus.', 'too_many_attachments');
      const r = await trx.insertInto('message_attachment').values({ company_id: t.companyId, message_id: null, announcement_id: a.id, ...file }).returning('id').executeTakeFirstOrThrow();
      return { id: r.id };
    });
  }

  @Permission('messages.self') @RequireFeature(FEATURE) @HttpCode(200) @AllowWhenReadOnly()
  @Post('announcements/:id/read')
  markRead(@Tenant() t: TenantInfo, @Param('id') id: string) {
    if (!isUuid(id)) throw notFound('Annonce');
    return this.db.tenant(t.ctx, async (trx) => {
      const me = await this.requireSelf(trx, t);
      const r = await trx.updateTable('announcement_recipient').set({ read_at: new Date() })
        .where('announcement_id', '=', id).where('employee_id', '=', me.id).where('read_at', 'is', null).executeTakeFirst();
      if (!r.numUpdatedRows && !(await trx.selectFrom('announcement_recipient').select('employee_id').where('announcement_id', '=', id).where('employee_id', '=', me.id).executeTakeFirst())) throw notFound('Annonce');
      return { ok: true };
    });
  }

  /** Retrait d'une annonce par son auteur : elle disparaît pour tous les destinataires. */
  @Permission('messages.self') @RequireFeature(FEATURE)
  @Delete('announcements/:id')
  archive(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const a = await this.ownAnnouncement(trx, t, id);
      await trx.updateTable('announcement').set({ archived_at: new Date() }).where('id', '=', a.id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'announcement.archived', entityType: 'announcement', entityId: a.id, data: { title: a.title } });
      return { ok: true };
    });
  }

  // ------------------------------------------------------------------ pièces jointes

  /** Fichier d'un message (participants du fil) ou d'une annonce (auteur et destinataires). */
  @Permission('messages.self') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get('attachments/:id')
  async attachment(@Tenant() t: TenantInfo, @Param('id') id: string, @Res() res: Response) {
    if (!isUuid(id)) throw notFound('Pièce jointe');
    const f = await this.db.tenant(t.ctx, async (trx) => {
      const me = await this.requireSelf(trx, t);
      const a = await trx.selectFrom('message_attachment').selectAll().where('id', '=', id).executeTakeFirst();
      if (!a) throw notFound('Pièce jointe');
      let allowed = false;
      if (a.message_id) {
        const c = await trx.selectFrom('conversation_message as m').innerJoin('conversation as c', (j) => j.onRef('c.id', '=', 'm.conversation_id').onRef('c.company_id', '=', 'm.company_id'))
          .select(['c.employee_id', 'c.manager_employee_id']).where('m.id', '=', a.message_id).executeTakeFirst();
        allowed = !!c && (c.employee_id === me.id || c.manager_employee_id === me.id);
      } else if (a.announcement_id) {
        const an = await trx.selectFrom('announcement').select(['author_employee_id', 'archived_at']).where('id', '=', a.announcement_id).executeTakeFirst();
        allowed = !!an && !an.archived_at && (an.author_employee_id === me.id
          || !!(await trx.selectFrom('announcement_recipient').select('employee_id').where('announcement_id', '=', a.announcement_id).where('employee_id', '=', me.id).executeTakeFirst()));
      }
      if (!allowed) throw notFound('Pièce jointe');
      return a;
    });
    res.setHeader('Content-Type', f.mime);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(f.file_name)}`);
    res.send(f.data);
  }

  // ------------------------------------------------------------------ hiérarchie (RH)

  /** Organigramme : responsable direct de chaque employé actif. */
  @Permission('employees.read') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get('hierarchy')
  hierarchy(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const rows = (await trx.selectFrom('employee').select([...EMP_COLS, 'number', 'department']).orderBy('first_name').orderBy('last_name').execute()).filter(active);
      return rows.map((e) => ({ id: e.id, number: e.number, name: name(e), jobTitle: e.job_title, department: e.department, managerId: e.manager_id, linked: !!e.user_id }));
    });
  }

  /** Choix du responsable direct d'un employé ; une boucle (A responsable de B, B de A) est refusée. */
  @Permission('employees.update') @RequireFeature(FEATURE) @HttpCode(200)
  @Put('hierarchy/:employeeId')
  setManager(@Tenant() t: TenantInfo, @Param('employeeId') employeeId: string, @Body() body: unknown) {
    if (!isUuid(employeeId)) throw notFound('Employé');
    const { managerId } = parse(z.object({ managerId: z.string().uuid({ message: 'Responsable introuvable' }).nullable() }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      const e = await trx.selectFrom('employee').select(['id', 'number', 'manager_id']).where('id', '=', employeeId).forUpdate().executeTakeFirst();
      if (!e) throw notFound('Employé');
      if (managerId) {
        if (managerId === e.id) throw badRequest('Un employé ne peut pas être son propre responsable.', undefined, 'self_manager');
        const m = await trx.selectFrom('employee').select(EMP_COLS).where('id', '=', managerId).executeTakeFirst();
        if (!m || !active(m)) throw badRequest('Responsable introuvable ou sorti des effectifs.', undefined, 'unknown_manager');
        // Remonte la chaîne du nouveau responsable : elle ne doit pas repasser par l'employé.
        let cur: string | null = m.manager_id;
        for (let i = 0; cur && i < 200; i++) {
          if (cur === e.id) throw badRequest('Ce choix créerait une boucle : ce responsable dépend déjà de cet employé.', undefined, 'hierarchy_cycle');
          cur = (await trx.selectFrom('employee').select('manager_id').where('id', '=', cur).executeTakeFirst())?.manager_id ?? null;
        }
      }
      await trx.updateTable('employee').set({ manager_id: managerId }).where('id', '=', e.id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'employee.manager_set', entityType: 'employee', entityId: e.id, data: { number: e.number, from: e.manager_id, to: managerId } });
      return { ok: true };
    });
  }
}
