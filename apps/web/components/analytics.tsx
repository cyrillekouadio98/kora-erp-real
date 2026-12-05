'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { downloadCsv } from '@/lib/import-files';
import { Alert, Field, Pill, useAction } from '@/components/ui';

type Period = { from: string; to: string };
const amount = (n: number) => (n ? money(n) : '');

/** Axes analytiques actifs, rechargés sur demande ; l'axe choisi est retenu d'un écran à l'autre. */
function useAxes(version = 0) {
  const [axes, setAxes] = useState<any[] | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => api<any[]>('/company/accounting/analytics/axes').then(setAxes, (e) => setError(e.message)), []);
  useEffect(() => { load(); }, [load, version]);
  return { axes, error, reload: load };
}
function useAxisChoice(axes: any[] | null) {
  const active = (axes ?? []).filter((a) => !a.archivedAt);
  const [axisId, setAxisId] = useState(() => (typeof window !== 'undefined' && localStorage.getItem('kora.analytics.axis')) || '');
  const current = active.find((a) => a.id === axisId) ?? active[0];
  const choose = (id: string) => { setAxisId(id); localStorage.setItem('kora.analytics.axis', id); };
  return { active, axis: current, choose };
}
function AxisPicker({ active, axis, choose }: ReturnType<typeof useAxisChoice>) {
  return (
    <label className="field">Axe
      <select className="input" value={axis?.id ?? ''} onChange={(e) => choose(e.target.value)}>
        {active.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
  );
}
const NoAxis = () => <div className="card muted" style={{ textAlign: 'center' }}>Aucun axe analytique. Créez-en un dans « Analytique › Axes et sections » (par exemple Activité, Projet ou Agence), avec ses sections.</div>;

/* ---------- Résultat analytique ---------- */

export function AnalyticsReport({ period, version }: { period: Period; version: number }) {
  const { axes, error: axesError } = useAxes(version);
  const choice = useAxisChoice(axes);
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!choice.axis) return;
    let live = true;
    api(`/company/accounting/analytics/report?axisId=${choice.axis.id}&from=${period.from}&to=${period.to}`).then((d) => live && setData(d), (e) => live && setError(e.message));
    return () => { live = false; };
  }, [choice.axis?.id, period.from, period.to, version]); // eslint-disable-line
  if (axes && !choice.active.length) return <NoAxis />;
  const charges = data?.groups.filter((g: any) => g.kind === 'charge') ?? [];
  const incomes = data?.groups.filter((g: any) => g.kind === 'income') ?? [];
  const cols = data ? [...data.columns, { id: 'total', code: 'Total', name: '', ...data.total }] : [];
  const sign = (kind: string, v: number) => (kind === 'charge' ? -v : v);
  const exportCsv = () => data && downloadCsv(`Resultat analytique ${data.axis.name} ${period.from} ${period.to}.csv`, [
    ['Rubrique', ...cols.map((c: any) => c.code ?? c.name)],
    ...incomes.map((g: any) => [`${g.code} ${g.label}`, ...cols.map((c: any) => c.groups[g.code])]),
    ['Total produits', ...cols.map((c: any) => c.income)],
    ...charges.map((g: any) => [`${g.code} ${g.label}`, ...cols.map((c: any) => sign('charge', c.groups[g.code]))]),
    ['Total charges', ...cols.map((c: any) => c.charges)],
    ['Résultat', ...cols.map((c: any) => c.result)],
  ]);
  return (
    <div className="report wide">
      <div className="row no-print" style={{ alignItems: 'flex-end' }}>
        <AxisPicker {...choice} />
        {data && <span className="small" style={{ paddingBottom: 10 }}>Ventilé à <Pill tone={data.coverage >= 95 ? 'ok' : data.coverage >= 70 ? 'warn' : 'crit'}>{data.coverage} %</Pill></span>}
        <button className="btn sm" style={{ marginLeft: 'auto' }} disabled={!data} onClick={exportCsv}>Exporter (Excel)</button>
        <button className="btn sm" onClick={() => window.print()}>Imprimer / PDF</button>
      </div>
      <header className="report-head"><div /><div className="t"><h2>Résultat analytique{data ? ` · ${data.axis.name}` : ''}</h2><div>du {date(period.from)} au {date(period.to)}</div></div><div className="e">Montants en FCFA</div></header>
      <Alert>{axesError || error}</Alert>
      {data && <div className="table-wrap"><table className="analytic">
        <thead><tr><th>Rubrique</th>{cols.map((c: any) => <th key={c.id ?? 'none'} className={`n${c.id === null ? ' none' : ''}`} title={c.name}>{c.code ?? c.name}{c.code && c.name && <div className="small muted" style={{ textTransform: 'none', letterSpacing: 0, fontWeight: 500 }}>{c.name}</div>}</th>)}</tr></thead>
        <tbody>
          {incomes.map((g: any) => <tr key={g.code}><td><code className="k">{g.code}</code> {g.label}</td>{cols.map((c: any) => <td key={c.id ?? 'none'} className="n">{amount(c.groups[g.code])}</td>)}</tr>)}
          <tr className="sub"><td>Total produits</td>{cols.map((c: any) => <td key={c.id ?? 'none'} className="n">{money(c.income)}</td>)}</tr>
          {charges.map((g: any) => <tr key={g.code}><td><code className="k">{g.code}</code> {g.label}</td>{cols.map((c: any) => <td key={c.id ?? 'none'} className="n">{amount(sign('charge', c.groups[g.code]))}</td>)}</tr>)}
          <tr className="sub"><td>Total charges</td>{cols.map((c: any) => <td key={c.id ?? 'none'} className="n">{money(c.charges)}</td>)}</tr>
        </tbody>
        <tfoot><tr><td>Résultat</td>{cols.map((c: any) => <td key={c.id ?? 'none'} className={`n ${c.result < 0 ? 'neg' : ''}`}>{money(c.result)}</td>)}</tr></tfoot>
      </table></div>}
      {data && !data.groups.length && <div className="card muted" style={{ textAlign: 'center' }}>Aucune charge ni aucun produit validé sur cette période.</div>}
      <p className="small muted no-print" style={{ margin: 0 }}>La colonne « Non ventilé » reprend ce qui n'est affecté à aucune section : ventilez-le dans « Analytique › Ventilation ». Le total égale le compte de résultat de la période.</p>
    </div>
  );
}

