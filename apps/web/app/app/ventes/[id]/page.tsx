'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { CHAIN_ORDER, date, dateTime, DOC_LABEL, docStatus, DocType, money, PAYMENT_METHODS, paymentMethods, paymentStamp, REMINDER_CHANNELS } from '@/lib/format';
import { useSession } from '@/components/session';
import { SalesEditor } from '@/components/sales-editor';
import { Alert, Field, PaidRows, Pill, useAction } from '@/components/ui';
import { AccountSelect } from '@/components/account-select';
import { FxNote, FxPaymentDetail, FxPaymentFields, presented } from '@/components/fx';
import { FneCertify, FneSticker } from '@/components/fne';

const LIST_HREF: Record<DocType, [string, string]> = { quote: ['/app/ventes/devis', 'Devis'], order: ['/app/ventes/commandes', 'Bons de commande'], invoice: ['/app/ventes/factures', 'Factures'], credit_note: ['/app/ventes/avoirs', 'Avoirs'] };

/** Phrase reliant le document affiché à un avoir lié (avoirs d'une facture, facture d'un avoir). */
function relation(doc: any, r: any) {
  if (doc.type === 'invoice' && r.type === 'credit_note') return `Avoir de ${money(r.totalTtc)} :`;
  return 'Avoir sur la facture';
}

