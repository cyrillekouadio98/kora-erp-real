import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { sql } from 'kysely';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { badRequest, conflict, notFound } from '../../common/errors';
import { RequireFeature } from '../../common/features';
import { isUuid } from '../../common/ids';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import { AuditService } from '../audit/audit.service';

const FEATURE = 'lettering';
const MAX_LINES = 500;
const round = (n: number) => Math.round(n * 100) / 100;
const cents = (n: number) => Math.round(n * 100);

const Account = z.string().trim().regex(/^4\d{1,5}$/, { message: 'Le lettrage porte sur un compte de tiers (classe 4)' }).transform((c) => c.padEnd(6, '0'));
/** Tiers : un identifiant de contact, ou « none » pour les lignes du compte sans tiers. */
const Party = z.union([z.literal('none'), z.string().uuid({ message: 'Tiers introuvable' })]);

/** Codes de lettrage dans l'ordre : AA, AB… ZZ, puis AAA… ZZZ, puis AAAA… */
export function letterCode(n: number) {
  let len = 2, size = 26 ** 2;
  while (n >= size && len < 4) { n -= size; len++; size = 26 ** len; }
  let out = '';
  for (let i = 0; i < len; i++) { out = String.fromCharCode(65 + (n % 26)) + out; n = Math.floor(n / 26); }
  return out;
}

type OpenLine = { id: string; date: string; debit: number; credit: number };

/**
 * Appariement automatique des lignes ouvertes d'un même compte et d'un même tiers :
 * 1. chaque débit avec le premier crédit de même montant (une facture et son règlement complet) ;
 * 2. puis, si les lignes restantes se soldent à zéro, elles forment ensemble un dernier lettrage.
 */
export function autoMatch(lines: OpenLine[]): string[][] {
  const sorted = [...lines].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const used = new Set<string>();
  const groups: string[][] = [];
  for (const d of sorted.filter((l) => l.debit > 0)) {
    const c = sorted.find((l) => l.credit > 0 && !used.has(l.id) && cents(l.credit) === cents(d.debit));
    if (c) { used.add(d.id); used.add(c.id); groups.push([d.id, c.id]); }
  }
  const rest = sorted.filter((l) => !used.has(l.id));
  if (rest.length >= 2 && rest.reduce((s, l) => s + cents(l.debit) - cents(l.credit), 0) === 0 && rest.some((l) => l.debit > 0) && rest.some((l) => l.credit > 0)) {
    groups.push(rest.map((l) => l.id));
  }
  return groups;
}

/**
 * Lettrage des comptes de tiers : rapprocher des lignes d'écritures validées d'un même compte et d'un même tiers dont
 * le total des débits égale celui des crédits (facture et règlement, facture et avoir…). Le lettrage ne modifie pas
 * les écritures : il se défait à tout moment, y compris sur une période clôturée.
 */
@ApiTags('Comptabilité')
@Controller('company/accounting/lettering')
@RequireFeature(FEATURE)
export class LetteringController {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  private lines(trx: TenantTrx) {
    return trx.selectFrom('journal_line as l')
      .innerJoin('journal_entry as e', (j) => j.onRef('e.id', '=', 'l.entry_id').onRef('e.company_id', '=', 'l.company_id'))
      .leftJoin('lettering_line as ll', (j) => j.onRef('ll.line_id', '=', 'l.id').onRef('ll.company_id', '=', 'l.company_id'))
      .where('e.status', '=', 'posted');
  }

  /** Comptes de tiers mouvementés, avec le nombre de lignes encore ouvertes (non lettrées) et leur solde. */
  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get('accounts')
  accounts(@Tenant() t: TenantInfo) {
    return this.db.tenant(t.ctx, async (trx) => {
      const rows = await this.lines(trx).innerJoin('ledger_account as a', (j) => j.onRef('a.code', '=', 'l.account_code').onRef('a.company_id', '=', 'l.company_id'))
        .where('l.account_code', 'like', '4%')
        .select(['l.account_code as code', 'a.name',
          sql<number>`count(*) filter (where ll.line_id is null)::int`.as('open'),
          sql<string>`coalesce(sum(l.debit - l.credit) filter (where ll.line_id is null), 0)`.as('openBalance'),
          sql<number>`count(*)::int`.as('total')])
        .groupBy(['l.account_code', 'a.name']).orderBy(sql`l.account_code collate "C"`).execute();
      return rows.map((r) => ({ ...r, openBalance: round(Number(r.openBalance)) }));
    });
  }

