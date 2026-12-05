import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Selectable } from 'kysely';
import { badRequest, conflict, notFound } from '../../common/errors';
import { isUuid } from '../../common/ids';
import { nextNumber } from '../../common/numbering';
import type { TenantInfo } from '../../common/request-context';
import { assertSiteAccess, inScope, workingSite } from '../../common/sites';
import { config } from '../../config';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import type { ContractPeriodicity, SalesContractLineTable, SalesContractTable } from '../../db/schema';
import { AuditService } from '../audit/audit.service';
import { computeTotals, SalesService } from './sales.service';

export const CONTRACTS = 'contracts';
const SYSTEM_USER = '00000000-0000-0000-0000-000000000000';
/** Durée d'une période en mois. */
export const MONTHS: Record<ContractPeriodicity, number> = { monthly: 1, quarterly: 3, semiannual: 6, yearly: 12 };
export const PERIODICITY_LABEL: Record<ContractPeriodicity, string> = { monthly: 'mensuel', quarterly: 'trimestriel', semiannual: 'semestriel', yearly: 'annuel' };
/** Rattrapage au plus de 24 périodes d'un coup (contrat saisi avec une date de début très ancienne). */
const MAX_CATCH_UP = 24;

const today = () => new Date().toISOString().slice(0, 10);
const fr = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
/** Ajoute des mois en gardant le jour de départ (31 janvier + 1 mois → 28 ou 29 février). */
export function addMonths(date: string, months: number) {
  const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7)) - 1 + months, d = Number(date.slice(8, 10));
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d, last))).toISOString().slice(0, 10);
}
const dayBefore = (date: string) => new Date(Date.parse(date) - 86_400_000).toISOString().slice(0, 10);

type Contract = Selectable<SalesContractTable>;
/** Début et fin de la k-ième période (comptée depuis 0), la fin bornée par la fin du contrat. */
export function period(c: Pick<Contract, 'start_date' | 'end_date' | 'periodicity'>, k: number) {
  const start = addMonths(c.start_date, k * MONTHS[c.periodicity]);
  const end = dayBefore(addMonths(c.start_date, (k + 1) * MONTHS[c.periodicity]));
  return { start, end: c.end_date && c.end_date < end ? c.end_date : end };
}

export interface ContractLineInput { productId?: string | null; description: string; quantity: number; unitPrice: number; discountPct?: number; vatRate: number }
export interface ContractInput {
  contactId: string; title: string; periodicity: ContractPeriodicity; startDate: string; endDate?: string | null; notes?: string | null; lines: ContractLineInput[];
}

/**
 * Contrats et abonnements clients : des lignes facturées à échoir à intervalle régulier. Au début de chaque période,
 * la tournée quotidienne (ou le bouton « Préparer les factures dues ») crée la facture en brouillon, que l'entreprise émet.
 */
