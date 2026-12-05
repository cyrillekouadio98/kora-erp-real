'use client';
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { money } from '@/lib/format';
import { downloadCsv } from '@/lib/import-files';
import { Alert, Field, Pill, useAction } from '@/components/ui';

const MONTHS = ['Janv.', 'Févr.', 'Mars', 'Avr.', 'Mai', 'Juin', 'Juil.', 'Août', 'Sept.', 'Oct.', 'Nov.', 'Déc.'];
const MONTH_NAMES = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const thisYear = new Date().getFullYear();
const amount = (n: number) => (n ? money(n) : '—');
const pct = (n: number | null) => (n === null ? '—' : `${n} %`);

/** Budgets : choix du budget, suivi budget / réalisé et saisie de la grille mensuelle. */
export function Budgets({ editable, canDelete, accounts, analytics }: { editable: boolean; canDelete: boolean; accounts: any[]; analytics: boolean }) {
  const [list, setList] = useState<any[] | null>(null);
  const [id, setId] = useState(() => (typeof window !== 'undefined' && localStorage.getItem('kora.budget')) || '');
  const [view, setView] = useState<'follow' | 'edit'>('follow');
  const [showArchived, setShowArchived] = useState(false);
  const [creating, setCreating] = useState(false);
  const [version, setVersion] = useState(0);
  const { busy, error, run, setError } = useAction();
  const load = useCallback(() => api<any[]>('/company/accounting/budgets').then(setList, (e) => setError(e.message)), []); // eslint-disable-line
  useEffect(() => { load(); }, [load, version]);
  const visible = (list ?? []).filter((b) => showArchived || !b.archivedAt || b.id === id);
  const current = (list ?? []).find((b) => b.id === id) ?? visible[0];
  const choose = (v: string) => { setId(v); localStorage.setItem('kora.budget', v); };
  const refresh = () => setVersion((v) => v + 1);

  return (
    <div className="budgets">
      <div className="row no-print" style={{ alignItems: 'flex-end', gap: 10, flexWrap: 'wrap' }}>
        {visible.length > 0 && <label className="field">Budget
          <select className="input" value={current?.id ?? ''} onChange={(e) => choose(e.target.value)}>
            {[...new Set(visible.map((b) => b.year))].map((y) => <optgroup key={y} label={String(y)}>
              {visible.filter((b) => b.year === y).map((b) => <option key={b.id} value={b.id}>{b.name}{b.sectionCode ? ` · ${b.sectionCode}` : ''}{b.archivedAt ? ' (archivé)' : ''}</option>)}
            </optgroup>)}
          </select></label>}
        {current && <div className="seg" role="group" aria-label="Vue" style={{ marginBottom: 2 }}>
          <button type="button" aria-pressed={view === 'follow'} onClick={() => setView('follow')}>Suivi</button>
          <button type="button" aria-pressed={view === 'edit'} onClick={() => setView('edit')}>Saisie</button>
        </div>}
        {list?.some((b) => b.archivedAt) && <label className="row small" style={{ gap: 6, paddingBottom: 10 }}><input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />Archivés</label>}
        <div className="row" style={{ marginLeft: 'auto', gap: 8 }}>
          {editable && current && <button className="btn sm" disabled={busy} onClick={() => run(async () => { await api(`/company/accounting/budgets/${current.id}`, { method: 'PATCH', body: { archived: !current.archivedAt } }); refresh(); })}>{current.archivedAt ? 'Rétablir' : 'Archiver'}</button>}
          {canDelete && current && <button className="btn sm danger" disabled={busy} onClick={() => { if (confirm(`Supprimer définitivement le budget « ${current.name} » ${current.year} et toutes ses lignes ? Le réalisé n'est pas touché.`)) run(async () => { await api(`/company/accounting/budgets/${current.id}`, { method: 'DELETE' }); choose(''); refresh(); }); }}>Supprimer</button>}
          {editable && <button className="btn primary" onClick={() => { setError(''); setCreating(true); }}>Nouveau budget</button>}
        </div>
      </div>
      <Alert>{!creating && error}</Alert>
      {list && !list.length && <div className="card muted" style={{ textAlign: 'center' }}>Aucun budget. {editable ? '« Nouveau budget » en crée un : vide, ou repris du réalisé d\'une année avec un pourcentage d\'évolution.' : ''}</div>}
      {current && view === 'follow' && <BudgetFollow key={current.id} id={current.id} version={version} />}
      {current && view === 'edit' && <BudgetGrid key={current.id} id={current.id} editable={editable && !current.archivedAt} accounts={accounts} onSaved={() => { refresh(); setView('follow'); }} />}
      {creating && <NewBudget list={list ?? []} analytics={analytics} onClose={() => setCreating(false)} onCreated={(nid, empty) => { setCreating(false); choose(nid); setView(empty ? 'edit' : 'follow'); refresh(); }} />}
    </div>
  );
}

