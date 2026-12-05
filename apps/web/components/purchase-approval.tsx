'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { Alert, Pill, useAction } from '@/components/ui';

export const APPROVAL_STATUS: Record<string, [string, 'ok' | 'warn' | 'crit' | 'mute']> = {
  pending: ['Approbation en cours', 'warn'], approved: ['Approuvé', 'ok'], rejected: ['Refusé', 'crit'],
};
const ACTION: Record<string, string> = { submitted: 'Approbation demandée', approved: 'Approuvé', rejected: 'Refusé' };

/**
 * Validation des achats sur un brouillon : paliers à franchir, accords obtenus, historique ;
 * demande d'approbation pour le saisissant, accord ou refus motivé pour le valideur du palier suivant.
 */
export function PurchaseApproval({ doc, canSubmit, onChange }: { doc: any; canSubmit: boolean; onChange: (d: any) => void }) {
  const a = doc.approval;
  const [comment, setComment] = useState('');
  const [history, setHistory] = useState(false);
  const { busy, error, run } = useAction();
  if (!a || (!a.required && !a.history.length) || doc.status !== 'draft') return null;
  const send = (path: string) => run(async () => { onChange(await api(`/company/purchases/documents/${doc.id}/${path}`, { body: { comment: comment.trim() || null } })); setComment(''); });
  const st = a.status ? APPROVAL_STATUS[a.status] : null;

  return (
    <section className="card no-print approval-card">
      <header><h2>Approbation {st && <Pill tone={st[1]}>{st[0]}</Pill>}</h2>
        {a.history.length > 0 && <button type="button" className="btn sm" onClick={() => setHistory(!history)}>{history ? 'Masquer' : 'Historique'}</button>}</header>
      <Alert>{error}</Alert>
      {!a.required
        ? <p className="small muted" style={{ margin: 0 }}>Ce document n'a plus besoin d'approbation : il peut être validé directement.</p>
        : <>
          <p className="small" style={{ margin: 0 }}>
            {a.status === 'approved' ? 'Tous les paliers sont approuvés : le document peut être validé.'
              : `Montant de ${money(doc.totalTtc)} TTC : ${a.levels.length > 1 ? `${a.levels.length} paliers à approuver dans l'ordre` : 'un palier à approuver'} avant la validation.`}
          </p>
          <ol className="approval-steps">
            {a.levels.map((l: any) => (
              <li key={l.minAmount} className={l.approvedBy ? 'done' : a.next?.minAmount === l.minAmount ? 'next' : ''}>
                <span><b>{l.roleName}</b> <span className="small muted">dès {money(l.minAmount)}</span></span>
                <span className="small">{l.approvedBy ? <>Approuvé par {l.approvedBy} le {date(String(l.approvedAt).slice(0, 10))}{l.comment && <span className="muted"> — « {l.comment} »</span>}</> : a.next?.minAmount === l.minAmount ? 'En attente' : '—'}</span>
              </li>))}
          </ol>
          {a.status === 'rejected' && (() => { const r = [...a.history].reverse().find((h: any) => h.current && h.action === 'rejected'); return r && <Alert kind="warn">Refusé par {r.user} : « {r.comment} ». Corrigez le brouillon si besoin, puis redemandez l'approbation.</Alert>; })()}
          {a.status === 'pending' && canSubmit && <p className="small muted" style={{ margin: 0 }}>Modifier le brouillon annule l'approbation en cours : elle devra être redemandée.</p>}
          {(a.canDecide || (a.canSubmit && canSubmit)) && <>
            <textarea className="input" rows={2} maxLength={1000} placeholder={a.canDecide ? 'Commentaire (obligatoire pour un refus)' : 'Commentaire pour les valideurs (facultatif)'} value={comment} onChange={(e) => setComment(e.target.value)} />
            <div className="row">
              {a.canSubmit && canSubmit && <button className="btn primary" disabled={busy} onClick={() => send('submit-approval')}>{a.status === 'rejected' ? "Redemander l'approbation" : "Demander l'approbation"}</button>}
              {a.canDecide && <button className="btn primary" disabled={busy} onClick={() => send('approve')}>{a.allAtOnce && a.remaining > 1 ? `Approuver les ${a.remaining} paliers` : `Approuver${a.next ? ` (${a.next.roleName})` : ''}`}</button>}
              {a.canDecide && <button className="btn danger" disabled={busy || !comment.trim()} title={comment.trim() ? undefined : 'Indiquez le motif du refus'} onClick={() => send('reject')}>Refuser</button>}
            </div>
          </>}
        </>}
      {history && <ul className="approval-history small">{a.history.map((h: any, i: number) => (
        <li key={i} className={h.current ? '' : 'muted'}>{date(String(h.at).slice(0, 10))} · <b>{ACTION[h.action]}</b>{h.roleName && ` (${h.roleName})`} par {h.user}{h.comment && ` — « ${h.comment} »`}{!h.current && ' · avant modification'}</li>))}</ul>}
    </section>
  );
}
