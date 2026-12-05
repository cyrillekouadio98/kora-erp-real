/**
 * Aide à la DSF : états financiers du système normal SYSCOHADA révisé avec les références de la liasse (bilan AD…DZ,
 * compte de résultat TA…XI), notes sur l'actif immobilisé et contrôles de cohérence, calculés depuis la balance.
 *
 * Chaque compte de bilan va dans une seule rubrique : les comptes de tiers (classe 4) et de trésorerie (classe 5) à l'actif
 * ou au passif selon le sens de leur solde ; les amortissements et dépréciations (28, 29, 39, 49, 59) en colonne « Amort./Dépréc. »
 * de la rubrique de leur compte d'origine. Les comptes qu'aucune rubrique ne reprend sont signalés dans les contrôles.
 */
export type Balances = Map<string, number>; // compte → débit − crédit
const round = (n: number) => Math.round(n * 100) / 100;
const starts = (code: string, ps: string[]) => ps.some((p) => code.startsWith(p));

/** Compte d'amortissement ou de dépréciation d'une racine : 245 → 2845 et 2945 ; 31 → 391 ; 41 → 491 ; 52 → 592. */
function depreciation(p: string) {
  const rest = p.slice(1);
  switch (p[0]) {
    case '2': return [`28${rest}`, `29${rest}`];
    case '3': return [`39${rest}`];
    case '4': return [`49${rest}`];
    case '5': return [`59${rest}`];
    default: return [];
  }
}
const DEPRECIATION = ['28', '29', '39', '49', '59'];
const isDepreciation = (c: string) => starts(c, DEPRECIATION) && !starts(c, ['499', '599']);

interface Rubric { ref: string; label: string; gross: string[]; exclude?: string[]; side?: 'debit' | 'credit'; amortizable?: boolean }
interface Total { ref: string; label: string; sum: string[]; total: true }

export const ASSET_LINES: (Rubric | Total)[] = [
  { ref: 'AE', label: 'Frais de développement et de prospection', gross: ['211', '2181', '2191'], amortizable: true },
  { ref: 'AF', label: 'Brevets, licences, logiciels et droits similaires', gross: ['212', '213', '214', '2193'], amortizable: true },
  { ref: 'AG', label: 'Fonds commercial et droit au bail', gross: ['215', '216'], amortizable: true },
  { ref: 'AH', label: 'Autres immobilisations incorporelles', gross: ['217', '218', '219'], exclude: ['2181', '2191', '2193'], amortizable: true },
  { ref: 'AD', label: 'IMMOBILISATIONS INCORPORELLES', sum: ['AE', 'AF', 'AG', 'AH'], total: true },
  { ref: 'AJ', label: 'Terrains', gross: ['22'], amortizable: true },
  { ref: 'AK', label: 'Bâtiments', gross: ['231', '232', '233', '237', '2391'], amortizable: true },
  { ref: 'AL', label: 'Aménagements, agencements et installations', gross: ['234', '235', '238', '239'], exclude: ['2391'], amortizable: true },
  { ref: 'AM', label: 'Matériel, mobilier et actifs biologiques', gross: ['24'], exclude: ['245', '2495'], amortizable: true },
  { ref: 'AN', label: 'Matériel de transport', gross: ['245', '2495'], amortizable: true },
  { ref: 'AI', label: 'IMMOBILISATIONS CORPORELLES', sum: ['AJ', 'AK', 'AL', 'AM', 'AN'], total: true },
  { ref: 'AP', label: 'Avances et acomptes versés sur immobilisations', gross: ['25'], amortizable: true },
  { ref: 'AR', label: 'Titres de participation', gross: ['26'], amortizable: true },
  { ref: 'AS', label: 'Autres immobilisations financières', gross: ['27'], amortizable: true },
  { ref: 'AQ', label: 'IMMOBILISATIONS FINANCIÈRES', sum: ['AR', 'AS'], total: true },
  { ref: 'AZ', label: 'TOTAL ACTIF IMMOBILISÉ', sum: ['AD', 'AI', 'AP', 'AQ'], total: true },
  { ref: 'BA', label: 'Actif circulant HAO', gross: ['485', '488'], side: 'debit', amortizable: true },
  { ref: 'BB', label: 'Stocks et encours', gross: ['31', '32', '33', '34', '35', '36', '37', '38'], amortizable: true },
  { ref: 'BH', label: 'Fournisseurs, avances versées', gross: ['409'], side: 'debit', amortizable: true },
  { ref: 'BI', label: 'Clients', gross: ['41'], side: 'debit', amortizable: true },
  { ref: 'BJ', label: 'Autres créances', gross: ['4'], exclude: ['409', '41', '478', '479', '485', '488', '49'], side: 'debit', amortizable: true },
  { ref: 'BG', label: 'CRÉANCES ET EMPLOIS ASSIMILÉS', sum: ['BH', 'BI', 'BJ'], total: true },
  { ref: 'BK', label: 'TOTAL ACTIF CIRCULANT', sum: ['BA', 'BB', 'BG'], total: true },
  { ref: 'BQ', label: 'Titres de placement', gross: ['50'], amortizable: true },
  { ref: 'BR', label: 'Valeurs à encaisser', gross: ['51'], side: 'debit', amortizable: true },
  { ref: 'BS', label: 'Banques, chèques postaux, caisse et assimilés', gross: ['52', '53', '54', '55', '56', '57', '58'], side: 'debit', amortizable: true },
  { ref: 'BT', label: 'TOTAL TRÉSORERIE-ACTIF', sum: ['BQ', 'BR', 'BS'], total: true },
  { ref: 'BU', label: 'Écart de conversion-Actif', gross: ['478'] },
  { ref: 'BZ', label: 'TOTAL GÉNÉRAL', sum: ['AZ', 'BK', 'BT', 'BU'], total: true },
];

