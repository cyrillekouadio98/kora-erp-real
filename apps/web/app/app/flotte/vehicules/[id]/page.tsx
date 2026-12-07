'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { useSession } from '@/components/session';
import { Alert, Pill, useAction } from '@/components/ui';
import { COST_KINDS, CostForm, DOC_KINDS, DocState, DocumentForm, FUELS, km, OdometerForm, ServiceState, useFleetOptions, VEHICLE_KINDS, VEHICLE_STATUS, VehicleForm, vehicleName } from '@/components/fleet';

/** Fiche véhicule : identité, échéances en cours et historique, dépenses, coût au km et consommation sur 12 mois. */
export default function VehiclePage() {
  const { id } = useParams<{ id: string }>();
  const { has, can, ctx } = useSession();
  const router = useRouter();
  const [v, setV] = useState<any>(null);
  const [form, setForm] = useState<null | { type: 'edit' } | { type: 'doc'; kind?: string } | { type: 'cost' } | { type: 'odometer' }>(null);
  const [history, setHistory] = useState(false);
  const [notice, setNotice] = useState('');
  const { busy, error, run } = useAction();
  const options = useFleetOptions();
  const load = useCallback(() => run(async () => setV(await api(`/company/fleet/vehicles/${id}`))), [id]); // eslint-disable-line
  useEffect(() => { if (has('fleet')) load(); }, [load]); // eslint-disable-line
  if (!has('fleet')) return <Alert kind="info">La gestion de flotte n&apos;est pas activée pour votre entreprise.</Alert>;
  if (!v) return <><Alert>{error}</Alert>{!error && <p className="small muted">Chargement…</p>}</>;

  const writable = can('purchases.create') && !ctx?.readOnly;
  const done = (msg: string) => { setForm(null); setNotice(msg); load(); };
  const removeCost = (c: any) => { if (window.confirm(`Retirer la dépense « ${c.label} » du ${date(c.date)} ?`)) run(async () => { await api(`/company/fleet/costs/${c.id}`, { method: 'DELETE' }); done('Dépense retirée.'); }); };
  const deletable = can('purchases.cancel') && !ctx?.readOnly;
  const removeVehicle = () => {
    const parts = [v.costs.length && `${v.costs.length} dépense${v.costs.length > 1 ? 's' : ''}`, v.documentsHistory.length && `${v.documentsHistory.length} échéance${v.documentsHistory.length > 1 ? 's' : ''}`,
      v.readings.length && `${v.readings.length} relevé${v.readings.length > 1 ? 's' : ''} de compteur`].filter(Boolean);
    if (!window.confirm(`Supprimer définitivement le véhicule ${v.plate} ?${parts.length ? ` Seront supprimés avec lui : ${parts.join(', ')}.` : ''}\n\nUn véhicule vendu ou réformé se sort plutôt de la flotte (Modifier → État), pour garder son historique.`)) return;
    run(async () => { await api(`/company/fleet/vehicles/${v.id}`, { method: 'DELETE' }); router.push('/app/flotte'); });
  };
  const removeReading = (r: any) => { if (window.confirm(`Retirer le relevé de ${km(r.odometer)} du ${date(r.date)} ?`)) run(async () => { await api(`/company/fleet/odometer/${r.id}`, { method: 'DELETE' }); done('Relevé retiré.'); }); };
  const removeDoc = (d: any) => { if (window.confirm(`Supprimer l'échéance « ${d.label} » (expire le ${date(d.expiresOn)}) ?`)) run(async () => { await api(`/company/fleet/documents/${d.id}`, { method: 'DELETE' }); done('Échéance supprimée.'); }); };
  const docs = history ? v.documentsHistory : v.documentsHistory.filter((d: any) => d.current);
  const s = v.stats;
  return (
    <>
      <div className="page-head"><div>
        <div className="small"><Link href="/app/flotte">← Flotte</Link></div>
        <h1 style={{ marginBottom: 0 }}>{v.plate} {v.status !== 'active' && <Pill tone={VEHICLE_STATUS[v.status][1]}>{VEHICLE_STATUS[v.status][0]}</Pill>}</h1>
        <p className="muted" style={{ margin: 0 }}>{[VEHICLE_KINDS[v.kind], vehicleName(v), v.year, FUELS[v.fuel]].filter(Boolean).join(' · ')} — {v.site.name}{v.driver && <> — conducteur : <b>{v.driver.name}</b></>}</p>
      </div>
        {writable && <div className="row">
          {v.status !== 'retired' && <button className="btn primary" onClick={() => { setNotice(''); setForm({ type: 'odometer' }); }}>Relever le km</button>}
          {v.status !== 'retired' && <button className="btn" onClick={() => { setNotice(''); setForm({ type: 'cost' }); }}>+ Dépense</button>}
          <button className="btn" onClick={() => { setNotice(''); setForm({ type: 'doc' }); }}>+ Échéance</button>
          <button className="btn" onClick={() => { setNotice(''); setForm({ type: 'edit' }); }}>Modifier</button>
          {deletable && <button className="btn danger" disabled={busy} onClick={removeVehicle}>Supprimer</button>}
        </div>}
      </div>
      <Alert>{error}</Alert>
      {notice && <Alert kind="ok">{notice}</Alert>}
      {v.notes && <p className="small" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{v.notes}</p>}

      <div className="kpis">
        <div className="card kpi"><div className="l">Compteur</div><div className="v">{km(v.odometer)}</div><div className="small muted">{v.lastReading ? `relevé le ${date(v.lastReading.date)}` : 'kilométrage à la mise en flotte'}</div></div>
        <div className="card kpi"><div className="l">Prochaine vidange</div>
          {v.service ? <><div className="v" style={{ color: v.service.state === 'expired' ? '#b42318' : v.service.state === 'soon' ? 'var(--warn, #b54708)' : undefined }}>
            {v.service.remainingKm > 0 ? km(v.service.remainingKm) : `+ ${km(-v.service.remainingKm)}`}</div>
            <div className="small muted">{v.service.remainingKm > 0 ? 'restants' : 'de dépassement'} · à {km(v.service.dueKm)} (tous les {km(v.serviceIntervalKm)})</div></>
            : <><div className="v">—</div><div className="small muted">aucun intervalle de vidange</div></>}</div>
        <div className="card kpi"><div className="l">Dépenses sur 12 mois</div><div className="v">{money(s.total)}</div><div className="small muted">{s.km ? `${km(s.km)} parcourus` : 'kilométrage non relevé'}</div></div>
        <div className="card kpi"><div className="l">Coût au kilomètre</div><div className="v">{s.costPerKm === null ? '—' : money(s.costPerKm)}</div><div className="small muted">toutes dépenses</div></div>
        <div className="card kpi"><div className="l">Consommation</div><div className="v">{s.consumption === null ? '—' : `${s.consumption.toLocaleString('fr-FR')} L/100`}</div><div className="small muted">{s.liters ? `${s.liters.toLocaleString('fr-FR')} L sur 12 mois` : 'compteur et litres à chaque plein'}</div></div>
      </div>

      <section className="card" style={{ display: 'grid', gap: 8 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}><h2 style={{ margin: 0 }}>Échéances</h2>
          {v.documentsHistory.length > Object.keys(v.documents).length && <label className="small"><input type="checkbox" checked={history} onChange={(e) => setHistory(e.target.checked)} /> Historique complet</label>}</div>
        {docs.length ? <div className="table-wrap"><table>
          <thead><tr><th>Nature</th><th>Référence</th><th>Valable du</th><th>Expire le</th><th /></tr></thead>
          <tbody>{docs.map((d: any) => (
            <tr key={d.id} className={d.current ? undefined : 'muted'}>
              <td>{d.label ?? DOC_KINDS[d.kind]}{!d.current && <span className="small"> (remplacée)</span>}</td><td>{d.reference ?? '—'}</td><td>{date(d.startDate)}</td>
              <td>{d.current ? <DocState d={d} /> : date(d.expiresOn)}</td>
              <td className="n">{writable && <div className="row" style={{ justifyContent: 'flex-end', gap: 6, flexWrap: 'nowrap' }}>
                {d.current && <button className="btn sm" onClick={() => setForm({ type: 'doc', kind: d.kind })}>Renouveler</button>}
                <button className="btn sm danger" disabled={busy} onClick={() => removeDoc(d)}>Supprimer</button></div>}</td>
            </tr>))}</tbody>
        </table></div> : <p className="small muted" style={{ margin: 0 }}>Aucune échéance enregistrée : ajoutez l&apos;assurance, la visite technique, la vignette… pour être alerté avant leur expiration.</p>}
      </section>

      <section className="card" style={{ display: 'grid', gap: 8 }}>
        <h2 style={{ margin: 0 }}>Relevés du compteur</h2>
        {v.readings.length ? <div className="table-wrap"><table>
          <thead><tr><th>Date</th><th className="n">Kilométrage</th><th>Note</th><th /></tr></thead>
          <tbody>{v.readings.map((r: any) => (
            <tr key={r.id}><td>{date(r.date)}</td><td className="n">{km(r.odometer)}</td><td>{r.note ?? ''}</td>
              <td className="n">{writable && <button className="btn sm danger" disabled={busy} onClick={() => removeReading(r)}>Retirer</button>}</td></tr>))}</tbody>
        </table></div> : <p className="small muted" style={{ margin: 0 }}>Aucun relevé. Relevez le compteur régulièrement (ou saisissez-le à chaque plein) pour suivre le kilométrage et la prochaine vidange.</p>}
      </section>

      <section className="card" style={{ display: 'grid', gap: 8 }}>
        <h2 style={{ margin: 0 }}>Dépenses</h2>
        {v.costs.length ? <div className="table-wrap"><table>
          <thead><tr><th>Date</th><th>Nature</th><th>Description</th><th className="n">Litres</th><th className="n">Compteur</th><th>Payée depuis</th><th className="n">Montant</th><th /></tr></thead>
          <tbody>{v.costs.map((c: any) => (
            <tr key={c.id}><td>{date(c.date)}</td><td>{COST_KINDS[c.kind]}</td><td>{c.label}{c.supplier && <div className="small muted">{c.supplier}</div>}</td>
              <td className="n">{c.liters ? c.liters.toLocaleString('fr-FR') : ''}</td><td className="n">{c.odometer !== null ? c.odometer.toLocaleString('fr-FR') : ''}</td>
              <td>{c.paidFrom ?? <span className="small muted">hors trésorerie</span>}</td><td className="n">{money(c.amount)}</td>
              <td className="n">{writable && !c.movementId && <button className="btn sm danger" disabled={busy} onClick={() => removeCost(c)}>Retirer</button>}</td></tr>))}</tbody>
        </table></div> : <p className="small muted" style={{ margin: 0 }}>Aucune dépense enregistrée pour ce véhicule.</p>}
      </section>

      {form?.type === 'edit' && options && <VehicleForm vehicle={v} options={options} onClose={() => setForm(null)} onSaved={() => done('Véhicule mis à jour.')} />}
      {form?.type === 'doc' && <DocumentForm vehicle={v} kind={form.kind} onClose={() => setForm(null)} onSaved={() => done('Échéance enregistrée.')} />}
      {form?.type === 'odometer' && <OdometerForm vehicles={[v]} vehicleId={v.id} onClose={() => setForm(null)} onSaved={done} />}
      {form?.type === 'cost' && options && <CostForm vehicles={[v]} vehicleId={v.id} options={options} onClose={() => setForm(null)} onSaved={done} />}
    </>
  );
}
