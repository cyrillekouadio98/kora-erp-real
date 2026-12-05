'use client';
import { Fragment, useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { useSession } from '@/components/session';
import { Alert, Pill, useAction } from '@/components/ui';

const short = (d: string, view: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('fr-FR', view === 'weeks' ? { day: 'numeric', month: 'short', timeZone: 'UTC' } : { month: 'short', year: '2-digit', timeZone: 'UTC' });
const periodLabel = (p: any, i: number, view: string) => (view === 'weeks' ? (i === 0 ? 'Cette semaine' : `Sem. du ${short(p.from, view)}`) : i === 0 ? 'Ce mois-ci' : short(p.from, view));

/**
 * Trésorerie prévisionnelle : solde d'aujourd'hui, puis factures clients à encaisser et factures fournisseurs à payer
 * à leur échéance, par semaine (13 semaines) ou par mois (12 mois). Un clic sur une période liste ses factures.
 */
export default function CashForecastPage() {
  const { has } = useSession();
  const [view, setView] = useState<'weeks' | 'months'>('weeks');
  const [late, setLate] = useState<'include' | 'exclude'>('include');
  const [data, setData] = useState<any>(null);
  const [open, setOpen] = useState<number | null>(null);
  const { error, run } = useAction();
  useEffect(() => { if (has('cash_forecast')) run(async () => { setData(await api(`/company/treasury/forecast?view=${view}&late=${late}`)); setOpen(null); }); }, [view, late]); // eslint-disable-line

  if (!has('cash_forecast')) return <Alert kind="info">La trésorerie prévisionnelle n'est pas activée pour votre entreprise.</Alert>;
  const totalIn = data ? data.periods.reduce((s: number, p: any) => s + p.in, 0) : 0;
  const totalOut = data ? data.periods.reduce((s: number, p: any) => s + p.out, 0) : 0;
  const lateCount = data ? data.items.filter((x: any) => x.late).length : 0;

  return (
    <>
      <div className="page-head">
        <div><h1>Trésorerie prévisionnelle</h1>
          <p className="small muted" style={{ margin: 0 }}>Soldes du jour, puis factures clients à encaisser et factures fournisseurs à payer à leur échéance.</p></div>
        <div className="row">
          <div className="seg" role="group" aria-label="Période">
            <button aria-pressed={view === 'weeks'} onClick={() => setView('weeks')}>13 semaines</button>
            <button aria-pressed={view === 'months'} onClick={() => setView('months')}>12 mois</button>
          </div>
        </div>
      </div>
      <Alert>{error}</Alert>
      {!data ? <div className="muted small">Chargement…</div> : <>
        <div className="kpis">
          <div className="card kpi"><div className="l">Trésorerie aujourd'hui</div><div className={`v${data.opening < 0 ? ' neg' : ''}`}>{money(data.opening)}</div>
            <div className="small muted">{data.accounts.length} compte(s)</div></div>
          <div className="card kpi"><div className="l">À encaisser</div><div className={`v${totalIn ? ' pos' : ''}`}>{totalIn ? '+ ' : ''}{money(totalIn)}</div><div className="small muted">Factures clients</div></div>
          <div className="card kpi"><div className="l">À payer</div><div className={`v${totalOut ? ' neg' : ''}`}>{totalOut ? '− ' : ''}{money(totalOut)}</div><div className="small muted">Factures fournisseurs</div></div>
          <div className="card kpi"><div className="l">Solde fin {view === 'weeks' ? 'de la 13ᵉ semaine' : 'du 12ᵉ mois'}</div>
            <div className={`v${data.periods[data.periods.length - 1].closing < 0 ? ' neg' : ''}`}>{money(data.periods[data.periods.length - 1].closing)}</div>
            {data.lowest && <div className="small muted">Point bas : {money(data.lowest.closing)} ({periodLabel(data.periods.find((p: any) => p.from === data.lowest.from), data.periods.findIndex((p: any) => p.from === data.lowest.from), view).toLowerCase()})</div>}</div>
        </div>
        {data.firstNegative && <Alert kind="warn">Le solde prévu devient négatif {view === 'weeks' ? 'la semaine du' : 'en'} {view === 'weeks' ? date(data.firstNegative) : short(data.firstNegative, view)} : relancez les clients ou décalez des paiements.</Alert>}

        <section className="card">
          <header><h2>Solde prévu</h2>
            <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={late === 'include'} onChange={(e) => setLate(e.target.checked ? 'include' : 'exclude')} />
              Compter les factures en retard {view === 'weeks' ? 'cette semaine' : 'ce mois-ci'}</label></header>
          <ForecastChart data={data} view={view} open={open} onPick={(i) => setOpen(open === i ? null : i)} />
          <div className="chart-legend small muted"><span className="lg in" />Encaissements <span className="lg out" />Décaissements <span className="lg bal" />Solde en fin de période</div>
        </section>

        <section className="card">
          <header><h2>Détail par {view === 'weeks' ? 'semaine' : 'mois'}</h2><span className="small muted">Cliquez sur une ligne pour voir ses factures</span></header>
          <div className="table-wrap"><table className="forecast-table">
            <thead><tr><th>Période</th><th className="n">Encaissements</th><th className="n">Décaissements</th><th className="n">Variation</th><th className="n">Solde fin</th></tr></thead>
            <tbody>
              <tr className="muted"><td>Solde d'aujourd'hui ({date(data.date)})</td><td /><td /><td /><td className="n"><b>{money(data.opening)}</b></td></tr>
              {data.periods.map((p: any, i: number) => {
                const items = data.items.filter((x: any) => x.period === i);
                return <Fragment key={p.from}>
                  <tr className={`clickable${open === i ? ' open' : ''}`} onClick={() => setOpen(open === i ? null : i)}>
                    <td>{periodLabel(p, i, view)} <span className="small muted">{date(p.from)} – {date(p.to)}</span>
                      {(p.lateIn > 0 || p.lateOut > 0) && <> <Pill tone="warn">dont retards</Pill></>}</td>
                    <td className="n pos">{p.in ? `+ ${money(p.in)}` : '—'}</td><td className="n neg">{p.out ? `− ${money(p.out)}` : '—'}</td>
                    <td className={`n${p.net < 0 ? ' neg' : ''}`}>{p.net ? money(p.net) : '—'}</td><td className={`n${p.closing < 0 ? ' neg' : ''}`}><b>{money(p.closing)}</b></td>
                  </tr>
                  {open === i && <tr className="forecast-items"><td colSpan={5}>
                    {!items.length ? <span className="small muted">Aucune facture attendue sur cette période.</span> : <table><tbody>{items.map((x: any) => (
                      <tr key={x.id}><td><Link href={`/app/${x.side === 'in' ? 'ventes' : 'achats'}/${x.id}`}>{x.number ?? 'Brouillon'}</Link></td><td>{x.contact}</td>
                        <td>{x.late ? <Pill tone="crit">Échue le {date(x.dueDate)}</Pill> : date(x.dueDate)}</td>
                        <td className={`n ${x.side === 'in' ? 'pos' : 'neg'}`}>{x.side === 'in' ? '+' : '−'} {money(x.amount)}</td></tr>))}</tbody></table>}
                  </td></tr>}
                </Fragment>;
              })}
            </tbody>
          </table></div>
          {(data.beyond.in > 0 || data.beyond.out > 0) && <p className="small muted">Au-delà de {view === 'weeks' ? '13 semaines' : '12 mois'} : {money(data.beyond.in)} à encaisser, {money(data.beyond.out)} à payer.</p>}
          {late === 'exclude' && (data.excludedLate.in > 0 || data.excludedLate.out > 0) && <p className="small muted">Retards non comptés : {money(data.excludedLate.in)} à encaisser, {money(data.excludedLate.out)} à payer.</p>}
          {late === 'include' && lateCount > 0 && <p className="small muted">{lateCount} facture(s) en retard comptée(s) {view === 'weeks' ? 'cette semaine' : 'ce mois-ci'} : décochez l'option ci-dessus pour une prévision prudente.</p>}
          <p className="small muted" style={{ marginBottom: 0 }}>Seules les factures validées sont prévues : brouillons, commandes, salaires et taxes n'y figurent pas.</p>
        </section>
      </>}
    </>
  );
}

/** Barres d'encaissements (au-dessus de zéro) et de décaissements (au-dessous), courbe du solde en fin de période. */
function ForecastChart({ data, view, open, onPick }: { data: any; view: string; open: number | null; onPick: (i: number) => void }) {
  const ps = data.periods;
  const W = 760, H = 240, padL = 8, padR = 8, padT = 12, padB = 26;
  const vals = [0, data.opening, ...ps.flatMap((p: any) => [p.in, -p.out, p.closing])];
  const lo = Math.min(...vals), hi = Math.max(...vals, 1);
  const y = (v: number) => padT + (H - padT - padB) * (1 - (v - lo) / (hi - lo || 1));
  const slot = (W - padL - padR) / ps.length;
  const cx = (i: number) => padL + slot * (i + 0.5);
  const bw = Math.min(26, slot * 0.32);
  const line = [`${padL},${y(data.opening)}`, ...ps.map((p: any, i: number) => `${cx(i)},${y(p.closing)}`)].join(' ');
  return (
    <svg className="forecast-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Solde prévu de ${money(data.opening)} à ${money(ps[ps.length - 1].closing)}`}>
      <line className="zero" x1={padL} x2={W - padR} y1={y(0)} y2={y(0)} />
      {ps.map((p: any, i: number) => (
        <g key={p.from} className={`slot${open === i ? ' open' : ''}`} onClick={() => onPick(i)}>
          <rect className="hit" x={cx(i) - slot / 2} y={0} width={slot} height={H} />
          {p.in > 0 && <rect className="in" x={cx(i) - bw - 1} y={y(p.in)} width={bw} height={Math.max(1, y(0) - y(p.in))} rx={2}><title>{`Encaissements : ${money(p.in)}`}</title></rect>}
          {p.out > 0 && <rect className="out" x={cx(i) + 1} y={y(0)} width={bw} height={Math.max(1, y(-p.out) - y(0))} rx={2}><title>{`Décaissements : ${money(p.out)}`}</title></rect>}
          <text x={cx(i)} y={H - 8} textAnchor="middle">{short(p.from, view)}</text>
        </g>
      ))}
      <polyline className="bal" points={line} />
      {ps.map((p: any, i: number) => <circle key={p.from} className={`bal${p.closing < 0 ? ' neg' : ''}`} cx={cx(i)} cy={y(p.closing)} r={3.5}><title>{`Solde fin : ${money(p.closing)}`}</title></circle>)}
    </svg>
  );
}
