/**
 * Export des écritures pour Sage 100 Comptabilité.
 *
 * - Format paramétrable : texte à champs séparés par « ; », une ligne par ligne d'écriture, sans en-tête. Le cabinet crée une fois
 *   dans Sage un modèle d'import paramétrable reprenant les colonnes de SAGE_COLUMNS, dans cet ordre.
 * - Format Sage (.PNM) : enregistrements de longueur fixe, première ligne = nom de la société. Structure reprise du format historique
 *   de Sage (Saari) ; à valider sur un petit export avant un transfert complet.
 *
 * Les deux fichiers sont encodés en Windows-1252 (ANSI, l'encodage de Sage sous Windows), lignes terminées par CR LF.
 */
export interface SageLine {
  journal: string; date: string; number: string | null; reference: string | null; account: string; contactCode: string | null;
  label: string; debit: number; credit: number;
}

/** Colonnes du format paramétrable, dans l'ordre du fichier. */
export const SAGE_COLUMNS = [
  'Code journal', 'Date (JJMMAA)', 'Type de pièce', 'N° compte général', 'N° compte tiers', 'N° de pièce', 'Référence', 'Libellé écriture',
  'Débit', 'Crédit',
] as const;

/** Type de pièce Sage selon le journal Kora : facture client, facture fournisseur, opération diverse. */
export const pieceType = (journal: string) => (journal === 'VT' ? 'FC' : journal === 'AC' ? 'FF' : 'OD');
/** Date au format JJMMAA. */
export const ddmmyy = (iso: string) => `${iso.slice(8, 10)}${iso.slice(5, 7)}${iso.slice(2, 4)}`;
/** Code tiers Sage : lettres et chiffres en majuscules (CLI-00001 → CLI00001), 17 caractères au plus. */
export const sageTiers = (code: string | null) => (code ? code.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 17) : '');
/** Texte sur une seule ligne, sans le séparateur. */
const clean = (s: string | null | undefined) => (s ?? '').replace(/[\r\n\t;]+/g, ' ').replace(/\s+/g, ' ').trim();
/** Montant : entier sans décimales s'il est rond (FCFA), sinon deux décimales. */
const amount = (n: number, sep: string) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace('.', sep));

export function sageCsv(lines: SageLine[]) {
  return lines.map((l) => [
    l.journal, ddmmyy(l.date), pieceType(l.journal), l.account, sageTiers(l.contactCode), clean(l.number).slice(0, 13), clean(l.reference).slice(0, 17),
    clean(l.label).slice(0, 69), l.debit ? amount(l.debit, ',') : '', l.credit ? amount(l.credit, ',') : '',
  ].join(';')).join('\r\n') + (lines.length ? '\r\n' : '');
}

const pad = (s: string, n: number) => s.slice(0, n).padEnd(n, ' ');
const padLeft = (s: string, n: number) => s.slice(-n).padStart(n, ' ');
export const PNM_LENGTH = 142;

/**
 * Enregistrement PNM :
 *   1-3 code journal · 4-9 date JJMMAA · 10-11 type de pièce · 12-24 compte général · 25 type de compte (X ligne de tiers, G sinon)
 *   26-38 compte tiers · 39-51 référence (n° d'écriture Kora) · 52-76 libellé · 77 mode de paiement · 78-83 échéance
 *   84 sens D/C · 85-104 montant (point décimal, 2 décimales, cadré à droite) · 105 type d'écriture N · 106-112 n° de pièce
 *   113-142 zones devise et analytique laissées à blanc.
 */
export function pnmRecord(l: SageLine) {
  const debit = l.debit > 0;
  const tiers = sageTiers(l.contactCode);
  const rec = pad(l.journal, 3) + ddmmyy(l.date) + pad(pieceType(l.journal), 2) + pad(l.account, 13) + (tiers ? 'X' : 'G') + pad(tiers, 13)
    + pad(clean(l.number ?? l.reference), 13) + pad(clean(l.label), 25) + ' ' + '      ' + (debit ? 'D' : 'C')
    + padLeft((debit ? l.debit : l.credit).toFixed(2), 20) + 'N' + pad('', 7);
  return pad(rec, PNM_LENGTH);
}

export function sagePnm(company: string, lines: SageLine[]) {
  return [pad(clean(company), 30).trimEnd(), ...lines.map(pnmRecord)].join('\r\n') + '\r\n';
}

const CP1252: Record<string, number> = {
  '€': 0x80, '‚': 0x82, 'ƒ': 0x83, '„': 0x84, '…': 0x85, '†': 0x86, '‡': 0x87, 'ˆ': 0x88, '‰': 0x89, 'Š': 0x8a, '‹': 0x8b, 'Œ': 0x8c, 'Ž': 0x8e,
  '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '˜': 0x98, '™': 0x99, 'š': 0x9a, '›': 0x9b, 'œ': 0x9c, 'ž': 0x9e, 'Ÿ': 0x9f,
};
/** Texte en Windows-1252 : les caractères hors de la table perdent leurs accents, ou deviennent « ? ». */
export function toCp1252(text: string) {
  const out: number[] = [];
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (c < 0x80 || (c >= 0xa0 && c <= 0xff)) out.push(c);
    else if (CP1252[ch]) out.push(CP1252[ch]);
    else if (ch === ' ' || ch === ' ') out.push(0x20);
    else { const base = ch.normalize('NFD').replace(/[̀-ͯ]/g, ''); out.push(...[...base].map((b) => (b.codePointAt(0)! < 0x100 ? b.codePointAt(0)! : 0x3f))); }
  }
  return Buffer.from(out);
}
