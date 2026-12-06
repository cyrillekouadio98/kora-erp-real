'use client';
import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { useSession } from '@/components/session';
import { Alert, useAction } from '@/components/ui';

const METHOD: Record<string, string> = { cash: 'espèces', mobile_money: 'mobile money', bank_transfer: 'virement', cheque: 'chèque', card: 'carte' };
const long = (d?: string | null) => (d ? new Date(`${d}T00:00:00Z`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : '—');

/** Quittance de loyer imprimable, délivrée pour un appel de loyer entièrement payé. */
export default function RentReceiptPage() {
  const { id } = useParams<{ id: string }>();
  const { has } = useSession();
  const [q, setQ] = useState<any>(null);
  const { error, run } = useAction();
  useEffect(() => { if (has('rentals')) run(async () => setQ(await api(`/company/rentals/receipts/${id}`))); }, [id]); // eslint-disable-line
  if (!has('rentals')) return <Alert kind="info">La gestion locative n&apos;est pas activée pour votre entreprise.</Alert>;
  if (!q) return <><Alert>{error}</Alert>{!error && <p className="small muted">Chargement…</p>}</>;

  const ht = q.lines.reduce((s: number, l: any) => s + l.ht, 0), vat = q.lines.reduce((s: number, l: any) => s + l.vat, 0);
  const c = q.company;
  return (
    <>
      <div className="page-head no-print"><button className="btn sm" onClick={() => history.back()}>← Retour</button>
        <button className="btn primary" onClick={() => window.print()}>Imprimer / PDF</button></div>
      <article className="card doc" style={{ display: 'grid', gap: 18, maxWidth: 760 }}>
        <header className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <div><div className="doc-company">{c.name}{c.legal_form ? ` ${c.legal_form}` : ''}</div>
            <div className="small">{[c.address, c.city].filter(Boolean).join(', ')}</div>
            <div className="small">{[c.phone, c.email].filter(Boolean).join(' · ')}</div>
            <div className="small">{[c.rccm && `RCCM ${c.rccm}`, c.tax_id && `NCC ${c.tax_id}`].filter(Boolean).join(' · ')}</div></div>
          <div style={{ textAlign: 'right' }}><div className="doc-title">Quittance de loyer</div><div className="small">Facture {q.number} · bail {q.lease}</div></div>
        </header>
        <div className="doc-customer"><b>{q.tenant.name}</b><div className="small">{[q.tenant.address, q.tenant.city].filter(Boolean).join(', ')}</div></div>
        <p style={{ margin: 0, lineHeight: 1.6 }}>
          Je soussigné(e), représentant <b>{c.name}</b>, bailleur, déclare avoir reçu de <b>{q.tenant.name}</b> la somme de <b>{money(q.totalTtc - q.credited)}</b> au titre
          du loyer et des charges du local <b>{q.unit}</b> situé {q.property.name}{q.property.address ? `, ${q.property.address}` : ''}{q.property.city ? `, ${q.property.city}` : ''},
          pour la période du <b>{long(q.periodStart)}</b> au <b>{long(q.periodEnd)}</b>, et lui en donne quittance, sous réserve de tous mes droits.
        </p>
        <div className="table-wrap"><table>
          <thead><tr><th>Détail</th><th className="n">Montant</th></tr></thead>
          <tbody>
            {q.lines.map((l: any, i: number) => <tr key={i}><td>{l.description}</td><td className="n">{money(l.ht)}</td></tr>)}
            {vat > 0 && <tr><td>TVA</td><td className="n">{money(vat)}</td></tr>}
            {q.credited > 0 && <tr><td>Avoir déduit</td><td className="n">− {money(q.credited)}</td></tr>}
            <tr><td><b>Total réglé</b></td><td className="n"><b>{money(ht + vat - q.credited)}</b></td></tr>
          </tbody>
        </table></div>
        <div className="small">Règlement{q.payments.length > 1 ? 's' : ''} : {q.payments.map((p: any) => `${money(p.amount)} le ${date(p.date)} (${METHOD[p.method] ?? p.method})`).join(' ; ')}.</div>
        <div className="row" style={{ justifyContent: 'space-between', marginTop: 24 }}>
          <div className="small">Fait le {long(q.paidOn)}</div>
          <div className="small" style={{ minWidth: 220, textAlign: 'center' }}>Signature et cachet du bailleur<div style={{ height: 60 }} /></div>
        </div>
        <p className="small muted" style={{ margin: 0 }}>Le paiement de cette quittance n&apos;emporte pas présomption de paiement des termes antérieurs.</p>
      </article>
    </>
  );
}
