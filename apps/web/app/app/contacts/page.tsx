'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useSession } from '@/components/session';
import { money } from '@/lib/format';
import { ImportButton } from '@/components/import';
import { CONTACTS_IMPORT } from '@/components/import-configs';
import { Alert, Field, hue, Pill, shrinkImage, useAction } from '@/components/ui';

const KIND: Record<string, [string, 'ok' | 'warn' | 'mute']> = { customer: ['Client', 'ok'], supplier: ['Fournisseur', 'warn'], both: ['Client et fournisseur', 'mute'] };
const EMPTY = { kind: 'customer', legalType: 'company', name: '', taxId: '', rccm: '', email: '', phone: '', address: '', city: '', countryCode: 'CI', paymentTermsDays: '' as number | '', notes: '', siteId: '' as string };
const FIELDS = Object.keys(EMPTY) as (keyof typeof EMPTY)[];
/** Champs obligatoires selon la forme : une entreprise doit pouvoir être facturée, un particulier joint. */
const REQUIRED: Record<string, string[]> = { company: ['name', 'phone', 'email', 'taxId', 'rccm', 'paymentTermsDays'], individual: ['name', 'phone'] };
const hueVar = (text: string) => ({ '--h': hue(text) } as React.CSSProperties);

/** Logo de l'entreprise ou photo du particulier ; à défaut, un immeuble ou les initiales. */
function Logo({ c, src = c.logo && `/api${c.logo}` }: { c: any; src?: string | null }) {
  if (src) return <img className="vg-photo" src={src} alt="" loading="lazy" style={{ objectFit: c.legalType === 'company' ? 'contain' : 'cover', background: '#fff' }} />;
  if (c.legalType === 'company') return (
    <div className="vg-photo vg-initials" style={hueVar(c.name || '?')} aria-hidden>
      <svg width="44" height="44" viewBox="0 0 24 24" fill="currentColor"><path d="M4 21V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v5h3a1 1 0 0 1 1 1v11h-6v-4h-4v4H4Zm3-15v2h2V6H7Zm4 0v2h2V6h-2Zm-4 4v2h2v-2H7Zm4 0v2h2v-2h-2Zm-4 4v2h2v-2H7Zm4 0v2h2v-2h-2Zm6-1v2h1v-2h-1Z" /></svg>
    </div>);
  const words = (c.name || '?').trim().split(/\s+/);
  return <div className="vg-photo vg-initials" style={hueVar(c.name || '?')} aria-hidden>{`${words[0][0] ?? ''}${words.length > 1 ? words[words.length - 1][0] : ''}`.toUpperCase()}</div>;
}

/** Vignette d'un contact : logo, coordonnées, et ce qu'il doit ou ce qu'on lui doit. */
function ContactCard({ c, onOpen, action, site }: { c: any; onOpen?: () => void; action?: React.ReactNode; site?: string }) {
  const buys = c.kind !== 'supplier', sells = c.kind !== 'customer';
  const body = <>
    <Logo c={c} />
    <div className="vg-body">
      <b>{c.name}</b>
      <span className="muted">{[c.legalType === 'company' ? 'Entreprise' : 'Particulier', c.city].filter(Boolean).join(' · ')}</span>
      {c.email && <span className="muted" title={c.email}>✉ {c.email}</span>}
      {c.phone && <span className="muted">☎ {c.phone}</span>}
      <div className="vg-tags">
        <span className="vg-badge">{c.code}</span>
        <Pill tone={KIND[c.kind][1]}>{KIND[c.kind][0]}</Pill>
        {site && <Pill tone="mute">{site}</Pill>}
        {c.archivedAt && <Pill>Archivé</Pill>}
      </div>
      <div className="vg-stats">
        {buys && <span title="Factures clients émises et montant restant à encaisser"><span>{c.salesInvoices ?? 0} facture{c.salesInvoices > 1 ? 's' : ''} client</span>{c.receivable ? <b className="due">À recevoir {money(c.receivable)}</b> : <span>Rien à recevoir</span>}</span>}
        {sells && <span title="Factures fournisseur reçues et montant restant à payer"><span>{c.purchaseInvoices ?? 0} facture{c.purchaseInvoices > 1 ? 's' : ''} fourn.</span>{c.payable ? <b className="due">À payer {money(c.payable)}</b> : <span>Rien à payer</span>}</span>}
        {action}
      </div>
    </div>
  </>;
  const cls = `vg-card${c.archivedAt ? ' left' : ''}`;
  return onOpen ? <button type="button" className={cls} onClick={onOpen}>{body}</button> : <div className={cls}>{body}</div>;
}

