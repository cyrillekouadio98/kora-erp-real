'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { money } from '@/lib/format';
import { qty } from '@/components/pos';
import { Alert, useAction } from '@/components/ui';

const BY = { day: 'Par jour', product: 'Par article', cashier: 'Par caissier', method: 'Par moyen de paiement' } as const;
type By = keyof typeof BY;
const iso = (d: Date) => d.toISOString().slice(0, 10);

/** Rapports du point de vente : ventes nettes (retours déduits) par jour, article, caissier ou moyen de paiement. */
export default function PosReports() {
  const now = new Date();
  const [from, setFrom] = useState(iso(new Date(now.getFullYear(), now.getMonth(), 1)));
  const [to, setTo] = useState(iso(now));
  const [by, setBy] = useState<By>('day');
  const [configId, setConfigId] = useState('');
  const [configs, setConfigs] = useState<any[]>([]);
  const [r, setR] = useState<any>(null);
  const { error, run } = useAction();

  useEffect(() => { api<any[]>('/company/pos/configs?archived=true').then(setConfigs, () => {}); }, []);
  const load = useCallback(() => run(async () => setR(await api(`/company/pos/reports/sales?${new URLSearchParams({ from, to, by, ...(configId ? { configId } : {}) })}`))), [from, to, by, configId]); // eslint-disable-line
  useEffect(() => { if (from && to && from <= to) load(); }, [load]); // eslint-disable-line

  return (
    <>
      <div className="page-head"><h1>Rapports de caisse</h1>
        <div className="row">
          <input className="input" style={{ width: 160 }} type="date" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="Du" />
          <input className="input" style={{ width: 160 }} type="date" value={to} onChange={(e) => setTo(e.target.value)} aria-label="Au" />
          <select className="input" style={{ width: 190 }} value={configId} onChange={(e) => setConfigId(e.target.value)} aria-label="Caisse"><option value="">Toutes les caisses</option>{configs.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
          <button className="btn no-print" onClick={() => window.print()}>Imprimer</button>
        </div>
      </div>
      <div className="seg no-print" role="group" aria-label="Regroupement">{(Object.keys(BY) as By[]).map((k) => <button key={k} aria-pressed={by === k} onClick={() => setBy(k)}>{BY[k]}</button>)}</div>
      <Alert>{error}</Alert>
      <p className="small muted" style={{ margin: 0 }}>Ventes nettes des retours, toutes sessions confondues (ouvertes comprises). Le rapport Z de chaque session, avec l’écart de caisse, est dans Sessions.</p>
      {r && (() => { const view: By = r.by; const detailed = view !== 'method'; return <div className="table-wrap"><table>
        <thead><tr><th>{view === 'day' ? 'Jour' : view === 'product' ? 'Article' : view === 'cashier' ? 'Caissier' : 'Moyen'}</th><th className="n">Tickets</th>{view === 'product' && <th className="n">Quantité</th>}
          {detailed && <><th className="n">Remises</th><th className="n">HT</th><th className="n">TVA</th></>}<th className="n">TTC</th></tr></thead>
        <tbody>
          {r.rows.map((x: any) => <tr key={x.key}><td>{view === 'day' ? new Date(x.label).toLocaleDateString('fr-FR', { weekday: 'short', day: '2-digit', month: 'short' }) : x.label}</td><td className="n">{x.tickets}</td>
            {view === 'product' && <td className="n">{qty(x.quantity ?? 0)}</td>}
            {detailed && <><td className="n">{money(x.discount)}</td><td className="n">{money(x.ht)}</td><td className="n">{money(x.vat)}</td></>}<td className="n"><b>{money(x.ttc)}</b></td></tr>)}
          {!r.rows.length && <tr><td colSpan={7} className="muted" style={{ textAlign: 'center', padding: 28 }}>Aucune vente sur la période.</td></tr>}
        </tbody>
        {r.rows.length > 0 && <tfoot><tr><td><b>Total</b></td><td className="n">{view === 'product' ? '' : r.total.tickets}</td>{view === 'product' && <td />}
          {detailed && <><td /><td className="n">{money(r.total.ht)}</td><td className="n">{money(r.total.vat)}</td></>}<td className="n"><b>{money(r.total.ttc)}</b></td></tr></tfoot>}
      </table></div>; })()}
    </>
  );
}
