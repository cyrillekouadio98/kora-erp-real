/**
 * Système minimal de trésorerie (SMT, SYSCOHADA révisé) : états financiers simplifiés des très petites entités —
 * bilan, compte de résultat, état des recettes et dépenses de trésorerie et notes simplifiées.
 *
 * Kora tient une comptabilité en partie double : les états du SMT sont obtenus en regroupant les rubriques du système
 * normal (même résultat, même total de bilan), et l'état des recettes et dépenses à partir des mouvements de trésorerie
 * (classe 5) ventilés selon les comptes de contrepartie de chaque écriture.
 */
import type { SheetRow } from './dsf';

const round = (n: number) => Math.round(n * 100) / 100;
const starts = (code: string, ps: string[]) => ps.some((p) => code.startsWith(p));

/** Plafonds de chiffre d'affaires annuel du SMT (acte uniforme relatif au droit comptable, art. 13), en FCFA. */
export const SMT_THRESHOLDS = { trade: 60_000_000, crafts: 40_000_000, services: 30_000_000 } as const;

export function smtEligibility(revenue: number, activity: string | null) {
  // Activité mixte : le plafond le plus bas s'applique par prudence.
  const threshold = activity === 'trade' ? SMT_THRESHOLDS.trade : SMT_THRESHOLDS.services;
  const basis = activity === 'trade' ? 'négoce' : activity === 'services' ? 'services' : activity === 'mixed' ? 'activité mixte (plafond des services retenu)' : 'activité non renseignée (plafond des services retenu)';
  return { eligible: revenue <= threshold, revenue, threshold, basis, thresholds: SMT_THRESHOLDS };
}

interface Line { key: string; label: string; refs: string[]; sign?: 1 | -1 }
const ASSETS: Line[] = [
  { key: 'fixed', label: 'Immobilisations (montant net)', refs: ['AZ'] },
  { key: 'stock', label: 'Stocks', refs: ['BB'] },
  { key: 'receivables', label: 'Clients et autres créances', refs: ['BA', 'BG', 'BU'] },
  { key: 'cash', label: 'Trésorerie (caisse, banque, monnaie électronique)', refs: ['BT'] },
];
const LIABILITIES: Line[] = [
  { key: 'equity', label: 'Compte de l’exploitant, capital et réserves', refs: ['CA', 'CB', 'CD', 'CE', 'CF', 'CG', 'CH', 'CL', 'CM'] },
  { key: 'result', label: 'Résultat de l’exercice', refs: ['CJ'] },
  { key: 'loans', label: 'Emprunts et dettes financières', refs: ['DD'] },
  { key: 'suppliers', label: 'Fournisseurs', refs: ['DJ'] },
  { key: 'otherDebts', label: 'Dettes fiscales, sociales et autres dettes', refs: ['DH', 'DI', 'DK', 'DM', 'DN', 'DV'] },
  { key: 'overdraft', label: 'Trésorerie-passif (découverts)', refs: ['DT'] },
];
const INCOME: Line[] = [
  { key: 'goods', label: 'Ventes de marchandises', refs: ['TA'] },
  { key: 'services', label: 'Ventes de produits et prestations de services', refs: ['TB', 'TC', 'TD'] },
  { key: 'otherIncome', label: 'Autres produits (subventions, produits financiers et divers)', refs: ['TE', 'TF', 'TG', 'TH', 'TI', 'TJ', 'TK', 'TL', 'TM', 'TN', 'TO'] },
  { key: 'purchases', label: 'Achats de marchandises', refs: ['RA'], sign: -1 },
  { key: 'stockChange', label: 'Variation des stocks de marchandises', refs: ['RB'], sign: -1 },
  { key: 'supplies', label: 'Achats de matières, fournitures et autres achats (variation comprise)', refs: ['RC', 'RD', 'RE', 'RF'], sign: -1 },
  { key: 'external', label: 'Transports et services extérieurs (loyers, entretien, assurances…)', refs: ['RG', 'RH'], sign: -1 },
  { key: 'taxes', label: 'Impôts et taxes', refs: ['RI'], sign: -1 },
  { key: 'staff', label: 'Charges de personnel', refs: ['RK'], sign: -1 },
  { key: 'depreciation', label: 'Dotations aux amortissements et provisions', refs: ['RL', 'RN'], sign: -1 },
  { key: 'financial', label: 'Frais financiers', refs: ['RM'], sign: -1 },
  { key: 'otherCharges', label: 'Autres charges (diverses et hors activités ordinaires)', refs: ['RJ', 'RO', 'RP', 'RQ'], sign: -1 },
  { key: 'incomeTax', label: 'Impôt sur le résultat', refs: ['RS'], sign: -1 },
];

type Row = { ref: string; net: number; previous: number; gross?: number; depreciation?: number };
const sum = (rows: Row[], refs: string[], k: 'net' | 'previous' | 'gross' | 'depreciation') => round(refs.reduce((s, r) => s + (rows.find((x) => x.ref === r)?.[k] ?? 0), 0));

