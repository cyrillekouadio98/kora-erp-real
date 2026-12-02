import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { sql } from 'kysely';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { badRequest, forbidden, notFound } from '../../common/errors';
import { RequireFeature } from '../../common/features';
import { isUuid } from '../../common/ids';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { DatabaseService, TenantTrx } from '../../db/database.service';

const FEATURE = 'todo';
const MAX_ITEMS = 50;
const today = () => new Date().toISOString().slice(0, 10);

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'Date au format AAAA-MM-JJ' });
const Title = z.string().trim().min(1, { message: 'Indiquez la tâche' }).max(200, { message: 'Titre trop long (200 caractères au plus)' });
const Label = z.string().trim().min(1, { message: 'Indiquez la sous-tâche' }).max(200);
const TaskSchema = z.object({
  title: Title,
  notes: z.string().trim().max(4000).nullable().optional(),
  priority: z.enum(['low', 'normal', 'high']).optional(),
  dueDate: Day.nullable().optional(),
  assigneeId: z.string().uuid({ message: 'Personne introuvable' }).nullable().optional(),
  items: z.array(Label).max(MAX_ITEMS).optional(),
}).strict();
const PatchSchema = TaskSchema.omit({ items: true }).partial().extend({ done: z.boolean().optional() }).strict();
const ItemPatch = z.object({ label: Label.optional(), done: z.boolean().optional() }).strict();
const CommentSchema = z.object({ body: z.string().trim().min(1, { message: 'Écrivez votre commentaire' }).max(2000) }).strict();
const ListQuery = z.object({ view: z.enum(['mine', 'delegated', 'done']).default('mine') });

type Row = { id: string; title: string; notes: string | null; priority: 'low' | 'normal' | 'high'; due_date: string | null; created_by: string; assignee_id: string; done_at: Date | null; created_at: Date };

/**
 * Tâches (To-do) : sa propre liste, et des tâches confiées à un collègue. Une tâche n'est visible que de son créateur
 * et de la personne à qui elle est confiée ; le créateur la modifie ou la supprime, la personne chargée la coche,
 * coche ses sous-tâches et commente. Accessible à tout utilisateur de l'entreprise quand la fonctionnalité est activée.
 */
@ApiTags('Tâches')
@Controller('company/tasks')
@RequireFeature(FEATURE)
export class TasksController {
  constructor(private readonly db: DatabaseService) {}

  /** Tâche visible par l'utilisateur, verrouillée pour modification. */
  private async visible(trx: TenantTrx, t: TenantInfo, id: string) {
    if (!isUuid(id)) throw notFound('Tâche');
    const task = await trx.selectFrom('task').selectAll().where('id', '=', id)
      .where((eb) => eb.or([eb('created_by', '=', t.ctx.userId), eb('assignee_id', '=', t.ctx.userId)])).forUpdate().executeTakeFirst();
    if (!task) throw notFound('Tâche');
    return task;
  }

  /** La personne choisie est un utilisateur actif de l'entreprise (hors intégrateur de l'éditeur). */
  private async assignable(trx: TenantTrx, userId: string) {
    const m = await trx.selectFrom('company_membership').select('id').where('user_id', '=', userId).where('status', '=', 'active').where('is_integrator', '=', false).executeTakeFirst();
    if (!m) throw badRequest("Cette personne n'est pas un utilisateur actif de l'entreprise.", undefined, 'invalid_assignee');
  }

  private async names(trx: TenantTrx, ids: string[]) {
    if (!ids.length) return new Map<string, string>();
    const rows = await trx.selectFrom('user_account').select(['id', 'full_name']).where('id', 'in', [...new Set(ids)]).execute();
    return new Map(rows.map((r) => [r.id, r.full_name]));
  }

  private view(r: Row, me: string, names: Map<string, string>, counts?: { items: number; itemsDone: number; comments: number }) {
    return {
      id: r.id, title: r.title, notes: r.notes, priority: r.priority, dueDate: r.due_date, done: !!r.done_at, doneAt: r.done_at, createdAt: r.created_at,
      createdBy: { id: r.created_by, name: names.get(r.created_by) ?? '' }, assignee: { id: r.assignee_id, name: names.get(r.assignee_id) ?? '' },
      mine: r.assignee_id === me, owner: r.created_by === me, overdue: !r.done_at && !!r.due_date && r.due_date < today(),
      ...(counts ?? {}),
    };
  }

