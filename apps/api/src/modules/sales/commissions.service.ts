import { Injectable } from '@nestjs/common';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors';
import { isUuid } from '../../common/ids';
import type { TenantInfo } from '../../common/request-context';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import { AuditService } from '../audit/audit.service';
import { periodLabel, PayrollService } from '../payroll/payroll.service';

export const COMMISSIONS = 'commissions';
const round = (n: number) => Math.round(n * 100) / 100;
const thisMonth = () => new Date().toISOString().slice(0, 7);
const nextMonth = (p: string) => { const d = new Date(Date.UTC(Number(p.slice(0, 4)), Number(p.slice(5, 7)), 1)); return d.toISOString().slice(0, 7); };
/** Mois de paie proposé : celui qui suit les encaissements, et pas avant le mois en cours. */
const payMonth = (p: string) => { const n = nextMonth(p); return n > thisMonth() ? n : thisMonth(); };
const monthEnd = (p: string) => new Date(Date.UTC(Number(p.slice(0, 4)), Number(p.slice(5, 7)), 0)).toISOString().slice(0, 10);

/** Ligne d'un état : une facture encaissée (en tout ou partie) dans le mois. */
export interface StatementLine { documentId: string; number: string | null; contactName: string; collected: number; base: number; amount: number; rate: number | null }
export interface PlanInput { rate: number; active: boolean; exceptions: { categoryId: string; rate: number }[] }

/** Commercial valable pour un client ou une pièce : barème actif (ou celui déjà en place). */
export async function assertSalesperson(trx: TenantTrx, t: TenantInfo, id: string | null | undefined, current?: string | null) {
  if (!id || id === current) return;
  if (!t.features.has(COMMISSIONS)) throw forbidden("Les commissions des commerciaux ne sont pas activées pour votre entreprise.", 'feature_not_enabled');
  const p = isUuid(id) ? await trx.selectFrom('commission_plan').select('active').where('employee_id', '=', id).executeTakeFirst() : undefined;
  if (!p || !p.active) throw badRequest('Commercial inconnu ou inactif.', undefined, 'unknown_salesperson');
}

/**
 * Commissions des commerciaux, sur l'encaissé : pour chaque facture du commercial, les règlements du mois moins les
 * remboursements de trop-perçu du mois donnent la part encaissée du TTC ; la même part du HT de chaque ligne est
 * commissionnée au taux de la catégorie de l'article, sinon au taux général du commercial.
 */
