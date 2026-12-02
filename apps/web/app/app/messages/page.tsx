'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { date } from '@/lib/format';
import { useSession } from '@/components/session';
import { Alert, hue, Pill, useAction } from '@/components/ui';

const MAX = 5 * 1024 * 1024;
const TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
/** Prévient la pastille de la barre du haut qu'il faut relire les non-lus. */
const ping = () => window.dispatchEvent(new Event('kora:messages'));
const time = (iso: string) => {
  const d = new Date(iso);
  const same = d.toDateString() === new Date().toDateString();
  return same ? d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : `${date(iso.slice(0, 10))} ${d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`;
};
const size = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} Ko` : `${(n / 1024 / 1024).toFixed(1).replace('.', ',')} Mo`);
const initials = (n: string) => n.split(/\s+/).map((x) => x[0]).slice(0, 2).join('').toUpperCase();

/** Photo trop lourde : réduite (2 000 px, JPEG) avant l'envoi ; un PDF passe tel quel s'il tient en 5 Mo. */
async function prepare(file: File): Promise<Blob & { name?: string }> {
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
  const name = blob === file ? file.name : file.name.replace(/\.[^.]+$/, '') + '.jpg';
  const qs = new URLSearchParams({ name, ...extra }).toString();
  const res = await fetch(`/api${path}?${qs}`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': blob.type }, body: blob });
  if (!res.ok) {
    const e = (await res.json().catch(() => null))?.error ?? {};
    throw new ApiError(res.status, e.code ?? 'error', e.message ?? (res.status === 413 ? 'Pièce jointe trop lourde (5 Mo au plus).' : "L'envoi a échoué."));
  }
  return res.json();
}

function Initials({ name, small }: { name: string; small?: boolean }) {
  return <span className={`msg-ava${small ? ' sm' : ''}`} style={{ '--h': hue(name) } as React.CSSProperties} aria-hidden="true">{initials(name)}</span>;
}

function Files({ files }: { files: any[] }) {
  if (!files?.length) return null;
  return <div className="msg-files">{files.map((f) => f.mime.startsWith('image/')
    ? <a key={f.id} href={`/api${f.url}`} target="_blank" rel="noreferrer" className="msg-img"><img src={`/api${f.url}`} alt={f.name} loading="lazy" /></a>
    : <a key={f.id} href={`/api${f.url}`} target="_blank" rel="noreferrer" className="msg-doc"><span aria-hidden="true">PDF</span><span><b>{f.name}</b><small>{size(f.size)}</small></span></a>)}</div>;
}

/** Messagerie interne : fils privés avec son responsable et son équipe, annonces du responsable à toute sa branche. */
export default function MessagesPage() {
  const { has, can, ctx } = useSession();
  const enabled = has('internal_messages') && can('messages.self');
  const [tab, setTab] = useState<'chats' | 'news'>('chats');
  const [data, setData] = useState<any>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [thread, setThread] = useState<any>(null);
  const [text, setText] = useState('');
  const [news, setNews] = useState<any>(null);
  const [form, setForm] = useState<{ title: string; body: string; files: File[] } | null>(null);
  const [notice, setNotice] = useState('');
  const { busy, error, run, setError } = useAction();
  const scrollRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const write = !ctx?.readOnly;

  const load = useCallback(async () => setData(await api('/company/messages')), []);
  const loadThread = useCallback(async (id: string) => { setThread(await api(`/company/messages/with/${id}`)); ping(); }, []);
  const loadNews = useCallback(async () => setNews(await api('/company/messages/announcements')), []);

  useEffect(() => { if (enabled) run(async () => { await Promise.all([load(), loadNews()]); }); }, [enabled]); // eslint-disable-line
  // Fil ouvert : relu toutes les 15 secondes (nouveaux messages, « vu »).
  useEffect(() => {
    if (!sel) return;
    run(async () => { await loadThread(sel); await load(); });
    const h = setInterval(() => { if (!document.hidden) loadThread(sel).then(load).catch(() => {}); }, 15_000);
    return () => clearInterval(h);
  }, [sel]); // eslint-disable-line
  const toEnd = () => { const el = scrollRef.current; if (el) el.scrollTop = el.scrollHeight; };
  useEffect(toEnd, [thread?.messages?.length]);

  if (!has('internal_messages')) return <Alert kind="warn">La messagerie interne n&apos;est pas activée pour votre entreprise. Contactez Kora ERP pour l&apos;activer.</Alert>;
  if (!can('messages.self')) return <Alert kind="warn">Votre rôle ne donne pas accès à la messagerie interne.</Alert>;

  const open = (id: string) => { setError(''); setText(''); setThread(null); setSel(id); };
  const send = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!sel || !text.trim()) return;
    await run(async () => { await api(`/company/messages/with/${sel}`, { body: { body: text } }); setText(''); await loadThread(sel); await load(); });
  };
  const attach = (f: File) => sel && run(async () => {
    await upload(`/company/messages/with/${sel}/files`, f, text.trim() ? { caption: text.trim() } : {});
    setText(''); await loadThread(sel); await load();
  });
  const publish = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      const r = await api<any>('/company/messages/announcements', { body: { title: form!.title, body: form!.body } });
      for (const f of form!.files) await upload(`/company/messages/announcements/${r.id}/files`, f);
      setForm(null); setNotice(`Annonce publiée pour ${r.recipients} personne${r.recipients > 1 ? 's' : ''}.`); await loadNews();
    });
  };
  const markRead = (id: string) => run(async () => { await api(`/company/messages/announcements/${id}/read`, { body: {} }); await loadNews(); await load(); ping(); });
  const archive = (a: any) => { if (window.confirm(`Retirer l'annonce « ${a.title} » ? Elle disparaîtra pour toute l'équipe.`)) run(async () => { await api(`/company/messages/announcements/${a.id}`, { method: 'DELETE' }); setNotice('Annonce retirée.'); await loadNews(); }); };

  const people = data ? [...(data.manager ? [data.manager] : []), ...data.team] : [];
  const unreadNews = news?.received.filter((a: any) => !a.readAt).length ?? 0;
  const lastMine = thread?.messages?.filter((m: any) => m.mine).at(-1);
  const seen = lastMine && thread.partnerReadAt && new Date(thread.partnerReadAt) >= new Date(lastMine.createdAt);

  const Person = ({ p }: { p: any }) => (
    <button type="button" className={`msg-person${sel === p.employeeId ? ' on' : ''}`} onClick={() => open(p.employeeId)} aria-current={sel === p.employeeId ? 'true' : undefined}>
      <Initials name={p.name} />
      <span className="msg-person-txt"><b>{p.name}</b>
        <small>{p.lastMessage ? `${p.lastMessage.mine ? 'Vous : ' : ''}${p.lastMessage.body || 'Pièce jointe'}` : p.jobTitle ?? (p.isManager ? 'Responsable' : 'Équipe')}</small></span>
      <span className="msg-person-end">{p.lastMessageAt && <small>{time(p.lastMessageAt)}</small>}{p.unread > 0 && <span className="msg-badge">{p.unread}</span>}</span>
    </button>
  );

  return (
    <>
      <div className="page-head"><h1>Messages</h1>
        <div className="seg" role="tablist" aria-label="Messagerie">
          <button type="button" role="tab" aria-selected={tab === 'chats'} aria-pressed={tab === 'chats'} onClick={() => setTab('chats')}>Conversations{data?.unread.messages > 0 && <span className="msg-badge">{data.unread.messages}</span>}</button>
          <button type="button" role="tab" aria-selected={tab === 'news'} aria-pressed={tab === 'news'} onClick={() => setTab('news')}>Annonces{unreadNews > 0 && <span className="msg-badge">{unreadNews}</span>}</button>
        </div></div>
      <Alert>{!form && error}</Alert>
      {notice && <Alert kind="ok">{notice}</Alert>}
      {data && !data.me && <Alert kind="info">Votre compte n&apos;est rattaché à aucune fiche employé : demandez aux RH d&apos;ouvrir votre espace employé pour échanger avec votre responsable et votre équipe.</Alert>}

      {data?.me && tab === 'chats' && (
        <div className={`msg-layout${sel ? ' has-thread' : ''}`}>
          <aside className="msg-list card" aria-label="Interlocuteurs">
            {data.manager && <><h3>Mon responsable</h3><Person p={data.manager} /></>}
            {data.team.length > 0 && <><h3>Mon équipe</h3>{data.team.map((p: any) => <Person key={p.employeeId} p={p} />)}</>}
            {!people.length && <p className="muted small" style={{ margin: 0 }}>Aucun responsable ni membre d&apos;équipe ne vous est rattaché pour le moment. Les RH choisissent le responsable de chaque employé dans sa fiche.</p>}
          </aside>
          <section className="msg-thread card" aria-label="Conversation">
            {!sel ? <div className="msg-empty muted">Choisissez une personne pour lire vos échanges.</div> : <>
              <header className="msg-head">
                <button type="button" className="btn sm msg-back" onClick={() => { setSel(null); setThread(null); }} aria-label="Revenir à la liste">←</button>
                {thread && <><Initials name={thread.partner.name} small /><div><b>{thread.partner.name}</b><div className="small muted">{thread.partner.isManager ? 'Mon responsable' : 'Mon équipe'}{thread.partner.jobTitle ? ` · ${thread.partner.jobTitle}` : ''}</div></div>
                  {!thread.partner.linked && <Pill tone="warn">Sans accès à Kora</Pill>}</>}
              </header>
              <div className="msg-scroll" ref={scrollRef} onLoadCapture={toEnd}>
                {thread && !thread.messages.length && <p className="muted small" style={{ textAlign: 'center' }}>Aucun message. Écrivez le premier : seuls vous deux le lirez.</p>}
                {thread?.messages.map((m: any, i: number) => {
                  const day = m.createdAt.slice(0, 10);
                  const newDay = i === 0 || thread.messages[i - 1].createdAt.slice(0, 10) !== day;
                  return <div key={m.id} className="msg-row-wrap">
                    {newDay && <div className="msg-day"><span>{date(day)}</span></div>}
                    <div className={`msg-bubble${m.mine ? ' mine' : ''}`}>
                      {m.body && <p>{m.body}</p>}
                      <Files files={m.attachments} />
                      <small>{new Date(m.createdAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}{m.id === lastMine?.id && seen ? ' · Vu' : ''}</small>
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
              <header><div className="row" style={{ flexWrap: 'nowrap' }}><Initials name={a.author.name} small /><div><b>{a.title}</b><div className="small muted">{a.author.name}{a.author.jobTitle ? ` · ${a.author.jobTitle}` : ''} · {time(a.createdAt)}</div></div></div>
                {a.readAt ? <Pill tone="ok">Lue</Pill> : <button className="btn sm" disabled={busy} onClick={() => markRead(a.id)}>Marquer comme lue</button>}</header>
              <p className="msg-ann-body">{a.body}</p>
              <Files files={a.attachments} />
            </article>))}
          {news.sent.length > 0 && <>
            <h2>Publiées par moi</h2>
            {news.sent.map((a: any) => (
              <article key={a.id} className="card msg-ann">
                <header><div><b>{a.title}</b><div className="small muted">{time(a.createdAt)}</div></div>
                  <div className="row" style={{ flexWrap: 'nowrap' }}><Pill tone={a.reads === a.recipients ? 'ok' : undefined}>Lue par {a.reads} sur {a.recipients}</Pill>
                    {write && <button className="btn sm danger" disabled={busy} onClick={() => archive(a)}>Retirer</button>}</div></header>
                <p className="msg-ann-body">{a.body}</p>
                <Files files={a.attachments} />
              </article>))}
          </>}
        </div>
      )}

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