  /** Tiers d'un compte : lignes ouvertes, total des débits et crédits ouverts, solde. */
  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get('parties')
  parties(@Tenant() t: TenantInfo, @Query() query: unknown) {
    const q = parse(z.object({ account: Account }), query);
    return this.db.tenant(t.ctx, async (trx) => {
      const rows = await this.lines(trx).leftJoin('contact as c', (j) => j.onRef('c.id', '=', 'l.contact_id').onRef('c.company_id', '=', 'l.company_id'))
        .where('l.account_code', '=', q.account)
        .select(['l.contact_id as id', 'c.code', 'c.name',
          sql<number>`count(*) filter (where ll.line_id is null)::int`.as('open'),
          sql<string>`coalesce(sum(l.debit) filter (where ll.line_id is null), 0)`.as('openDebit'),
          sql<string>`coalesce(sum(l.credit) filter (where ll.line_id is null), 0)`.as('openCredit'),
          sql<number>`count(*)::int`.as('total')])
        .groupBy(['l.contact_id', 'c.code', 'c.name']).execute();
      return rows.map((r) => ({ id: r.id, code: r.code, name: r.name ?? 'Sans tiers', open: r.open, total: r.total,
        openDebit: round(Number(r.openDebit)), openCredit: round(Number(r.openCredit)), openBalance: round(Number(r.openDebit) - Number(r.openCredit)) }))
        .sort((a, b) => (b.open ? 1 : 0) - (a.open ? 1 : 0) || (a.id ? 0 : 1) - (b.id ? 0 : 1) || a.name.localeCompare(b.name, 'fr'));
    });
  }

  /** Lignes d'un compte pour un tiers, avec leur lettrage. show=open ne garde que les lignes non lettrées. */
  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get('lines')
  list(@Tenant() t: TenantInfo, @Query() query: unknown) {
    const q = parse(z.object({ account: Account, contactId: Party, show: z.enum(['open', 'all']).default('open') }), query);
    return this.db.tenant(t.ctx, async (trx) => {
      const rows = await this.lines(trx).leftJoin('lettering as g', (j) => j.onRef('g.id', '=', 'll.lettering_id').onRef('g.company_id', '=', 'll.company_id'))
        .where('l.account_code', '=', q.account)
        .$if(q.contactId === 'none', (b) => b.where('l.contact_id', 'is', null))
        .$if(q.contactId !== 'none', (b) => b.where('l.contact_id', '=', q.contactId))
        .$if(q.show === 'open', (b) => b.where('ll.line_id', 'is', null))
        .select(['l.id', 'e.id as entryId', 'e.date', 'e.number', 'e.journal_code as journal', 'e.reference', 'l.label', 'l.debit', 'l.credit',
          'g.id as letteringId', 'g.code as letter', 'g.auto'])
        .orderBy('e.date').orderBy('e.number').orderBy('l.position').limit(2000).execute();
      return rows.map((r) => ({ ...r, debit: Number(r.debit), credit: Number(r.credit) }));
    });
  }

