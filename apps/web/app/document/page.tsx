'use client';
import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { api, errorMessage } from '@/lib/api';
import { date, DOC_LABEL, paymentStamp } from '@/lib/format';
import { PaidRows } from '@/components/ui';
import { FxNote, presented } from '@/components/fx';

/** Document consulté par son destinataire (lien reçu par e-mail), sans compte Kora. */
function PublicDocument() {
  const token = useSearchParams().get('token') ?? '';
  const [doc, setDoc] = useState<any>(null);
  const [error, setError] = useState('');
  useEffect(() => { api(`/public/document?token=${encodeURIComponent(token)}`).then(setDoc, (e) => setError(e.status === 404 ? 'Ce lien est invalide ou a expiré. Demandez un nouvel envoi à votre fournisseur.' : errorMessage(e))); }, [token]);
  if (error) return <main className="auth"><div className="card"><p>{error}</p></div></main>;
  if (!doc) return <main className="auth"><p className="muted">Chargement…</p></main>;
  const c = doc.company;
  const isInvoice = doc.type === 'invoice';
  // Document en devise : montants dans la devise, cours et contre-valeur en FCFA sous les totaux.
  const v = presented(doc);
  const stamp = paymentStamp(v.doc, v.fmt);
  return (
    <main style={{ maxWidth: 900, margin: '0 auto', padding: '24px 16px', display: 'grid', gap: 16 }}>
      <div className="row no-print" style={{ justifyContent: 'flex-end' }}><button className="btn" onClick={() => window.print()}>Imprimer / enregistrer en PDF</button></div>
      <article className="card doc">
        <header className="doc-head">
          <div>{c.logo && <img className="doc-logo" src={c.logo} alt="" />}<div className="doc-company">{c.name}</div>
            <div className="small muted">{[c.address, c.city].filter(Boolean).join(', ')}{c.phone ? ` · ${c.phone}` : ''}{c.email ? ` · ${c.email}` : ''}</div>
            <div className="small muted">{[c.rccm && `RCCM ${c.rccm}`, c.taxId && `NCC ${c.taxId}`, c.taxRegime].filter(Boolean).join(' · ')}</div></div>
          <div style={{ textAlign: 'right' }}><div className="doc-title">{DOC_LABEL[doc.type as 'invoice']}</div><div><b>{doc.number}</b></div>
            {stamp && <div className={`stamp ${stamp.tone}`}><b>{stamp.label}</b>{stamp.detail && <span>{stamp.detail}</span>}</div>}
            <div className="small">du {date(doc.issueDate)}</div>
            {isInvoice && <div className="small">Échéance : {date(doc.dueDate)}</div>}{doc.type === 'quote' && <div className="small">Valable jusqu'au {date(doc.validUntil)}</div>}
            {doc.type === 'order' && doc.deliveryDate && <div className="small">Livraison prévue le {date(doc.deliveryDate)}</div>}
            {doc.type === 'order' && doc.customerRef && <div className="small">Votre référence : {doc.customerRef}</div>}</div>
        </header>
        <div className="doc-customer"><div className="small muted">Client</div><b>{doc.customer.name}</b>
          {doc.customer.address && <div className="small">{doc.customer.address}</div>}
              {doc.customer.city && <div className="small">Ville : {doc.customer.city}</div>}
              {doc.customer.phone && <div className="small">Tél. : {doc.customer.phone}</div>}
              {doc.customer.email && <div className="small">E-mail : {doc.customer.email}</div>}
          {doc.customer.taxId && <div className="small">NCC {doc.customer.taxId}</div>}</div>
        <div className="table-wrap"><table>
          <thead><tr><th>Désignation</th><th className="n">Qté</th><th className="n">Prix unit. HT</th><th className="n">Remise</th><th className="n">TVA</th><th className="n">Total HT</th></tr></thead>
          <tbody>{v.doc.lines.map((l: any) => <tr key={l.id}><td>{l.description}</td><td className="n">{l.quantity.toLocaleString('fr-FR')}{l.unit ? ` ${l.unit}` : ''}</td>
            <td className="n">{v.fmt(l.listPrice ?? l.unitPrice)}</td><td className="n">{l.discount > 0 ? <>{v.fmt(l.discount)}{l.discountPct ? <div className="small muted">{l.discountPct} %</div> : null}</> : '—'}</td><td className="n">{l.vatRate} %</td><td className="n">{v.fmt(l.totalHt)}</td></tr>)}</tbody>
        </table></div>
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <table className="vat"><thead><tr><th>Taux</th><th className="n">Base HT</th><th className="n">TVA</th></tr></thead>
            <tbody>{v.doc.vatBreakdown.map((r: any) => <tr key={r.rate}><td>{r.rate} %</td><td className="n">{v.fmt(r.base)}</td><td className="n">{v.fmt(r.vat)}</td></tr>)}</tbody></table>
          <dl className="totals">{v.doc.lines.some((l: any) => l.discount > 0) && <><dt>Remises accordées</dt><dd>− {v.fmt(v.doc.lines.reduce((x: number, l: any) => x + (l.discount ?? 0), 0))}</dd></>}<dt>Total HT</dt><dd>{v.fmt(v.doc.totalHt)}</dd><dt>TVA</dt><dd>{v.fmt(v.doc.totalVat)}</dd><dt className="grand">Total TTC</dt><dd className="grand">{v.fmt(v.doc.totalTtc)}</dd>
            {isInvoice && v.doc.creditedAmount > 0 && <><dt>Avoirs</dt><dd>− {v.fmt(v.doc.creditedAmount)}</dd></>}
            {isInvoice && <PaidRows payments={v.doc.payments ?? []} fmt={v.fmt} />}
            {isInvoice && (v.doc.paidAmount > 0 || v.doc.creditedAmount > 0) && <><dt className="grand">Reste à payer</dt><dd className="grand">{v.fmt(v.doc.remaining)}</dd></>}</dl>
        </div>
        <FxNote doc={doc} />
        {doc.notes && <p className="small" style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{doc.notes}</p>}
      </article>
      <p className="small muted no-print" style={{ textAlign: 'center' }}>Document transmis par {c.name} avec Kora ERP.</p>
    </main>
  );
}

export default function PublicDocumentPage() { return <Suspense><PublicDocument /></Suspense>; }
