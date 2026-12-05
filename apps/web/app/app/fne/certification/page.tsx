'use client';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { api } from '@/lib/api';
import { date, dateTime, money } from '@/lib/format';
import { useSession } from '@/components/session';
import { Alert, Field, Pill, useAction } from '@/components/ui';
import { FNE_PAYMENTS } from '@/components/fne';

const TYPE = { invoice: 'Facture', credit_note: 'Avoir' } as Record<string, string>;
type Result = { id: string; number: string; ok: boolean; message: string };

/**
 * FNE — Certification : factures et avoirs émis en attente, certifiés un par un ou en masse, et pièces déjà certifiées.
 * En masse, les factures passent avant les avoirs (un avoir s'appuie sur sa facture certifiée) ; chaque pièce consomme un sticker.
 */
export default function FneCertificationPage() { return <Suspense><FneCertification /></Suspense>; }

const localDay = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/** L'adresse choisit l'onglet et les filtres : ?status=certified&type=invoice&jour=aujourdhui (liens du tableau de bord). */
function FneCertification() {
  const { has, can, ctx } = useSession();
  const sp = useSearchParams();
  const [status, setStatus] = useState<'pending' | 'certified'>(sp.get('status') === 'certified' ? 'certified' : 'pending');
  const [type, setType] = useState(['invoice', 'credit_note'].includes(sp.get('type') ?? '') ? sp.get('type')! : '');
  const [today, setToday] = useState(sp.get('jour') === 'aujourdhui' && sp.get('status') === 'certified');
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<any[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [results, setResults] = useState<Result[] | null>(null);
  const { error, run } = useAction();
  const writable = can('sales.validate') && !ctx?.readOnly;
  const params = new URLSearchParams({ status, ...(type ? { type } : {}), ...(q.trim() ? { q: q.trim() } : {}), ...(today && status === 'certified' ? { from: localDay(), to: localDay() } : {}) }).toString();
  const load = useCallback(() => run(async () => { setRows(await api(`/company/fne/documents?${params}`)); setPicked(new Set()); }), [params]); // eslint-disable-line
  useEffect(() => { if (!has('fne')) return; const h = setTimeout(load, 250); return () => clearTimeout(h); }, [load]); // eslint-disable-line
  if (!has('fne')) return <Alert kind="info">La facture normalisée électronique (FNE) n&apos;est pas activée pour votre entreprise.</Alert>;

  const pending = status === 'pending';
  const selectable = pending && writable && !progress;
  const all = !!rows?.length && rows.every((r) => picked.has(r.id));
  const toggle = (id: string) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const total = (rows ?? []).filter((r) => picked.has(r.id)).reduce((s, r) => s + (r.type === 'credit_note' ? -r.totalTtc : r.totalTtc), 0);

  const certifyAll = async () => {
    const list = (rows ?? []).filter((r) => picked.has(r.id))
      .sort((a, b) => (a.type === b.type ? a.issueDate.localeCompare(b.issueDate) || String(a.number).localeCompare(String(b.number)) : a.type === 'invoice' ? -1 : 1));
    if (!list.length || !window.confirm(`Certifier ${list.length} pièce${list.length > 1 ? 's' : ''} sur la plateforme FNE ? ${list.length > 1 ? `${list.length} stickers seront consommés` : 'Un sticker sera consommé'}. Le mode de paiement déclaré est déduit des règlements enregistrés (« À terme » sinon).`)) return;
    const out: Result[] = [];
    setResults(null);
    setProgress({ done: 0, total: list.length });
    for (const d of list) {
      try {
        const r = await api(`/company/fne/documents/${d.id}/certify`, { body: {} });
        out.push({ id: d.id, number: d.number, ok: true, message: r.fne?.reference ?? 'Certifiée' });
      } catch (e) {
        out.push({ id: d.id, number: d.number, ok: false, message: (e as Error).message });
        // Clé refusée ou plateforme injoignable : inutile d'insister sur les pièces suivantes.
        if (['fne_unauthorized', 'fne_unreachable', 'fne_unavailable'].includes((e as { code?: string }).code ?? '')) { setProgress({ done: out.length, total: list.length }); break; }
      }
      setProgress({ done: out.length, total: list.length });
    }
    setProgress(null);
    setResults(out);
    load();
  };

  const ok = results?.filter((r) => r.ok).length ?? 0;
  return (
    <>
      <div className="page-head"><div><h1>Certification FNE</h1>
        <p className="small muted" style={{ margin: 0 }}>Les factures et avoirs émis dans Kora, à certifier sur la plateforme FNE de la DGI. Chaque pièce certifiée reçoit son numéro FNE et son QR code, et consomme un sticker.</p></div></div>
      <div className="seg" role="tablist" aria-label="Pièces" style={{ justifySelf: "start" }}>
        <button type="button" role="tab" aria-pressed={pending} onClick={() => { setStatus('pending'); setToday(false); setResults(null); }}>En attente</button>
        <button type="button" role="tab" aria-pressed={!pending} onClick={() => { setStatus('certified'); setResults(null); }}>Certifiées</button>
      </div>
      <Alert>{error}</Alert>
      {results && <div className={`alert ${results.every((r) => r.ok) ? 'ok' : 'warn'}`}>
        <b>{ok} pièce{ok > 1 ? 's' : ''} certifiée{ok > 1 ? 's' : ''} sur {results.length}.</b>
        {results.some((r) => !r.ok) && <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{results.filter((r) => !r.ok).map((r) => <li key={r.id}><Link href={`/app/ventes/${r.id}`}>{r.number}</Link> : {r.message}</li>)}</ul>}
      </div>}
      <div className="row">
        <div style={{ flex: 2, minWidth: 220 }}><Field label="Rechercher" type="search" placeholder={pending ? 'Numéro, client…' : 'Numéro, client, numéro FNE…'} value={q} onChange={(e) => setQ(e.target.value)} /></div>
        <label className="field" style={{ flex: 1, minWidth: 160 }}>Type
          <select className="input" value={type} onChange={(e) => setType(e.target.value)}><option value="">Factures et avoirs</option><option value="invoice">Factures</option><option value="credit_note">Avoirs</option></select></label>
        {!pending && <label className="field" style={{ flex: 1, minWidth: 160 }}>Certifiées
          <select className="input" value={today ? 'today' : ''} onChange={(e) => setToday(e.target.value === 'today')}><option value="">Toutes les dates</option><option value="today">Aujourd&apos;hui</option></select></label>}
      </div>
      {selectable && <div className="row fne-bulk">
        <button className="btn primary" disabled={!picked.size} onClick={certifyAll}>⚡ Certifier la sélection{picked.size ? ` (${picked.size})` : ''}</button>
        {picked.size > 0 && <span className="small muted">Total TTC net : {money(total)}</span>}
      </div>}
      {progress && <div className="fne-progress" role="status">Certification en cours… {progress.done} / {progress.total}
        <span className="fne-tile-bar"><span style={{ width: `${(progress.done / progress.total) * 100}%` }} /></span></div>}
      {rows === null ? <p className="small muted">Chargement…</p> : <div className="table-wrap"><table>
        <thead><tr>
          {selectable && <th style={{ width: 32 }}><input type="checkbox" aria-label="Tout sélectionner" checked={all} onChange={() => setPicked(all ? new Set() : new Set(rows.map((r) => r.id)))} /></th>}
          <th>Pièce</th><th>Client</th><th>Site</th><th>{pending ? 'Émise le' : 'Certifiée le'}</th>
          {!pending && <><th>Numéro FNE</th><th>Type</th><th>Paiement</th></>}
          <th className="n">Montant TTC</th>
        </tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              {selectable && <td><input type="checkbox" aria-label={`Sélectionner ${r.number}`} checked={picked.has(r.id)} onChange={() => toggle(r.id)} /></td>}
              <td><Link href={`/app/ventes/${r.id}`}><b>{r.number}</b></Link> <span className="small muted">{TYPE[r.type]}</span></td>
              <td>{r.customerName}</td><td>{r.siteName}</td>
              <td>{pending ? date(r.issueDate) : dateTime(r.certifiedAt)}</td>
              {!pending && <><td><code>{r.fneReference}</code>{r.environment === 'test' && <> <Pill tone="warn">Test</Pill></>}</td><td>{r.template}</td>
                <td>{r.type === 'credit_note' ? '—' : FNE_PAYMENTS[r.paymentMethod] ?? r.paymentMethod ?? '—'}</td></>}
              <td className="n">{r.type === 'credit_note' ? `− ${money(r.totalTtc)}` : money(r.totalTtc)}</td>
            </tr>
          ))}
          {!rows.length && <tr><td colSpan={9} className="muted">{q || type || (today && !pending) ? 'Aucune pièce ne correspond à ces critères.' : pending ? 'Aucune pièce en attente : toutes les factures et tous les avoirs émis sont certifiés.' : 'Aucune pièce certifiée pour le moment.'}</td></tr>}
        </tbody>
      </table></div>}
      {rows && rows.length === 500 && <p className="small muted">Seules les 500 pièces les plus récentes sont affichées : affinez la recherche.</p>}
    </>
  );
}
