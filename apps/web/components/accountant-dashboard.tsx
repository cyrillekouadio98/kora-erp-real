'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { Alert, Pill } from '@/components/ui';

const MONTHS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
const TONE: Record<string, 'crit' | 'warn' | 'mute' | 'ok'> = { critical: 'crit', warning: 'warn', info: 'mute', ok: 'ok' };
const ICON: Record<string, string> = { critical: '!', warning: '!', info: 'i', ok: '✓' };
/** Les dates AAAA-MM-JJ du détail s'affichent en clair. */
const humanize = (s: string) => s.replace(/\d{4}-\d{2}-\d{2}/g, (d) => date(d)).replace(/\b(\d{4})-(\d{2})\b/g, (_, y, m) => `${MONTHS[Number(m) - 1]} ${y}`);

const agingHint = (a: any) => (!a.total ? undefined : a.overdue ? `dont ${money(a.overdue)} de factures échues` : 'aucune facture échue');

/** Accueil de la comptabilité : chiffres clés, travaux en attente, balance âgée, activité récente. */
export function AccountantDashboard({ onOpen }: { onOpen: (tab: string) => void }) {
  const [d, setD] = useState<any>(null);
  const [error, setError] = useState('');
  useEffect(() => { api<any>('/company/accounting/dashboard').then(setD, (e) => setError(e.message)); }, []);
  if (error) return <Alert>{error}</Alert>;
  if (!d) return <div className="muted small">Chargement…</div>;
  const k = d.kpis;
  const todo = d.todos.filter((x: any) => x.severity !== 'ok'), done = d.todos.filter((x: any) => x.severity === 'ok');
  const maxRevenue = Math.max(1, ...d.months.map((m: any) => Math.abs(m.revenue)), ...d.months.map((m: any) => Math.abs(m.result)));

  return (
    <div className="acc-dash">
      <div className="kpis">
        <Kpi label="Trésorerie" value={k.cash} hint="Banques et caisses" neg={k.cash < 0} />
        <Kpi label="Créances clients" value={k.receivables} hint={agingHint(d.aging.customers)} />
        <Kpi label="Dettes fournisseurs" value={k.payables} hint={agingHint(d.aging.suppliers)} />
        <Kpi label={`Chiffre d'affaires ${k.year}`} value={k.revenue} />
        <Kpi label={`Résultat ${k.year}`} value={k.result} tone={k.result < 0 ? 'neg' : 'pos'} hint="Provisoire, écritures validées" />
        {k.vatDue !== 0 && <Kpi label="TVA due" value={k.vatDue} hint="Solde du compte 4441" />}
      </div>

      <div className="acc-dash-grid">
        <section className="card">
          <h2>À faire</h2>
          {!todo.length && <p className="muted small" style={{ margin: 0 }}>Rien en attente : la comptabilité est à jour.</p>}
          <ul className="acc-todos">
            {todo.map((x: any) => (
              <li key={x.key} className={x.severity}>
                <span className={`dot ${TONE[x.severity]}`} aria-hidden>{ICON[x.severity]}</span>
                <div>
                  <b>{humanize(x.label)}</b>{x.count !== undefined && <> <Pill tone={TONE[x.severity]}>{x.count}</Pill></>}
                  {(x.detail || x.amount) && <div className="small muted">{x.amount ? `${money(x.amount)}${x.detail ? ' · ' : ''}` : ''}{x.detail ? humanize(x.detail) : ''}</div>}
                </div>
                {x.tab && <button className="btn sm" onClick={() => onOpen(x.tab)}>Ouvrir</button>}
                {x.href && <Link className="btn sm" href={x.href}>Ouvrir</Link>}
              </li>))}
          </ul>
          {done.length > 0 && <ul className="acc-todos done">{done.map((x: any) => <li key={x.key}><span className="dot ok" aria-hidden>✓</span><div className="small">{x.label}</div></li>)}</ul>}
        </section>

        <section className="card">
          <h2>Activité des six derniers mois</h2>
          <div className="acc-months">
            {d.months.map((m: any) => (
              <div key={m.month} className="acc-month" title={`${humanize(m.month)} : CA ${money(m.revenue)}, résultat ${money(m.result)}`}>
                <div className="bars">
                  <span className="bar rev" style={{ height: `${(Math.max(0, m.revenue) / maxRevenue) * 100}%` }} />
                  <span className={`bar res ${m.result < 0 ? 'neg' : ''}`} style={{ height: `${(Math.abs(m.result) / maxRevenue) * 100}%` }} />
                </div>
                <div className="small">{MONTHS[Number(m.month.slice(5)) - 1]}</div>
                <div className="tiny">{Math.round(m.revenue / 1000).toLocaleString('fr-FR')} k</div>
              </div>))}
          </div>
          <div className="small muted acc-legend"><span><i className="rev" /> Chiffre d'affaires</span><span><i className="res" /> Résultat</span><span><i className="res neg" /> Perte</span></div>
        </section>
      </div>

      <div className="acc-dash-grid">
        <Aging title="Balance âgée clients" a={d.aging.customers} who="client" href="/app/ventes/relances" />
        <Aging title="Balance âgée fournisseurs" a={d.aging.suppliers} who="fournisseur" href="/app/achats/echeancier" />
      </div>
    </div>
  );
}

function Kpi({ label, value, hint, tone, neg }: { label: string; value: number; hint?: string; tone?: 'neg' | 'pos'; neg?: boolean }) {
  return <div className={`card kpi acc-kpi ${tone ?? ''}`}><div className="l">{label}</div><div className={`v${neg ? ' neg' : ''}`}>{money(value)}</div>{hint && <div className="small muted">{hint}</div>}</div>;
}

function Aging({ title, a, who, href }: { title: string; a: any; who: string; href: string }) {
  return (
    <section className="card">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
        <h2>{title}</h2>
        <span className="small muted">{a.invoices} facture(s) · {money(a.total)}</span>
      </div>
      {!a.total ? <p className="muted small" style={{ margin: 0 }}>Aucune facture {who} restant due.</p> : <>
        <div className="aging-bar" role="img" aria-label={a.buckets.map((b: any) => `${b.label} ${money(b.amount)}`).join(', ')}>
          {a.buckets.filter((b: any) => b.amount > 0).map((b: any) => <span key={b.key} className={`seg-${b.key}`} style={{ width: `${(b.amount / a.total) * 100}%` }} title={`${b.label} : ${money(b.amount)}`} />)}
        </div>
        <table className="aging-table"><tbody>
          {a.buckets.map((b: any) => <tr key={b.key}><td><i className={`sw seg-${b.key}`} /> {b.label}</td><td className="n">{b.amount ? money(b.amount) : '—'}</td><td className="n small muted">{b.amount ? `${Math.round((b.amount / a.total) * 100)} %` : ''}</td></tr>)}
        </tbody></table>
        {a.top.length > 0 && <>
          <h3 className="small" style={{ margin: '12px 0 4px' }}>Les plus en retard</h3>
          <table className="aging-table"><tbody>
            {a.top.map((c: any) => <tr key={c.contactId}><td>{c.name}</td><td className="small muted">jusqu'à {c.oldest} j</td><td className="n"><b>{money(c.overdue)}</b></td></tr>)}
          </tbody></table>
        </>}
        <Link className="small" href={href}>Voir le détail →</Link>
      </>}
    </section>
  );
}
