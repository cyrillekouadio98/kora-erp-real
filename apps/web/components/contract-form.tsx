'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { money, VAT_RATES } from '@/lib/format';
import { Alert, Field, useAction } from '@/components/ui';

export const PERIODICITIES: Record<string, string> = { monthly: 'Mensuel', quarterly: 'Trimestriel', semiannual: 'Semestriel', yearly: 'Annuel' };
export const CONTRACT_STATUS: Record<string, [string, 'ok' | 'warn' | 'mute']> = { active: ['Actif', 'ok'], suspended: ['Suspendu', 'warn'], ended: ['Terminé', 'mute'] };

interface Line { productId: string; description: string; quantity: string; unitPrice: string; discountPct: string; vatRate: number }
const EMPTY: Line = { productId: '', description: '', quantity: '1', unitPrice: '', discountPct: '0', vatRate: 18 };
const today = () => new Date().toISOString().slice(0, 10);
const lineHt = (l: Line) => Math.max(0, Math.round(Number(l.quantity || 0) * Number(l.unitPrice || 0) * (1 - Number(l.discountPct || 0) / 100)));

/** Saisie d'un contrat (création ou modification) : client, intitulé, périodicité, dates et lignes facturées à chaque période. */
export function ContractForm({ contract, onSaved, onCancel }: { contract?: any; onSaved: (c: any) => void; onCancel?: () => void }) {
  const billed = (contract?.periodsBilled ?? 0) > 0;
  const [contacts, setContacts] = useState<any[]>([]);
  const [products, setProducts] = useState<any[]>([]);
  const [f, setF] = useState({
    contactId: contract?.contact.id ?? '', title: contract?.title ?? '', periodicity: contract?.periodicity ?? 'monthly',
    startDate: contract?.startDate ?? today(), endDate: contract?.endDate ?? '', notes: contract?.notes ?? '',
  });
  const [lines, setLines] = useState<Line[]>(contract?.lines?.map((l: any) => ({ productId: l.productId ?? '', description: l.description, quantity: String(l.quantity), unitPrice: String(l.unitPrice), discountPct: String(l.discountPct), vatRate: l.vatRate })) ?? [{ ...EMPTY }]);
  const { busy, error, run } = useAction();
  useEffect(() => {
    api<any[]>('/company/contacts').then((c) => setContacts(c.filter((x) => x.kind !== 'supplier' && !x.archivedAt)), () => {});
    api<any[]>('/company/products').then(setProducts, () => {});
  }, []);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  const setLine = (i: number, patch: Partial<Line>) => setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const pick = (i: number, id: string) => {
    const p = products.find((x) => x.id === id);
    setLine(i, p ? { productId: p.id, description: p.name, unitPrice: String(p.salePrice), vatRate: p.vatRate } : { productId: '' });
  };
  const ht = lines.reduce((t, l) => t + lineHt(l), 0);
  const ttc = lines.reduce((t, l) => t + lineHt(l) + Math.round((lineHt(l) * l.vatRate) / 100), 0);

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      const body: any = {
        title: f.title, notes: f.notes || null, endDate: f.endDate || null,
        lines: lines.map((l) => ({ productId: l.productId || null, description: l.description, quantity: Number(l.quantity), unitPrice: Number(l.unitPrice), discountPct: Number(l.discountPct || 0), vatRate: l.vatRate })),
        ...(!billed ? { contactId: f.contactId, periodicity: f.periodicity, startDate: f.startDate } : {}),
      };
      onSaved(contract ? await api(`/company/contracts/${contract.id}`, { method: 'PATCH', body }) : await api('/company/contracts', { body }));
    });
  };

  return (
    <form className="card form" onSubmit={save}>
      <header><h2>{contract ? `Modifier le contrat ${contract.number}` : 'Nouveau contrat'}</h2>
        <span className="small muted">Facturé à échoir : la facture de chaque période est préparée en brouillon le jour où elle commence.</span></header>
      <Alert>{error}</Alert>
      {billed && <Alert kind="info">Des périodes sont déjà facturées : le client, la périodicité et la date de début ne changent plus. Les nouvelles lignes s'appliquent aux prochaines factures.</Alert>}
      <div className="grid2">
        <label className="field">Client
          <select className="input" required disabled={billed} value={f.contactId} onChange={set('contactId')}>
            <option value="">— Choisir un client —</option>{contacts.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}
          </select></label>
        <Field label="Intitulé" required value={f.title} onChange={set('title')} placeholder="Ex. Maintenance du parc informatique" />
        <label className="field">Périodicité
          <select className="input" disabled={billed} value={f.periodicity} onChange={set('periodicity')}>{Object.entries(PERIODICITIES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
        <Field label="Début du contrat (première période)" type="date" required disabled={billed} value={f.startDate} onChange={set('startDate')} />
        <Field label="Fin du contrat (facultatif)" type="date" min={f.startDate} value={f.endDate} onChange={set('endDate')} />
      </div>
      <div className="table-wrap"><table className="lines">
        <thead><tr><th style={{ minWidth: 170 }}>Article</th><th style={{ minWidth: 220 }}>Désignation</th><th className="n">Qté</th><th className="n">Prix unit. HT</th><th className="n">Remise %</th><th>TVA</th><th className="n">Total HT</th><th /></tr></thead>
        <tbody>{lines.map((l, i) => (
          <tr key={i}>
            <td><select className="input" value={l.productId} onChange={(e) => pick(i, e.target.value)} aria-label={`Article ligne ${i + 1}`}>
              <option value="">Saisie libre</option>{products.map((p) => <option key={p.id} value={p.id}>{p.code} · {p.name}</option>)}</select></td>
            <td><input className="input" required value={l.description} onChange={(e) => setLine(i, { description: e.target.value })} aria-label={`Désignation ligne ${i + 1}`} /></td>
            <td><input className="input n" type="number" min="0.001" step="any" required value={l.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} aria-label={`Quantité ligne ${i + 1}`} style={{ width: 80 }} /></td>
            <td><input className="input n" type="number" min="0" step="any" required value={l.unitPrice} onChange={(e) => setLine(i, { unitPrice: e.target.value })} aria-label={`Prix ligne ${i + 1}`} style={{ width: 120 }} /></td>
            <td><input className="input n" type="number" min="0" max="100" step="any" value={l.discountPct} onChange={(e) => setLine(i, { discountPct: e.target.value })} aria-label={`Remise ligne ${i + 1}`} style={{ width: 70 }} /></td>
            <td><select className="input" value={l.vatRate} onChange={(e) => setLine(i, { vatRate: Number(e.target.value) })} aria-label={`TVA ligne ${i + 1}`} style={{ minWidth: 78 }}>{VAT_RATES.map((r) => <option key={r} value={r}>{r} %</option>)}</select></td>
            <td className="n" style={{ whiteSpace: 'nowrap' }}>{money(lineHt(l))}</td>
            <td>{lines.length > 1 && <button type="button" className="btn sm danger" onClick={() => setLines(lines.filter((_, j) => j !== i))} aria-label={`Supprimer la ligne ${i + 1}`}>✕</button>}</td>
          </tr>))}</tbody>
      </table></div>
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <button type="button" className="btn" onClick={() => setLines([...lines, { ...EMPTY }])}>+ Ajouter une ligne</button>
        <dl className="totals"><dt>Par période HT</dt><dd>{money(ht)}</dd><dt className="grand">Par période TTC</dt><dd className="grand">{money(ttc)}</dd></dl>
      </div>
      <label className="field">Mentions reprises sur chaque facture (facultatif)<textarea className="input" rows={2} value={f.notes} onChange={set('notes')} /></label>
      <div className="row">
        <button className="btn primary" disabled={busy || !f.contactId}>{busy ? 'Enregistrement…' : 'Enregistrer le contrat'}</button>
        {onCancel && <button type="button" className="btn" onClick={onCancel}>Annuler</button>}
      </div>
    </form>
  );
}
