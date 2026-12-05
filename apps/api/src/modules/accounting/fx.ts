import { badRequest } from '../../common/errors';
import type { TenantInfo } from '../../common/request-context';
import type { TenantTrx } from '../../db/database.service';

/**
 * Multi-devises (fonctionnalité « multi_currency »). Tous les montants existants restent en francs CFA :
 * un document en devise garde en plus son cours et ses montants dans la devise (colonnes fx_*).
 */
export const MULTI_CURRENCY = 'multi_currency';
export const BASE_CURRENCY = 'XOF';
/** Parités fixes : pas de cours à saisir, pas d'écart de change. */
export const FIXED_RATES: Record<string, number> = { EUR: 655.957, XAF: 1 };
export const CURRENCIES: { code: string; name: string }[] = [
  { code: 'EUR', name: 'Euro' }, { code: 'USD', name: 'Dollar américain' }, { code: 'GBP', name: 'Livre sterling' }, { code: 'CHF', name: 'Franc suisse' },
  { code: 'CAD', name: 'Dollar canadien' }, { code: 'CNY', name: 'Yuan chinois' }, { code: 'JPY', name: 'Yen japonais' }, { code: 'AED', name: 'Dirham des Émirats' },
  { code: 'INR', name: 'Roupie indienne' }, { code: 'TRY', name: 'Livre turque' }, { code: 'ZAR', name: 'Rand sud-africain' }, { code: 'MAD', name: 'Dirham marocain' },
  { code: 'XAF', name: 'Franc CFA (CEMAC)' }, { code: 'GHS', name: 'Cedi ghanéen' }, { code: 'NGN', name: 'Naira nigérian' }, { code: 'GNF', name: 'Franc guinéen' },
];
export const round2 = (n: number) => Math.round(n * 100) / 100;

/** Cours en vigueur à une date : parité fixe, sinon dernier cours saisi à cette date ou avant. */
export async function rateAt(trx: TenantTrx, currency: string, date: string) {
  if (FIXED_RATES[currency]) return { rate: FIXED_RATES[currency], date: null as string | null, fixed: true };
  const r = await trx.selectFrom('exchange_rate').select(['rate', 'date']).where('currency', '=', currency).where('date', '<=', date).orderBy('date', 'desc').limit(1).executeTakeFirst();
  return r ? { rate: Number(r.rate), date: r.date, fixed: false } : null;
}

/**
 * Devise et cours d'un document en création ou en modification. Sans cours indiqué : celui du document s'il garde
 * sa devise, sinon le cours enregistré à la date du document. L'euro et le franc CFA CEMAC sont à parité fixe.
 */
export async function resolveFx(trx: TenantTrx, t: TenantInfo, input: { currency?: string; fxRate?: number | null }, date: string, current?: { currency: string; fx_rate: string | null }) {
  const currency = input.currency ?? current?.currency ?? BASE_CURRENCY;
  if (currency === BASE_CURRENCY) return { currency, rate: null };
  if (!t.features.has(MULTI_CURRENCY)) throw badRequest("Le multi-devises n'est pas activé pour votre entreprise : les documents s'établissent en francs CFA.", undefined, 'multi_currency_disabled');
  if (!CURRENCIES.some((c) => c.code === currency)) throw badRequest(`Devise non prise en charge : ${currency}.`, undefined, 'unknown_currency');
  if (FIXED_RATES[currency]) return { currency, rate: FIXED_RATES[currency] };
  const rate = input.fxRate ?? (current?.currency === currency && current.fx_rate ? Number(current.fx_rate) : null) ?? (await rateAt(trx, currency, date))?.rate ?? null;
  if (!rate) throw badRequest(`Indiquez le cours du ${currency} : aucun cours n'est enregistré à cette date.`, undefined, 'rate_required');
  return { currency, rate };
}

interface FxLineInput { quantity: number; unitPrice: number; discountPct?: number; discountAmount?: number; vatRate: number }

/**
 * Lignes saisies dans la devise : montants en devise arrondis au centime, puis chaque ligne convertie au cours
 * et arrondie au franc (la TVA en francs CFA est recalculée sur la base convertie, comme pour une facture en FCFA).
 */
