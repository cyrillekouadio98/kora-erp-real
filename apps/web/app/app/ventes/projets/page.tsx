'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { useSession } from '@/components/session';
import { BILLING_MODES, PROJECT_STATUS } from '@/components/project-form';
import { Alert, Pill, useAction } from '@/components/ui';

const hours = (h: number) => `${h.toLocaleString('fr-FR')} h`;

/** Projets : chantiers, missions et prestations, avec heures, facturation et marge. */
export default function ProjectsPage() {
  const { has, can, ctx } = useSession();
  const [status, setStatus] = useState('active');
  const [rows, setRows] = useState<any[] | null>(null);
  const { error, run } = useAction();
  useEffect(() => { if (has('projects')) run(async () => setRows(await api(`/company/projects?status=${status}`))); }, [status]); // eslint-disable-line

  if (!has('projects')) return <Alert kind="info">Les projets et le suivi du temps ne sont pas activés pour votre entreprise.</Alert>;
  const costs = can('sales.validate');
  const total = (k: string) => rows?.reduce((s, r) => s + (r[k] ?? 0), 0) ?? 0;

  return (
    <>
      <div className="page-head"><div><h1>Projets</h1>
        <p className="small muted" style={{ margin: 0 }}>Chantiers, missions, prestations : facturés au forfait par jalons ou en régie au temps passé. Le coût réunit les heures, les achats, les notes de frais et les sorties de stock rattachés.</p></div>
        <div className="row">
          <Link className="btn" href="/app/temps">Temps passés</Link>
          {!ctx?.readOnly && can('sales.create') && <Link className="btn primary" href="/app/ventes/projets/nouveau">Nouveau projet</Link>}
        </div></div>
      <Alert>{error}</Alert>
      {rows && rows.length > 0 && <div className="kpis">
        <div className="card kpi"><div className="l">Facturé HT</div><div className="v">{money(total('revenue'))}</div></div>
        <div className="card kpi"><div className="l">Reste à facturer HT</div><div className="v">{money(total('toInvoice'))}</div></div>
        {costs && <div className="card kpi"><div className="l">Coûts</div><div className="v">{money(total('cost'))}</div></div>}
        {costs && <div className="card kpi"><div className="l">Marge sur facturé</div><div className="v">{money(total('margin'))}</div></div>}
      </div>}
      <section className="card">
        <header><h2>Projets</h2>
          <div className="seg" role="group" aria-label="État">{[['active', 'En cours'], ['closed', 'Clos'], ['all', 'Tous']].map(([k, l]) => (
            <button key={k} type="button" aria-pressed={status === k} onClick={() => setStatus(k)}>{l}</button>))}</div></header>
        {!rows ? <div className="muted small">Chargement…</div> : !rows.length
          ? <p className="small muted" style={{ margin: 0 }}>{status === 'active' ? 'Aucun projet en cours. Créez le premier avec « Nouveau projet ».' : 'Aucun projet.'}</p>
          : <div className="table-wrap"><table>
            <thead><tr><th>Projet</th><th>Client</th><th>Facturation</th><th className="n">Heures</th><th className="n">Facturé HT</th><th className="n">Reste à facturer</th>
              {costs && <th className="n">Coûts</th>}{costs && <th className="n">Marge</th>}<th>État</th></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.id}>
                <td><Link href={`/app/ventes/projets/${r.id}`}><b>{r.number}</b></Link><div className="small muted">{r.title}</div></td>
                <td>{r.contact.name}<div className="small muted">depuis le {date(r.startDate)}</div></td>
                <td>{BILLING_MODES[r.billingMode]}<div className="small muted">{r.billingMode === 'fixed' ? money(r.fixedAmount) : `${money(r.hourlyRate)} / h`}</div></td>
                <td className="n">{hours(r.hours)}{r.budgetHours && <div className={`small ${r.hours > r.budgetHours ? 'err-text' : 'muted'}`}>sur {hours(r.budgetHours)}</div>}</td>
                <td className="n">{money(r.revenue)}</td>
                <td className="n">{money(r.toInvoice)}{r.drafts > 0 && <div className="small muted">{r.drafts} brouillon{r.drafts > 1 ? 's' : ''}</div>}</td>
                {costs && <td className="n">{money(r.cost)}</td>}
                {costs && <td className="n"><b className={r.margin < 0 ? 'err-text' : undefined}>{money(r.margin)}</b></td>}
                <td><Pill tone={PROJECT_STATUS[r.status][1]}>{PROJECT_STATUS[r.status][0]}</Pill></td>
              </tr>))}</tbody>
          </table></div>}
      </section>
    </>
  );
}
