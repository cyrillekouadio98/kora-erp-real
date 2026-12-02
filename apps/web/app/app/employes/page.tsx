'use client';
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { api } from '@/lib/api';
import { CHARGE_FREE_CONTRACTS, CONTRACTS, date, MARITAL, money, PAYMENT_METHODS, periodLabel } from '@/lib/format';
import { useSession } from '@/components/session';
import { Alert, Avatar, Field, hue, Pill, shrinkImage, useAction } from '@/components/ui';
import { ContractEnd } from '@/components/contract-end';

const EMPTY = {
  firstName: '', lastName: '', jobTitle: '', department: '', hireDate: new Date().toISOString().slice(0, 10), endDate: '', contractType: 'cdi', cnpsNumber: '',
  maritalStatus: 'single', children: 0, partsOverride: '', category: '', targetNet: '', baseSalary: 0, extraSalary: 0, housingAllowance: 0, transportAllowance: 0, otherAllowances: 0,
  paymentMethod: 'bank_transfer', bankDetails: '', phone: '', email: '', siteId: '',
};

/** Fiche de l'API vers le formulaire : valeurs absentes (salaires masqués) remplacées par celles par défaut. */
const MONEY_FIELDS = ['baseSalary', 'extraSalary', 'housingAllowance', 'transportAllowance', 'otherAllowances'];
/** Champs dont dépend le calcul : les modifier rend le bulletin simulé périmé. */
const SIM_FIELDS = ['contractType', 'category', 'targetNet', 'housingAllowance', 'transportAllowance', 'otherAllowances', 'maritalStatus', 'children', 'partsOverride', 'baseSalary', 'extraSalary'];
/** Champs qui relancent le calcul automatique du salaire de base et du sursalaire à partir du net à payer. */
const AUTO_FIELDS = SIM_FIELDS.filter((k) => k !== 'baseSalary' && k !== 'extraSalary');

/** Aperçu du bulletin calculé à partir du net : gains, retenues du salarié, net et coût employeur. */
function SimulatedSlip({ slip }: { slip: any }) {
  const gains = slip.lines.filter((l: any) => l.gain !== undefined);
  const withheld = slip.lines.filter((l: any) => l.employee);
  return (
    <div className="card" style={{ padding: 14, display: 'grid', gap: 8, background: 'var(--surface-2)' }}>
      <h3>Bulletin simulé</h3>
      <table className="vat" style={{ width: '100%' }}><tbody>
        {gains.map((l: any) => <tr key={l.code}><td>{l.label}</td><td className="n">{money(l.gain)}</td></tr>)}
        <tr><td><b>Salaire brut</b></td><td className="n"><b>{money(slip.gross)}</b></td></tr>
        {withheld.map((l: any) => <tr key={l.code}><td>{l.label}</td><td className="n">−{money(l.employee)}</td></tr>)}
        <tr><td><b>Net à payer</b></td><td className="n"><b>{money(slip.net)}</b></td></tr>
      </tbody></table>
      <div className="small muted">Charges patronales : {money(slip.totals.socialEmployer + slip.totals.taxesEmployer)} · coût total employeur : <b>{money(slip.employerCost)}</b></div>
    </div>
  );
}

/** Photo de l'employé, ou ses initiales sur une teinte qui lui est propre. */
/** Vignette d'un employé : photo, poste, contacts, matricule et service. */
function EmployeeCard({ e, onOpen, site }: { e: any; onOpen?: () => void; site?: string }) {
  const body = <>
    <Avatar e={e} />
    <div className="vg-body">
      <b>{e.fullName}</b>
      <span className="muted">{e.jobTitle ?? 'Poste non renseigné'}</span>
      {e.email && <span className="muted" title={e.email}>✉ {e.email}</span>}
      {e.phone && <span className="muted">☎ {e.phone}</span>}
      <div className="vg-tags">
        <span className="vg-badge">{e.number} · {CONTRACTS[e.contractType]}</span>
        {e.department && <span className="vg-tag" style={{ '--h': hue(e.department) } as React.CSSProperties}>{e.department}</span>}
        {site && <span className="site-tag">{site}</span>}
        {!e.active && <Pill>Sorti le {date(e.endDate)}</Pill>}
        {e.linked && <Pill tone="ok">Espace employé</Pill>}
      </div>
    </div>
  </>;
  const cls = `vg-card${e.active ? '' : ' left'}`;
  return onOpen ? <button type="button" className={cls} onClick={onOpen}>{body}</button> : <div className={cls}>{body}</div>;
}

