/** Calendrier d'un bail, sans dépendance : utilisable par les tests. */
export const today = () => new Date().toISOString().slice(0, 10);
export const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
export const fr = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
/** Nombre de jours de a à b inclus. */
export const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000) + 1;
export const money = (v: number) => Math.round(v * 100) / 100;
const MONTHS = { monthly: 1, quarterly: 3 } as const;

/** Ajoute des mois en gardant le jour de départ (31 janvier + 1 mois → 28 ou 29 février). */
export function addMonths(date: string, months: number) {
  const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7)) - 1 + months, d = Number(date.slice(8, 10));
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d, last))).toISOString().slice(0, 10);
}

export type LeaseRow = { start_date: string; end_date: string | null; periodicity: 'monthly' | 'quarterly' };
/** Période k du bail (comptée depuis 0) : début, fin (bornée par la fin du bail) et part de la période couverte. */
export function leasePeriod(l: LeaseRow, k: number) {
  const months = MONTHS[l.periodicity];
  const start = addMonths(l.start_date, k * months);
  const fullEnd = addDays(addMonths(l.start_date, (k + 1) * months), -1);
  const end = l.end_date && l.end_date < fullEnd ? l.end_date : fullEnd;
  // Dernière période écourtée par la fin du bail : loyer au prorata des jours.
  const share = end === fullEnd ? 1 : daysBetween(start, end) / daysBetween(start, fullEnd);
  return { start, end, months: Math.round(months * share * 1000) / 1000 };
}