export const LIABILITY_LINES: (Rubric | Total)[] = [
  { ref: 'CA', label: "Capital", gross: ['101', '102', '103', '104', '108'] },
  { ref: 'CB', label: 'Apporteurs capital non appelé (−)', gross: ['109'] },
  { ref: 'CD', label: 'Primes liées au capital social', gross: ['105'] },
  { ref: 'CE', label: 'Écarts de réévaluation', gross: ['106'] },
  { ref: 'CF', label: 'Réserves indisponibles', gross: ['11'], exclude: ['118'] },
  { ref: 'CG', label: 'Réserves libres', gross: ['118'] },
  { ref: 'CH', label: 'Report à nouveau (+ ou −)', gross: ['12'] },
  { ref: 'CJ', label: "Résultat net de l'exercice (bénéfice + ou perte −)", gross: ['13'] },
  { ref: 'CL', label: "Subventions d'investissement", gross: ['14'] },
  { ref: 'CM', label: 'Provisions réglementées', gross: ['15'] },
  { ref: 'CP', label: 'TOTAL CAPITAUX PROPRES ET RESSOURCES ASSIMILÉES', sum: ['CA', 'CB', 'CD', 'CE', 'CF', 'CG', 'CH', 'CJ', 'CL', 'CM'], total: true },
  { ref: 'DA', label: 'Emprunts et dettes financières diverses', gross: ['16', '18'] },
  { ref: 'DB', label: 'Dettes de location-acquisition', gross: ['17'] },
  { ref: 'DC', label: 'Provisions pour risques et charges', gross: ['19'] },
  { ref: 'DD', label: 'TOTAL DETTES FINANCIÈRES ET RESSOURCES ASSIMILÉES', sum: ['DA', 'DB', 'DC'], total: true },
  { ref: 'DF', label: 'TOTAL RESSOURCES STABLES', sum: ['CP', 'DD'], total: true },
  { ref: 'DH', label: 'Dettes circulantes HAO', gross: ['481', '482', '484', '4998'], side: 'credit' },
  { ref: 'DI', label: 'Clients, avances reçues', gross: ['41'], side: 'credit' },
  { ref: 'DJ', label: "Fournisseurs d'exploitation", gross: ['40'], side: 'credit' },
  { ref: 'DK', label: 'Dettes fiscales et sociales', gross: ['42', '43', '44'], side: 'credit' },
  { ref: 'DM', label: 'Autres dettes', gross: ['4'], exclude: ['40', '41', '42', '43', '44', '478', '479', '481', '482', '484', '4998', '49'], side: 'credit' },
  { ref: 'DN', label: 'Provisions pour risques à court terme', gross: ['499', '599'] },
  { ref: 'DP', label: 'TOTAL PASSIF CIRCULANT', sum: ['DH', 'DI', 'DJ', 'DK', 'DM', 'DN'], total: true },
  { ref: 'DQ', label: "Banques, crédits d'escompte", gross: ['564', '565'], side: 'credit' },
  { ref: 'DR', label: 'Banques, établissements financiers et crédits de trésorerie', gross: ['5'], exclude: ['564', '565', '59'], side: 'credit' },
  { ref: 'DT', label: 'TOTAL TRÉSORERIE-PASSIF', sum: ['DQ', 'DR'], total: true },
  { ref: 'DV', label: 'Écart de conversion-Passif', gross: ['479'] },
  { ref: 'DZ', label: 'TOTAL GÉNÉRAL', sum: ['DF', 'DP', 'DT', 'DV'], total: true },
];