  /** Collègues à qui confier une tâche. */
  @Permission(null) @AllowWhenReadOnly()
  @Get('people')
  people(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, (trx) => trx.selectFrom('company_membership as m').innerJoin('user_account as u', 'u.id', 'm.user_id')
      .select(['u.id', 'u.full_name as name']).where('m.status', '=', 'active').where('m.is_integrator', '=', false).orderBy('u.full_name').execute());
  }

  /** mine : à faire par moi (y compris ma propre liste) ; delegated : confiées à d'autres ; done : terminées (les miennes et celles que j'ai confiées). */
  @Permission(null) @AllowWhenReadOnly()
  @Get()
  list(@Tenant() t: TenantInfo, @Query() query: unknown) {
    const { view } = parse(ListQuery, query);
    const me = t.ctx.userId;
    return this.db.tenant(t.ctx, async (trx) => {
      let q = trx.selectFrom('task').select(['id', 'title', 'notes', 'priority', 'due_date', 'created_by', 'assignee_id', 'done_at', 'created_at']);
      if (view === 'mine') q = q.where('assignee_id', '=', me).where('done_at', 'is', null);
      else if (view === 'delegated') q = q.where('created_by', '=', me).where('assignee_id', '<>', me).where('done_at', 'is', null);
      else q = q.where((eb) => eb.or([eb('created_by', '=', me), eb('assignee_id', '=', me)])).where('done_at', 'is not', null);
      q = view === 'done' ? q.orderBy('done_at', 'desc').limit(200)
        : q.orderBy(sql`due_date IS NULL`).orderBy('due_date').orderBy(sql`CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END`).orderBy('created_at', 'desc').limit(500);
      const rows = await q.execute();
      const ids = rows.map((r) => r.id);
      const items = ids.length ? await trx.selectFrom('task_item').select(['task_id', sql<string>`count(*)`.as('n'), sql<string>`count(*) FILTER (WHERE done)`.as('d')])
        .where('task_id', 'in', ids).groupBy('task_id').execute() : [];
      const comments = ids.length ? await trx.selectFrom('task_comment').select(['task_id', sql<string>`count(*)`.as('n')]).where('task_id', 'in', ids).groupBy('task_id').execute() : [];
      const names = await this.names(trx, rows.flatMap((r) => [r.created_by, r.assignee_id]));
      return rows.map((r) => {
        const it = items.find((x) => x.task_id === r.id);
        return this.view(r, me, names, { items: Number(it?.n ?? 0), itemsDone: Number(it?.d ?? 0), comments: Number(comments.find((x) => x.task_id === r.id)?.n ?? 0) });
      });
    });
  }

  /** Nombre de tâches à faire, en retard et pour aujourd'hui (pastille et accueil). */
  @Permission(null) @AllowWhenReadOnly()
  @Get('summary')
  summary(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, (trx) => this.summaryIn(trx, t.ctx.userId));
  }

  async summaryIn(trx: TenantTrx, userId: string) {
    const r = await trx.selectFrom('task').select([sql<string>`count(*)`.as('open'), sql<string>`count(*) FILTER (WHERE due_date < ${today()})`.as('overdue'), sql<string>`count(*) FILTER (WHERE due_date = ${today()})`.as('today')])
      .where('assignee_id', '=', userId).where('done_at', 'is', null).executeTakeFirstOrThrow();
    return { open: Number(r.open), overdue: Number(r.overdue), today: Number(r.today) };
  }

  @Permission(null) @AllowWhenReadOnly()
  @Get(':id')
  get(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, (trx) => this.detail(trx, t, id));
  }

  private async detail(trx: TenantTrx, t: TenantInfo, id: string) {
    if (!isUuid(id)) throw notFound('Tâche');
    const r = await trx.selectFrom('task').select(['id', 'title', 'notes', 'priority', 'due_date', 'created_by', 'assignee_id', 'done_at', 'created_at']).where('id', '=', id)
      .where((eb) => eb.or([eb('created_by', '=', t.ctx.userId), eb('assignee_id', '=', t.ctx.userId)])).executeTakeFirst();
    if (!r) throw notFound('Tâche');
    const items = await trx.selectFrom('task_item').select(['id', 'label', 'done']).where('task_id', '=', id).orderBy('position').orderBy('created_at').execute();
    const comments = await trx.selectFrom('task_comment').select(['id', 'author_id', 'body', 'created_at']).where('task_id', '=', id).orderBy('created_at').execute();
    const names = await this.names(trx, [r.created_by, r.assignee_id, ...comments.map((c) => c.author_id)]);
    return {
      ...this.view(r, t.ctx.userId, names, { items: items.length, itemsDone: items.filter((i) => i.done).length, comments: comments.length }),
      checklist: items,
      thread: comments.map((c) => ({ id: c.id, author: { id: c.author_id, name: names.get(c.author_id) ?? '' }, body: c.body, createdAt: c.created_at, mine: c.author_id === t.ctx.userId })),
    };
  }

  @Permission(null)
  @Post()
  create(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const input = parse(TaskSchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      const assignee = input.assigneeId ?? t.ctx.userId;
      if (assignee !== t.ctx.userId) await this.assignable(trx, assignee);
      const task = await trx.insertInto('task').values({
        company_id: t.companyId, title: input.title, notes: input.notes || null, priority: input.priority ?? 'normal', due_date: input.dueDate ?? null,
        created_by: t.ctx.userId, assignee_id: assignee,
      }).returning('id').executeTakeFirstOrThrow();
      if (input.items?.length) await trx.insertInto('task_item').values(input.items.map((label, i) => ({ company_id: t.companyId, task_id: task.id, label, position: i }))).execute();
      return this.detail(trx, t, task.id);
    });
  }

  /** Le créateur modifie tout ; la personne chargée de la tâche ne peut que la cocher ou la décocher. */
  @Permission(null)
  @Patch(':id')
  update(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(PatchSchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      const task = await this.visible(trx, t, id);
      const owner = task.created_by === t.ctx.userId;
      const { done, ...fields } = input;
      if (!owner && Object.keys(fields).length) throw forbidden('Seule la personne qui a créé la tâche peut la modifier.', 'not_task_owner');
      if (fields.assigneeId && fields.assigneeId !== t.ctx.userId && fields.assigneeId !== task.assignee_id) await this.assignable(trx, fields.assigneeId);
      const set: Record<string, unknown> = {};
      if (fields.title !== undefined) set.title = fields.title;
      if (fields.notes !== undefined) set.notes = fields.notes || null;
      if (fields.priority !== undefined) set.priority = fields.priority;
      if (fields.dueDate !== undefined) set.due_date = fields.dueDate;
      if (fields.assigneeId !== undefined) set.assignee_id = fields.assigneeId ?? t.ctx.userId;
      if (done !== undefined) Object.assign(set, done ? { done_at: task.done_at ?? new Date(), done_by: task.done_by ?? t.ctx.userId } : { done_at: null, done_by: null });
      if (Object.keys(set).length) await trx.updateTable('task').set(set).where('id', '=', task.id).execute();
      return this.detail(trx, t, task.id);
    });
  }

  @Permission(null) @HttpCode(200)
  @Delete(':id')
  remove(@Tenant() t: TenantInfo, @Param('id') id: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const task = await this.visible(trx, t, id);
      if (task.created_by !== t.ctx.userId) throw forbidden('Seule la personne qui a créé la tâche peut la supprimer.', 'not_task_owner');
      await trx.deleteFrom('task').where('id', '=', task.id).execute();
      return { ok: true };
    });
  }

  @Permission(null)
  @Post(':id/items')
  addItem(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const { label } = parse(z.object({ label: Label }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      const task = await this.visible(trx, t, id);
      const n = await trx.selectFrom('task_item').select(sql<string>`count(*)`.as('n')).where('task_id', '=', task.id).executeTakeFirstOrThrow();
      if (Number(n.n) >= MAX_ITEMS) throw badRequest(`${MAX_ITEMS} sous-tâches au plus par tâche.`, undefined, 'too_many_items');
      await trx.insertInto('task_item').values({ company_id: t.companyId, task_id: task.id, label, position: Number(n.n) }).execute();
      return this.detail(trx, t, task.id);
    });
  }

  @Permission(null)
  @Patch(':id/items/:itemId')
  updateItem(@Tenant() t: TenantInfo, @Param('id') id: string, @Param('itemId') itemId: string, @Body() body: unknown) {
    const input = parse(ItemPatch, body);
    return this.db.tenant(t.ctx, async (trx) => {
      const task = await this.visible(trx, t, id);
      if (!isUuid(itemId)) throw notFound('Sous-tâche');
      const r = await trx.updateTable('task_item').set(input).where('task_id', '=', task.id).where('id', '=', itemId).executeTakeFirst();
      if (!Number(r.numUpdatedRows)) throw notFound('Sous-tâche');
      return this.detail(trx, t, task.id);
    });
  }

  @Permission(null) @HttpCode(200)
  @Delete(':id/items/:itemId')
  removeItem(@Tenant() t: TenantInfo, @Param('id') id: string, @Param('itemId') itemId: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const task = await this.visible(trx, t, id);
      if (!isUuid(itemId)) throw notFound('Sous-tâche');
      await trx.deleteFrom('task_item').where('task_id', '=', task.id).where('id', '=', itemId).execute();
      return this.detail(trx, t, task.id);
    });
  }

  @Permission(null)
  @Post(':id/comments')
  comment(@Tenant() t: TenantInfo, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(CommentSchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      const task = await this.visible(trx, t, id);
      await trx.insertInto('task_comment').values({ company_id: t.companyId, task_id: task.id, author_id: t.ctx.userId, body: input.body }).execute();
      return this.detail(trx, t, task.id);
    });
  }
}
