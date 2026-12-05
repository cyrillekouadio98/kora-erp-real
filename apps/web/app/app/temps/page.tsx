'use client';
import { Suspense, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { useSession } from '@/components/session';
import { RATE_SOURCES } from '@/components/project-form';
import { Alert, Pill, useAction } from '@/components/ui';

const iso = (d: Date) => d.toISOString().slice(0, 10);
const today = () => iso(new Date());
/** Lundi de la semaine d'une date (AAAA-MM-JJ). */
const monday = (d: string) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7)); return iso(x); };
const addDays = (d: string, n: number) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return iso(x); };
const DAYS = ['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];
const hours = (h: number) => `${h.toLocaleString('fr-FR')} h`;

export default function TimesheetPage() { return <Suspense><Timesheet /></Suspense>; }

/** Temps passés : chacun saisit ses heures par projet ; un responsable saisit pour l'équipe et fixe les coûts horaires. */
function Timesheet() {
  const { has, can, ctx } = useSession();
  const params = useSearchParams();
  const [tab, setTab] = useState<'time' | 'rates'>('time');
  const [week, setWeek] = useState(monday(today()));
  const [scope, setScope] = useState<'mine' | 'all'>('mine');
  const [data, setData] = useState<any>(null);
  const [projects, setProjects] = useState<any[]>([]);
  const [form, setForm] = useState({ projectId: params.get('project') ?? '', employeeId: '', date: today(), hours: '', note: '', billable: true });
  const [notice, setNotice] = useState('');
  const { busy, error, run } = useAction();
  const end = addDays(week, 6);
  const load = useCallback(async () => setData(await api(`/company/projects/time?scope=${scope}&from=${week}&to=${end}`)), [scope, week, end]);
  useEffect(() => { if (has('projects')) run(load); }, [load]); // eslint-disable-line
  useEffect(() => { if (has('projects')) api<any[]>('/company/projects/options').then(setProjects, () => {}); }, []); // eslint-disable-line
  // Responsable sans fiche employé : ses « propres » heures sont vides, on montre celles de l'équipe.
  useEffect(() => { if (data?.manager && !data.me && scope === 'mine') setScope('all'); }, [data]); // eslint-disable-line
  const project = projects.find((x) => x.id === form.projectId);
  useEffect(() => { if (project) setForm((f) => ({ ...f, billable: project.billingMode === 'time' })); }, [project?.id]); // eslint-disable-line

  if (!has('projects')) return <Alert kind="info">Les projets et le suivi du temps ne sont pas activés pour votre entreprise.</Alert>;
  const writable = !ctx?.readOnly;
  const canEnter = writable && data && (data.me || data.manager);
  const add = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      await api('/company/projects/time', { body: { projectId: form.projectId, date: form.date, hours: Number(form.hours), note: form.note || null, billable: form.billable,
        ...(form.employeeId ? { employeeId: form.employeeId } : {}) } });
      setNotice(`${hours(Number(form.hours))} enregistrée${Number(form.hours) >= 2 ? 's' : ''} le ${date(form.date)}${project ? ` sur ${project.number}` : ''}.`);
      setForm({ ...form, hours: '', note: '' });
      if (form.employeeId && form.employeeId !== data.me?.id && scope === 'mine') setScope('all');
      else if (form.date < week || form.date > end) setWeek(monday(form.date)); else await load();
    });
  };
  const remove = (id: string) => run(async () => { await api(`/company/projects/time/${id}`, { method: 'DELETE' }); await load(); });
  const days = Array.from({ length: 7 }, (_, i) => addDays(week, i));
  const total = data?.entries.reduce((s: number, e: any) => s + e.hours, 0) ?? 0;

  return (
    <>
      <div className="page-head"><div><h1>Temps passés</h1>
        <p className="small muted" style={{ margin: 0 }}>Saisissez chaque jour les heures passées sur chaque projet. Elles alimentent le coût des projets et, en régie, leur facturation.</p></div>
        <div className="row">
          {can('sales.read') && <Link className="btn" href="/app/ventes/projets">Projets</Link>}
          {can('sales.validate') && <div className="seg" role="group" aria-label="Vue">{[['time', 'Heures'], ['rates', 'Coûts horaires']].map(([k, l]) => (
            <button key={k} type="button" aria-pressed={tab === k} onClick={() => setTab(k as any)}>{l}</button>))}</div>}
        </div></div>
      <Alert>{error}</Alert>
      <Alert kind="ok">{notice}</Alert>

      {tab === 'rates' ? <CostRates /> : <>
        {data && !data.me && !data.manager && <Alert kind="info">Votre compte n&apos;est relié à aucune fiche employé : demandez à un responsable de vous relier depuis la fiche Employés pour saisir vos heures.</Alert>}
        {canEnter && (projects.length ? (
          <form className="card form" onSubmit={add}>
            <header><h2>Saisir des heures</h2></header>
            <div className="time-form">
              <label className="field">Projet<select className="input" required value={form.projectId} onChange={(e) => setForm({ ...form, projectId: e.target.value })}>
                <option value="">— Choisir —</option>{projects.map((x) => <option key={x.id} value={x.id}>{x.number} · {x.title} ({x.contactName})</option>)}</select></label>
              {data.manager && <label className="field">Employé<select className="input" value={form.employeeId} onChange={(e) => setForm({ ...form, employeeId: e.target.value })}>
                <option value="">{data.me ? `Moi (${data.me.name})` : '— Choisir —'}</option>{data.employees.filter((x: any) => x.id !== data.me?.id).map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>}
              <label className="field">Date<input className="input" type="date" required max={today()} value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} /></label>
              <label className="field">Heures<input className="input n" type="number" required min="0.25" max="24" step="0.25" value={form.hours} onChange={(e) => setForm({ ...form, hours: e.target.value })} style={{ width: 90 }} /></label>
              <label className="field" style={{ flex: 2 }}>Travail réalisé (facultatif)<input className="input" maxLength={300} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} placeholder="Ex. pose du carrelage, réunion de chantier" /></label>
            </div>
            <div className="row">
              <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={form.billable} onChange={(e) => setForm({ ...form, billable: e.target.checked })} /> Facturable au client</label>
              <button className="btn primary" disabled={busy || (data.manager && !data.me && !form.employeeId)}>Enregistrer</button>
            </div>
          </form>) : <Alert kind="info">Aucun projet en cours. {can('sales.create') && <Link href="/app/ventes/projets/nouveau">Créer un projet</Link>}</Alert>)}

        <section className="card">
          <header>
            <div className="row" style={{ gap: 8 }}>
              <button className="btn sm" onClick={() => setWeek(addDays(week, -7))} aria-label="Semaine précédente">←</button>
              <h2 style={{ margin: 0 }}>Semaine du {date(week)} au {date(end)}</h2>
              <button className="btn sm" onClick={() => setWeek(addDays(week, 7))} aria-label="Semaine suivante" disabled={addDays(week, 7) > today()}>→</button>
              {week !== monday(today()) && <button className="btn sm" onClick={() => setWeek(monday(today()))}>Cette semaine</button>}
            </div>
            <div className="row">
              <b>{hours(total)}</b>
              {data?.manager && <div className="seg" role="group" aria-label="Portée">{[['mine', 'Mes heures'], ['all', "Toute l'équipe"]].map(([k, l]) => (
                <button key={k} type="button" aria-pressed={scope === k} onClick={() => setScope(k as any)}>{l}</button>))}</div>}
            </div>
          </header>
          {!data ? <div className="muted small">Chargement…</div> : !data.entries.length ? <p className="small muted" style={{ margin: 0 }}>Aucune heure saisie cette semaine.</p>
            : <div className="table-wrap"><table>
              <thead><tr><th>Jour</th>{scope === 'all' && <th>Employé</th>}<th>Projet</th><th>Travail réalisé</th><th className="n">Heures</th><th /></tr></thead>
              <tbody>{days.slice().reverse().flatMap((d) => {
                const rows = data.entries.filter((e: any) => e.date === d);
                if (!rows.length) return [];
                const sum = rows.reduce((s: number, e: any) => s + e.hours, 0);
                return [
                  <tr key={d} className="time-day"><td colSpan={scope === 'all' ? 4 : 3}><b>{DAYS[(new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7]} {date(d)}</b></td><td className="n"><b>{hours(sum)}</b></td><td /></tr>,
                  ...rows.map((e: any) => (
                    <tr key={e.id}><td />{scope === 'all' && <td>{e.employee}</td>}
                      <td><Link href={`/app/ventes/projets/${e.project.id}`}>{e.project.number}</Link> <span className="small muted">{e.project.title}</span></td>
                      <td className="small">{e.note}{!e.billable && <> <Pill>non facturable</Pill></>}{e.invoiced && <> <Pill tone="ok">facturée</Pill></>}</td>
                      <td className="n">{hours(e.hours)}</td>
                      <td className="n">{writable && e.canDelete && <button className="btn sm danger" disabled={busy} onClick={() => remove(e.id)} aria-label="Supprimer la saisie">✕</button>}</td></tr>)),
                ];
              })}</tbody>
            </table></div>}
        </section>
      </>}
    </>
  );
}

