'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { money } from '@/lib/format';
import { useSession } from '@/components/session';
import { ChartCard, ColumnChart, Donut, fcfa, monthLong } from '@/components/charts';
import { Alert, useAction } from '@/components/ui';
import { COST_GROUPS, COST_KINDS, km } from '@/components/fleet';

const PERIODS: [string, string, number][] = [['3', '3 mois', 3], ['6', '6 mois', 6], ['12', '12 mois', 12]];
const startOf = (months: number) => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - months + 1); return d.toISOString().slice(0, 10); };

/** Analyse de la flotte : dépenses par mois et par nature, classement des véhicules (coût au km, consommation). */
export default function FleetAnalysisPage() {
  const { has } = useSession();
  const [period, setPeriod] = useState('12');
  const [a, setA] = useState<any>(null);
  const { error, run } = useAction();
  useEffect(() => {
    if (!has('fleet')) return;
    run(async () => setA(await api(`/company/fleet/analysis?from=${startOf(PERIODS.find(([k]) => k === period)![2])}`)));
  }, [period]); // eslint-disable-line
  if (!has('fleet')) return <Alert kind="info">La gestion de flotte n&apos;est pas activée pour votre entreprise.</Alert>;

  const group = (m: any, kinds: string[]) => kinds.reduce((s, k) => s + (m[k] ?? 0), 0);
  const groups = a ? COST_GROUPS.map((g) => ({ ...g, value: a.byKind.filter((k: any) => g.kinds.includes(k.key)).reduce((s: number, k: any) => s + k.amount, 0) })).filter((g) => g.value > 0) : [];
  const fuel = a?.byKind.find((k: any) => k.key === 'fuel')?.amount ?? 0;
  const liters = (a?.vehicles ?? []).reduce((s: number, v: any) => s + v.liters, 0);
  const kms = (a?.vehicles ?? []).reduce((s: number, v: any) => s + v.km, 0);
  return (
    <>
      <div className="page-head"><h1>Analyse de la flotte</h1>
        <div className="seg" role="group" aria-label="Période">{PERIODS.map(([k, l]) => <button key={k} aria-pressed={period === k} onClick={() => setPeriod(k)}>{l}</button>)}</div></div>
      <Alert>{error}</Alert>
      {a && <>
        <div className="kpis">
          <div className="card kpi"><div className="l">Dépenses de la période</div><div className="v">{money(a.total)}</div><div className="small muted">{a.vehicles.length} véhicule{a.vehicles.length > 1 ? 's' : ''}</div></div>
          <div className="card kpi"><div className="l">Carburant</div><div className="v">{money(fuel)}</div><div className="small muted">{liters ? `${liters.toLocaleString('fr-FR')} L` : 'litres non saisis'}</div></div>
          <div className="card kpi"><div className="l">Kilomètres relevés</div><div className="v">{km(kms)}</div><div className="small muted">d&apos;après les compteurs saisis</div></div>
          <div className="card kpi"><div className="l">Coût moyen au km</div><div className="v">{kms ? money(Math.round(a.total / kms)) : '—'}</div><div className="small muted">toutes dépenses</div></div>
        </div>
        <ChartCard title="Dépenses par mois" subtitle="Montant TTC par nature de dépense"
          legend={COST_GROUPS.map((g) => ({ label: g.label, color: g.color, kind: 'box' as const }))}
          table={{ head: ['Mois', ...COST_GROUPS.map((g) => g.label), 'Total'], rows: a.months.map((m: any) => [monthLong(m.month), ...COST_GROUPS.map((g) => fcfa(group(m, g.kinds))), fcfa(m.total)]) }}>
          <ColumnChart stacked categories={a.months.map((m: any) => m.month)} series={COST_GROUPS.map((g) => ({ key: g.key, label: g.label, color: g.color, values: a.months.map((m: any) => group(m, g.kinds)) }))} />
        </ChartCard>
        {groups.length > 0 && <ChartCard title="Répartition des dépenses" subtitle="Montant TTC de la période"
          table={{ head: ['Nature', 'Montant'], rows: a.byKind.map((k: any) => [COST_KINDS[k.key] ?? k.key, fcfa(k.amount)]) }}>
          <Donut label="Par nature de dépense" items={groups.map((g) => ({ key: g.key, label: g.label, value: g.value, color: g.color }))} />
        </ChartCard>}
        <section className="card" style={{ display: 'grid', gap: 8 }}>
          <h2 style={{ margin: 0 }}>Par véhicule</h2>
          {a.vehicles.length ? <div className="table-wrap"><table>
            <thead><tr><th>Véhicule</th><th className="n">Carburant</th><th className="n">Entretien et réparations</th><th className="n">Autres</th><th className="n">Total</th><th className="n">Km relevés</th><th className="n">Coût au km</th><th className="n">L/100 km</th></tr></thead>
            <tbody>{a.vehicles.map((v: any) => {
              const f = v.byKind.fuel ?? 0, u = group(v.byKind, ['service', 'repair', 'tires']);
              return <tr key={v.id}><td><Link href={`/app/flotte/vehicules/${v.id}`}><b>{v.plate}</b></Link>{v.name && <div className="small muted">{v.name}</div>}</td>
                <td className="n">{money(f)}</td><td className="n">{money(u)}</td><td className="n">{money(v.total - f - u)}</td><td className="n"><b>{money(v.total)}</b></td>
                <td className="n">{v.km ? v.km.toLocaleString('fr-FR') : '—'}</td><td className="n">{v.costPerKm === null ? '—' : money(v.costPerKm)}</td>
                <td className="n">{v.consumption === null ? '—' : v.consumption.toLocaleString('fr-FR')}</td></tr>;
            })}</tbody>
          </table></div> : <p className="small muted" style={{ margin: 0 }}>Aucune dépense sur la période.</p>}
          <p className="small muted" style={{ margin: 0 }}>Le kilométrage et la consommation viennent des compteurs et des litres saisis avec les dépenses : saisissez-les à chaque plein pour des chiffres fiables.</p>
        </section>
      </>}
    </>
  );
}
