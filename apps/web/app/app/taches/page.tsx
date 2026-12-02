'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { date } from '@/lib/format';
import { useSession } from '@/components/session';
import { Alert, Pill, useAction } from '@/components/ui';

type View = 'mine' | 'delegated' | 'done';
const VIEWS: [View, string][] = [['mine', 'À faire'], ['delegated', 'Confiées'], ['done', 'Terminées']];
const PRIORITY: Record<string, [string, 'crit' | 'mute' | undefined]> = { high: ['Haute', 'crit'], normal: ['Normale', undefined], low: ['Basse', 'mute'] };
const today = () => new Date().toISOString().slice(0, 10);
const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

/** Groupe d'échéance d'une tâche à faire : en retard, aujourd'hui, à venir, sans date. */
function bucket(t: any) {
  if (!t.dueDate) return 'Sans échéance';
  if (t.dueDate < today()) return 'En retard';
  if (t.dueDate === today()) return "Aujourd'hui";
  return 'À venir';
}
const BUCKETS = ['En retard', "Aujourd'hui", 'À venir', 'Sans échéance'];

function Due({ t }: { t: any }) {
  if (!t.dueDate) return null;
  if (t.done) return <span className="small muted">échéance {date(t.dueDate)}</span>;
  if (t.overdue) return <Pill tone="crit">En retard · {date(t.dueDate)}</Pill>;
  if (t.dueDate === today()) return <Pill tone="warn">Aujourd'hui</Pill>;
  if (t.dueDate === tomorrow()) return <Pill>Demain</Pill>;
  return <span className="small muted">pour le {date(t.dueDate)}</span>;
}

/**
 * Tâches : ma liste (ce que je dois faire, y compris ce qu'on m'a confié), les tâches que j'ai confiées à d'autres,
 * et celles qui sont terminées. Une tâche s'ouvre pour ses sous-tâches et ses commentaires.
 */