  /** Nombre de lettrages d'un compte au code déjà pris, pour le code suivant ; verrou par compte contre les doublons. */
  private async nextCodes(trx: TenantTrx, t: TenantInfo, account: string) {
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`lettering:${t.companyId}:${account}`}))`.execute(trx);
    const taken = new Set((await trx.selectFrom('lettering').select('code').where('account_code', '=', account).execute()).map((r) => r.code));
    let n = taken.size;
    return () => { let c = letterCode(n++); while (taken.has(c)) c = letterCode(n++); taken.add(c); return c; };
  }

  private async create(trx: TenantTrx, t: TenantInfo, account: string, contactId: string | null, lines: OpenLine[], next: () => string, auto: boolean) {
    const amount = round(lines.reduce((s, l) => s + l.debit, 0));
    const g = await trx.insertInto('lettering').values({ company_id: t.companyId, account_code: account, contact_id: contactId, code: next(), amount, auto, created_by: t.ctx.userId })
      .returning(['id', 'code']).executeTakeFirstOrThrow();
    await trx.insertInto('lettering_line').values(lines.map((l) => ({ company_id: t.companyId, line_id: l.id, lettering_id: g.id }))).execute();
    return { ...g, amount, lines: lines.length };
  }

  /** Lettrage manuel des lignes choisies : même compte, même tiers, aucune déjà lettrée, débits = crédits. */
  @Permission('accounting.validate') @HttpCode(201)
  @Post()
  letter(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const input = parse(z.object({ lineIds: z.array(z.string().uuid()).min(2, { message: 'Choisissez au moins deux lignes' }).max(MAX_LINES) }).strict(), body);
    const ids = [...new Set(input.lineIds)];
    return this.db.tenant(t.ctx, async (trx) => {
      const rows = await this.lines(trx).where('l.id', 'in', ids)
        .select(['l.id', 'l.account_code as account', 'l.contact_id as contactId', 'e.date', 'l.debit', 'l.credit', 'll.line_id as lettered']).execute();
      if (rows.length !== ids.length) throw badRequest('Ligne introuvable ou écriture non validée : seules les écritures validées se lettrent.', undefined, 'line_not_found');
      const account = rows[0].account, contactId = rows[0].contactId;
      if (!account.startsWith('4')) throw badRequest('Le lettrage porte sur un compte de tiers (classe 4).', undefined, 'not_third_party');
      if (rows.some((r) => r.account !== account)) throw badRequest('Les lignes doivent être sur le même compte.', undefined, 'mixed_accounts');
      if (rows.some((r) => r.contactId !== contactId)) throw badRequest('Les lignes doivent concerner le même tiers.', undefined, 'mixed_parties');
      if (rows.some((r) => r.lettered)) throw conflict('Une des lignes est déjà lettrée : délettrez-la d’abord.', 'already_lettered');
      const lines = rows.map((r) => ({ id: r.id, date: r.date, debit: Number(r.debit), credit: Number(r.credit) }));
      const gap = round(lines.reduce((s, l) => s + l.debit - l.credit, 0));
      if (!lines.some((l) => l.debit) || !lines.some((l) => l.credit)) throw badRequest('Un lettrage rapproche des débits et des crédits.', undefined, 'one_sided');
      if (gap !== 0) throw badRequest(`Les débits et les crédits choisis ne s'équilibrent pas (écart de ${Math.abs(gap).toLocaleString('fr-FR')} FCFA).`, { gap }, 'unbalanced');
      const next = await this.nextCodes(trx, t, account);
      const g = await this.create(trx, t, account, contactId, lines, next, false);
      await this.audit.tenant(trx, t.ctx, { action: 'accounting.lettered', entityType: 'lettering', entityId: g.id, data: { account, contactId, code: g.code, amount: g.amount, lines: g.lines } });
      return g;
    });
  }

  /** Lettrage automatique d'un compte, pour un tiers ou pour tous : montants égaux, puis lignes restantes à solde nul. */
  @Permission('accounting.validate') @HttpCode(200)
  @Post('auto')
  auto(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const input = parse(z.object({ account: Account, contactId: Party.optional() }).strict(), body);
    return this.db.tenant(t.ctx, async (trx) => {
      const next = await this.nextCodes(trx, t, input.account);
      const rows = await this.lines(trx).where('l.account_code', '=', input.account).where('ll.line_id', 'is', null)
        .$if(input.contactId === 'none', (b) => b.where('l.contact_id', 'is', null))
        .$if(!!input.contactId && input.contactId !== 'none', (b) => b.where('l.contact_id', '=', input.contactId!))
        .select(['l.id', 'l.contact_id as contactId', 'e.date', 'l.debit', 'l.credit']).execute();
      const byParty = new Map<string | null, OpenLine[]>();
      for (const r of rows) {
        const list = byParty.get(r.contactId) ?? [];
        list.push({ id: r.id, date: r.date, debit: Number(r.debit), credit: Number(r.credit) });
        byParty.set(r.contactId, list);
      }
      let letterings = 0, lines = 0;
      for (const [contactId, list] of byParty) {
        const byId = new Map(list.map((l) => [l.id, l]));
        for (const group of autoMatch(list)) {
          await this.create(trx, t, input.account, contactId, group.map((id) => byId.get(id)!), next, true);
          letterings++; lines += group.length;
        }
      }
      if (letterings) await this.audit.tenant(trx, t.ctx, { action: 'accounting.auto_lettered', entityType: 'ledger_account', data: { account: input.account, contactId: input.contactId ?? null, letterings, lines } });
      return { letterings, lines };
    });
  }

  /** Délettrage : les lignes redeviennent ouvertes. */
  @Permission('accounting.validate') @HttpCode(200)
  @Delete(':id')
  unletter(@Tenant() t: TenantInfo, @Param('id') id: string) {
    if (!isUuid(id)) throw notFound('Lettrage');
    return this.db.tenant(t.ctx, async (trx) => {
      const g = await trx.deleteFrom('lettering').where('id', '=', id).returning(['id', 'code', 'account_code', 'contact_id', 'amount']).executeTakeFirst();
      if (!g) throw notFound('Lettrage');
      await this.audit.tenant(trx, t.ctx, { action: 'accounting.unlettered', entityType: 'lettering', entityId: id, data: { account: g.account_code, contactId: g.contact_id, code: g.code, amount: Number(g.amount) } });
      return { ok: true };
    });
  }
}