type Kind = 'p' | 'c';
interface IncomeRubric { ref: string; label: string; kind: Kind; accounts: string[]; exclude?: string[] }
interface IncomeTotal { ref: string; label: string; formula: [string, 1 | -1][]; total: true }
const f = (...xs: string[]): [string, 1 | -1][] => xs.map((x) => (x.startsWith('-') ? [x.slice(1), -1] : [x, 1]));
export const INCOME_LINES: (IncomeRubric | IncomeTotal)[] = [
  { ref: 'TA', label: 'Ventes de marchandises', kind: 'p', accounts: ['701'] },
  { ref: 'RA', label: 'Achats de marchandises', kind: 'c', accounts: ['601'] },
  { ref: 'RB', label: 'Variation de stocks de marchandises', kind: 'c', accounts: ['6031'] },
  { ref: 'XA', label: 'MARGE COMMERCIALE', formula: f('TA', '-RA', '-RB'), total: true },
  { ref: 'TB', label: 'Ventes de produits fabriqués', kind: 'p', accounts: ['702', '703', '704'] },
  { ref: 'TC', label: 'Travaux, services vendus', kind: 'p', accounts: ['705', '706'] },
  { ref: 'TD', label: 'Produits accessoires', kind: 'p', accounts: ['707'] },
  { ref: 'XB', label: "CHIFFRE D'AFFAIRES", formula: f('TA', 'TB', 'TC', 'TD'), total: true },
  { ref: 'TE', label: 'Production stockée (ou déstockage)', kind: 'p', accounts: ['73'] },
  { ref: 'TF', label: 'Production immobilisée', kind: 'p', accounts: ['72'] },
  { ref: 'TG', label: "Subventions d'exploitation", kind: 'p', accounts: ['71'] },
  { ref: 'TH', label: 'Autres produits', kind: 'p', accounts: ['75'] },
  { ref: 'TI', label: "Transferts de charges d'exploitation", kind: 'p', accounts: ['781'] },
  { ref: 'RC', label: 'Achats de matières premières et fournitures liées', kind: 'c', accounts: ['602'] },
  { ref: 'RD', label: 'Variation de stocks de matières premières et fournitures liées', kind: 'c', accounts: ['6032'] },
  { ref: 'RE', label: 'Autres achats', kind: 'c', accounts: ['604', '605', '608'] },
  { ref: 'RF', label: "Variation de stocks d'autres approvisionnements", kind: 'c', accounts: ['6033'] },
  { ref: 'RG', label: 'Transports', kind: 'c', accounts: ['61'] },
  { ref: 'RH', label: 'Services extérieurs', kind: 'c', accounts: ['62', '63'] },
  { ref: 'RI', label: 'Impôts et taxes', kind: 'c', accounts: ['64'] },
  { ref: 'RJ', label: 'Autres charges', kind: 'c', accounts: ['65'] },
  { ref: 'XC', label: 'VALEUR AJOUTÉE', formula: f('XA', 'TB', 'TC', 'TD', 'TE', 'TF', 'TG', 'TH', 'TI', '-RC', '-RD', '-RE', '-RF', '-RG', '-RH', '-RI', '-RJ'), total: true },
  { ref: 'RK', label: 'Charges de personnel', kind: 'c', accounts: ['66'] },
  { ref: 'XD', label: "EXCÉDENT BRUT D'EXPLOITATION", formula: f('XC', '-RK'), total: true },
  { ref: 'TJ', label: "Reprises d'amortissements, provisions et dépréciations", kind: 'p', accounts: ['791', '798', '799'] },
  { ref: 'RL', label: 'Dotations aux amortissements, aux provisions et dépréciations', kind: 'c', accounts: ['681', '691'] },
  { ref: 'XE', label: "RÉSULTAT D'EXPLOITATION", formula: f('XD', 'TJ', '-RL'), total: true },
  { ref: 'TK', label: 'Revenus financiers et assimilés', kind: 'p', accounts: ['77'] },
  { ref: 'TL', label: 'Reprises de provisions et dépréciations financières', kind: 'p', accounts: ['797'] },
  { ref: 'TM', label: 'Transferts de charges financières', kind: 'p', accounts: ['787'] },
  { ref: 'RM', label: 'Frais financiers et charges assimilées', kind: 'c', accounts: ['67'] },
  { ref: 'RN', label: 'Dotations aux provisions et aux dépréciations financières', kind: 'c', accounts: ['697'] },
  { ref: 'XF', label: 'RÉSULTAT FINANCIER', formula: f('TK', 'TL', 'TM', '-RM', '-RN'), total: true },
  { ref: 'XG', label: 'RÉSULTAT DES ACTIVITÉS ORDINAIRES', formula: f('XE', 'XF'), total: true },
  { ref: 'TN', label: "Produits des cessions d'immobilisations", kind: 'p', accounts: ['82'] },
  { ref: 'TO', label: 'Autres produits HAO', kind: 'p', accounts: ['84', '86', '88'] },
  { ref: 'RO', label: "Valeurs comptables des cessions d'immobilisations", kind: 'c', accounts: ['81'] },
  { ref: 'RP', label: 'Autres charges HAO', kind: 'c', accounts: ['83', '85'] },
  { ref: 'XH', label: 'RÉSULTAT HORS ACTIVITÉS ORDINAIRES', formula: f('TN', 'TO', '-RO', '-RP'), total: true },
  { ref: 'RQ', label: 'Participation des travailleurs', kind: 'c', accounts: ['87'] },
  { ref: 'RS', label: 'Impôts sur le résultat', kind: 'c', accounts: ['89'] },
  { ref: 'XI', label: 'RÉSULTAT NET', formula: f('XG', 'XH', '-RQ', '-RS'), total: true },
];

