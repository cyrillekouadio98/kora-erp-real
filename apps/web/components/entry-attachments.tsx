'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { date } from '@/lib/format';
import { FILE_ACCEPT, fileSize, upload } from '@/lib/upload';
import { Alert, useAction } from '@/components/ui';

/** Trombone : bouton des pièces justificatives d'une écriture, avec leur nombre. */
export function Clip({ count, onClick }: { count: number; onClick: () => void }) {
  return (
    <button type="button" className={`btn sm clip${count ? ' has' : ''}`} onClick={onClick}
      title={count ? `${count} pièce${count > 1 ? 's' : ''} justificative${count > 1 ? 's' : ''}` : 'Joindre une pièce justificative'}
      aria-label={count ? `Pièces justificatives (${count})` : 'Joindre une pièce justificative'}>
      <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
        d="M21 11.5 12.5 20a5.5 5.5 0 0 1-7.8-7.8l9-9a3.7 3.7 0 0 1 5.2 5.2l-9 9a1.8 1.8 0 0 1-2.6-2.6l8.3-8.3" /></svg>
      {count > 0 && <span>{count}</span>}
    </button>
  );
}

/**
 * Pièces justificatives d'une écriture : aperçu des photos, PDF à ouvrir ou télécharger, ajout (plusieurs fichiers ou
 * glisser-déposer) et retrait. Les pièces d'une période clôturée restent archivées : le serveur refuse leur retrait.
 */
export function EntryAttachments({ entry, canAdd, canRemove, onClose, onChange }: {
  entry: { id: string; number: string | null; label: string; date: string }; canAdd: boolean; canRemove: boolean; onClose: () => void; onChange: () => void;
}) {
  const [files, setFiles] = useState<any[] | null>(null);
  const [drag, setDrag] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const { busy, error, run, setError } = useAction();
  const load = useCallback(() => api<any[]>(`/company/accounting/entries/${entry.id}/attachments`).then(setFiles, (e) => setError(e.message)), [entry.id, setError]);
  useEffect(() => { load(); }, [load]);

  const add = (list: FileList | File[]) => run(async () => {
    for (const f of Array.from(list)) await upload(`/company/accounting/entries/${entry.id}/attachments`, f);
    await load(); onChange();
  });
  const remove = (f: any) => {
    if (!confirm(`Retirer la pièce « ${f.name} » de l'écriture ?`)) return;
    run(async () => { await api(`/company/accounting/attachments/${f.id}`, { method: 'DELETE' }); await load(); onChange(); });
  };

  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" role="dialog" aria-label="Pièces justificatives" onClick={(e) => e.stopPropagation()} style={{ width: 'min(760px, 96vw)' }}>
        <header className="row" style={{ alignItems: 'baseline' }}>
          <h2 style={{ margin: 0 }}>Pièces justificatives</h2>
          <span className="small muted">{entry.number ?? 'Brouillon'} · {date(entry.date)} · {entry.label}</span>
        </header>
        <Alert>{error}</Alert>
        <div className="att-grid">
          {files?.map((f) => (
            <div key={f.id} className="att-card">
              <a className="att-preview" href={`/api${f.url}`} target="_blank" rel="noreferrer" title="Ouvrir dans un nouvel onglet">
                {f.mime.startsWith('image/') ? <img src={`/api${f.url}`} alt={f.name} loading="lazy" /> : <span className="att-pdf">PDF</span>}
              </a>
              <div className="att-meta">
                <b title={f.name}>{f.name}</b>
                <span className="small muted">{fileSize(f.size)} · {date(f.createdAt)}{f.uploadedBy ? ` · ${f.uploadedBy}` : ''}</span>
                <div className="row" style={{ gap: 6 }}>
                  <a className="btn sm" href={`/api${f.url}?download=1`}>Télécharger</a>
                  {canRemove && <button type="button" className="btn sm danger" disabled={busy} onClick={() => remove(f)}>Retirer</button>}
                </div>
              </div>
            </div>))}
          {files && !files.length && !canAdd && <p className="muted">Aucune pièce jointe à cette écriture.</p>}
        </div>
        {canAdd && (
          <div className={`att-drop${drag ? ' over' : ''}`} onClick={() => input.current?.click()}
            onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
            onDrop={(e) => { e.preventDefault(); setDrag(false); if (e.dataTransfer.files.length) add(e.dataTransfer.files); }}>
            <input ref={input} type="file" multiple hidden accept={FILE_ACCEPT} onChange={(e) => { if (e.target.files?.length) add(e.target.files); e.target.value = ''; }} />
            <b>{busy ? 'Envoi…' : 'Ajouter des pièces'}</b>
            <span className="small muted">Glissez ici ou cliquez : photo (JPEG, PNG, WebP) ou PDF, 5 Mo au plus, 10 pièces par écriture.</span>
          </div>)}
        <div className="row" style={{ justifyContent: 'flex-end' }}><button type="button" className="btn" onClick={onClose}>Fermer</button></div>
      </div>
    </div>
  );
}
