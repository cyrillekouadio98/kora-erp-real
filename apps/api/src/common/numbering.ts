import { sql } from 'kysely';
import type { TenantTrx } from '../db/database.service';

/**
 * Prochain numéro d'une séquence de l'entreprise (verrouillée jusqu'à la fin de la transaction :
 * deux documents validés en même temps ne peuvent pas recevoir le même numéro, et un échec ne laisse pas de trou).
 * year = 0 pour une séquence continue (référentiels), l'année pour les pièces (FAC-2026-00001).
 */
export async function nextNumber(trx: TenantTrx, companyId: string, docType: string, prefix: string, year = 0): Promise<string> {
  const r = await sql<{ n: string }>`
    INSERT INTO numbering_sequence (company_id, doc_type, year, prefix, next_value) VALUES (${companyId}, ${docType}, ${year}, ${prefix}, 2)
    ON CONFLICT (company_id, doc_type, year) DO UPDATE SET next_value = numbering_sequence.next_value + 1
    RETURNING (next_value - 1)::text AS n`.execute(trx);
  return `${prefix}-${year ? `${year}-` : ''}${r.rows[0].n.padStart(5, '0')}`;
}

/** Numéro que recevrait le prochain élément d'une séquence, sans le réserver (aperçu dans un formulaire). */
export async function peekNumber(trx: TenantTrx, docType: string, prefix: string, year = 0): Promise<string> {
  const freed = await trx.selectFrom('numbering_freed').select('number').where('doc_type', '=', docType).where('year', '=', year).orderBy('value').executeTakeFirst();
  if (freed) return freed.number;
  const r = await trx.selectFrom('numbering_sequence').select('next_value').where('doc_type', '=', docType).where('year', '=', year).executeTakeFirst();
  return `${prefix}-${year ? `${year}-` : ''}${String(r?.next_value ?? 1).padStart(5, '0')}`;
}

/**
 * Numéro d'une pièce émise : d'abord le plus petit numéro libéré de la même année (pièce numérotée puis supprimée),
 * sinon le suivant de la séquence. La numérotation reste ainsi sans trou.
 */
export async function takeNumber(trx: TenantTrx, companyId: string, docType: string, prefix: string, year: number): Promise<string> {
  const freed = await sql<{ number: string }>`
    DELETE FROM numbering_freed WHERE (company_id, doc_type, year, value) IN (
      SELECT company_id, doc_type, year, value FROM numbering_freed
       WHERE company_id = ${companyId} AND doc_type = ${docType} AND year = ${year} ORDER BY value LIMIT 1 FOR UPDATE)
    RETURNING number`.execute(trx);
  return freed.rows[0]?.number ?? nextNumber(trx, companyId, docType, prefix, year);
}

/** Lit le rang d'un numéro de pièce (FAC-2026-00042 → année 2026, rang 42). */
export function parseNumber(number: string): { year: number; value: number } | null {
  const m = /^[A-Z]+-(?:(\d{4})-)?(\d+)$/.exec(number);
  return m ? { year: m[1] ? Number(m[1]) : 0, value: Number(m[2]) } : null;
}

/**
 * Libère le numéro d'une pièce supprimée : le dernier de la séquence fait reculer la séquence (avec les numéros
 * libérés qui le précèdent immédiatement), un autre est mis de côté pour la prochaine pièce émise.
 */
export async function releaseNumber(trx: TenantTrx, companyId: string, docType: string, number: string, userId: string | null): Promise<'rewound' | 'kept'> {
  const p = parseNumber(number);
  if (!p) return 'kept';
  const seq = await sql<{ next_value: string }>`
    SELECT next_value FROM numbering_sequence WHERE company_id = ${companyId} AND doc_type = ${docType} AND year = ${p.year} FOR UPDATE`.execute(trx);
  const next = Number(seq.rows[0]?.next_value ?? 0);
  if (next && p.value === next - 1) {
    let value = p.value;
    // Les numéros déjà libérés juste avant reviennent aussi à la séquence (FAC-41 libérée, puis FAC-42 supprimée → séquence à 41).
    for (;;) {
      const prev = await sql<{ value: string }>`
        DELETE FROM numbering_freed WHERE company_id = ${companyId} AND doc_type = ${docType} AND year = ${p.year} AND value = ${value - 1} RETURNING value`.execute(trx);
      if (!prev.rows.length) break;
      value -= 1;
    }
    await sql`UPDATE numbering_sequence SET next_value = ${value} WHERE company_id = ${companyId} AND doc_type = ${docType} AND year = ${p.year}`.execute(trx);
    return 'rewound';
  }
  await sql`INSERT INTO numbering_freed (company_id, doc_type, year, value, number, freed_by) VALUES (${companyId}, ${docType}, ${p.year}, ${p.value}, ${number}, ${userId})
    ON CONFLICT DO NOTHING`.execute(trx);
  return 'kept';
}
