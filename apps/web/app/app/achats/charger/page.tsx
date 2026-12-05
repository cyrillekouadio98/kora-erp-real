'use client';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { pdfLines } from '@/lib/import-files';
import { money } from '@/lib/format';
import { FILE_ACCEPT, fileSize, upload } from '@/lib/upload';
import { SalesEditor } from '@/components/sales-editor';
import { useSession } from '@/components/session';
import { Alert, useAction } from '@/components/ui';

/**
 * Chargement d'une facture fournisseur : le PDF est lu dans le navigateur (rien n'est envoyé à un service extérieur),
 * Kora propose le brouillon à vérifier à côté du document ; le fichier est joint à la facture à l'enregistrement.
 * Une photo ou un PDF scanné ne contient pas de texte : le fichier est joint et la facture se saisit à la main.
 */
export default function LoadSupplierInvoicePage() {
  const router = useRouter();
  const { has, can } = useSession();
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [reading, setReading] = useState<any>(null);
  const [lines, setLines] = useState<string[][] | null>(null);
  const [round, setRound] = useState(0);
  const [drag, setDrag] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const { busy, error, run, setError } = useAction();
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  if (!has('supplier_invoice_capture')) return <Alert kind="info">Le chargement des factures fournisseurs n'est pas activé pour votre entreprise.</Alert>;
  if (!can('purchases.create')) return <Alert>Vous n'avez pas le droit de saisir des factures fournisseurs.</Alert>;

  const read = (text: string[][]) => run(async () => {
    setReading(text.length ? await api('/company/purchases/documents/read', { body: { lines: text } }) : { scanned: true, warnings: [] });
    setRound((r) => r + 1);
  });
  const pick = (f: File) => run(async () => {
    if (!FILE_ACCEPT.split(',').includes(f.type)) throw new Error('Fichier non reconnu : PDF ou photo (JPEG, PNG, WebP).');
    setFile(f); setReading(null); setPreview(URL.createObjectURL(f));
    let text: string[][] = [];
    if (f.type === 'application/pdf') text = await pdfLines(await f.arrayBuffer()).catch(() => []);
    setLines(text);
    await read(text);
  });
  const reset = () => { setFile(null); setReading(null); setLines(null); setPreview(null); setError(''); };

  // Proposition remise à l'éditeur de brouillon : fournisseur, numéro, dates, devise et lignes.
  const initial = reading && !reading.scanned ? {
    contact: reading.supplier.contactId ? { id: reading.supplier.contactId } : undefined, supplierRef: reading.supplierRef ?? '',
    issueDate: reading.issueDate ?? undefined, dueDate: reading.dueDate ?? '', currency: reading.currency ?? undefined, lines: reading.lines,
  } : {};

  return (
    <>
      <div className="page-head">
        <div><Link href="/app/achats/factures" className="small">← Factures fournisseurs</Link><h1>Charger une facture fournisseur</h1></div>
        {file && <div className="row"><button className="btn" onClick={reset}>Changer de fichier</button></div>}
      </div>
      <Alert>{error}</Alert>
      {!file ? (
        <div className={`att-drop capture-drop${drag ? ' over' : ''}`} onClick={() => input.current?.click()}
          onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
          onDrop={(e) => { e.preventDefault(); setDrag(false); const f = e.dataTransfer.files[0]; if (f) pick(f); }}>
          <input ref={input} type="file" hidden accept={FILE_ACCEPT} onChange={(e) => { const f = e.target.files?.[0]; if (f) pick(f); e.target.value = ''; }} />
          <b>{busy ? 'Lecture…' : 'Déposez la facture reçue ici'}</b>
          <span className="small muted">PDF ou photo, 5 Mo au plus. Le PDF est lu sur cet ordinateur : rien n'est envoyé hors de Kora.</span>
          <span className="small muted">Kora propose le fournisseur, le numéro, les dates et les lignes ; vous vérifiez avant d'enregistrer le brouillon.</span>
        </div>
      ) : (
        <div className="capture">
          <section className="card capture-file">
            <header><h2>{file.name}</h2><span className="small muted">{fileSize(file.size)}</span></header>
            {preview && (file.type === 'application/pdf'
              ? <iframe src={preview} title="Facture reçue" />
              : <img src={preview} alt="Facture reçue" />)}
          </section>
          <div className="capture-form">
            {busy && !reading && <div className="card muted small">Lecture de la facture…</div>}
            {reading && <Reading reading={reading} onRetry={() => lines && read(lines)} />}
            {reading && <SalesEditor key={round} scope="purchases" type="invoice" initial={initial} onSaved={(d) => run(async () => {
              try { await upload(`/company/purchases/documents/${d.id}/attachments`, file); } catch (e: any) { window.alert(`Brouillon enregistré, mais le fichier n'a pas pu être joint : ${e.message}`); }
              router.replace(`/app/achats/${d.id}`);
            })} />}
          </div>
        </div>
      )}
    </>
  );
}

/** Ce que Kora a lu : totaux du document, points à vérifier, fournisseur à créer s'il n'est pas reconnu. */
function Reading({ reading: r, onRetry }: { reading: any; onRetry: () => void }) {
  if (r.scanned) return <Alert kind="warn">Ce fichier ne contient pas de texte lisible (photo ou PDF scanné) : saisissez la facture ci-dessous, le fichier lui sera joint.</Alert>;
  const t = r.totals;
  return (
    <section className="card capture-read">
      <header><h2>Lu sur la facture</h2>
        {t.ttc !== null && <span className="small">HT {money(t.ht ?? 0)} · TVA {money(t.vat ?? 0)} · <b>TTC {money(t.ttc)}</b>{r.currency ? ` (${r.currency})` : ''}</span>}</header>
      {r.duplicate && <Alert kind="warn">Cette facture semble déjà saisie : <Link href={`/app/achats/${r.duplicate.id}`}>{r.duplicate.number ?? 'brouillon'}</Link>.</Alert>}
      {r.supplier.contactId
        ? <p className="small" style={{ margin: 0 }}>Fournisseur reconnu {r.supplier.matchedBy === 'tax_id' ? 'par son NCC' : 'par son nom'} : <b>{r.supplier.name}</b>.</p>
        : <p className="small" style={{ margin: 0 }}>Fournisseur non reconnu{r.supplier.name ? <> : <b>{r.supplier.name}</b></> : ''}{r.supplier.taxId ? ` (NCC ${r.supplier.taxId})` : ''}.{' '}
          <a href="/app/contacts" target="_blank" rel="noreferrer">Créer sa fiche</a> puis <button type="button" className="btn sm" onClick={onRetry}>relire la facture</button></p>}
      {r.warnings.filter((w: string) => !/déjà enregistrée|Fournisseur non reconnu/.test(w)).map((w: string) => <p key={w} className="small neg" style={{ margin: 0 }}>• {w}</p>)}
      <p className="small muted" style={{ margin: 0 }}>Vérifiez chaque valeur avec le document avant d'enregistrer le brouillon ; la facture se valide ensuite comme une saisie manuelle.</p>
    </section>
  );
}
