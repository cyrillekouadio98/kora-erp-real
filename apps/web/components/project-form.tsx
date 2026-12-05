'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { money, VAT_RATES } from '@/lib/format';
import { Alert, Field, useAction } from '@/components/ui';

export const BILLING_MODES: Record<string, string> = { fixed: 'Forfait', time: 'Régie' };
export const PROJECT_STATUS: Record<string, [string, 'ok' | 'mute']> = { active: ['En cours', 'ok'], closed: ['Clos', 'mute'] };
export const RATE_SOURCES: Record<string, string> = { set: 'saisi', payslip: 'dernier bulletin', salary: 'salaire fixe', none: 'inconnu' };
const today = () => new Date().toISOString().slice(0, 10);
export interface MilestoneRow { label: string; pct: string }
export const DEFAULT_MILESTONES: MilestoneRow[] = [{ label: 'Acompte à la commande', pct: '30' }, { label: 'Situation de travaux', pct: '40' }, { label: 'Solde à la réception', pct: '30' }];

/** Jalons d'un forfait : intitulé et pourcentage du montant ; le total ne dépasse pas 100 %. */
export function MilestonesEditor({ rows, onChange, amount, locked = 0 }: { rows: MilestoneRow[]; onChange: (r: MilestoneRow[]) => void; amount: number; locked?: number }) {
  const total = locked + rows.reduce((s, m) => s + Number(m.pct || 0), 0);
  const set = (i: number, patch: Partial<MilestoneRow>) => onChange(rows.map((m, j) => (j === i ? { ...m, ...patch } : m)));
  return (
    <div className="milestones">
      {rows.map((m, i) => (
        <div key={i} className="row milestone-row">
          <input className="input" required value={m.label} onChange={(e) => set(i, { label: e.target.value })} aria-label={`Intitulé du jalon ${i + 1}`} placeholder="Ex. Acompte à la commande" />
          <span className="row" style={{ gap: 4, flexWrap: 'nowrap' }}><input className="input n" type="number" min="0.01" max="100" step="any" required value={m.pct} onChange={(e) => set(i, { pct: e.target.value })} aria-label={`Pourcentage du jalon ${i + 1}`} style={{ width: 80 }} /> %</span>
          <span className="small muted n" style={{ minWidth: 110 }}>{money(Math.round(amount * Number(m.pct || 0) / 100))}</span>
          <button type="button" className="btn sm danger" onClick={() => onChange(rows.filter((_, j) => j !== i))} aria-label={`Supprimer le jalon ${i + 1}`}>✕</button>
        </div>))}
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <button type="button" className="btn sm" onClick={() => onChange([...rows, { label: '', pct: String(Math.max(0, 100 - total)) }])}>+ Ajouter un jalon</button>
        <span className={`small ${total > 100 ? 'err-text' : 'muted'}`}>Total : {total.toLocaleString('fr-FR')} %{total < 100 && ` · ${(100 - total).toLocaleString('fr-FR')} % non planifiés`}{total > 100 && ' — dépasse 100 %'}</span>
      </div>
    </div>
  );
}