const isTotal = (l: Rubric | Total): l is Total => 'total' in l;
const isMgmt = (c: string) => /^[678]/.test(c);

export interface SheetRow { ref: string; label: string; total: boolean; gross?: number; depreciation?: number; net: number; previous: number; accounts?: string[] }

/** Une rubrique du bilan : brut, amortissements et net, avec les comptes repris (pour le détail et le contrôle). */
function rubric(l: Rubric, bal: Balances, asset: boolean, used: Set<string>) {
  const matches = (c: string, ps: string[], ex: string[]) => starts(c, ps) && !starts(c, ex);
  const ex = l.exclude ?? [];
  let gross = 0, dep = 0;
  const accounts: string[] = [];
  for (const [c, v] of bal) {
    if (!v) continue;
    if (!isDepreciation(c) || !asset) {
      if (isDepreciation(c) && !asset) continue;
      if (!matches(c, l.gross, ex)) continue;
      if (l.side === 'debit' && v <= 0) continue;
      if (l.side === 'credit' && v >= 0) continue;
      gross += asset ? v : -v; accounts.push(c); used.add(c);
    } else if (l.amortizable && matches(c, l.gross.flatMap(depreciation), ex.flatMap(depreciation))) {
      dep += -v; accounts.push(c); used.add(c);
    }
  }
  return { gross: round(gross), depreciation: round(dep), net: round(gross - dep), accounts };
}

export function balanceSheet(current: Balances, previous: Balances) {
  const usedN = new Set<string>(), usedP = new Set<string>();
  // Résultat : compte 13 et comptes de gestion pas encore soldés par la clôture.
  const result = (bal: Balances) => round(-[...bal].filter(([c]) => isMgmt(c)).reduce((s, [, v]) => s + v, 0));
  const build = (lines: (Rubric | Total)[], asset: boolean) => {
    const out: SheetRow[] = [];
    const by = new Map<string, SheetRow>();
    for (const l of lines) {
      let row: SheetRow;
      if (isTotal(l)) {
        const parts = l.sum.map((r) => by.get(r)!);
        const add = (k: 'gross' | 'depreciation' | 'net' | 'previous') => round(parts.reduce((s, p) => s + (p[k] ?? 0), 0));
        row = { ref: l.ref, label: l.label, total: true, ...(asset ? { gross: add('gross'), depreciation: add('depreciation') } : {}), net: add('net'), previous: add('previous') };
      } else {
        const n = rubric(l, current, asset, usedN), p = rubric(l, previous, asset, usedP);
        row = { ref: l.ref, label: l.label, total: false, ...(asset ? { gross: n.gross, depreciation: n.depreciation } : {}), net: n.net, previous: p.net, accounts: n.accounts };
        if (l.ref === 'CJ') { row.net = round(row.net + result(current)); row.previous = round(row.previous + result(previous)); }
      }
      by.set(l.ref, row); out.push(row);
    }
    return out;
  };
  const assets = build(ASSET_LINES, true), liabilities = build(LIABILITY_LINES, false);
  const unmapped = [...current].filter(([c, v]) => v && !isMgmt(c) && !usedN.has(c)).map(([c, v]) => ({ account: c, balance: v }));
  return { assets, liabilities, unmapped };
}

