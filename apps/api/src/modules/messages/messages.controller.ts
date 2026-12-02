import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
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
import type { ConversationTable } from '../../db/schema';
import { AuditService } from '../audit/audit.service';

const FEATURE = 'internal_messages';
export const MAX_ATTACHMENT = 5 * 1024 * 1024;
export const ATTACHMENT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
const MAX_GROUP = 100;
const today = () => new Date().toISOString().slice(0, 10);

type Emp = { id: string; first_name: string; last_name: string; job_title: string | null; department: string | null; manager_id: string | null; user_id: string | null; end_date: string | null };
const EMP_COLS = ['id', 'first_name', 'last_name', 'job_title', 'department', 'manager_id', 'user_id', 'end_date'] as const;
type Conv = { id: string; kind: ConversationTable['kind']; title: string | null; scope: ConversationTable['scope']; scope_value: string | null; created_at: Date; last_message_at: Date | null; archived_at: Date | null };
const CONV_COLS = ['id', 'kind', 'title', 'scope', 'scope_value', 'created_at', 'last_message_at', 'archived_at'] as const;
const active = (e: { end_date: string | null }) => !e.end_date || e.end_date >= today();
const name = (e: { first_name: string; last_name: string }) => `${e.first_name} ${e.last_name}`;
const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();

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
  if (!sniff(mime, body)) throw badRequest('Le contenu du fichier ne correspond pas à son type.', undefined, 'invalid_attachment');
  const n = String(fileName ?? '').replace(/[\u0000-\u001f/\\]/g, '').trim().slice(0, 160) || (mime === 'application/pdf' ? 'document.pdf' : 'photo');
  return { mime, data: body, file_name: n, size: body.length };
}

const uuid = z.string().uuid({ message: 'Employé introuvable' });
const MessageSchema = z.object({ body: z.string().trim().min(1, { message: 'Écrivez votre message' }).max(4000, { message: 'Message trop long (4 000 caractères au plus)' }) }).strict();
const Title = z.string().trim().min(1, { message: 'Indiquez le nom' }).max(80);
const GroupSchema = z.object({ title: Title, memberIds: z.array(uuid).min(1, { message: 'Choisissez au moins une personne' }).max(MAX_GROUP - 1) }).strict();
const ChannelSchema = z.object({ scope: z.enum(['company', 'department']), department: z.string().trim().max(80).optional(), title: Title.optional() }).strict();
const AnnouncementSchema = z.object({
  title: z.string().trim().min(1, { message: 'Indiquez le titre' }).max(160),
  body: z.string().trim().min(1, { message: "Écrivez le texte de l'annonce" }).max(8000),
}).strict();

/**
 * Messagerie interne entre tous les employés : messages directs, groupes, canaux (toute l'entreprise, par service,
 * par équipe), annonces d'un responsable à sa branche, pièces jointes. On y accède au travers de sa propre fiche
 * employé (employee.user_id) ; seuls les membres d'une conversation la lisent, ni le propriétaire ni les RH.
 */
@ApiTags('Messagerie')
@Controller('company/messages')
export class MessagesController {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  // ------------------------------------------------------------------ outils

  /** Fiche employé de l'utilisateur connecté (null : compte non rattaché ou employé sorti). */
  private async self(trx: TenantTrx, t: TenantInfo): Promise<Emp | null> {
    const e = await trx.selectFrom('employee').select(EMP_COLS).where('user_id', '=', t.ctx.userId).executeTakeFirst();
    return e && active(e) ? e : null;
  }
  private async requireSelf(trx: TenantTrx, t: TenantInfo) {
    const me = await this.self(trx, t);
    if (!me) throw forbidden("Votre compte n'est rattaché à aucune fiche employé active : demandez aux RH d'ouvrir votre espace employé.", 'no_employee');
    return me;
  }

