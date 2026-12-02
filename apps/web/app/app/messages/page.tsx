'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { date } from '@/lib/format';
import { useSession } from '@/components/session';
import { Alert, hue, Pill, useAction } from '@/components/ui';

const MAX = 5 * 1024 * 1024;
const TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
const KINDS: [string, string][] = [['all', 'Tout'], ['direct', 'Directs'], ['group', 'Groupes'], ['channel', 'Canaux']];
/** Prévient la pastille de la barre du haut qu'il faut relire les non-lus. */
const ping = () => window.dispatchEvent(new Event('kora:messages'));
const clock = (iso: string) => new Date(iso).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const time = (iso: string) => (new Date(iso).toDateString() === new Date().toDateString() ? clock(iso) : new Date(iso).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short' }));
const size = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} Ko` : `${(n / 1024 / 1024).toFixed(1).replace('.', ',')} Mo`);
const initials = (n: string) => n.split(/\s+/).filter(Boolean).map((x) => x[0]).slice(0, 2).join('').toUpperCase();
const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Photo trop lourde : réduite (2 000 px, JPEG) avant l'envoi ; un PDF passe tel quel s'il tient en 5 Mo. */
async function prepare(file: File): Promise<Blob> {
  if (!TYPES.includes(file.type)) throw new Error('Pièce jointe non reconnue : photo JPEG, PNG, WebP ou fichier PDF.');
  if (file.type === 'application/pdf' || file.size <= 1.5 * 1024 * 1024) {
    if (file.size > MAX) throw new Error('Pièce jointe trop lourde (5 Mo au plus).');
    return file;
  }
  const img = new Image();
  img.src = URL.createObjectURL(file);
  await img.decode().catch(() => { throw new Error('Photo illisible.'); });
  const scale = Math.min(1, 2000 / Math.max(img.width, img.height));
  const canvas = Object.assign(document.createElement('canvas'), { width: Math.round(img.width * scale), height: Math.round(img.height * scale) });
  canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
  URL.revokeObjectURL(img.src);
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.82));
  if (!blob || blob.size > MAX) throw new Error('Pièce jointe trop lourde (5 Mo au plus).');
  return blob;
}

/** Envoi binaire d'un fichier (corps brut, type dans l'en-tête). */
async function upload(path: string, file: File, extra: Record<string, string> = {}) {
  const blob = await prepare(file);
  const name = blob === file ? file.name : `${file.name.replace(/\.[^.]+$/, '')}.jpg`;
  const res = await fetch(`/api${path}?${new URLSearchParams({ name, ...extra })}`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': blob.type }, body: blob });
  if (!res.ok) {
    const e = (await res.json().catch(() => null))?.error ?? {};
    throw new ApiError(res.status, e.code ?? 'error', e.message ?? (res.status === 413 ? 'Pièce jointe trop lourde (5 Mo au plus).' : "L'envoi a échoué."));
  }
  return res.json();
}

/** Vignette d'une conversation : initiales d'une personne ou d'un groupe, dièse d'un canal. */
function Badge({ c, small }: { c: { kind: string; title: string }; small?: boolean }) {
  return <span className={`msg-ava${small ? ' sm' : ''}${c.kind === 'group' ? ' group' : c.kind === 'channel' ? ' channel' : ''}`} style={{ '--h': hue(c.title) } as React.CSSProperties} aria-hidden="true">
    {c.kind === 'channel' ? '#' : initials(c.title)}</span>;
}

function Files({ files }: { files: any[] }) {
  if (!files?.length) return null;
  return <div className="msg-files">{files.map((f) => f.mime.startsWith('image/')
    ? <a key={f.id} href={`/api${f.url}`} target="_blank" rel="noreferrer" className="msg-img"><img src={`/api${f.url}`} alt={f.name} loading="lazy" /></a>
    : <a key={f.id} href={`/api${f.url}`} target="_blank" rel="noreferrer" className="msg-doc"><span aria-hidden="true">PDF</span><span><b>{f.name}</b><small>{size(f.size)}</small></span></a>)}</div>;
}

/** Messagerie interne : messages directs entre employés, groupes, canaux, et annonces des responsables. */
export default function MessagesPage() {
  const { has, can, ctx } = useSession();
  const enabled = has('internal_messages') && can('messages.self');
  const [tab, setTab] = useState<'chats' | 'news'>('chats');
  const [filter, setFilter] = useState('all');
  const [data, setData] = useState<any>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [thread, setThread] = useState<any>(null);
  const [text, setText] = useState('');
  const [news, setNews] = useState<any>(null);
  const [form, setForm] = useState<{ title: string; body: string; files: File[] } | null>(null);
  const [neu, setNeu] = useState<{ mode: 'direct' | 'group' | 'channel'; q: string; picked: string[]; title: string; scope: 'company' | 'department'; department: string } | null>(null);
  const [dir, setDir] = useState<any[]>([]);
  const [info, setInfo] = useState<{ title: string; add: string[] } | null>(null);
  const [notice, setNotice] = useState('');
  const { busy, error, run, setError } = useAction();
  const scrollRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const write = !ctx?.readOnly;

  const load = useCallback(async () => setData(await api('/company/messages')), []);
  const loadThread = useCallback(async (id: string) => { setThread(await api(`/company/messages/conversations/${id}`)); ping(); }, []);
  const loadNews = useCallback(async () => setNews(await api('/company/messages/announcements')), []);
  const loadDir = useCallback(async () => setDir(await api('/company/messages/directory')), []);

  useEffect(() => { if (enabled) run(async () => { await Promise.all([load(), loadNews()]); }); }, [enabled]); // eslint-disable-line
  // Conversation ouverte : relue toutes les 15 secondes (nouveaux messages, « vu »).
  useEffect(() => {
    if (!sel) return;
    run(async () => { await loadThread(sel); await load(); });
    const h = setInterval(() => { if (!document.hidden) loadThread(sel).then(load).catch(() => {}); }, 15_000);
    return () => clearInterval(h);
  }, [sel]); // eslint-disable-line
  // Liste relue chaque minute même sans conversation ouverte.
  useEffect(() => {
    if (!enabled) return;
    const h = setInterval(() => { if (!document.hidden && !sel) load().catch(() => {}); }, 60_000);
    return () => clearInterval(h);
  }, [enabled, sel, load]);
  const toEnd = () => { const el = scrollRef.current; if (el) el.scrollTop = el.scrollHeight; };
  useEffect(toEnd, [thread?.messages?.length, thread?.conversation?.id]);

  if (!has('internal_messages')) return <Alert kind="warn">La messagerie interne n&apos;est pas activée pour votre entreprise. Contactez Kora ERP pour l&apos;activer.</Alert>;
  if (!can('messages.self')) return <Alert kind="warn">Votre rôle ne donne pas accès à la messagerie interne.</Alert>;

  const open = (id: string) => { setError(''); setText(''); setInfo(null); if (id !== sel) setThread(null); setSel(id); };
  const close = () => { setSel(null); setThread(null); setInfo(null); };
  const send = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!sel || !text.trim()) return;
    await run(async () => { await api(`/company/messages/conversations/${sel}/messages`, { body: { body: text } }); setText(''); await loadThread(sel); await load(); });
  };
  const attach = (f: File) => sel && run(async () => {
    await upload(`/company/messages/conversations/${sel}/files`, f, text.trim() ? { caption: text.trim() } : {});
    setText(''); await loadThread(sel); await load();
  });
  const startNew = (mode: 'direct' | 'group' | 'channel') => run(async () => {
    setNotice(''); if (mode !== 'channel') await loadDir();
    setNeu({ mode, q: '', picked: [], title: '', scope: 'company', department: data?.departments?.[0] ?? '' });
  });
  const openDirect = (employeeId: string) => run(async () => { const r = await api<any>('/company/messages/direct', { body: { employeeId } }); setNeu(null); setTab('chats'); await load(); open(r.id); });
  const createNew = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      const r = neu!.mode === 'group'
        ? await api<any>('/company/messages/groups', { body: { title: neu!.title, memberIds: neu!.picked } })
        : await api<any>('/company/messages/channels', { body: { scope: neu!.scope, ...(neu!.scope === 'department' ? { department: neu!.department } : {}), ...(neu!.title.trim() ? { title: neu!.title } : {}) } });
      setNeu(null); setFilter('all'); await load(); open(r.id);
    });
  };
  const manage = (fn: () => Promise<unknown>, msg: string, after?: () => void) => run(async () => { await fn(); setNotice(msg); after?.(); await load(); if (sel && !after) await loadThread(sel); });
  const publish = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      const r = await api<any>('/company/messages/announcements', { body: { title: form!.title, body: form!.body } });
      for (const f of form!.files) await upload(`/company/messages/announcements/${r.id}/files`, f);
      setForm(null); setNotice(`Annonce publiée pour ${r.recipients} personne${r.recipients > 1 ? 's' : ''}.`); await loadNews();
    });
  };
  const markRead = (id: string) => run(async () => { await api(`/company/messages/announcements/${id}/read`, { body: {} }); await loadNews(); await load(); ping(); });
  const archiveNews = (a: any) => { if (window.confirm(`Retirer l'annonce « ${a.title} » ? Elle disparaîtra pour toute l'équipe.`)) run(async () => { await api(`/company/messages/announcements/${a.id}`, { method: 'DELETE' }); setNotice('Annonce retirée.'); await loadNews(); }); };

  const convs: any[] = (data?.conversations ?? []).filter((c: any) => filter === 'all' || c.kind === filter);
  const count = (k: string) => (data?.conversations ?? []).filter((c: any) => k === 'all' || c.kind === k).reduce((s: number, c: any) => s + c.unread, 0);
  const unreadNews = news?.received.filter((a: any) => !a.readAt).length ?? 0;
  const cv = thread?.conversation;
  const lastMine = thread?.messages?.filter((m: any) => m.mine).at(-1);
  const seen = cv?.kind === 'direct' && lastMine && thread.partnerReadAt && new Date(thread.partnerReadAt) >= new Date(lastMine.createdAt);
  const me = cv?.members?.find((m: any) => m.me);
  const people = dir.filter((p) => !neu?.q || fold(`${p.name} ${p.jobTitle ?? ''} ${p.department ?? ''}`).includes(fold(neu.q)));

  return (
    <>
      <div className="page-head"><h1>Messages</h1>
        <div className="seg" role="tablist" aria-label="Messagerie">
          <button type="button" role="tab" aria-selected={tab === 'chats'} aria-pressed={tab === 'chats'} onClick={() => setTab('chats')}>Conversations{data?.unread.messages > 0 && <span className="msg-badge">{data.unread.messages}</span>}</button>
          <button type="button" role="tab" aria-selected={tab === 'news'} aria-pressed={tab === 'news'} onClick={() => setTab('news')}>Annonces{unreadNews > 0 && <span className="msg-badge">{unreadNews}</span>}</button>
        </div></div>
      <Alert>{!form && !neu && error}</Alert>
      {notice && <Alert kind="ok">{notice}</Alert>}
      {data && !data.me && <Alert kind="info">Votre compte n&apos;est rattaché à aucune fiche employé : demandez aux RH d&apos;ouvrir votre espace employé pour écrire à vos collègues.</Alert>}
      {data && !data.me && data.canAdmin && write && <div className="row"><button className="btn" onClick={() => startNew('channel')}>+ Nouveau canal</button></div>}

      {data?.me && tab === 'chats' && (
        <div className={`msg-layout${sel ? ' has-thread' : ''}`}>
          <aside className="msg-list card" aria-label="Conversations">
            <div className="msg-list-head">
              <div className="msg-filter" role="group" aria-label="Filtrer">{KINDS.map(([k, l]) => <button key={k} type="button" aria-pressed={filter === k} onClick={() => setFilter(k)}>{l}{k !== 'all' && count(k) > 0 && <span className="msg-dot" aria-label="non lus" />}</button>)}</div>
              {write && <div className="row" style={{ gap: 6 }}>
                <button className="btn sm primary" onClick={() => startNew('direct')}>+ Nouveau message</button>
                <button className="btn sm" onClick={() => startNew('group')}>+ Groupe</button>
                {data.canAdmin && <button className="btn sm" onClick={() => startNew('channel')}>+ Canal</button>}
              </div>}
            </div>
            <div className="msg-list-items">
              {convs.map((c) => (
                <button key={c.id} type="button" className={`msg-person${sel === c.id ? ' on' : ''}${c.unread ? ' unread' : ''}`} onClick={() => open(c.id)} aria-current={sel === c.id ? 'true' : undefined}>
                  <Badge c={c} />
                  <span className="msg-person-txt"><b>{c.title}</b>
                    <small>{c.lastMessage ? `${c.lastMessage.mine ? 'Vous' : c.kind === 'direct' ? '' : c.lastMessage.author}${c.lastMessage.mine || c.kind !== 'direct' ? ' : ' : ''}${c.lastMessage.body || 'Pièce jointe'}` : c.subtitle ?? ''}</small></span>
                  <span className="msg-person-end">{c.lastMessageAt && <small>{time(c.lastMessageAt)}</small>}{c.unread > 0 && <span className="msg-badge">{c.unread}</span>}</span>
                </button>))}
              {!convs.length && <p className="muted small" style={{ margin: 8 }}>{filter === 'all' ? 'Aucune conversation pour le moment. Écrivez à un collègue avec « Nouveau message ».' : 'Rien dans cette catégorie.'}</p>}
            </div>
          </aside>
          <section className="msg-thread card" aria-label="Conversation">
            {!sel ? <div className="msg-empty muted">Choisissez une conversation, ou écrivez à un collègue.</div> : <>
              <header className="msg-head">
                <button type="button" className="btn sm msg-back" onClick={close} aria-label="Revenir à la liste">←</button>
                {cv && <><Badge c={cv} small /><div><b>{cv.title}</b><div className="small muted">{cv.subtitle}</div></div>
                  {(cv.kind === 'group' || cv.canManage) && <button type="button" className="btn sm" onClick={() => run(async () => { if (cv.kind === 'group') await loadDir(); setInfo({ title: cv.title, add: [] }); })}>{cv.kind === 'group' ? 'Membres' : 'Gérer'}</button>}</>}
              </header>
              <div className="msg-scroll" ref={scrollRef} onLoadCapture={toEnd}>
                {thread && !thread.messages.length && <p className="muted small" style={{ textAlign: 'center' }}>{cv.kind === 'direct' ? 'Aucun message. Écrivez le premier : seuls vous deux le lirez.' : 'Aucun message pour le moment.'}</p>}
                {thread?.messages.map((m: any, i: number) => {
                  const prev = thread.messages[i - 1];
                  const day = m.createdAt.slice(0, 10);
                  const newDay = !prev || prev.createdAt.slice(0, 10) !== day;
                  const showAuthor = cv.kind !== 'direct' && !m.mine && (newDay || prev.author.employeeId !== m.author.employeeId);
                  return <div key={m.id} className="msg-row-wrap">
                    {newDay && <div className="msg-day"><span>{date(day)}</span></div>}
                    {showAuthor && <div className="msg-author" style={{ '--h': hue(m.author.name) } as React.CSSProperties}>{m.author.name}</div>}
                    <div className={`msg-bubble${m.mine ? ' mine' : ''}`}>
                      {m.body && <p>{m.body}</p>}
                      <Files files={m.attachments} />
                      <small>{clock(m.createdAt)}{m.id === lastMine?.id && seen ? ' · Vu' : ''}</small>
                    </div></div>;
                })}
              </div>
              {write && <form className="msg-compose" onSubmit={send}>
                <button type="button" className="btn msg-clip" title="Joindre une photo ou un PDF (5 Mo au plus)" aria-label="Joindre une photo ou un PDF" disabled={busy} onClick={() => fileRef.current?.click()}>📎</button>
                <input ref={fileRef} type="file" hidden accept="image/jpeg,image/png,image/webp,application/pdf" onChange={(e) => { const f = e.target.files?.[0]; if (f) attach(f); e.target.value = ''; }} />
                <textarea className="input" rows={1} placeholder="Votre message…" aria-label="Votre message" maxLength={4000} value={text}
                  onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }} />
                <button className="btn primary" disabled={busy || !text.trim()}>Envoyer</button>
              </form>}
            </>}
          </section>
        </div>
      )}

      {data?.me && tab === 'news' && news && (
        <div className="msg-news">
          {news.canPublish && write && <div className="row"><button className="btn primary" onClick={() => { setNotice(''); setError(''); setForm({ title: '', body: '', files: [] }); }}>+ Nouvelle annonce</button>
            <span className="small muted">Elle parvient à toute votre équipe, y compris aux équipes des responsables qui dépendent de vous ({data.branchSize} personne{data.branchSize > 1 ? 's' : ''}).</span></div>}
          <h2>Reçues</h2>
          {!news.received.length && <p className="muted">Aucune annonce reçue.</p>}
          {news.received.map((a: any) => (
            <article key={a.id} className={`card msg-ann${a.readAt ? '' : ' unread'}`}>
              <header><div className="row" style={{ flexWrap: 'nowrap' }}><Badge c={{ kind: 'direct', title: a.author.name }} small /><div><b>{a.title}</b><div className="small muted">{a.author.name}{a.author.jobTitle ? ` · ${a.author.jobTitle}` : ''} · {date(a.createdAt)} {clock(a.createdAt)}</div></div></div>
                {a.readAt ? <Pill tone="ok">Lue</Pill> : <button className="btn sm" disabled={busy} onClick={() => markRead(a.id)}>Marquer comme lue</button>}</header>
              <p className="msg-ann-body">{a.body}</p>
              <Files files={a.attachments} />
            </article>))}
          {news.sent.length > 0 && <>
            <h2>Publiées par moi</h2>
            {news.sent.map((a: any) => (
              <article key={a.id} className="card msg-ann">
                <header><div><b>{a.title}</b><div className="small muted">{date(a.createdAt)} {clock(a.createdAt)}</div></div>
                  <div className="row" style={{ flexWrap: 'nowrap' }}><Pill tone={a.reads === a.recipients ? 'ok' : undefined}>Lue par {a.reads} sur {a.recipients}</Pill>
                    {write && <button className="btn sm danger" disabled={busy} onClick={() => archiveNews(a)}>Retirer</button>}</div></header>
                <p className="msg-ann-body">{a.body}</p>
                <Files files={a.attachments} />
              </article>))}
          </>}
        </div>
      )}

      {neu && <div className="modal-back" onClick={() => setNeu(null)}><form className="modal msg-new" onClick={(e) => e.stopPropagation()} onSubmit={createNew}>
        <h2>{neu.mode === 'direct' ? 'Nouveau message' : neu.mode === 'group' ? 'Nouveau groupe' : 'Nouveau canal'}</h2>
        <Alert>{error}</Alert>
        {neu.mode === 'channel' ? <>
          <label className="field">Canal pour<select className="input" value={neu.scope} onChange={(e) => setNeu({ ...neu, scope: e.target.value as any })}>
            <option value="company">Toute l&apos;entreprise</option>{data?.departments?.length > 0 && <option value="department">Un service</option>}</select></label>
          {neu.scope === 'department' && <label className="field">Service<select className="input" value={neu.department} onChange={(e) => setNeu({ ...neu, department: e.target.value })}>
            {data.departments.map((d: string) => <option key={d} value={d}>{d}</option>)}</select></label>}
          <label className="field">Nom (facultatif)<input className="input" maxLength={80} value={neu.title} placeholder={neu.scope === 'company' ? "Toute l'entreprise" : neu.department} onChange={(e) => setNeu({ ...neu, title: e.target.value })} /></label>
          <p className="small muted" style={{ margin: 0 }}>Les membres suivent les fiches employés : tous les employés qui ont un espace Kora{neu.scope === 'department' ? ', du service choisi' : ''}. Les canaux d&apos;équipe (un responsable et toute sa branche) se créent seuls.</p>
          <div className="row"><button className="btn primary" disabled={busy}>Créer le canal</button><button type="button" className="btn" onClick={() => setNeu(null)}>Annuler</button></div>
        </> : <>
          {neu.mode === 'group' && <label className="field">Nom du groupe<input className="input" required maxLength={80} value={neu.title} placeholder="Ex. Inventaire décembre" onChange={(e) => setNeu({ ...neu, title: e.target.value })} /></label>}
          <input className="input" type="search" placeholder="Rechercher un collègue (nom, poste, service)" aria-label="Rechercher un collègue" value={neu.q} onChange={(e) => setNeu({ ...neu, q: e.target.value })} autoFocus />
          <div className="msg-dir">
            {people.map((p) => neu.mode === 'direct'
              ? <button key={p.employeeId} type="button" className="msg-person" disabled={busy} onClick={() => openDirect(p.employeeId)}>
                <Badge c={{ kind: 'direct', title: p.name }} small /><span className="msg-person-txt"><b>{p.name}</b><small>{[p.jobTitle, p.department].filter(Boolean).join(' · ') || ' '}</small></span>
                {p.isMyManager && <Pill>Mon responsable</Pill>}{p.inMyTeam && <Pill>Mon équipe</Pill>}</button>
              : <label key={p.employeeId} className="msg-person">
                <input type="checkbox" checked={neu.picked.includes(p.employeeId)} onChange={(e) => setNeu({ ...neu, picked: e.target.checked ? [...neu.picked, p.employeeId] : neu.picked.filter((x) => x !== p.employeeId) })} />
                <Badge c={{ kind: 'direct', title: p.name }} small /><span className="msg-person-txt"><b>{p.name}</b><small>{[p.jobTitle, p.department].filter(Boolean).join(' · ') || ' '}</small></span></label>)}
            {!people.length && <p className="muted small">{dir.length ? 'Personne ne correspond.' : "Aucun collègue n'a encore d'espace Kora."}</p>}
          </div>
          {neu.mode === 'group' && <div className="row"><button className="btn primary" disabled={busy || !neu.picked.length || !neu.title.trim()}>Créer le groupe ({neu.picked.length + 1} membres)</button><button type="button" className="btn" onClick={() => setNeu(null)}>Annuler</button></div>}
          {neu.mode === 'direct' && <p className="small muted" style={{ margin: 0 }}>Seuls vous deux lirez la conversation. Seuls les collègues qui ont un espace Kora apparaissent.</p>}
        </>}
      </form></div>}

      {info && cv && <div className="modal-back" onClick={() => setInfo(null)}><div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>{cv.kind === 'group' ? `Groupe « ${cv.title} »` : `Canal « ${cv.title} »`}</h2>
        <Alert>{error}</Alert>
        {cv.canManage && write && <form className="row" onSubmit={(e) => { e.preventDefault(); manage(() => api(`/company/messages/conversations/${cv.id}`, { method: 'PATCH', body: { title: info.title } }), 'Nom modifié.'); }}>
          <input className="input" style={{ flex: 1, minWidth: 160 }} aria-label="Nom" maxLength={80} required value={info.title} onChange={(e) => setInfo({ ...info, title: e.target.value })} />
          <button className="btn" disabled={busy || info.title.trim() === cv.title}>Renommer</button></form>}
        {cv.kind === 'group' && <>
          <div className="msg-dir">{cv.members.map((m: any) => (
            <div key={m.employeeId} className="msg-person"><Badge c={{ kind: 'direct', title: m.name }} small /><span className="msg-person-txt"><b>{m.name}{m.me ? ' (vous)' : ''}</b><small>{m.jobTitle ?? ' '}</small></span>
              {m.role === 'admin' && <Pill>Administrateur</Pill>}
              {cv.canManage && write && !m.me && <button className="btn sm" disabled={busy} onClick={() => manage(() => api(`/company/messages/conversations/${cv.id}/members/${m.employeeId}`, { method: 'DELETE' }), `${m.name} a été retiré du groupe.`)}>Retirer</button>}</div>))}</div>
          {cv.canManage && write && <>
            <h3 style={{ margin: 0, fontSize: 14 }}>Ajouter des membres</h3>
            <div className="msg-dir">{dir.filter((p) => !cv.members.some((m: any) => m.employeeId === p.employeeId)).map((p) => (
              <label key={p.employeeId} className="msg-person"><input type="checkbox" checked={info.add.includes(p.employeeId)} onChange={(e) => setInfo({ ...info, add: e.target.checked ? [...info.add, p.employeeId] : info.add.filter((x) => x !== p.employeeId) })} />
                <span className="msg-person-txt"><b>{p.name}</b><small>{[p.jobTitle, p.department].filter(Boolean).join(' · ') || ' '}</small></span></label>))}</div>
            <div className="row"><button className="btn primary" disabled={busy || !info.add.length} onClick={() => manage(() => api(`/company/messages/conversations/${cv.id}/members`, { body: { employeeIds: info.add } }), 'Membres ajoutés.', () => setInfo(null))}>Ajouter ({info.add.length})</button></div>
          </>}
        </>}
        <div className="row">
          {cv.kind === 'group' && write && me && <button className="btn" disabled={busy} onClick={() => { if (window.confirm(`Quitter le groupe « ${cv.title} » ?`)) manage(() => api(`/company/messages/conversations/${cv.id}/members/${me.employeeId}`, { method: 'DELETE' }), `Vous avez quitté « ${cv.title} ».`, close); }}>Quitter le groupe</button>}
          {cv.canManage && write && <button className="btn danger" disabled={busy} onClick={() => { if (window.confirm(`Retirer « ${cv.title} » ? La conversation disparaîtra pour tous ses membres.`)) manage(() => api(`/company/messages/conversations/${cv.id}`, { method: 'DELETE' }), `« ${cv.title} » a été retiré.`, close); }}>{cv.kind === 'group' ? 'Supprimer le groupe' : 'Retirer le canal'}</button>}
          <button className="btn" onClick={() => setInfo(null)}>Fermer</button>
        </div>
      </div></div>}

      {form && <div className="modal-back" onClick={() => setForm(null)}><form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={publish}>
        <h2>Nouvelle annonce à mon équipe</h2>
        <Alert>{error}</Alert>
        <label className="field">Titre<input className="input" required maxLength={160} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="Ex. Inventaire samedi" /></label>
        <label className="field">Texte<textarea className="input" required rows={6} maxLength={8000} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} /></label>
        <label className="field">Pièces jointes (photo ou PDF, 5 Mo au plus chacune, 5 au plus)
          <input className="input" type="file" multiple accept="image/jpeg,image/png,image/webp,application/pdf" onChange={(e) => setForm({ ...form, files: Array.from(e.target.files ?? []).slice(0, 5) })} /></label>
        <p className="small muted" style={{ margin: 0 }}>Destinataires : {data?.branchSize} personne{data?.branchSize > 1 ? 's' : ''} de votre équipe. Vous verrez qui l&apos;a lue.</p>
        <div className="row"><button className="btn primary" disabled={busy}>Publier</button><button type="button" className="btn" onClick={() => setForm(null)}>Annuler</button></div>
      </form></div>}
    </>
  );
}