function NewBudget({ list, analytics, onClose, onCreated }: { list: any[]; analytics: boolean; onClose: () => void; onCreated: (id: string, empty: boolean) => void }) {
  const [f, setF] = useState({ name: '', year: String(thisYear + (new Date().getMonth() >= 9 ? 1 : 0)), source: 'actual', sourceYear: '', budgetId: list[0]?.id ?? '', rate: '0', sectionId: '' });
  const [axes, setAxes] = useState<any[]>([]);
  const { busy, error, run } = useAction();
  useEffect(() => { if (analytics) api<any[]>('/company/accounting/analytics/axes').then(setAxes, () => setAxes([])); }, [analytics]);
  const sourceYear = f.sourceYear || String(Number(f.year) - 1);
  const submit = () => run(async () => {
    const source = f.source === 'empty' ? { kind: 'empty' } : f.source === 'actual' ? { kind: 'actual', year: Number(sourceYear), rate: Number(f.rate || 0) } : { kind: 'budget', budgetId: f.budgetId, rate: Number(f.rate || 0) };
    const r = await api<any>('/company/accounting/budgets', { body: { name: f.name, year: Number(f.year), source, ...(f.sectionId ? { sectionId: f.sectionId } : {}) } });
    onCreated(r.id, r.lines === 0);
  });
  return (
    <div className="modal-back" onClick={onClose}>
      <form className="modal" style={{ width: 'min(520px, 96vw)' }} onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <h2 style={{ margin: 0 }}>Nouveau budget</h2>
        <Alert>{error}</Alert>
        <div className="row" style={{ gap: 8 }}>
          <div style={{ flex: 2 }}><Field label="Nom" placeholder="Budget initial, révisé…" required minLength={2} maxLength={80} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></div>
          <div style={{ flex: 1 }}><Field label="Exercice" type="number" min={2000} max={2100} required value={f.year} onChange={(e) => setF({ ...f, year: e.target.value })} /></div>
        </div>
        {axes.some((a) => !a.archivedAt && a.sections.some((s: any) => !s.archivedAt)) && <label className="field">Périmètre
          <select className="input" value={f.sectionId} onChange={(e) => setF({ ...f, sectionId: e.target.value })}>
            <option value="">Toute l'entreprise</option>
            {axes.filter((a) => !a.archivedAt).map((a) => <optgroup key={a.id} label={a.name}>
              {a.sections.filter((s: any) => !s.archivedAt).map((s: any) => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}</optgroup>)}
          </select></label>}
        <fieldset className="budget-source">
          <legend className="small">Point de départ</legend>
          <label><input type="radio" name="src" checked={f.source === 'actual'} onChange={() => setF({ ...f, source: 'actual' })} /> Le réalisé d'une année, mois par mois</label>
          {list.length > 0 && <label><input type="radio" name="src" checked={f.source === 'budget'} onChange={() => setF({ ...f, source: 'budget' })} /> Un autre budget</label>}
          <label><input type="radio" name="src" checked={f.source === 'empty'} onChange={() => setF({ ...f, source: 'empty' })} /> Vide, à saisir</label>
        </fieldset>
        {f.source !== 'empty' && <div className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
          {f.source === 'actual'
            ? <div style={{ flex: 1 }}><Field label="Année de référence" type="number" min={2000} max={2100} value={sourceYear} onChange={(e) => setF({ ...f, sourceYear: e.target.value })} /></div>
            : <label className="field" style={{ flex: 2 }}>Budget source
              <select className="input" value={f.budgetId} onChange={(e) => setF({ ...f, budgetId: e.target.value })}>
                {list.map((b) => <option key={b.id} value={b.id}>{b.year} · {b.name}{b.sectionCode ? ` · ${b.sectionCode}` : ''}</option>)}</select></label>}
          <div style={{ flex: 1 }}><Field label="Évolution (%)" type="number" min={-100} max={1000} step="any" value={f.rate} onChange={(e) => setF({ ...f, rate: e.target.value })} /></div>
        </div>}
        {f.source === 'actual' && <p className="small muted" style={{ margin: 0 }}>Chaque compte de charge et de produit mouvementé en {sourceYear} devient une ligne, avec ses montants mensuels{Number(f.rate) ? ` ${Number(f.rate) > 0 ? 'majorés' : 'minorés'} de ${Math.abs(Number(f.rate))} %` : ''}{f.sectionId ? ', pour la part ventilée sur la section' : ''}. Vous les ajustez ensuite dans la saisie.</p>}
        <div className="row" style={{ justifyContent: 'flex-end' }}><button type="button" className="btn" onClick={onClose}>Annuler</button><button className="btn primary" disabled={busy}>Créer</button></div>
      </form>
    </div>
  );
}

/* ---------- Suivi budget / réalisé ---------- */

function BudgetFollow({ id, version }: { id: string; version: number }) {
  const [month, setMonth] = useState<number | null>(null);
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api<any>(`/company/accounting/budgets/${id}/compare${month ? `?month=${month}` : ''}`).then((d) => { if (live) { setData(d); setError(''); } }, (e) => live && setError(e.message));
    return () => { live = false; };
  }, [id, month, version]);
  if (error) return <Alert>{error}</Alert>;
  if (!data) return null;
  const m = data.month;
  const income = data.rows.filter((r: any) => r.kind === 'income'), charges = data.rows.filter((r: any) => r.kind === 'charge');
  const outIncome = data.unbudgeted.filter((u: any) => u.kind === 'income'), outCharges = data.unbudgeted.filter((u: any) => u.kind === 'charge');
  const exportCsv = () => downloadCsv(`Budget ${data.name} ${data.year} fin ${MONTH_NAMES[m - 1]}.csv`, [
    ['Compte', 'Intitulé', 'Budget annuel', `Budget à fin ${MONTH_NAMES[m - 1]}`, 'Réalisé', 'Écart favorable', 'Réalisation %'],
    ...[...income, ...charges].map((r: any) => [r.account, r.name, r.annual, r.budget, r.actual, r.variance, r.rate ?? '']),
    ...data.unbudgeted.map((u: any) => [u.group, `${u.label} (hors budget)`, 0, 0, u.actual, u.kind === 'income' ? u.actual : -u.actual, '']),
    ['', 'Total produits', data.totals.income.annual, data.totals.income.budget, data.totals.income.actual, data.totals.income.variance, data.totals.income.rate ?? ''],
    ['', 'Total charges', data.totals.charges.annual, data.totals.charges.budget, data.totals.charges.actual, data.totals.charges.variance, data.totals.charges.rate ?? ''],
    ['', 'Résultat', data.totals.result.annual, data.totals.result.budget, data.totals.result.actual, data.totals.result.variance, ''],
  ]);
  const row = (r: any) => (
    <Fragment key={r.id}>
      <tr className="clickable" onClick={() => setOpen(open === r.id ? null : r.id)} title="Détail mensuel">
        <td><code className="k">{r.account}</code></td><td>{r.name}</td>
        <td className="n">{amount(r.annual)}</td><td className="n">{amount(r.budget)}</td><td className="n">{amount(r.actual)}</td>
        <td className={`n ${r.variance < 0 ? 'neg' : 'pos'}`}>{r.variance ? money(r.variance) : '—'}</td>
        <td><Gauge rate={r.rate} kind={r.kind} /></td>
      </tr>
      {open === r.id && <tr className="budget-months"><td colSpan={7}><Monthly budget={r.monthly.budget} actual={r.monthly.actual} upTo={m} /></td></tr>}
    </Fragment>
  );
  const out = (u: any) => (
    <tr key={u.group} className="budget-out"><td><code className="k">{u.group}</code></td><td>{u.label} <Pill tone="warn">hors budget</Pill></td>
      <td className="n">—</td><td className="n">—</td><td className="n">{money(u.actual)}</td><td className={`n ${u.kind === 'charge' ? 'neg' : 'pos'}`}>{money(u.kind === 'charge' ? -u.actual : u.actual)}</td><td /></tr>
  );
  const totalRow = (label: string, t: any, strong?: boolean) => (
    <tr className={strong ? 'total' : 'sub'}><td colSpan={2}>{label}</td><td className="n">{money(t.annual)}</td><td className="n">{money(t.budget)}</td><td className="n">{money(t.actual)}</td>
      <td className={`n ${t.variance < 0 ? 'neg' : 'pos'}`}>{money(t.variance)}</td><td>{t.rate !== undefined && <Gauge rate={t.rate} kind={label.includes('charges') ? 'charge' : 'income'} />}</td></tr>
  );
  return (
    <div className="report wide">
      <div className="row no-print" style={{ alignItems: 'flex-end', gap: 10 }}>
        <label className="field">Arrêté à fin
          <select className="input" value={m} onChange={(e) => setMonth(Number(e.target.value))}>
            {MONTH_NAMES.map((n, i) => <option key={n} value={i + 1}>{n} {data.year}</option>)}</select></label>
        <button className="btn sm" style={{ marginLeft: 'auto' }} onClick={exportCsv}>Exporter (Excel)</button>
        <button className="btn sm" onClick={() => window.print()}>Imprimer / PDF</button>
      </div>
      <header className="report-head"><div /><div className="t"><h2>Suivi budgétaire · {data.name}{data.section ? ` · ${data.section.code}` : ''}</h2><div>du 1er janvier au {new Date(data.to).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' })}</div></div><div className="e">Montants en FCFA</div></header>
      {data.section && <p className="small muted" style={{ margin: 0 }}>Budget de la section {data.section.code} · {data.section.name} (axe {data.section.axisName}) : le réalisé est la part ventilée sur cette section.</p>}
      {data.alerts.length > 0 && <div className="alert warn budget-alerts">
        <b>{data.alerts.length} point{data.alerts.length > 1 ? 's' : ''} d'attention</b>
        <ul>{data.alerts.map((a: any) => <li key={a.kind + a.account}><code className="k">{a.account}</code> {a.name} : {a.kind === 'over' ? <>dépassement de <b>{money(a.amount)}</b> sur le budget à date</> : <><b>{money(a.amount)}</b> de charges hors budget</>}</li>)}</ul>
      </div>}
      {!data.rows.length && !data.unbudgeted.length
        ? <div className="card muted" style={{ textAlign: 'center' }}>Ce budget n'a pas encore de ligne : passez à la « Saisie ».</div>
        : <div className="table-wrap"><table className="budget-table">
          <thead><tr><th>Compte</th><th>Intitulé</th><th className="n">Budget annuel</th><th className="n">Budget à fin {MONTHS[m - 1].toLowerCase()}</th><th className="n">Réalisé</th><th className="n" title="Positif : charge sous le budget ou produit au-dessus">Écart</th><th style={{ width: 150 }}>Réalisation</th></tr></thead>
          <tbody>
            <tr className="head"><td colSpan={7}>Produits</td></tr>
            {income.map(row)}{outIncome.map(out)}
            {totalRow('Total produits', data.totals.income)}
            <tr className="head"><td colSpan={7}>Charges</td></tr>
            {charges.map(row)}{outCharges.map(out)}
            {totalRow('Total charges', data.totals.charges)}
          </tbody>
          <tfoot>{totalRow('Résultat', data.totals.result, true)}</tfoot>
        </table></div>}
      <p className="small muted no-print" style={{ margin: 0 }}>Réalisé : écritures validées du 1er janvier à la date d'arrêté, hors écriture de clôture. Chaque compte va à la ligne budgétée la plus précise (622 couvre 622100…) ; un compte sans ligne est « hors budget ». Cliquez une ligne pour le détail mensuel.</p>
    </div>
  );
}