/** Commercial d'une pièce validée (fonctionnalité « Commissions ») : affiché, et modifiable par un valideur des ventes. */
function Salesperson({ doc, onChange }: { doc: any; onChange: () => void }) {
  const { has, can } = useSession();
  const [people, setPeople] = useState<{ id: string; name: string }[] | null>(null);
  const [value, setValue] = useState<string>(doc.salespersonId ?? '');
  const { busy, error, run } = useAction();
  if (!has('commissions') || doc.type === 'credit_note') return null;
  const save = () => run(async () => {
    await api(`/company/commissions/documents/${doc.id}/salesperson`, { method: 'PUT', body: { salespersonId: value || null } });
    setPeople(null); onChange();
  });
  return (
    <div className="salesperson-line no-print small">
      <span className="muted">Commercial :</span>{' '}
      {people === null
        ? <><b>{doc.salespersonName ?? 'aucun'}</b>{can('sales.validate') && <> <button className="btn sm" onClick={() => api<any[]>('/company/commissions/salespeople').then(setPeople, () => setPeople([]))}>Changer</button></>}</>
        : <><select className="input" value={value} onChange={(e) => setValue(e.target.value)}>
            <option value="">— Aucun —</option>
            {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select> <button className="btn sm primary" disabled={busy} onClick={save}>Enregistrer</button> <button className="btn sm" onClick={() => setPeople(null)}>Annuler</button></>}
      {error && <Alert>{error}</Alert>}
    </div>
  );
}

/** Suivi commercial : devis → bon de commande → facture, chaque étape cliquable avec son statut. */
function Chain({ doc }: { doc: any }) {
  const steps = [doc, ...(doc.related ?? [])].filter((d) => CHAIN_ORDER.includes(d.type) && d.status !== 'cancelled')
    .sort((a, b) => CHAIN_ORDER.indexOf(a.type) - CHAIN_ORDER.indexOf(b.type));
  if (steps.length < 2) return null;
  return (
    <nav className="chain no-print" aria-label="Suivi du document">
      {steps.map((d, i) => {
        const [label, tone] = docStatus(d.type, d.status);
        const body = <><span className="small muted">{DOC_LABEL[d.type as DocType]}</span><b>{d.number ?? 'Brouillon'}</b><Pill tone={tone}>{label}</Pill></>;
        return [i > 0 && <span key={`a${i}`} className="chain-arrow" aria-hidden="true">→</span>,
          d.id === doc.id ? <span key={d.id} className="chain-step current" aria-current="page">{body}</span> : <Link key={d.id} href={`/app/ventes/${d.id}`} className="chain-step">{body}</Link>];
      })}
    </nav>
  );
}

/** Message de relance prêt à copier (WhatsApp, SMS, e-mail). */
function reminderText(doc: any, company: any) {
  const late = doc.dueDate && doc.dueDate < new Date().toISOString().slice(0, 10);
  return `Bonjour ${doc.customer.name},\n\nSauf erreur de notre part, la facture ${doc.number} du ${date(doc.issueDate)}${late ? `, arrivée à échéance le ${date(doc.dueDate)},` : ''} présente un reste à payer de ${presented(doc).fmt(presented(doc).doc.remaining)}.\n\nMerci de bien vouloir procéder à son règlement ou de nous indiquer la date prévue. Si le paiement a déjà été effectué, veuillez ne pas tenir compte de ce message.\n\nCordialement,\n${company?.name ?? ''}`;
}

export default function SalesDocumentPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const { can, ctx, has } = useSession();
  const [certify, setCertify] = useState(false);
  const bank = !!ctx?.entitlements.modules.includes('bank');
  const [doc, setDoc] = useState<any>(null);
  const [company, setCompany] = useState<any>(null);
  const [pay, setPay] = useState<any>(null);
  const [rem, setRem] = useState<any>(null);
  const [send, setSend] = useState<any>(null);
  const [notice, setNotice] = useState('');
  const [refund, setRefund] = useState<any>(null);
  const [copied, setCopied] = useState(false);
  const [dirty, setDirty] = useState(false);
  const { busy, error, run } = useAction();
  const writable = !ctx?.readOnly;

  const load = useCallback(() => run(async () => setDoc(await api(`/company/sales/documents/${id}`))), [id]); // eslint-disable-line
  useEffect(() => { load(); api('/company').then(setCompany, () => {}); }, [load]);

  if (!doc) return <Alert>{error || null}</Alert>;
  const type = doc.type as DocType;
  const isInvoice = type === 'invoice';
  const isCredit = type === 'credit_note';
  const isOrder = type === 'order';
  const isOpen = isInvoice && ['issued', 'partially_paid'].includes(doc.status);
  const [listHref, listLabel] = LIST_HREF[type];
  const act = (path: string, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    run(async () => {
      const r = await api(`/company/sales/documents/${id}/${path}`, { body: {} });
      if (r.id !== doc.id) router.push(`/app/ventes/${r.id}`); else setDoc(r);
    });
  };
  const status = docStatus(type, doc.status);
  // Document en devise : affiché et imprimé dans sa devise, avec la contre-valeur en FCFA.
  const v = presented(doc);
  const stamp = paymentStamp(v.doc, v.fmt);
  const validateText = { invoice: 'Émettre la facture ? Elle recevra son numéro définitif et ne pourra plus être modifiée.', quote: 'Valider le devis ? Il recevra son numéro et ne pourra plus être modifié.',
    order: 'Confirmer le bon de commande ? Il recevra son numéro et ne pourra plus être modifié ; il sera ensuite à facturer.',
    credit_note: "Émettre l'avoir ? Il diminuera le reste à payer de la facture d'origine et ne pourra plus être modifié." }[type];
  const validateLabel = { invoice: 'Émettre la facture', quote: 'Valider le devis', order: 'Confirmer la commande', credit_note: "Émettre l'avoir" }[type];

  return (
    <>
      <div className="page-head no-print">
        <div><Link href={listHref} className="small">← {listLabel}</Link>
          <h1>{DOC_LABEL[type]} {doc.number ?? '(brouillon)'} <Pill tone={status[1]}>{status[0]}</Pill></h1></div>
        <div className="row">
          {doc.status === 'draft' && writable && can('sales.cancel') && <button className="btn danger" disabled={busy} onClick={() => {
            const text = doc.number
              ? `Supprimer définitivement ${type === 'credit_note' ? "l'avoir" : 'la facture'} ${doc.number} ? Son numéro sera repris par ${type === 'credit_note' ? 'le prochain avoir émis' : 'la prochaine facture émise'}, pour garder une numérotation sans trou. Ses relances notées et ses liens de partage seront aussi supprimés.`
              : 'Supprimer ce brouillon ?';
            if (window.confirm(text)) run(async () => { await api(`/company/sales/documents/${id}`, { method: 'DELETE' }); router.replace(listHref); });
          }}>Supprimer</button>}
          {doc.status === 'draft' && writable && can('sales.validate') && <button className="btn primary" disabled={busy || dirty}
            title={dirty ? 'Enregistrez d\u2019abord le brouillon' : undefined} onClick={() => act('validate', doc.number ? `Émettre de nouveau la facture ${doc.number} ? Elle garde son numéro et ne pourra plus être modifiée.` : validateText)}>{validateLabel}</button>}
          {isInvoice && doc.status === 'issued' && writable && can('sales.validate') && <button className="btn" disabled={busy}
            onClick={() => act('reset-to-draft', `Remettre la facture ${doc.number} en brouillon pour la corriger ? Son écriture comptable sera contre-passée et la marchandise rentrera en stock. Elle gardera son numéro.`)}>Remettre en brouillon</button>}
          {type === 'credit_note' && doc.status === 'issued' && writable && can('sales.validate') && <button className="btn" disabled={busy}
            onClick={() => act('reset-to-draft', `Remettre l'avoir ${doc.number} en brouillon pour le corriger ? Son écriture comptable sera contre-passée, la facture retrouvera son reste à payer et la marchandise reprise ressortira du stock. Il gardera son numéro.`)}>Remettre en brouillon</button>}
          {type === 'quote' && doc.status === 'sent' && writable && can('sales.validate') && <>
            <button className="btn" disabled={busy} onClick={() => act('refuse')}>Refusé par le client</button>
            <button className="btn" disabled={busy} onClick={() => act('accept')}>Accepté par le client</button></>}
          {type === 'quote' && ['sent', 'accepted'].includes(doc.status) && writable && can('sales.create') && <>
            <button className="btn" disabled={busy} title="Sans passer par un bon de commande" onClick={() => act('convert')}>Facturer directement</button>
            <button className="btn primary" disabled={busy} onClick={() => act('order')}>Transformer en bon de commande</button></>}
          {isOrder && doc.status === 'confirmed' && writable && <>
            {can('sales.cancel') && <button className="btn danger" disabled={busy} onClick={() => act('cancel', `Annuler le bon de commande ${doc.number} ? ${doc.sourceQuoteId ? 'Son devis pourra de nouveau être transformé.' : ''}`)}>Annuler la commande</button>}
            {can('sales.create') && <button className="btn primary" disabled={busy} onClick={() => act('convert')}>Transformer en facture</button>}</>}
          {isInvoice && ['issued', 'partially_paid', 'paid'].includes(doc.status) && writable && can('sales.create') &&
            <button className="btn" disabled={busy} onClick={() => act('credit-note')}>Établir un avoir</button>}
          {isOpen && writable && can('sales.update') && <button className="btn" onClick={() => { setCopied(false); setRem({ channel: 'whatsapp', note: '', promisedOn: '', message: reminderText(doc, company), sendEmail: !!doc.contact.email, to: doc.contact.email ?? '' }); }}>Relancer</button>}
          {isOpen && writable && can('cash.create') &&
            <button className="btn primary" onClick={() => setPay({ amount: doc.remaining, ...(doc.fx ? { fxAmount: doc.fx.remaining } : {}), method: 'cash', paidOn: new Date().toISOString().slice(0, 10), reference: '' })}>Enregistrer un encaissement</button>}
          {has('fne') && (isInvoice || isCredit) && doc.status !== 'draft' && !doc.fne && writable && can('sales.validate') &&
            <button className="btn primary" onClick={() => setCertify(true)}>Certifier FNE</button>}
          {doc.status !== 'draft' && writable && can('sales.update') && <button className="btn" onClick={() => setSend({ to: doc.contact.email ?? '', message: '' })}>Envoyer par e-mail</button>}
          {doc.status !== 'draft' && <button className="btn" onClick={() => window.print()}>Imprimer / PDF</button>}
        </div>
      </div>
      <Alert>{!pay && !rem && !refund && !send && error}</Alert>
      <Alert kind="ok">{notice}</Alert>
      {dirty && <Alert kind="warn">Modifications non enregistrées : enregistrez le brouillon avant de le valider.</Alert>}
      {doc.status === 'draft' && doc.number && <Alert kind="info">Facture remise en brouillon : corrigez-la puis émettez-la de nouveau. Elle garde son numéro <b>{doc.number}</b>.</Alert>}
      <Chain doc={doc} />
      {doc.status !== 'draft' && <Salesperson key={doc.salespersonId ?? 'none'} doc={doc} onChange={load} />}
      {doc.onlineDecision && <Alert kind={doc.status === 'accepted' ? 'ok' : 'warn'}>{doc.status === 'accepted' ? 'Accepté' : 'Refusé'} en ligne par <b>{doc.onlineDecision.name}</b> le {dateTime(doc.onlineDecision.at)}{doc.status === 'accepted' ? ' (« Bon pour accord »)' : ''}.{doc.onlineDecision.comment && <> Commentaire : « {doc.onlineDecision.comment} »</>}</Alert>}
      {doc.project && <Alert kind="info">Facture du projet <Link href={`/app/ventes/projets/${doc.project.id}`}>{doc.project.number}</Link> — {doc.project.title}.
        {doc.retention && (doc.retention.releasedAt
          ? <> Retenue de garantie de {money(doc.retention.amount)} libérée le {date(doc.retention.releasedAt)} : elle est exigible.</>
          : <> Retenue de garantie de {money(doc.retention.amount)} ({doc.retention.pct.toLocaleString('fr-FR')} % du TTC) : elle n&apos;est pas réclamée avant sa libération, depuis le projet.</>)}</Alert>}
      {doc.contract && <Alert kind="info">Facture du contrat <Link href={`/app/ventes/contrats/${doc.contract.id}`}>{doc.contract.number}</Link>, période du {date(doc.contract.periodStart)} au {date(doc.contract.periodEnd)}.</Alert>}
      {doc.related?.filter((r: any) => r.type === 'credit_note' || isCredit).map((r: any) => <Alert key={r.id} kind="info">{relation(doc, r)} <Link href={`/app/ventes/${r.id}`}>{r.number ?? 'brouillon'}</Link>{r.status === 'draft' ? ' (brouillon à émettre)' : ''}.</Alert>)}
      {doc.refundDue > 0 && <Alert kind="warn">Le client a payé <b>{money(doc.refundDue)}</b> de plus que ce qu'il doit après avoir : ce trop-perçu est à lui rembourser.
        {writable && can('cash.create') && <> <button className="btn sm" onClick={() => setRefund({ amount: doc.refundDue, method: bank ? 'bank_transfer' : 'cash', accountId: '', paidOn: new Date().toISOString().slice(0, 10), reference: '' })}>Rembourser le client</button></>}</Alert>}

      {doc.status === 'draft' && writable && can('sales.update')
        ? <SalesEditor key={doc.id} type={type} doc={doc} onSaved={setDoc} onDirtyChange={setDirty} />
        : (
          <article className="card doc">
            <header className="doc-head">
              <div>{company?.logo && <img className="doc-logo" src={`/api${company.logo}`} alt="" />}<div className="doc-company">{company?.name}</div>
                <div className="small muted">{[company?.address, company?.city].filter(Boolean).join(', ')}{company?.phone ? ` · ${company.phone}` : ''}</div>
                <div className="small muted">{[company?.rccm && `RCCM ${company.rccm}`, company?.tax_id && `NCC ${company.tax_id}`, company?.tax_regime].filter(Boolean).join(' · ')}</div></div>
              <div style={{ textAlign: 'right' }}><div className="doc-title">{DOC_LABEL[type]}</div>
                <div><b>{doc.number ?? 'Brouillon'}</b></div>
                {stamp && <div className={`stamp ${stamp.tone}`}><b>{stamp.label}</b>{stamp.detail && <span>{stamp.detail}</span>}</div>}
                <div className="small">du {date(doc.issueDate)}</div>
                {isInvoice && <div className="small">Échéance : {date(doc.dueDate)}</div>}
                {type === 'quote' && <div className="small">Valable jusqu'au {date(doc.validUntil)}</div>}
                {isOrder && doc.deliveryDate && <div className="small">Livraison prévue le {date(doc.deliveryDate)}</div>}
                {isOrder && doc.customerRef && <div className="small">Votre référence : {doc.customerRef}</div>}
                {isCredit && doc.related?.[0] && <div className="small">Sur la facture {doc.related[0].number}</div>}</div>
            </header>
            <FneSticker fne={doc.fne} type={type} />
            <div className="doc-customer"><div className="small muted">Client</div><b>{doc.customer.name}</b>
              {doc.customer.address && <div className="small">{doc.customer.address}</div>}
              {doc.customer.city && <div className="small">Ville : {doc.customer.city}</div>}
              {doc.customer.phone && <div className="small">Tél. : {doc.customer.phone}</div>}
              {doc.customer.email && <div className="small">E-mail : {doc.customer.email}</div>}
              <div className="small">{[doc.customer.taxId && `NCC ${doc.customer.taxId}`, doc.customer.rccm && `RCCM ${doc.customer.rccm}`].filter(Boolean).join(' · ')}</div></div>
            <div className="table-wrap"><table>
              <thead><tr><th>Désignation</th><th className="n">Qté</th><th className="n">Prix unit. HT</th><th className="n">Remise</th><th className="n">TVA</th><th className="n">Total HT</th></tr></thead>
              <tbody>{v.doc.lines.map((l: any) => (
                <tr key={l.id}><td>{l.description}</td><td className="n">{l.quantity.toLocaleString('fr-FR')}{l.unit ? ` ${l.unit}` : ''}</td><td className="n">{v.fmt(l.listPrice ?? l.unitPrice)}</td>
                  <td className="n">{l.discount > 0 ? <>{v.fmt(l.discount)}{l.discountPct ? <div className="small muted">{l.discountPct} %</div> : null}</> : '—'}</td><td className="n">{l.vatRate} %</td><td className="n">{v.fmt(l.totalHt)}</td></tr>))}</tbody>
            </table></div>
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <table className="vat"><thead><tr><th>Taux</th><th className="n">Base HT</th><th className="n">TVA</th></tr></thead>
                <tbody>{v.doc.vatBreakdown.map((r: any) => <tr key={r.rate}><td>{r.rate} %</td><td className="n">{v.fmt(r.base)}</td><td className="n">{v.fmt(r.vat)}</td></tr>)}</tbody></table>
              <dl className="totals">{v.doc.lines.some((l: any) => l.discount > 0) && <><dt>Remises accordées</dt><dd>− {v.fmt(v.doc.lines.reduce((x: number, l: any) => x + (l.discount ?? 0), 0))}</dd></>}<dt>Total HT</dt><dd>{v.fmt(v.doc.totalHt)}</dd><dt>TVA</dt><dd>{v.fmt(v.doc.totalVat)}</dd><dt className="grand">Total TTC</dt><dd className="grand">{v.fmt(v.doc.totalTtc)}</dd>
                {isInvoice && doc.retention && <><dt>Retenue de garantie ({doc.retention.pct.toLocaleString('fr-FR')} %){doc.retention.releasedAt ? ' — libérée' : ''}</dt><dd>− {v.fmt(doc.retention.amount)}</dd>
                  <dt className="grand">Net à payer</dt><dd className="grand">{v.fmt(doc.retention.netToPay)}</dd></>}
                {isInvoice && v.doc.creditedAmount > 0 && <><dt>Avoirs</dt><dd>− {v.fmt(v.doc.creditedAmount)}</dd></>}
                {isInvoice && <PaidRows payments={v.doc.payments} fmt={v.fmt} />}
                {isInvoice && (v.doc.paidAmount > 0 || v.doc.creditedAmount > 0) && <><dt className="grand">Reste à payer</dt><dd className="grand">{v.fmt(v.doc.remaining)}</dd></>}</dl>
            </div>
            <FxNote doc={doc} />
            {doc.notes && <p className="small" style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{doc.notes}</p>}
          </article>
        )}

      {isInvoice && doc.payments.length > 0 && (
        <div className="card no-print"><header><h2>Encaissements</h2></header>
          <div className="table-wrap"><table><tbody>{doc.payments.map((p: any) => (
            <tr key={p.id}><td>{date(p.paidOn)}</td><td>{PAYMENT_METHODS[p.method]}{p.accountName && <div className="small muted">{p.accountName}</div>}</td><td className="small muted">{p.reference}</td><td className="n">{money(p.amount)}{doc.fx && <FxPaymentDetail p={p} currency={doc.fx.currency} />}</td></tr>))}</tbody></table></div>
        </div>
      )}

      {isInvoice && doc.refunds?.length > 0 && (
        <div className="card no-print"><header><h2>Remboursements au client</h2></header>
          <div className="table-wrap"><table><tbody>{doc.refunds.map((r: any) => (
            <tr key={r.id}><td>{date(r.date)}</td><td>{r.accountName}</td><td className="small muted">{r.reference}</td><td className="n">− {money(r.amount)}</td></tr>))}</tbody></table></div>
        </div>
      )}

      {certify && <FneCertify doc={doc} onClose={() => setCertify(false)} onDone={(d) => { setDoc(d); setCertify(false); setNotice(`${DOC_LABEL[type]} ${doc.number} certifié${isInvoice ? 'e' : ''} FNE : ${d.fne?.reference}.`); }} />}

      {refund && (
        <div className="modal-back" onClick={() => setRefund(null)}>
          <form className="modal" style={{ width: 'min(460px, 100%)' }} onClick={(e) => e.stopPropagation()} onSubmit={(e) => {
            e.preventDefault();
            run(async () => { setDoc(await api(`/company/sales/documents/${id}/refunds`, { body: { ...refund, amount: Number(refund.amount), reference: refund.reference || null, accountId: refund.accountId || null } })); setRefund(null); });
          }}>
            <h2>Rembourser {doc.customer.name}</h2>
            <p className="small muted" style={{ margin: 0 }}>Trop-perçu sur {doc.number} : <b>{money(doc.refundDue)}</b></p>
            <Alert>{error}</Alert>
            <Field label="Montant remboursé (FCFA)" type="number" min={1} max={doc.refundDue} required value={refund.amount} onChange={(e) => setRefund({ ...refund, amount: e.target.value })} />
            <label className="field">Mode de remboursement
              <select className="input" value={refund.method} onChange={(e) => setRefund({ ...refund, method: e.target.value })}>{paymentMethods(ctx?.entitlements.modules ?? []).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
            </label>
            <AccountSelect method={refund.method} value={refund.accountId} onChange={(v) => setRefund({ ...refund, accountId: v })} label="Payé depuis" />
            <Field label="Date" type="date" required max={new Date().toISOString().slice(0, 10)} value={refund.paidOn} onChange={(e) => setRefund({ ...refund, paidOn: e.target.value })} />
            <Field label="Référence (n° de virement, de chèque…)" value={refund.reference} onChange={(e) => setRefund({ ...refund, reference: e.target.value })} />
            <div className="row"><button className="btn primary" disabled={busy}>Enregistrer</button><button type="button" className="btn" onClick={() => setRefund(null)}>Annuler</button></div>
          </form>
        </div>
      )}

      {isInvoice && doc.reminders.length > 0 && (
        <div className="card no-print"><header><h2>Relances</h2><span className="small muted">{doc.reminders.length} relance{doc.reminders.length > 1 ? 's' : ''}</span></header>
          <div className="table-wrap"><table><tbody>{doc.reminders.map((r: any) => (
            <tr key={r.id}><td className="small" style={{ whiteSpace: 'nowrap' }}>{dateTime(r.createdAt)}</td><td>{REMINDER_CHANNELS[r.channel]}</td>
              <td className="small">{r.note}{r.promisedOn && <> <Pill tone="warn">Paiement promis le {date(r.promisedOn)}</Pill></>}</td><td className="small muted">{r.by}</td></tr>))}</tbody></table></div>
        </div>
      )}

      {pay && (
        <div className="modal-back" onClick={() => setPay(null)}>
          <form className="modal" style={{ width: 'min(460px, 100%)' }} onClick={(e) => e.stopPropagation()} onSubmit={(e) => {
            e.preventDefault();
            const { amount, fxAmount, fxRate, fixed, ...rest } = pay;
            const sums = doc.fx ? { fxAmount: Number(fxAmount), ...(fixed ? {} : { fxRate: Number(fxRate) }) } : { amount: Number(amount) };
            run(async () => { setDoc(await api(`/company/sales/documents/${id}/payments`, { body: { ...rest, ...sums, reference: pay.reference || null, accountId: pay.accountId || null } })); setPay(null); });
          }}>
            <h2>Encaissement — {doc.number}</h2>
            <p className="small muted" style={{ margin: 0 }}>Reste à payer : <b>{v.fmt(v.doc.remaining)}</b>{doc.fx && ` (${money(doc.remaining)} au cours de la facture)`}</p>
            <Alert>{error}</Alert>
            {doc.fx
              ? <FxPaymentFields doc={doc} pay={pay} setPay={setPay} side="customer" />
              : <Field label="Montant (FCFA)" type="number" min={1} max={doc.remaining} required value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} />}
            <label className="field">Mode de paiement
              <select className="input" value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value })}>{paymentMethods(ctx?.entitlements.modules ?? []).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
            </label>
            <AccountSelect method={pay.method} value={pay.accountId ?? ''} onChange={(v) => setPay({ ...pay, accountId: v })} />
            <Field label="Date" type="date" required max={new Date().toISOString().slice(0, 10)} value={pay.paidOn} onChange={(e) => setPay({ ...pay, paidOn: e.target.value })} />
            <Field label="Référence (n° de transaction, de chèque…)" value={pay.reference} onChange={(e) => setPay({ ...pay, reference: e.target.value })} />
            <div className="row"><button className="btn primary" disabled={busy}>Enregistrer</button><button type="button" className="btn" onClick={() => setPay(null)}>Annuler</button></div>
          </form>
        </div>
      )}

      {send && (
        <div className="modal-back" onClick={() => setSend(null)}>
          <form className="modal" style={{ width: 'min(520px, 100%)' }} onClick={(e) => e.stopPropagation()} onSubmit={(e) => {
            e.preventDefault();
            run(async () => { const r = await api(`/company/sales/documents/${id}/send`, { body: { to: send.to || null, message: send.message || null } }); setDoc(r); setNotice(`${DOC_LABEL[type]} ${doc.number} envoyé${type === 'invoice' ? 'e' : ''} à ${r.sentTo}.`); setSend(null); });
          }}>
            <h2>Envoyer {DOC_LABEL[type].toLowerCase()} {doc.number}</h2>
            <p className="small muted" style={{ margin: 0 }}>Le client reçoit un e-mail avec un lien sécurisé (valable 90 jours) pour consulter et imprimer le document, sans créer de compte.</p>
            <Alert>{error}</Alert>
            <Field label="Destinataire" type="email" required value={send.to} onChange={(e) => setSend({ ...send, to: e.target.value })} placeholder="compta@client.ci" />
            <label className="field">Message personnel (facultatif)<textarea className="input" rows={3} value={send.message} onChange={(e) => setSend({ ...send, message: e.target.value })} /></label>
            <div className="row"><button className="btn primary" disabled={busy}>Envoyer</button><button type="button" className="btn" onClick={() => setSend(null)}>Annuler</button></div>
          </form>
        </div>
      )}

      {rem && (
        <div className="modal-back" onClick={() => setRem(null)}>
          <form className="modal" style={{ width: 'min(560px, 100%)' }} onClick={(e) => e.stopPropagation()} onSubmit={(e) => {
            e.preventDefault();
            run(async () => {
              setDoc(await api(`/company/sales/documents/${id}/reminders`, { body: { channel: rem.sendEmail ? 'email' : rem.channel, note: rem.note || null, promisedOn: rem.promisedOn || null,
                ...(rem.sendEmail ? { sendEmail: true, message: rem.message, to: rem.to || null } : {}) } }));
              if (rem.sendEmail) setNotice(`Relance envoyée par e-mail à ${rem.to}.`);
              setRem(null);
            });
          }}>
            <h2>Relancer {doc.customer.name}</h2>
            <p className="small muted" style={{ margin: 0 }}>Facture {doc.number} · reste à payer <b>{v.fmt(v.doc.remaining)}</b>{doc.contact.phone ? ` · ${doc.contact.phone}` : ''}{doc.contact.email ? ` · ${doc.contact.email}` : ''}</p>
            <Alert>{error}</Alert>
            <label className="field">Message (modifiable)
              <textarea className="input" rows={8} value={rem.message} onChange={(e) => setRem({ ...rem, message: e.target.value })} />
            </label>
            <label className="row small"><input type="checkbox" checked={rem.sendEmail} onChange={(e) => setRem({ ...rem, sendEmail: e.target.checked })} /> Envoyer ce message par e-mail, avec un lien vers la facture</label>
            {rem.sendEmail
              ? <Field label="Adresse e-mail du client" type="email" required value={rem.to} onChange={(e) => setRem({ ...rem, to: e.target.value })} />
              : <div><button type="button" className="btn sm" onClick={() => navigator.clipboard.writeText(rem.message).then(() => setCopied(true))}>{copied ? 'Copié ✓' : 'Copier le message (WhatsApp, SMS…)'}</button></div>}
            <div className="grid2">
              {!rem.sendEmail && <label className="field">Moyen utilisé
                <select className="input" value={rem.channel} onChange={(e) => setRem({ ...rem, channel: e.target.value })}>{Object.entries(REMINDER_CHANNELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
              </label>}
              <Field label="Paiement promis le (facultatif)" type="date" min={new Date().toISOString().slice(0, 10)} value={rem.promisedOn} onChange={(e) => setRem({ ...rem, promisedOn: e.target.value })} />
            </div>
            <Field label="Compte rendu (facultatif)" placeholder="Ex. : la comptable confirme un virement vendredi" value={rem.note} onChange={(e) => setRem({ ...rem, note: e.target.value })} />
            <div className="row"><button className="btn primary" disabled={busy}>{rem.sendEmail ? 'Envoyer la relance' : 'Enregistrer la relance'}</button><button type="button" className="btn" onClick={() => setRem(null)}>Annuler</button></div>
          </form>
        </div>
      )}
    </>
  );
}
