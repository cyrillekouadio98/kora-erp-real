'use client';
import { useState } from 'react';
import { Field } from '@/components/ui';

const COLUMNS = ['Code journal', 'Date (JJMMAA)', 'Type de pièce (FC, FF ou OD)', 'N° compte général', 'N° compte tiers', 'N° de pièce', 'Référence', 'Libellé écriture', 'Débit', 'Crédit'];

/** Export des écritures validées vers Sage 100 : fichier pour un modèle d'import paramétrable, ou fichier au format Sage (.PNM). */
export function SageExportButton({ period }: { period: { from: string; to: string } }) {
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ from: period.from, to: period.to, format: 'csv', withOpening: true });
  const href = `/api/company/accounting/sage-export?from=${f.from}&to=${f.to}&format=${f.format}&withOpening=${f.withOpening}`;
  return <>
    <button type="button" className="btn" onClick={() => { setF({ ...f, from: period.from, to: period.to }); setOpen(true); }}>Export Sage</button>
    {open && (
      <div className="modal-back" onClick={() => setOpen(false)}>
        <div className="modal" role="dialog" aria-label="Export vers Sage 100" style={{ width: 'min(620px, 96vw)' }} onClick={(e) => e.stopPropagation()}>
          <h2 style={{ margin: 0 }}>Export vers Sage 100</h2>
          <p className="small muted" style={{ margin: 0 }}>Les écritures <b>validées</b> de la période, une ligne par ligne d'écriture, encodées pour Sage (Windows). Les codes tiers sont repris sans tiret ni espace (CLI-00001 devient CLI00001) : créez-les ainsi dans Sage.</p>
          <div className="row" style={{ gap: 10 }}>
            <Field label="Du" type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} />
            <Field label="Au" type="date" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} />
          </div>
          <div className="sage-formats" role="radiogroup" aria-label="Format">
            <label className={f.format === 'csv' ? 'on' : undefined}><input type="radio" name="sage-format" checked={f.format === 'csv'} onChange={() => setF({ ...f, format: 'csv' })} />
              <span><b>Format paramétrable</b> (.txt, champs séparés par « ; »)<br /><span className="small muted">Recommandé. Dans Sage : Fichier › Format import/export paramétrable, créez une fois un format « Écritures comptables » avec ces colonnes, dans cet ordre, séparateur « ; », sans ligne d'en-tête :</span>
                <ol className="small">{COLUMNS.map((c) => <li key={c}>{c}</li>)}</ol></span></label>
            <label className={f.format === 'pnm' ? 'on' : undefined}><input type="radio" name="sage-format" checked={f.format === 'pnm'} onChange={() => setF({ ...f, format: 'pnm' })} />
              <span><b>Format Sage</b> (.PNM, longueur fixe)<br /><span className="small muted">Import direct par Fichier › Import › Format Sage. À valider d'abord sur une courte période avant un transfert complet.</span></span></label>
          </div>
          <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={f.withOpening} onChange={(e) => setF({ ...f, withOpening: e.target.checked })} />Inclure les à-nouveaux (journal AN)</label>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn" onClick={() => setOpen(false)}>Fermer</button>
            <a className={`btn primary${!f.from || !f.to || f.from > f.to ? ' disabled' : ''}`} href={href} onClick={(e) => { if (!f.from || !f.to || f.from > f.to) e.preventDefault(); }}>Télécharger le fichier</a>
          </div>
        </div>
      </div>)}
  </>;
}