function Gauge({ rate, kind }: { rate: number | null; kind: 'income' | 'charge' }) {
  if (rate === null) return <span className="muted small">—</span>;
  const tone = kind === 'charge' ? (rate > 100 ? 'crit' : rate >= 90 ? 'warn' : 'ok') : (rate >= 100 ? 'ok' : rate >= 80 ? 'warn' : 'crit');
  return <div className={`gauge ${tone}`} title={pct(rate)}><span style={{ width: `${Math.min(rate, 100)}%` }} /><b>{pct(rate)}</b></div>;
}

function Monthly({ budget, actual, upTo }: { budget: number[]; actual: number[]; upTo: number }) {
  return (
    <table className="budget-monthly">
      <thead><tr><th />{MONTHS.map((n, i) => <th key={n} className={`n${i >= upTo ? ' muted' : ''}`}>{n}</th>)}</tr></thead>
      <tbody>
        <tr><td>Budget</td>{budget.map((v, i) => <td key={i} className={`n${i >= upTo ? ' muted' : ''}`}>{v ? Math.round(v).toLocaleString('fr-FR') : '—'}</td>)}</tr>
        <tr><td>Réalisé</td>{actual.map((v, i) => <td key={i} className={`n${i >= upTo ? ' muted' : ''}`}>{v ? Math.round(v).toLocaleString('fr-FR') : '—'}</td>)}</tr>
      </tbody>
    </table>
  );
}