@Injectable()
export class CommissionsService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, private readonly payroll: PayrollService) {}

  // ------------------------------------------------------------------ commerciaux et barèmes
  /** Commerciaux actifs, pour choisir celui d'un client ou d'une pièce. */
  salespeople(t: TenantInfo) {
    return this.db.tenant(t.ctx, (trx) => trx.selectFrom('commission_plan as p')
      .innerJoin('employee as e', (j) => j.onRef('e.id', '=', 'p.employee_id').onRef('e.company_id', '=', 'p.company_id'))
      .select(['e.id', 'e.first_name', 'e.last_name']).where('p.active', '=', true).orderBy('e.last_name').orderBy('e.first_name').execute()
      .then((rows) => rows.map((r) => ({ id: r.id, name: `${r.first_name} ${r.last_name}` }))));
  }

  /** Barèmes de tous les commerciaux, employés sans barème et catégories d'articles. */
  settings(t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const plans = await trx.selectFrom('commission_plan').selectAll().execute();
      const rates = await trx.selectFrom('commission_rate').selectAll().execute();
      const employees = await trx.selectFrom('employee').select(['id', 'number', 'first_name', 'last_name', 'job_title', 'end_date', 'user_id']).orderBy('last_name').orderBy('first_name').execute();
      const categories = await trx.selectFrom('product_category').select(['id', 'name']).where('archived_at', 'is', null).orderBy('position').orderBy('name').execute();
      const byId = new Map(employees.map((e) => [e.id, e]));
      return {
        plans: plans.map((p) => {
          const e = byId.get(p.employee_id)!;
          return { employeeId: p.employee_id, name: `${e.first_name} ${e.last_name}`, jobTitle: e.job_title, rate: Number(p.rate), active: p.active,
            exceptions: rates.filter((r) => r.employee_id === p.employee_id).map((r) => ({ categoryId: r.category_id, rate: Number(r.rate) })) };
        }).sort((a, b) => a.name.localeCompare(b.name, 'fr')),
        employees: employees.filter((e) => !e.end_date && !plans.some((p) => p.employee_id === e.id)).map((e) => ({ id: e.id, number: e.number, name: `${e.first_name} ${e.last_name}`, jobTitle: e.job_title })),
        categories,
      };
    });
  }

  /** Crée ou modifie le barème d'un commercial (taux général et taux par catégorie). */
  async setPlan(t: TenantInfo, employeeId: string, input: PlanInput) {
    if (!isUuid(employeeId)) throw notFound('Employé');
    const cats = new Set(input.exceptions.map((x) => x.categoryId));
    if (cats.size !== input.exceptions.length) throw badRequest('Une catégorie apparaît deux fois.', undefined, 'duplicate_category');
    await this.db.tenant(t.ctx, async (trx) => {
      const e = await trx.selectFrom('employee').select(['id', 'first_name', 'last_name']).where('id', '=', employeeId).executeTakeFirst();
      if (!e) throw notFound('Employé');
      if (cats.size) {
        const found = await trx.selectFrom('product_category').select('id').where('id', 'in', [...cats]).execute();
        if (found.length !== cats.size) throw badRequest("Catégorie d'articles introuvable.", undefined, 'unknown_category');
      }
      await trx.insertInto('commission_plan').values({ company_id: t.companyId, employee_id: employeeId, rate: input.rate, active: input.active })
        .onConflict((oc) => oc.columns(['company_id', 'employee_id']).doUpdateSet({ rate: input.rate, active: input.active, updated_at: new Date() })).execute();
      await trx.deleteFrom('commission_rate').where('employee_id', '=', employeeId).execute();
      if (input.exceptions.length) {
        await trx.insertInto('commission_rate').values(input.exceptions.map((x) => ({ company_id: t.companyId, employee_id: employeeId, category_id: x.categoryId, rate: x.rate }))).execute();
      }
      await this.audit.tenant(trx, t.ctx, { action: 'commission.plan_updated', entityType: 'employee', entityId: employeeId,
        data: { name: `${e.first_name} ${e.last_name}`, rate: input.rate, active: input.active, exceptions: input.exceptions.length } });
    });
    return this.settings(t);
  }

  /** Change le commercial d'une pièce, même validée, tant que ses encaissements ne figurent pas dans un état approuvé. */
  async setDocumentSalesperson(t: TenantInfo, documentId: string, salespersonId: string | null) {
    if (!isUuid(documentId)) throw notFound('Document');
    await this.db.tenant(t.ctx, async (trx) => {
      const d = await trx.selectFrom('sales_document').select(['id', 'type', 'number', 'salesperson_id']).where('id', '=', documentId).forUpdate().executeTakeFirst();
      if (!d || d.type === 'credit_note') throw notFound('Document');
      await assertSalesperson(trx, t, salespersonId, d.salesperson_id);
      if (d.type === 'invoice' && d.salesperson_id) {
        const months = await trx.selectFrom('sales_payment').select('paid_on').where('document_id', '=', documentId).execute();
        const periods = [...new Set(months.map((m) => String(m.paid_on).slice(0, 7)))];
        if (periods.length) {
          const frozen = await trx.selectFrom('commission_statement').select('period').where('employee_id', '=', d.salesperson_id).where('period', 'in', periods).executeTakeFirst();
          if (frozen) throw conflict(`Les encaissements de ${d.number} figurent dans l'état de commissions approuvé de ${periodLabel(frozen.period)} : annulez d'abord cette approbation.`, 'commission_approved');
        }
      }
      await trx.updateTable('sales_document').set({ salesperson_id: salespersonId }).where('id', '=', documentId).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'sales_document.salesperson_changed', entityType: 'sales_document', entityId: documentId, data: { number: d.number, from: d.salesperson_id, to: salespersonId } });
    });
  }

  // ------------------------------------------------------------------ calcul
  /** Commission du mois par commercial (calcul en cours, non figé). */
  private async compute(trx: TenantTrx, period: string, employeeId?: string) {
    const from = `${period}-01`, to = monthEnd(period);
    const pays = await trx.selectFrom('sales_payment as p')
      .innerJoin('sales_document as d', (j) => j.onRef('d.id', '=', 'p.document_id').onRef('d.company_id', '=', 'p.company_id'))
      .select(['p.document_id as id']).select((eb) => eb.fn.sum<string>('p.amount').as('v'))
      .where('d.type', '=', 'invoice').where('d.salesperson_id', 'is not', null).$if(!!employeeId, (q) => q.where('d.salesperson_id', '=', employeeId!))
      .where('p.paid_on', '>=', from).where('p.paid_on', '<=', to).groupBy('p.document_id').execute();
    const refunds = await trx.selectFrom('treasury_movement as m')
      .innerJoin('sales_document as d', (j) => j.onRef('d.id', '=', 'm.source_id').onRef('d.company_id', '=', 'm.company_id'))
      .select(['m.source_id as id']).select((eb) => eb.fn.sum<string>('m.amount').as('v'))
      .where('m.source_type', '=', 'sales_refund').where('d.salesperson_id', 'is not', null).$if(!!employeeId, (q) => q.where('d.salesperson_id', '=', employeeId!))
      .where('m.date', '>=', from).where('m.date', '<=', to).groupBy('m.source_id').execute();
    const net = new Map<string, number>();
    for (const p of pays) net.set(p.id, Number(p.v));
    for (const r of refunds) if (r.id) net.set(r.id, (net.get(r.id) ?? 0) - Number(r.v));
    const ids = [...net.keys()].filter((id) => net.get(id) !== 0);
    const out = new Map<string, { collected: number; base: number; amount: number; lines: StatementLine[] }>();
    if (!ids.length) return out;

    const docs = await trx.selectFrom('sales_document as d')
      .innerJoin('contact as c', (j) => j.onRef('c.id', '=', 'd.contact_id').onRef('c.company_id', '=', 'd.company_id'))
      .select(['d.id', 'd.number', 'd.total_ttc', 'd.salesperson_id', 'c.name']).where('d.id', 'in', ids).execute();
    const lines = await trx.selectFrom('sales_document_line as l')
      .leftJoin('product as p', (j) => j.onRef('p.id', '=', 'l.product_id').onRef('p.company_id', '=', 'l.company_id'))
      .select(['l.document_id', 'l.total_ht', 'p.category_id']).where('l.document_id', 'in', ids).execute();
    const plans = new Map((await trx.selectFrom('commission_plan').select(['employee_id', 'rate']).execute()).map((p) => [p.employee_id, Number(p.rate)]));
    const special = new Map((await trx.selectFrom('commission_rate').select(['employee_id', 'category_id', 'rate']).execute()).map((r) => [`${r.employee_id}:${r.category_id}`, Number(r.rate)]));

    for (const d of docs) {
      const emp = d.salesperson_id!;
      const ttc = Number(d.total_ttc);
      if (ttc <= 0) continue;
      const share = net.get(d.id)! / ttc;
      let base = 0, amount = 0;
      const used = new Set<number>();
      for (const l of lines.filter((x) => x.document_id === d.id)) {
        const rate = (l.category_id ? special.get(`${emp}:${l.category_id}`) : undefined) ?? plans.get(emp) ?? 0;
        const b = Number(l.total_ht) * share;
        base += b; amount += (b * rate) / 100; used.add(rate);
      }
      const s = out.get(emp) ?? { collected: 0, base: 0, amount: 0, lines: [] };
      out.set(emp, s);
      const line: StatementLine = { documentId: d.id, number: d.number, contactName: d.name, collected: round(net.get(d.id)!), base: round(base), amount: round(amount), rate: used.size === 1 ? [...used][0] : null };
      s.lines.push(line);
      s.collected += line.collected; s.base += line.base; s.amount += line.amount;
    }
    for (const s of out.values()) {
      s.collected = round(s.collected); s.base = round(s.base); s.amount = round(s.amount);
      s.lines.sort((a, b) => (a.number ?? '').localeCompare(b.number ?? ''));
    }
    return out;
  }

  private async names(trx: TenantTrx) {
    return new Map((await trx.selectFrom('employee').select(['id', 'first_name', 'last_name', 'user_id']).execute()).map((e) => [e.id, { name: `${e.first_name} ${e.last_name}`, userId: e.user_id }]));
  }

  /** États du mois : approuvés (figés) ou en cours de calcul, un par commercial. */
  statements(t: TenantInfo, period: string) {
    return this.db.tenant(t.ctx, async (trx) => {
      const live = await this.compute(trx, period);
      const frozen = await trx.selectFrom('commission_statement as s').leftJoin('user_account as u', 'u.id', 's.approved_by')
        .select(['s.employee_id', 's.collected', 's.base', 's.amount', 's.lines', 's.payroll_period', 's.approved_at', 'u.full_name']).where('s.period', '=', period).execute();
      const plans = await trx.selectFrom('commission_plan').select(['employee_id', 'rate', 'active']).execute();
      const names = await this.names(trx);
      const rows = new Map<string, any>();
      for (const p of plans) if (p.active || live.has(p.employee_id)) rows.set(p.employee_id, { collected: 0, base: 0, amount: 0, invoices: 0, approved: null });
      for (const [emp, s] of live) rows.set(emp, { collected: s.collected, base: s.base, amount: s.amount, invoices: s.lines.length, approved: null });
      for (const f of frozen) {
        rows.set(f.employee_id, { collected: Number(f.collected), base: Number(f.base), amount: Number(f.amount), invoices: (f.lines as unknown[]).length,
          approved: { by: f.full_name, at: f.approved_at, payrollPeriod: f.payroll_period } });
      }
      const open = period >= thisMonth();
      return {
        period, open, defaultPayrollPeriod: payMonth(period),
        salespeople: [...rows].map(([id, r]) => ({ employeeId: id, name: names.get(id)?.name ?? '—', ...r }))
          .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name, 'fr')),
      };
    });
  }

  /** Détail de l'état d'un commercial pour un mois. */
  statement(t: TenantInfo, employeeId: string, period: string) {
    if (!isUuid(employeeId)) throw notFound('Commercial');
    return this.db.tenant(t.ctx, (trx) => this.detail(trx, employeeId, period));
  }

  private async detail(trx: TenantTrx, employeeId: string, period: string) {
    const names = await this.names(trx);
    if (!names.has(employeeId)) throw notFound('Commercial');
    const f = await trx.selectFrom('commission_statement as s').leftJoin('user_account as u', 'u.id', 's.approved_by')
      .select(['s.collected', 's.base', 's.amount', 's.lines', 's.payroll_period', 's.approved_at', 'u.full_name']).where('s.employee_id', '=', employeeId).where('s.period', '=', period).executeTakeFirst();
    const base = { employeeId, name: names.get(employeeId)!.name, period, open: period >= thisMonth() };
    if (f) return { ...base, collected: Number(f.collected), base: Number(f.base), amount: Number(f.amount), lines: f.lines as StatementLine[], approved: { by: f.full_name, at: f.approved_at, payrollPeriod: f.payroll_period } };
    const s = (await this.compute(trx, period, employeeId)).get(employeeId) ?? { collected: 0, base: 0, amount: 0, lines: [] };
    return { ...base, ...s, approved: null };
  }

  /** Mes commissions : les douze derniers mois du commercial rattaché à l'utilisateur connecté. */
  mine(t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const e = await trx.selectFrom('employee as e').innerJoin('commission_plan as p', (j) => j.onRef('p.employee_id', '=', 'e.id').onRef('p.company_id', '=', 'e.company_id'))
        .select(['e.id', 'p.rate']).where('e.user_id', '=', t.ctx.userId).executeTakeFirst();
      if (!e) return { salesperson: false, months: [] };
      const months: unknown[] = [];
      let p = thisMonth();
      for (let i = 0; i < 12; i++) {
        months.push(await this.detail(trx, e.id, p));
        p = new Date(Date.UTC(Number(p.slice(0, 4)), Number(p.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);
      }
      return { salesperson: true, rate: Number(e.rate), months };
    });
  }

  // ------------------------------------------------------------------ approbation et paie
  /** Fige l'état d'un mois écoulé et reporte la commission dans les primes du bulletin du mois de paie choisi. */
  async approve(t: TenantInfo, employeeId: string, period: string, payrollPeriod?: string) {
    if (!isUuid(employeeId)) throw notFound('Commercial');
    if (period >= thisMonth()) throw conflict(`Le mois de ${periodLabel(period)} n'est pas terminé : son état ne peut pas encore être approuvé.`, 'period_open');
    const pay = payrollPeriod ?? payMonth(period);
    if (pay < period) throw badRequest('La commission se verse au plus tôt avec la paie du mois des encaissements.', undefined, 'payroll_period_before');
    await this.db.tenant(t.ctx, async (trx) => {
      const names = await this.names(trx);
      if (!names.has(employeeId)) throw notFound('Commercial');
      if (names.get(employeeId)!.userId === t.ctx.userId) throw forbidden('Vous ne pouvez pas approuver vos propres commissions.', 'own_statement');
      if (await trx.selectFrom('commission_statement').select('id').where('employee_id', '=', employeeId).where('period', '=', period).executeTakeFirst()) {
        throw conflict(`L'état de ${periodLabel(period)} est déjà approuvé.`, 'already_approved');
      }
      const run = await trx.selectFrom('payroll_run').select('status').where('period', '=', pay).executeTakeFirst();
      if (run?.status === 'validated') throw conflict(`La paie de ${periodLabel(pay)} est déjà validée : choisissez un mois de paie suivant.`, 'run_validated');
      const s = (await this.compute(trx, period, employeeId)).get(employeeId) ?? { collected: 0, base: 0, amount: 0, lines: [] };
      await trx.insertInto('commission_statement').values({ company_id: t.companyId, employee_id: employeeId, period, collected: s.collected, base: s.base, amount: s.amount,
        lines: JSON.stringify(s.lines), payroll_period: pay, approved_by: t.ctx.userId! }).execute();
      if (s.amount) await this.payroll.adjustDraftBonus(trx, t, pay, employeeId, s.amount);
      await this.audit.tenant(trx, t.ctx, { action: 'commission.approved', entityType: 'employee', entityId: employeeId,
        data: { name: names.get(employeeId)!.name, period, amount: s.amount, payrollPeriod: pay } });
    });
    return this.statement(t, employeeId, period);
  }

  /** Annule l'approbation tant que la paie du mois de versement n'est pas validée ; la prime est retirée du bulletin. */
  async unapprove(t: TenantInfo, employeeId: string, period: string) {
    if (!isUuid(employeeId)) throw notFound('Commercial');
    await this.db.tenant(t.ctx, async (trx) => {
      const s = await trx.selectFrom('commission_statement').select(['id', 'amount', 'payroll_period']).where('employee_id', '=', employeeId).where('period', '=', period).executeTakeFirst();
      if (!s) throw notFound('État de commissions approuvé');
      const run = await trx.selectFrom('payroll_run').select('status').where('period', '=', s.payroll_period).executeTakeFirst();
      if (run?.status === 'validated') throw conflict(`La commission a été versée avec la paie validée de ${periodLabel(s.payroll_period)} : l'approbation ne peut plus être annulée.`, 'run_validated');
      if (Number(s.amount)) await this.payroll.adjustDraftBonus(trx, t, s.payroll_period, employeeId, -Number(s.amount));
      await trx.deleteFrom('commission_statement').where('id', '=', s.id).execute();
      await this.audit.tenant(trx, t.ctx, { action: 'commission.unapproved', entityType: 'employee', entityId: employeeId, data: { period, amount: Number(s.amount) } });
    });
    return this.statement(t, employeeId, period);
  }
}
