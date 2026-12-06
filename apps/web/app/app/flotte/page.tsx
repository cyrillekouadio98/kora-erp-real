'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { useSession } from '@/components/session';
import { Alert, Pill, useAction } from '@/components/ui';
import { CostForm, DocState, km, OdometerForm, ServiceState, useFleetOptions, VEHICLE_KINDS, VEHICLE_STATUS, VehicleForm, vehicleName } from '@/components/fleet';

/** Flotte : alertes (échéances, vidanges), chiffres clés et liste des véhicules. */
export default function FleetPage() {
  const { has, can, ctx } = useSession();
  const router = useRouter();
  const [d, setD] = useState<any>(null);
  const [showRetired, setShowRetired] = useState(false);
  const [form, setForm] = useState<'vehicle' | 'cost' | 'odometer' | null>(null);
  const [notice, setNotice] = useState('');
  const { error, run } = useAction();
  const options = useFleetOptions();
  const load = useCallback(() => run(async () => setD(await api('/company/fleet'))), []); // eslint-disable-line
  useEffect(() => { if (has('fleet')) load(); }, [load]); // eslint-disable-line
  if (!has('fleet')) return <Alert kind="info">La gestion de flotte n&apos;est pas activée pour votre entreprise. Contactez Kora ERP pour l&apos;activer.</Alert>;

  const writable = can('purchases.create') && !ctx?.readOnly;
  const vehicles = (d?.vehicles ?? []).filter((v: any) => showRetired || v.status !== 'retired');
  const retired = (d?.vehicles ?? []).filter((v: any) => v.status === 'retired').length;
  const inService = (d?.vehicles ?? []).filter((v: any) => v.status !== 'retired');
  return (
    <>
      <div className="page-head"><h1>Flotte</h1>
        {writable && <div className="row">
          {inService.length > 0 && <button className="btn" onClick={() => { setNotice(''); setForm('odometer'); }}>Relever le km</button>}
          {inService.length > 0 && <button className="btn" onClick={() => { setNotice(''); setForm('cost'); }}>+ Dépense</button>}
          <button className="btn primary" onClick={() => { setNotice(''); setForm('vehicle'); }}>+ Nouveau véhicule</button>
        </div>}
      </div>
      <Alert>{error}</Alert>
      {notice && <Alert kind="ok">{notice}</Alert>}
      {d && <>
        <div className="kpis">
          <div className="card kpi"><div className="l">Véhicules en service</div><div className="v">{d.totals.vehicles}</div>{d.totals.repair > 0 && <div className="small muted">dont {d.totals.repair} en réparation</div>}</div>
          <div className="card kpi"><div className="l">Alertes</div><div className="v" style={{ color: d.alerts.length ? 'var(--crit, #b42318)' : 'var(--ok)' }}>{d.alerts.length}</div><div className="small muted">échéances et vidanges</div></div>
          <div className="card kpi"><div className="l">Dépenses du mois</div><div className="v">{money(d.totals.monthCost)}</div><Link className="small" href="/app/flotte/depenses">Voir les dépenses</Link></div>
          <div className="card kpi"><div className="l">Dépenses de l&apos;année</div><div className="v">{money(d.totals.yearCost)}</div><Link className="small" href="/app/flotte/analyse">Voir l&apos;analyse</Link></div>
        </div>

        {d.alerts.length > 0 && <section className="card" style={{ display: 'grid', gap: 8 }}>
          <h2 style={{ margin: 0 }}>À faire</h2>
          <div className="table-wrap"><table>
            <thead><tr><th>Véhicule</th><th>Échéance</th><th>État</th></tr></thead>
            <tbody>{d.alerts.map((a: any) => (
              <tr key={`${a.vehicleId}-${a.kind}`}>
                <td><Link href={`/app/flotte/vehicules/${a.vehicleId}`}><b>{a.plate}</b></Link></td>
                <td>{a.label}</td>
                <td>{a.type === 'service'
                  ? <Pill tone={a.state === 'expired' ? 'crit' : 'warn'}>{a.remainingKm <= 0 ? `Dépassée de ${km(-a.remainingKm)}` : `Reste ${km(a.remainingKm)}`}</Pill>
                  : <Pill tone={a.state === 'expired' ? 'crit' : 'warn'}>{a.state === 'expired' ? `Expirée le ${date(a.expiresOn)}` : `Expire le ${date(a.expiresOn)}`}</Pill>}</td>
              </tr>))}</tbody>
          </table></div>
        </section>}

        <section style={{ display: 'grid', gap: 8 }}>
          <div className="row" style={{ justifyContent: 'space-between' }}><h2 style={{ margin: 0 }}>Véhicules</h2>
            {retired > 0 && <label className="small"><input type="checkbox" checked={showRetired} onChange={(e) => setShowRetired(e.target.checked)} /> Afficher les {retired} véhicule{retired > 1 ? 's' : ''} sorti{retired > 1 ? 's' : ''}</label>}</div>
          <div className="table-wrap"><table>
            <thead><tr><th>Véhicule</th><th>Conducteur</th><th>Site</th><th className="n">Compteur</th><th>Assurance</th><th>Visite technique</th><th>Prochaine vidange</th><th className="n">Dépenses du mois</th></tr></thead>
            <tbody>
              {vehicles.map((v: any) => (
                <tr key={v.id} style={{ cursor: 'pointer' }} onClick={() => router.push(`/app/flotte/vehicules/${v.id}`)}>
                  <td><Link href={`/app/flotte/vehicules/${v.id}`} onClick={(e) => e.stopPropagation()}><b>{v.plate}</b></Link>
                    <div className="small muted">{[VEHICLE_KINDS[v.kind], vehicleName(v)].filter(Boolean).join(' · ')}{v.status !== 'active' && <> <Pill tone={VEHICLE_STATUS[v.status][1]}>{VEHICLE_STATUS[v.status][0]}</Pill></>}</div></td>
                  <td>{v.driver?.name ?? <span className="muted">—</span>}</td><td>{v.site.name}</td>
                  <td className="n">{km(v.odometer)}{v.lastReading && <div className="small muted">le {date(v.lastReading.date)}</div>}</td>
                  <td><DocState d={v.documents.insurance} /></td><td><DocState d={v.documents.inspection} /></td>
                  <td><ServiceState s={v.service} /></td>
                  <td className="n">{money(v.monthCost)}</td>
                </tr>))}
              {!vehicles.length && <tr><td colSpan={8} className="muted">Aucun véhicule. {writable && 'Ajoutez votre premier véhicule pour suivre ses échéances et ses dépenses.'}</td></tr>}
            </tbody>
          </table></div>
        </section>
      </>}
      {form === 'vehicle' && options && <VehicleForm options={options} onClose={() => setForm(null)} onSaved={(id) => router.push(`/app/flotte/vehicules/${id}`)} />}
      {form === 'odometer' && <OdometerForm vehicles={inService} onClose={() => setForm(null)} onSaved={(m) => { setForm(null); setNotice(m); load(); }} />}
      {form === 'cost' && options && <CostForm vehicles={inService} options={options} onClose={() => setForm(null)} onSaved={(m) => { setForm(null); setNotice(m); load(); }} />}
    </>
  );
}
