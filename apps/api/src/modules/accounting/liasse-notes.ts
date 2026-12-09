/**
 * Notes annexes de la liasse SYSCOHADA révisé (système normal) calculables depuis la balance : chaque note est un tableau
 * de rubriques (comptes repris, N, N-1, variation) ou de mouvements (début, augmentations, diminutions, fin).
 * Les notes qui demandent des informations absentes des écritures (dirigeants, engagements hors bilan, effectifs par
 * catégorie, événements postérieurs…) sont listées à part, à compléter.
 */
import type { Balances, Movement, SheetRow } from './dsf';

const round = (n: number) => Math.round(n * 100) / 100;
const starts = (code: string, ps: string[]) => ps.some((p) => code.startsWith(p));

/**
 * Sens d'une rubrique : 'debit' (actif, charges) = débit − crédit ; 'credit' (passif, produits) = crédit − débit.
 * only : ne retient que les comptes dont le solde est dans ce sens (comptes de tiers rangés selon leur solde).
 */
interface Row { label: string; accounts: string[]; exclude?: string[]; sign: 'debit' | 'credit'; only?: 'debit' | 'credit' }
interface CompareNote { key: string; title: string; basis: 'balance' | 'result'; rows: (Row | { label: string; total: true; of?: number[] })[] }
interface MovementNote { key: string; title: string; accounts: string[]; exclude?: string[]; rows: Row[] }

const d = (label: string, accounts: string[], extra: Partial<Row> = {}): Row => ({ label, accounts, sign: 'debit', ...extra });
const c = (label: string, accounts: string[], extra: Partial<Row> = {}): Row => ({ label, accounts, sign: 'credit', ...extra });
const T = (label: string, of?: number[]) => ({ label, total: true as const, ...(of ? { of } : {}) });

