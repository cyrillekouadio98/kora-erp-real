import { Injectable } from '@nestjs/common';
import { Selectable } from 'kysely';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors';
import { isUuid } from '../../common/ids';
import { nextNumber } from '../../common/numbering';
import type { TenantInfo } from '../../common/request-context';
import { assertSiteAccess, inScope, workingSite } from '../../common/sites';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import type { ProjectTable } from '../../db/schema';
import { AccountingService } from '../accounting/accounting.service';
import { AuditService } from '../audit/audit.service';
import { MONTHLY_HOURS } from '../payroll/payroll.calc';
import { SalesService } from './sales.service';

export const PROJECTS = 'projects';
type Project = Selectable<ProjectTable>;
export type AttachKind = 'invoice' | 'purchase' | 'stock' | 'expense';

const today = () => new Date().toISOString().slice(0, 10);
const fr = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
const r2 = (n: number) => Math.round(n * 100) / 100;
/** Un an après une date (29 février → 28 février). */
const addYear = (d: string) => { const y = Number(d.slice(0, 4)) + 1; const md = d.slice(5) === '02-29' ? '02-28' : d.slice(5); return `${y}-${md}`; };
const money = (n: number) => `${Math.round(n).toLocaleString('fr-FR').replace(/ | /g, ' ')} FCFA`;
const name = (e: { first_name: string; last_name: string }) => `${e.first_name} ${e.last_name}`;

export interface ProjectInput {
  contactId: string; title: string; billingMode: 'fixed' | 'time'; fixedAmount?: number | null; hourlyRate?: number | null; vatRate: number;
  budgetHours?: number | null; startDate: string; endDate?: string | null; notes?: string | null;
  /** Retenue de garantie (% du TTC de chaque facture) et avance de démarrage (% du forfait, remboursée au prorata). */
  retentionPct?: number | null; advancePct?: number | null; receptionDate?: string | null; retentionReleaseDate?: string | null;
}
export interface TimeInput { projectId: string; employeeId?: string | null; date: string; hours: number; note?: string | null; billable?: boolean }

/** Source du coût horaire d'un employé : saisi, d'après son dernier bulletin (coût employeur), d'après son salaire fixe, ou inconnu. */
export type RateSource = 'set' | 'payslip' | 'salary' | 'none';

/**
 * Projets et suivi du temps : un projet est facturé au forfait (jalons en % du montant) ou en régie (heures × taux horaire).
 * Son coût réunit les heures × coût horaire, les factures fournisseurs, les notes de frais et les sorties de stock rattachées.
 * Droits : les ventes (consulter, créer, modifier) ; coûts et marge pour qui valide les ventes. Chacun saisit ses propres heures,
 * un responsable (valide les ventes ou gère les employés) celles de toute l'équipe.
 */