/* ---------- Ventilation ---------- */

export function AnalyticsAllocation({ period, editable, version, onChange }: { period: Period; editable: boolean; version: number; onChange: () => void }) {
  const { axes, error: axesError } = useAxes(version);
  const choice = useAxisChoice(axes);
  const [show, setShow] = useState<'open' | 'all'>('open');
  const [q, setQ] = useState('');
  const [lines, setLines] = useState<any[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [section, setSection] = useState('');
  const [split, setSplit] = useState<any>(null);
  const [notice, setNotice] = useState('');
  const { busy, error, run, setError } = useAction();
  const sections = (choice.axis?.sections ?? []).filter((s: any) => !s.archivedAt);
  const load = useCallback(() => {
    if (!choice.axis) return;
    const p = new URLSearchParams({ axisId: choice.axis.id, from: period.from, to: period.to, show, ...(q.trim() ? { q: q.trim() } : {}) });
    api<any[]>(`/company/accounting/analytics/lines?${p}`).then((l) => { setLines(l); setSelected(new Set()); }, (e) => setError(e.message));
  }, [choice.axis?.id, period.from, period.to, show, q]); // eslint-disable-line
  useEffect(() => { const h = setTimeout(load, 250); return () => clearTimeout(h); }, [load, version]);
  useEffect(() => { if (!sections.some((s: any) => s.id === section)) setSection(sections[0]?.id ?? ''); }, [choice.axis?.id, sections.length]); // eslint-disable-line
  if (axes && !choice.active.length) return <NoAxis />;
  const toggle = (id: string) => { const s = new Set(selected); if (s.has(id)) s.delete(id); else s.add(id); setSelected(s); };
  const all = !!lines?.length && lines.every((l) => selected.has(l.id));
  const total = (lines ?? []).filter((l) => selected.has(l.id)).reduce((s, l) => s + l.amount, 0);
  const affect = () => run(async () => {
    const r = await api<any>('/company/accounting/analytics/allocate', { body: { axisId: choice.axis.id, sectionId: section, lineIds: [...selected] } });
    setNotice(`${r.lines} ligne(s) affectée(s) à ${sections.find((s: any) => s.id === section)?.code}.`); load(); onChange();
  });
  const applyRules = () => run(async () => {
    const r = await api<any>('/company/accounting/analytics/rules/apply', { body: { axisId: choice.axis.id, from: period.from, to: period.to } });
    setNotice(`Règles appliquées : ${r.lines} ligne(s) ventilée(s), ${r.remaining} sans règle.`); load(); onChange();
  });
  return (
    <div className="analytic-alloc">
      <div className="row no-print" style={{ alignItems: 'flex-end', gap: 10 }}>
        <AxisPicker {...choice} />
        <label className="field">Lignes
          <select className="input" value={show} onChange={(e) => setShow(e.target.value as any)}>
            <option value="open">À ventiler</option><option value="all">Toutes</option></select></label>
        <Field label="Rechercher" placeholder="Libellé, n° d'écriture…" value={q} onChange={(e) => setQ(e.target.value)} />
        {editable && !!choice.axis?.rules.length && <button className="btn" disabled={busy} onClick={applyRules} title="Ventile selon les règles par compte les lignes de la période qui ne le sont pas encore">Appliquer les règles ({choice.axis.rules.length})</button>}
      </div>
      <Alert>{axesError || (!split && error)}</Alert>
      {notice && <Alert kind="ok">{notice}</Alert>}
      {choice.axis && !sections.length && <Alert kind="warn">L'axe « {choice.axis.name} » n'a pas encore de section : ajoutez-en dans « Axes et sections ».</Alert>}
      {lines && <div className="table-wrap"><table>
        <thead><tr>
          {editable && <th style={{ width: 32 }}><input type="checkbox" aria-label="Tout sélectionner" checked={all} onChange={() => setSelected(all ? new Set() : new Set(lines.map((l) => l.id)))} /></th>}
          <th>Date</th><th>Écriture</th><th>Compte</th><th>Libellé</th><th className="n">Montant</th><th>Sections</th><th className="n">Reste</th>{editable && <th />}</tr></thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.id} className={selected.has(l.id) ? 'selected' : undefined}>
              {editable && <td><input type="checkbox" aria-label={`Sélectionner ${l.label}`} checked={selected.has(l.id)} onChange={() => toggle(l.id)} /></td>}
              <td style={{ whiteSpace: 'nowrap' }}>{date(l.date)}</td><td className="small" style={{ whiteSpace: 'nowrap' }}>{l.number}</td>
              <td><code className="k">{l.account}</code></td><td className="small">{l.label}</td>
              <td className="n" style={{ whiteSpace: 'nowrap' }}>{l.kind === 'charge' ? '' : '+'}{money(l.amount)}</td>
              <td>{l.parts.map((p: any) => <Pill key={p.sectionId} tone={p.auto ? 'mute' : 'ok'}>{p.code}{p.amount !== l.amount ? ` ${money(p.amount)}` : ''}</Pill>)}</td>
              <td className="n" style={{ whiteSpace: 'nowrap' }}>{l.open ? money(l.open) : <span className="muted">—</span>}</td>
              {editable && <td><button className="btn sm" disabled={!sections.length} onClick={() => { setError(''); setSplit({ line: l, parts: l.parts.length ? l.parts.map((p: any) => ({ sectionId: p.sectionId, amount: String(p.amount) })) : [{ sectionId: sections[0]?.id ?? '', amount: String(l.amount) }] }); }}>Répartir</button></td>}
            </tr>))}
          {!lines.length && <tr><td colSpan={editable ? 9 : 7} className="muted" style={{ textAlign: 'center', padding: 24 }}>{show === 'open' ? 'Toutes les charges et tous les produits de la période sont ventilés sur cet axe.' : 'Aucune charge ni aucun produit validé sur cette période.'}</td></tr>}
        </tbody>
      </table></div>}
      {editable && selected.size > 0 && (
        <div className="lettering-bar">
          <span><b>{selected.size}</b> ligne(s) · {money(total)}</span>
          <label className="row small" style={{ gap: 6 }}>Affecter à
            <select className="input" style={{ width: 'auto' }} value={section} onChange={(e) => setSection(e.target.value)}>
              {sections.map((s: any) => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}</select></label>
          <button className="btn primary" disabled={busy || !section} onClick={affect}>Affecter</button>
          <button className="btn" onClick={() => setSelected(new Set())}>Annuler</button>
        </div>)}
      {split && (
        <div className="modal-back" onClick={() => setSplit(null)}>
          <form className="modal" style={{ width: 'min(560px, 96vw)' }} onClick={(e) => e.stopPropagation()} onSubmit={(e) => {
            e.preventDefault();
            run(async () => {
              await api(`/company/accounting/analytics/lines/${split.line.id}`, { method: 'PUT', body: { axisId: choice.axis.id, parts: split.parts.filter((p: any) => p.sectionId && Number(p.amount) > 0).map((p: any) => ({ sectionId: p.sectionId, amount: Number(p.amount) })) } });
              setSplit(null); load(); onChange();
            });
          }}>
            <h2 style={{ margin: 0 }}>Répartir la ligne</h2>
            <p className="small muted" style={{ margin: 0 }}>{date(split.line.date)} · {split.line.number} · <code className="k">{split.line.account}</code> {split.line.label} · <b>{money(split.line.amount)}</b></p>
            <Alert>{error}</Alert>
            {split.parts.map((p: any, i: number) => (
              <div key={i} className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
                <label className="field" style={{ flex: 2 }}>Section
                  <select className="input" value={p.sectionId} onChange={(e) => setSplit({ ...split, parts: split.parts.map((x: any, j: number) => (j === i ? { ...x, sectionId: e.target.value } : x)) })}>
                    {sections.map((s: any) => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}</select></label>
                <Field label="Montant" type="number" min={0} step="any" value={p.amount} onChange={(e) => setSplit({ ...split, parts: split.parts.map((x: any, j: number) => (j === i ? { ...x, amount: e.target.value } : x)) })} />
                <span className="small muted" style={{ paddingBottom: 10, minWidth: 44 }}>{split.line.amount ? `${Math.round((Number(p.amount || 0) / split.line.amount) * 100)} %` : ''}</span>
                <button type="button" className="btn sm" aria-label="Retirer" onClick={() => setSplit({ ...split, parts: split.parts.filter((_: any, j: number) => j !== i) })}>✕</button>
              </div>))}
            {(() => {
              const used = split.parts.reduce((s: number, p: any) => s + Number(p.amount || 0), 0), rest = Math.round((split.line.amount - used) * 100) / 100;
              return <div className="row" style={{ justifyContent: 'space-between' }}>
                <button type="button" className="btn sm" onClick={() => setSplit({ ...split, parts: [...split.parts, { sectionId: sections.find((s: any) => !split.parts.some((p: any) => p.sectionId === s.id))?.id ?? sections[0]?.id, amount: String(Math.max(0, rest)) }] })}>+ Ajouter une section</button>
                <span className="small">{rest === 0 ? <Pill tone="ok">Entièrement ventilée</Pill> : rest > 0 ? <>Reste non ventilé : <b>{money(rest)}</b></> : <Pill tone="crit">Dépasse de {money(-rest)}</Pill>}</span>
              </div>;
            })()}
            <div className="row" style={{ justifyContent: 'flex-end' }}><button type="button" className="btn" onClick={() => setSplit(null)}>Annuler</button><button className="btn primary" disabled={busy}>Enregistrer</button></div>
          </form>
        </div>)}
    </div>
  );
}