/** Saisie d'un projet (création ou modification) : client, intitulé, mode de facturation, montant ou taux, dates. */
export function ProjectForm({ project, onSaved, onCancel }: { project?: any; onSaved: (p: any) => void; onCancel?: () => void }) {
  const billed = (project?.invoices?.length ?? 0) > 0;
  const [contacts, setContacts] = useState<any[]>([]);
  const [f, setF] = useState({
    contactId: project?.contact.id ?? '', title: project?.title ?? '', billingMode: project?.billingMode ?? 'fixed',
    fixedAmount: project?.fixedAmount ? String(project.fixedAmount) : '', hourlyRate: project?.hourlyRate ? String(project.hourlyRate) : '', vatRate: project?.vatRate ?? 18,
    budgetHours: project?.budgetHours ? String(project.budgetHours) : '', startDate: project?.startDate ?? today(), endDate: project?.endDate ?? '', notes: project?.notes ?? '',
    retentionPct: project?.retention ? String(project.retention.pct) : '', advancePct: project?.advance ? String(project.advance.pct) : '',
    receptionDate: project?.retention?.receptionDate ?? '', retentionReleaseDate: project?.retention?.releaseDate ?? '',
  });
  const advanceBilled = !!project?.advance?.invoice;
  const released = !!project?.retention?.releasedAt;
  const [milestones, setMilestones] = useState<MilestoneRow[]>(DEFAULT_MILESTONES);
  const { busy, error, run } = useAction();
  useEffect(() => { api<any[]>('/company/contacts').then((c) => setContacts(c.filter((x) => x.kind !== 'supplier' && !x.archivedAt)), () => {}); }, []);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  const fixed = f.billingMode === 'fixed';

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      const body: any = {
        title: f.title, vatRate: Number(f.vatRate), startDate: f.startDate, endDate: f.endDate || null, notes: f.notes || null,
        budgetHours: f.budgetHours ? Number(f.budgetHours) : null,
        fixedAmount: fixed ? Number(f.fixedAmount) : null, hourlyRate: fixed ? null : Number(f.hourlyRate),
        ...(!billed ? { contactId: f.contactId, billingMode: f.billingMode } : {}),
        ...(!project && fixed ? { milestones: milestones.map((m) => ({ label: m.label, pct: Number(m.pct) })) } : {}),
        ...(!released ? { retentionPct: f.retentionPct ? Number(f.retentionPct) : null } : {}),
        ...(!advanceBilled ? { advancePct: fixed && f.advancePct ? Number(f.advancePct) : null } : {}),
        ...(f.retentionPct ? { receptionDate: f.receptionDate || null, ...(f.retentionReleaseDate || project?.retention?.releaseDate ? { retentionReleaseDate: f.retentionReleaseDate || null } : {}) } : {}),
      };
      onSaved(project ? await api(`/company/projects/${project.id}`, { method: 'PATCH', body }) : await api('/company/projects', { body }));
    });
  };

  return (
    <form className="card form" onSubmit={save}>
      <header><h2>{project ? `Modifier le projet ${project.number}` : 'Nouveau projet'}</h2></header>
      <Alert>{error}</Alert>
      {billed && <Alert kind="info">Ce projet est déjà facturé : le client et le mode de facturation ne changent plus.</Alert>}
      <div className="grid2">
        <label className="field">Client
          <select className="input" required disabled={billed} value={f.contactId} onChange={set('contactId')}>
            <option value="">— Choisir un client —</option>{contacts.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}
          </select></label>
        <Field label="Intitulé" required value={f.title} onChange={set('title')} placeholder="Ex. Rénovation du hall, Mission d'audit 2026" />
      </div>
      <div className="field">Facturation
        <div className="seg" role="group" aria-label="Mode de facturation">{Object.entries(BILLING_MODES).map(([k, l]) => (
          <button key={k} type="button" disabled={billed} aria-pressed={f.billingMode === k} onClick={() => setF({ ...f, billingMode: k })}>{l}</button>))}</div>
        <span className="small muted">{fixed ? 'Un montant global, facturé par jalons : acompte, situations, solde (en % du montant).' : 'Les heures passées × le taux horaire, facturées en fin de mois.'}</span>
      </div>
      <div className="grid2">
        {fixed
          ? <Field label="Montant du forfait HT (FCFA)" type="number" min={1} step="any" required value={f.fixedAmount} onChange={set('fixedAmount')} />
          : <Field label="Taux horaire facturé HT (FCFA)" type="number" min={1} step="any" required value={f.hourlyRate} onChange={set('hourlyRate')} />}
        <label className="field">TVA<select className="input" value={f.vatRate} onChange={(e) => setF({ ...f, vatRate: Number(e.target.value) })}>{VAT_RATES.map((r) => <option key={r} value={r}>{r} %</option>)}</select></label>
        <Field label="Début" type="date" required value={f.startDate} onChange={set('startDate')} />
        <Field label="Fin prévue (facultatif)" type="date" min={f.startDate} value={f.endDate} onChange={set('endDate')} />
        <Field label="Budget d'heures (facultatif)" type="number" min={0} step="any" value={f.budgetHours} onChange={set('budgetHours')} />
      </div>
      <fieldset className="project-guarantees">
        <legend>Garanties (facultatif)</legend>
        <div className="grid2">
          <label className="field">Retenue de garantie (% du TTC de chaque facture)
            <input className="input" type="number" min="0" max="20" step="any" disabled={released} value={f.retentionPct} onChange={set('retentionPct')} placeholder="Ex. 5" />
            <span className="small muted">Déduite du net à payer, réclamée après la réception des travaux.</span></label>
          {fixed && <label className="field">Avance de démarrage (% du forfait)
            <input className="input" type="number" min="0" max="50" step="any" disabled={advanceBilled} value={f.advancePct} onChange={set('advancePct')} placeholder="Ex. 20" />
            <span className="small muted">Facturée au début, remboursée au prorata sur chaque situation.</span></label>}
          {project && f.retentionPct && <>
            <Field label="Réception des travaux" type="date" value={f.receptionDate} onChange={set('receptionDate')} />
            <label className="field">Libération de la retenue prévue le
              <input className="input" type="date" min={f.receptionDate || undefined} value={f.retentionReleaseDate} onChange={set('retentionReleaseDate')} />
              <span className="small muted">Par défaut, un an après la réception.</span></label></>}
        </div>
      </fieldset>
      {!project && fixed && <div className="field">Jalons de facturation
        <MilestonesEditor rows={milestones} onChange={setMilestones} amount={Number(f.fixedAmount || 0)} /></div>}
      <label className="field">Notes (facultatif)<textarea className="input" rows={2} value={f.notes} onChange={set('notes')} /></label>
      <div className="row">
        <button className="btn primary" disabled={busy || !f.contactId}>{busy ? 'Enregistrement…' : 'Enregistrer le projet'}</button>
        {onCancel && <button type="button" className="btn" onClick={onCancel}>Annuler</button>}
      </div>
    </form>
  );
}
