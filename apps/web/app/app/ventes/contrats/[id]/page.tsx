'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { api } from '@/lib/api';
import { date, docStatus, money } from '@/lib/format';
import { useSession } from '@/components/session';
import { CONTRACT_STATUS, ContractForm, PERIODICITIES } from '@/components/contract-form';
import { Alert, Pill, useAction } from '@/components/ui';

/** Fiche d'un contrat : lignes, prochaine période, factures émises, et actions (modifier, suspendre, reprendre, terminer). */
export default function ContractPage() {
  const { id } = useParams<{ id: string }>();
  const { has, can, ctx } = useSession();
  const [c, setC] = useState<any>(null);
  const [editing, setEditing] = useState(false);
  const [ending, setEnding] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const { busy, error, run } = useAction();
  const load = useCallback(() => run(async () => setC(await api(`/company/contracts/${id}`))), [id]); // eslint-disable-line
  useEffect(() => { if (has('contracts')) load(); }, [load]); // eslint-disable-line

  if (!has('contracts')) return <Alert kind="info">Les contrats et abonnements ne sont pas activés pour votre entreprise.</Alert>;
  if (!c) return <Alert>{error || null}</Alert>;
  const writable = !ctx?.readOnly;
  const act = (path: string, body: object = {}, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    run(async () => { setC(await api(`/company/contracts/${id}/${path}`, { body })); setEnding(null); });
  };
  const prepare = () => run(async () => {
    const r = await api<any>(`/company/contracts/${id}/run`, { body: {} });
    setNotice(r.created ? `${r.created} facture${r.created > 1 ? 's' : ''} préparée${r.created > 1 ? 's' : ''} en brouillon.` : 'Aucune période à facturer pour le moment.');
    await load();
  });
  const due = c.nextDate && c.nextDate <= new Date().toISOString().slice(0, 10);
  const status = CONTRACT_STATUS[c.status];

  if (editing) return (
    <>
      <div className="page-head"><div><Link href="/app/ventes/contrats" className="small">← Contrats</Link><h1>Contrat {c.number}</h1></div></div>
      <ContractForm contract={c} onSaved={(x) => { setC(x); setEditing(false); }} onCancel={() => setEditing(false)} />
    </>
  );

  return (
    <>
      <div className="page-head">
        <div><Link href="/app/ventes/contrats" className="small">← Contrats</Link>
          <h1>Contrat {c.number} <Pill tone={status[1]}>{status[0]}</Pill></h1></div>
        {writable && c.status !== 'ended' && <div className="row">
          {can('sales.create') && c.status === 'active' && due && <button className="btn primary" disabled={busy} onClick={prepare}>Préparer la facture due</button>}
          {can('sales.update') && <button className="btn" onClick={() => setEditing(true)}>Modifier</button>}
          {can('sales.update') && c.status === 'active' && <button className="btn" disabled={busy} onClick={() => act('suspend', {}, 'Suspendre la facturation de ce contrat ? Aucune facture ne sera préparée tant qu’il est suspendu.')}>Suspendre</button>}
          {can('sales.update') && c.status === 'suspended' && <button className="btn primary" disabled={busy} onClick={() => act('resume', {}, 'Reprendre la facturation ? Les périodes de la suspension ne seront pas facturées.')}>Reprendre</button>}
          {can('sales.cancel') && <button className="btn danger" onClick={() => setEnding(c.endDate ?? new Date().toISOString().slice(0, 10))}>Terminer</button>}
        </div>}
      </div>
      <Alert>{error}</Alert>
      <Alert kind="ok">{notice}</Alert>
      {ending !== null && (
        <div className="card form contract-end">
          <label className="field">Dernier jour du contrat<input className="input" type="date" value={ending} onChange={(e) => setEnding(e.target.value)} /></label>
          <p className="small muted" style={{ margin: 0 }}>Les périodes qui commencent après cette date ne seront pas facturées ; la dernière facture couvre la période jusqu'à cette date.</p>
          <div className="row"><button className="btn danger" disabled={busy || !ending} onClick={() => act('end', { endDate: ending })}>Terminer le contrat</button><button className="btn" onClick={() => setEnding(null)}>Annuler</button></div>
        </div>)}

      <section className="card">
        <header><h2>{c.title}</h2><span className="small muted">{PERIODICITIES[c.periodicity]} · à échoir</span></header>
        <div className="contract-facts">
          <div><span className="small muted">Client</span><b>{c.contact.name}</b><span className="small muted">{c.contact.code}</span></div>
          <div><span className="small muted">Période du contrat</span><b>{date(c.startDate)} → {c.endDate ? date(c.endDate) : 'sans fin'}</b></div>
          <div><span className="small muted">Prochaine facture</span>{c.nextPeriod ? <><b>{date(c.nextDate)}</b><span className="small muted">pour {date(c.nextPeriod.start)} → {date(c.nextPeriod.end)}</span></> : <b>—</b>}</div>
          <div><span className="small muted">Par période</span><b>{money(c.totalTtc)} TTC</b><span className="small muted">{money(c.totalHt)} HT</span></div>
        </div>
        <div className="table-wrap"><table>
          <thead><tr><th>Désignation</th><th className="n">Qté</th><th className="n">Prix unit. HT</th><th className="n">Remise</th><th className="n">TVA</th></tr></thead>
          <tbody>{c.lines.map((l: any) => (
            <tr key={l.id}><td>{l.description}</td><td className="n">{l.quantity.toLocaleString('fr-FR')}</td><td className="n">{money(l.unitPrice)}</td><td className="n">{l.discountPct ? `${l.discountPct} %` : '—'}</td><td className="n">{l.vatRate} %</td></tr>))}</tbody>
        </table></div>
        {c.notes && <p className="small" style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{c.notes}</p>}
      </section>

      <section className="card">
        <header><h2>Factures du contrat</h2><span className="small muted">{c.invoices.length}</span></header>
        {!c.invoices.length ? <p className="small muted" style={{ margin: 0 }}>Aucune facture pour l'instant{c.status !== 'active' ? '.' : due ? ' : la première période est arrivée, sa facture sera préparée automatiquement sous peu, ou tout de suite avec « Préparer la facture due ».' : ` : la première sera préparée le ${date(c.startDate)}.`}</p>
          : <div className="table-wrap"><table>
            <thead><tr><th>Période</th><th>Facture</th><th>État</th><th className="n">Montant TTC</th></tr></thead>
            <tbody>{c.invoices.map((i: any) => { const s = docStatus('invoice', i.status); return (
              <tr key={i.id}><td>{date(i.periodStart)} → {date(i.periodEnd)}</td><td><Link href={`/app/ventes/${i.id}`}>{i.number ?? 'Brouillon'}</Link></td>
                <td><Pill tone={s[1]}>{s[0]}</Pill></td><td className="n">{money(i.totalTtc)}</td></tr>); })}</tbody>
          </table></div>}
      </section>
    </>
  );
}
