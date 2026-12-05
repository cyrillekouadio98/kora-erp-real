'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { date, money, PAYMENT_METHODS, paymentMethods, PURCHASE_LABEL, PURCHASE_STATUS } from '@/lib/format';
import { useSession } from '@/components/session';
import { SalesEditor } from '@/components/sales-editor';
import { Alert, Field, PaidRows, Pill, useAction } from '@/components/ui';
import { FxNote, FxPaymentDetail, FxPaymentFields, presented } from '@/components/fx';
import { AccountSelect } from '@/components/account-select';
import { PurchaseAttachments } from '@/components/purchase-attachments';
import { PurchaseApproval } from '@/components/purchase-approval';

export default function PurchaseDocumentPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const { can, ctx, has } = useSession();
  const bank = !!ctx?.entitlements.modules.includes('bank');
  const [doc, setDoc] = useState<any>(null);
  const [company, setCompany] = useState<any>(null);
  const [pay, setPay] = useState<any>(null);
  const [dirty, setDirty] = useState(false);
  const { busy, error, run } = useAction();
  const writable = !ctx?.readOnly;

  const load = useCallback(() => run(async () => setDoc(await api(`/company/purchases/documents/${id}`))), [id]); // eslint-disable-line
  useEffect(() => { load(); api('/company').then(setCompany, () => {}); }, [load]);

  if (!doc) return <Alert>{error || null}</Alert>;
  const type = doc.type as 'order' | 'invoice';
  // Document en devise : affiché dans sa devise, avec la contre-valeur en FCFA.
  const v = presented(doc);
  const isInvoice = type === 'invoice';
  const isOpen = isInvoice && ['to_pay', 'partially_paid'].includes(doc.status);
  const listHref = isInvoice ? '/app/achats/factures' : '/app/achats/commandes';
  const act = (path: string, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    run(async () => {
      const r = await api(`/company/purchases/documents/${id}/${path}`, { body: {} });
      if (r.id !== doc.id) router.push(`/app/achats/${r.id}`); else setDoc(r);
    });
  };
  const status = PURCHASE_STATUS[doc.status];
  // Validation des achats : au-delà d'un palier, le brouillon doit être approuvé avant d'être validé.
  const awaiting = doc.status === 'draft' && doc.approval?.required && doc.approval.status !== 'approved';

  return (
    <>
      <div className="page-head no-print">
        <div><Link href={listHref} className="small">← {isInvoice ? 'Factures fournisseurs' : 'Bons de commande'}</Link>
          <h1>{PURCHASE_LABEL[type]} {doc.number ?? '(brouillon)'} <Pill tone={status[1]}>{status[0]}</Pill></h1></div>
        <div className="row">
          {doc.status === 'draft' && !doc.number && writable && can('purchases.cancel') && <button className="btn danger" disabled={busy} onClick={() => {
            if (window.confirm('Supprimer ce brouillon ?')) run(async () => { await api(`/company/purchases/documents/${id}`, { method: 'DELETE' }); router.replace(listHref); });
          }}>Supprimer</button>}
          {doc.status === 'draft' && writable && can('purchases.validate') && <button className="btn primary" disabled={busy || dirty || awaiting}
            title={dirty ? 'Enregistrez d’abord le brouillon' : awaiting ? 'Le document doit d’abord être approuvé' : undefined}
            onClick={() => act('validate', isInvoice ? 'Valider la facture fournisseur ? Elle sera enregistrée dans vos dettes et ne pourra plus être modifiée.' : 'Valider le bon de commande ? Il recevra son numéro et pourra être envoyé au fournisseur.')}>
            {isInvoice ? 'Valider la facture' : 'Valider le bon de commande'}</button>}
          {isInvoice && doc.status === 'to_pay' && writable && can('purchases.validate') && <button className="btn" disabled={busy}
            onClick={() => act('reset-to-draft', `Remettre la facture ${doc.number} en brouillon pour la corriger ? Son écriture comptable sera contre-passée et la marchandise ressortira du stock. Elle gardera son numéro.`)}>Remettre en brouillon</button>}
          {type === 'order' && doc.status === 'sent' && writable && can('purchases.cancel') && <button className="btn" disabled={busy} onClick={() => act('cancel', 'Annuler ce bon de commande ?')}>Annuler la commande</button>}
          {type === 'order' && doc.status === 'sent' && writable && can('purchases.create') && <button className="btn primary" disabled={busy} onClick={() => act('convert')}>Saisir la facture reçue</button>}
          {isOpen && writable && can('cash.create') &&
            <button className="btn primary" onClick={() => setPay({ amount: doc.remaining, ...(doc.fx ? { fxAmount: doc.fx.remaining } : {}), method: bank ? 'bank_transfer' : 'cash', paidOn: new Date().toISOString().slice(0, 10), reference: '' })}>Enregistrer un règlement</button>}
          {doc.status !== 'draft' && <button className="btn" onClick={() => window.print()}>Imprimer / PDF</button>}
        </div>
      </div>
      <Alert>{!pay && error}</Alert>
      {dirty && <Alert kind="warn">Modifications non enregistrées : enregistrez le brouillon avant de le valider.</Alert>}
      {doc.status === 'draft' && doc.number && <Alert kind="info">Facture remise en brouillon : corrigez-la puis validez-la de nouveau. Elle garde son numéro <b>{doc.number}</b>.</Alert>}
      <PurchaseApproval doc={doc} canSubmit={writable && can('purchases.create')} onChange={setDoc} />
      {doc.related?.map((r: any) => <Alert key={r.id} kind="info">{r.type === 'order' ? 'Établie à partir du bon de commande' : 'Facturé par'} <Link href={`/app/achats/${r.id}`}>{r.number ?? 'brouillon de facture'}</Link>.</Alert>)}

      {doc.status === 'draft' && writable && can('purchases.update')
        ? <SalesEditor key={doc.id} scope="purchases" type={type} doc={doc} onSaved={setDoc} onDirtyChange={setDirty} />
        : (
          <article className="card doc">
            <header className="doc-head">
              <div>{company?.logo && <img className="doc-logo" src={`/api${company.logo}`} alt="" />}<div className="doc-company">{company?.name}</div>
                <div className="small muted">{[company?.address, company?.city].filter(Boolean).join(', ')}{company?.phone ? ` · ${company.phone}` : ''}</div>
                <div className="small muted">{[company?.rccm && `RCCM ${company.rccm}`, company?.tax_id && `NCC ${company.tax_id}`].filter(Boolean).join(' · ')}</div></div>
              <div style={{ textAlign: 'right' }}><div className="doc-title">{PURCHASE_LABEL[type]}</div>
                <div><b>{doc.number ?? 'Brouillon'}</b></div>
                {isInvoice ? <>
                  <div className="small">Réf. fournisseur : <b>{doc.supplierRef ?? '—'}</b> du {date(doc.issueDate)}</div>
                  <div className="small">Échéance : {date(doc.dueDate)}</div>
                </> : <>
                  <div className="small">du {date(doc.issueDate)}</div>
                  {doc.expectedDate && <div className="small">Livraison souhaitée le {date(doc.expectedDate)}</div>}
                </>}</div>
            </header>
            <div className="doc-customer"><div className="small muted">Fournisseur</div><b>{doc.supplier.name}</b>
              {doc.supplier.address && <div className="small">{doc.supplier.address}</div>}
              {doc.supplier.city && <div className="small">Ville : {doc.supplier.city}</div>}
              {doc.supplier.phone && <div className="small">Tél. : {doc.supplier.phone}</div>}
              {doc.supplier.email && <div className="small">E-mail : {doc.supplier.email}</div>}
              <div className="small">{[doc.supplier.taxId && `NCC ${doc.supplier.taxId}`, doc.supplier.rccm && `RCCM ${doc.supplier.rccm}`].filter(Boolean).join(' · ')}</div></div>
            <div className="table-wrap"><table>
              <thead><tr><th>Désignation</th><th className="n">Qté</th><th className="n">Prix unit. HT</th><th className="n">Remise</th><th className="n">TVA</th><th className="n">Total HT</th></tr></thead>
              <tbody>{v.doc.lines.map((l: any) => (
                <tr key={l.id}><td>{l.description}{l.lotNumber && <div className="small muted">Lot {l.lotNumber}{l.expiryDate && ` · péremption ${date(l.expiryDate)}`}</div>}</td><td className="n">{l.quantity.toLocaleString('fr-FR')}{l.unit ? ` ${l.unit}` : ''}</td><td className="n">{v.fmt(l.unitPrice)}</td>
                  <td className="n">{l.discount > 0 ? <>{v.fmt(l.discount)}{l.discountPct ? <div className="small muted">{l.discountPct} %</div> : null}</> : '—'}</td><td className="n">{l.vatRate} %</td><td className="n">{v.fmt(l.totalHt)}</td></tr>))}</tbody>
            </table></div>
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <table className="vat"><thead><tr><th>Taux</th><th className="n">Base HT</th><th className="n">TVA</th></tr></thead>
                <tbody>{v.doc.vatBreakdown.map((r: any) => <tr key={r.rate}><td>{r.rate} %</td><td className="n">{v.fmt(r.base)}</td><td className="n">{v.fmt(r.vat)}</td></tr>)}</tbody></table>
              <dl className="totals">{v.doc.lines.some((l: any) => l.discount > 0) && <><dt>Remises accordées</dt><dd>− {v.fmt(v.doc.lines.reduce((x: number, l: any) => x + (l.discount ?? 0), 0))}</dd></>}<dt>Total HT</dt><dd>{v.fmt(v.doc.totalHt)}</dd><dt>TVA</dt><dd>{v.fmt(v.doc.totalVat)}</dd><dt className="grand">Total TTC</dt><dd className="grand">{v.fmt(v.doc.totalTtc)}</dd>
                {isInvoice && <PaidRows payments={v.doc.payments} fmt={v.fmt} />}
                {isInvoice && v.doc.paidAmount > 0 && <><dt className="grand">Reste à payer</dt><dd className="grand">{v.fmt(v.doc.remaining)}</dd></>}</dl>
            </div>
            <FxNote doc={doc} />
            {doc.notes && <p className="small" style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{doc.notes}</p>}
          </article>
        )}

      {isInvoice && has('supplier_invoice_capture') && <PurchaseAttachments documentId={doc.id} canAdd={writable && can('purchases.create')} canRemove={writable && doc.status === 'draft' && can('purchases.update')} />}

      {isInvoice && doc.payments.length > 0 && (
        <div className="card no-print"><header><h2>Règlements</h2></header>
          <div className="table-wrap"><table><tbody>{doc.payments.map((p: any) => (
            <tr key={p.id}><td>{date(p.paidOn)}</td><td>{PAYMENT_METHODS[p.method]}{p.accountName && <div className="small muted">{p.accountName}</div>}</td><td className="small muted">{p.reference}</td><td className="n">{money(p.amount)}{doc.fx && <FxPaymentDetail p={p} currency={doc.fx.currency} />}</td></tr>))}</tbody></table></div>
        </div>
      )}

      {pay && (
        <div className="modal-back" onClick={() => setPay(null)}>
          <form className="modal" style={{ width: 'min(460px, 100%)' }} onClick={(e) => e.stopPropagation()} onSubmit={(e) => {
            e.preventDefault();
            const { amount, fxAmount, fxRate, fixed, ...rest } = pay;
            const sums = doc.fx ? { fxAmount: Number(fxAmount), ...(fixed ? {} : { fxRate: Number(fxRate) }) } : { amount: Number(amount) };
            run(async () => { setDoc(await api(`/company/purchases/documents/${id}/payments`, { body: { ...rest, ...sums, reference: pay.reference || null, accountId: pay.accountId || null } })); setPay(null); });
          }}>
            <h2>Règlement — {doc.number}</h2>
            <p className="small muted" style={{ margin: 0 }}>{doc.supplier.name} · reste à payer : <b>{v.fmt(v.doc.remaining)}</b>{doc.fx && ` (${money(doc.remaining)} au cours de la facture)`}</p>
            <Alert>{error}</Alert>
            {doc.fx
              ? <FxPaymentFields doc={doc} pay={pay} setPay={setPay} side="supplier" />
              : <Field label="Montant (FCFA)" type="number" min={1} max={doc.remaining} required value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} />}
            <label className="field">Mode de paiement
              <select className="input" value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value })}>{paymentMethods(ctx?.entitlements.modules ?? []).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
            </label>
            <AccountSelect method={pay.method} value={pay.accountId ?? ''} onChange={(v) => setPay({ ...pay, accountId: v })} />
            <Field label="Date" type="date" required max={new Date().toISOString().slice(0, 10)} value={pay.paidOn} onChange={(e) => setPay({ ...pay, paidOn: e.target.value })} />
            <Field label="Référence (n° de virement, de chèque…)" value={pay.reference} onChange={(e) => setPay({ ...pay, reference: e.target.value })} />
            <div className="row"><button className="btn primary" disabled={busy}>Enregistrer</button><button type="button" className="btn" onClick={() => setPay(null)}>Annuler</button></div>
          </form>
        </div>
      )}
    </>
  );
}
