import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { sql } from 'kysely';
import { z } from 'zod';
import { AllowWhenReadOnly, Permission, Tenant } from '../../common/decorators';
import { badRequest, conflict } from '../../common/errors';
import { RequireFeature } from '../../common/features';
import type { TenantInfo } from '../../common/request-context';
import { parse } from '../../common/validation';
import { DatabaseService, TenantTrx } from '../../db/database.service';
import { AuditService } from '../audit/audit.service';
import { isoDate } from '../sales/sales.controller';

const FEATURE = 'opening_balance_import';
/** Référence des écritures de balance d'ouverture importées : une seule par date tant qu'elle n'est pas contre-passée. */
export const OPENING_REFERENCE = 'BALANCE-OUVERTURE';
const round = (n: number) => Math.round(n * 100) / 100;
const fr = (d: string) => d.split('-').reverse().join('/');

const LineSchema = z.object({
  line: z.number().int().min(0).optional(),
  account: z.string().trim().regex(/^[1-9]\d{1,5}$/, { message: 'Numéro de compte invalide' }).transform((s) => s.padEnd(6, '0')),
  name: z.string().trim().max(120).optional().nullable(),
  contactId: z.string().uuid().nullable().optional(),
  debit: z.coerce.number().min(0).max(1e13).default(0),
  credit: z.coerce.number().min(0).max(1e13).default(0),
}).strict();
const ImportSchema = z.object({ date: isoDate, lines: z.array(LineSchema).min(1, { message: 'La balance est vide.' }).max(5000) }).strict();

type Key = string; // compte|tiers

/**
 * Balance d'ouverture : on importe la balance au jour de démarrage (export de l'ancien logiciel ou du cabinet), Kora en fait une
 * écriture d'à-nouveaux en brouillon. Le solde de chaque compte (et de chaque tiers) à cette date devient celui du fichier : les
 * à-nouveaux déjà passés (caisse, banque, stock, immobilisations) et les écritures antérieures sont déduits, rien n'est compté deux fois.
 * Les comptes de gestion (classes 6, 7 et 8) d'une balance non clôturée sont regroupés en résultat (131 bénéfice, 139 perte).
 */
@ApiTags('Comptabilité')
@Controller('company/accounting/opening-balance')
@RequireFeature(FEATURE)
export class OpeningBalanceController {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  /** Soldes déjà enregistrés au jour d'ouverture, par compte et par tiers : écritures validées antérieures et à-nouveaux du jour. */
  private async existing(trx: TenantTrx, date: string) {
    const rows = await trx.selectFrom('journal_line as l').innerJoin('journal_entry as e', (j) => j.onRef('e.id', '=', 'l.entry_id').onRef('e.company_id', '=', 'l.company_id'))
      .where('e.status', '=', 'posted')
      .where((eb) => eb.or([eb('e.date', '<', date), eb.and([eb('e.date', '=', date), eb('e.journal_code', '=', 'AN')])]))
      .select(['l.account_code as account', 'l.contact_id as contactId', sql<string>`sum(l.debit - l.credit)`.as('net')])
      .groupBy(['l.account_code', 'l.contact_id']).execute();
    const map = new Map<Key, number>();
    for (const r of rows) if (round(Number(r.net))) map.set(`${r.account}|${r.contactId ?? ''}`, round(Number(r.net)));
    return map;
  }

  private async current(trx: TenantTrx, date: string) {
    return trx.selectFrom('journal_entry').select(['id', 'number', 'status']).where('reference', '=', OPENING_REFERENCE).where('date', '=', date)
      .where('source_type', '=', 'manual').where('reversed_by', 'is', null).where('reversal_of', 'is', null).executeTakeFirst();
  }

