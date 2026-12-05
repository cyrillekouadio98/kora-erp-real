'use client';
import { Fragment, useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { dateTime, money } from '@/lib/format';
import { useSession } from '@/components/session';
import { Alert, Pill, useAction } from '@/components/ui';

const thisMonth = () => new Date().toISOString().slice(0, 7);
const shift = (p: string, n: number) => new Date(Date.UTC(Number(p.slice(0, 4)), Number(p.slice(5, 7)) - 1 + n, 1)).toISOString().slice(0, 7);
const monthLabel = (p: string) => { const s = new Date(`${p}-01T00:00:00Z`).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric', timeZone: 'UTC' }); return s[0].toUpperCase() + s.slice(1); };
const pct = (n: number | null) => (n === null ? 'mixte' : `${n.toLocaleString('fr-FR')} %`);

/** Commissions des commerciaux : états mensuels sur l'encaissé, approbation et report en paie, barèmes ; « Mes commissions » pour le commercial. */
export default function CommissionsPage() {
  const { has, can, ctx } = useSession();
  const manager = can('sales.validate');
  const [mine, setMine] = useState<any>(null);
  const [tab, setTab] = useState<'etats' | 'baremes' | 'mine'>(manager ? 'etats' : 'mine');
  useEffect(() => { if (has('commissions')) api('/company/commissions/mine').then(setMine, () => {}); }, []); // eslint-disable-line

  if (!has('commissions')) return <Alert kind="info">Les commissions des commerciaux ne sont pas activées pour votre entreprise.</Alert>;
  const tabs = [...(manager ? [['etats', 'États mensuels'], ['baremes', 'Barèmes']] : []), ...(mine?.salesperson ? [['mine', 'Mes commissions']] : [])] as [typeof tab, string][];

  return (
    <>
      <div className="page-head"><div><h1>Commissions des commerciaux</h1>
        <p className="small muted" style={{ margin: 0 }}>Calculées sur l'encaissé du mois : la part HT des règlements reçus sur les factures de chaque commercial, au taux de la catégorie de l'article ou à son taux général.</p></div></div>
      {tabs.length > 1 && <div className="seg commission-tabs" role="tablist">{tabs.map(([k, l]) => <button key={k} type="button" aria-pressed={tab === k} onClick={() => setTab(k)}>{l}</button>)}</div>}
      {tab === 'etats' && manager && <Statements writable={!ctx?.readOnly} />}
      {tab === 'baremes' && manager && <Plans writable={!ctx?.readOnly} />}
      {tab === 'mine' && (mine === null ? <div className="muted small">Chargement…</div>
        : !mine.salesperson ? <Alert kind="info">Vous n'êtes pas enregistré comme commercial : demandez à votre responsable de vous attribuer un barème de commission.</Alert>
        : <Mine data={mine} />)}
    </>
  );
}

function Lines({ lines }: { lines: any[] }) {
  if (!lines.length) return <p className="small muted" style={{ margin: 0 }}>Aucun encaissement ce mois-ci.</p>;
  return (
    <table className="commission-lines"><thead><tr><th>Facture</th><th>Client</th><th className="n">Encaissé TTC</th><th className="n">Base HT</th><th className="n">Taux</th><th className="n">Commission</th></tr></thead>
      <tbody>{lines.map((l) => (
        <tr key={l.documentId}><td><Link href={`/app/ventes/${l.documentId}`}>{l.number ?? '—'}</Link></td><td>{l.contactName}</td>
          <td className="n">{money(l.collected)}</td><td className="n">{money(l.base)}</td><td className="n small">{pct(l.rate)}</td><td className="n"><b>{money(l.amount)}</b></td></tr>))}</tbody>
    </table>
  );
}

function State({ s }: { s: any }) {
  if (s.approved) return <><Pill tone="ok">Approuvé</Pill><div className="small muted">Paie de {monthLabel(s.approved.payrollPeriod).toLowerCase()}{s.approved.by ? ` · ${s.approved.by}` : ''}</div></>;
  return s.open ? <Pill tone="mute">Mois en cours</Pill> : <Pill tone="warn">À approuver</Pill>;
}

function Statements({ writable }: { writable: boolean }) {
  const [period, setPeriod] = useState(shift(thisMonth(), -1));
  const [data, setData] = useState<any>(null);
  const [open, setOpen] = useState<Record<string, any>>({});
  const [payroll, setPayroll] = useState('');
  const { busy, error, run } = useAction();
  const load = () => run(async () => { const d = await api<any>(`/company/commissions/statements?period=${period}`); setData(d); setPayroll(d.defaultPayrollPeriod); setOpen({}); });
  useEffect(() => { load(); }, [period]); // eslint-disable-line
  const toggle = (id: string) => {
    if (open[id]) return setOpen({ ...open, [id]: undefined });
    api(`/company/commissions/statements/${id}/${period}`).then((d) => setOpen((o) => ({ ...o, [id]: d })), () => {});
  };
  const approve = (s: any) => {
    if (!window.confirm(`Approuver ${money(s.amount)} de commission pour ${s.name} (${monthLabel(period).toLowerCase()}) ? Le montant sera ajouté aux primes de la paie de ${monthLabel(payroll).toLowerCase()}.`)) return;
    run(async () => { await api(`/company/commissions/statements/${s.employeeId}/${period}/approve`, { body: { payrollPeriod: payroll } }); await load(); });
  };
  const cancel = (s: any) => {
    if (!window.confirm(`Annuler l'approbation des commissions de ${s.name} ? Le montant sera retiré du bulletin de paie en brouillon.`)) return;
    run(async () => { await api(`/company/commissions/statements/${s.employeeId}/${period}`, { method: 'DELETE' }); await load(); });
  };
  const total = data?.salespeople.reduce((t: number, s: any) => t + s.amount, 0) ?? 0;

  return (
    <section className="card">
      <header><h2>État de {monthLabel(period).toLowerCase()}</h2>
        <div className="commission-month">
          <button className="btn sm" onClick={() => setPeriod(shift(period, -1))} aria-label="Mois précédent">‹</button>
          <input className="input" type="month" value={period} max={thisMonth()} onChange={(e) => e.target.value && setPeriod(e.target.value)} />
          <button className="btn sm" disabled={period >= thisMonth()} onClick={() => setPeriod(shift(period, 1))} aria-label="Mois suivant">›</button>
        </div></header>
      <Alert>{error}</Alert>
      {data?.open && <Alert kind="info">Mois en cours : le montant évolue avec les encaissements et pourra être approuvé à partir du mois prochain.</Alert>}
      {!data ? <div className="muted small">Chargement…</div> : !data.salespeople.length
        ? <p className="small muted" style={{ margin: 0 }}>Aucun commercial : créez un barème dans l'onglet « Barèmes ».</p>
        : <>
          <div className="table-wrap"><table>
            <thead><tr><th>Commercial</th><th className="n">Factures</th><th className="n">Encaissé TTC</th><th className="n">Base HT</th><th className="n">Commission</th><th>État</th><th /></tr></thead>
            <tbody>{data.salespeople.map((s: any) => (
              <Fragment key={s.employeeId}>
                <tr>
                  <td><button className="row-toggle" onClick={() => toggle(s.employeeId)}>{open[s.employeeId] ? '▾' : '▸'} {s.name}</button></td>
                  <td className="n">{s.invoices}</td><td className="n">{money(s.collected)}</td><td className="n">{money(s.base)}</td><td className="n"><b>{money(s.amount)}</b></td>
                  <td><State s={{ ...s, open: data.open }} /></td>
                  <td className="n">{writable && !data.open && (s.approved
                    ? <button className="btn sm" disabled={busy} onClick={() => cancel(s)}>Annuler</button>
                    : <button className="btn sm primary" disabled={busy} onClick={() => approve(s)}>Approuver</button>)}</td>
                </tr>
                {open[s.employeeId] && <tr className="commission-detail"><td colSpan={7}><Lines lines={open[s.employeeId].lines} /></td></tr>}
              </Fragment>))}</tbody>
            <tfoot><tr><td colSpan={4}>Total</td><td className="n"><b>{money(total)}</b></td><td colSpan={2} /></tr></tfoot>
          </table></div>
          {writable && !data.open && data.salespeople.some((s: any) => !s.approved) && (
            <label className="field commission-payroll">Verser avec la paie de
              <input className="input" type="month" min={period} value={payroll} onChange={(e) => setPayroll(e.target.value)} />
              <span className="small muted" style={{ fontWeight: 400 }}>La commission approuvée s'ajoute aux primes du bulletin de ce mois (paie en brouillon ou à créer).</span>
            </label>)}
        </>}
    </section>
  );
}

function Plans({ writable }: { writable: boolean }) {
  const [data, setData] = useState<any>(null);
  const [edit, setEdit] = useState<any>(null);
  const { busy, error, run } = useAction();
  const load = () => api('/company/commissions/settings').then(setData, () => {});
  useEffect(() => { load(); }, []);
  if (!data) return <div className="muted small">Chargement…</div>;
  const catName = (id: string) => data.categories.find((c: any) => c.id === id)?.name ?? '—';
  const save = () => run(async () => {
    const d = await api(`/company/commissions/plans/${edit.employeeId}`, { method: 'PUT', body: {
      rate: Number(edit.rate), active: edit.active, exceptions: edit.exceptions.map((x: any) => ({ categoryId: x.categoryId, rate: Number(x.rate) })) } });
    setData(d); setEdit(null);
  });
  const setEx = (i: number, patch: any) => setEdit({ ...edit, exceptions: edit.exceptions.map((x: any, j: number) => (j === i ? { ...x, ...patch } : x)) });

  return (
    <section className="card">
      <header><h2>Barèmes des commerciaux</h2>
        {writable && !edit && data.employees.length > 0 && <button className="btn primary" onClick={() => setEdit({ employeeId: '', rate: '', active: true, exceptions: [], isNew: true })}>Ajouter un commercial</button>}</header>
      <p className="small muted" style={{ margin: 0 }}>Un commercial est un employé. Son taux général s'applique à tout ce qu'il vend, sauf aux catégories d'articles qui ont un taux particulier. Désactivé, il ne peut plus être choisi sur un client ou une pièce, mais ses commissions restent dues.</p>
      <Alert>{error}</Alert>
      {writable && !edit && !data.employees.length && <p className="small muted" style={{ margin: 0 }}>Pour ajouter un commercial, créez d'abord sa fiche dans Employés.</p>}
      {edit && (
        <div className="commission-plan-form">
          {edit.isNew
            ? <label className="field">Employé<select className="input" value={edit.employeeId} onChange={(e) => setEdit({ ...edit, employeeId: e.target.value })}>
                <option value="">— Choisir —</option>{data.employees.map((e: any) => <option key={e.id} value={e.id}>{e.name}{e.jobTitle ? ` · ${e.jobTitle}` : ''}</option>)}</select></label>
            : <h3 style={{ margin: 0 }}>{edit.name}</h3>}
          <div className="row">
            <label className="field">Taux général (%)<input className="input" type="number" min={0} max={100} step={0.01} value={edit.rate} onChange={(e) => setEdit({ ...edit, rate: e.target.value })} /></label>
            <label className="commission-active"><input type="checkbox" checked={edit.active} onChange={(e) => setEdit({ ...edit, active: e.target.checked })} /> Actif</label>
          </div>
          {edit.exceptions.map((x: any, i: number) => (
            <div key={i} className="row">
              <label className="field">Catégorie<select className="input" value={x.categoryId} onChange={(e) => setEx(i, { categoryId: e.target.value })}>
                <option value="">— Choisir —</option>{data.categories.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
              <label className="field">Taux (%)<input className="input" type="number" min={0} max={100} step={0.01} value={x.rate} onChange={(e) => setEx(i, { rate: e.target.value })} /></label>
              <button type="button" className="btn sm" onClick={() => setEdit({ ...edit, exceptions: edit.exceptions.filter((_: any, j: number) => j !== i) })}>Retirer</button>
            </div>))}
          <div className="row">
            {data.categories.length > 0 && <button type="button" className="btn" onClick={() => setEdit({ ...edit, exceptions: [...edit.exceptions, { categoryId: '', rate: '' }] })}>Taux particulier pour une catégorie</button>}
            <button className="btn primary" disabled={busy || !edit.employeeId || edit.rate === '' || edit.exceptions.some((x: any) => !x.categoryId || x.rate === '')} onClick={save}>Enregistrer</button>
            <button className="btn" onClick={() => setEdit(null)}>Annuler</button>
          </div>
        </div>)}
      {!data.plans.length ? <p className="small muted">Aucun commercial pour l'instant.</p> : (
        <div className="table-wrap"><table>
          <thead><tr><th>Commercial</th><th className="n">Taux général</th><th>Taux particuliers</th><th>État</th><th /></tr></thead>
          <tbody>{data.plans.map((p: any) => (
            <tr key={p.employeeId}>
              <td>{p.name}{p.jobTitle && <div className="small muted">{p.jobTitle}</div>}</td><td className="n">{pct(p.rate)}</td>
              <td className="small">{p.exceptions.length ? p.exceptions.map((x: any) => `${catName(x.categoryId)} : ${pct(x.rate)}`).join(' · ') : '—'}</td>
              <td>{p.active ? <Pill tone="ok">Actif</Pill> : <Pill tone="mute">Inactif</Pill>}</td>
              <td className="n">{writable && !edit && <button className="btn sm" onClick={() => setEdit({ ...p, rate: String(p.rate), exceptions: p.exceptions.map((x: any) => ({ ...x, rate: String(x.rate) })) })}>Modifier</button>}</td>
            </tr>))}</tbody>
        </table></div>)}
    </section>
  );
}

function Mine({ data }: { data: any }) {
  const [open, setOpen] = useState<string | null>(data.months[0]?.period ?? null);
  const year = data.months.filter((m: any) => m.approved).reduce((t: number, m: any) => t + m.amount, 0);
  return (
    <section className="card">
      <header><h2>Mes commissions</h2><span className="small muted">Taux général {pct(data.rate)} · approuvé sur 12 mois : <b>{money(year)}</b></span></header>
      <div className="table-wrap"><table>
        <thead><tr><th>Mois</th><th className="n">Encaissé TTC</th><th className="n">Commission</th><th>État</th></tr></thead>
        <tbody>{data.months.map((m: any) => (
          <Fragment key={m.period}>
            <tr><td><button className="row-toggle" onClick={() => setOpen(open === m.period ? null : m.period)}>{open === m.period ? '▾' : '▸'} {monthLabel(m.period)}</button></td>
              <td className="n">{money(m.collected)}</td><td className="n"><b>{money(m.amount)}</b></td>
              <td><State s={m} />{m.approved && <div className="small muted">{dateTime(m.approved.at)}</div>}</td></tr>
            {open === m.period && <tr className="commission-detail"><td colSpan={4}><Lines lines={m.lines} /></td></tr>}
          </Fragment>))}</tbody>
      </table></div>
    </section>
  );
}
