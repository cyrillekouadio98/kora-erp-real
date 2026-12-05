'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { money } from '@/lib/format';
import { useSession } from '@/components/session';
import { ChartCard, ColumnChart, Donut, fcfa, monthLong } from '@/components/charts';
import { Alert, useAction } from '@/components/ui';
import { FNE_PAYMENTS, FNE_TEMPLATES } from '@/components/fne';

const PERIODS: [string, string, number][] = [['3', '3 mois', 3], ['6', '6 mois', 6], ['12', '12 mois', 12]];
const startOf = (months: number) => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - months + 1); return d.toISOString().slice(0, 10); };
const TEMPLATE_COLOR: Record<string, string> = { B2B: 'var(--pay-transfer)', B2C: 'var(--pay-cash)', B2G: 'var(--pay-cheque)', B2F: 'var(--pay-card)' };

/** FNE — Analyse : factures et avoirs certifiés par mois, par type de facturation, par mode de paiement et par site. */
export default function FneAnalysisPage() {
  const { has } = useSession();
  const [period, setPeriod] = useState('12');
  const [a, setA] = useState<any>(null);
  const { error, run } = useAction();
  useEffect(() => {
    if (!has('fne')) return;
    run(async () => setA(await api(`/company/fne/analysis?from=${startOf(PERIODS.find(([k]) => k === period)![2])}`)));
  }, [period]); // eslint-disable-line
  if (!has('fne')) return <Alert kind="info">La facture normalisée électronique (FNE) n&apos;est pas activée pour votre entreprise.</Alert>;

  const sum = (k: string) => (a?.months ?? []).reduce((s: number, m: any) => s + m[k], 0);
  const table = (title: string, rows: any[], first: string, label: (k: string) => string) => (
    <section className="card" style={{ display: 'grid', gap: 8 }}>
      <h2 style={{ margin: 0 }}>{title}</h2>
      {rows.length ? <div className="table-wrap"><table>
        <thead><tr><th>{first}</th><th className="n">Pièces certifiées</th><th className="n">Montant TTC net</th></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.key}><td>{label(r.key)}</td><td className="n">{r.count.toLocaleString('fr-FR')}</td><td className="n">{money(r.amount)}</td></tr>)}</tbody>
      </table></div> : <p className="small muted" style={{ margin: 0 }}>Aucune pièce certifiée sur la période.</p>}
    </section>
  );
  const templates = (a?.byTemplate ?? []).filter((r: any) => r.amount > 0);
  return (
    <>
      <div className="page-head"><h1>Analyse FNE</h1>
        <div className="seg" role="group" aria-label="Période">{PERIODS.map(([k, l]) => <button key={k} aria-pressed={period === k} onClick={() => setPeriod(k)}>{l}</button>)}</div></div>
      <Alert>{error}</Alert>
      {a && <>
        <div className="kpis">
          <div className="card kpi"><div className="l">Factures certifiées</div><div className="v">{sum('invoices').toLocaleString('fr-FR')}</div><div className="small muted">{money(sum('invoiceAmount'))} TTC</div></div>
          <div className="card kpi"><div className="l">Avoirs certifiés</div><div className="v">{sum('creditNotes').toLocaleString('fr-FR')}</div><div className="small muted">{money(sum('creditAmount'))} TTC</div></div>
          <div className="card kpi"><div className="l">Chiffre d&apos;affaires certifié</div><div className="v" style={{ color: 'var(--ok)' }}>{money(sum('invoiceAmount') - sum('creditAmount'))}</div><div className="small muted">factures moins avoirs</div></div>
          <div className="card kpi"><div className="l">Stickers consommés</div><div className="v">{(sum('invoices') + sum('creditNotes')).toLocaleString('fr-FR')}</div><div className="small muted">un par pièce certifiée</div></div>
        </div>
        <ChartCard title="Certifications par mois" subtitle="Montant TTC des factures et des avoirs certifiés sur la plateforme FNE"
          legend={[{ label: 'Factures', color: 'var(--series-1)', kind: 'box' }, { label: 'Avoirs', color: 'var(--series-2)', kind: 'box' }]}
          table={{ head: ['Mois', 'Factures', 'Montant factures', 'Avoirs', 'Montant avoirs'], rows: a.months.map((m: any) => [monthLong(m.month), m.invoices, fcfa(m.invoiceAmount), m.creditNotes, fcfa(m.creditAmount)]) }}>
          <ColumnChart categories={a.months.map((m: any) => m.month)} series={[
            { key: 'inv', label: 'Factures', color: 'var(--series-1)', values: a.months.map((m: any) => m.invoiceAmount) },
            { key: 'cn', label: 'Avoirs', color: 'var(--series-2)', values: a.months.map((m: any) => m.creditAmount) },
          ]} />
        </ChartCard>
        {templates.length > 0 && <ChartCard title="Répartition par type de facturation" subtitle="Montant TTC net certifié"
          table={{ head: ['Type', 'Montant'], rows: templates.map((r: any) => [FNE_TEMPLATES[r.key] ?? r.key, fcfa(r.amount)]) }}>
          <Donut label="Par type de facturation" items={templates.map((r: any) => ({ key: r.key, label: r.key, value: r.amount, color: TEMPLATE_COLOR[r.key] ?? 'var(--muted)' }))} />
        </ChartCard>}
        {table('Par type de facturation', a.byTemplate, 'Type', (k) => FNE_TEMPLATES[k] ?? k)}
        {table('Par mode de paiement déclaré', a.byPayment, 'Mode de paiement', (k) => (k === 'refund' ? 'Avoirs' : FNE_PAYMENTS[k] ?? k))}
        {table('Par site', a.bySite, 'Site', (k) => k)}
      </>}
    </>
  );
}
