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

/** Libellé d'une semaine d'échéance : « 23 – 29 nov. », « 29 déc. – 4 janv. ». */
const weekLabel = (w: any) => {
  if (w.key === 'overdue') return 'Échu';
  if (w.key === 'later') return 'Pas dû';
  if (w.key === 'this') return 'Cette semaine';
  const a = new Date(`${w.from}T00:00:00Z`), b = new Date(`${w.to}T00:00:00Z`);
  const m = (d: Date) => MONTHS[d.getUTCMonth()];
  return a.getUTCMonth() === b.getUTCMonth() ? `${a.getUTCDate()} – ${b.getUTCDate()} ${m(b)}` : `${a.getUTCDate()} ${m(a)} – ${b.getUTCDate()} ${m(b)}`;
};
const ACCOUNT_HREF: Record<string, string> = { bank: '/app/tresorerie/banque', cash: '/app/tresorerie/caisse', mobile_money: '/app/tresorerie/mobile-money' };

/** Accueil de la comptabilité : une carte par journal (factures clients, fournisseurs, comptes de trésorerie), puis travaux en attente et activité. */
export function AccountantDashboard({ onOpen }: { onOpen: (tab: string) => void }) {
  const [d, setD] = useState<any>(null);
  const [error, setError] = useState('');
  useEffect(() => { api<any>('/company/accounting/dashboard').then(setD, (e) => setError(e.message)); }, []);
  if (error) return <Alert>{error}</Alert>;
  if (!d) return <div className="muted small">Chargement…</div>;
  const todo = d.todos.filter((x: any) => x.severity !== 'ok'), done = d.todos.filter((x: any) => x.severity === 'ok');
  const maxRevenue = Math.max(1, ...d.months.map((m: any) => Math.abs(m.revenue)), ...d.months.map((m: any) => Math.abs(m.result)));

  return (
    <div className="acc-dash">
      <div className="journal-grid">
        <InvoiceJournal title="Factures clients" tone="sales" j={d.journals.customers} unpaid="non payée" listHref="/app/ventes/factures" lateHref="/app/ventes/relances"
          action={<Link className="btn primary" href="/app/ventes/nouveau?type=invoice">Nouvelle facture</Link>} />
        <InvoiceJournal title="Factures fournisseurs" tone="purchases" j={d.journals.suppliers} unpaid="à payer" listHref="/app/achats/factures" lateHref="/app/achats/echeancier"
          action={<Link className="btn primary" href="/app/achats/nouveau?type=invoice">Nouvelle facture</Link>} />
        {d.accounts.map((a: any) => <AccountJournal key={a.id} a={a} />)}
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
          <p className="small muted" style={{ margin: '8px 0 0' }}>Résultat {d.kpis.year} provisoire : <b className={d.kpis.result < 0 ? 'neg' : ''}>{money(d.kpis.result)}</b>{d.kpis.vatDue ? <> · TVA due : <b>{money(d.kpis.vatDue)}</b></> : null}</p>
        </section>
      </div>
    </div>
  );
}

/** Journal de factures : factures non payées et en retard, montants restant dus par semaine d'échéance. */
function InvoiceJournal({ title, tone, j, unpaid, listHref, lateHref, action }: { title: string; tone: string; j: any; unpaid: string; listHref: string; lateHref: string; action: React.ReactNode }) {
  const max = Math.max(1, ...j.weeks.map((w: any) => w.amount));
  return (
    <section className={`card journal ${tone}`}>
      <Link href={listHref} className="journal-title">{title}</Link>
      <div className="journal-head">
        {action}
        <table className="journal-stats"><tbody>
          <tr><td><Link href={listHref}>{j.unpaid.count} {unpaid}{j.unpaid.count > 1 ? 's' : ''}</Link></td><td className="n">{money(j.unpaid.amount)}</td></tr>
          <tr><td><Link href={lateHref}>{j.late.count} en retard</Link></td><td className={`n${j.late.amount ? ' neg' : ''}`}>{money(j.late.amount)}</td></tr>
        </tbody></table>
      </div>
      <div className="journal-bars" role="img" aria-label={j.weeks.map((w: any) => `${weekLabel(w)} : ${money(w.amount)}`).join(', ')}>
        {j.weeks.map((w: any) => (
          <div key={w.key} className={`jb ${['overdue', 'last'].includes(w.key) ? 'past' : ''}`} title={`${weekLabel(w)} : ${money(w.amount)} (${w.count} facture${w.count > 1 ? 's' : ''})`}>
            <div className="jb-bar"><span style={{ height: `${(w.amount / max) * 100}%` }} /></div>
            <div className="small">{weekLabel(w)}</div>
          </div>))}
      </div>
    </section>
  );
}

/** Compte de trésorerie : solde du jour et évolution sur douze semaines. */
function AccountJournal({ a }: { a: any }) {
  const W = 300, H = 90, pad = 6;
  const vals = a.series.map((p: any) => p.balance);
  const lo = Math.min(0, ...vals), hi = Math.max(1, ...vals);
  const x = (i: number) => pad + (i * (W - 2 * pad)) / (vals.length - 1);
  const y = (v: number) => pad + (H - 2 * pad) * (1 - (v - lo) / (hi - lo || 1));
  const line = vals.map((v: number, i: number) => `${x(i)},${y(v)}`).join(' ');
  return (
    <section className={`card journal account ${a.kind}`}>
      <Link href={ACCOUNT_HREF[a.kind] ?? '/app/tresorerie'} className="journal-title">{a.name}</Link>
      <div className="journal-head">
        <Link className="btn primary" href={ACCOUNT_HREF[a.kind] ?? '/app/tresorerie'}>Opérations</Link>
        <table className="journal-stats"><tbody><tr><td>Solde</td><td className={`n${a.balance < 0 ? ' neg' : ''}`}>{money(a.balance)}</td></tr>
          {a.bankName && <tr><td colSpan={2} className="small muted">{a.bankName}</td></tr>}</tbody></table>
      </div>
      <svg className="journal-line" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`Solde sur douze semaines, de ${money(vals[0])} à ${money(a.balance)}`}>
        <polygon points={`${x(0)},${y(lo)} ${line} ${x(vals.length - 1)},${y(lo)}`} />
        <polyline points={line} vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="journal-axis small muted"><span>{date(a.series[0].date)}</span><span>Aujourd'hui</span></div>
    </section>
  );
}