@Injectable()
export class ContractsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('Contrats');
  private timer?: NodeJS.Timeout;
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, private readonly sales: SalesService) {}

  // ------------------------------------------------------------------ lecture
  list(t: TenantInfo, status?: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const rows = await inScope(trx.selectFrom('sales_contract as k')
        .innerJoin('contact as c', (j) => j.onRef('c.id', '=', 'k.contact_id').onRef('c.company_id', '=', 'k.company_id'))
        .select(['k.id', 'k.number', 'k.title', 'k.periodicity', 'k.start_date', 'k.end_date', 'k.next_date', 'k.status', 'k.periods_billed', 'c.id as contactId', 'c.name as contactName', 'c.code as contactCode'])
        .$if(!!status && status !== 'all', (q) => q.where('k.status', '=', status as any))
        .orderBy('k.status').orderBy('k.next_date'), t, 'k.site_id').execute();
      const amounts = await this.amounts(trx, rows.map((r) => r.id));
      const drafts = rows.length ? await trx.selectFrom('sales_document').select('contract_id').select((eb) => eb.fn.countAll<string>().as('n'))
        .where('contract_id', 'in', rows.map((r) => r.id)).where('status', '=', 'draft').groupBy('contract_id').execute() : [];
      const draftCount = new Map(drafts.map((d) => [d.contract_id!, Number(d.n)]));
      return rows.map((r) => ({
        id: r.id, number: r.number, title: r.title, periodicity: r.periodicity, startDate: r.start_date, endDate: r.end_date, nextDate: r.status === 'active' ? r.next_date : null,
        status: r.status, periodsBilled: r.periods_billed, contact: { id: r.contactId, name: r.contactName, code: r.contactCode },
        ...(amounts.get(r.id) ?? { totalHt: 0, totalTtc: 0 }), drafts: draftCount.get(r.id) ?? 0,
        due: r.status === 'active' && r.next_date <= today() && (!r.end_date || r.next_date <= r.end_date),
      }));
    });
  }

  /** Montant d'une période (HT et TTC) de chaque contrat. */
  private async amounts(trx: TenantTrx, ids: string[]) {
    const out = new Map<string, { totalHt: number; totalTtc: number }>();
    if (!ids.length) return out;
    const lines = await trx.selectFrom('sales_contract_line').selectAll().where('contract_id', 'in', ids).execute();
    for (const id of ids) {
      const t = computeTotals(lines.filter((l) => l.contract_id === id).map((l) => this.toLine(l)));
      out.set(id, { totalHt: t.ht, totalTtc: t.ttc });
    }
    return out;
  }

  private toLine(l: Selectable<SalesContractLineTable>) {
    return { productId: l.product_id, description: l.description, quantity: Number(l.quantity), unitPrice: Number(l.unit_price), discountPct: Number(l.discount_pct), vatRate: Number(l.vat_rate) };
  }

  get(t: TenantInfo, id: string) {
    return this.db.tenant(t.ctx, (trx) => this.view(trx, t, id));
  }

  private async row(trx: TenantTrx, t: TenantInfo, id: string, lock = false) {
    if (!isUuid(id)) throw notFound('Contrat');
    const c = await trx.selectFrom('sales_contract').selectAll().where('id', '=', id).$if(lock, (q) => q.forUpdate()).executeTakeFirst();
    if (!c) throw notFound('Contrat');
    assertSiteAccess(t, c.site_id);
    return c;
  }

  private async view(trx: TenantTrx, t: TenantInfo, id: string) {
    const c = await this.row(trx, t, id);
    const contact = await trx.selectFrom('contact').select(['id', 'code', 'name', 'email', 'phone']).where('id', '=', c.contact_id).executeTakeFirstOrThrow();
    const lines = await trx.selectFrom('sales_contract_line').selectAll().where('contract_id', '=', id).orderBy('position').execute();
    const invoices = await trx.selectFrom('sales_document').select(['id', 'number', 'status', 'issue_date', 'period_start', 'period_end', 'total_ttc', 'paid_amount', 'credited_amount'])
      .where('contract_id', '=', id).orderBy('period_start', 'desc').execute();
    const totals = computeTotals(lines.map((l) => this.toLine(l)));
    const active = c.status === 'active' && (!c.end_date || c.next_date <= c.end_date);
    return {
      id: c.id, number: c.number, title: c.title, periodicity: c.periodicity, startDate: c.start_date, endDate: c.end_date, status: c.status, notes: c.notes, siteId: c.site_id,
      periodsBilled: c.periods_billed, nextDate: active ? c.next_date : null, nextPeriod: active ? period(c, c.periods_billed) : null,
      contact, totalHt: totals.ht, totalVat: totals.vat, totalTtc: totals.ttc,
      lines: lines.map((l) => ({ id: l.id, ...this.toLine(l) })),
      invoices: invoices.map((i) => ({ id: i.id, number: i.number, status: i.status, issueDate: i.issue_date, periodStart: i.period_start, periodEnd: i.period_end,
        totalTtc: Number(i.total_ttc), paidAmount: Number(i.paid_amount), creditedAmount: Number(i.credited_amount) })),
    };
  }

  // ------------------------------------------------------------------ saisie
  private async assertInput(trx: TenantTrx, input: Partial<ContractInput>) {
    if (input.contactId !== undefined) {
      const c = isUuid(input.contactId) ? await trx.selectFrom('contact').select(['kind', 'archived_at', 'code']).where('id', '=', input.contactId).executeTakeFirst() : undefined;
      if (!c) throw badRequest('Client introuvable.', undefined, 'unknown_contact');
      if (c.archived_at) throw conflict(`Le contact ${c.code} est archivé.`, 'contact_archived');
      if (c.kind === 'supplier') throw badRequest('Ce contact est enregistré comme fournisseur uniquement.', undefined, 'not_a_customer');
    }
    const ids = [...new Set((input.lines ?? []).map((l) => l.productId).filter((x): x is string => !!x))];
    if (ids.length) {
      const found = ids.every(isUuid) ? await trx.selectFrom('product').select('id').where('id', 'in', ids).execute() : [];
      if (found.length !== ids.length) throw badRequest('Un ou plusieurs articles sont introuvables.', undefined, 'unknown_product');
    }
  }

  private async writeLines(trx: TenantTrx, t: TenantInfo, contractId: string, lines: ContractLineInput[]) {
    await trx.deleteFrom('sales_contract_line').where('contract_id', '=', contractId).execute();
    await trx.insertInto('sales_contract_line').values(lines.map((l, i) => ({
      company_id: t.companyId, contract_id: contractId, position: i + 1, product_id: l.productId ?? null, description: l.description,
      quantity: l.quantity, unit_price: l.unitPrice, discount_pct: l.discountPct ?? 0, vat_rate: l.vatRate,
    }))).execute();
  }

  async create(t: TenantInfo, input: ContractInput) {
    const id = await this.db.tenant(t.ctx, async (trx) => {
      await this.assertInput(trx, input);
      const contact = await trx.selectFrom('contact').select('site_id').where('id', '=', input.contactId).executeTakeFirstOrThrow();
      const siteId = workingSite(t) ?? contact.site_id ?? null;
      const number = await nextNumber(trx, t.companyId, 'contract', 'CTR');
      const c = await trx.insertInto('sales_contract').values({
        company_id: t.companyId, number, contact_id: input.contactId, site_id: siteId, title: input.title, periodicity: input.periodicity,
        start_date: input.startDate, end_date: input.endDate ?? null, next_date: input.startDate, notes: input.notes ?? null, created_by: t.ctx.userId,
      }).returning('id').executeTakeFirstOrThrow();
      await this.writeLines(trx, t, c.id, input.lines);
      await this.audit.tenant(trx, t.ctx, { action: 'contract.created', entityType: 'sales_contract', entityId: c.id, data: { number, title: input.title, periodicity: input.periodicity } });
      return c.id;
    });
    return this.get(t, id);
  }

  /** Modifie un contrat ; périodicité et date de début seulement tant qu'aucune période n'a été facturée. */
  async update(t: TenantInfo, id: string, input: Partial<ContractInput>) {
    await this.db.tenant(t.ctx, async (trx) => {
      const c = await this.row(trx, t, id, true);
      if (c.status === 'ended') throw conflict(`Le contrat ${c.number} est terminé.`, 'contract_ended');
      await this.assertInput(trx, input);
      const billed = c.periods_billed > 0;
      if (billed && ((input.periodicity && input.periodicity !== c.periodicity) || (input.startDate && input.startDate !== c.start_date))) {
        throw conflict('La périodicité et la date de début ne changent plus après la première facture : terminez ce contrat et créez-en un nouveau.', 'contract_billed');
      }
      if (billed && input.contactId && input.contactId !== c.contact_id) throw conflict('Le client ne change plus après la première facture.', 'contract_billed');
      const start = input.startDate ?? c.start_date;
      const end = input.endDate !== undefined ? input.endDate : c.end_date;
      if (end && end < start) throw badRequest('La fin du contrat précède son début.', undefined, 'bad_period');
      if (end && billed && end < dayBefore(c.next_date)) throw badRequest(`Des périodes jusqu'au ${fr(dayBefore(c.next_date))} sont déjà facturées : choisissez une fin postérieure.`, undefined, 'end_before_billed');
      const patch: Record<string, unknown> = { updated_at: new Date() };
      if (input.title !== undefined) patch.title = input.title;
      if (input.notes !== undefined) patch.notes = input.notes;
      if (input.contactId !== undefined) patch.contact_id = input.contactId;
      if (input.periodicity !== undefined) patch.periodicity = input.periodicity;
      if (input.startDate !== undefined) { patch.start_date = input.startDate; if (!billed) patch.next_date = input.startDate; }
      if (input.endDate !== undefined) patch.end_date = input.endDate;
      await trx.updateTable('sales_contract').set(patch).where('id', '=', id).execute();
      if (input.lines) await this.writeLines(trx, t, id, input.lines);
      await this.audit.tenant(trx, t.ctx, { action: 'contract.updated', entityType: 'sales_contract', entityId: id, data: { number: c.number, fields: Object.keys(input) } });
    });
    return this.get(t, id);
  }

  /** Suspend ou reprend la facturation ; à la reprise, les périodes de la suspension ne sont pas facturées. */
  async setStatus(t: TenantInfo, id: string, action: 'suspend' | 'resume' | 'end', endDate?: string) {
    await this.db.tenant(t.ctx, async (trx) => {
      const c = await this.row(trx, t, id, true);
      if (c.status === 'ended') throw conflict(`Le contrat ${c.number} est déjà terminé.`, 'contract_ended');
      const patch: Record<string, unknown> = { updated_at: new Date() };
      if (action === 'suspend') {
        if (c.status !== 'active') throw conflict('Ce contrat est déjà suspendu.', 'invalid_state');
        patch.status = 'suspended';
      } else if (action === 'resume') {
        if (c.status !== 'suspended') throw conflict("Ce contrat n'est pas suspendu.", 'invalid_state');
        // Prochaine période : la première qui commence aujourd'hui ou plus tard.
        let k = c.periods_billed;
        while (period(c, k).start < today() && k - c.periods_billed < 1000) k++;
        Object.assign(patch, { status: 'active', periods_billed: k, next_date: period(c, k).start });
      } else {
        const end = endDate ?? today();
        if (end < dayBefore(c.next_date)) throw badRequest(`Des périodes jusqu'au ${fr(dayBefore(c.next_date))} sont déjà facturées : choisissez une fin postérieure.`, undefined, 'end_before_billed');
        if (end < c.start_date) throw badRequest('La fin du contrat précède son début.', undefined, 'bad_period');
        patch.end_date = end;
        // Terminé tout de suite si plus aucune période n'est à facturer ; sinon à la dernière facture.
        if (c.next_date > end) patch.status = 'ended';
      }
      await trx.updateTable('sales_contract').set(patch).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: `contract.${action === 'end' ? 'ended' : action === 'suspend' ? 'suspended' : 'resumed'}`, entityType: 'sales_contract', entityId: id, data: { number: c.number, endDate: patch.end_date } });
    });
    return this.get(t, id);
  }

  // ------------------------------------------------------------------ facturation
  /** Prépare en brouillon les factures des périodes arrivées (début de période atteint) de tous les contrats actifs. */
  private async generate(trx: TenantTrx, t: TenantInfo, createdBy: string | null, onlyId?: string) {
    const now = today();
    const due = await trx.selectFrom('sales_contract').selectAll().where('status', '=', 'active').where('next_date', '<=', now)
      .$if(!!onlyId, (q) => q.where('id', '=', onlyId!)).orderBy('next_date').forUpdate().execute();
    const created: { id: string; contract: string; periodStart: string; totalTtc: number }[] = [];
    for (const c of due) {
      const lines = (await trx.selectFrom('sales_contract_line as l').leftJoin('product as p', (j) => j.onRef('p.id', '=', 'l.product_id').onRef('p.company_id', '=', 'l.company_id'))
        .selectAll('l').select('p.unit').where('l.contract_id', '=', c.id).orderBy('l.position').execute());
      let k = c.periods_billed;
      for (let n = 0; n < MAX_CATCH_UP; n++, k++) {
        const p = period(c, k);
        if (p.start > now || (c.end_date && p.start > c.end_date)) break;
        if (!lines.length) break;
        const exists = await trx.selectFrom('sales_document').select('id').where('contract_id', '=', c.id).where('period_start', '=', p.start).executeTakeFirst();
        if (!exists) {
          const note = `Période du ${fr(p.start)} au ${fr(p.end)} — ${c.title} (contrat ${c.number}, ${PERIODICITY_LABEL[c.periodicity]}).`;
          const d = await this.sales.draftFromContract(trx, t, {
            contractId: c.id, contactId: c.contact_id, siteId: c.site_id, issueDate: now, periodStart: p.start, periodEnd: p.end, createdBy,
            notes: c.notes ? `${note}\n\n${c.notes}` : note,
            lines: lines.map((l) => ({ ...this.toLine(l), unit: l.unit ?? null })),
          });
          created.push({ id: d.id, contract: c.number, periodStart: p.start, totalTtc: d.totalTtc });
        }
      }
      const next = period(c, k).start;
      const ended = !!c.end_date && next > c.end_date;
      await trx.updateTable('sales_contract').set({ periods_billed: k, next_date: next, ...(ended ? { status: 'ended' } : {}), updated_at: new Date() }).where('id', '=', c.id).execute();
    }
    return created;
  }

  /** Bouton « Préparer les factures dues » (tous les contrats, ou un seul). */
  async run(t: TenantInfo, contractId?: string) {
    if (contractId && !isUuid(contractId)) throw notFound('Contrat');
    const created = await this.db.tenant(t.ctx, (trx) => this.generate(trx, t, t.ctx.userId, contractId));
    return { created: created.length, invoices: created };
  }

  /** Factures de contrats encore en brouillon, à vérifier puis émettre. */
  drafts(t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => (await inScope(trx.selectFrom('sales_document as d')
      .innerJoin('sales_contract as k', (j) => j.onRef('k.id', '=', 'd.contract_id').onRef('k.company_id', '=', 'd.company_id'))
      .innerJoin('contact as c', (j) => j.onRef('c.id', '=', 'd.contact_id').onRef('c.company_id', '=', 'd.company_id'))
      .select(['d.id', 'd.issue_date', 'd.period_start', 'd.period_end', 'd.total_ttc', 'k.id as contractId', 'k.number as contractNumber', 'k.title', 'c.name as contactName'])
      .where('d.status', '=', 'draft').where('d.type', '=', 'invoice').orderBy('d.period_start').orderBy('c.name'), t, 'd.site_id').execute())
      .map((r) => ({ id: r.id, issueDate: r.issue_date, periodStart: r.period_start, periodEnd: r.period_end, totalTtc: Number(r.total_ttc),
        contract: { id: r.contractId, number: r.contractNumber, title: r.title }, contactName: r.contactName })));
  }

  // ------------------------------------------------------------------ tournée quotidienne
  /** Tournée d'une entreprise, sans utilisateur connecté. */
  async runCompany(companyId: string) {
    const ctx = { companyId, userId: SYSTEM_USER, actorType: 'platform' as const };
    return this.db.tenant(ctx, async (trx) => {
      const features = new Set((await trx.selectFrom('company_feature').select('feature').execute()).map((f) => f.feature));
      if (!features.has(CONTRACTS)) return 0;
      const t = { ctx, companyId, features, siteId: null, allowedSiteIds: null, permissions: new Set<string>(), disabledModules: new Set<string>() } as unknown as TenantInfo;
      return (await this.generate(trx, t, null)).length;
    });
  }

  async runAll() {
    const companies = await this.db.platform((trx) => trx.selectFrom('sales_contract as k')
      .innerJoin('company_feature as f', (j) => j.onRef('f.company_id', '=', 'k.company_id').on('f.feature', '=', CONTRACTS))
      .innerJoin('company as c', 'c.id', 'k.company_id').select('k.company_id').distinct()
      .where('k.status', '=', 'active').where('k.next_date', '<=', today()).where('c.status', '=', 'active').execute());
    let created = 0;
    for (const c of companies) {
      try { created += await this.runCompany(c.company_id); } catch (e) { this.logger.error(e); }
    }
    return { companies: companies.length, created };
  }

  onApplicationBootstrap() {
    if (!config.jobs.enabled) return;
    this.timer = setInterval(() => { this.runAll().catch((e) => this.logger.error(e)); }, 30 * 60_000);
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
}