export function convertLines(lines: FxLineInput[], rate: number) {
  const fx = lines.map((l) => {
    const ht = Math.max(0, round2(l.quantity * l.unitPrice * (1 - (l.discountPct ?? 0) / 100) - (l.discountAmount ?? 0)));
    return { ht, vat: round2((ht * l.vatRate) / 100) };
  });
  const xof = lines.map((l, i) => {
    const ht = Math.round(fx[i].ht * rate);
    return { ht, vat: Math.round((ht * l.vatRate) / 100) };
  });
  const sum = (xs: { ht: number; vat: number }[], r: (n: number) => number) => {
    const ht = r(xs.reduce((s, x) => s + x.ht, 0)), vat = r(xs.reduce((s, x) => s + x.vat, 0));
    return { ht, vat, ttc: r(ht + vat) };
  };
  return {
    fx: { lines: fx, ...sum(fx, round2) },
    xof: { lines: xof, ...sum(xof, (n) => n) },
    /** Colonnes de ligne : prix et remise convertis (francs CFA) et valeurs d'origine dans la devise. */
    columns: lines.map((l, i) => ({
      unit_price: round2(l.unitPrice * rate), discount_amount: round2((l.discountAmount ?? 0) * rate),
      fx_unit_price: l.unitPrice, fx_discount_amount: l.discountAmount ?? 0, fx_total_ht: fx[i].ht, fx_total_vat: fx[i].vat,
    })),
  };
}

/** Colonnes de document : cours et totaux dans la devise (vides en francs CFA). */
export const fxDocColumns = (rate: number | null, fx?: { ht: number; vat: number; ttc: number }) =>
  ({ fx_rate: rate, fx_total_ht: rate ? fx!.ht : null, fx_total_vat: rate ? fx!.vat : null, fx_total_ttc: rate ? fx!.ttc : null });

export interface PaymentAmounts { amount?: number; fxAmount?: number; fxRate?: number }

/**
 * Règlement d'une facture : en francs CFA, le montant saisi ; en devise, le montant dans la devise au cours du jour.
 * Rend les francs CFA reçus ou versés (mouvement de trésorerie), la part soldée de la facture au cours du document
 * (le dernier règlement solde exactement le reste) et l'écart de change (reçus ou versés − soldés).
 */
export async function paymentAmounts(trx: TenantTrx, d: { currency: string; fx_rate: string | null; fx_total_ttc: string | null; fx_paid_amount: string; fx_credited_amount?: string },
  p: PaymentAmounts, remaining: number, date: string) {
  if (d.currency === BASE_CURRENCY || !d.fx_rate) {
    if (!p.amount) throw badRequest('Indiquez le montant du règlement.', undefined, 'amount_required');
    if (p.amount > remaining) throw badRequest(`Le montant dépasse le reste à payer (${remaining.toLocaleString('fr-FR')} FCFA).`, undefined, 'amount_too_high');
    return { amount: p.amount, booked: p.amount, fx: null };
  }
  const fxRemaining = round2(Number(d.fx_total_ttc) - Number(d.fx_paid_amount) - Number(d.fx_credited_amount ?? 0));
  const fxAmount = p.fxAmount === undefined ? undefined : round2(p.fxAmount);
  if (!fxAmount) throw badRequest(`Indiquez le montant du règlement en ${d.currency}.`, undefined, 'fx_amount_required');
  if (fxAmount > fxRemaining + 0.001) throw badRequest(`Le montant dépasse le reste à payer (${fxRemaining.toLocaleString('fr-FR', { minimumFractionDigits: 2 })} ${d.currency}).`, undefined, 'amount_too_high');
  const docRate = Number(d.fx_rate);
  const rate = FIXED_RATES[d.currency] ?? p.fxRate ?? (await rateAt(trx, d.currency, date))?.rate ?? docRate;
  const amount = Math.round(fxAmount * rate);
  if (amount <= 0) throw badRequest('Le montant converti en francs CFA est nul.', undefined, 'amount_required');
  const booked = fxAmount >= fxRemaining ? remaining : Math.min(remaining, Math.round(fxAmount * docRate));
  return { amount, booked, fx: { amount: fxAmount, rate, difference: amount - booked, settled: fxAmount >= fxRemaining } };
}