/** Bilan et compte de résultat du SMT, regroupés depuis les rubriques du système normal. */
export function smtStatements(assets: SheetRow[], liabilities: SheetRow[], income: Row[]) {
  const bs = (lines: Line[], rows: Row[], asset: boolean) => {
    const out = lines.map((l) => ({ key: l.key, label: l.label, total: false, net: sum(rows, l.refs, 'net'), previous: sum(rows, l.refs, 'previous'),
      ...(asset && l.key === 'fixed' ? { gross: sum(rows, l.refs, 'gross'), depreciation: sum(rows, l.refs, 'depreciation') } : {}) }));
    out.push({ key: 'total', label: asset ? 'TOTAL ACTIF' : 'TOTAL PASSIF', total: true, net: round(out.reduce((s, r) => s + r.net, 0)), previous: round(out.reduce((s, r) => s + r.previous, 0)) });
    return out;
  };
  const inc = INCOME.map((l) => ({ key: l.key, label: l.label, kind: (l.sign === -1 ? 'charge' : 'income') as 'charge' | 'income', net: sum(income, l.refs, 'net'), previous: sum(income, l.refs, 'previous') }));
  const tot = (kind: 'income' | 'charge', k: 'net' | 'previous') => round(inc.filter((l) => l.kind === kind).reduce((s, l) => s + l[k], 0));
  const result = { net: round(tot('income', 'net') - tot('charge', 'net')), previous: round(tot('income', 'previous') - tot('charge', 'previous')) };
  return {
    assets: bs(ASSETS, assets, true), liabilities: bs(LIABILITIES, liabilities, false),
    income: { lines: inc, totalIncome: { net: tot('income', 'net'), previous: tot('income', 'previous') }, totalCharges: { net: tot('charge', 'net'), previous: tot('charge', 'previous') }, result },
  };
}

/** Rubriques de l'état des recettes et dépenses : selon le compte de contrepartie du mouvement de trésorerie. */
const RECEIPTS: [string, string, string[]][] = [
  ['sales', 'Ventes et encaissements des clients (TVA collectée comprise)', ['41', '70', '443']],
  ['contributions', 'Apports de l’exploitant ou des associés', ['10', '46']],
  ['loans', 'Emprunts reçus', ['16', '17']],
  ['other', 'Autres recettes', ['']],
];
const PAYMENTS: [string, string, string[]][] = [
  ['purchases', 'Achats et règlements des fournisseurs (TVA déductible comprise)', ['40', '60', '445']],
  ['external', 'Transports, loyers et services extérieurs', ['61', '62', '63']],
  ['staff', 'Salaires et charges sociales', ['42', '43', '66']],
  ['taxes', 'Impôts et taxes', ['44', '64', '89']],
  ['investments', 'Achats d’immobilisations', ['2', '481', '482']],
  ['loans', 'Remboursements d’emprunts et frais financiers', ['16', '17', '67']],
  ['withdrawals', 'Prélèvements de l’exploitant', ['104', '108', '46']],
  ['other', 'Autres dépenses', ['']],
];

export interface CashLine { entry: string; account: string; debit: number; credit: number }

/**
 * Recettes et dépenses de trésorerie : pour chaque écriture qui touche la classe 5, sa variation de trésorerie est répartie
 * entre ses comptes de contrepartie (au prorata de leurs montants) puis rangée par nature. Les virements entre comptes
 * de trésorerie s'annulent.
 */
export function cashJournal(lines: CashLine[], opening: number, closing: number) {
  const byEntry = new Map<string, CashLine[]>();
  for (const l of lines) byEntry.set(l.entry, [...(byEntry.get(l.entry) ?? []), l]);
  const rec: Record<string, number> = Object.fromEntries(RECEIPTS.map(([k]) => [k, 0]));
  const pay: Record<string, number> = Object.fromEntries(PAYMENTS.map(([k]) => [k, 0]));
  const pick = (cats: [string, string, string[]][], account: string) => cats.find(([, , ps]) => ps[0] !== '' && starts(account, ps))?.[0] ?? 'other';
  for (const ls of byEntry.values()) {
    const cash = round(ls.filter((l) => l.account.startsWith('5')).reduce((s, l) => s + l.debit - l.credit, 0));
    if (!cash) continue;
    const others = ls.filter((l) => !l.account.startsWith('5')).map((l) => ({ account: l.account, w: Math.abs(l.debit - l.credit) })).filter((o) => o.w);
    const total = others.reduce((s, o) => s + o.w, 0);
    if (!total) { (cash > 0 ? rec : pay).other += Math.abs(cash); continue; }
    for (const o of others) {
      const part = Math.abs(cash) * (o.w / total);
      if (cash > 0) rec[pick(RECEIPTS, o.account)] += part; else pay[pick(PAYMENTS, o.account)] += part;
    }
  }
  const receipts = RECEIPTS.map(([k, label]) => ({ key: k, label, amount: round(rec[k]) }));
  const payments = PAYMENTS.map(([k, label]) => ({ key: k, label, amount: round(pay[k]) }));
  const totalReceipts = round(receipts.reduce((s, r) => s + r.amount, 0)), totalPayments = round(payments.reduce((s, r) => s + r.amount, 0));
  const computed = round(opening + totalReceipts - totalPayments);
  return { opening, receipts, totalReceipts, payments, totalPayments, closing, computed, balanced: Math.abs(computed - closing) < 1 };
}
