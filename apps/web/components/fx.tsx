'use client';
import { useEffect } from 'react';
import { api } from '@/lib/api';
import { fxMoney, fxRate, money } from '@/lib/format';
import { Field } from '@/components/ui';

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Document présenté dans sa devise (multi-devises) : prix, totaux, TVA, règlements et reste à payer en devise.
 * Un document en francs CFA est rendu tel quel. `fmt` formate un montant dans la devise du document.
 */
export function presented(doc: any): { doc: any; fmt: (n: number) => string } {
  const f = doc.fx;
  if (!f) return { doc, fmt: (n) => money(n) };
  const lines = doc.lines.map((l: any) => (l.fx ? {
    ...l, unitPrice: l.fx.unitPrice, listPrice: null, totalHt: l.fx.totalHt, totalVat: l.fx.totalVat,
    discount: Math.max(0, round2(l.quantity * l.fx.unitPrice - l.fx.totalHt)),
  } : l));
  const vatBreakdown = Object.values(lines.reduce((acc: Record<string, any>, l: any) => {
    const k = String(l.vatRate);
    acc[k] ??= { rate: l.vatRate, base: 0, vat: 0 };
    acc[k].base = round2(acc[k].base + l.totalHt); acc[k].vat = round2(acc[k].vat + l.totalVat);
    return acc;
  }, {})).sort((a: any, b: any) => b.rate - a.rate);
  return {
    fmt: (n) => fxMoney(n, f.currency),
    doc: {
      ...doc, lines, vatBreakdown, totalHt: f.totalHt, totalVat: f.totalVat, totalTtc: f.totalTtc, paidAmount: f.paidAmount, creditedAmount: f.creditedAmount, remaining: f.remaining,
      payments: doc.payments?.map((p: any) => (p.fx ? { ...p, amount: p.fx.amount } : p)),
    },
  };
}

/** Mention imprimée sous les totaux d'un document en devise : cours et contre-valeur en francs CFA. */
export function FxNote({ doc }: { doc: any }) {
  if (!doc.fx) return null;
  return (
    <p className="small muted fx-note" style={{ margin: 0 }}>
      Montants en {doc.fx.currency} · cours appliqué : {fxRate(doc.fx.rate, doc.fx.currency)}. Contre-valeur : HT {money(doc.totalHt)}, TVA {money(doc.totalVat)}, TTC <b>{money(doc.totalTtc)}</b>.
    </p>
  );
}

/** Ligne d'un règlement en devise : montant en devise, cours, francs CFA et écart de change. */
export function FxPaymentDetail({ p, currency }: { p: any; currency: string }) {
  if (!p.fx) return null;
  const d = p.fx.difference;
  return <div className="small muted">{fxMoney(p.fx.amount, currency)} à {p.fx.rate.toLocaleString('fr-FR', { maximumFractionDigits: 6 })}{d ? ` · écart de change ${d > 0 ? '+' : '−'} ${money(Math.abs(d))}` : ''}</div>;
}

/**
 * Champs d'un règlement en devise : montant dans la devise et cours du jour (parité fixe pour l'euro).
 * Affiche les francs CFA correspondants et l'écart avec le cours de la facture (gain ou perte de change).
 */
export function FxPaymentFields({ doc, pay, setPay, side }: { doc: any; pay: any; setPay: (p: any) => void; side: 'customer' | 'supplier' }) {
  const f = doc.fx;
  useEffect(() => {
    if (pay.fxRate !== undefined) return;
    api<any>(`/company/fx/rate?currency=${f.currency}&date=${pay.paidOn}`)
      .then((r) => setPay({ ...pay, fxRate: r.rate ?? f.rate, fixed: r.fixed }), () => setPay({ ...pay, fxRate: f.rate, fixed: false }));
  }, []); // eslint-disable-line
  const amount = Number(pay.fxAmount) || 0, rate = Number(pay.fxRate) || 0;
  const received = Math.round(amount * rate);
  const settled = amount >= f.remaining ? doc.remaining : Math.round(amount * f.rate);
  const diff = received - settled;
  const loss = (side === 'customer') === (diff < 0);
  return <>
    <Field label={`Montant (${f.currency})`} type="number" min={0.01} step="0.01" max={f.remaining} required value={pay.fxAmount} onChange={(e) => setPay({ ...pay, fxAmount: e.target.value })} />
    {pay.fixed
      ? <p className="small muted" style={{ margin: 0 }}>Parité fixe : {fxRate(f.rate, f.currency)}</p>
      : <Field label={`Cours du jour (FCFA pour 1 ${f.currency})`} type="number" min={0} step="any" required value={pay.fxRate ?? ''} onChange={(e) => setPay({ ...pay, fxRate: e.target.value })} />}
    {amount > 0 && rate > 0 && <p className="small" style={{ margin: 0 }}>
      Soit <b>{money(received)}</b> {side === 'customer' ? 'reçus' : 'versés'} pour {money(settled)} soldés au cours de la facture ({f.rate.toLocaleString('fr-FR', { maximumFractionDigits: 6 })})
      {diff ? <> · <span className={loss ? 'neg' : 'pos'}>{loss ? 'perte' : 'gain'} de change de {money(Math.abs(diff))}</span> ({loss ? '676' : '776'})</> : null}.
    </p>}
  </>;
}
