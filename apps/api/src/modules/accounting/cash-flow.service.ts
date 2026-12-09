import { Injectable } from '@nestjs/common';
import type { TenantInfo } from '../../common/request-context';
import { DatabaseService, TenantTrx } from '../../db/database.service';

const round = (n: number) => Math.round(n * 100) / 100;
const starts = (code: string, prefixes: string[]) => prefixes.some((p) => code.startsWith(p));

/** Mouvements d'un compte sur la période : total des débits et des crédits. */
export type Movement = { code: string; debit: number; credit: number };

/** Comptes sans effet sur la trésorerie : amortissements, dépréciations et provisions (dotations − reprises, réintégrées dans la CAFG). */
const NON_CASH = ['15', '19', '28', '29', '39', '49'];
/** Créances d'exploitation (actif circulant) : le reste de la classe 4 est du passif circulant. */
const RECEIVABLES = ['409', '41', '445', '4449', '476', '478'];

/** Rubriques du TFT (SYSCOHADA révisé, méthode indirecte). */
export const LINES: { key: string; ref: string; label: string; block: 'operating' | 'investing' | 'equity' | 'debt' }[] = [
  { key: 'FA', ref: 'FA', label: "Capacité d'autofinancement globale (CAFG)", block: 'operating' },
  { key: 'FB', ref: 'FB', label: '− Variation de l’actif circulant HAO', block: 'operating' },
  { key: 'FC', ref: 'FC', label: '− Variation des stocks', block: 'operating' },
  { key: 'FD', ref: 'FD', label: '− Variation des créances', block: 'operating' },
  { key: 'FE', ref: 'FE', label: '+ Variation du passif circulant', block: 'operating' },
  { key: 'FF', ref: 'FF', label: '− Décaissements liés aux acquisitions d’immobilisations incorporelles', block: 'investing' },
  { key: 'FG', ref: 'FG', label: '− Décaissements liés aux acquisitions d’immobilisations corporelles', block: 'investing' },
  { key: 'FH', ref: 'FH', label: '− Décaissements liés aux acquisitions d’immobilisations financières', block: 'investing' },
  { key: 'FI', ref: 'FI', label: '+ Encaissements liés aux cessions d’immobilisations incorporelles et corporelles', block: 'investing' },
  { key: 'FJ', ref: 'FJ', label: '+ Encaissements liés aux cessions d’immobilisations financières', block: 'investing' },
  { key: 'FK', ref: 'FK', label: '+ Augmentations de capital par apports nouveaux', block: 'equity' },
  { key: 'FL', ref: 'FL', label: '+ Subventions d’investissement reçues', block: 'equity' },
  { key: 'FM', ref: 'FM', label: '− Prélèvements sur le capital', block: 'equity' },
  { key: 'FN', ref: 'FN', label: '− Dividendes versés', block: 'equity' },
  { key: 'FO', ref: 'FO', label: '+ Emprunts', block: 'debt' },
  { key: 'FP', ref: 'FP', label: '+ Autres dettes financières', block: 'debt' },
  { key: 'FQ', ref: 'FQ', label: '− Remboursements des emprunts et autres dettes financières', block: 'debt' },
];

/**
 * Tableau des flux de trésorerie par la méthode indirecte, à partir des mouvements de la période (hors à-nouveaux et
 * écriture de clôture). Chaque compte hors classe 5 est rangé dans une seule rubrique, dans le sens de son effet sur la
 * trésorerie (crédit = encaissement) : la somme des rubriques est donc exactement la variation de la trésorerie (classe 5).
 *
 * CAFG = résultat net − produits de cession (82) + valeur des immobilisations sorties + dotations − reprises
 *        − quote-part des subventions virée au résultat.
 */