/* ---------- Saisie ---------- */

type GridLine = { key: number; account: string; months: string[] };
let seq = 0;

function BudgetGrid({ id, editable, accounts, onSaved }: { id: string; editable: boolean; accounts: any[]; onSaved: () => void }) {
  const [data, setData] = useState<any>(null);
  const [lines, setLines] = useState<GridLine[]>([]);
  const [dirty, setDirty] = useState(false);
  const { busy, error, run, setError } = useAction();
  useEffect(() => {
    api<any>(`/company/accounting/budgets/${id}`).then((d) => { setData(d); setLines(d.lines.map((l: any) => ({ key: ++seq, account: l.account, months: l.months.map((v: number) => (v ? String(v) : '')) }))); setDirty(false); }, (e) => setError(e.message));
  }, [id]); // eslint-disable-line
  const nameOf = useMemo(() => (code: string) => {
    if (!/^[678]\d{1,5}$/.test(code)) return '';
    const six = code.replace(/0+$/, '').padEnd(6, '0');
    return accounts.find((a) => a.code === six)?.name ?? '';
  }, [accounts]);
  const set = (key: number, patch: Partial<GridLine>) => { setLines(lines.map((l) => (l.key === key ? { ...l, ...patch } : l))); setDirty(true); };
  const total = (l: GridLine) => l.months.reduce((s, v) => s + (Number(v) || 0), 0);
  /** Un total annuel saisi se répartit en douzièmes (l'arrondi va sur décembre). */
  const spread = (l: GridLine, annual: number) => {
    const base = Math.floor(annual / 12);
    set(l.key, { months: Array.from({ length: 12 }, (_, i) => String(i === 11 ? annual - base * 11 : base)) });
  };
  const save = () => run(async () => {
    const body = lines.filter((l) => l.account.trim()).map((l) => ({ account: l.account.trim(), months: l.months.map((v) => Number(v) || 0) }));
    await api(`/company/accounting/budgets/${id}/lines`, { method: 'PUT', body: { lines: body } });
    setDirty(false); onSaved();
  });
  if (!data) return <Alert>{error}</Alert>;
  const sorted = (kind: 'income' | 'charge') => lines.filter((l) => (/^7|^8[2468]/.test(l.account) ? 'income' : 'charge') === kind);
  const colTotal = (ls: GridLine[], i: number) => ls.reduce((s, l) => s + (Number(l.months[i]) || 0), 0);
  const section = (kind: 'income' | 'charge', label: string) => {
    const ls = sorted(kind);
    return <Fragment key={kind}>
      <tr className="head"><td colSpan={16}>{label}</td></tr>
      {ls.map((l) => (
        <tr key={l.key}>
          <td><input className="input mono" aria-label="Compte" style={{ width: 82 }} value={l.account} disabled={!editable} placeholder="622" onChange={(e) => set(l.key, { account: e.target.value.replace(/\D/g, '').slice(0, 6) })} /></td>
          <td className="small budget-name">{nameOf(l.account)}</td>
          {l.months.map((v, i) => <td key={i}><input className="input n" aria-label={`${MONTH_NAMES[i]} ${l.account}`} inputMode="numeric" value={v} disabled={!editable} onChange={(e) => set(l.key, { months: l.months.map((x, j) => (j === i ? e.target.value.replace(/[^\d.]/g, '') : x)) })} /></td>)}
          <td><input key={total(l)} className="input n total" aria-label={`Total annuel ${l.account}`} title="Saisir un total annuel le répartit également sur les douze mois" inputMode="numeric" disabled={!editable} defaultValue={total(l) || ''}
            onBlur={(e) => { const v = Math.round(Number(e.target.value.replace(/[\s\u202f]/g, '').replace(',', '.')) || 0); if (v !== Math.round(total(l))) spread(l, v); }}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); (e.target as HTMLInputElement).blur(); } }} /></td>
          <td>{editable && <button type="button" className="btn sm" aria-label="Retirer la ligne" onClick={() => { setLines(lines.filter((x) => x.key !== l.key)); setDirty(true); }}>✕</button>}</td>
        </tr>))}
      {ls.length > 0 && <tr className="sub"><td colSpan={2}>Total {label.toLowerCase()}</td>{MONTHS.map((_, i) => <td key={i} className="n">{Math.round(colTotal(ls, i)).toLocaleString('fr-FR')}</td>)}<td className="n">{money(ls.reduce((s, l) => s + total(l), 0))}</td><td /></tr>}
    </Fragment>;
  };
  const bad = lines.filter((l) => l.account && !/^[678]\d{1,5}$/.test(l.account));
  return (
    <div className="budget-grid">
      <Alert>{error}</Alert>
      {!editable && <Alert kind="info">{data.archivedAt ? 'Budget archivé : rétablissez-le pour le modifier.' : 'Lecture seule.'}</Alert>}
      {bad.length > 0 && <Alert kind="warn">Compte invalide : {bad.map((l) => l.account).join(', ')}. Un compte ou une racine de charge ou de produit commence par 6, 7 ou 8 et compte 2 à 6 chiffres.</Alert>}
      <div className="table-wrap"><table>
        <thead><tr><th>Compte</th><th>Intitulé</th>{MONTHS.map((n) => <th key={n} className="n">{n}</th>)}<th className="n">Total</th><th /></tr></thead>
        <tbody>{section('income', 'Produits')}{section('charge', 'Charges')}</tbody>
      </table></div>
      {editable && <div className="row" style={{ gap: 8 }}>
        <button type="button" className="btn" onClick={() => { setLines([...lines, { key: ++seq, account: '', months: Array(12).fill('') }]); setDirty(true); }}>+ Ajouter une ligne</button>
        <span className="small muted">Un compte (601000) ou une racine (60, 622), qui couvre tous ses sous-comptes. Saisir le total annuel le répartit sur les douze mois.</span>
        <button className="btn primary" style={{ marginLeft: 'auto' }} disabled={busy || !dirty || bad.length > 0} onClick={save}>{dirty ? 'Enregistrer' : 'Enregistré'}</button>
      </div>}
    </div>
  );
}