export default function TasksPage() {
  const { me, ctx } = useSession();
  const writable = !ctx?.readOnly;
  const [view, setView] = useState<View>('mine');
  const [rows, setRows] = useState<any[] | null>(null);
  const [people, setPeople] = useState<{ id: string; name: string }[]>([]);
  const [draft, setDraft] = useState({ title: '', assigneeId: '', dueDate: '', priority: 'normal' });
  const [open, setOpen] = useState<any>(null);
  const { busy, error, run } = useAction();

  const load = useCallback(() => api(`/company/tasks?view=${view}`).then(setRows), [view]);
  useEffect(() => { setRows(null); run(load); }, [load]); // eslint-disable-line
  useEffect(() => { api('/company/tasks/people').then(setPeople, () => {}); }, []);

  const add = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      await api('/company/tasks', { body: { title: draft.title, priority: draft.priority, dueDate: draft.dueDate || null, assigneeId: draft.assigneeId || null } });
      setDraft({ ...draft, title: '' });
      if (draft.assigneeId && draft.assigneeId !== me.user.id && view !== 'delegated') setView('delegated'); else await load();
    });
  };
  const toggle = (t: any) => run(async () => { await api(`/company/tasks/${t.id}`, { method: 'PATCH', body: { done: !t.done } }); await load(); });

  const groups = view === 'mine' ? BUCKETS.map((b) => [b, (rows ?? []).filter((t) => bucket(t) === b)] as const).filter(([, l]) => l.length) : [['', rows ?? []] as const];

  return (
    <>
      <div className="page-head"><div><h1>Tâches</h1><div className="small muted">Votre liste, et les tâches confiées à vos collègues</div></div></div>
      <Alert>{error}</Alert>

      {writable && <form className="card todo-add" onSubmit={add}>
        <input className="input todo-add-title" required maxLength={200} placeholder="Nouvelle tâche…" aria-label="Nouvelle tâche" value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
        <div className="todo-add-opts">
          <label className="field">Pour<select className="input" value={draft.assigneeId} onChange={(e) => setDraft({ ...draft, assigneeId: e.target.value })}>
            <option value="">Moi</option>{people.filter((p) => p.id !== me.user.id).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
          <label className="field">Échéance<input className="input" type="date" value={draft.dueDate} onChange={(e) => setDraft({ ...draft, dueDate: e.target.value })} /></label>
          <label className="field">Priorité<select className="input" value={draft.priority} onChange={(e) => setDraft({ ...draft, priority: e.target.value })}>
            {Object.entries(PRIORITY).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}</select></label>
          <button className="btn primary" disabled={busy || !draft.title.trim()}>Ajouter</button>
        </div>
      </form>}

      <div className="seg" role="group" aria-label="Liste affichée" style={{ justifySelf: 'start' }}>
        {VIEWS.map(([k, l]) => <button key={k} type="button" aria-pressed={view === k} onClick={() => setView(k)}>{l}</button>)}
      </div>

      {rows === null ? <p className="muted">Chargement…</p> : !rows.length ? (
        <div className="card todo-empty">{view === 'mine' ? 'Rien à faire pour l’instant. Ajoutez une tâche ci-dessus.' : view === 'delegated' ? 'Vous n’avez confié aucune tâche en cours.' : 'Aucune tâche terminée.'}</div>
      ) : groups.map(([g, list]) => (
        <section key={g || 'all'} className="todo-group">
          {g && <h2 className={g === 'En retard' ? 'todo-group-title late' : 'todo-group-title'}>{g} <span>{list.length}</span></h2>}
          <ul className="todo-list">
            {list.map((t: any) => (
              <li key={t.id} className={`todo-row${t.done ? ' done' : ''} p-${t.priority}`}>
                <button type="button" className="todo-check" disabled={!writable || busy} aria-pressed={t.done} aria-label={t.done ? `Rouvrir « ${t.title} »` : `Terminer « ${t.title} »`} onClick={() => toggle(t)}>{t.done ? '✓' : ''}</button>
                <button type="button" className="todo-main" onClick={() => setOpen(t)}>
                  <span className="todo-title">{t.title}</span>
                  <span className="todo-meta">
                    {t.priority !== 'normal' && <Pill tone={PRIORITY[t.priority][1]}>{PRIORITY[t.priority][0]}</Pill>}
                    <Due t={t} />
                    {t.items > 0 && <span className="small muted">☑ {t.itemsDone}/{t.items}</span>}
                    {t.comments > 0 && <span className="small muted">💬 {t.comments}</span>}
                    {!t.mine && <span className="small muted">→ {t.assignee.name}</span>}
                    {t.mine && !t.owner && <span className="small muted">de {t.createdBy.name}</span>}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}

      {open && <TaskDetail id={open.id} people={people} writable={writable} onClose={(changed) => { setOpen(null); if (changed) load(); }} />}
    </>
  );
}

/** Détail d'une tâche : champs (modifiables par son créateur), sous-tâches, commentaires. */
function TaskDetail({ id, people, writable, onClose }: { id: string; people: { id: string; name: string }[]; writable: boolean; onClose: (changed: boolean) => void }) {
  const [t, setT] = useState<any>(null);
  const [form, setForm] = useState<any>(null);
  const [item, setItem] = useState('');
  const [comment, setComment] = useState('');
  const [changed, setChanged] = useState(false);
  const { busy, error, run } = useAction();
  const apply = (r: any) => { setT(r); setForm({ title: r.title, notes: r.notes ?? '', priority: r.priority, dueDate: r.dueDate ?? '', assigneeId: r.assignee.id }); };
  const act = (fn: () => Promise<any>) => run(async () => { apply(await fn()); setChanged(true); });
  useEffect(() => { run(async () => apply(await api(`/company/tasks/${id}`))); }, [id]); // eslint-disable-line

  const close = () => onClose(changed);
  if (!t) return <div className="modal-back" onClick={close}><div className="modal"><p className="muted">Chargement…</p><Alert>{error}</Alert></div></div>;
  const edit = writable && t.owner;
  const dirty = edit && (form.title !== t.title || form.notes !== (t.notes ?? '') || form.priority !== t.priority || form.dueDate !== (t.dueDate ?? '') || form.assigneeId !== t.assignee.id);

  return (
    <div className="modal-back" onClick={close}>
      <div className="modal todo-detail" role="dialog" aria-modal="true" aria-labelledby="task-title" onClick={(e) => e.stopPropagation()}>
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <div className="small muted">Créée par {t.owner ? 'vous' : t.createdBy.name} le {date(t.createdAt)}{t.mine ? '' : ` · confiée à ${t.assignee.name}`}</div>
          {t.done ? <Pill tone="ok">Terminée</Pill> : t.overdue ? <Pill tone="crit">En retard</Pill> : null}
        </div>
        {edit ? <input id="task-title" className="input todo-detail-title" maxLength={200} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} aria-label="Titre de la tâche" />
          : <h2 id="task-title" style={{ margin: 0 }}>{t.title}</h2>}
        <Alert>{error}</Alert>

        {edit ? <>
          <div className="grid2">
            <label className="field">Confiée à<select className="input" value={form.assigneeId} onChange={(e) => setForm({ ...form, assigneeId: e.target.value })}>
              {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
            <label className="field">Échéance<input className="input" type="date" value={form.dueDate} onChange={(e) => setForm({ ...form, dueDate: e.target.value })} /></label>
            <label className="field">Priorité<select className="input" value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })}>
              {Object.entries(PRIORITY).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}</select></label>
          </div>
          <label className="field">Notes<textarea className="input" rows={3} maxLength={4000} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} placeholder="Précisions, contexte…" /></label>
          {dirty && <div className="row"><button type="button" className="btn primary" disabled={busy || !form.title.trim()} onClick={() => act(() => api(`/company/tasks/${t.id}`, { method: 'PATCH', body: { title: form.title, notes: form.notes || null, priority: form.priority, dueDate: form.dueDate || null, assigneeId: form.assigneeId } }))}>Enregistrer les modifications</button></div>}
        </> : <>
          <div className="row small">
            <Pill tone={PRIORITY[t.priority][1]}>Priorité {PRIORITY[t.priority][0].toLowerCase()}</Pill>
            {t.dueDate && <span className="muted">Échéance : {date(t.dueDate)}</span>}
          </div>
          {t.notes && <p className="todo-notes">{t.notes}</p>}
        </>}

        <section className="todo-sub">
          <h3>Sous-tâches {t.items > 0 && <span className="muted small">{t.itemsDone}/{t.items}</span>}</h3>
          {t.items > 0 && <div className="todo-progress" aria-hidden="true"><span style={{ width: `${(t.itemsDone / t.items) * 100}%` }} /></div>}
          <ul className="todo-checklist">
            {t.checklist.map((i: any) => (
              <li key={i.id}>
                <label><input type="checkbox" checked={i.done} disabled={!writable || busy} onChange={() => act(() => api(`/company/tasks/${t.id}/items/${i.id}`, { method: 'PATCH', body: { done: !i.done } }))} />
                  <span className={i.done ? 'done' : ''}>{i.label}</span></label>
                {writable && <button type="button" className="btn sm" aria-label={`Supprimer « ${i.label} »`} disabled={busy} onClick={() => act(() => api(`/company/tasks/${t.id}/items/${i.id}`, { method: 'DELETE' }))}>×</button>}
              </li>
            ))}
          </ul>
          {writable && <form className="row" onSubmit={(e) => { e.preventDefault(); act(async () => { const r = await api(`/company/tasks/${t.id}/items`, { body: { label: item } }); setItem(''); return r; }); }}>
            <input className="input" style={{ flex: 1, minWidth: 160 }} maxLength={200} placeholder="Ajouter une sous-tâche" value={item} onChange={(e) => setItem(e.target.value)} />
            <button className="btn" disabled={busy || !item.trim()}>Ajouter</button></form>}
        </section>

        <section className="todo-sub">
          <h3>Commentaires</h3>
          {!t.thread.length && <p className="small muted" style={{ margin: 0 }}>Aucun commentaire.</p>}
          <ul className="todo-thread">
            {t.thread.map((c: any) => (
              <li key={c.id} className={c.mine ? 'mine' : ''}>
                <div className="small muted">{c.mine ? 'Vous' : c.author.name} · {new Date(c.createdAt).toLocaleString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</div>
                <div className="todo-bubble">{c.body}</div>
              </li>
            ))}
          </ul>
          {writable && <form className="row" onSubmit={(e) => { e.preventDefault(); act(async () => { const r = await api(`/company/tasks/${t.id}/comments`, { body: { body: comment } }); setComment(''); return r; }); }}>
            <input className="input" style={{ flex: 1, minWidth: 160 }} maxLength={2000} placeholder="Écrire un commentaire" value={comment} onChange={(e) => setComment(e.target.value)} />
            <button className="btn" disabled={busy || !comment.trim()}>Envoyer</button></form>}
        </section>

        <div className="row">
          {writable && <button type="button" className="btn primary" disabled={busy} onClick={() => act(() => api(`/company/tasks/${t.id}`, { method: 'PATCH', body: { done: !t.done } }))}>{t.done ? 'Rouvrir la tâche' : 'Marquer comme terminée'}</button>}
          {writable && t.owner && <button type="button" className="btn danger" disabled={busy} onClick={() => { if (window.confirm(`Supprimer la tâche « ${t.title} » ?`)) run(async () => { await api(`/company/tasks/${t.id}`, { method: 'DELETE' }); onClose(true); }); }}>Supprimer</button>}
          <button type="button" className="btn" onClick={close}>Fermer</button>
        </div>
      </div>
    </div>
  );
}