@Injectable()
export class ProjectsService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, private readonly sales: SalesService, private readonly accounting: AccountingService) {}

  /** Voit les coûts (taux horaires, achats, marge) : qui valide les ventes. */
  static seesCosts(t: TenantInfo) { return t.permissions.has('sales.validate'); }
  /** Saisit les heures de toute l'équipe : qui valide les ventes ou gère les fiches employés (responsables). */
  static managesTime(t: TenantInfo) { return t.permissions.has('sales.validate') || t.permissions.has('employees.update'); }

  // ------------------------------------------------------------------ lecture
  private async row(trx: TenantTrx, t: TenantInfo, id: string, lock = false) {
    if (!isUuid(id)) throw notFound('Projet');
    const p = await trx.selectFrom('project').selectAll().where('id', '=', id).$if(lock, (q) => q.forUpdate()).executeTakeFirst();
    if (!p) throw notFound('Projet');
    assertSiteAccess(t, p.site_id);
    return p;
  }

  /** Coût horaire de chaque employé : saisi, sinon coût employeur du dernier bulletin validé, sinon salaire fixe, ramenés à l'heure (173,33 h). */
  private async rates(trx: TenantTrx, ids: string[]) {
    const out = new Map<string, { rate: number; source: RateSource }>();
    if (!ids.length) return out;
    const set = await trx.selectFrom('project_cost_rate').select(['employee_id', 'hourly_cost']).where('employee_id', 'in', ids).execute();
    for (const s of set) out.set(s.employee_id, { rate: Number(s.hourly_cost), source: 'set' });
    const rest = ids.filter((id) => !out.has(id));
    if (rest.length) {
      const slips = await trx.selectFrom('payslip as s').innerJoin('payroll_run as r', (j) => j.onRef('r.id', '=', 's.run_id').onRef('r.company_id', '=', 's.company_id'))
        .select(['s.employee_id', 's.employer_cost', 'r.period']).where('s.employee_id', 'in', rest).where('r.status', '=', 'validated').orderBy('r.period', 'desc').execute();
      for (const s of slips) if (!out.has(s.employee_id)) out.set(s.employee_id, { rate: r2(Number(s.employer_cost) / MONTHLY_HOURS), source: 'payslip' });
    }
    const still = ids.filter((id) => !out.has(id));
    if (still.length) {
      const emps = await trx.selectFrom('employee').select(['id', 'base_salary', 'housing_allowance', 'transport_allowance', 'other_allowances']).where('id', 'in', still).execute();
      for (const e of emps) {
        const monthly = Number(e.base_salary) + Number(e.housing_allowance) + Number(e.transport_allowance) + Number(e.other_allowances);
        out.set(e.id, monthly > 0 ? { rate: r2(monthly / MONTHLY_HOURS), source: 'salary' } : { rate: 0, source: 'none' });
      }
    }
    return out;
  }

  /** Chiffres de chaque projet : heures, chiffre d'affaires facturé, coûts par nature (montants HT en francs CFA). */
  private async figures(trx: TenantTrx, projects: Project[]) {
    const ids = projects.map((p) => p.id);
    const out = new Map<string, {
      hours: number; billableHours: number; unbilledHours: number; revenue: number; drafts: number; invoicedPct: number;
      costs: { labour: number; purchases: number; expenses: number; stock: number; total: number }; labourComplete: boolean;
    }>();
    if (!ids.length) return out;
    const entries = await trx.selectFrom('project_time_entry').select(['project_id', 'employee_id', 'hours', 'billable', 'invoice_id']).where('project_id', 'in', ids).execute();
    const rates = await this.rates(trx, [...new Set(entries.map((e) => e.employee_id))]);
    const invoices = await trx.selectFrom('sales_document').select(['id', 'project_id', 'status', 'total_ht']).where('project_id', 'in', ids).where('type', '=', 'invoice').execute();
    const issued = invoices.filter((i) => i.status !== 'draft');
    const credits = issued.length ? await trx.selectFrom('sales_document').select(['source_invoice_id', 'total_ht'])
      .where('type', '=', 'credit_note').where('status', '<>', 'draft').where('source_invoice_id', 'in', issued.map((i) => i.id)).execute() : [];
    const invoiceProject = new Map(issued.map((i) => [i.id, i.project_id!]));
    const sumBy = async (rows: { project_id?: string | null; v: string | number | null }[]) => {
      const m = new Map<string, number>();
      for (const r of rows) if (r.project_id) m.set(r.project_id, (m.get(r.project_id) ?? 0) + Number(r.v ?? 0));
      return m;
    };
    const purchases = await sumBy(await trx.selectFrom('purchase_document').select(['project_id', 'total_ht as v']).where('project_id', 'in', ids).where('type', '=', 'invoice').where('status', '<>', 'draft').execute());
    const expenses = await sumBy(await trx.selectFrom('expense_claim').select(['project_id', 'amount as v']).where('project_id', 'in', ids).where('status', 'in', ['approved', 'paid']).execute());
    const stock = await sumBy(await trx.selectFrom('stock_document').select(['project_id', 'total_value as v']).where('project_id', 'in', ids).where('type', '=', 'issue').where('status', '=', 'done').execute());
    const milestones = await trx.selectFrom('project_milestone as m').leftJoin('sales_document as d', (j) => j.onRef('d.id', '=', 'm.invoice_id').onRef('d.company_id', '=', 'm.company_id'))
      .select(['m.project_id', 'm.pct', 'd.status']).where('m.project_id', 'in', ids).where('m.invoice_id', 'is not', null).execute();
    for (const p of projects) {
      const mine = entries.filter((e) => e.project_id === p.id);
      const hours = mine.reduce((s, e) => s + Number(e.hours), 0);
      const billable = mine.filter((e) => e.billable);
      const labour = mine.reduce((s, e) => s + Number(e.hours) * (rates.get(e.employee_id)?.rate ?? 0), 0);
      const revenue = issued.filter((i) => i.project_id === p.id).reduce((s, i) => s + Number(i.total_ht), 0)
        - credits.filter((c) => invoiceProject.get(c.source_invoice_id!) === p.id).reduce((s, c) => s + Number(c.total_ht), 0);
      const costs = { labour: Math.round(labour), purchases: Math.round(purchases.get(p.id) ?? 0), expenses: Math.round(expenses.get(p.id) ?? 0), stock: Math.round(stock.get(p.id) ?? 0), total: 0 };
      costs.total = costs.labour + costs.purchases + costs.expenses + costs.stock;
      out.set(p.id, {
        hours: r2(hours), billableHours: r2(billable.reduce((s, e) => s + Number(e.hours), 0)),
        unbilledHours: r2(billable.filter((e) => !e.invoice_id).reduce((s, e) => s + Number(e.hours), 0)),
        revenue: Math.round(revenue), drafts: invoices.filter((i) => i.project_id === p.id && i.status === 'draft').length,
        invoicedPct: r2(milestones.filter((m) => m.project_id === p.id).reduce((s, m) => s + Number(m.pct), 0)),
        costs, labourComplete: mine.every((e) => (rates.get(e.employee_id)?.source ?? 'none') !== 'none'),
      });
    }
    return out;
  }

  /** Reste à facturer : régie, heures facturables non facturées × taux ; forfait, part du montant dont le jalon n'est pas facturé. */
  private toInvoice(p: Project, f: { unbilledHours: number; invoicedPct: number }) {
    return p.billing_mode === 'time' ? Math.round(f.unbilledHours * Number(p.hourly_rate)) : Math.round(Number(p.fixed_amount) * Math.max(0, 100 - f.invoicedPct) / 100);
  }

  /** Total contractuel : forfait, montant HT ; régie, heures facturables × taux. */
  private contractAmount(p: Project, f: { billableHours: number }) {
    return p.billing_mode === 'fixed' ? Number(p.fixed_amount) : Math.round(f.billableHours * Number(p.hourly_rate));
  }

  list(t: TenantInfo, status?: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const rows = await inScope(trx.selectFrom('project as p')
        .innerJoin('contact as c', (j) => j.onRef('c.id', '=', 'p.contact_id').onRef('c.company_id', '=', 'p.company_id'))
        .selectAll('p').select(['c.name as contactName', 'c.code as contactCode'])
        .$if(!!status && status !== 'all', (q) => q.where('p.status', '=', status as any))
        .orderBy('p.status').orderBy('p.start_date', 'desc'), t, 'p.site_id').execute();
      const figures = await this.figures(trx, rows);
      const costs = ProjectsService.seesCosts(t);
      return rows.map((p) => {
        const f = figures.get(p.id)!;
        return {
          id: p.id, number: p.number, title: p.title, status: p.status, billingMode: p.billing_mode, startDate: p.start_date, endDate: p.end_date,
          contact: { id: p.contact_id, name: p.contactName, code: p.contactCode },
          fixedAmount: p.fixed_amount === null ? null : Number(p.fixed_amount), hourlyRate: p.hourly_rate === null ? null : Number(p.hourly_rate),
          budgetHours: p.budget_hours === null ? null : Number(p.budget_hours), hours: f.hours, revenue: f.revenue, toInvoice: this.toInvoice(p, f), drafts: f.drafts,
          ...(costs ? { cost: f.costs.total, margin: f.revenue - f.costs.total } : {}),
        };
      });
    });
  }

  /** Projets en cours, pour les listes de choix (saisie des heures, notes de frais) : ouvert à tous les utilisateurs. */
  options(t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => (await inScope(trx.selectFrom('project as p')
      .innerJoin('contact as c', (j) => j.onRef('c.id', '=', 'p.contact_id').onRef('c.company_id', '=', 'p.company_id'))
      .select(['p.id', 'p.number', 'p.title', 'p.billing_mode', 'c.name as contactName']).where('p.status', '=', 'active').orderBy('p.number', 'desc'), t, 'p.site_id').execute())
      .map((p) => ({ id: p.id, number: p.number, title: p.title, billingMode: p.billing_mode, contactName: p.contactName })));
  }

  get(t: TenantInfo, id: string) {
    return this.db.tenant(t.ctx, (trx) => this.view(trx, t, id));
  }

  private async view(trx: TenantTrx, t: TenantInfo, id: string) {
    const p = await this.row(trx, t, id);
    const costs = ProjectsService.seesCosts(t);
    const contact = await trx.selectFrom('contact').select(['id', 'code', 'name', 'email', 'phone']).where('id', '=', p.contact_id).executeTakeFirstOrThrow();
    const f = (await this.figures(trx, [p])).get(p.id)!;
    const milestones = await trx.selectFrom('project_milestone as m').leftJoin('sales_document as d', (j) => j.onRef('d.id', '=', 'm.invoice_id').onRef('d.company_id', '=', 'm.company_id'))
      .select(['m.id', 'm.label', 'm.pct', 'm.invoice_id', 'd.number', 'd.status']).where('m.project_id', '=', id).orderBy('m.position').execute();
    const invoices = await trx.selectFrom('sales_document').select(['id', 'number', 'status', 'issue_date', 'total_ht', 'total_ttc', 'paid_amount', 'retention_pct', 'retention_amount', 'retention_held', 'advance_recovery'])
      .where('project_id', '=', id).where('type', '=', 'invoice').orderBy('issue_date', 'desc').orderBy('created_at', 'desc').execute();
    const entries = await trx.selectFrom('project_time_entry as e').innerJoin('employee as m', (j) => j.onRef('m.id', '=', 'e.employee_id').onRef('m.company_id', '=', 'e.company_id'))
      .leftJoin('sales_document as d', (j) => j.onRef('d.id', '=', 'e.invoice_id').onRef('d.company_id', '=', 'e.company_id'))
      .select(['e.id', 'e.date', 'e.hours', 'e.note', 'e.billable', 'e.employee_id', 'e.invoice_id', 'd.number as invoiceNumber', 'm.first_name', 'm.last_name'])
      .where('e.project_id', '=', id).orderBy('e.date', 'desc').orderBy('e.created_at', 'desc').limit(300).execute();
    const team = await trx.selectFrom('project_time_entry as e').innerJoin('employee as m', (j) => j.onRef('m.id', '=', 'e.employee_id').onRef('m.company_id', '=', 'e.company_id'))
      .select(['e.employee_id', 'm.first_name', 'm.last_name']).select((eb) => eb.fn.sum<string>('e.hours').as('hours'))
      .where('e.project_id', '=', id).groupBy(['e.employee_id', 'm.first_name', 'm.last_name']).orderBy('hours', 'desc').execute();
    const rates = costs ? await this.rates(trx, team.map((m) => m.employee_id)) : new Map();
    const docs = costs ? {
      purchases: (await trx.selectFrom('purchase_document as d').innerJoin('contact as c', (j) => j.onRef('c.id', '=', 'd.contact_id').onRef('c.company_id', '=', 'd.company_id'))
        .select(['d.id', 'd.number', 'd.supplier_ref', 'd.status', 'd.issue_date', 'd.total_ht', 'c.name']).where('d.project_id', '=', id).where('d.type', '=', 'invoice').orderBy('d.issue_date', 'desc').execute())
        .map((d) => ({ id: d.id, number: d.number, ref: d.supplier_ref, status: d.status, date: d.issue_date, amount: Number(d.total_ht), label: d.name, counted: d.status !== 'draft' })),
      stock: (await trx.selectFrom('stock_document').select(['id', 'number', 'status', 'date', 'total_value', 'notes']).where('project_id', '=', id).where('type', '=', 'issue').orderBy('date', 'desc').execute())
        .map((d) => ({ id: d.id, number: d.number, status: d.status, date: d.date, amount: Number(d.total_value), label: d.notes, counted: d.status === 'done' })),
      expenses: (await trx.selectFrom('expense_claim as e').innerJoin('user_account as u', 'u.id', 'e.user_id')
        .select(['e.id', 'e.code', 'e.status', 'e.date', 'e.amount', 'e.label', 'u.full_name']).where('e.project_id', '=', id).orderBy('e.date', 'desc').execute())
        .map((d) => ({ id: d.id, number: d.code, status: d.status, date: d.date, amount: Number(d.amount), label: `${d.label} — ${d.full_name}`, counted: d.status === 'approved' || d.status === 'paid' })),
    } : null;
    const amount = this.contractAmount(p, f);
    return {
      id: p.id, number: p.number, title: p.title, status: p.status, billingMode: p.billing_mode, siteId: p.site_id,
      fixedAmount: p.fixed_amount === null ? null : Number(p.fixed_amount), hourlyRate: p.hourly_rate === null ? null : Number(p.hourly_rate), vatRate: Number(p.vat_rate),
      budgetHours: p.budget_hours === null ? null : Number(p.budget_hours), startDate: p.start_date, endDate: p.end_date, notes: p.notes, contact,
      hours: { total: f.hours, billable: f.billableHours, unbilled: f.unbilledHours },
      revenue: f.revenue, toInvoice: this.toInvoice(p, f), amount, invoicedPct: f.invoicedPct,
      milestones: milestones.map((m) => ({ id: m.id, label: m.label, pct: Number(m.pct), amount: Math.round(Number(p.fixed_amount ?? 0) * Number(m.pct) / 100),
        invoice: m.invoice_id ? { id: m.invoice_id, number: m.number, status: m.status } : null })),
      invoices: invoices.map((i) => ({ id: i.id, number: i.number, status: i.status, issueDate: i.issue_date, totalHt: Number(i.total_ht), totalTtc: Number(i.total_ttc), paidAmount: Number(i.paid_amount),
        retention: i.status === 'draft' ? Math.round(Number(i.total_ttc) * Number(i.retention_pct ?? 0) / 100) : Number(i.retention_amount ?? 0), retentionHeld: Number(i.retention_held ?? 0),
        advanceRecovery: Number(i.advance_recovery ?? 0), isAdvance: i.id === p.advance_invoice_id })),
      retention: p.retention_pct ? {
        pct: Number(p.retention_pct), receptionDate: p.reception_date, releaseDate: p.retention_release_date, releasedAt: p.retention_released_at,
        retained: invoices.filter((i) => i.status !== 'draft').reduce((s, i) => s + Number(i.retention_amount ?? 0), 0),
        held: invoices.reduce((s, i) => s + Number(i.retention_held ?? 0), 0),
        due: !p.retention_released_at && !!p.retention_release_date && p.retention_release_date <= today(),
      } : null,
      advance: p.advance_pct ? {
        pct: Number(p.advance_pct), amount: Math.round(Number(p.fixed_amount ?? 0) * Number(p.advance_pct) / 100),
        invoice: p.advance_invoice_id ? invoices.filter((i) => i.id === p.advance_invoice_id).map((i) => ({ id: i.id, number: i.number, status: i.status }))[0] ?? null : null,
        ...(await this.advance(trx, p).then((a) => (a ? { recovered: a.recovered, remaining: a.remaining } : { recovered: 0, remaining: 0 }))),
      } : null,
      team: team.map((m) => {
        const r = rates.get(m.employee_id);
        return { employeeId: m.employee_id, name: name(m), hours: r2(Number(m.hours)), ...(costs ? { rate: r?.rate ?? 0, rateSource: r?.source ?? 'none', cost: Math.round(Number(m.hours) * (r?.rate ?? 0)) } : {}) };
      }),
      entries: entries.map((e) => ({ id: e.id, date: e.date, hours: Number(e.hours), note: e.note, billable: e.billable, employeeId: e.employee_id, employee: name(e),
        invoice: e.invoice_id ? { id: e.invoice_id, number: e.invoiceNumber } : null })),
      ...(costs ? { costs: f.costs, labourComplete: f.labourComplete, margin: f.revenue - f.costs.total, documents: docs,
        forecastMargin: amount - f.costs.total } : {}),
    };
  }

  // ------------------------------------------------------------------ saisie
  private async assertContact(trx: TenantTrx, contactId: string) {
    const c = isUuid(contactId) ? await trx.selectFrom('contact').select(['kind', 'archived_at', 'code', 'site_id']).where('id', '=', contactId).executeTakeFirst() : undefined;
    if (!c) throw badRequest('Client introuvable.', undefined, 'unknown_contact');
    if (c.archived_at) throw conflict(`Le contact ${c.code} est archivé.`, 'contact_archived');
    if (c.kind === 'supplier') throw badRequest('Ce contact est enregistré comme fournisseur uniquement.', undefined, 'not_a_customer');
    return c;
  }

  private billing(input: Partial<ProjectInput>, current?: Project) {
    const mode = input.billingMode ?? current?.billing_mode;
    const fixed = input.fixedAmount !== undefined ? input.fixedAmount : current?.fixed_amount === undefined || current?.fixed_amount === null ? null : Number(current.fixed_amount);
    const rate = input.hourlyRate !== undefined ? input.hourlyRate : current?.hourly_rate === undefined || current?.hourly_rate === null ? null : Number(current.hourly_rate);
    if (mode === 'fixed' && !fixed) throw badRequest('Indiquez le montant du forfait (HT).', undefined, 'fixed_amount_required');
    if (mode === 'time' && !rate) throw badRequest('Indiquez le taux horaire facturé (HT).', undefined, 'hourly_rate_required');
    return { fixed_amount: mode === 'fixed' ? fixed : null, hourly_rate: mode === 'time' ? rate : null };
  }

  async create(t: TenantInfo, input: ProjectInput & { milestones?: { label: string; pct: number }[] }) {
    const id = await this.db.tenant(t.ctx, async (trx) => {
      const contact = await this.assertContact(trx, input.contactId);
      const number = await nextNumber(trx, t.companyId, 'project', 'PRJ');
      const p = await trx.insertInto('project').values({
        company_id: t.companyId, number, contact_id: input.contactId, site_id: workingSite(t) ?? contact.site_id ?? null, title: input.title, billing_mode: input.billingMode,
        ...this.billing(input), vat_rate: input.vatRate, budget_hours: input.budgetHours ?? null, start_date: input.startDate, end_date: input.endDate ?? null,
        notes: input.notes ?? null, created_by: t.ctx.userId, ...this.guarantees(input, input.billingMode),
      }).returning('id').executeTakeFirstOrThrow();
      if (input.billingMode === 'fixed' && input.milestones?.length) await this.writeMilestones(trx, t, p.id, input.milestones);
      await this.audit.tenant(trx, t.ctx, { action: 'project.created', entityType: 'project', entityId: p.id, data: { number, title: input.title, billingMode: input.billingMode } });
      return p.id;
    });
    return this.get(t, id);
  }

  async update(t: TenantInfo, id: string, input: Partial<ProjectInput>) {
    await this.db.tenant(t.ctx, async (trx) => {
      const p = await this.row(trx, t, id, true);
      if (input.contactId && input.contactId !== p.contact_id) {
        await this.assertContact(trx, input.contactId);
        const billed = await trx.selectFrom('sales_document').select('id').where('project_id', '=', id).executeTakeFirst();
        if (billed) throw conflict('Le client ne change plus une fois une facture établie pour ce projet.', 'project_billed');
      }
      if (input.billingMode && input.billingMode !== p.billing_mode) {
        const billed = await trx.selectFrom('sales_document').select('id').where('project_id', '=', id).executeTakeFirst();
        if (billed) throw conflict('Le mode de facturation ne change plus une fois une facture établie pour ce projet.', 'project_billed');
      }
      const start = input.startDate ?? p.start_date;
      const end = input.endDate !== undefined ? input.endDate : p.end_date;
      if (end && end < start) throw badRequest('La fin du projet précède son début.', undefined, 'bad_period');
      const patch: Record<string, unknown> = { ...this.billing(input, p) };
      if (input.billingMode !== undefined) patch.billing_mode = input.billingMode;
      if (input.contactId !== undefined) patch.contact_id = input.contactId;
      if (input.title !== undefined) patch.title = input.title;
      if (input.vatRate !== undefined) patch.vat_rate = input.vatRate;
      if (input.budgetHours !== undefined) patch.budget_hours = input.budgetHours;
      if (input.startDate !== undefined) patch.start_date = input.startDate;
      if (input.endDate !== undefined) patch.end_date = input.endDate;
      if (input.notes !== undefined) patch.notes = input.notes;
      if (input.advancePct !== undefined && p.advance_invoice_id && input.advancePct !== (p.advance_pct === null ? null : Number(p.advance_pct))) {
        throw conflict("L'avance de démarrage est déjà facturée : son taux ne change plus.", 'advance_invoiced');
      }
      if (input.retentionPct !== undefined && p.retention_released_at) throw conflict('La retenue de garantie de ce projet est déjà libérée.', 'retention_released');
      Object.assign(patch, this.guarantees(input, (input.billingMode ?? p.billing_mode), p));
      await trx.updateTable('project').set(patch).where('id', '=', id).execute();
      if ((input.billingMode ?? p.billing_mode) === 'time') await trx.deleteFrom('project_milestone').where('project_id', '=', id).where('invoice_id', 'is', null).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'project.updated', entityType: 'project', entityId: id, data: { number: p.number, fields: Object.keys(input) } });
    });
    return this.get(t, id);
  }

  async setStatus(t: TenantInfo, id: string, status: 'active' | 'closed') {
    await this.db.tenant(t.ctx, async (trx) => {
      const p = await this.row(trx, t, id, true);
      if (p.status === status) throw conflict(status === 'closed' ? 'Ce projet est déjà clos.' : 'Ce projet est déjà en cours.', 'invalid_state');
      await trx.updateTable('project').set({ status }).where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: status === 'closed' ? 'project.closed' : 'project.reopened', entityType: 'project', entityId: id, data: { number: p.number } });
    });
    return this.get(t, id);
  }

  /** Supprime un projet vide (ni heures, ni facture, ni document rattaché). */
  async remove(t: TenantInfo, id: string) {
    await this.db.tenant(t.ctx, async (trx) => {
      const p = await this.row(trx, t, id, true);
      const used = await Promise.all([
        trx.selectFrom('project_time_entry').select('id').where('project_id', '=', id).executeTakeFirst(),
        trx.selectFrom('sales_document').select('id').where('project_id', '=', id).executeTakeFirst(),
        trx.selectFrom('purchase_document').select('id').where('project_id', '=', id).executeTakeFirst(),
        trx.selectFrom('stock_document').select('id').where('project_id', '=', id).executeTakeFirst(),
        trx.selectFrom('expense_claim').select('id').where('project_id', '=', id).executeTakeFirst(),
      ]);
      if (used.some(Boolean)) throw conflict('Ce projet a des heures, des factures ou des documents rattachés : clôturez-le plutôt.', 'project_in_use');
      await trx.deleteFrom('project').where('id', '=', id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'project.deleted', entityType: 'project', entityId: id, data: { number: p.number } });
    });
    return { deleted: true };
  }

  // ------------------------------------------------------------------ jalons (forfait)
  /** Remplace les jalons non facturés ; les jalons déjà facturés restent. Le total ne dépasse pas 100 %. */
  private async writeMilestones(trx: TenantTrx, t: TenantInfo, projectId: string, list: { label: string; pct: number }[]) {
    const kept = await trx.selectFrom('project_milestone').select(['pct', 'position']).where('project_id', '=', projectId).where('invoice_id', 'is not', null).execute();
    const total = kept.reduce((s, m) => s + Number(m.pct), 0) + list.reduce((s, m) => s + m.pct, 0);
    if (total > 100.001) throw badRequest(`Les jalons dépassent 100 % du forfait (${r2(total)} %).`, undefined, 'milestones_over_100');
    await trx.deleteFrom('project_milestone').where('project_id', '=', projectId).where('invoice_id', 'is', null).execute();
    const start = kept.reduce((s, m) => Math.max(s, m.position), 0);
    if (list.length) await trx.insertInto('project_milestone').values(list.map((m, i) => ({ company_id: t.companyId, project_id: projectId, position: start + i + 1, label: m.label, pct: m.pct }))).execute();
  }

  async setMilestones(t: TenantInfo, id: string, list: { label: string; pct: number }[]) {
    await this.db.tenant(t.ctx, async (trx) => {
      const p = await this.row(trx, t, id, true);
      if (p.billing_mode !== 'fixed') throw conflict('Les jalons concernent les projets au forfait.', 'not_fixed_price');
      await this.writeMilestones(trx, t, id, list);
      await this.audit.tenant(trx, t.ctx, { action: 'project.milestones_updated', entityType: 'project', entityId: id, data: { number: p.number, milestones: list } });
    });
    return this.get(t, id);
  }

  /** Colonnes retenue / avance / réception d'un projet ; la libération est prévue un an après la réception, sauf date choisie. */
  private guarantees(input: Partial<ProjectInput>, mode: 'fixed' | 'time', current?: Project) {
    const out: Record<string, unknown> = {};
    if (input.retentionPct !== undefined) out.retention_pct = input.retentionPct;
    if (input.advancePct !== undefined) {
      if (input.advancePct && mode !== 'fixed') throw badRequest("L'avance de démarrage concerne les projets au forfait.", undefined, 'advance_fixed_only');
      out.advance_pct = input.advancePct;
    } else if (mode !== 'fixed' && current?.advance_pct && !current.advance_invoice_id) out.advance_pct = null;
    if (input.receptionDate !== undefined) out.reception_date = input.receptionDate;
    if (input.retentionReleaseDate !== undefined) out.retention_release_date = input.retentionReleaseDate;
    else if (input.receptionDate && !current?.retention_release_date) out.retention_release_date = addYear(input.receptionDate);
    const reception = (out.reception_date ?? current?.reception_date ?? null) as string | null;
    const release = (out.retention_release_date ?? current?.retention_release_date ?? null) as string | null;
    if (reception && release && release < reception) throw badRequest('La libération de la retenue précède la réception des travaux.', undefined, 'bad_release_date');
    return out;
  }

  /** Avance de démarrage : montant HT, montant déjà remboursé par les situations (HT). */
  private async advance(trx: TenantTrx, p: Project) {
    if (!p.advance_pct || !p.advance_invoice_id) return null;
    const amount = Math.round(Number(p.fixed_amount) * Number(p.advance_pct) / 100);
    const r = await trx.selectFrom('sales_document').select((eb) => eb.fn.sum<string>('advance_recovery').as('s'))
      .where('project_id', '=', p.id).where('type', '=', 'invoice').executeTakeFirst();
    const recovered = Math.round(Number(r?.s ?? 0));
    return { amount, recovered, remaining: Math.max(0, amount - recovered) };
  }

  /** Prépare en brouillon la facture de l'avance de démarrage (avant la première situation). */
  async invoiceAdvance(t: TenantInfo, id: string) {
    const invoice = await this.db.tenant(t.ctx, async (trx) => {
      const p = await this.row(trx, t, id, true);
      if (p.billing_mode !== 'fixed' || !p.advance_pct) throw conflict("Indiquez d'abord le taux de l'avance de démarrage dans le projet.", 'no_advance');
      if (p.advance_invoice_id) throw conflict("L'avance de démarrage est déjà facturée.", 'advance_invoiced');
      const billed = await trx.selectFrom('project_milestone').select('id').where('project_id', '=', id).where('invoice_id', 'is not', null).executeTakeFirst();
      if (billed) throw conflict("Des situations sont déjà facturées : l'avance de démarrage se facture avant la première.", 'milestones_invoiced');
      const pct = Number(p.advance_pct);
      const d = await this.sales.draftFromContract(trx, t, {
        projectId: p.id, contactId: p.contact_id, siteId: p.site_id, issueDate: today(), createdBy: t.ctx.userId,
        notes: `${p.title} (projet ${p.number}) — avance de démarrage de ${pct.toLocaleString('fr-FR')} % du forfait de ${money(Number(p.fixed_amount))} HT, remboursée au prorata sur chaque situation.`,
        lines: [{ description: `${p.title} — avance de démarrage (${pct.toLocaleString('fr-FR')} % du marché)`, quantity: 1, unitPrice: Math.round(Number(p.fixed_amount) * pct / 100), vatRate: Number(p.vat_rate) }],
      });
      await trx.updateTable('project').set({ advance_invoice_id: d.id }).where('id', '=', id).execute();
      return d;
    });
    return { invoiceId: invoice.id, totalTtc: invoice.totalTtc };
  }

  /** Libère la retenue de garantie des factures émises : elle devient exigible (écriture 411000 / 411700). */
  async releaseRetention(t: TenantInfo, id: string) {
    const released = await this.db.tenant(t.ctx, async (trx) => {
      const p = await this.row(trx, t, id, true);
      if (!p.retention_pct) throw conflict("Ce projet n'a pas de retenue de garantie.", 'no_retention');
      if (p.retention_released_at) throw conflict('La retenue de garantie est déjà libérée.', 'retention_released');
      const drafts = await trx.selectFrom('sales_document').select('id').where('project_id', '=', id).where('status', '=', 'draft').where('retention_pct', 'is not', null).executeTakeFirst();
      if (drafts) throw conflict('Une facture du projet avec retenue est encore en brouillon : émettez-la ou supprimez-la avant la libération.', 'draft_with_retention');
      const docs = await trx.selectFrom('sales_document').select(['id', 'number', 'contact_id', 'retention_amount']).where('project_id', '=', id)
        .where('type', '=', 'invoice').where('status', '<>', 'draft').where('retention_released_at', 'is', null).where('retention_amount', '>', '0').forUpdate().execute();
      const now = new Date();
      for (const d of docs) {
        await trx.updateTable('sales_document').set({ retention_released_at: now }).where('id', '=', d.id).execute();
        await this.accounting.postRetentionRelease(trx, t, d, today());
      }
      await trx.updateTable('project').set({ retention_released_at: now }).where('id', '=', id).execute();
      const total = docs.reduce((s, d) => s + Number(d.retention_amount), 0);
      await this.audit.tenant(trx, t.ctx, { action: 'project.retention_released', entityType: 'project', entityId: id, data: { number: p.number, invoices: docs.map((d) => d.number), amount: total } });
      return total;
    });
    return { released, project: await this.get(t, id) };
  }

  /** Prépare en brouillon la facture d'un jalon : son pourcentage du forfait. */
  async invoiceMilestone(t: TenantInfo, id: string, milestoneId: string) {
    if (!isUuid(milestoneId)) throw notFound('Jalon');
    const invoice = await this.db.tenant(t.ctx, async (trx) => {
      const p = await this.row(trx, t, id, true);
      const m = await trx.selectFrom('project_milestone').selectAll().where('id', '=', milestoneId).where('project_id', '=', id).forUpdate().executeTakeFirst();
      if (!m) throw notFound('Jalon');
      if (m.invoice_id) throw conflict('Ce jalon est déjà facturé.', 'milestone_invoiced');
      const pct = Number(m.pct);
      const amount = Math.round(Number(p.fixed_amount) * pct / 100);
      // Avance de démarrage : chaque situation en rembourse le même pourcentage ; la dernière solde le reste.
      const adv = await this.advance(trx, p);
      let recovery = 0;
      if (adv && adv.remaining > 0) {
        const left = await trx.selectFrom('project_milestone').select(['id', 'pct']).where('project_id', '=', id).where('invoice_id', 'is', null).execute();
        const planned = (await trx.selectFrom('project_milestone').select((eb) => eb.fn.sum<string>('pct').as('s')).where('project_id', '=', id).executeTakeFirst())?.s;
        const last = left.length === 1 && Number(planned ?? 0) >= 99.999;
        recovery = last ? adv.remaining : Math.min(adv.remaining, Math.round(amount * Number(p.advance_pct) / 100));
      }
      const retention = p.retention_pct && !p.retention_released_at ? Number(p.retention_pct) : null;
      const lead = `${p.title} — ${m.label} (${pct.toLocaleString('fr-FR')} %)`;
      const d = await this.sales.draftFromContract(trx, t, {
        projectId: p.id, contactId: p.contact_id, siteId: p.site_id, issueDate: today(), createdBy: t.ctx.userId, retentionPct: retention, advanceRecovery: recovery,
        notes: [`${p.title} (projet ${p.number}) — ${m.label} : ${pct.toLocaleString('fr-FR')} % du forfait de ${money(Number(p.fixed_amount))} HT, soit ${money(amount)} HT.`,
          recovery ? `Remboursement de l'avance de démarrage déduit : ${money(recovery)} HT.` : '',
          retention ? `Retenue de garantie de ${retention.toLocaleString('fr-FR')} % du TTC, libérée après la réception des travaux.` : ''].filter(Boolean).join('\n'),
        lines: [{ description: recovery ? `${lead} : ${money(amount)} HT, moins le remboursement de l'avance de démarrage (${money(recovery)} HT)` : lead,
          quantity: 1, unitPrice: amount - recovery, vatRate: Number(p.vat_rate) }],
      });
      await trx.updateTable('project_milestone').set({ invoice_id: d.id }).where('id', '=', m.id).execute();
      return d;
    });
    return { invoiceId: invoice.id, totalTtc: invoice.totalTtc };
  }

  /** Régie : prépare en brouillon la facture des heures facturables non facturées jusqu'à une date (par défaut, fin du mois précédent). */
  async invoiceTime(t: TenantInfo, id: string, through?: string) {
    const invoice = await this.db.tenant(t.ctx, async (trx) => {
      const p = await this.row(trx, t, id, true);
      if (p.billing_mode !== 'time') throw conflict('Ce projet est facturé au forfait : facturez ses jalons.', 'not_time_based');
      const upTo = through ?? new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 0)).toISOString().slice(0, 10);
      const entries = await trx.selectFrom('project_time_entry as e').innerJoin('employee as m', (j) => j.onRef('m.id', '=', 'e.employee_id').onRef('m.company_id', '=', 'e.company_id'))
        .select(['e.id', 'e.date', 'e.hours', 'e.employee_id', 'm.first_name', 'm.last_name'])
        .where('e.project_id', '=', id).where('e.billable', '=', true).where('e.invoice_id', 'is', null).where('e.date', '<=', upTo).orderBy('e.date').forUpdate('e').execute();
      if (!entries.length) throw conflict(`Aucune heure facturable à facturer jusqu'au ${fr(upTo)}.`, 'nothing_to_invoice');
      const groups = new Map<string, typeof entries>();
      for (const e of entries) groups.set(e.employee_id, [...(groups.get(e.employee_id) ?? []), e]);
      const first = entries[0].date, last = entries[entries.length - 1].date;
      const d = await this.sales.draftFromContract(trx, t, {
        projectId: p.id, contactId: p.contact_id, siteId: p.site_id, issueDate: today(), createdBy: t.ctx.userId, periodStart: first, periodEnd: last,
        retentionPct: p.retention_pct && !p.retention_released_at ? Number(p.retention_pct) : null,
        notes: `${p.title} (projet ${p.number}) — temps passé du ${fr(first)} au ${fr(last)}, au taux de ${money(Number(p.hourly_rate))} HT de l'heure.`,
        lines: [...groups.values()].map((g) => ({
          description: `${p.title} — ${name(g[0])} : ${g.length} intervention${g.length > 1 ? 's' : ''} du ${fr(g[0].date)} au ${fr(g[g.length - 1].date)}`,
          quantity: r2(g.reduce((s, e) => s + Number(e.hours), 0)), unit: 'h', unitPrice: Number(p.hourly_rate), vatRate: Number(p.vat_rate),
        })),
      });
      await trx.updateTable('project_time_entry').set({ invoice_id: d.id }).where('id', 'in', entries.map((e) => e.id)).execute();
      return d;
    });
    return { invoiceId: invoice.id, totalTtc: invoice.totalTtc };
  }

  // ------------------------------------------------------------------ documents rattachés
  private table(kind: AttachKind) {
    return ({ invoice: 'sales_document', purchase: 'purchase_document', stock: 'stock_document', expense: 'expense_claim' } as const)[kind];
  }

  /** Documents récents pouvant être rattachés au projet (non rattachés ailleurs). */
  attachable(t: TenantInfo, id: string, kind: AttachKind) {
    return this.db.tenant(t.ctx, async (trx) => {
      const p = await this.row(trx, t, id);
      if (kind === 'invoice') {
        return (await inScope(trx.selectFrom('sales_document').select(['id', 'number', 'status', 'issue_date', 'total_ht'])
          .where('type', '=', 'invoice').where('project_id', 'is', null).where('contact_id', '=', p.contact_id).orderBy('issue_date', 'desc').limit(100), t, 'site_id').execute())
          .map((d) => ({ id: d.id, number: d.number ?? 'Brouillon', date: d.issue_date, amount: Number(d.total_ht), label: d.status }));
      }
      if (kind === 'purchase') {
        return (await inScope(trx.selectFrom('purchase_document as d').innerJoin('contact as c', (j) => j.onRef('c.id', '=', 'd.contact_id').onRef('c.company_id', '=', 'd.company_id'))
          .select(['d.id', 'd.number', 'd.supplier_ref', 'd.issue_date', 'd.total_ht', 'c.name']).where('d.type', '=', 'invoice').where('d.project_id', 'is', null)
          .orderBy('d.issue_date', 'desc').limit(100), t, 'd.site_id').execute())
          .map((d) => ({ id: d.id, number: d.number ?? 'Brouillon', date: d.issue_date, amount: Number(d.total_ht), label: `${d.name}${d.supplier_ref ? ` · ${d.supplier_ref}` : ''}` }));
      }
      if (kind === 'stock') {
        return (await inScope(trx.selectFrom('stock_document').select(['id', 'number', 'date', 'total_value', 'notes', 'status'])
          .where('type', '=', 'issue').where('project_id', 'is', null).orderBy('date', 'desc').limit(100), t, 'site_id').execute())
          .map((d) => ({ id: d.id, number: d.number ?? 'Brouillon', date: d.date, amount: Number(d.total_value), label: d.notes ?? '' }));
      }
      return (await trx.selectFrom('expense_claim as e').innerJoin('user_account as u', 'u.id', 'e.user_id')
        .select(['e.id', 'e.code', 'e.date', 'e.amount', 'e.label', 'u.full_name']).where('e.project_id', 'is', null).where('e.status', '<>', 'rejected')
        .orderBy('e.date', 'desc').limit(100).execute())
        .map((d) => ({ id: d.id, number: d.code, date: d.date, amount: Number(d.amount), label: `${d.label} — ${d.full_name}` }));
    });
  }

  /** Rattache un document au projet, ou l'en détache (projectId null). Rattachement analytique : possible même après validation. */
  async attach(t: TenantInfo, id: string, kind: AttachKind, documentId: string, attach: boolean) {
    if (!isUuid(documentId)) throw notFound('Document');
    await this.db.tenant(t.ctx, async (trx) => {
      const p = await this.row(trx, t, id);
      const table = this.table(kind);
      const doc = await trx.selectFrom(table as 'sales_document').select(['id', 'project_id']).where('id', '=', documentId).executeTakeFirst() as { id: string; project_id: string | null } | undefined;
      if (!doc) throw notFound('Document');
      if (kind === 'invoice') {
        const d = await trx.selectFrom('sales_document').select(['type', 'contact_id', 'site_id']).where('id', '=', documentId).executeTakeFirstOrThrow();
        if (d.type !== 'invoice') throw badRequest('Seules les factures se rattachent à un projet.', undefined, 'not_an_invoice');
        if (attach && d.contact_id !== p.contact_id) throw badRequest("Cette facture est adressée à un autre client que celui du projet.", undefined, 'other_contact');
        assertSiteAccess(t, d.site_id);
        if (!attach) {
          const linked = await trx.selectFrom('project_milestone').select('id').where('invoice_id', '=', documentId).executeTakeFirst()
            ?? await trx.selectFrom('project_time_entry').select('id').where('invoice_id', '=', documentId).executeTakeFirst();
          if (linked) throw conflict('Cette facture a été préparée depuis le projet (jalon ou heures) : elle reste rattachée.', 'invoice_from_project');
        }
      }
      if (kind === 'purchase') {
        const d = await trx.selectFrom('purchase_document').select(['type', 'site_id']).where('id', '=', documentId).executeTakeFirstOrThrow();
        if (d.type !== 'invoice') throw badRequest('Seules les factures fournisseurs se rattachent à un projet.', undefined, 'not_an_invoice');
        assertSiteAccess(t, d.site_id);
      }
      if (kind === 'stock') {
        const d = await trx.selectFrom('stock_document').select(['type', 'site_id']).where('id', '=', documentId).executeTakeFirstOrThrow();
        if (d.type !== 'issue') throw badRequest('Seuls les bons de sortie se rattachent à un projet.', undefined, 'not_an_issue');
        assertSiteAccess(t, d.site_id);
      }
      if (attach && doc.project_id && doc.project_id !== id) throw conflict('Ce document est déjà rattaché à un autre projet.', 'already_attached');
      if (!attach && doc.project_id !== id) throw conflict("Ce document n'est pas rattaché à ce projet.", 'not_attached');
      await trx.updateTable(table as 'sales_document').set({ project_id: attach ? id : null }).where('id', '=', documentId).execute();
      await this.audit.tenant(trx, t.ctx, { action: attach ? 'project.document_attached' : 'project.document_detached', entityType: 'project', entityId: id, data: { number: p.number, kind, documentId } });
    });
    return this.get(t, id);
  }

  /** Vérifie qu'un projet peut recevoir une note de frais (projet en cours, accessible). */
  async assertOpen(trx: TenantTrx, t: TenantInfo, id: string) {
    const p = await this.row(trx, t, id);
    if (p.status !== 'active') throw conflict(`Le projet ${p.number} est clos.`, 'project_closed');
    return p;
  }

  // ------------------------------------------------------------------ temps passés
  /** Fiche employé de l'utilisateur connecté (reliée à son compte). */
  private async me(trx: TenantTrx, t: TenantInfo) {
    return trx.selectFrom('employee').select(['id', 'first_name', 'last_name']).where('user_id', '=', t.ctx.userId).where('end_date', 'is', null).executeTakeFirst();
  }

  /** Feuille de temps : ses propres heures, ou celles de toute l'équipe pour un chef de projet. */
  timesheet(t: TenantInfo, f: { from: string; to: string; employeeId?: string; projectId?: string; scope: 'mine' | 'all' }) {
    return this.db.tenant(t.ctx, async (trx) => {
      const me = await this.me(trx, t);
      const manager = ProjectsService.managesTime(t);
      if (f.scope === 'all' && !manager) throw forbidden();
      if (f.scope === 'mine' && !me && !manager) return { me: null, manager, employees: [], entries: [] };
      const rows = await inScope(trx.selectFrom('project_time_entry as e')
        .innerJoin('project as p', (j) => j.onRef('p.id', '=', 'e.project_id').onRef('p.company_id', '=', 'e.company_id'))
        .innerJoin('employee as m', (j) => j.onRef('m.id', '=', 'e.employee_id').onRef('m.company_id', '=', 'e.company_id'))
        .select(['e.id', 'e.date', 'e.hours', 'e.note', 'e.billable', 'e.invoice_id', 'e.employee_id', 'm.first_name', 'm.last_name', 'p.id as projectId', 'p.number', 'p.title'])
        .where('e.date', '>=', f.from).where('e.date', '<=', f.to)
        .$if(f.scope === 'mine', (q) => q.where('e.employee_id', '=', me?.id ?? '00000000-0000-0000-0000-000000000000'))
        .$if(f.scope === 'all' && !!f.employeeId && isUuid(f.employeeId), (q) => q.where('e.employee_id', '=', f.employeeId!))
        .$if(!!f.projectId && isUuid(f.projectId), (q) => q.where('e.project_id', '=', f.projectId!))
        .orderBy('e.date', 'desc').orderBy('e.created_at', 'desc').limit(1000), t, 'p.site_id').execute();
      const employees = manager ? (await trx.selectFrom('employee').select(['id', 'first_name', 'last_name', 'job_title']).where('end_date', 'is', null).orderBy('last_name').orderBy('first_name').execute())
        .map((e) => ({ id: e.id, name: name(e), jobTitle: e.job_title })) : [];
      return {
        me: me ? { id: me.id, name: name(me) } : null, manager, employees,
        entries: rows.map((e) => ({ id: e.id, date: e.date, hours: Number(e.hours), note: e.note, billable: e.billable, invoiced: !!e.invoice_id,
          employeeId: e.employee_id, employee: name(e), project: { id: e.projectId, number: e.number, title: e.title },
          canDelete: !e.invoice_id && (manager || e.employee_id === me?.id) })),
      };
    });
  }

  async addTime(t: TenantInfo, input: TimeInput) {
    if (input.date > today()) throw badRequest('Les heures se saisissent une fois faites : la date ne peut pas être dans le futur.', undefined, 'future_date');
    if (t.readOnly) throw forbidden();
    return this.db.tenant(t.ctx, async (trx) => {
      const me = await this.me(trx, t);
      const manager = ProjectsService.managesTime(t);
      const employeeId = input.employeeId ?? me?.id;
      if (!employeeId) throw badRequest("Votre compte n'est relié à aucune fiche employé : demandez à un responsable de vous inviter depuis la fiche Employés.", undefined, 'no_employee');
      if (employeeId !== me?.id && !manager) throw forbidden('Vous ne pouvez saisir que vos propres heures.', 'own_time_only');
      if (!isUuid(employeeId)) throw badRequest('Employé introuvable.', undefined, 'unknown_employee');
      const emp = await trx.selectFrom('employee').select(['id', 'end_date', 'hire_date']).where('id', '=', employeeId).executeTakeFirst();
      if (!emp) throw badRequest('Employé introuvable.', undefined, 'unknown_employee');
      if (emp.end_date && input.date > emp.end_date) throw badRequest("Cet employé a quitté l'entreprise à cette date.", undefined, 'employee_left');
      if (!isUuid(input.projectId)) throw badRequest('Projet introuvable.', undefined, 'unknown_project');
      const p = await this.row(trx, t, input.projectId);
      if (p.status !== 'active') throw conflict(`Le projet ${p.number} est clos : il ne reçoit plus d'heures.`, 'project_closed');
      if (input.date < p.start_date) throw badRequest(`Le projet ${p.number} commence le ${fr(p.start_date)}.`, undefined, 'before_project');
      const day = await trx.selectFrom('project_time_entry').select((eb) => eb.fn.sum<string>('hours').as('h')).where('employee_id', '=', employeeId).where('date', '=', input.date).executeTakeFirst();
      if (Number(day?.h ?? 0) + input.hours > 24) throw badRequest(`Plus de 24 heures saisies le ${fr(input.date)} pour cet employé.`, undefined, 'day_over_24');
      const e = await trx.insertInto('project_time_entry').values({
        company_id: t.companyId, project_id: p.id, employee_id: employeeId, date: input.date, hours: input.hours, note: input.note ?? null,
        billable: input.billable ?? p.billing_mode === 'time', invoice_id: null, created_by: t.ctx.userId,
      }).returning('id').executeTakeFirstOrThrow();
      return { id: e.id };
    });
  }

  async deleteTime(t: TenantInfo, entryId: string) {
    if (!isUuid(entryId)) throw notFound('Saisie');
    await this.db.tenant(t.ctx, async (trx) => {
      const e = await trx.selectFrom('project_time_entry').selectAll().where('id', '=', entryId).executeTakeFirst();
      if (!e) throw notFound('Saisie');
      await this.row(trx, t, e.project_id);
      const me = await this.me(trx, t);
      if (e.employee_id !== me?.id && !ProjectsService.managesTime(t)) throw forbidden('Vous ne pouvez supprimer que vos propres heures.', 'own_time_only');
      if (e.invoice_id) throw conflict('Ces heures sont facturées : supprimez d’abord la facture brouillon, ou établissez un avoir.', 'time_invoiced');
      await trx.deleteFrom('project_time_entry').where('id', '=', entryId).execute();
    });
    return { deleted: true };
  }

  // ------------------------------------------------------------------ coûts horaires
  costRates(t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const employees = await trx.selectFrom('employee').select(['id', 'number', 'first_name', 'last_name', 'job_title']).where('end_date', 'is', null).orderBy('last_name').orderBy('first_name').execute();
      const rates = await this.rates(trx, employees.map((e) => e.id));
      return employees.map((e) => ({ employeeId: e.id, number: e.number, name: name(e), jobTitle: e.job_title, ...(rates.get(e.id) ?? { rate: 0, source: 'none' as RateSource }) }));
    });
  }

  /** Fixe le coût horaire d'un employé (null : revenir à l'estimation d'après la paie). */
  async setCostRate(t: TenantInfo, employeeId: string, hourlyCost: number | null) {
    if (!isUuid(employeeId)) throw notFound('Employé');
    await this.db.tenant(t.ctx, async (trx) => {
      const e = await trx.selectFrom('employee').select(['id', 'first_name', 'last_name']).where('id', '=', employeeId).executeTakeFirst();
      if (!e) throw notFound('Employé');
      if (hourlyCost === null) await trx.deleteFrom('project_cost_rate').where('employee_id', '=', employeeId).execute();
      else await trx.insertInto('project_cost_rate').values({ company_id: t.companyId, employee_id: employeeId, hourly_cost: hourlyCost })
        .onConflict((oc) => oc.columns(['company_id', 'employee_id']).doUpdateSet({ hourly_cost: hourlyCost, updated_at: new Date() })).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'project.cost_rate_set', entityType: 'employee', entityId: employeeId, data: { name: name(e), hourlyCost } });
    });
    return this.costRates(t);
  }
}