export const COMPARE_NOTES: CompareNote[] = [
  { key: '4', title: 'Immobilisations financières', basis: 'balance', rows: [
    d('Titres de participation', ['26'], { exclude: ['269'] }), d('Prêts et créances', ['271', '272', '273', '274']), d('Dépôts et cautionnements versés', ['275']),
    d('Autres immobilisations financières', ['269', '276', '277', '278', '279']), d('Dépréciations des immobilisations financières (−)', ['296', '297']), T('TOTAL NET')] },
  { key: '5', title: 'Actif circulant et dettes circulantes HAO', basis: 'balance', rows: [
    d('Créances sur cessions d’immobilisations', ['485'], { only: 'debit' }), d('Autres créances HAO', ['488'], { only: 'debit' }), d('Dépréciations (−)', ['498']), T('TOTAL ACTIF CIRCULANT HAO', [0, 1, 2]),
    c('Fournisseurs d’investissements', ['481', '482'], { only: 'credit' }), c('Autres dettes HAO', ['484', '4998'], { only: 'credit' }), T('TOTAL DETTES CIRCULANTES HAO', [4, 5])] },
  { key: '6', title: 'Stocks et encours', basis: 'balance', rows: [
    d('Marchandises', ['31']), d('Matières premières et fournitures liées', ['32']), d('Autres approvisionnements', ['33']), d('Produits en cours', ['34']),
    d('Services en cours', ['35']), d('Produits finis', ['36']), d('Produits intermédiaires et résiduels', ['37']), d('Stocks en cours de route, en consignation ou en dépôt', ['38']),
    T('TOTAL BRUT', [0, 1, 2, 3, 4, 5, 6, 7]), d('Dépréciations des stocks (−)', ['39']), T('TOTAL NET', [8, 9])] },
  { key: '7', title: 'Clients', basis: 'balance', rows: [
    d('Clients', ['411', '4111'], { only: 'debit' }), d('Clients, effets à recevoir', ['412'], { only: 'debit' }), d('Clients, chèques et effets impayés', ['413'], { only: 'debit' }),
    d('Créances sur cessions courantes', ['414'], { only: 'debit' }), d('Clients douteux ou litigieux', ['416'], { only: 'debit' }), d('Clients, produits à recevoir', ['418'], { only: 'debit' }),
    d('Autres clients', ['41'], { exclude: ['411', '412', '413', '414', '416', '418', '419'], only: 'debit' }), T('TOTAL BRUT', [0, 1, 2, 3, 4, 5, 6]),
    d('Dépréciations des comptes clients (−)', ['491']), T('TOTAL NET', [7, 8])] },
  { key: '8', title: 'Autres créances', basis: 'balance', rows: [
    d('Fournisseurs, avances et acomptes versés', ['409'], { only: 'debit' }), d('Personnel', ['42'], { only: 'debit' }), d('Organismes sociaux', ['43'], { only: 'debit' }),
    d('État et collectivités publiques', ['44'], { only: 'debit' }), d('Organismes internationaux', ['45'], { only: 'debit' }), d('Associés et groupe', ['46'], { only: 'debit' }),
    d('Débiteurs divers et charges constatées d’avance', ['47'], { exclude: ['478', '479'], only: 'debit' }), T('TOTAL BRUT', [0, 1, 2, 3, 4, 5, 6]),
    d('Dépréciations des autres créances (−)', ['49'], { exclude: ['491', '498', '499'] }), T('TOTAL NET', [7, 8])] },
  { key: '9', title: 'Titres de placement', basis: 'balance', rows: [
    d('Titres du Trésor et bons de caisse à court terme', ['501']), d('Actions', ['502']), d('Obligations', ['503']), d('Autres titres de placement', ['50'], { exclude: ['501', '502', '503'] }),
    T('TOTAL BRUT', [0, 1, 2, 3]), d('Dépréciations (−)', ['590']), T('TOTAL NET', [4, 5])] },
  { key: '10', title: 'Valeurs à encaisser', basis: 'balance', rows: [
    d('Effets à encaisser', ['511']), d('Effets à l’encaissement', ['512']), d('Chèques à encaisser', ['513']), d('Chèques à l’encaissement', ['514']),
    d('Cartes de crédit et autres valeurs à encaisser', ['51'], { exclude: ['511', '512', '513', '514'] }), T('TOTAL')] },
  { key: '11', title: 'Disponibilités', basis: 'balance', rows: [
    d('Banques locales', ['521'], { only: 'debit' }), d('Autres banques', ['52'], { exclude: ['521'], only: 'debit' }), d('Établissements financiers et assimilés', ['53'], { only: 'debit' }),
    d('Instruments de trésorerie', ['54'], { only: 'debit' }), d('Monnaie électronique (Orange Money, MTN MoMo, Wave…)', ['55'], { only: 'debit' }),
    d('Caisse', ['57'], { only: 'debit' }), d('Régies d’avances et virements internes', ['58'], { only: 'debit' }), T('TOTAL')] },
  { key: '12', title: 'Écarts de conversion', basis: 'balance', rows: [
    d('Écarts de conversion-Actif (pertes latentes)', ['478']), c('Écarts de conversion-Passif (gains latents)', ['479'])] },
  { key: '13', title: 'Capital', basis: 'balance', rows: [
    c('Capital social', ['101']), c('Capital par dotation', ['102']), c('Capital personnel', ['103']), c('Compte de l’exploitant', ['104']),
    c('Autres éléments du capital', ['108']), c('Apporteurs, capital souscrit non appelé (−)', ['109']), T('TOTAL')] },
  { key: '14', title: 'Primes et réserves', basis: 'balance', rows: [
    c('Primes liées au capital social', ['105']), c('Écarts de réévaluation', ['106']), c('Réserve légale', ['111']), c('Réserves statutaires ou contractuelles', ['112']),
    c('Réserves réglementées', ['113']), c('Autres réserves', ['118']), c('Report à nouveau (+ ou −)', ['12']), T('TOTAL')] },
  { key: '15A', title: 'Subventions d’investissement et provisions réglementées', basis: 'balance', rows: [
    c('Subventions d’équipement', ['141']), c('Autres subventions d’investissement', ['14'], { exclude: ['141'] }), T('TOTAL SUBVENTIONS', [0, 1]),
    c('Amortissements dérogatoires', ['151']), c('Autres provisions réglementées et fonds assimilés', ['15'], { exclude: ['151'] }), T('TOTAL PROVISIONS RÉGLEMENTÉES', [3, 4])] },
  { key: '16A', title: 'Dettes financières et ressources assimilées', basis: 'balance', rows: [
    c('Emprunts obligataires', ['161']), c('Emprunts et dettes auprès des établissements de crédit', ['162']), c('Avances reçues de l’État', ['163']),
    c('Dépôts et cautionnements reçus', ['165']), c('Intérêts courus', ['166']), c('Autres emprunts et dettes', ['16', '18'], { exclude: ['161', '162', '163', '165', '166'] }),
    c('Dettes de location-acquisition', ['17']), T('TOTAL DETTES FINANCIÈRES', [0, 1, 2, 3, 4, 5, 6]),
    c('Provisions pour risques et charges', ['19']), T('TOTAL', [7, 8])] },
  { key: '17', title: 'Fournisseurs d’exploitation', basis: 'balance', rows: [
    c('Fournisseurs, dettes en compte', ['401'], { only: 'credit' }), c('Fournisseurs, effets à payer', ['402'], { only: 'credit' }),
    c('Fournisseurs, factures non parvenues', ['408'], { only: 'credit' }), c('Autres fournisseurs', ['40'], { exclude: ['401', '402', '408', '409'], only: 'credit' }), T('TOTAL')] },
  { key: '18', title: 'Dettes fiscales et sociales', basis: 'balance', rows: [
    c('Personnel', ['42'], { only: 'credit' }), c('Caisse de sécurité sociale (CNPS)', ['431'], { only: 'credit' }), c('Autres organismes sociaux', ['43'], { exclude: ['431'], only: 'credit' }),
    T('TOTAL DETTES SOCIALES', [0, 1, 2]),
    c('Impôts sur les bénéfices', ['441'], { only: 'credit' }), c('TVA facturée et TVA due', ['443', '444'], { only: 'credit' }), c('Impôts retenus à la source', ['447'], { only: 'credit' }),
    c('Autres impôts et taxes', ['44'], { exclude: ['441', '443', '444', '447'], only: 'credit' }), T('TOTAL DETTES FISCALES', [4, 5, 6, 7]), T('TOTAL', [3, 8])] },
  { key: '19', title: 'Autres dettes et provisions pour risques à court terme', basis: 'balance', rows: [
    c('Clients, avances reçues et autres créditeurs', ['41'], { only: 'credit' }), c('Organismes internationaux', ['45'], { only: 'credit' }),
    c('Associés et groupe', ['46'], { only: 'credit' }), c('Créditeurs divers et produits constatés d’avance', ['47'], { exclude: ['478', '479'], only: 'credit' }),
    c('Provisions pour risques à court terme', ['499', '599']), T('TOTAL')] },
  { key: '20', title: 'Banques, crédits d’escompte et de trésorerie', basis: 'balance', rows: [
    c('Banques, crédits d’escompte', ['564', '565'], { only: 'credit' }), c('Banques, découverts et crédits de trésorerie', ['52', '53', '56'], { exclude: ['564', '565'], only: 'credit' }),
    c('Autres dettes de trésorerie', ['5'], { exclude: ['52', '53', '56', '59'], only: 'credit' }), T('TOTAL')] },
  { key: '21', title: 'Chiffre d’affaires et autres produits', basis: 'result', rows: [
    c('Ventes de marchandises', ['701']), c('Ventes de produits fabriqués', ['702', '703', '704']), c('Travaux et services vendus', ['705', '706']),
    c('Produits accessoires', ['707']), T('CHIFFRE D’AFFAIRES', [0, 1, 2, 3]),
    c('Production immobilisée', ['72']), c('Subventions d’exploitation', ['71']), c('Autres produits', ['75']), c('Transferts de charges d’exploitation', ['781']), T('TOTAL', [4, 5, 6, 7, 8])] },
  { key: '22', title: 'Achats', basis: 'result', rows: [
    d('Achats de marchandises', ['601']), d('Variation des stocks de marchandises', ['6031']), d('Achats de matières premières et fournitures liées', ['602']),
    d('Variation des stocks de matières premières', ['6032']), d('Achats stockés d’autres approvisionnements', ['604']), d('Autres achats', ['605', '608']),
    d('Variation des stocks d’autres approvisionnements', ['6033']), T('TOTAL')] },
  { key: '23', title: 'Transports', basis: 'result', rows: [
    d('Transports sur achats', ['611']), d('Transports sur ventes', ['612']), d('Transports pour le compte de tiers', ['613']), d('Transports du personnel', ['614']),
    d('Transports de plis', ['616']), d('Autres frais de transport', ['61'], { exclude: ['611', '612', '613', '614', '616'] }), T('TOTAL')] },
  { key: '24', title: 'Services extérieurs', basis: 'result', rows: [
    d('Sous-traitance générale', ['621']), d('Locations et charges locatives', ['622']), d('Redevances de location-acquisition', ['623']), d('Entretien, réparations et maintenance', ['624']),
    d('Primes d’assurance', ['625']), d('Études, recherches et documentation', ['626']), d('Publicité, publications et relations publiques', ['627']), d('Frais de télécommunications', ['628']),
    d('Frais bancaires', ['631']), d('Rémunérations d’intermédiaires et de conseils', ['632']), d('Frais de formation du personnel', ['633']),
    d('Redevances pour brevets, licences et logiciels', ['634']), d('Cotisations', ['635']), d('Personnel extérieur à l’entreprise', ['637']),
    d('Autres services extérieurs', ['62', '63'], { exclude: ['621', '622', '623', '624', '625', '626', '627', '628', '631', '632', '633', '634', '635', '637'] }), T('TOTAL')] },
  { key: '25', title: 'Impôts et taxes', basis: 'result', rows: [
    d('Impôts et taxes directs', ['641']), d('Impôts et taxes indirects', ['645']), d('Droits d’enregistrement', ['646']), d('Pénalités et amendes fiscales', ['647']),
    d('Autres impôts et taxes', ['64'], { exclude: ['641', '645', '646', '647'] }), T('TOTAL')] },
  { key: '26', title: 'Autres charges', basis: 'result', rows: [
    d('Pertes sur créances clients et autres débiteurs', ['651']), d('Quote-part de résultat sur opérations faites en commun', ['652']),
    d('Valeur comptable des cessions courantes d’immobilisations', ['654']), d('Dons et mécénat', ['658']), d('Autres charges diverses', ['65'], { exclude: ['651', '652', '654', '658'] }), T('TOTAL')] },
  { key: '27A', title: 'Charges de personnel', basis: 'result', rows: [
    d('Rémunérations directes versées au personnel national', ['661']), d('Rémunérations directes versées au personnel non national', ['662']),
    d('Indemnités forfaitaires versées au personnel', ['663']), d('Charges sociales', ['664', '665']), d('Rémunérations et charges sociales de l’exploitant', ['666']),
    d('Rémunération transférée de personnel extérieur', ['667']), d('Autres charges sociales', ['668']), d('Autres charges de personnel', ['66'], { exclude: ['661', '662', '663', '664', '665', '666', '667', '668'] }), T('TOTAL')] },
  { key: '29', title: 'Charges et revenus financiers', basis: 'result', rows: [
    d('Intérêts des emprunts', ['671']), d('Intérêts dans les loyers de location-acquisition', ['672']), d('Escomptes accordés', ['673']), d('Autres intérêts', ['674']),
    d('Escomptes des effets de commerce', ['675']), d('Pertes de change', ['676']), d('Pertes sur cessions de titres de placement', ['677']),
    d('Autres charges financières', ['67'], { exclude: ['671', '672', '673', '674', '675', '676', '677'] }), T('TOTAL CHARGES FINANCIÈRES', [0, 1, 2, 3, 4, 5, 6, 7]),
    c('Intérêts de prêts et créances diverses', ['771']), c('Revenus de participations', ['772']), c('Escomptes obtenus', ['773']), c('Revenus de placements', ['774']),
    c('Gains de change', ['776']), c('Gains sur cessions de titres de placement', ['777']), c('Autres revenus financiers', ['77'], { exclude: ['771', '772', '773', '774', '776', '777'] }),
    T('TOTAL REVENUS FINANCIERS', [9, 10, 11, 12, 13, 14, 15])] },
  { key: '30', title: 'Autres charges et produits HAO', basis: 'result', rows: [
    d('Valeurs comptables des cessions d’immobilisations', ['81']), d('Charges HAO constatées', ['83']), d('Dotations HAO', ['85']), T('TOTAL CHARGES HAO', [0, 1, 2]),
    c('Produits des cessions d’immobilisations', ['82']), c('Produits HAO constatés', ['84']), c('Reprises HAO', ['86']), c('Transferts de charges HAO', ['88']),
    T('TOTAL PRODUITS HAO', [4, 5, 6, 7]),
    d('Participation des travailleurs', ['87']), d('Impôts sur le résultat', ['89'])] },
];

