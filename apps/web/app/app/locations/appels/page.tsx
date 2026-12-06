'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { money } from '@/lib/format';
import { useSession } from '@/components/session';
import { Alert, useAction } from '@/components/ui';
import { period } from '@/components/rentals';

/** Appels de loyer : préparation des périodes commencées, puis émission des factures en brouillon. */
export default function RentCallsPage() {
  const { has, can, ctx } = useSession();
  const [rows, setRows] = useState<any[] | null>(null);
  const [due, setDue] = useState(0);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState('');
  const { busy, error, run } = useAction();
  const load = useCallback(() => run(async () => {
    const drafts = await api<any[]>('/company/rentals/drafts');
    setRows(drafts); setPicked(new Set(drafts.map((d) => d.id)));
    setDue((await api<any>('/company/rentals')).totals.dueCalls);
  }), []); // eslint-disable-line
  useEffect(() => { if (has('rentals')) load(); }, [load]); // eslint-disable-line
  if (!has('rentals')) return <Alert kind="info">La gestion locative n&apos;est pas activée pour votre entreprise.</Alert>;

  const canCreate = can('sales.create') && !ctx?.readOnly, canIssue = can('sales.validate') && !ctx?.readOnly;
  const prepare = () => run(async () => {
    const r = await api<any>('/company/rentals/run', { body: {} });
    setNotice(r.created ? `${r.created} appel${r.created > 1 ? 's' : ''} de loyer préparé${r.created > 1 ? 's' : ''} en brouillon : vérifiez-les puis émettez-les.` : 'Aucun appel de loyer à préparer pour le moment.');
    await load();
  });
  const issue = () => {
    const ids = (rows ?? []).filter((r) => picked.has(r.id)).map((r) => r.id);
    if (!ids.length || !window.confirm(`Émettre ${ids.length} appel${ids.length > 1 ? 's' : ''} de loyer ? Ils recevront leur numéro de facture définitif.`)) return;
    run(async () => {
      let ok = 0;
      for (const id of ids) { await api(`/company/sales/documents/${id}/validate`, { body: {} }); ok++; }
      setNotice(`${ok} appel${ok > 1 ? 's' : ''} de loyer émis.`); await load();
    });
  };
  const all = !!rows?.length && rows.every((r) => picked.has(r.id));
  const total = (rows ?? []).filter((r) => picked.has(r.id)).reduce((s, r) => s + r.totalTtc, 0);
  return (
    <>
      <div className="page-head"><div><h1>Appels de loyer</h1>
        <p className="small muted" style={{ margin: 0 }}>Au début de chaque période, l&apos;appel de loyer de chaque bail est préparé en facture brouillon (loyer et charges, au prorata pour un départ en cours de période), puis émis.</p></div>
        {canCreate && <button className="btn primary" disabled={busy} onClick={prepare}>Préparer les appels dus{due ? ` (${due} bail${due > 1 ? 'x' : ''})` : ''}</button>}</div>
      <Alert>{error}</Alert>
      {notice && <Alert kind="ok">{notice}</Alert>}
      {rows === null ? <p className="small muted">Chargement…</p> : rows.length === 0 ? <div className="card"><p style={{ margin: 0 }}>Aucun appel de loyer en brouillon.{due ? ' Des baux ont un appel à préparer.' : ''}</p></div> : <>
        {canIssue && <div className="row"><button className="btn primary" disabled={busy || !picked.size} onClick={issue}>Émettre la sélection ({picked.size})</button><span className="small muted">Total TTC : {money(total)}</span></div>}
        <div className="table-wrap"><table>
          <thead><tr>{canIssue && <th style={{ width: 32 }}><input type="checkbox" aria-label="Tout sélectionner" checked={all} onChange={() => setPicked(all ? new Set() : new Set(rows.map((r) => r.id)))} /></th>}
            <th>Période</th><th>Lot</th><th>Locataire</th><th>Bail</th><th className="n">Montant TTC</th><th /></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id}>
              {canIssue && <td><input type="checkbox" aria-label={`Sélectionner ${r.unit}`} checked={picked.has(r.id)} onChange={() => setPicked((p) => { const n = new Set(p); if (n.has(r.id)) n.delete(r.id); else n.add(r.id); return n; })} /></td>}
              <td>{period(r.periodStart, r.periodEnd)}</td><td>{r.unit}<div className="small muted">{r.property}</div></td><td>{r.tenant}</td>
              <td><Link href={`/app/locations/baux/${r.lease.id}`}>{r.lease.number}</Link></td><td className="n">{money(r.totalTtc)}</td>
              <td className="n"><Link className="btn sm" href={`/app/ventes/${r.id}`}>Vérifier</Link></td>
            </tr>))}</tbody>
        </table></div>
      </>}
    </>
  );
}