export function incomeStatement(current: Balances, previous: Balances) {
  const used = new Set<string>();
  const value = (l: IncomeRubric, mv: Balances, mark: boolean) => {
    let s = 0;
    for (const [c, v] of mv) if (starts(c, l.accounts) && !starts(c, l.exclude ?? [])) { s += l.kind === 'p' ? -v : v; if (mark) used.add(c); }
    return round(s);
  };
  const n = new Map<string, number>(), p = new Map<string, number>();
  const rows = INCOME_LINES.map((l) => {
    if ('total' in l) {
      const calc = (m: Map<string, number>) => round(l.formula.reduce((s, [r, sign]) => s + sign * (m.get(r) ?? 0), 0));
      n.set(l.ref, calc(n)); p.set(l.ref, calc(p));
      return { ref: l.ref, label: l.label, total: true, kind: null, net: n.get(l.ref)!, previous: p.get(l.ref)! };
    }
    n.set(l.ref, value(l, current, true)); p.set(l.ref, value(l, previous, false));
    return { ref: l.ref, label: l.label, total: false, kind: l.kind, net: n.get(l.ref)!, previous: p.get(l.ref)! };
  });
  const unmapped = [...current].filter(([c, v]) => v && isMgmt(c) && !used.has(c)).map(([c, v]) => ({ account: c, balance: v }));
  return { rows, unmapped, result: n.get('XI')! };
}

/** Note 3 : mouvements de l'actif immobilisé brut et des amortissements de l'exercice, par rubrique. */
export const FIXED_GROUPS = [
  { key: 'intangible', label: 'Immobilisations incorporelles', gross: ['21'] },
  { key: 'land', label: 'Terrains', gross: ['22'] },
  { key: 'buildings', label: 'Bâtiments, installations et agencements', gross: ['23'] },
  { key: 'equipment', label: 'Matériel, mobilier et actifs biologiques', gross: ['24'], exclude: ['245', '2495'] },
  { key: 'transport', label: 'Matériel de transport', gross: ['245', '2495'] },
  { key: 'advances', label: 'Avances et acomptes versés sur immobilisations', gross: ['25'] },
  { key: 'financial', label: 'Immobilisations financières', gross: ['26', '27'] },
];
export interface Movement { opening: number; debit: number; credit: number }

export function fixedAssetNotes(mv: Map<string, Movement>) {
  const pick = (ps: string[], ex: string[]) => [...mv].filter(([c]) => starts(c, ps) && !starts(c, ex));
  const sum = (rows: [string, Movement][], k: keyof Movement) => round(rows.reduce((s, [, m]) => s + m[k], 0));
  const lines = FIXED_GROUPS.map((g) => {
    const gross = pick(g.gross, [...(g.exclude ?? []), '28', '29']);
    const dep = pick(g.gross.flatMap(depreciation), (g.exclude ?? []).flatMap(depreciation));
    const gOpen = sum(gross, 'opening'), gIn = sum(gross, 'debit'), gOut = sum(gross, 'credit');
    const dOpen = -sum(dep, 'opening'), dIn = sum(dep, 'credit'), dOut = sum(dep, 'debit');
    return {
      key: g.key, label: g.label,
      gross: { opening: gOpen, increase: gIn, decrease: gOut, closing: round(gOpen + gIn - gOut) },
      depreciation: { opening: dOpen, increase: dIn, decrease: dOut, closing: round(dOpen + dIn - dOut) },
    };
  }).filter((l) => l.gross.opening || l.gross.closing || l.gross.increase || l.depreciation.opening || l.depreciation.closing);
  const tot = (part: 'gross' | 'depreciation', k: 'opening' | 'increase' | 'decrease' | 'closing') => round(lines.reduce((s, l) => s + l[part][k], 0));
  const total = (['gross', 'depreciation'] as const).reduce((o, part) => ({ ...o, [part]: { opening: tot(part, 'opening'), increase: tot(part, 'increase'), decrease: tot(part, 'decrease'), closing: tot(part, 'closing') } }), {} as any);
  return { lines, total };
}