const toForm = (e: any) => ({ ...Object.fromEntries(Object.keys(EMPTY).map((k) => [k, e[k] ?? (EMPTY as any)[k]])), partsOverride: e.partsOverride ?? '', endDate: e.endDate ?? '', savedEndDate: e.endDate ?? null, id: e.id, photo: e.photo ?? null, linked: !!e.linked, active: e.active !== false, savedEmail: e.email ?? '' });

export default function EmployeesPage() {
  return <Suspense><Employees /></Suspense>;
}

function Employees() {
  const { can, ctx, has } = useSession();
  const salaries = can('payroll.salaries');
  const bank = can('employees.bank_details');
  const writable = !ctx?.readOnly;
  const [rows, setRows] = useState<any[] | null>(null);
  const [q, setQ] = useState('');
  const [includeLeft, setIncludeLeft] = useState(false);
  const [edit, setEdit] = useState<any>(null);
  const [notice, setNotice] = useState('');
  const [categories, setCategories] = useState<{ code: string; label: string; minSalary: number }[]>([]);
  const [sim, setSim] = useState<any>(null);
  const [view, setView] = useState<'cards' | 'list'>(() => { try { return localStorage.getItem('kora.employes.vue') === 'list' ? 'list' : 'cards'; } catch { return 'cards'; } });
  const [dept, setDept] = useState<string | null>(null);
  const [photo, setPhoto] = useState<string | null | undefined>(undefined);
  const [tab, setTab] = useState<'info' | 'end'>('info');
  const [planned, setPlanned] = useState<any[]>([]);
  // Messagerie interne activée : responsable direct de chaque employé (organigramme).
  const [chart, setChart] = useState<{ id: string; name: string; managerId: string | null }[] | null>(null);
  const messaging = has('internal_messages');
  useEffect(() => { if (messaging) api('/company/messages/hierarchy').then(setChart).catch(() => setChart(null)); }, [messaging]);
  const pickView = (v: 'cards' | 'list') => { setView(v); try { localStorage.setItem('kora.employes.vue', v); } catch { /* sans stockage */ } };
  useEffect(() => { if (salaries) api('/company/payroll/settings').then((s) => setCategories(s.params.categories ?? []), () => {}); }, [salaries]);
  const catLabel = (code: string | null) => categories.find((c) => c.code === code)?.label ?? code;
  const { busy, error, run } = useAction();
  const load = useCallback(() => api(`/company/employees?includeLeft=${includeLeft}${q ? `&q=${encodeURIComponent(q)}` : ''}`).then(setRows), [q, includeLeft]);
  useEffect(() => { const h = setTimeout(load, 250); return () => clearTimeout(h); }, [load]);
  // Calcul automatique : relancé à chaque saisie du net, de la catégorie, des indemnités ou de la situation de famille.
  const [autoCalc, setAutoCalc] = useState(0);
  const [calc, setCalc] = useState<{ busy: boolean; error: string }>({ busy: false, error: '' });
  const calcSeq = useRef(0);
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    if (SIM_FIELDS.includes(k)) setSim(null);
    if (AUTO_FIELDS.includes(k)) setAutoCalc((n) => n + 1);
    setEdit({ ...edit, [k]: e.target.value });
  };
  const open = (e: any) => { if (e.id && chart) e = { ...e, managerId: chart.find((x) => x.id === e.id)?.managerId ?? '', savedManagerId: chart.find((x) => x.id === e.id)?.managerId ?? '' }; setSim(null); setAutoCalc(0); setCalc({ busy: false, error: '' }); setPhoto(undefined); setTab('info'); setEdit(e); };
  // Sites : rappel sur la vignette quand plusieurs sites sont affichés, choix du site sur la fiche.
  const sites = ctx?.sites ?? [];
  const siteOf = (id?: string) => (sites.length > 1 ? sites.find((s) => s.id === id)?.name ?? 'Site archivé' : undefined);
  // Affectation aux sites : tous les employés affichés, un site chacun, enregistrés en une fois.
  const [assign, setAssign] = useState<Record<string, string> | null>(null);
  const saveAssign = () => run(async () => {
    const changed = (rows ?? []).filter((e) => assign![e.id] && assign![e.id] !== e.siteId);
    for (const e of changed) await api(`/company/employees/${e.id}`, { method: 'PATCH', body: { siteId: assign![e.id] } });
    setAssign(null);
    const away = ctx?.siteId ? changed.filter((e) => assign![e.id] !== ctx.siteId).length : 0;
    setNotice(changed.length
      ? `${changed.length} employé(s) affecté(s) : ${changed.map((e) => `${e.fullName} → ${siteOf(assign![e.id])}`).join(', ')}.${away ? ' Ceux qui ont changé de site apparaissent dans la vue de leur nouveau site (ou « Tous les sites » en haut de page).' : ''}`
      : 'Aucun changement.');
    await load();
  });
  // Ouverture directe d'une fiche : /app/employes?id=… (liens depuis la paie)
  const direct = useSearchParams().get('id');
  // Augmentations approuvées par une évaluation, en attente de leur mois d'effet
  useEffect(() => {
    setPlanned([]);
    if (salaries && edit?.id) api(`/company/employees/${edit.id}`).then((e) => setPlanned(e.plannedRaises ?? []), () => {});
  }, [edit?.id, salaries]);
  useEffect(() => { if (direct) api(`/company/employees/${direct}`).then((e) => open(toForm(e)), () => {}); }, [direct]); // eslint-disable-line

  // Salaire de base et sursalaire qui donnent le net demandé (rien n'est enregistré avant « Enregistrer »).
  // Seule la dernière saisie compte : une réponse arrivée après une saisie plus récente est ignorée.
  const calculate = async () => {
    const seq = ++calcSeq.current;
    if (!Number(edit.targetNet)) { setCalc({ busy: false, error: '' }); return; }
    setCalc({ busy: true, error: '' });
    try {
      const r = await api('/company/payroll/net-to-gross', { body: {
      targetNet: Number(edit.targetNet), category: edit.category || null, housingAllowance: Number(edit.housingAllowance || 0),
      transportAllowance: Number(edit.transportAllowance || 0), otherAllowances: Number(edit.otherAllowances || 0),
      maritalStatus: edit.maritalStatus, children: Number(edit.children || 0), partsOverride: edit.partsOverride === '' || edit.partsOverride === null ? null : Number(edit.partsOverride),
      contractType: edit.contractType,
      } });
      if (seq !== calcSeq.current) return;
      setEdit((x: any) => ({ ...x, baseSalary: r.baseSalary, extraSalary: r.extraSalary }));
      setSim(r); setCalc({ busy: false, error: '' });
    } catch (err) {
      if (seq === calcSeq.current) setCalc({ busy: false, error: (err as Error).message });
    }
  };
  useEffect(() => {
    if (!autoCalc) return;
    const h = setTimeout(calculate, 450);
    return () => clearTimeout(h);
  }, [autoCalc]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * Espace employé : choix du compte. Un compte existant de l'entreprise (même e-mail, e-mail proche ou même nom en tête)
   * donne un accès immédiat ; à défaut, invitation à l'e-mail de la fiche.
   */
  const [space, setSpace] = useState<{ e: { id: string; fullName: string; email: string }; accounts: any[]; choice: string } | null>(null);
  const openSpace = (e: { id: string; fullName: string; email: string }) => run(async () => {
    const accounts: any[] = await api(`/company/employees/${e.id}/accounts`);
    const best = accounts.find((a) => a.match);
    setSpace({ e, accounts, choice: best ? best.userId : e.email ? 'invite' : accounts[0]?.userId ?? 'invite' });
  });
  const confirmSpace = () => run(async () => {
    const { e, choice, accounts } = space!;
    const r = await api(`/company/employees/${e.id}/invite`, { body: choice === 'invite' ? {} : { userId: choice } });
    setSpace(null);
    if (r.linked) {
      const who = accounts.find((a) => a.userId === choice)?.name ?? e.fullName;
      setNotice(`Espace ouvert : la fiche de ${e.fullName} est rattachée au compte de ${who} (${r.email}). Bulletins et congés sont accessibles tout de suite dans « Mon espace ».${r.emailCorrected ? ` L'e-mail de la fiche a été corrigé en ${r.email}.` : ''}`);
      await load();
    } else setNotice(`Invitation envoyée à ${e.fullName} (${e.email}) : à son acceptation, il ou elle accédera à ses bulletins et à ses congés.`);
    setEdit((x: any) => (x?.id === e.id ? { ...x, linked: !!r.linked, ...(r.linked ? { email: r.email, savedEmail: r.email } : {}) } : x));
  });
  const MATCH: Record<string, string> = { email: 'même e-mail', similar_email: 'e-mail presque identique', name: 'même nom' };

  const save = () => run(async () => {
    const body: any = {};
    for (const k of Object.keys(EMPTY)) {
      if (!salaries && [...MONEY_FIELDS, 'targetNet', 'category'].includes(k)) continue;
      if (k === 'bankDetails' && (!bank || edit.bankDetails === '••••')) continue;
      if (k === 'siteId' && !edit.siteId) continue; // sans choix : le site affiché dans l'en-tête
      const v = edit[k];
      body[k] = ['children', ...MONEY_FIELDS].includes(k) ? Number(v || 0)
        : k === 'partsOverride' || k === 'targetNet' ? (v === '' || v === null ? null : Number(v)) : k === 'endDate' || k === 'category' ? v || null : v;
    }
    const saved = edit.id ? await api(`/company/employees/${edit.id}`, { method: 'PATCH', body }) : await api('/company/employees', { body });
    if (photo !== undefined) await api(`/company/employees/${saved.id}/photo`, { method: 'PUT', body: { photo } });
    if (messaging && chart && (edit.managerId ?? '') !== (edit.savedManagerId ?? '')) {
      await api(`/company/messages/hierarchy/${saved.id}`, { method: 'PUT', body: { managerId: edit.managerId || null } });
      setChart(await api('/company/messages/hierarchy'));
    }
    setEdit(null); await load();
  });

  const departments = Object.entries((rows ?? []).reduce<Record<string, number>>((acc, e) => { const k = e.department ?? ''; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {}))
    .sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b, 'fr')));
  const shown = (rows ?? []).filter((e) => dept === null || (e.department ?? '') === dept);
  const editable = can('employees.update') && writable;

  return (
    <>
      <div className="page-head"><h1>Employés</h1>
        <div className="row">
          {sites.length > 1 && can('employees.update') && writable && !!rows?.length && <button className="btn" onClick={() => setAssign(Object.fromEntries((rows ?? []).map((e) => [e.id, e.siteId])))}>Affecter aux sites</button>}
          {can('employees.create') && writable && <button className="btn primary" onClick={() => open({ ...EMPTY, siteId: ctx?.siteId ?? '' })}>Nouvel employé</button>}</div></div>
      <Alert kind="ok">{notice}</Alert>
      <Alert>{!edit && error}</Alert>
      {!salaries && <Alert kind="info">Les salaires et la paie ne sont visibles qu'avec la permission sensible « voir les salaires et bulletins ».</Alert>}
      <div className="row">
        <div style={{ flex: 2, minWidth: 220 }}><Field label="Rechercher" type="search" placeholder="Nom, matricule, poste…" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        <label className="row small" style={{ alignSelf: 'flex-end' }}><input type="checkbox" checked={includeLeft} onChange={(e) => setIncludeLeft(e.target.checked)} /> Inclure les employés sortis</label>
        <span className="small muted" style={{ alignSelf: 'flex-end', marginLeft: 'auto' }}>{rows ? `${shown.length} employé${shown.length > 1 ? 's' : ''}` : ''}</span>
        <div className="seg" style={{ alignSelf: 'flex-end' }} role="group" aria-label="Affichage">
          <button type="button" aria-pressed={view === 'cards'} onClick={() => pickView('cards')}>Vignettes</button>
          <button type="button" aria-pressed={view === 'list'} onClick={() => pickView('list')}>Liste</button></div>
      </div>
      <div className="emp-layout">
      <nav className="emp-side" aria-label="Services">
        <h3>Service</h3>
        <button type="button" aria-pressed={dept === null} onClick={() => setDept(null)}><span>Tous</span><span>{rows?.length ?? ''}</span></button>
        {departments.map(([d, n]) => <button key={d} type="button" aria-pressed={dept === d} onClick={() => setDept(dept === d ? null : d)}><span>{d || 'Sans service'}</span><span>{n}</span></button>)}
      </nav>
      {view === 'cards' ? (
        <div className="vg-grid">
          {shown.map((e) => <EmployeeCard key={e.id} e={e} site={siteOf(e.siteId)} onOpen={editable ? () => open(toForm(e)) : undefined} />)}
          {rows && !shown.length && <p className="muted">Aucun employé.</p>}
        </div>
      ) : <div className="table-wrap"><table>
        <thead><tr><th>Matricule</th><th>Employé</th>{sites.length > 1 && <th>Site</th>}<th>Contrat</th>{salaries && <th>Catégorie</th>}<th>Embauche</th><th className="n">Parts</th>{salaries && <th className="n">Salaire de base</th>}<th>Paiement</th><th></th></tr></thead>
        <tbody>
          {shown.map((e) => (
            <tr key={e.id} style={e.active ? undefined : { opacity: 0.6 }}>
              <td style={{ whiteSpace: 'nowrap' }}><code className="k">{e.number}</code></td>
              <td><div className="row" style={{ flexWrap: 'nowrap' }}><span className="vg-mini"><Avatar e={e} /></span><div><b>{e.fullName}</b>{!e.active && <> <Pill>Sorti le {date(e.endDate)}</Pill></>}{e.linked && <> <Pill tone="ok">Espace employé</Pill></>}<div className="small muted">{[e.jobTitle, e.department].filter(Boolean).join(' · ')}</div></div></div></td>
              {sites.length > 1 && <td className="small">{siteOf(e.siteId)}</td>}
              <td>{CONTRACTS[e.contractType]}</td>
              {salaries && <td className="small">{e.category ? catLabel(e.category) : '—'}</td>}
              <td style={{ whiteSpace: 'nowrap' }}>{date(e.hireDate)}</td>
              <td className="n">{e.parts}</td>
              {salaries && <td className="n" style={{ whiteSpace: 'nowrap' }}>{money(e.baseSalary)}</td>}
              <td className="small">{PAYMENT_METHODS[e.paymentMethod]}</td>
              <td className="n"><div className="row" style={{ justifyContent: 'flex-end', gap: 6, flexWrap: 'nowrap' }}>
                {can('users.admin') && writable && e.active && !e.linked && <button className="btn sm" disabled={busy} onClick={() => openSpace(e)}>Ouvrir son espace</button>}
                {can('employees.update') && writable && <button className="btn sm" onClick={() => open(toForm(e))}>Modifier</button>}</div></td>
            </tr>
          ))}
          {rows && !shown.length && <tr><td colSpan={10} className="muted" style={{ textAlign: 'center', padding: 24 }}>Aucun employé.</td></tr>}
        </tbody>
      </table></div>}
      </div>

      {assign && (
        <div className="modal-back" onClick={() => setAssign(null)}>
          <form className="modal" role="dialog" aria-modal="true" aria-labelledby="assign-title" style={{ width: 'min(640px, 100%)' }} onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); saveAssign(); }}>
            <h2 id="assign-title">Affecter les employés à leur site</h2>
            <p className="small muted" style={{ margin: 0 }}>Choisissez le site de chaque employé{ctx?.siteId ? ` affiché sur « ${sites.find((x) => x.id === ctx.siteId)?.name} »` : ''}. Ses ventes de caisse, son espace employé et les filtres par site suivent son affectation ; la paie reste commune à l'entreprise.</p>
            <Alert>{error}</Alert>
            <div className="table-wrap"><table>
              <thead><tr><th>Employé</th><th>Site d'affectation</th></tr></thead>
              <tbody>{(rows ?? []).map((e) => (
                <tr key={e.id}><td><b>{e.fullName}</b><div className="small muted">{e.number}{e.jobTitle ? ` · ${e.jobTitle}` : ''}</div></td>
                  <td><select className="input" aria-label={`Site de ${e.fullName}`} value={assign[e.id] ?? ''} onChange={(ev) => setAssign({ ...assign, [e.id]: ev.target.value })}>
                    {sites.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></td></tr>))}</tbody>
            </table></div>
            <div className="row"><button className="btn primary" disabled={busy}>Enregistrer les affectations</button><button type="button" className="btn" onClick={() => setAssign(null)}>Annuler</button></div>
          </form>
        </div>
      )}
      {edit && (
        <div className="modal-back" onClick={() => setEdit(null)}>
          <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); save(); }}>
            <h2>{edit.id ? `${edit.firstName} ${edit.lastName}` : 'Nouvel employé'}</h2>
            <Alert>{error}</Alert>
            {edit.id && (edit.linked ? <Alert kind="ok">Espace employé ouvert : bulletins et congés accessibles dans « Mon espace ».</Alert>
              : can('users.admin') && writable && edit.active && <div className="row">
                <button type="button" className="btn sm" disabled={busy} onClick={() => openSpace({ id: edit.id, fullName: `${edit.firstName} ${edit.lastName}`, email: edit.savedEmail })}>Ouvrir son espace employé</button>
                <span className="small muted" style={{ flex: 1, minWidth: 200 }}>Accès immédiat si la personne a déjà un compte dans l'entreprise ; sinon invitation par e-mail{edit.savedEmail ? ` (${edit.savedEmail})` : ''}.</span>
              </div>)}
            {edit.id && <div className="seg" role="group" aria-label="Vue de la fiche" style={{ justifySelf: 'start' }}>
              <button type="button" aria-pressed={tab === 'info'} onClick={() => setTab('info')}>Fiche</button>
              <button type="button" aria-pressed={tab === 'end'} onClick={() => setTab('end')}>Fin de contrat</button></div>}
            {tab === 'end' && edit.id ? <ContractEnd e={edit} salaries={salaries} editable={writable && can('employees.update')}
              onEndDate={(v) => setEdit({ ...edit, endDate: v })} /> : <>
            <div className="vg-avatar-edit">
              <Avatar e={{ ...edit, fullName: `${edit.firstName} ${edit.lastName}` }} src={photo === undefined ? edit.photo && `/api${edit.photo}` : photo} />
              <div className="row">
                <label className="btn sm">{edit.photo || photo ? 'Changer la photo' : 'Ajouter une photo'}
                  <input type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(ev) => { const f = ev.target.files?.[0]; if (f) run(async () => setPhoto(await shrinkImage(f))); ev.target.value = ''; }} /></label>
                {(photo || (edit.photo && photo === undefined)) && <button type="button" className="btn sm" onClick={() => setPhoto(null)}>Retirer</button>}
              </div>
            </div>
            <div className="grid2">
              <Field label="Prénom" required value={edit.firstName} onChange={set('firstName')} />
              <Field label="Nom" required value={edit.lastName} onChange={set('lastName')} />
              <Field label="Poste" value={edit.jobTitle ?? ''} onChange={set('jobTitle')} />
              <Field label="Service" value={edit.department ?? ''} onChange={set('department')} />
              {messaging && chart && <label className="field">Responsable direct<select className="input" value={edit.managerId ?? ''} onChange={set('managerId')}>
                <option value="">— Aucun —</option>{chart.filter((x) => x.id !== edit.id).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
                <span className="small muted">L’employé reçoit ses annonces et rejoint le canal de son équipe dans Messages.</span></label>}
              {sites.length > 1 && <label className="field">Site d'affectation<select className="input" value={edit.siteId ?? ''} onChange={set('siteId')}>
                {!edit.id && <option value="">— Site affiché —</option>}{sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>}
              <label className="field">Contrat<select className="input" value={edit.contractType} onChange={set('contractType')}>{Object.entries(CONTRACTS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
                {CHARGE_FREE_CONTRACTS.includes(edit.contractType) && <span className="small muted">Sans charges sociales ni fiscales, sans congés payés : le net à payer est égal au brut.</span>}</label>
              <Field label="N° CNPS" value={edit.cnpsNumber ?? ''} onChange={set('cnpsNumber')} />
              <Field label="Date de début du contrat" type="date" required value={edit.hireDate} onChange={set('hireDate')} />
              <Field label={['cdd', 'stage'].includes(edit.contractType) ? 'Date de fin du contrat' : 'Date de fin du contrat (le cas échéant)'} type="date" min={edit.hireDate} value={edit.endDate ?? ''} onChange={set('endDate')} />
              <label className="field">Situation de famille<select className="input" value={edit.maritalStatus} onChange={set('maritalStatus')}>{Object.entries(MARITAL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
              <Field label="Enfants à charge" type="number" min={0} max={20} value={edit.children} onChange={set('children')} />
              <Field label="Parts fiscales (vide : calcul automatique)" type="number" min={1} max={5} step={0.5} value={edit.partsOverride} onChange={set('partsOverride')} />
              <label className="field">Paiement du salaire<select className="input" value={edit.paymentMethod} onChange={set('paymentMethod')}>
                {['bank_transfer', 'mobile_money', 'cash'].map((k) => <option key={k} value={k}>{PAYMENT_METHODS[k]}</option>)}</select></label>
              {bank && <Field label={edit.paymentMethod === 'mobile_money' ? 'Numéro mobile money' : 'RIB'} value={edit.bankDetails ?? ''} onChange={set('bankDetails')} />}
              <Field label="Téléphone" value={edit.phone ?? ''} onChange={set('phone')} />
              <Field label="E-mail (pour l'espace employé)" type="email" value={edit.email ?? ''} onChange={set('email')} />
            </div>
            {salaries && <>
              <h3 style={{ marginTop: 4 }}>Rémunération mensuelle</h3>
              <div className="grid2">
                <label className="field">Catégorie<select className="input" value={edit.category ?? ''} onChange={set('category')}>
                  <option value="">— Aucune —</option>
                  {categories.map((c) => <option key={c.code} value={c.code}>{c.label}{c.minSalary ? ` — ${money(c.minSalary)}` : ' — salaire catégoriel non renseigné'}</option>)}
                  {edit.category && !categories.some((c) => c.code === edit.category) && <option value={edit.category}>{edit.category}</option>}
                </select></label>
                <Field label="Net à payer (FCFA)" type="number" min={0} placeholder="Ex. 250000" value={edit.targetNet ?? ''} onChange={set('targetNet')} />
                <Field label="Indemnité de transport" type="number" min={0} value={edit.transportAllowance} onChange={set('transportAllowance')} />
                <Field label="Indemnité de logement" type="number" min={0} value={edit.housingAllowance} onChange={set('housingAllowance')} />
                <Field label="Autres indemnités imposables" type="number" min={0} value={edit.otherAllowances} onChange={set('otherAllowances')} />
              </div>
              <div className="row">
                <button type="button" className="btn" disabled={busy || calc.busy || !Number(edit.targetNet)} onClick={calculate}>{calc.busy ? 'Calcul…' : 'Recalculer'}</button>
                <span className="small muted" style={{ flex: 1, minWidth: 200 }}>Le salaire de base et le sursalaire se remplissent dès la saisie du net à payer : salaire de base = salaire catégoriel, le sursalaire complète compte tenu des indemnités, de la CNPS, de la CMU et de l'ITS.</span>
              </div>
              <Alert>{calc.error}</Alert>
              {sim?.warnings.map((w: string) => <Alert key={w} kind="warn">{w}</Alert>)}
              {planned.map((r) => <Alert key={r.evaluationId} kind="info">Augmentation prévue : salaire de base de <b>{money(r.newBaseSalary)}</b> à partir de {periodLabel(r.period)}{' '}
                (<Link href={`/app/evaluations/fiche/${r.evaluationId}`}>{r.campaignName}</Link>). Elle s&apos;appliquera à la préparation de cette paie.</Alert>)}
              <div className="grid2">
                <Field label="Salaire de base (FCFA)" type="number" min={0} required value={edit.baseSalary} onChange={set('baseSalary')} />
                <Field label="Sursalaire (FCFA)" type="number" min={0} value={edit.extraSalary} onChange={set('extraSalary')} />
              </div>
              {sim && <SimulatedSlip slip={sim.payslip} />}
            </>}
            </>}
            <div className="row"><button className="btn primary" disabled={busy}>Enregistrer</button><button type="button" className="btn" onClick={() => setEdit(null)}>Annuler</button></div>
          </form>
        </div>
      )}
      {space && (
        <div className="modal-back" onClick={() => setSpace(null)}>
          <form className="modal" role="dialog" aria-modal="true" aria-labelledby="space-title" style={{ width: 'min(560px, 100%)', zIndex: 2 }} onClick={(ev) => ev.stopPropagation()} onSubmit={(ev) => { ev.preventDefault(); confirmSpace(); }}>
            <h2 id="space-title">Ouvrir l'espace de {space.e.fullName}</h2>
            <Alert>{error}</Alert>
            {space.accounts.length > 0 && <fieldset style={{ border: 0, padding: 0, display: 'grid', gap: 8 }}>
              <legend className="small" style={{ fontWeight: 600, marginBottom: 6 }}>Rattacher à son compte existant — accès immédiat</legend>
              {space.accounts.map((a) => (
                <label key={a.userId} className="row small" style={{ alignItems: 'flex-start', flexWrap: 'nowrap' }}>
                  <input type="radio" name="space-account" checked={space.choice === a.userId} onChange={() => setSpace({ ...space, choice: a.userId })} style={{ marginTop: 3 }} />
                  <span><b>{a.name}</b>{a.match && <> <Pill tone="ok">{MATCH[a.match]}</Pill></>}{a.isOwner && <> <Pill>Propriétaire</Pill></>}<br /><span className="muted">{a.email}</span></span>
                </label>))}
            </fieldset>}
            <fieldset style={{ border: 0, padding: 0, display: 'grid', gap: 8 }}>
              <legend className="small" style={{ fontWeight: 600, marginBottom: 6 }}>{space.accounts.length ? 'Ou, si elle n’a pas encore de compte' : 'Pas encore de compte dans l’entreprise'}</legend>
              <label className="row small" style={{ flexWrap: 'nowrap' }}>
                <input type="radio" name="space-account" disabled={!space.e.email} checked={space.choice === 'invite'} onChange={() => setSpace({ ...space, choice: 'invite' })} />
                <span>{space.e.email ? <>Inviter par e-mail : <b>{space.e.email}</b> <span className="muted">(accès après acceptation — vérifiez l'adresse)</span></> : <span className="muted">Invitation impossible : renseignez son e-mail sur la fiche.</span>}</span>
              </label>
            </fieldset>
            <div className="row"><button className="btn primary" disabled={busy || (space.choice === 'invite' && !space.e.email)}>{space.choice === 'invite' ? 'Envoyer l’invitation' : 'Ouvrir l’espace maintenant'}</button>
              <button type="button" className="btn" onClick={() => setSpace(null)}>Annuler</button></div>
          </form>
        </div>
      )}
    </>
  );
}