  /** Responsables au-dessus de moi, du plus proche au plus haut. */
  private async ancestors(trx: TenantTrx, me: Emp) {
    const out: string[] = [];
    let cur = me.manager_id;
    while (cur && !out.includes(cur) && cur !== me.id && out.length < 50) {
      out.push(cur);
      cur = (await trx.selectFrom('employee').select('manager_id').where('id', '=', cur).executeTakeFirst())?.manager_id ?? null;
    }
    return out;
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

  /** Ai-je accès à ce canal ? Calculé d'après ma fiche : arrivées, départs et mutations suivent d'eux-mêmes. */
  private eligible(c: Pick<Conv, 'scope' | 'scope_value'>, me: Emp, ancestors: string[]) {
    if (c.scope === 'company') return true;
    if (c.scope === 'department') return !!norm(me.department) && norm(me.department) === norm(c.scope_value);
    if (c.scope === 'team') return c.scope_value === me.id || ancestors.includes(c.scope_value ?? '');
    return false;
  }

  /** Canal d'équipe de chaque responsable de ma chaîne (et le mien si j'ai une équipe), créé au besoin. */
  private async ensureTeamChannels(trx: TenantTrx, t: TenantInfo, me: Emp, ancestors: string[]) {
    const hasTeam = !!(await trx.selectFrom('employee').select('id').where('manager_id', '=', me.id).limit(1).executeTakeFirst());
    const ids = [...(hasTeam ? [me.id] : []), ...ancestors];
    if (!ids.length) return;
    const existing = new Set((await trx.selectFrom('conversation').select('scope_value').where('kind', '=', 'channel').where('scope', '=', 'team')
      .where('archived_at', 'is', null).where('scope_value', 'in', ids).execute()).map((r) => r.scope_value));
    const missing = ids.filter((id) => !existing.has(id));
    if (!missing.length) return;
    const managers = await trx.selectFrom('employee').select(['id', 'first_name', 'last_name']).where('id', 'in', missing).execute();
    await trx.insertInto('conversation').values(managers.map((m) => ({ company_id: t.companyId, kind: 'channel' as const, scope: 'team' as const, scope_value: m.id, title: `Équipe de ${name(m)}` })))
      .onConflict((oc) => oc.doNothing()).execute();
  }

  /** Conversation accessible : membre actif d'un direct ou d'un groupe, ou ayant droit d'un canal. Sinon introuvable. */
  private async access(trx: TenantTrx, me: Emp, id: string): Promise<Conv & { role: 'member' | 'admin' | null }> {
    if (!isUuid(id)) throw notFound('Conversation');
    const c = await trx.selectFrom('conversation').select(CONV_COLS).where('id', '=', id).executeTakeFirst();
    if (!c || c.archived_at) throw notFound('Conversation');
    const m = await trx.selectFrom('conversation_member').select(['role', 'left_at']).where('conversation_id', '=', id).where('employee_id', '=', me.id).executeTakeFirst();
    if (c.kind === 'channel') {
      if (!this.eligible(c, me, await this.ancestors(trx, me))) throw notFound('Conversation');
      return { ...c, role: null };
    }
    if (!m || m.left_at) throw notFound('Conversation');
    return { ...c, role: m.role };
  }

  /** Ayants droit d'un canal à cet instant (employés actifs avec un espace Kora). */
  private async channelMembers(trx: TenantTrx, c: Pick<Conv, 'scope' | 'scope_value'>) {
    let q = trx.selectFrom('employee').select(['id', 'end_date', 'department']).where('user_id', 'is not', null);
    if (c.scope === 'team') q = q.where('id', 'in', [c.scope_value!, ...(await this.branch(trx, c.scope_value!))]);
    const rows = (await q.execute()).filter(active);
    return (c.scope === 'department' ? rows.filter((e) => norm(e.department) === norm(c.scope_value)) : rows).map((e) => e.id);
  }

  private async markRead(trx: TenantTrx, t: TenantInfo, conversationId: string, employeeId: string) {
    const now = new Date();
    await trx.insertInto('conversation_member').values({ company_id: t.companyId, conversation_id: conversationId, employee_id: employeeId, last_read_at: now })
      .onConflict((oc) => oc.columns(['company_id', 'conversation_id', 'employee_id']).doUpdateSet({ last_read_at: now })).execute();
  }

  /** Mes conversations (directs, groupes, canaux), avec dernier message et non-lus, la plus active en tête. */
  private async conversations(trx: TenantTrx, t: TenantInfo, me: Emp) {
    const ancestors = await this.ancestors(trx, me);
    await this.ensureTeamChannels(trx, t, me, ancestors);
    const own = await trx.selectFrom('conversation as c')
      .innerJoin('conversation_member as m', (j) => j.onRef('m.conversation_id', '=', 'c.id').onRef('m.company_id', '=', 'c.company_id'))
      .select(CONV_COLS.map((k) => `c.${k}` as const)).where('m.employee_id', '=', me.id).where('m.left_at', 'is', null)
      .where('c.kind', 'in', ['direct', 'group']).where('c.archived_at', 'is', null).execute();
    const channels = (await trx.selectFrom('conversation').select(CONV_COLS).where('kind', '=', 'channel').where('archived_at', 'is', null).execute())
      .filter((c) => this.eligible(c, me, ancestors));
    // Premier passage dans un canal : l'historique n'est pas compté comme non lu.
    if (channels.length) {
      await trx.insertInto('conversation_member').values(channels.map((c) => ({ company_id: t.companyId, conversation_id: c.id, employee_id: me.id, last_read_at: new Date() })))
        .onConflict((oc) => oc.doNothing()).execute();
    }
    const convs: Conv[] = [...own, ...channels];
    const ids = convs.map((c) => c.id);
    if (!ids.length) return [];
    const unread = await trx.selectFrom('conversation_message as m')
      .innerJoin('conversation_member as r', (j) => j.onRef('r.conversation_id', '=', 'm.conversation_id').onRef('r.company_id', '=', 'm.company_id').on('r.employee_id', '=', me.id))
      .select(['m.conversation_id', sql<number>`count(*)::int`.as('n')])
      .where('m.conversation_id', 'in', ids).where('m.sender_employee_id', '<>', me.id)
      .where(sql<boolean>`m.created_at > coalesce(r.last_read_at, r.joined_at)`)
      .groupBy('m.conversation_id').execute();
    const last = await trx.selectFrom('conversation_message as m').innerJoin('employee as e', 'e.id', 'm.sender_employee_id').distinctOn('m.conversation_id')
      .select(['m.conversation_id', 'm.body', 'm.sender_employee_id', 'e.first_name']).where('m.conversation_id', 'in', ids)
      .orderBy('m.conversation_id').orderBy('m.created_at', 'desc').execute();
    const directIds = convs.filter((c) => c.kind !== 'channel').map((c) => c.id);
    const members = directIds.length ? await trx.selectFrom('conversation_member as m').innerJoin('employee as e', 'e.id', 'm.employee_id')
      .select(['m.conversation_id', 'e.id', 'e.first_name', 'e.last_name', 'e.job_title']).where('m.conversation_id', 'in', directIds).where('m.left_at', 'is', null).execute() : [];
    return convs.map((c) => {
      const mem = members.filter((m) => m.conversation_id === c.id);
      const partner = c.kind === 'direct' ? mem.find((m) => m.id !== me.id) : undefined;
      const l = last.find((x) => x.conversation_id === c.id);
      return {
        id: c.id, kind: c.kind, scope: c.scope,
        title: partner ? name(partner) : c.title ?? '',
        subtitle: c.kind === 'direct' ? partner?.job_title ?? null : c.kind === 'group' ? `${mem.length} membres`
          : c.scope === 'company' ? "Toute l'entreprise" : c.scope === 'department' ? `Service ${c.scope_value}` : c.scope_value === me.id ? 'Mon équipe' : 'Équipe',
        partnerId: partner?.id ?? null,
        unread: unread.find((u) => u.conversation_id === c.id)?.n ?? 0,
        lastMessageAt: c.last_message_at, sortAt: c.last_message_at ?? c.created_at,
        lastMessage: l ? { body: l.body.slice(0, 120), mine: l.sender_employee_id === me.id, author: l.first_name } : null,
      };
    // Conversations actives d'abord (la plus récente en tête), puis celles encore vides, les plus récentes d'abord.
    }).sort((a, b) => Number(!!b.lastMessageAt) - Number(!!a.lastMessageAt) || new Date(b.sortAt).getTime() - new Date(a.sortAt).getTime()).map(({ sortAt: _s, ...c }) => c);
  }

  private async unreadAnnouncements(trx: TenantTrx, me: Emp) {
    const r = await trx.selectFrom('announcement_recipient as r').innerJoin('announcement as a', (j) => j.onRef('a.id', '=', 'r.announcement_id').onRef('a.company_id', '=', 'r.company_id'))
      .select(sql<number>`count(*)::int`.as('n')).where('r.employee_id', '=', me.id).where('r.read_at', 'is', null).where('a.archived_at', 'is', null).executeTakeFirstOrThrow();
    return r.n;
  }

  /** Employés joignables : actifs, avec un espace Kora. */
  private async reachable(trx: TenantTrx, ids: string[]) {
    if (!ids.length) return [];
    return (await trx.selectFrom('employee').select(EMP_COLS).where('id', 'in', ids).where('user_id', 'is not', null).execute()).filter(active);
  }

  private async attachmentsOf(trx: TenantTrx, col: 'message_id' | 'announcement_id', ids: string[]) {
    if (!ids.length) return [];
    return trx.selectFrom('message_attachment').select(['id', 'message_id', 'announcement_id', 'file_name', 'mime', 'size']).where(col, 'in', ids).orderBy('created_at').execute();
  }
  private presentAttachment(a: { id: string; file_name: string; mime: string; size: number }) {
    return { id: a.id, name: a.file_name, mime: a.mime, size: a.size, url: `/company/messages/attachments/${a.id}` };
  }

  // ------------------------------------------------------------------ vue d'ensemble, non-lus, annuaire

  @Permission('messages.self') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get()
  overview(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const canAdmin = t.permissions.has('messages.admin');
      const departments = canAdmin ? [...new Map((await trx.selectFrom('employee').select(['department', 'end_date']).where('department', 'is not', null).execute())
        .filter((e) => active(e) && norm(e.department)).map((e) => [norm(e.department), e.department!.trim()])).values()].sort((a, b) => a.localeCompare(b, 'fr')) : [];
      const me = await this.self(trx, t);
      if (!me) return { me: null, canAdmin, departments, conversations: [], branchSize: 0, unread: { messages: 0, announcements: 0, total: 0 } };
      const conversations = await this.conversations(trx, t, me);
      const messages = conversations.reduce((s, x) => s + x.unread, 0);
      const announcements = await this.unreadAnnouncements(trx, me);
      return {
        me: { employeeId: me.id, name: name(me), jobTitle: me.job_title, department: me.department }, canAdmin, departments, conversations,
        branchSize: (await this.branch(trx, me.id)).length,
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
      const messages = (await this.conversations(trx, t, me)).reduce((s, x) => s + x.unread, 0);
      const announcements = await this.unreadAnnouncements(trx, me);
      return { messages, announcements, total: messages + announcements };
    });
  }