export function computeCashFlow(moves: Movement[]) {
  const v: Record<string, number> = Object.fromEntries(LINES.map((l) => [l.key, 0]));
  let result = 0;
  const add = (key: string, amount: number) => { v[key] += amount; };
  for (const { code, debit, credit } of moves) {
    const net = credit - debit; // effet sur la trésorerie si le compte était réglé en espèces
    if (code.startsWith('5')) continue; // la trésorerie elle-même
    if (/^[678]/.test(code)) {
      result += net;
      if (code.startsWith('826')) { add('FA', -net); add('FJ', net); } // produit de cession d'immobilisations financières
      else if (code.startsWith('82')) { add('FA', -net); add('FI', net); } // produit de cession d'immobilisations corporelles ou incorporelles
      else add('FA', net);
    } else if (starts(code, NON_CASH)) add('FA', net);
    else if (code.startsWith('14')) { add('FL', credit); add('FA', -debit); } // subventions reçues ; la quote-part virée au résultat n'est pas encaissée
    else if (code.startsWith('104')) add('FM', net);
    else if (code.startsWith('10')) add('FK', net);
    else if (starts(code, ['11', '12', '13', '465'])) add('FN', net); // résultat distribué, réserves, dividendes à payer
    else if (code.startsWith('16')) { add('FO', credit); add('FQ', -debit); }
    else if (starts(code, ['17', '18'])) { add('FP', credit); add('FQ', -debit); }
    else if (code.startsWith('1')) add('FA', net);
    else if (starts(code, ['20', '21'])) { add('FF', -debit); add('FA', credit); } // sortie d'immobilisation : valeur réintégrée dans la CAFG
    else if (code.startsWith('27')) { add('FH', -debit); add('FJ', credit); } // prêts, dépôts et cautionnements remboursés
    else if (code.startsWith('26')) { add('FH', -debit); add('FA', credit); }
    else if (code.startsWith('2')) { add('FG', -debit); add('FA', credit); }
    else if (code.startsWith('3')) add('FC', net);
    else if (code.startsWith('461')) add('FK', net); // associés, apports en capital
    else if (starts(code, ['404', '481', '482'])) add('FG', net); // fournisseurs d'investissements
    else if (code.startsWith('485')) add('FI', net); // créances sur cessions d'immobilisations
    else if (starts(code, ['484', '488'])) add('FB', net);
    else if (code.startsWith('4') && starts(code, RECEIVABLES) && !code.startsWith('419')) add('FD', net);
    else add('FE', net); // passif circulant (fournisseurs, dettes fiscales et sociales, autres) et comptes non classés
  }
  for (const k of Object.keys(v)) v[k] = round(v[k]);
  const sum = (keys: string[]) => round(keys.reduce((s, k) => s + v[k], 0));
  const ZB = sum(['FA', 'FB', 'FC', 'FD', 'FE']);
  const ZC = sum(['FF', 'FG', 'FH', 'FI', 'FJ']);
  const ZD = sum(['FK', 'FL', 'FM', 'FN']);
  const ZE = sum(['FO', 'FP', 'FQ']);
  const ZF = round(ZD + ZE);
  return { values: v, result: round(result), workingCapital: sum(['FB', 'FC', 'FD', 'FE']), ZB, ZC, ZD, ZE, ZF, ZG: round(ZB + ZC + ZF) };
}

@Injectable()
export class CashFlowService {
  constructor(private readonly db: DatabaseService) {}

  /** Trésorerie nette (classe 5, débit − crédit) avant `from` : soldes antérieurs et à-nouveaux de la période. */
  private async treasury(trx: TenantTrx, from: string, to: string) {
    const r = await trx.selectFrom('journal_line as l').innerJoin('journal_entry as e', (j) => j.onRef('e.id', '=', 'l.entry_id').onRef('e.company_id', '=', 'l.company_id'))
      .select((eb) => [eb.fn.sum<string>('l.debit').as('d'), eb.fn.sum<string>('l.credit').as('c')])
      .where('e.status', '=', 'posted').where('l.account_code', 'like', '5%')
      .where((eb) => eb.or([eb('e.date', '<', from), eb.and([eb('e.journal_code', '=', 'AN'), eb('e.date', '<=', to)])]))
      .executeTakeFirst();
    return round(Number(r?.d ?? 0) - Number(r?.c ?? 0));
  }

  private async closingTreasury(trx: TenantTrx, to: string) {
    const r = await trx.selectFrom('journal_line as l').innerJoin('journal_entry as e', (j) => j.onRef('e.id', '=', 'l.entry_id').onRef('e.company_id', '=', 'l.company_id'))
      .select((eb) => [eb.fn.sum<string>('l.debit').as('d'), eb.fn.sum<string>('l.credit').as('c')])
      .where('e.status', '=', 'posted').where('l.account_code', 'like', '5%').where('e.date', '<=', to).executeTakeFirst();
    return round(Number(r?.d ?? 0) - Number(r?.c ?? 0));
  }

  /** TFT d'une période, dans une transaction ouverte (repris par la liasse). */
  async period(trx: TenantTrx, from: string, to: string) {
    const rows = await trx.selectFrom('journal_line as l').innerJoin('journal_entry as e', (j) => j.onRef('e.id', '=', 'l.entry_id').onRef('e.company_id', '=', 'l.company_id'))
      .select((eb) => ['l.account_code as code', eb.fn.sum<string>('l.debit').as('d'), eb.fn.sum<string>('l.credit').as('c')])
      .where('e.status', '=', 'posted').where('e.date', '>=', from).where('e.date', '<=', to)
      .where('e.journal_code', '!=', 'AN').where('e.source_type', '!=', 'year_closing')
      .groupBy('l.account_code').execute();
    const flows = computeCashFlow(rows.map((r) => ({ code: r.code, debit: Number(r.d ?? 0), credit: Number(r.c ?? 0) })));
    const opening = await this.treasury(trx, from, to);
    const closing = await this.closingTreasury(trx, to);
    return { from, to, ...flows, ZA: opening, ZH: round(opening + flows.ZG), closingTreasury: closing, balanced: round(opening + flows.ZG) === closing };
  }

  /** TFT de la période et de la même période un an plus tôt (colonne N−1). */
  async statement(t: TenantInfo, f: { from: string; to: string }) {
    const back = (d: string) => `${Number(d.slice(0, 4)) - 1}${d.slice(4)}`.replace(/-02-29$/, '-02-28');
    return this.db.tenant(t.ctx, async (trx) => ({
      lines: LINES, current: await this.period(trx, f.from, f.to), previous: await this.period(trx, back(f.from), back(f.to)),
    }));
  }
}
