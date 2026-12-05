import { Controller, Get, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { sql } from 'kysely';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { badRequest } from '../../common/errors';
import { RequireFeature } from '../../common/features';
import type { TenantInfo } from '../../common/request-context';
import { inScope } from '../../common/sites';
import { parse } from '../../common/validation';
import { DatabaseService } from '../../db/database.service';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'Date invalide (AAAA-MM-JJ)' });
const round = (n: number) => Math.round(n * 100) / 100;
const POS_DAY = sql`(o.sold_at AT TIME ZONE 'Africa/Abidjan')::date`;
const POS_SIGN = sql`case when o.type = 'sale' then 1 else -1 end`;
/** Clé des ventes de caisse sans client identifié. */
export const COUNTER = 'counter';

interface Acc { salesHt: number; cost: number; known: number; estimated: number; unknown: number; qty: number; docs: Set<string> }
const acc = (): Acc => ({ salesHt: 0, cost: 0, known: 0, estimated: 0, unknown: 0, qty: 0, docs: new Set() });

/**
 * Rentabilité par client et par article sur une période : chiffre d'affaires HT (factures moins avoirs, tickets de caisse
 * moins retours) et coût des articles vendus.
 * Coût réel : sorties de stock au coût moyen provoquées par la facture, l'avoir ou la session de caisse.
 * Coût estimé : à défaut de mouvement de stock (article non suivi, service), prix d'achat de la fiche article.
 * Coût inconnu : ligne libre ou article sans prix d'achat ; ces ventes sont comptées à part et exclues du taux de marge.
 */
@ApiTags('Rapports')
@Controller('company/reports/profitability')
@RequireFeature('profitability')
export class ProfitabilityController {
  constructor(private readonly db: DatabaseService) {}