/** Note 28 : mouvements des provisions et dépréciations inscrites au bilan. */
export const MOVEMENT_NOTES: MovementNote[] = [
  { key: '28', title: 'Provisions et dépréciations inscrites au bilan', accounts: [], rows: [
    c('Provisions réglementées', ['15']), c('Provisions financières pour risques et charges', ['19']), c('Dépréciations des immobilisations', ['29']),
    c('Dépréciations des stocks', ['39']), c('Dépréciations des créances', ['49'], { exclude: ['499'] }), c('Provisions pour risques à court terme', ['499', '599']),
    c('Dépréciations des titres de placement et de trésorerie', ['59'], { exclude: ['599'] })] },
];

/** Notes de la liasse qu'aucune écriture ne permet d'établir : informations à saisir. */
export const MANUAL_NOTES = [
  ['1', 'Dettes garanties et engagements financiers'], ['2', 'Informations obligatoires (règles et méthodes comptables)'],
  ['3B', 'Biens pris en location-acquisition'], ['3D', 'Plus-values et moins-values de cession'], ['3E', 'Informations sur les réévaluations'],
  ['15B', 'Autres fonds propres'], ['16B', 'Engagements de retraite et avantages assimilés'], ['16C', 'Actifs et passifs éventuels'],
  ['27B', 'Effectifs, masse salariale et personnel extérieur'], ['32', 'Production de l’exercice'], ['33', 'Achats destinés à la production'],
  ['35', 'Informations sociales, environnementales et sociétales'], ['36', 'Table des codes'], ['37', 'Détermination des impôts sur le résultat'],
  ['38', 'Événements postérieurs à la clôture'], ['39', 'Changements de méthodes comptables'],
] as const;