export default function ContactsPage() {
  const { can, ctx, has } = useSession();
  // Listes de prix (fonctionnalité activée) : proposées sur la fiche d'un client.
  const [priceLists, setPriceLists] = useState<any[]>([]);
  const [salespeople, setSalespeople] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => { if (has('commissions')) api<any[]>('/company/commissions/salespeople').then(setSalespeople, () => {}); }, []); // eslint-disable-line
  useEffect(() => { if (has('price_lists')) api('/company/price-lists').then((l: any[]) => setPriceLists(l.filter((x) => !x.archivedAt)), () => {}); }, []); // eslint-disable-line
  // Plusieurs sites : un contact peut être réservé à l'un d'eux (il n'est alors proposé que là).
  const sites = ctx?.sites ?? [];
  const multiSite = sites.length > 1;
  // Affectation aux sites : tous les contacts affichés, un site chacun ('' = tous les sites), enregistrés en une fois.
  const [assign, setAssign] = useState<Record<string, string> | null>(null);
  const [notice, setNotice] = useState('');
  const saveAssign = () => run(async () => {
    const changed = (rows ?? []).filter((c) => (assign![c.id] ?? '') !== (c.siteId ?? ''));
    for (const c of changed) await api(`/company/contacts/${c.id}`, { method: 'PATCH', body: { siteId: assign![c.id] || null } });
    setAssign(null);
    setNotice(changed.length ? `${changed.length} contact(s) affecté(s) : ${changed.map((c) => `${c.name} → ${assign![c.id] ? sites.find((x) => x.id === assign![c.id])?.name : 'tous les sites'}`).join(', ')}.` : 'Aucun changement.');
    await load();
  });
  const siteLabel = (c: any) => (!multiSite ? undefined : c.siteId ? sites.find((x) => x.id === c.siteId)?.name ?? 'Autre site' : 'Tous les sites');
  const writable = !ctx?.readOnly;
  const [rows, setRows] = useState<any[] | null>(null);
  const [q, setQ] = useState('');
  const [kind, setKind] = useState('');
  const [archived, setArchived] = useState('false');
  const [edit, setEdit] = useState<any>(null);
  const [logo, setLogo] = useState<string | null | undefined>(undefined);
  const [view, setView] = useState<'cards' | 'list'>(() => { try { return localStorage.getItem('kora.contacts.vue') === 'list' ? 'list' : 'cards'; } catch { return 'cards'; } });
  const pickView = (v: 'cards' | 'list') => { setView(v); try { localStorage.setItem('kora.contacts.vue', v); } catch { /* sans stockage */ } };
  const { busy, error, run } = useAction();
  const params = new URLSearchParams({ archived, ...(q.trim() ? { q: q.trim() } : {}), ...(kind ? { kind } : {}) }).toString();

  const load = useCallback(() => run(async () => setRows(await api(`/company/contacts?${params}`))), [params]); // eslint-disable-line
  useEffect(() => { const h = setTimeout(load, 250); return () => clearTimeout(h); }, [load]);

  const save = () => run(async () => {
    // Délai non renseigné (particulier) : comptant par défaut, côté serveur.
    const body = Object.fromEntries(FIELDS.filter((k) => !(k === 'paymentTermsDays' && edit[k] === '')).map((k) => [k, edit[k]]));
    if (!multiSite) delete (body as any).siteId; else (body as any).siteId = edit.siteId || null;
    if (has('price_lists') && edit.kind !== 'supplier') (body as any).priceListId = edit.priceListId || null;
    if (has('commissions') && edit.kind !== 'supplier') (body as any).salespersonId = edit.salespersonId || null;
    if (has('fne') && edit.kind !== 'supplier') (body as any).publicBody = !!edit.publicBody;
    const saved = edit.id ? await api(`/company/contacts/${edit.id}`, { method: 'PATCH', body }) : await api('/company/contacts', { body });
    if (logo !== undefined) await api(`/company/contacts/${saved.id}/logo`, { method: 'PUT', body: { logo } });
    setEdit(null); await load();
  });
  const toggleArchive = (c: any) => run(async () => { await api(`/company/contacts/${c.id}/${c.archivedAt ? 'restore' : 'archive'}`, { body: {} }); await load(); });
  const open = (c: any) => { setLogo(undefined); setEdit(c.id ? Object.fromEntries(FIELDS.map((k) => [k, c[k] ?? EMPTY[k]]).concat([['id', c.id], ['logo', c.logo], ['code', c.code], ['initialKind', c.kind], ['priceListId', c.priceListId ?? ''], ['salespersonId', c.salespersonId ?? ''], ['publicBody', !!c.publicBody]])) : c); };
  // Code attribué automatiquement selon le type de tiers : aperçu du prochain numéro pour un nouveau contact ou un changement de type.
  const [nextCode, setNextCode] = useState('');
  const codeKind = edit && (!edit.id || edit.kind !== edit.initialKind) ? edit.kind : null;
  const codeSite = codeKind && multiSite ? edit.siteId || '' : '';
  useEffect(() => { setNextCode(''); if (codeKind) api(`/company/contacts/next-code?kind=${codeKind}${codeSite ? `&siteId=${codeSite}` : ''}`).then((r) => setNextCode(r.code), () => {}); }, [codeKind, codeSite]);
  const need = (k: string) => !!edit && REQUIRED[edit.legalType].includes(k);
  const label = (k: string, text: string) => (need(k) ? `${text} *` : text);
  const editable = writable && can('contacts.update');
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setEdit({ ...edit, [k]: e.target.value });

  return (
    <>
      <div className="page-head">
        <h1>Clients et fournisseurs</h1>
        <div className="row">
          {can('contacts.export') && <a className="btn" href={`/api/company/contacts/export?${params}`}>Exporter (CSV)</a>}
          {multiSite && can('contacts.update') && writable && !!rows?.length && <button className="btn" onClick={() => { setNotice(''); setAssign(Object.fromEntries((rows ?? []).filter((c) => !c.archivedAt).map((c) => [c.id, c.siteId ?? '']))); }}>Affecter aux sites</button>}
          {can('contacts.create') && writable && <ImportButton config={CONTACTS_IMPORT} onDone={load} />}
          {can('contacts.create') && writable && <button className="btn primary" onClick={() => open({ ...EMPTY, siteId: multiSite ? ctx?.siteId ?? '' : '' })}>Nouveau contact</button>}
        </div>
      </div>
      <Alert>{!edit && !assign && error}</Alert>
      {notice && <Alert kind="ok">{notice}</Alert>}
      <div className="row">
        <div style={{ flex: 2, minWidth: 220 }}><Field label="Rechercher" type="search" placeholder="Nom, code, téléphone, NCC, ville…" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        <label className="field" style={{ flex: 1, minWidth: 130 }}>Type
          <select className="input" value={kind} onChange={(e) => setKind(e.target.value)}><option value="">Tous</option><option value="customer">Clients</option><option value="supplier">Fournisseurs</option></select>
        </label>
        <label className="field" style={{ flex: 1, minWidth: 130 }}>Affichage
          <select className="input" value={archived} onChange={(e) => setArchived(e.target.value)}><option value="false">Actifs</option><option value="true">Archivés</option><option value="all">Tous</option></select>
        </label>
        <div className="seg" style={{ alignSelf: 'flex-end' }} role="group" aria-label="Affichage des contacts">
          <button type="button" aria-pressed={view === 'cards'} onClick={() => pickView('cards')}>Vignettes</button>
          <button type="button" aria-pressed={view === 'list'} onClick={() => pickView('list')}>Liste</button></div>
      </div>
      {view === 'cards' ? (
        <div className="vg-grid">
          {rows?.map((c) => <ContactCard key={c.id} c={c} site={siteLabel(c)} onOpen={editable && !c.archivedAt ? () => open(c) : undefined}
            action={c.archivedAt && writable && can('contacts.cancel') ? <button className="btn sm" disabled={busy} onClick={() => toggleArchive(c)}>Restaurer</button> : undefined} />)}
          {rows && !rows.length && <p className="muted">{q || kind || archived !== 'false' ? 'Aucun contact ne correspond à ces critères.' : 'Aucun contact pour l’instant. Ajoutez vos premiers clients et fournisseurs.'}</p>}
        </div>
      ) : <div className="table-wrap"><table>
        <thead><tr><th>Code</th><th>Nom</th><th>Type</th>{multiSite && <th>Site</th>}<th>Téléphone</th><th>Ville</th><th className="n">Délai de paiement</th><th></th></tr></thead>
        <tbody>
          {rows?.map((c) => (
            <tr key={c.id} style={c.archivedAt ? { opacity: .6 } : undefined}>
              <td style={{ whiteSpace: 'nowrap' }}><code className="k">{c.code}</code></td>
              <td><div className="row" style={{ flexWrap: 'nowrap' }}><span className="vg-mini"><Logo c={c} /></span><div><b>{c.name}</b>{c.archivedAt && <> <Pill>Archivé</Pill></>}<div className="small muted">{[c.email, c.taxId && `NCC ${c.taxId}`].filter(Boolean).join(' · ')}</div></div></div></td>
              <td><Pill tone={KIND[c.kind][1]}>{KIND[c.kind][0]}</Pill></td>
              {multiSite && <td>{c.siteId ? siteLabel(c) : <span className="muted">Tous les sites</span>}</td>}
              <td style={{ whiteSpace: 'nowrap' }}>{c.phone ?? '—'}</td>
              <td>{c.city ?? '—'}</td>
              <td className="n">{c.paymentTermsDays ? `${c.paymentTermsDays} j` : 'Comptant'}</td>
              <td className="n"><div className="row" style={{ justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
                {writable && can('contacts.update') && !c.archivedAt && <button className="btn sm" onClick={() => open(c)}>Modifier</button>}
                {writable && can('contacts.cancel') && <button className={`btn sm${c.archivedAt ? '' : ' danger'}`} disabled={busy} onClick={() => toggleArchive(c)}>{c.archivedAt ? 'Restaurer' : 'Archiver'}</button>}
              </div></td>
            </tr>
          ))}
          {rows && !rows.length && <tr><td colSpan={multiSite ? 8 : 7} className="muted" style={{ textAlign: 'center', padding: 28 }}>
            {q || kind || archived !== 'false' ? 'Aucun contact ne correspond à ces critères.' : 'Aucun contact pour l’instant. Ajoutez vos premiers clients et fournisseurs.'}
          </td></tr>}
        </tbody>
      </table></div>}
      {rows && rows.length > 0 && <p className="small muted" style={{ margin: 0 }}>{rows.length} contact{rows.length > 1 ? 's' : ''}</p>}

      {assign && (
        <div className="modal-back" onClick={() => setAssign(null)}>
          <form className="modal" role="dialog" aria-modal="true" aria-labelledby="assign-title" style={{ width: 'min(680px, 100%)' }} onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); saveAssign(); }}>
            <h2 id="assign-title">Affecter les contacts à leur site</h2>
            <p className="small muted" style={{ margin: 0 }}>Un contact rattaché à un site n'est proposé que sur ce site (ventes, achats, caisse, stocks). « Tous les sites » le garde visible partout. Les codes ne changent pas.</p>
            <Alert>{error}</Alert>
            <div className="table-wrap"><table>
              <thead><tr><th>Contact</th><th>Site</th></tr></thead>
              <tbody>{(rows ?? []).filter((c) => !c.archivedAt).map((c) => (
                <tr key={c.id}><td><b>{c.name}</b><div className="small muted">{c.code} · {KIND[c.kind][0]}</div></td>
                  <td><select className="input" aria-label={`Site de ${c.name}`} value={assign[c.id] ?? ''} onChange={(ev) => setAssign({ ...assign, [c.id]: ev.target.value })}>
                    <option value="">Tous les sites</option>{sites.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></td></tr>))}</tbody>
            </table></div>
            <div className="row"><button className="btn primary" disabled={busy}>Enregistrer les affectations</button><button type="button" className="btn" onClick={() => setAssign(null)}>Annuler</button></div>
          </form>
        </div>
      )}
      {edit && (
        <div className="modal-back" onClick={() => setEdit(null)}>
          <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); save(); }}>
            <h2>{edit.id ? `Modifier ${edit.code}` : 'Nouveau contact'}</h2>
            <Alert>{error}</Alert>
              {multiSite && <label className="field" style={{ fontWeight: 600 }}>Site du contact
                <select className="input" value={edit.siteId ?? ''} onChange={set('siteId')}>
                  <option value="">Tous les sites</option>{sites.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
                <span className="small muted" style={{ fontWeight: 400 }}>{edit.siteId ? 'Proposé seulement sur ce site (ventes, achats, caisse).' : 'Proposé sur tous les sites.'}{edit.id && edit.siteId !== (rows?.find((r) => r.id === edit.id)?.siteId ?? '') ? ' Le code reste le même.' : ''}</span></label>}
            <div className="vg-avatar-edit">
              <Logo c={edit} src={logo === undefined ? edit.logo && `/api${edit.logo}` : logo} />
              <div className="row">
                <label className="btn sm">{(logo === undefined ? edit.logo : logo) ? 'Changer' : 'Ajouter'} {edit.legalType === 'company' ? 'le logo' : 'la photo'}
                  <input type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(ev) => { const f = ev.target.files?.[0]; if (f) run(async () => setLogo(await shrinkImage(f))); ev.target.value = ''; }} /></label>
                {(logo === undefined ? edit.logo : logo) && <button type="button" className="btn sm" onClick={() => setLogo(null)}>Retirer</button>}
              </div>
            </div>
            <div className="grid2">
              <label className="field">Type de tiers
                <select className="input" value={edit.kind} onChange={set('kind')}><option value="customer">Client</option><option value="supplier">Fournisseur</option><option value="both">Client et fournisseur</option></select>
              </label>
              <label className="field">Forme
                <select className="input" value={edit.legalType} onChange={set('legalType')}><option value="company">Entreprise</option><option value="individual">Particulier</option></select>
              </label>
              <Field label={label('name', edit.legalType === 'company' ? 'Raison sociale' : 'Nom et prénoms')} required minLength={2} value={edit.name} onChange={set('name')} />
              <label className="field">Code (automatique)
                <span className="input contact-code">{codeKind ? (nextCode || '…') : edit.code}
                  <span className="small muted">{codeKind ? (edit.id ? ` remplace ${edit.code} à l'enregistrement` : ' attribué à l’enregistrement') : ''}</span></span></label>
              <Field label={label('phone', 'Téléphone')} required={need('phone')} type="tel" value={edit.phone} onChange={set('phone')} placeholder="+225 07 00 00 00 00" />
              <Field label={label('email', 'E-mail')} required={need('email')} type="email" value={edit.email} onChange={set('email')} />
              <Field label={label('taxId', 'N° compte contribuable (NCC)')} required={need('taxId')} value={edit.taxId} onChange={set('taxId')} />
              <Field label={label('rccm', 'RCCM')} required={need('rccm')} value={edit.rccm} onChange={set('rccm')} placeholder="CI-ABJ-…" />
              <Field label="Adresse" value={edit.address} onChange={set('address')} />
              <Field label="Ville" value={edit.city} onChange={set('city')} />
              <Field label="Pays (code ISO)" maxLength={2} value={edit.countryCode} onChange={set('countryCode')} />
              <Field label={label('paymentTermsDays', 'Délai de paiement (jours, 0 = comptant)')} required={need('paymentTermsDays')} type="number" min={0} max={365} value={edit.paymentTermsDays} onChange={set('paymentTermsDays')} />
              {has('commissions') && edit.kind !== 'supplier' && <label className="field">Commercial attitré
                <select className="input" value={edit.salespersonId ?? ''} onChange={set('salespersonId')}><option value="">Aucun</option>{salespeople.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>}
              {has('price_lists') && edit.kind !== 'supplier' && <label className="field">Liste de prix
                <select className="input" value={edit.priceListId ?? ''} onChange={set('priceListId')}><option value="">Prix des articles</option>{priceLists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></label>}
            </div>
            {has('fne') && edit.kind !== 'supplier' && <label className="row small"><input type="checkbox" checked={!!edit.publicBody} onChange={(e) => setEdit({ ...edit, publicBody: e.target.checked })} />
              Administration publique (ministère, collectivité, établissement public) : facturée en B2G sur la plateforme FNE</label>}
            <p className="small muted" style={{ margin: 0 }}>* obligatoire {edit.legalType === 'company' ? 'pour une entreprise' : 'pour un particulier'}</p>
            <label className="field">Notes<textarea className="input" rows={3} value={edit.notes} onChange={set('notes')} /></label>
            <div className="row"><button className="btn primary" disabled={busy}>Enregistrer</button><button type="button" className="btn" onClick={() => setEdit(null)}>Annuler</button>
              {edit.id && can('calendar.create') && <a className="btn" href={`/app/calendrier?nouveau=1&contact=${edit.id}`}>Planifier un rendez-vous</a>}
              {edit.id && can('contacts.cancel') && <button type="button" className="btn danger" style={{ marginLeft: 'auto' }} disabled={busy} onClick={() => run(async () => { await api(`/company/contacts/${edit.id}/archive`, { body: {} }); setEdit(null); await load(); })}>Archiver</button>}</div>
          </form>
        </div>
      )}
    </>
  );
}