  @Permission('reports.read') @AllowWhenReadOnly()
  @Get()
  profitability(@Tenant() t: TenantInfo, @Query() query: unknown) {
    const f = parse(z.object({ from: isoDate, to: isoDate }).passthrough(), query);
    if (f.from > f.to) throw badRequest('La date de début est postérieure à la date de fin.', undefined, 'bad_period');
    if (Date.parse(f.to) - Date.parse(f.from) > 366 * 86_400_000) throw badRequest('Choisissez une période d’un an au plus.', undefined, 'period_too_long');
    const { from, to } = f;

    return this.db.tenant(t.ctx, async (trx) => {
      const products = new Map((await trx.selectFrom('product').select(['id', 'code', 'name', 'unit', 'kind', 'purchase_price', 'avg_cost']).execute()).map((p) => [p.id, p]));
      // Coût unitaire d'estimation : prix d'achat de la fiche, sinon dernier coût moyen connu.
      const unitCost = (id: string | null) => {
        const p = id ? products.get(id) : undefined;
        if (!p) return null;
        if (p.purchase_price !== null && Number(p.purchase_price) > 0) return Number(p.purchase_price);
        return Number(p.avg_cost) > 0 ? Number(p.avg_cost) : null;
      };

      // Factures et avoirs validés de la période : lignes par document et article.
      const lines = await inScope(trx.selectFrom('sales_document_line as l')
        .innerJoin('sales_document as d', (j) => j.onRef('d.id', '=', 'l.document_id').onRef('d.company_id', '=', 'l.company_id'))
        .innerJoin('contact as c', (j) => j.onRef('c.id', '=', 'd.contact_id').onRef('c.company_id', '=', 'd.company_id'))
        .where('d.type', 'in', ['invoice', 'credit_note']).where('d.status', 'not in', ['draft', 'cancelled']).where('d.issue_date', '>=', from).where('d.issue_date', '<=', to)
        .select(['d.id as docId', 'd.contact_id as contactId', 'c.code as contactCode', 'c.name as contactName', 'l.product_id as productId', 'l.description',
          sql<string>`case when d.type = 'credit_note' then -1 else 1 end`.as('sign'), sql<string>`sum(l.total_ht)`.as('ht'), sql<string>`sum(l.quantity * l.unit_factor)`.as('qty')])
        .groupBy(['d.id', 'd.contact_id', 'c.code', 'c.name', 'l.product_id', 'l.description', 'd.type']), t, 'd.site_id').execute();
      // Coût réel : mouvements de stock de ces documents, par article (sortie pour une facture, retour pour un avoir).
      const moves = await inScope(trx.selectFrom('stock_movement as m')
        .innerJoin('sales_document as d', (j) => j.onRef('d.id', '=', 'm.source_id').onRef('d.company_id', '=', 'm.company_id'))
        .where('d.type', 'in', ['invoice', 'credit_note']).where('d.status', 'not in', ['draft', 'cancelled']).where('d.issue_date', '>=', from).where('d.issue_date', '<=', to)
        .select(['d.id as docId', 'm.product_id as productId', sql<string>`sum(case when m.direction = 'out' then m.value else -m.value end)`.as('v')])
        .groupBy(['d.id', 'm.product_id']), t, 'd.site_id').execute();
      const moved = new Map(moves.map((m) => [`${m.docId}:${m.productId}`, Number(m.v)]));
      // Plusieurs lignes du même article dans un document : le coût réel est réparti au prorata des quantités.
      const qtyIn = new Map<string, number>();
      for (const l of lines) if (l.productId) qtyIn.set(`${l.docId}:${l.productId}`, (qtyIn.get(`${l.docId}:${l.productId}`) ?? 0) + Math.abs(Number(l.qty)));

      // Caisse : tickets et retours, coût réel au coût moyen des sorties de stock des sessions de la période.
      const pos = await inScope(trx.selectFrom('pos_order_line as l')
        .innerJoin('pos_order as o', (j) => j.onRef('o.id', '=', 'l.order_id').onRef('o.company_id', '=', 'l.company_id'))
        .leftJoin('contact as c', (j) => j.onRef('c.id', '=', 'o.contact_id').onRef('c.company_id', '=', 'o.company_id'))
        .where(POS_DAY, '>=', from).where(POS_DAY, '<=', to)
        .select(['o.id as docId', 'o.contact_id as contactId', 'c.code as contactCode', 'c.name as contactName', 'l.product_id as productId', 'l.description',
          'o.restock', sql<string>`${POS_SIGN}`.as('sign'), sql<string>`sum(l.total_ht)`.as('ht'), sql<string>`sum(l.quantity)`.as('qty')])
        .groupBy(['o.id', 'o.contact_id', 'c.code', 'c.name', 'l.product_id', 'l.description', 'o.type', 'o.restock']), t, 'o.site_id').execute();
      const posMoves = await inScope(trx.selectFrom('stock_movement as m')
        .innerJoin('pos_session as x', (j) => j.onRef('x.id', '=', 'm.source_id').onRef('x.company_id', '=', 'm.company_id'))
        .where('m.date', '>=', from).where('m.date', '<=', to)
        .select(['m.product_id as productId', sql<string>`sum(case when m.direction = 'out' then m.value else -m.value end)`.as('v'), sql<string>`sum(case when m.direction = 'out' then m.quantity else -m.quantity end)`.as('q')])
        .groupBy('m.product_id'), t, 'x.site_id').execute();
      const posUnit = new Map(posMoves.filter((m) => Number(m.q) > 0).map((m) => [m.productId, Number(m.v) / Number(m.q)]));

      const customers = new Map<string, Acc & { code: string | null; name: string }>();
      const items = new Map<string, Acc>();
      const totals = acc();
      const add = (a: Acc, ht: number, cost: number | null, estimated: boolean, qty: number, doc: string) => {
        a.salesHt += ht; a.qty += qty; a.docs.add(doc);
        if (cost === null) a.unknown += ht;
        else { a.cost += cost; a.known += ht; if (estimated) a.estimated += ht; }
      };
      const book = (r: { docId: string; contactId: string | null; contactCode: string | null; contactName: string | null; productId: string | null; description: string }, ht: number, cost: number | null, estimated: boolean, qty: number) => {
        const ck = r.contactId ?? COUNTER;
        const c = customers.get(ck) ?? Object.assign(acc(), { code: r.contactCode, name: r.contactName ?? 'Clients au comptoir' });
        customers.set(ck, c);
        add(c, ht, cost, estimated, qty, r.docId);
        const ik = r.productId ?? `free:${r.description.trim().toLowerCase()}`;
        const i = items.get(ik) ?? acc();
        items.set(ik, i);
        add(i, ht, cost, estimated, qty, r.docId);
        add(totals, ht, cost, estimated, qty, r.docId);
      };

      for (const l of lines) {
        const sign = Number(l.sign), ht = sign * Number(l.ht), qty = sign * Number(l.qty);
        const key = `${l.docId}:${l.productId}`;
        if (l.productId && moved.has(key)) {
          const share = Math.abs(Number(l.qty)) / (qtyIn.get(key) || 1);
          book(l, ht, moved.get(key)! * share, false, qty);
        } else if (sign < 0) {
          // Avoir sans retour de marchandise (remise, geste commercial) : le chiffre d'affaires baisse, le coût ne bouge pas.
          book(l, ht, 0, false, 0);
        } else {
          const u = unitCost(l.productId);
          book(l, ht, u === null ? null : qty * u, true, qty);
        }
      }
      for (const l of pos) {
        const sign = Number(l.sign), ht = sign * Number(l.ht), qty = sign * Number(l.qty);
        const real = posUnit.get(l.productId);
        if (sign < 0 && !l.restock) book(l, ht, 0, false, 0);
        else if (real !== undefined) book(l, ht, qty * real, false, qty);
        else { const u = unitCost(l.productId); book(l, ht, u === null ? null : qty * u, true, qty); }
      }

      const view = (a: Acc) => {
        const margin = a.known - a.cost;
        return { salesHt: round(a.salesHt), cost: round(a.cost), margin: round(margin), rate: a.known > 0 ? Math.round((margin / a.known) * 1000) / 10 : null,
          estimatedHt: round(a.estimated), unknownHt: round(a.unknown), documents: a.docs.size };
      };
      const firstLine = new Map<string, string>();
      for (const l of [...lines, ...pos]) if (!l.productId) firstLine.set(`free:${l.description.trim().toLowerCase()}`, l.description.trim());
      return {
        from, to, totals: view(totals),
        customers: [...customers].map(([id, c]) => ({ id: id === COUNTER ? null : id, code: c.code, name: c.name, ...view(c) }))
          .filter((c) => c.salesHt !== 0 || c.cost !== 0).sort((a, b) => b.margin - a.margin),
        products: [...items].map(([id, a]) => {
          const p = products.get(id);
          return { id: p ? id : null, code: p?.code ?? null, name: p?.name ?? firstLine.get(id) ?? 'Ligne libre', unit: p?.unit ?? null, kind: p?.kind ?? null, quantity: Math.round(a.qty * 1000) / 1000, ...view(a) };
        }).filter((p) => p.salesHt !== 0 || p.cost !== 0).sort((a, b) => b.margin - a.margin),
      };
    });
  }
}