export interface NoteLine { label: string; total: boolean; current: number; previous: number; variation: number | null; accounts?: string[] }
export interface CompareNoteOut { key: string; title: string; kind: 'compare'; lines: NoteLine[]; empty: boolean }
export interface MovementLine { label: string; total: boolean; opening: number; increase: number; decrease: number; closing: number }
export interface MovementNoteOut { key: string; title: string; kind: 'movement'; lines: MovementLine[]; empty: boolean }

function rowValue(r: Row, bal: Balances, collect?: string[]) {
  let s = 0;
  for (const [code, v] of bal) {
    if (!v || !starts(code, r.accounts) || starts(code, r.exclude ?? [])) continue;
    if (r.only === 'debit' && v <= 0) continue;
    if (r.only === 'credit' && v >= 0) continue;
    s += r.sign === 'debit' ? v : -v;
    collect?.push(code);
  }
  return round(s);
}

const variation = (n: number, p: number) => (p ? round(((n - p) / Math.abs(p)) * 100) : null);

/** Notes de rubriques : N et N-1 (soldes de clôture pour le bilan, mouvements de gestion pour le résultat). */
export function compareNotes(f: { closing: Balances; opening: Balances; pl: Balances; plPrev: Balances }): CompareNoteOut[] {
  return COMPARE_NOTES.map((n) => {
    const [cur, prev] = n.basis === 'balance' ? [f.closing, f.opening] : [f.pl, f.plPrev];
    const lines: NoteLine[] = [];
    n.rows.forEach((r) => {
      if ('total' in r) {
        // Total des lignes désignées, ou de toutes les lignes de détail qui précèdent
        const idx = r.of ?? lines.map((l, i) => (l.total ? -1 : i)).filter((i) => i >= 0);
        const sum = (k: 'current' | 'previous') => round(idx.reduce((s, i) => s + (lines[i]?.[k] ?? 0), 0));
        lines.push({ label: r.label, total: true, current: sum('current'), previous: sum('previous'), variation: variation(sum('current'), sum('previous')) });
      } else {
        const accounts: string[] = [];
        const current = rowValue(r, cur, accounts), previous = rowValue(r, prev);
        lines.push({ label: r.label, total: false, current, previous, variation: variation(current, previous), accounts });
      }
    });
    return { key: n.key, title: n.title, kind: 'compare' as const, lines, empty: lines.every((l) => !l.current && !l.previous) };
  });
}

