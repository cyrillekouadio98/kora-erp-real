import type { TenantTrx } from '../../db/database.service';

const round = (n: number) => Math.round(n * 100) / 100;

/** Libellé de la classe de charge ou de produit (deux premiers chiffres du compte). */
export const GROUPS: Record<string, string> = {
  60: 'Achats', 61: 'Transports', 62: 'Services extérieurs A', 63: 'Services extérieurs B', 64: 'Impôts et taxes', 65: 'Autres charges', 66: 'Charges de personnel',
  67: 'Frais financiers', 68: 'Dotations aux amortissements', 69: 'Dotations aux provisions', 70: 'Ventes', 71: "Subventions d'exploitation", 72: 'Production immobilisée',
  73: 'Variation des stocks de biens produits', 75: 'Autres produits', 77: 'Revenus financiers', 78: 'Transferts de charges', 79: 'Reprises de provisions',
  81: 'Valeurs comptables des cessions', 82: 'Produits des cessions', 83: 'Charges HAO', 84: 'Produits HAO', 85: 'Dotations HAO', 86: 'Reprises HAO', 87: 'Participation des travailleurs', 88: 'Subventions d’équilibre', 89: 'Impôts sur le résultat',
};

/** Compte (ou racine) de produit : classe 7 et produits HAO 82, 84, 86, 88 ; les autres comptes 6 et 8 sont des charges. */
export const isIncome = (account: string) => account.startsWith('7') || /^8[2468]/.test(account);

/**
 * Lignes de gestion (classes 6, 7, 8) des écritures validées de la période, hors écriture de clôture. withReversals : y compris
 * les contre-passations, qui ne se ventilent pas elles-mêmes mais reprennent en sens inverse la ventilation de l'écriture d'origine.
 */
export function managementLines(trx: TenantTrx, from: string, to: string, withReversals = false) {
  return trx.selectFrom('journal_line as l').innerJoin('journal_entry as e', (j) => j.onRef('e.id', '=', 'l.entry_id').onRef('e.company_id', '=', 'l.company_id'))
    .where('e.status', '=', 'posted').where('e.date', '>=', from).where('e.date', '<=', to)
    .$if(!withReversals, (x) => x.where('e.reversal_of', 'is', null)).where('e.source_type', '!=', 'year_closing')
    .where((eb) => eb.or([eb('l.account_code', 'like', '6%'), eb('l.account_code', 'like', '7%'), eb('l.account_code', 'like', '8%')]));
}

export interface SectionLine { id: string; account: string; date: string; signed: number; parts: { section: string; amount: number }[] }

/**
 * Lignes de gestion de la période avec leur montant signé (produit positif, charge négative) et leur ventilation sur l'axe.
 * Une contre-passation reprend, au prorata, la ventilation des lignes d'origine du même compte et du même tiers.
 */
export async function sectionLines(trx: TenantTrx, axisId: string, from: string, to: string): Promise<SectionLine[]> {
  const rows = await managementLines(trx, from, to, true)
    .select(['l.id', 'l.account_code as account', 'l.contact_id as contact', 'l.debit', 'l.credit', 'e.date', 'e.reversal_of as reversalOf']).execute();
  const originals = [...new Set(rows.map((r) => r.reversalOf).filter((x): x is string => !!x))];
  const origLines = originals.length ? await trx.selectFrom('journal_line').select(['id', 'entry_id', 'account_code', 'contact_id', 'debit', 'credit']).where('entry_id', 'in', originals).execute() : [];
  const ids = [...rows.filter((r) => !r.reversalOf).map((r) => r.id), ...origLines.map((l) => l.id)];
  const allocs = ids.length ? await trx.selectFrom('analytic_allocation').select(['line_id', 'section_id', 'amount']).where('axis_id', '=', axisId).where('line_id', 'in', ids).execute() : [];
  const byLine = new Map<string, { section: string; amount: number }[]>();
  for (const a of allocs) byLine.set(a.line_id, [...(byLine.get(a.line_id) ?? []), { section: a.section_id, amount: Number(a.amount) }]);
  return rows.map((r) => {
    const signed = round(Number(r.credit) - Number(r.debit));
    let parts = byLine.get(r.id) ?? [];
    if (r.reversalOf) {
      const same = origLines.filter((o) => o.entry_id === r.reversalOf && o.account_code === r.account && o.contact_id === r.contact);
      const base = same.reduce((s, o) => s + Math.abs(Number(o.debit) - Number(o.credit)), 0);
      const bySection = new Map<string, number>();
      for (const o of same) for (const p of byLine.get(o.id) ?? []) bySection.set(p.section, (bySection.get(p.section) ?? 0) + p.amount);
      parts = base ? [...bySection].map(([section, amount]) => ({ section, amount: round((amount * Math.abs(signed)) / base) })) : [];
    }
    return { id: r.id, account: r.account, date: r.date, signed, parts };
  });
}