/* ---------- Axes, sections et règles ---------- */

export function AnalyticsSetup({ editable, accounts, onChange }: { editable: boolean; accounts: any[]; onChange: () => void }) {
  const [version, setVersion] = useState(0);
  const { axes, error: axesError } = useAxes(version);
  const choice = useAxisChoice(axes);
  const [showArchived, setShowArchived] = useState(false);
  const [axisName, setAxisName] = useState('');
  const [sec, setSec] = useState({ code: '', name: '' });
  const [rule, setRule] = useState({ account: '', sectionId: '' });
  const { busy, error, run } = useAction();
  const refresh = () => { setVersion((v) => v + 1); onChange(); };
  const axis = choice.axis;
  const sections = useMemo(() => (axis?.sections ?? []).filter((s: any) => showArchived || !s.archivedAt), [axis, showArchived]);
  const live = (axis?.sections ?? []).filter((s: any) => !s.archivedAt);
  const name = (code: string) => accounts.find((a) => a.code === code.padEnd(6, '0'))?.name ?? '';
  return (
    <div className="analytic-setup">
      <Alert>{axesError || error}</Alert>
      <div className="row" style={{ alignItems: 'flex-end', gap: 10 }}>
        {choice.active.length > 0 && <AxisPicker {...choice} />}
        {editable && <form className="row" style={{ gap: 6, alignItems: 'flex-end' }} onSubmit={(e) => { e.preventDefault(); run(async () => { const a = await api<any>('/company/accounting/analytics/axes', { body: { name: axisName } }); setAxisName(''); choice.choose(a.id); refresh(); }); }}>
          <Field label="Nouvel axe" placeholder="Activité, Projet, Agence…" required minLength={2} maxLength={60} value={axisName} onChange={(e) => setAxisName(e.target.value)} />
          <button className="btn" disabled={busy}>Créer l'axe</button></form>}
        {editable && axis && <button className="btn sm danger" style={{ marginLeft: 'auto' }} disabled={busy} onClick={() => { if (confirm(`Archiver l'axe « ${axis.name} » ? Sa ventilation reste enregistrée ; il ne sera plus proposé.`)) run(async () => { await api(`/company/accounting/analytics/axes/${axis.id}`, { method: 'PATCH', body: { archived: true } }); refresh(); }); }}>Archiver l'axe</button>}
      </div>
      {!axis && <NoAxis />}
      {axis && <div className="analytic-grid">
        <div className="card">
          <header className="row" style={{ justifyContent: 'space-between' }}><h2 style={{ fontSize: 15, margin: 0 }}>Sections de « {axis.name} »</h2>
            <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />Archivées</label></header>
          <table><tbody>
            {sections.map((s: any) => <tr key={s.id} className={s.archivedAt ? 'muted' : undefined}><td><code className="k">{s.code}</code></td><td>{s.name}</td>
              <td className="n">{editable && <button className="btn sm" disabled={busy} onClick={() => run(async () => { await api(`/company/accounting/analytics/sections/${s.id}`, { method: 'PATCH', body: { archived: !s.archivedAt } }); refresh(); })}>{s.archivedAt ? 'Rétablir' : 'Archiver'}</button>}</td></tr>)}
            {!sections.length && <tr><td className="muted">Aucune section.</td></tr>}
          </tbody></table>
          {editable && <form className="row" style={{ gap: 6, alignItems: 'flex-end', marginTop: 10 }} onSubmit={(e) => { e.preventDefault(); run(async () => { await api(`/company/accounting/analytics/axes/${axis.id}/sections`, { body: sec }); setSec({ code: '', name: '' }); refresh(); }); }}>
            <Field label="Code" placeholder="NORD" required maxLength={20} style={{ width: 110, textTransform: 'uppercase' }} value={sec.code} onChange={(e) => setSec({ ...sec, code: e.target.value })} />
            <Field label="Nom" placeholder="Agence Nord" required minLength={2} maxLength={80} value={sec.name} onChange={(e) => setSec({ ...sec, name: e.target.value })} />
            <button className="btn" disabled={busy}>Ajouter</button></form>}
        </div>
        <div className="card">
          <header><h2 style={{ fontSize: 15, margin: 0 }}>Règles de ventilation</h2>
            <p className="small muted" style={{ margin: '4px 0 0' }}>Un compte (ou une racine : 622 couvre 622100, 622200…) va toujours à la même section. « Appliquer les règles », dans Ventilation, affecte ainsi les lignes non encore ventilées.</p></header>
          <table><tbody>
            {axis.rules.map((r: any) => <tr key={r.id}><td><code className="k">{r.account}</code> <span className="small muted">{name(r.account)}</span></td><td>→ {live.find((s: any) => s.id === r.sectionId)?.code ?? axis.sections.find((s: any) => s.id === r.sectionId)?.code}</td>
              <td className="n">{editable && <button className="btn sm" disabled={busy} onClick={() => run(async () => { await api(`/company/accounting/analytics/rules/${r.id}`, { method: 'DELETE' }); refresh(); })}>Retirer</button>}</td></tr>)}
            {!axis.rules.length && <tr><td className="muted">Aucune règle.</td></tr>}
          </tbody></table>
          {editable && live.length > 0 && <form className="row" style={{ gap: 6, alignItems: 'flex-end', marginTop: 10 }} onSubmit={(e) => { e.preventDefault(); run(async () => { await api('/company/accounting/analytics/rules', { body: { axisId: axis.id, account: rule.account, sectionId: rule.sectionId || live[0].id } }); setRule({ account: '', sectionId: rule.sectionId }); refresh(); }); }}>
            <Field label="Compte" placeholder="622" required pattern="[678][0-9]{1,5}" title="Compte de charge ou de produit (6, 7 ou 8), 2 à 6 chiffres" style={{ width: 110 }} value={rule.account} onChange={(e) => setRule({ ...rule, account: e.target.value.trim() })} />
            <label className="field">Section<select className="input" value={rule.sectionId || live[0].id} onChange={(e) => setRule({ ...rule, sectionId: e.target.value })}>
              {live.map((s: any) => <option key={s.id} value={s.id}>{s.code} · {s.name}</option>)}</select></label>
            <button className="btn" disabled={busy}>Ajouter la règle</button></form>}
        </div>
      </div>}
    </div>
  );
}