  /** Annuaire : tous les employés actifs qui ont un espace Kora, sauf moi. */
  @Permission('messages.self') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get('directory')
  directory(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const me = await this.requireSelf(trx, t);
      const rows = (await trx.selectFrom('employee').select(EMP_COLS).where('user_id', 'is not', null).where('id', '<>', me.id)
        .orderBy('first_name').orderBy('last_name').execute()).filter(active);
      return rows.map((e) => ({ employeeId: e.id, name: name(e), jobTitle: e.job_title, department: e.department, isMyManager: e.id === me.manager_id, inMyTeam: e.manager_id === me.id }));
    });
  }

  // ------------------------------------------------------------------ créer : direct, groupe, canal

  /** Ouvre (ou retrouve) la conversation directe avec un employé. */
  @Permission('messages.self') @RequireFeature(FEATURE) @HttpCode(200)
  @Post('direct')
  direct(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const { employeeId } = parse(z.object({ employeeId: uuid }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      const me = await this.requireSelf(trx, t);
      if (employeeId === me.id) throw badRequest('Choisissez une autre personne que vous-même.', undefined, 'self_direct');
      const [other] = await this.reachable(trx, [employeeId]);
      if (!other) throw badRequest("Cet employé n'a pas d'espace Kora ou a quitté l'entreprise.", undefined, 'unreachable');
      const key = [me.id, other.id].sort().join(':');
      const found = await trx.selectFrom('conversation').select('id').where('kind', '=', 'direct').where('direct_key', '=', key).executeTakeFirst();
      if (found) return { id: found.id };
      const c = await trx.insertInto('conversation').values({ company_id: t.companyId, kind: 'direct', direct_key: key, created_by_employee_id: me.id })
        .onConflict((oc) => oc.doNothing()).returning('id').executeTakeFirst()
        ?? await trx.selectFrom('conversation').select('id').where('kind', '=', 'direct').where('direct_key', '=', key).executeTakeFirstOrThrow();
      await trx.insertInto('conversation_member').values([me.id, other.id].map((employee_id) => ({ company_id: t.companyId, conversation_id: c.id, employee_id })))
        .onConflict((oc) => oc.doNothing()).execute();
      return { id: c.id };
    });
  }

  /** Groupe créé par n'importe quel employé, qui en devient l'administrateur. */
  @Permission('messages.self') @RequireFeature(FEATURE)
  @Post('groups')
  createGroup(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const input = parse(GroupSchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      const me = await this.requireSelf(trx, t);
      const ids = [...new Set(input.memberIds)].filter((id) => id !== me.id);
      const others = await this.reachable(trx, ids);
      if (others.length !== ids.length || !ids.length) throw badRequest("Certaines personnes n'ont pas d'espace Kora ou ont quitté l'entreprise.", undefined, 'unreachable');
      const c = await trx.insertInto('conversation').values({ company_id: t.companyId, kind: 'group', title: input.title, created_by_employee_id: me.id }).returning('id').executeTakeFirstOrThrow();
      await trx.insertInto('conversation_member').values([
        { company_id: t.companyId, conversation_id: c.id, employee_id: me.id, role: 'admin' as const, last_read_at: new Date() },
        ...ids.map((employee_id) => ({ company_id: t.companyId, conversation_id: c.id, employee_id })),
      ]).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'conversation.group_created', entityType: 'conversation', entityId: c.id, data: { title: input.title, members: ids.length + 1 } });
      return { id: c.id };
    });
  }

  /** Canal « toute l'entreprise » ou « par service » (RH, direction). Les canaux d'équipe sont automatiques. */
  @Permission('messages.admin') @RequireFeature(FEATURE)
  @Post('channels')
  createChannel(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const input = parse(ChannelSchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      let value: string | null = null;
      if (input.scope === 'department') {
        const rows = (await trx.selectFrom('employee').select(['department', 'end_date']).where('department', 'is not', null).execute()).filter((e) => active(e) && norm(e.department) === norm(input.department));
        if (!input.department || !rows.length) throw badRequest("Aucun employé actif n'appartient à ce service.", undefined, 'unknown_department');
        value = rows[0].department!.trim();
      }
      const title = input.title ?? (value ? value : "Toute l'entreprise");
      const c = await trx.insertInto('conversation').values({ company_id: t.companyId, kind: 'channel', scope: input.scope, scope_value: value, title })
        .onConflict((oc) => oc.doNothing()).returning('id').executeTakeFirst();
      if (!c) throw conflict(input.scope === 'company' ? "Le canal de toute l'entreprise existe déjà." : `Le canal du service ${value} existe déjà.`, 'channel_exists');
      await this.audit.tenant(trx, t.ctx, { action: 'conversation.channel_created', entityType: 'conversation', entityId: c.id, data: { scope: input.scope, title } });
      return { id: c.id };
    });
  }

  // ------------------------------------------------------------------ une conversation

  /** Fil (200 derniers messages) ; l'ouvrir le marque comme lu. */
  @Permission('messages.self') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get('conversations/:id')
  thread(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const me = await this.requireSelf(trx, t);
      const c = await this.access(trx, me, id);
      const rows = (await trx.selectFrom('conversation_message as m').innerJoin('employee as e', 'e.id', 'm.sender_employee_id')
        .select(['m.id', 'm.sender_employee_id', 'm.body', 'm.created_at', 'e.first_name', 'e.last_name'])
        .where('m.conversation_id', '=', c.id).orderBy('m.created_at', 'desc').limit(200).execute()).reverse();
      const files = await this.attachmentsOf(trx, 'message_id', rows.map((r) => r.id));
      const members = c.kind === 'channel' ? [] : await trx.selectFrom('conversation_member as m').innerJoin('employee as e', 'e.id', 'm.employee_id')
        .select(['e.id', 'e.first_name', 'e.last_name', 'e.job_title', 'm.role', 'm.last_read_at']).where('m.conversation_id', '=', c.id).where('m.left_at', 'is', null)
        .orderBy('e.first_name').execute();
      const partner = c.kind === 'direct' ? members.find((m) => m.id !== me.id) : undefined;
      await this.markRead(trx, t, c.id, me.id);
      const manageable = c.kind === 'group' ? c.role === 'admin' : c.kind === 'channel' && c.scope !== 'team' && t.permissions.has('messages.admin');
      return {
        conversation: {
          id: c.id, kind: c.kind, scope: c.scope, title: partner ? name(partner) : c.title, canManage: manageable,
          subtitle: partner?.job_title ?? (c.scope === 'company' ? "Toute l'entreprise" : c.scope === 'department' ? `Service ${c.scope_value}` : c.scope === 'team' ? 'Équipe' : `${members.length} membres`),
          members: members.map((m) => ({ employeeId: m.id, name: name(m), jobTitle: m.job_title, role: m.role, me: m.id === me.id })),
        },
        partnerReadAt: partner?.last_read_at ?? null,
        messages: rows.map((r) => ({ id: r.id, mine: r.sender_employee_id === me.id, author: { employeeId: r.sender_employee_id, name: name(r) }, body: r.body, createdAt: r.created_at,
          attachments: files.filter((f) => f.message_id === r.id).map((f) => this.presentAttachment(f)) })),
      };
    });
  }

  private async post(trx: TenantTrx, t: TenantInfo, id: string, body: string) {
    const me = await this.requireSelf(trx, t);
    const c = await this.access(trx, me, id);
    const m = await trx.insertInto('conversation_message').values({ company_id: t.companyId, conversation_id: c.id, sender_employee_id: me.id, sender_user_id: t.ctx.userId, body })
      .returning(['id', 'created_at']).executeTakeFirstOrThrow();
    await trx.updateTable('conversation').set({ last_message_at: m.created_at }).where('id', '=', c.id).execute();
    // Canal : ceux qui n'y sont jamais passés y sont inscrits, ce message (et les suivants) compte comme non lu pour eux.
    if (c.kind === 'channel') {
      const ids = await this.channelMembers(trx, c);
      const before = new Date(new Date(m.created_at).getTime() - 1);
      if (ids.length) await trx.insertInto('conversation_member').values(ids.map((employee_id) => ({ company_id: t.companyId, conversation_id: c.id, employee_id, last_read_at: before })))
        .onConflict((oc) => oc.doNothing()).execute();
    }
    await this.markRead(trx, t, c.id, me.id); // écrire, c'est avoir lu ce qui précède
    return m;
  }

  @Permission('messages.self') @RequireFeature(FEATURE)
  @Post('conversations/:id/messages')
  send(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(MessageSchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      const m = await this.post(trx, t, id, input.body);
      return { id: m.id, createdAt: m.created_at };
    });
  }

  /** Envoi d'une pièce jointe : un message porteur du fichier (et d'une légende facultative). */
  @Permission('messages.self') @RequireFeature(FEATURE)
  @Post('conversations/:id/files')
  sendFile(@Tenant() t: TenantInfo, @Param('id') id: string, @Headers('content-type') type: string, @Body() body: unknown, @Query() query: unknown) {
    const q = parse(z.object({ name: z.string().max(400).optional(), caption: z.string().trim().max(4000).optional() }), query);
    const file = parseFile(type, body, q.name);
    return this.db.tenant(t.ctx, async (trx) => {
      const m = await this.post(trx, t, id, q.caption ?? '');
      const a = await trx.insertInto('message_attachment').values({ company_id: t.companyId, message_id: m.id, announcement_id: null, ...file }).returning('id').executeTakeFirstOrThrow();
      return { id: m.id, attachmentId: a.id, createdAt: m.created_at };
    });
  }

  /** Renommer : l'administrateur d'un groupe, ou les RH pour un canal d'entreprise ou de service. */
  @Permission('messages.self') @RequireFeature(FEATURE) @HttpCode(200)
  @Patch('conversations/:id')
  rename(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const { title } = parse(z.object({ title: Title }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      const c = await this.manageable(trx, t, id);
      await trx.updateTable('conversation').set({ title }).where('id', '=', c.id).execute();
      return { ok: true };
    });
  }

  /** Retirer un groupe (son administrateur) ou un canal d'entreprise ou de service (RH) : il disparaît pour tous. */
  @Permission('messages.self') @RequireFeature(FEATURE)
  @Delete('conversations/:id')
  archive(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const c = await this.manageable(trx, t, id);
      await trx.updateTable('conversation').set({ archived_at: new Date() }).where('id', '=', c.id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'conversation.archived', entityType: 'conversation', entityId: c.id, data: { kind: c.kind, title: c.title } });
      return { ok: true };
    });
  }

  private async manageable(trx: TenantTrx, t: TenantInfo, id: string) {
    if (!isUuid(id)) throw notFound('Conversation');
    const c = await trx.selectFrom('conversation').select(CONV_COLS).where('id', '=', id).executeTakeFirst();
    if (!c || c.archived_at) throw notFound('Conversation');
    if (c.kind === 'channel') {
      if (c.scope === 'team') throw forbidden("Le canal d'une équipe suit l'organigramme : il ne se renomme ni ne se retire.", 'team_channel');
      if (!t.permissions.has('messages.admin')) throw forbidden();
      return c;
    }
    const me = await this.requireSelf(trx, t);
    const g = await this.access(trx, me, id);
    if (g.kind !== 'group' || g.role !== 'admin') throw forbidden("Seul l'administrateur du groupe peut le modifier.", 'not_group_admin');
    return g;
  }

  /** Ajout de membres à un groupe (son administrateur). */
  @Permission('messages.self') @RequireFeature(FEATURE) @HttpCode(200)
  @Post('conversations/:id/members')
  addMembers(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const { employeeIds } = parse(z.object({ employeeIds: z.array(uuid).min(1).max(MAX_GROUP) }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      const c = await this.manageable(trx, t, id);
      if (c.kind !== 'group') throw badRequest('On ajoute des membres à un groupe seulement.', undefined, 'not_group');
      const ids = [...new Set(employeeIds)];
      const people = await this.reachable(trx, ids);
      if (people.length !== ids.length) throw badRequest("Certaines personnes n'ont pas d'espace Kora ou ont quitté l'entreprise.", undefined, 'unreachable');
      const n = await trx.selectFrom('conversation_member').select(sql<number>`count(*)::int`.as('n')).where('conversation_id', '=', c.id).where('left_at', 'is', null).where('employee_id', 'not in', ids).executeTakeFirstOrThrow();
      if (n.n + ids.length > MAX_GROUP) throw badRequest(`Un groupe compte ${MAX_GROUP} membres au plus.`, undefined, 'group_full');
      await trx.insertInto('conversation_member').values(ids.map((employee_id) => ({ company_id: t.companyId, conversation_id: c.id, employee_id })))
        .onConflict((oc) => oc.columns(['company_id', 'conversation_id', 'employee_id']).doUpdateSet({ left_at: null, joined_at: new Date(), last_read_at: null })
          .where('conversation_member.left_at', 'is not', null)).execute();
      return { ok: true };
    });
  }

  /** Quitter un groupe, ou en retirer un membre (administrateur). Le dernier administrateur qui part passe la main. */
  @Permission('messages.self') @RequireFeature(FEATURE)
  @Delete('conversations/:id/members/:employeeId')
  removeMember(@Tenant() t: TenantInfo, @Param('id') id: string, @Param('employeeId') employeeId: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const me = await this.requireSelf(trx, t);
      const c = await this.access(trx, me, id);
      if (!isUuid(employeeId)) throw notFound('Membre');
      if (c.kind !== 'group') throw badRequest('On quitte un groupe seulement.', undefined, 'not_group');
      if (employeeId !== me.id && c.role !== 'admin') throw forbidden("Seul l'administrateur du groupe peut retirer un membre.", 'not_group_admin');
      const r = await trx.updateTable('conversation_member').set({ left_at: new Date(), role: 'member' }).where('conversation_id', '=', c.id)
        .where('employee_id', '=', employeeId).where('left_at', 'is', null).executeTakeFirst();
      if (!r.numUpdatedRows) throw notFound('Membre');
      const admins = await trx.selectFrom('conversation_member').select('employee_id').where('conversation_id', '=', c.id).where('left_at', 'is', null).where('role', '=', 'admin').execute();
      if (!admins.length) {
        const next = await trx.selectFrom('conversation_member').select('employee_id').where('conversation_id', '=', c.id).where('left_at', 'is', null).orderBy('joined_at').limit(1).executeTakeFirst();
        if (next) await trx.updateTable('conversation_member').set({ role: 'admin' }).where('conversation_id', '=', c.id).where('employee_id', '=', next.employee_id).execute();
      }
      return { ok: true };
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
  markAnnouncementRead(@Tenant() t: TenantInfo, @Param('id') id: string) {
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
  archiveAnnouncement(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const a = await this.ownAnnouncement(trx, t, id);
      await trx.updateTable('announcement').set({ archived_at: new Date() }).where('id', '=', a.id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'announcement.archived', entityType: 'announcement', entityId: a.id, data: { title: a.title } });
      return { ok: true };
    });
  }

  // ------------------------------------------------------------------ pièces jointes

  /** Fichier d'un message (membres de la conversation) ou d'une annonce (auteur et destinataires). */
  @Permission('messages.self') @RequireFeature(FEATURE) @AllowWhenReadOnly()
  @Get('attachments/:id')
  async attachment(@Tenant() t: TenantInfo, @Param('id') id: string, @Res() res: Response) {
    if (!isUuid(id)) throw notFound('Pièce jointe');
    const f = await this.db.tenant(t.ctx, async (trx) => {
      const me = await this.requireSelf(trx, t);
      const a = await trx.selectFrom('message_attachment').selectAll().where('id', '=', id).executeTakeFirst();
      if (!a) throw notFound('Pièce jointe');
      if (a.message_id) {
        const m = await trx.selectFrom('conversation_message').select('conversation_id').where('id', '=', a.message_id).executeTakeFirstOrThrow();
        await this.access(trx, me, m.conversation_id);
      } else if (a.announcement_id) {
        const an = await trx.selectFrom('announcement').select(['author_employee_id', 'archived_at']).where('id', '=', a.announcement_id).executeTakeFirst();
        const ok = !!an && !an.archived_at && (an.author_employee_id === me.id
          || !!(await trx.selectFrom('announcement_recipient').select('employee_id').where('announcement_id', '=', a.announcement_id).where('employee_id', '=', me.id).executeTakeFirst()));
        if (!ok) throw notFound('Pièce jointe');
      }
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
      const rows = (await trx.selectFrom('employee').select([...EMP_COLS, 'number']).orderBy('first_name').orderBy('last_name').execute()).filter(active);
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
