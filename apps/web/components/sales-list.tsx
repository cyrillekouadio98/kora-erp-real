'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { date, docStatus, DocType, fxMoney, money } from '@/lib/format';
import { useSession } from '@/components/session';
import { ImportButton } from '@/components/import';
import { SALES_IMPORT } from '@/components/import-configs';
import { Alert, Field, Pill, useAction } from '@/components/ui';

const STATUSES = {
  quote: ['draft', 'sent', 'accepted', 'refused', 'ordered', 'invoiced'],
  order: ['draft', 'confirmed', 'invoiced', 'cancelled'],
  invoice: ['draft', 'issued', 'partially_paid', 'paid', 'credited'],
  credit_note: ['draft', 'issued'],
};
const TITLES = { quote: 'Devis', order: 'Bons de commande clients', invoice: 'Factures', credit_note: 'Avoirs' };
const NEW_LABEL = { quote: 'Nouveau devis', order: 'Nouveau bon de commande', invoice: 'Nouvelle facture', credit_note: '' };
const EMPTY_TEXT = { quote: 'Aucun devis pour l’instant.', order: 'Aucun bon de commande pour l’instant : transformez un devis accepté (bouton « Transformer en bon de commande »).', invoice: 'Aucune facture pour l’instant.', credit_note: 'Aucun avoir pour l’instant.' };

/** Liste des devis ou des factures, avec recherche et filtre par statut. */
export function SalesList({ type }: { type: DocType }) {
  const { can, ctx } = useSession();
  // Plusieurs sites affichés ensemble : le site de chaque document est rappelé.
  const siteOf = (id?: string) => (!ctx?.siteId && (ctx?.sites.length ?? 0) > 1 ? ctx!.sites.find((x) => x.id === id)?.name ?? '' : '');
  const [rows, setRows] = useState<any[] | null>(null);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const { error, run } = useAction();
  const params = new URLSearchParams({ type, ...(q.trim() ? { q: q.trim() } : {}), ...(status ? { status } : {}) }).toString();
  const load = useCallback(() => run(async () => setRows(await api(`/company/sales/documents?${params}`))), [params]); // eslint-disable-line
  useEffect(() => { const h = setTimeout(load, 250); return () => clearTimeout(h); }, [load]);
  const isInvoice = type === 'invoice';
  const isCredit = type === 'credit_note';
  const isOrder = type === 'order';

  return (
    <>
      <div className="page-head">
        <h1>{TITLES[type]}</h1>
        <div className="row">
          {can('sales.export') && <a className="btn" href={`/api/company/sales/documents/export?type=${type}`}>Exporter (CSV)</a>}
          {isInvoice && can('sales.create') && !ctx?.readOnly && <ImportButton config={SALES_IMPORT} onDone={load} />}
          {can('sales.create') && !ctx?.readOnly && !isCredit && <Link className="btn primary" href={`/app/ventes/nouveau?type=${type}`}>{NEW_LABEL[type]}</Link>}
        </div>
      </div>
      <Alert>{error}</Alert>
      {isCredit && <p className="small muted" style={{ margin: 0 }}>Un avoir s'établit depuis la facture à corriger ou annuler (bouton « Établir un avoir »).</p>}
      <div className="row">
        <div style={{ flex: 2, minWidth: 220 }}><Field label="Rechercher" type="search" placeholder="Numéro, client…" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        <label className="field" style={{ flex: 1, minWidth: 150 }}>Statut
          <select className="input" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">Tous</option>{STATUSES[type].map((s) => <option key={s} value={s}>{docStatus(type, s)[0]}</option>)}
          </select>
        </label>
      </div>
      <div className="table-wrap"><table>
        <thead><tr><th>Numéro</th><th>Client et articles</th><th>Date et heure</th>{isOrder && <th>Réf. client</th>}{!isCredit && <th>{isInvoice ? 'Échéance' : isOrder ? 'Livraison prévue' : 'Valable jusqu’au'}</th>}<th>Statut</th><th className="n">Total TTC</th>{isInvoice && <th className="n">Reste à payer</th>}</tr></thead>
        <tbody>
          {rows?.map((d) => (
            <tr key={d.id}>
              <td style={{ whiteSpace: 'nowrap' }}><Link href={`/app/ventes/${d.id}`}>{d.number ?? 'Brouillon'}</Link></td>
              <td style={{ minWidth: 220 }}><b>{d.contactName}</b><div className="small muted">{d.contactCode}{siteOf(d.siteId) && <> <span className="site-tag">{siteOf(d.siteId)}</span></>}</div>
                {d.items && <div className="small" title={d.items} style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}><span className="muted">{isCredit ? 'Articles : ' : 'Vendu : '}</span>{d.items}</div>}</td>
              <td style={{ whiteSpace: 'nowrap' }}>{date(d.issueDate)}<div className="small muted" title={d.validatedAt ? 'Heure de validation' : 'Heure de création'}>{new Date(d.validatedAt ?? d.createdAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}</div></td>
              {isOrder && <td className="small">{d.customerRef ?? '—'}</td>}
              {!isCredit && <td style={{ whiteSpace: 'nowrap' }}>{date(isInvoice ? d.dueDate : isOrder ? d.deliveryDate : d.validUntil)}{d.overdue && <> <Pill tone="crit">En retard</Pill></>}</td>}
              <td><Pill tone={docStatus(type, d.status)[1]}>{docStatus(type, d.status)[0]}</Pill></td>
              <td className="n" style={{ whiteSpace: 'nowrap' }}>{money(d.totalTtc)}{d.fxTotalTtc !== null && d.fxTotalTtc !== undefined && <div className="small muted">{fxMoney(d.fxTotalTtc, d.currency)}</div>}</td>
              {isInvoice && <td className="n" style={{ whiteSpace: 'nowrap' }}>{d.status === 'draft' ? '—' : money(d.remaining)}</td>}
            </tr>
          ))}
          {rows && !rows.length && <tr><td colSpan={8} className="muted" style={{ textAlign: 'center', padding: 28 }}>
            {q || status ? 'Aucun document ne correspond à ces critères.' : EMPTY_TEXT[type]}
          </td></tr>}
        </tbody>
      </table></div>
    </>
  );
}
