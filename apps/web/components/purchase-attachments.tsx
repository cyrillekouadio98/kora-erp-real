'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { date } from '@/lib/format';
import { FILE_ACCEPT, fileSize, upload } from '@/lib/upload';
import { Alert, useAction } from '@/components/ui';

/**
 * Fichier de la facture reçue (PDF ou photo), joint au document d'achat : ouverture, téléchargement, ajout tant que
 * le document est modifiable, retrait seulement en brouillon (le serveur garde le fichier d'un document validé).
 */
export function PurchaseAttachments({ documentId, canAdd, canRemove }: { documentId: string; canAdd: boolean; canRemove: boolean }) {
  const [files, setFiles] = useState<any[] | null>(null);
  const [drag, setDrag] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const { busy, error, run, setError } = useAction();
  const load = useCallback(() => api<any[]>(`/company/purchases/documents/${documentId}/attachments`).then(setFiles, (e) => setError(e.message)), [documentId, setError]);
  useEffect(() => { load(); }, [load]);
  if (files && !files.length && !canAdd) return null;

  const add = (list: FileList | File[]) => run(async () => {
    for (const f of Array.from(list)) await upload(`/company/purchases/documents/${documentId}/attachments`, f);
    await load();
  });
  const remove = (f: any) => {
    if (!confirm(`Retirer le fichier « ${f.name} » ?`)) return;
    run(async () => { await api(`/company/purchases/attachments/${f.id}`, { method: 'DELETE' }); await load(); });
  };

  return (
    <section className="card no-print">
      <header><h2>Facture reçue</h2><span className="small muted">Fichier du fournisseur, conservé avec le document</span></header>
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
      </div>
      {canAdd && (
        <div className={`att-drop${drag ? ' over' : ''}`} onClick={() => input.current?.click()}
          onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
          onDrop={(e) => { e.preventDefault(); setDrag(false); if (e.dataTransfer.files.length) add(e.dataTransfer.files); }}>
          <input ref={input} type="file" multiple hidden accept={FILE_ACCEPT} onChange={(e) => { if (e.target.files?.length) add(e.target.files); e.target.value = ''; }} />
          <b>{busy ? 'Envoi…' : 'Joindre la facture reçue'}</b>
          <span className="small muted">Glissez ici ou cliquez : PDF ou photo (JPEG, PNG, WebP), 5 Mo au plus.</span>
        </div>)}
    </section>
  );
}