/** Coût horaire de chaque employé (charges comprises) : saisi, ou estimé d'après la paie (coût employeur ÷ 173,33 h). */
function CostRates() {
  const { ctx } = useSession();
  const [rows, setRows] = useState<any[] | null>(null);
  const [edit, setEdit] = useState<Record<string, string>>({});
  const { busy, error, run } = useAction();
  useEffect(() => { run(async () => setRows(await api('/company/projects/cost-rates'))); }, []); // eslint-disable-line
  const save = (employeeId: string, hourlyCost: number | null) => run(async () => {
    setRows(await api(`/company/projects/cost-rates/${employeeId}`, { method: 'PUT', body: { hourlyCost } }));
    setEdit((e) => { const { [employeeId]: _, ...rest } = e; return rest; });
  });
  return (
    <section className="card">
      <header><h2>Coûts horaires</h2></header>
      <p className="small muted" style={{ margin: 0 }}>Le coût d&apos;une heure de chaque employé, charges comprises, sert à calculer le coût des projets. Sans saisie, Kora l&apos;estime d&apos;après le coût employeur du dernier bulletin validé, sinon d&apos;après le salaire fixe, divisé par 173,33 heures. Visible seulement des valideurs des ventes.</p>
      <Alert>{error}</Alert>
      {!rows ? <div className="muted small">Chargement…</div> : !rows.length ? <p className="small muted" style={{ margin: 0 }}>Aucun employé : créez d&apos;abord les fiches dans Employés.</p>
        : <div className="table-wrap"><table>
          <thead><tr><th>Employé</th><th className="n">Coût horaire</th><th>Origine</th><th /></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.employeeId}><td>{r.name}<div className="small muted">{r.jobTitle ?? r.number}</div></td>
              <td className="n">{edit[r.employeeId] !== undefined
                ? <input className="input n" type="number" min="0" step="any" autoFocus value={edit[r.employeeId]} onChange={(e) => setEdit({ ...edit, [r.employeeId]: e.target.value })} style={{ width: 120 }} aria-label={`Coût horaire de ${r.name}`} />
                : r.source === 'none' ? <span className="err-text">inconnu</span> : money(r.rate)}</td>
              <td className="small muted">{RATE_SOURCES[r.source]}</td>
              <td className="n"><div className="row" style={{ justifyContent: 'flex-end', flexWrap: 'nowrap' }}>{!ctx?.readOnly && (edit[r.employeeId] !== undefined
                ? <><button className="btn sm primary" disabled={busy || edit[r.employeeId] === ''} onClick={() => save(r.employeeId, Number(edit[r.employeeId]))}>Enregistrer</button><button className="btn sm" onClick={() => setEdit((e) => { const { [r.employeeId]: _, ...rest } = e; return rest; })}>Annuler</button></>
                : <><button className="btn sm" onClick={() => setEdit({ ...edit, [r.employeeId]: r.rate ? String(r.rate) : '' })}>Modifier</button>
                  {r.source === 'set' && <button className="btn sm" disabled={busy} onClick={() => save(r.employeeId, null)}>Estimer d&apos;après la paie</button>}</>)}</div></td></tr>))}</tbody>
        </table></div>}
    </section>
  );
}
