'use client';
import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { api, errorMessage } from '@/lib/api';
import { date, dateTime, DOC_LABEL, paymentStamp } from '@/lib/format';
import { PaidRows } from '@/components/ui';
import { FneSticker } from '@/components/fne';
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
        <FneSticker fne={doc.fne} type={doc.type} />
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
                {isInvoice && doc.retention && <><dt>Retenue de garantie ({doc.retention.pct.toLocaleString('fr-FR')} %){doc.retention.releasedAt ? ' — libérée' : ''}</dt><dd>− {v.fmt(doc.retention.amount)}</dd>
                  <dt className="grand">Net à payer</dt><dd className="grand">{v.fmt(doc.retention.netToPay)}</dd></>}
            {isInvoice && v.doc.creditedAmount > 0 && <><dt>Avoirs</dt><dd>− {v.fmt(v.doc.creditedAmount)}</dd></>}
            {isInvoice && <PaidRows payments={v.doc.payments ?? []} fmt={v.fmt} />}
            {isInvoice && (v.doc.paidAmount > 0 || v.doc.creditedAmount > 0) && <><dt className="grand">Reste à payer</dt><dd className="grand">{v.fmt(v.doc.remaining)}</dd></>}</dl>
        </div>
        <FxNote doc={doc} />
        {doc.notes && <p className="small" style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{doc.notes}</p>}
      </article>
      {doc.quote && <QuoteDecision doc={doc} token={token} onDone={setDoc} />}
      <p className="small muted no-print" style={{ textAlign: 'center' }}>Document transmis par {c.name} avec Kora ERP.</p>
    </main>
  );
}

/** Acceptation (« Bon pour accord ») ou refus d'un devis par son destinataire. */
function QuoteDecision({ doc, token, onDone }: { doc: any; token: string; onDone: (d: any) => void }) {
  const [name, setName] = useState('');
  const [comment, setComment] = useState('');
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const q = doc.quote;
  const v = presented(doc);
  if (q.decision) {
    const ok = q.decision.status === 'accepted';
    return (
      <section className={`card quote-decision ${ok ? 'ok' : 'refused'} no-print`}>
        <h2>{ok ? 'Devis accepté' : 'Devis refusé'}</h2>
        <p style={{ margin: 0 }}>{ok ? 'Bon pour accord donné' : 'Refusé'} en ligne par <b>{q.decision.name}</b> le {dateTime(q.decision.at)}.</p>
        {q.decision.comment && <p className="small" style={{ margin: 0 }}>Commentaire : « {q.decision.comment} »</p>}
        <p className="small muted" style={{ margin: 0 }}>{ok ? `${doc.company.name} a été prévenu et reviendra vers vous pour la suite.` : `${doc.company.name} a été prévenu.`}</p>
      </section>);
  }
  if (q.expired) return <section className="card quote-decision no-print"><p style={{ margin: 0 }}>Ce devis n'est plus valable depuis le {date(doc.validUntil)}. Contactez {doc.company.name} pour une mise à jour.</p></section>;
  if (!q.canDecide) return null;
  const decide = async (accept: boolean) => {
    if (!accept && !window.confirm('Refuser ce devis ? Votre fournisseur en sera informé.')) return;
    setBusy(true); setError('');
    try {
      onDone(await api(`/public/document/${accept ? 'accept' : 'refuse'}`, { body: { token, name, comment: comment || null, ...(accept ? { consent: true } : {}) } }));
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  };
  return (
    <section className="card quote-decision no-print">
      <h2>Votre réponse à ce devis</h2>
      {error && <div className="alert err">{error}</div>}
      <label className="field">Vos nom et prénom<input className="input" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder="Ex. Aïcha Koné, directrice" autoComplete="name" /></label>
      <label className="field">Commentaire (facultatif)<textarea className="input" rows={2} maxLength={1000} value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Date d'intervention souhaitée, précision…" /></label>
      <label className="quote-consent"><input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
        <span><b>Bon pour accord</b> : j'accepte le devis {doc.number} de {doc.company.name} pour un montant de <b>{v.fmt(doc.totalTtc)}</b> TTC, aux conditions indiquées.</span></label>
      <div className="row">
        <button className="btn primary" disabled={busy || name.trim().length < 2 || !consent} onClick={() => decide(true)}>Accepter le devis</button>
        <button className="btn" disabled={busy || name.trim().length < 2} onClick={() => decide(false)}>Refuser le devis</button>
      </div>
    </section>
  );
}

export default function PublicDocumentPage() { return <Suspense><PublicDocument /></Suspense>; }