/** Note 28 : début (solde créditeur d'ouverture), dotations (crédits), reprises (débits), fin. */
export function movementNotes(mv: Map<string, Movement>): MovementNoteOut[] {
  return MOVEMENT_NOTES.map((n) => {
    const lines: MovementLine[] = n.rows.map((r) => {
      const ms = [...mv].filter(([code]) => starts(code, r.accounts) && !starts(code, r.exclude ?? [])).map(([, m]) => m);
      const opening = round(-ms.reduce((s, m) => s + m.opening, 0)), increase = round(ms.reduce((s, m) => s + m.credit, 0)), decrease = round(ms.reduce((s, m) => s + m.debit, 0));
      return { label: r.label, total: false, opening, increase, decrease, closing: round(opening + increase - decrease) };
    });
    const tot = (k: 'opening' | 'increase' | 'decrease' | 'closing') => round(lines.reduce((s, l) => s + l[k], 0));
    lines.push({ label: 'TOTAL', total: true, opening: tot('opening'), increase: tot('increase'), decrease: tot('decrease'), closing: tot('closing') });
    return { key: n.key, title: n.title, kind: 'movement' as const, lines, empty: lines.every((l) => !l.opening && !l.closing && !l.increase) };
  });
}

/** Note 34 : fiche de synthèse des principaux indicateurs, calculée depuis le bilan et le compte de résultat. */
export function synthesis(assets: SheetRow[], liabilities: SheetRow[], income: { ref: string; net: number; previous: number }[]) {
  const pick = (rows: { ref: string; net: number; previous: number }[], ref: string, prev = false) => { const r = rows.find((x) => x.ref === ref); return r ? (prev ? r.previous : r.net) : 0; };
  const ratio = (a: number, b: number) => (b ? round((a / b) * 100) : null);
  const build = (prev: boolean) => {
    const A = (r: string) => pick(assets, r, prev), L = (r: string) => pick(liabilities, r, prev), I = (r: string) => pick(income, r, prev);
    const equity = L('CP'), stable = L('DF'), fixed = A('AZ'), debt = L('DA') + L('DB');
    const fr = round(stable - fixed), bfr = round(A('BK') - L('DP')), tn = round(A('BT') - L('DT'));
    const caf = round(I('XI') + I('RL') + I('RN') - I('TJ') - I('TL') - I('TN') + I('RO'));
    return {
      revenue: I('XB'), valueAdded: I('XC'), ebitda: I('XD'), operatingResult: I('XE'), netResult: I('XI'), caf,
      equity, totalAssets: A('BZ'), workingCapital: fr, workingCapitalNeed: bfr, netCash: tn,
      ratios: {
        financialAutonomy: ratio(equity, A('BZ')), debtToEquity: ratio(debt, equity), netMargin: ratio(I('XI'), I('XB')),
        returnOnEquity: ratio(I('XI'), equity), valueAddedRate: ratio(I('XC'), I('XB')), staffCostShare: ratio(I('RK'), I('XC')),
      },
    };
  };
  return { current: build(false), previous: build(true) };
}

export const SYNTHESIS_LABELS: [string, string][] = [
  ['revenue', 'Chiffre d’affaires (XB)'], ['valueAdded', 'Valeur ajoutée (XC)'], ['ebitda', 'Excédent brut d’exploitation (XD)'],
  ['operatingResult', 'Résultat d’exploitation (XE)'], ['netResult', 'Résultat net (XI)'], ['caf', 'Capacité d’autofinancement'],
  ['equity', 'Capitaux propres (CP)'], ['totalAssets', 'Total du bilan (BZ)'], ['workingCapital', 'Fonds de roulement (DF − AZ)'],
  ['workingCapitalNeed', 'Besoin en fonds de roulement (BK − DP)'], ['netCash', 'Trésorerie nette (BT − DT)'],
];
