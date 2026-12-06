'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { useSession } from '@/components/session';
import { Alert, Field, useAction } from '@/components/ui';
import { COST_KINDS, CostForm, today, useFleetOptions } from '@/components/fleet';

const monthStart = () => `${today().slice(0, 7)}-01`;

/** Dépenses de la flotte sur une période, filtrées par véhicule et par nature. */
export default function FleetCostsPage() {
  const { has, can, ctx } = useSession();
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [vehicleId, setVehicleId] = useState('');
  const [kind, setKind] = useState('');
  const [rows, setRows] = useState<any[] | null>(null);
  const [vehicles, setVehicles] = useState<any[]>([]);
  const [form, setForm] = useState(false);
  const [notice, setNotice] = useState('');
  const { error, run } = useAction();
  const options = useFleetOptions();
  const q = new URLSearchParams({ from, ...(to ? { to } : {}), ...(vehicleId ? { vehicleId } : {}), ...(kind ? { kind } : {}) }).toString();
  const load = useCallback(() => run(async () => setRows(await api(`/company/fleet/costs?${q}`))), [q]); // eslint-disable-line
  useEffect(() => { if (has('fleet') && from) load(); }, [load]); // eslint-disable-line
  useEffect(() => { if (has('fleet')) api<any>('/company/fleet').then((d) => setVehicles(d.vehicles), () => {}); }, []); // eslint-disable-line
  if (!has('fleet')) return <Alert kind="info">La gestion de flotte n&apos;est pas activée pour votre entreprise.</Alert>;

  const writable = can('purchases.create') && !ctx?.readOnly;
  const inService = vehicles.filter((v) => v.status !== 'retired');
  const total = (rows ?? []).reduce((s, r) => s + r.amount, 0);
  const liters = (rows ?? []).reduce((s, r) => s + (r.liters ?? 0), 0);
  return (
    <>
      <div className="page-head"><h1>Dépenses de la flotte</h1>
        {writable && inService.length > 0 && <button className="btn primary" onClick={() => { setNotice(''); setForm(true); }}>+ Dépense</button>}</div>
      <Alert>{error}</Alert>
      {notice && <Alert kind="ok">{notice}</Alert>}
      <div className="row">
        <div style={{ minWidth: 150 }}><Field label="Du" type="date" required value={from} onChange={(e) => setFrom(e.target.value)} /></div>
        <div style={{ minWidth: 150 }}><Field label="Au" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
        <label className="field" style={{ flex: 1, minWidth: 160 }}>Véhicule<select className="input" value={vehicleId} onChange={(e) => setVehicleId(e.target.value)}>
          <option value="">Tous les véhicules</option>{vehicles.map((v) => <option key={v.id} value={v.id}>{v.plate}</option>)}</select></label>
        <label className="field" style={{ flex: 1, minWidth: 160 }}>Nature<select className="input" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">Toutes</option>{Object.entries(COST_KINDS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
      </div>
      {rows && <p className="small" style={{ margin: 0 }}><b>{rows.length} dépense{rows.length > 1 ? 's' : ''} · {money(total)}</b>{liters > 0 && <> · {liters.toLocaleString('fr-FR')} L de carburant</>}</p>}
      {rows === null ? <p className="small muted">Chargement…</p> : <div className="table-wrap"><table>
        <thead><tr><th>Date</th><th>Véhicule</th><th>Nature</th><th>Description</th><th className="n">Litres</th><th className="n">Compteur</th><th>Payée depuis</th><th className="n">Montant</th></tr></thead>
        <tbody>
          {rows.map((c) => (
            <tr key={c.id}><td>{date(c.date)}</td><td><Link href={`/app/flotte/vehicules/${c.vehicleId}`}><b>{c.plate}</b></Link></td><td>{COST_KINDS[c.kind]}</td>
              <td>{c.label}{c.supplier && <div className="small muted">{c.supplier}</div>}</td>
              <td className="n">{c.liters ? c.liters.toLocaleString('fr-FR') : ''}</td><td className="n">{c.odometer !== null ? c.odometer.toLocaleString('fr-FR') : ''}</td>
              <td>{c.paidFrom ?? <span className="small muted">hors trésorerie</span>}</td><td className="n">{money(c.amount)}</td></tr>))}
          {!rows.length && <tr><td colSpan={8} className="muted">Aucune dépense sur cette période.</td></tr>}
        </tbody>
      </table></div>}
      {form && options && <CostForm vehicles={inService} vehicleId={undefined} options={options} onClose={() => setForm(false)} onSaved={(m) => { setForm(false); setNotice(m); load(); }} />}
    </>
  );
}