  /** Ce qui est déjà en place au jour d'ouverture, pour l'aperçu de l'import. */
  @Permission('accounting.read') @AllowWhenReadOnly()
  @Get()
  status(@Tenant() t: TenantInfo, @Query() query: unknown) {
    const { date } = parse(z.object({ date: isoDate }), query);
    return this.db.tenant(t.ctx, async (trx) => {
      const existing = await this.existing(trx, date);
      const names = new Map((await trx.selectFrom('ledger_account').select(['code', 'name']).execute()).map((a) => [a.code, a.name]));
      const byAccount = new Map<string, number>();
      for (const [k, v] of existing) { const a = k.split('|')[0]; byAccount.set(a, round((byAccount.get(a) ?? 0) + v)); }
      const c = await trx.selectFrom('company').select('accounting_locked_until').where('id', '=', t.companyId).executeTakeFirstOrThrow();
      return {
        date, lockedUntil: c.accounting_locked_until, imported: (await this.current(trx, date)) ?? null,
        existing: [...byAccount].filter(([, v]) => v).sort(([a], [b]) => a.localeCompare(b)).map(([account, balance]) => ({ account, name: names.get(account) ?? '', balance })),
      };
    });
  }

  @Permission('accounting.create')
  @Post()
  import(@Tenant() t: TenantInfo, @Body() body: unknown) {
    const input = parse(ImportSchema, body);
    return this.db.tenant(t.ctx, async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`opening_balance:${t.companyId}`}))`.execute(trx);
      const c = await trx.selectFrom('company').select('accounting_locked_until').where('id', '=', t.companyId).executeTakeFirstOrThrow();
      if (c.accounting_locked_until && input.date <= c.accounting_locked_until) {
        throw conflict(`La comptabilité est clôturée jusqu'au ${fr(c.accounting_locked_until)} : choisissez une date d'ouverture postérieure.`, 'period_locked');
      }
      const already = await this.current(trx, input.date);
      if (already) {
        throw conflict(already.status === 'draft'
          ? `Une balance d'ouverture au ${fr(input.date)} est déjà importée en brouillon : supprimez-la dans « Écritures » avant d'en importer une autre.`
          : `La balance d'ouverture au ${fr(input.date)} est déjà validée (${already.number}) : contre-passez-la avant d'en importer une autre.`, 'opening_exists');
      }

      // Comptes : ceux du plan, et ceux du fichier à créer sous un compte existant (601100 sous 601000).
      const plan = new Map((await trx.selectFrom('ledger_account').select(['code', 'name', 'archived_at']).execute()).map((a) => [a.code, a]));
      const errors: string[] = [];
      const where = (l: z.infer<typeof LineSchema>) => (l.line ? `ligne ${l.line} : ` : '');
      const toCreate = new Map<string, string>();
      for (const l of input.lines) {
        const cls = l.account[0];
        if (cls === '9') { errors.push(`${where(l)}le compte ${l.account} est un compte analytique (classe 9), il n'a pas sa place dans la balance générale.`); continue; }
        if (l.contactId && cls !== '4') errors.push(`${where(l)}un tiers ne se rattache qu'à un compte de la classe 4 (compte ${l.account}).`);
        if (Number(cls) >= 6) continue; // regroupés en résultat
        const a = plan.get(l.account);
        if (a?.archived_at) errors.push(`${where(l)}le compte ${l.account} est archivé.`);
        if (!a && !toCreate.has(l.account)) {
          const parent = [...plan.keys()].some((code) => code !== l.account && l.account.startsWith(code.replace(/0+$/, '')));
          if (!parent) errors.push(`${where(l)}le compte ${l.account} n'existe pas et ne se rattache à aucun compte du plan SYSCOHADA.`);
          else toCreate.set(l.account, (l.name?.trim() || `Compte ${l.account}`).slice(0, 120));
        }
      }
      const contactIds = [...new Set(input.lines.map((l) => l.contactId).filter((x): x is string => !!x))];
      if (contactIds.length) {
        const found = new Set((await trx.selectFrom('contact').select('id').where('id', 'in', contactIds).execute()).map((x) => x.id));
        for (const l of input.lines) if (l.contactId && !found.has(l.contactId)) errors.push(`${where(l)}tiers introuvable.`);
      }
      if (errors.length) throw badRequest(errors.slice(0, 20).join('\n') + (errors.length > 20 ? `\n… et ${errors.length - 20} autre(s) erreur(s).` : ''), { errors }, 'invalid_balance');

      // Soldes du fichier par compte et par tiers ; la gestion (6, 7, 8) devient le résultat de l'exercice précédent.
      const target = new Map<Key, number>();
      let result = 0, totalDebit = 0, totalCredit = 0;
      for (const l of input.lines) {
        const net = round(l.debit - l.credit);
        totalDebit += Math.max(net, 0); totalCredit += Math.max(-net, 0);
        if (Number(l.account[0]) >= 6) { result = round(result + net); continue; }
        const k = `${l.account}|${l.contactId ?? ''}`;
        target.set(k, round((target.get(k) ?? 0) + net));
      }
      const gap = round(totalDebit - totalCredit);
      if (gap) throw badRequest(`La balance n'est pas équilibrée : soldes débiteurs ${totalDebit.toLocaleString('fr-FR')}, soldes créditeurs ${totalCredit.toLocaleString('fr-FR')} (écart ${Math.abs(gap).toLocaleString('fr-FR')}).`, { totalDebit: round(totalDebit), totalCredit: round(totalCredit) }, 'unbalanced_balance');
      if (result) { const k = result < 0 ? '131000|' : '139000|'; target.set(k, round((target.get(k) ?? 0) + result)); }

      // Écriture : la différence entre le fichier et ce qui est déjà enregistré, compte par compte et tiers par tiers.
      const existing = await this.existing(trx, input.date);
      const keys = [...new Set([...target.keys(), ...existing.keys()])].sort();
      const lines = keys.map((k) => {
        const [account, contactId] = k.split('|');
        return { account, contactId: contactId || null, diff: round((target.get(k) ?? 0) - (existing.get(k) ?? 0)) };
      }).filter((l) => l.diff && Number(l.account[0]) <= 5);
      // Les comptes de gestion déjà mouvementés avant la date ne sont pas soldés par la balance : on ne garde que le bilan.
      const balance = round(lines.reduce((s, l) => s + l.diff, 0));
      if (balance) {
        // Écart dû à des écritures de gestion antérieures non clôturées : porté en report à nouveau.
        lines.push({ account: balance > 0 ? '121000' : '129000', contactId: null, diff: -balance });
      }
      if (!lines.length) throw conflict(`Les soldes au ${fr(input.date)} sont déjà ceux du fichier : rien à importer.`, 'nothing_to_import');

      for (const [code, name] of toCreate) {
        await trx.insertInto('ledger_account').values({ company_id: t.companyId, code, name, is_system: false }).execute();
      }
      const label = `Balance d'ouverture au ${fr(input.date)}`;
      const e = await trx.insertInto('journal_entry').values({
        company_id: t.companyId, journal_code: 'AN', date: input.date, label, reference: OPENING_REFERENCE, source_type: 'manual',
        source_id: null, reversal_of: null, number: null, reversed_by: null, created_by: t.ctx.userId, posted_by: null,
      }).returning('id').executeTakeFirstOrThrow();
      const names = new Map([...plan].map(([code, a]) => [code, a.name]));
      for (const [code, name] of toCreate) names.set(code, name);
      for (let i = 0; i < lines.length; i += 500) {
        await trx.insertInto('journal_line').values(lines.slice(i, i + 500).map((l, j) => ({
          company_id: t.companyId, entry_id: e.id, position: i + j + 1, account_code: l.account, contact_id: l.contactId,
          label: (names.get(l.account) ? `${label} — ${names.get(l.account)}` : label).slice(0, 200),
          debit: l.diff > 0 ? l.diff : 0, credit: l.diff < 0 ? -l.diff : 0,
        }))).execute();
      }
      const deducted = keys.filter((k) => existing.has(k) && Number(k[0]) <= 5).length;
      await this.audit.tenant(trx, t.ctx, { action: 'accounting.opening_balance_imported', entityType: 'journal_entry', entityId: e.id,
        data: { date: input.date, lines: lines.length, accountsCreated: [...toCreate.keys()], result, deducted } });
      return { id: e.id, date: input.date, label, lines: lines.length, accountsCreated: [...toCreate].map(([code, name]) => ({ code, name })),
        result: -result, deducted, totalDebit: round(totalDebit), totalCredit: round(totalCredit) };
    });
  }
}
