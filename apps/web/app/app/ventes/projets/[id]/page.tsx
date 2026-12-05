'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { date, docStatus, money } from '@/lib/format';
import { useSession } from '@/components/session';
import { BILLING_MODES, MilestonesEditor, MilestoneRow, PROJECT_STATUS, ProjectForm, RATE_SOURCES } from '@/components/project-form';
import { Alert, Pill, useAction } from '@/components/ui';

const hours = (h: number) => `${h.toLocaleString('fr-FR')} h`;
const lastMonthEnd = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 0)).toISOString().slice(0, 10); };
const KINDS: Record<string, { label: string; add: string; href: (id: string) => string }> = {
  purchase: { label: 'Factures fournisseurs', add: 'Rattacher une facture fournisseur', href: (id) => `/app/achats/${id}` },
  expense: { label: 'Notes de frais', add: 'Rattacher une note de frais', href: () => '/app/notes-de-frais' },
  stock: { label: 'Sorties de stock', add: 'Rattacher un bon de sortie', href: (id) => `/app/stocks/operations/${id}` },
  invoice: { label: 'Factures clients', add: 'Rattacher une facture existante', href: (id) => `/app/ventes/${id}` },
};

/** Fiche d'un projet : facturation (jalons ou heures), chiffres, coûts et marge, documents rattachés, temps passés. */
export default function ProjectPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const { has, can, ctx } = useSession();
  const [p, setP] = useState<any>(null);
  const [editing, setEditing] = useState(false);
  const [milestones, setMilestones] = useState<MilestoneRow[] | null>(null);
  const [through, setThrough] = useState(lastMonthEnd());
  const [picker, setPicker] = useState<{ kind: string; rows: any[] | null; documentId: string } | null>(null);
  const [notice, setNotice] = useState('');
  const { busy, error, run } = useAction();
  const load = useCallback(() => run(async () => setP(await api(`/company/projects/${id}`))), [id]); // eslint-disable-line
  useEffect(() => { if (has('projects')) load(); }, [load]); // eslint-disable-line

  if (!has('projects')) return <Alert kind="info">Les projets et le suivi du temps ne sont pas activés pour votre entreprise.</Alert>;
  if (!p) return <Alert>{error || null}</Alert>;
  const writable = !ctx?.readOnly;
  const edit = writable && can('sales.update');
  const fixed = p.billingMode === 'fixed';
  const status = PROJECT_STATUS[p.status];
  const act = (path: string, body: object = {}, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    run(async () => { setP(await api(`/company/projects/${id}/${path}`, { body })); });
  };
  const invoice = (path: string, body: object = {}) => run(async () => {
    const r = await api<any>(`/company/projects/${id}/${path}`, { body });
    setNotice(`Facture préparée en brouillon (${money(r.totalTtc)} TTC) : vérifiez-la puis émettez-la.`);
    router.push(`/app/ventes/${r.invoiceId}`);
  });
  const openPicker = (kind: string) => run(async () => {
    setPicker({ kind, rows: null, documentId: '' });
    setPicker({ kind, rows: await api<any[]>(`/company/projects/${id}/attachable?kind=${kind}`), documentId: '' });
  });
  const remove = () => {
    if (!window.confirm(`Supprimer le projet ${p.number} ?`)) return;
    run(async () => { await api(`/company/projects/${id}`, { method: 'DELETE' }); router.push('/app/ventes/projets'); });
  };
  const lockedPct = p.milestones.filter((m: any) => m.invoice).reduce((s: number, m: any) => s + m.pct, 0);

  if (editing) return (
    <>
      <div className="page-head"><div><Link href="/app/ventes/projets" className="small">← Projets</Link><h1>Projet {p.number}</h1></div></div>
      <ProjectForm project={p} onSaved={(x) => { setP(x); setEditing(false); }} onCancel={() => setEditing(false)} />
    </>
  );

  return (
    <>
      <div className="page-head">
        <div><Link href="/app/ventes/projets" className="small">← Projets</Link>
          <h1>{p.number} · {p.title} <Pill tone={status[1]}>{status[0]}</Pill></h1></div>
        {writable && <div className="row">
          <Link className="btn" href={`/app/temps?project=${p.id}`}>Saisir des heures</Link>
          {edit && <button className="btn" onClick={() => setEditing(true)}>Modifier</button>}
          {edit && p.status === 'active' && <button className="btn" disabled={busy} onClick={() => act('close', {}, 'Clore ce projet ? Il ne recevra plus d’heures ni de notes de frais (vous pourrez le rouvrir).')}>Clore</button>}
          {edit && p.status === 'closed' && <button className="btn" disabled={busy} onClick={() => act('reopen')}>Rouvrir</button>}
          {can('sales.cancel') && !p.entries.length && !p.invoices.length && <button className="btn danger" disabled={busy} onClick={remove}>Supprimer</button>}
        </div>}
      </div>
      <Alert>{error}</Alert>
      <Alert kind="ok">{notice}</Alert>

      <section className="card">
        <div className="contract-facts">
          <div><span className="small muted">Client</span><b>{p.contact.name}</b><span className="small muted">{p.contact.code}</span></div>
          <div><span className="small muted">Facturation</span><b>{BILLING_MODES[p.billingMode]} · {fixed ? `${money(p.fixedAmount)} HT` : `${money(p.hourlyRate)} HT / h`}</b><span className="small muted">TVA {p.vatRate} %</span></div>
          <div><span className="small muted">Période</span><b>{date(p.startDate)} → {p.endDate ? date(p.endDate) : 'non fixée'}</b></div>
          <div><span className="small muted">Heures passées</span><b>{hours(p.hours.total)}</b><span className={`small ${p.budgetHours && p.hours.total > p.budgetHours ? 'err-text' : 'muted'}`}>{p.budgetHours ? `budget ${hours(p.budgetHours)}` : `${hours(p.hours.billable)} facturables`}</span></div>
          <div><span className="small muted">Facturé HT</span><b>{money(p.revenue)}</b><span className="small muted">reste {money(p.toInvoice)}</span></div>
        </div>
        {p.notes && <p className="small" style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{p.notes}</p>}
      </section>

      {p.costs && <section className="card">
        <header><h2>Coûts et marge</h2>{!p.labourComplete && <span className="small err-text">Coût horaire inconnu pour certains employés : renseignez-le dans Temps passés › Coûts horaires.</span>}</header>
        <div className="kpis">
          <div className="card kpi"><div className="l">Main-d'œuvre</div><div className="v">{money(p.costs.labour)}</div></div>
          <div className="card kpi"><div className="l">Achats</div><div className="v">{money(p.costs.purchases)}</div></div>
          <div className="card kpi"><div className="l">Notes de frais</div><div className="v">{money(p.costs.expenses)}</div></div>
          <div className="card kpi"><div className="l">Sorties de stock</div><div className="v">{money(p.costs.stock)}</div></div>
          <div className="card kpi"><div className="l">Marge sur facturé</div><div className={`v${p.margin < 0 ? ' err-text' : ''}`}>{money(p.margin)}</div></div>
          <div className="card kpi"><div className="l">{fixed ? 'Marge prévue (forfait)' : 'Marge si tout est facturé'}</div><div className={`v${p.forecastMargin < 0 ? ' err-text' : ''}`}>{money(p.forecastMargin)}</div></div>
        </div>
        <p className="small muted" style={{ margin: 0 }}>Montants HT. Comptent : factures fournisseurs validées, notes de frais validées ou remboursées, bons de sortie validés (au coût moyen), heures × coût horaire de chaque employé.</p>
      </section>}

      {(p.advance || p.retention) && <section className="card">
        <header><h2>Avance et retenue de garantie</h2></header>
        {p.retention?.due && <Alert kind="warn">La date de libération de la retenue de garantie ({date(p.retention.releaseDate)}) est arrivée : libérez-la pour la réclamer au client.</Alert>}
        <div className="contract-facts">
          {p.advance && <div><span className="small muted">Avance de démarrage · {p.advance.pct.toLocaleString('fr-FR')} %</span><b>{money(p.advance.amount)} HT</b>
            <span className="small muted">{p.advance.invoice
              ? <>facture <Link href={`/app/ventes/${p.advance.invoice.id}`}>{p.advance.invoice.number ?? 'brouillon'}</Link> · remboursé {money(p.advance.recovered)}, reste {money(p.advance.remaining)}</>
              : 'pas encore facturée'}</span>
            {!p.advance.invoice && writable && can('sales.create') && <button className="btn sm primary" style={{ marginTop: 6, alignSelf: 'flex-start' }} disabled={busy} onClick={() => invoice('advance-invoice')}>Préparer la facture d&apos;avance</button>}</div>}
          {p.retention && <div><span className="small muted">Retenue de garantie · {p.retention.pct.toLocaleString('fr-FR')} % du TTC</span>
            <b>{money(p.retention.held)} retenus</b>
            <span className="small muted">{p.retention.releasedAt ? `libérée le ${date(p.retention.releasedAt)} (${money(p.retention.retained)})` : `${money(p.retention.retained)} sur les factures émises`}</span></div>}
          {p.retention && <div><span className="small muted">Réception des travaux</span><b>{p.retention.receptionDate ? date(p.retention.receptionDate) : 'non indiquée'}</b>
            <span className="small muted">{p.retention.releaseDate ? `libération prévue le ${date(p.retention.releaseDate)}` : 'indiquez-la avec « Modifier »'}</span>
            {!p.retention.releasedAt && p.retention.held > 0 && writable && can('sales.validate') && <button className={`btn sm${p.retention.due ? ' primary' : ''}`} style={{ marginTop: 6, alignSelf: 'flex-start' }} disabled={busy}
              onClick={() => { if (window.confirm(`Libérer la retenue de garantie (${money(p.retention.held)}) ? Elle devient exigible et sera réclamée au client.`)) run(async () => { const r = await api<any>(`/company/projects/${id}/release-retention`, { body: {} }); setP(r.project); setNotice(`Retenue de garantie libérée : ${money(r.released)} à encaisser.`); }); }}>Libérer la retenue</button>}</div>}
        </div>
      </section>}

      <section className="card">
        <header><h2>{fixed ? 'Jalons de facturation' : 'Facturation des heures'}</h2>
          {fixed && edit && !milestones && <button className="btn sm" onClick={() => setMilestones(p.milestones.filter((m: any) => !m.invoice).map((m: any) => ({ label: m.label, pct: String(m.pct) })))}>Modifier les jalons</button>}</header>
        {fixed ? (milestones
          ? <form className="form" onSubmit={(e) => { e.preventDefault(); run(async () => { setP(await api(`/company/projects/${id}/milestones`, { method: 'PUT', body: { milestones: milestones.map((m) => ({ label: m.label, pct: Number(m.pct) })) } })); setMilestones(null); }); }}>
            {lockedPct > 0 && <p className="small muted" style={{ margin: 0 }}>Les jalons déjà facturés ({lockedPct.toLocaleString('fr-FR')} %) ne changent plus.</p>}
            <MilestonesEditor rows={milestones} onChange={setMilestones} amount={p.fixedAmount} locked={lockedPct} />
            <div className="row"><button className="btn primary" disabled={busy}>Enregistrer les jalons</button><button type="button" className="btn" onClick={() => setMilestones(null)}>Annuler</button></div>
          </form>
          : !p.milestones.length ? <p className="small muted" style={{ margin: 0 }}>Aucun jalon : ajoutez-en avec « Modifier les jalons » (acompte, situations, solde).</p>
          : <div className="table-wrap"><table>
            <thead><tr><th>Jalon</th><th className="n">%</th><th className="n">Montant HT</th><th>Facture</th><th /></tr></thead>
            <tbody>{p.milestones.map((m: any) => (
              <tr key={m.id}><td>{m.label}</td><td className="n">{m.pct.toLocaleString('fr-FR')} %</td><td className="n">{money(m.amount)}</td>
                <td>{m.invoice ? <><Link href={`/app/ventes/${m.invoice.id}`}>{m.invoice.number ?? 'Brouillon'}</Link> <Pill tone={docStatus('invoice', m.invoice.status)[1]}>{docStatus('invoice', m.invoice.status)[0]}</Pill></> : <span className="small muted">à facturer</span>}</td>
                <td className="n">{!m.invoice && writable && can('sales.create') && <button className="btn sm primary" disabled={busy} onClick={() => invoice(`milestones/${m.id}/invoice`)}>Préparer la facture</button>}</td></tr>))}</tbody>
          </table></div>)
          : <div className="row" style={{ alignItems: 'flex-end' }}>
            <p style={{ margin: 0, flex: 1 }}><b>{hours(p.hours.unbilled)}</b> facturables pas encore facturées, soit <b>{money(p.toInvoice)} HT</b>.<br /><span className="small muted">Les heures sont regroupées par employé sur une facture brouillon ; les heures facturées ne se modifient plus.</span></p>
            {writable && can('sales.create') && <>
              <label className="field">Heures jusqu&apos;au<input className="input" type="date" value={through} onChange={(e) => setThrough(e.target.value)} /></label>
              <button className="btn primary" disabled={busy || !p.hours.unbilled} onClick={() => invoice('invoice-time', { through })}>Préparer la facture</button></>}
          </div>}
      </section>

      <section className="card">
        <header><h2>Factures du projet</h2><span className="small muted">{p.invoices.length}</span></header>
        {!p.invoices.length ? <p className="small muted" style={{ margin: 0 }}>Aucune facture pour l&apos;instant.</p>
          : <div className="table-wrap"><table>
            <thead><tr><th>Facture</th><th>Date</th><th>État</th><th className="n">HT</th><th className="n">TTC</th>{p.retention && <th className="n">Retenue</th>}</tr></thead>
            <tbody>{p.invoices.map((i: any) => { const s = docStatus('invoice', i.status); return (
              <tr key={i.id}><td><Link href={`/app/ventes/${i.id}`}>{i.number ?? 'Brouillon'}</Link>{i.isAdvance && <div className="small muted">avance de démarrage</div>}{i.advanceRecovery > 0 && <div className="small muted">avance remboursée {money(i.advanceRecovery)}</div>}</td>
                <td>{date(i.issueDate)}</td><td><Pill tone={s[1]}>{s[0]}</Pill></td>
                <td className="n">{money(i.totalHt)}</td><td className="n">{money(i.totalTtc)}</td>
                {p.retention && <td className="n">{i.retention ? <>{money(i.retention)}{i.retention > 0 && !i.retentionHeld && i.status !== 'draft' && <div className="small muted">libérée</div>}</> : '—'}</td>}</tr>); })}</tbody>
          </table></div>}
        {edit && <div><button className="btn sm" disabled={busy} onClick={() => openPicker('invoice')}>{KINDS.invoice.add}</button></div>}
      </section>

      {p.documents && <section className="card">
        <header><h2>Dépenses rattachées</h2></header>
        {(['purchase', 'expense', 'stock'] as const).map((k) => {
          const rows = p.documents[k === 'purchase' ? 'purchases' : k === 'expense' ? 'expenses' : 'stock'];
          return (
            <div key={k} className="project-docs">
              <div className="row" style={{ justifyContent: 'space-between' }}><b>{KINDS[k].label}</b>
                {edit && <button className="btn sm" disabled={busy} onClick={() => openPicker(k)}>{KINDS[k].add}</button>}</div>
              {!rows.length ? <p className="small muted" style={{ margin: 0 }}>Aucune.</p> : <div className="table-wrap"><table>
                <tbody>{rows.map((d: any) => (
                  <tr key={d.id}><td><Link href={KINDS[k].href(d.id)}>{d.number ?? 'Brouillon'}</Link></td><td>{date(d.date)}</td><td className="small">{d.label}</td>
                    <td className="n">{money(d.amount)}{!d.counted && <div className="small muted">non compté (pas encore validé)</div>}</td>
                    <td className="n">{edit && <button className="btn sm" disabled={busy} onClick={() => act('detach', { kind: k, documentId: d.id }, 'Détacher ce document du projet ?')}>Détacher</button>}</td></tr>))}</tbody>
              </table></div>}
            </div>);
        })}
      </section>}

      {picker && <div className="modal-back" onClick={() => setPicker(null)}><form className="modal" onClick={(e) => e.stopPropagation()} style={{ display: 'grid', gap: 10 }}
        onSubmit={(e) => { e.preventDefault(); run(async () => { setP(await api(`/company/projects/${id}/attach`, { body: { kind: picker.kind, documentId: picker.documentId } })); setPicker(null); }); }}>
        <h2>{KINDS[picker.kind].add}</h2>
        {!picker.rows ? <p className="muted small">Chargement…</p> : !picker.rows.length ? <p className="small muted" style={{ margin: 0 }}>Aucun document disponible (les documents déjà rattachés à un projet n&apos;apparaissent pas).</p>
          : <label className="field">Document<select className="input" required value={picker.documentId} onChange={(e) => setPicker({ ...picker, documentId: e.target.value })}>
            <option value="">— Choisir —</option>{picker.rows.map((d) => <option key={d.id} value={d.id}>{d.number} · {date(d.date)} · {money(d.amount)}{d.label && picker.kind !== 'invoice' ? ` · ${d.label}` : ''}</option>)}</select></label>}
        <div className="row"><button className="btn primary" disabled={busy || !picker.documentId}>Rattacher</button><button type="button" className="btn" onClick={() => setPicker(null)}>Annuler</button></div>
      </form></div>}

      <section className="card">
        <header><h2>Temps passés</h2><span className="small muted">{hours(p.hours.total)}</span></header>
        {p.team.length > 0 && <div className="table-wrap"><table>
          <thead><tr><th>Employé</th><th className="n">Heures</th>{p.costs && <th className="n">Coût horaire</th>}{p.costs && <th className="n">Coût</th>}</tr></thead>
          <tbody>{p.team.map((m: any) => (
            <tr key={m.employeeId}><td>{m.name}</td><td className="n">{hours(m.hours)}</td>
              {p.costs && <td className="n">{m.rateSource === 'none' ? <span className="err-text">inconnu</span> : <>{money(m.rate)}<div className="small muted">{RATE_SOURCES[m.rateSource]}</div></>}</td>}
              {p.costs && <td className="n">{money(m.cost)}</td>}</tr>))}</tbody>
        </table></div>}
        {!p.entries.length ? <p className="small muted" style={{ margin: 0 }}>Aucune heure saisie. Chacun saisit ses heures dans « Temps passés ».</p>
          : <details><summary className="small">Détail des {p.entries.length} saisies</summary><div className="table-wrap"><table>
            <thead><tr><th>Date</th><th>Employé</th><th className="n">Heures</th><th>Note</th><th>Facturation</th></tr></thead>
            <tbody>{p.entries.map((e: any) => (
              <tr key={e.id}><td>{date(e.date)}</td><td>{e.employee}</td><td className="n">{hours(e.hours)}</td><td className="small">{e.note}</td>
                <td className="small">{!e.billable ? <span className="muted">non facturable</span> : e.invoice ? <Link href={`/app/ventes/${e.invoice.id}`}>{e.invoice.number ?? 'Brouillon'}</Link> : <span className="muted">à facturer</span>}</td></tr>))}</tbody>
          </table></div></details>}
      </section>
    </>
  );
}
