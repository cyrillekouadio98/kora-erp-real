import { Injectable } from '@nestjs/common';
import { Selectable, sql } from 'kysely';
import { config } from '../../config';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors';
import { isUuid } from '../../common/ids';
import type { TenantInfo } from '../../common/request-context';
import { inScope } from '../../common/sites';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import type { PurchaseDocumentTable } from '../../db/schema';
import { AuditService } from '../audit/audit.service';
import { MailService } from '../mail/mail.service';

export const PURCHASE_APPROVALS = 'purchase_approvals';
type Doc = Selectable<PurchaseDocumentTable>;
export interface Level { id: string; minAmount: number; roleId: string; roleName: string }

const fcfa = (n: number) => `${Math.round(n).toLocaleString('fr-FR').replace(/ | /g, ' ')} FCFA`;
const label = (d: Doc) => (d.type === 'order' ? 'bon de commande' : 'facture fournisseur');

/**
 * Validation des achats : au-delà d'un palier de montant TTC, un bon de commande ou une facture fournisseur doit être
 * approuvé par le rôle de chaque palier atteint, dans l'ordre croissant, avant d'être validé. Le propriétaire approuve
 * tous les paliers d'un coup ; personne d'autre n'approuve son propre document ni deux paliers du même document.
 */
@Injectable()
export class PurchaseApprovalsService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, private readonly mail: MailService) {}

  async levels(trx: TenantTrx): Promise<Level[]> {
    const rows = await trx.selectFrom('purchase_approval_level as l').innerJoin('role as r', (j) => j.onRef('r.id', '=', 'l.role_id').onRef('r.company_id', '=', 'l.company_id'))
      .select(['l.id', 'l.min_amount', 'l.role_id', 'r.name']).orderBy('l.min_amount').execute();
    return rows.map((r) => ({ id: r.id, minAmount: Number(r.min_amount), roleId: r.role_id, roleName: r.name }));
  }

  /** Paliers que le document doit franchir ; aucun pour une facture issue d'une commande validée sans dépassement de son montant. */
  async required(trx: TenantTrx, t: TenantInfo, d: Doc): Promise<Level[]> {
    if (!t.features.has(PURCHASE_APPROVALS)) return [];
    if (d.type === 'invoice' && d.source_order_id) {
      const o = await trx.selectFrom('purchase_document').select(['status', 'total_ttc']).where('id', '=', d.source_order_id).executeTakeFirst();
      if (o && ['sent', 'invoiced'].includes(o.status) && Number(d.total_ttc) <= Number(o.total_ttc)) return [];
    }
    return (await this.levels(trx)).filter((l) => Number(d.total_ttc) >= l.minAmount);
  }

  private async history(trx: TenantTrx, documentId: string) {
    return trx.selectFrom('purchase_approval as a').innerJoin('user_account as u', 'u.id', 'a.user_id')
      .select(['a.id', 'a.round', 'a.action', 'a.level_amount', 'a.role_name', 'a.comment', 'a.user_id', 'a.created_at', 'u.full_name'])
      .where('a.document_id', '=', documentId).orderBy('a.created_at').orderBy('a.level_amount').execute();
  }

  private async myRoles(trx: TenantTrx, t: TenantInfo) {
    return new Set((await trx.selectFrom('membership_role').select('role_id').where('membership_id', '=', t.membershipId).execute()).map((r) => r.role_id));
  }

  /** Où en est l'approbation du document, et ce que l'utilisateur peut y faire. */
  async view(trx: TenantTrx, t: TenantInfo, d: Doc) {
    if (!t.features.has(PURCHASE_APPROVALS)) return null;
    const required = await this.required(trx, t, d);
    const history = await this.history(trx, d.id);
    const current = history.filter((h) => h.round === d.approval_round);
    const done = (l: Level) => current.find((h) => h.action === 'approved' && Number(h.level_amount) === l.minAmount);
    const next = d.approval_status === 'pending' ? required.find((l) => !done(l)) ?? null : null;
    const roles = await this.myRoles(trx, t);
    const decided = current.some((h) => h.action === 'approved' && h.user_id === t.ctx.userId);
    const canDecide = !!next && (t.isOwner || (roles.has(next.roleId) && d.created_by !== t.ctx.userId && !decided));
    return {
      required: required.length > 0, status: d.approval_status,
      levels: required.map((l) => {
        const h = done(l);
        return { minAmount: l.minAmount, roleName: l.roleName, approvedBy: h?.full_name ?? null, approvedAt: h?.created_at ?? null, comment: h?.comment ?? null };
      }),
      next: next && { minAmount: next.minAmount, roleName: next.roleName },
      canSubmit: d.status === 'draft' && required.length > 0 && d.approval_status !== 'pending' && d.approval_status !== 'approved',
      canDecide,
      // Le propriétaire approuve d'un coup tous les paliers restants.
      remaining: next ? required.filter((l) => !done(l)).length : 0, allAtOnce: canDecide && t.isOwner,
      history: history.map((h) => ({ action: h.action, levelAmount: h.level_amount === null ? null : Number(h.level_amount), roleName: h.role_name, comment: h.comment, user: h.full_name, at: h.created_at, current: h.round === d.approval_round })),
    };
  }

  /** Appelé à la validation : refuse un document qui devait être approuvé et ne l'est pas. */
  async assertApproved(trx: TenantTrx, t: TenantInfo, d: Doc) {
    const required = await this.required(trx, t, d);
    if (!required.length || d.approval_status === 'approved') return;
    const why = `Ce ${label(d)} atteint ${fcfa(required[0].minAmount)} : il doit être approuvé (${required.map((l) => l.roleName).join(', puis ')}) avant d'être validé.`;
    throw conflict(d.approval_status === 'pending' ? `${why} L'approbation est en cours.` : `${why} Demandez l'approbation.`, 'approval_required');
  }

  /** Une modification du brouillon annule l'approbation en cours ou obtenue : les accords portaient sur l'ancienne version. */
  async resetOnEdit(trx: TenantTrx, d: Doc) {
    if (!d.approval_status) return false;
    await trx.updateTable('purchase_document').set({ approval_status: null, approval_round: d.approval_round + 1 }).where('id', '=', d.id).execute();
    return true;
  }

  private async lockDoc(trx: TenantTrx, t: TenantInfo, id: string) {
    if (!isUuid(id)) throw notFound('Document');
    const d = await inScope(trx.selectFrom('purchase_document').selectAll(), t, 'site_id').where('id', '=', id).forUpdate().executeTakeFirst();
    if (!d) throw notFound('Document');
    if (d.status !== 'draft') throw conflict('Ce document est déjà validé.', 'already_validated');
    return d;
  }

  async submit(t: TenantInfo, id: string, comment?: string | null) {
    await this.db.tenant(t.ctx, async (trx) => {
      const d = await this.lockDoc(trx, t, id);
      if (d.approval_status === 'pending') throw conflict("L'approbation est déjà demandée.", 'approval_pending');
      if (d.approval_status === 'approved') throw conflict('Ce document est déjà approuvé : il peut être validé.', 'already_approved');
      const required = await this.required(trx, t, d);
      if (!required.length) throw badRequest("Ce document n'a pas besoin d'approbation : il peut être validé directement.", undefined, 'approval_not_required');
      const lines = await trx.selectFrom('purchase_document_line').select('id').where('document_id', '=', id).limit(1).execute();
      if (!lines.length) throw badRequest("Ajoutez au moins une ligne avant de demander l'approbation.", undefined, 'no_lines');
      await trx.updateTable('purchase_document').set({ approval_status: 'pending' }).where('id', '=', id).execute();
      await trx.insertInto('purchase_approval').values({ company_id: t.companyId, document_id: id, round: d.approval_round, action: 'submitted', level_amount: null, role_name: null, comment: comment ?? null, user_id: t.ctx.userId }).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'purchase_approval.submitted', entityType: 'purchase_document', entityId: id, data: { totalTtc: Number(d.total_ttc), levels: required.length } });
      await this.notifyApprovers(trx, t, d, required[0]);
    });
  }

  async decide(t: TenantInfo, id: string, approve: boolean, comment?: string | null) {
    await this.db.tenant(t.ctx, async (trx) => {
      const d = await this.lockDoc(trx, t, id);
      if (d.approval_status !== 'pending') throw conflict("Aucune approbation n'est en attente sur ce document.", 'approval_not_pending');
      const required = await this.required(trx, t, d);
      const current = (await this.history(trx, id)).filter((h) => h.round === d.approval_round);
      const remaining = required.filter((l) => !current.some((h) => h.action === 'approved' && Number(h.level_amount) === l.minAmount));
      const next = remaining[0];
      if (next && !t.isOwner) {
        if (!(await this.myRoles(trx, t)).has(next.roleId)) throw forbidden(`Ce palier (dès ${fcfa(next.minAmount)}) est approuvé par le rôle « ${next.roleName} ».`, 'not_approver');
        if (d.created_by === t.ctx.userId) throw forbidden('Vous ne pouvez pas approuver un document que vous avez saisi.', 'own_document');
        if (current.some((h) => h.action === 'approved' && h.user_id === t.ctx.userId)) throw forbidden("Vous avez déjà approuvé un palier de ce document : le suivant revient à une autre personne.", 'already_decided');
      }
      if (!approve) {
        if (!comment?.trim()) throw badRequest('Indiquez le motif du refus.', undefined, 'comment_required');
        await trx.insertInto('purchase_approval').values({ company_id: t.companyId, document_id: id, round: d.approval_round, action: 'rejected', level_amount: next?.minAmount ?? null, role_name: next?.roleName ?? null, comment, user_id: t.ctx.userId }).execute();
        await trx.updateTable('purchase_document').set({ approval_status: 'rejected' }).where('id', '=', id).execute();
        await this.audit.tenant(trx, t.ctx, { action: 'purchase_approval.rejected', entityType: 'purchase_document', entityId: id, data: { totalTtc: Number(d.total_ttc), comment } });
        await this.notifyRequester(trx, t, d, false, comment);
        return;
      }
      // Le propriétaire approuve tous les paliers restants ; les autres, le palier suivant seulement.
      const now = t.isOwner ? remaining : remaining.slice(0, 1);
      if (now.length) {
        await trx.insertInto('purchase_approval').values(now.map((l) => ({ company_id: t.companyId, document_id: id, round: d.approval_round, action: 'approved' as const, level_amount: l.minAmount, role_name: l.roleName, comment: comment ?? null, user_id: t.ctx.userId }))).execute();
      }
      const finished = remaining.length === now.length;
      if (finished) await trx.updateTable('purchase_document').set({ approval_status: 'approved' }).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'purchase_approval.approved', entityType: 'purchase_document', entityId: id, data: { totalTtc: Number(d.total_ttc), levels: now.map((l) => l.minAmount), finished } });
      if (finished) await this.notifyRequester(trx, t, d, true, comment);
      else await this.notifyApprovers(trx, t, d, remaining[now.length]);
    });
  }

  /** Documents en attente d'approbation (dans le périmètre de sites), avec le palier suivant et si l'utilisateur peut le traiter. */
  async pending(t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const docs = await inScope(trx.selectFrom('purchase_document as d').innerJoin('contact as c', 'c.id', 'd.contact_id').selectAll('d').select(['c.name as contactName']), t, 'd.site_id')
        .where('d.status', '=', 'draft').where('d.approval_status', 'in', ['pending', 'rejected']).orderBy('d.updated_at', 'desc').limit(500).execute();
      const out = [];
      for (const d of docs) {
        const v = (await this.view(trx, t, d))!;
        const requester = d.created_by ? (await trx.selectFrom('user_account').select('full_name').where('id', '=', d.created_by).executeTakeFirst())?.full_name ?? null : null;
        out.push({ id: d.id, type: d.type, number: d.number, supplierRef: d.supplier_ref, contact: d.contactName, totalTtc: Number(d.total_ttc), issueDate: d.issue_date,
          status: d.approval_status, next: v.next, canDecide: v.canDecide, mine: d.created_by === t.ctx.userId, requester,
          progress: { done: v.levels.filter((l) => l.approvedBy).length, total: v.levels.length },
          lastComment: [...v.history].reverse().find((h) => h.current && h.comment)?.comment ?? null });
      }
      return out;
    });
  }

  async setLevels(t: TenantInfo, levels: { minAmount: number; roleId: string }[]) {
    return this.db.tenant(t.ctx, async (trx) => {
      const amounts = levels.map((l) => l.minAmount);
      if (new Set(amounts).size !== amounts.length) throw badRequest('Deux paliers ont le même montant.', undefined, 'duplicate_level');
      const roleIds = [...new Set(levels.map((l) => l.roleId))];
      if (!roleIds.every(isUuid)) throw badRequest('Rôle introuvable.', undefined, 'unknown_role');
      if (roleIds.length) {
        const found = await trx.selectFrom('role').select('id').where('id', 'in', roleIds).execute();
        if (found.length !== roleIds.length) throw badRequest('Rôle introuvable.', undefined, 'unknown_role');
      }
      await trx.deleteFrom('purchase_approval_level').execute();
      if (levels.length) await trx.insertInto('purchase_approval_level').values(levels.map((l) => ({ company_id: t.companyId, min_amount: l.minAmount, role_id: l.roleId }))).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'purchase_approval.levels_updated', data: { levels } });
      return this.levels(trx);
    });
  }

  async settings(t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => ({
      levels: await this.levels(trx),
      roles: await trx.selectFrom('role').select(['id', 'name']).where('key', '!=', 'owner').orderBy('name').execute(),
    }));
  }

  private async notifyApprovers(trx: TenantTrx, t: TenantInfo, d: Doc, level: Level) {
    const to = await trx.selectFrom('membership_role as mr')
      .innerJoin('company_membership as m', (j) => j.onRef('m.id', '=', 'mr.membership_id').onRef('m.company_id', '=', 'mr.company_id'))
      .innerJoin('user_account as u', 'u.id', 'm.user_id')
      .select(['u.email']).distinct().where('mr.role_id', '=', level.roleId).where('m.status', '=', 'active').where('u.id', '!=', t.ctx.userId)
      .where((eb) => eb.or([eb('m.site_ids', 'is', null), sql<boolean>`${d.site_id} = ANY(m.site_ids)`])).execute();
    if (!to.length) return;
    const company = await trx.selectFrom('company').select('name').where('id', '=', t.companyId).executeTakeFirstOrThrow();
    const contact = await trx.selectFrom('contact').select('name').where('id', '=', d.contact_id).executeTakeFirstOrThrow();
    for (const a of to) {
      await this.mail.enqueue(trx, {
        companyId: t.companyId, to: a.email, kind: 'purchase_approval', entityId: d.id, fromName: company.name, createdBy: t.ctx.userId,
        subject: `Achat à approuver — ${contact.name}, ${fcfa(Number(d.total_ttc))}`,
        paragraphs: [`Un ${label(d)} de ${fcfa(Number(d.total_ttc))} TTC (fournisseur ${contact.name}) attend votre approbation pour le palier dès ${fcfa(level.minAmount)}.`, 'Vous pouvez l\'approuver ou le refuser dans Kora.'],
        action: { label: 'Voir les achats à approuver', url: `${config.webUrl}/app/achats/approbations` },
      });
    }
  }

  private async notifyRequester(trx: TenantTrx, t: TenantInfo, d: Doc, approved: boolean, comment?: string | null) {
    if (!d.created_by || d.created_by === t.ctx.userId) return;
    const u = await trx.selectFrom('user_account').select('email').where('id', '=', d.created_by).executeTakeFirst();
    if (!u) return;
    const company = await trx.selectFrom('company').select('name').where('id', '=', t.companyId).executeTakeFirstOrThrow();
    const contact = await trx.selectFrom('contact').select('name').where('id', '=', d.contact_id).executeTakeFirstOrThrow();
    await this.mail.enqueue(trx, {
      companyId: t.companyId, to: u.email, kind: 'purchase_approval', entityId: d.id, fromName: company.name, createdBy: t.ctx.userId,
      subject: `Achat ${approved ? 'approuvé' : 'refusé'} — ${contact.name}, ${fcfa(Number(d.total_ttc))}`,
      paragraphs: [approved ? `Votre ${label(d)} de ${fcfa(Number(d.total_ttc))} TTC (fournisseur ${contact.name}) est approuvé : vous pouvez le valider.` : `Votre ${label(d)} de ${fcfa(Number(d.total_ttc))} TTC (fournisseur ${contact.name}) est refusé.`,
        ...(comment ? [`Commentaire : ${comment}`] : [])],
      action: { label: 'Ouvrir le document', url: `${config.webUrl}/app/achats/${d.id}` },
    });
  }
}
