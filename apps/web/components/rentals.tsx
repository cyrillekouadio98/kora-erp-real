'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { money } from '@/lib/format';
import { Alert, Field, Pill } from '@/components/ui';
import { useAction } from '@/components/ui';

export const UNIT_KINDS: Record<string, string> = {
  apartment: 'Appartement', house: 'Villa / maison', studio: 'Studio', room: 'Chambre', shop: 'Magasin', office: 'Bureau', warehouse: 'Entrepôt', land: 'Terrain', parking: 'Parking', other: 'Autre',
};
export const UNIT_STATE: Record<string, [string, 'ok' | 'warn' | 'mute']> = { occupied: ['Loué', 'ok'], ending: ['Départ prévu', 'warn'], vacant: ['Vacant', 'mute'] };
export const PERIODICITY: Record<string, string> = { monthly: 'Mensuel', quarterly: 'Trimestriel' };
export const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
export const period = (a?: string | null, b?: string | null) => (a && b ? `${fr(a)} – ${fr(b)}` : '—');
const fr = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;

export function UnitState({ s }: { s: string }) { const [l, tone] = UNIT_STATE[s] ?? [s, 'mute']; return <Pill tone={tone}>{l}</Pill>; }

export type RentalOptions = { sites: { id: string; name: string }[]; defaultSiteId: string | null; tenants: { id: string; code: string; name: string; phone: string | null }[]; accounts: { id: string; name: string; kind: string }[]; canCash: boolean };
export function useRentalOptions() {
  const [o, setO] = useState<RentalOptions | null>(null);
  useEffect(() => { api<RentalOptions>('/company/rentals/options').then(setO, () => {}); }, []);
  return o;
}

export function Modal({ title, onClose, onSubmit, children }: { title: string; onClose: () => void; onSubmit: (e: React.FormEvent) => void; children: React.ReactNode }) {
  return <div className="modal-back" onClick={onClose}><form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={onSubmit} style={{ display: 'grid', gap: 10 }}>
    <h2>{title}</h2>{children}</form></div>;
}
const Buttons = ({ busy, label, onClose }: { busy: boolean; label: string; onClose: () => void }) => (
  <div className="row"><button className="btn primary" disabled={busy}>{label}</button><button type="button" className="btn" onClick={onClose}>Annuler</button></div>
);

/** Immeuble, villa ou terrain (création ou modification). */
export function PropertyForm({ property, options, onClose, onSaved }: { property?: any; options: RentalOptions; onClose: () => void; onSaved: (id: string) => void }) {
  const [f, setF] = useState({ name: property?.name ?? '', address: property?.address ?? '', city: property?.city ?? '', notes: property?.notes ?? '', siteId: property?.siteId ?? options.defaultSiteId ?? '' });
  const { busy, error, run } = useAction();
  const submit = (e: React.FormEvent) => { e.preventDefault(); run(async () => {
    const body = { ...f, siteId: f.siteId || null };
    if (property) { await api(`/company/rentals/properties/${property.id}`, { method: 'PATCH', body }); onSaved(property.id); }
    else onSaved((await api<{ id: string }>('/company/rentals/properties', { body })).id);
  }); };
  return (
    <Modal title={property ? `Modifier ${property.name}` : 'Nouveau bien'} onClose={onClose} onSubmit={submit}>
      <Alert>{error}</Alert>
      <Field label="Nom du bien" required minLength={2} placeholder="Ex. Résidence Les Palmiers" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
      <div className="grid2">
        <Field label="Adresse" value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} />
        <Field label="Commune / ville" placeholder="Ex. Cocody" value={f.city} onChange={(e) => setF({ ...f, city: e.target.value })} />
        {options.sites.length > 1 && <label className="field">Site<select className="input" value={f.siteId} onChange={(e) => setF({ ...f, siteId: e.target.value })}>{options.sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>}
      </div>
      <label className="field">Notes<textarea className="input" rows={2} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></label>
      <Buttons busy={busy} label={property ? 'Enregistrer' : 'Ajouter le bien'} onClose={onClose} />
    </Modal>
  );
}

/** Lot d'un bien : appartement, magasin, bureau… avec le loyer proposé. */
export function UnitForm({ propertyId, unit, onClose, onSaved }: { propertyId: string; unit?: any; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ name: unit?.name ?? '', kind: unit?.kind ?? 'apartment', area: unit?.area ?? '', rent: unit?.rent ?? '', charges: unit?.charges ?? '', notes: unit?.notes ?? '' });
  const { busy, error, run } = useAction();
  const num = (v: any) => (v === '' || v === null ? null : Number(v));
  const submit = (e: React.FormEvent) => { e.preventDefault(); run(async () => {
    const body = { name: f.name, kind: f.kind, area: num(f.area), rent: num(f.rent), charges: num(f.charges), notes: f.notes };
    if (unit) await api(`/company/rentals/units/${unit.id}`, { method: 'PATCH', body }); else await api(`/company/rentals/properties/${propertyId}/units`, { body });
    onSaved();
  }); };
  return (
    <Modal title={unit ? `Modifier ${unit.name}` : 'Nouveau lot'} onClose={onClose} onSubmit={submit}>
      <Alert>{error}</Alert>
      <div className="grid2">
        <Field label="Nom du lot" required placeholder="Ex. Appartement A1, Magasin 2" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        <label className="field">Type<select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{Object.entries(UNIT_KINDS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
        <Field label="Surface (m²)" type="number" min={0} step="any" value={f.area} onChange={(e) => setF({ ...f, area: e.target.value })} />
        <span />
        <Field label="Loyer mensuel proposé (HT)" type="number" min={0} step="any" value={f.rent} onChange={(e) => setF({ ...f, rent: e.target.value })} />
        <Field label="Charges mensuelles proposées" type="number" min={0} step="any" value={f.charges} onChange={(e) => setF({ ...f, charges: e.target.value })} />
      </div>
      <label className="field">Notes<textarea className="input" rows={2} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></label>
      <Buttons busy={busy} label={unit ? 'Enregistrer' : 'Ajouter le lot'} onClose={onClose} />
    </Modal>
  );
}

/** Nouveau bail sur un lot. */
export function LeaseForm({ unit, options, onClose, onSaved }: { unit: { id: string; name: string; property: string; kind: string; rent: number | null; charges: number | null }; options: RentalOptions; onClose: () => void; onSaved: (id: string) => void }) {
  const commercial = ['shop', 'office', 'warehouse'].includes(unit.kind);
  const [f, setF] = useState<any>({ contactId: '', startDate: today(), endDate: '', periodicity: 'monthly', rent: unit.rent ?? '', charges: unit.charges ?? '', vatRate: commercial ? 18 : 0, paymentDays: 5, deposit: unit.rent ? unit.rent * 2 : '', notes: '' });
  const { busy, error, run } = useAction();
  const submit = (e: React.FormEvent) => { e.preventDefault(); run(async () => {
    const r = await api<{ id: string }>('/company/rentals/leases', { body: { unitId: unit.id, contactId: f.contactId, startDate: f.startDate, endDate: f.endDate || null, periodicity: f.periodicity,
      rent: Number(f.rent), charges: Number(f.charges || 0), vatRate: Number(f.vatRate), paymentDays: Number(f.paymentDays), deposit: Number(f.deposit || 0), notes: f.notes } });
    onSaved(r.id);
  }); };
  const monthly = Number(f.rent || 0) + Number(f.charges || 0);
  return (
    <Modal title={`Nouveau bail — ${unit.property}, ${unit.name}`} onClose={onClose} onSubmit={submit}>
      <Alert>{error}</Alert>
      <label className="field">Locataire<select className="input" required value={f.contactId} onChange={(e) => setF({ ...f, contactId: e.target.value })}>
        <option value="">— Choisir un client —</option>{options.tenants.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.code})</option>)}</select>
        <span className="small muted">Le locataire est un contact client : créez-le d&apos;abord dans Contacts s&apos;il n&apos;existe pas.</span></label>
      <div className="grid2">
        <Field label="Début du bail" type="date" required value={f.startDate} onChange={(e) => setF({ ...f, startDate: e.target.value })} />
        <Field label="Fin (facultatif)" type="date" min={f.startDate} value={f.endDate} onChange={(e) => setF({ ...f, endDate: e.target.value })} />
        <Field label="Loyer mensuel HT (FCFA)" type="number" min={1} step="any" required value={f.rent} onChange={(e) => setF({ ...f, rent: e.target.value })} />
        <Field label="Charges mensuelles (FCFA)" type="number" min={0} step="any" value={f.charges} onChange={(e) => setF({ ...f, charges: e.target.value })} />
        <label className="field">Appel de loyer<select className="input" value={f.periodicity} onChange={(e) => setF({ ...f, periodicity: e.target.value })}>{Object.entries(PERIODICITY).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
        <label className="field">TVA<select className="input" value={f.vatRate} onChange={(e) => setF({ ...f, vatRate: e.target.value })}><option value={0}>Sans TVA (habitation)</option><option value={18}>18 % (local professionnel)</option></select></label>
        <Field label="Délai de paiement (jours après le début de période)" type="number" min={0} max={60} value={f.paymentDays} onChange={(e) => setF({ ...f, paymentDays: e.target.value })} />
        <Field label="Caution (FCFA)" type="number" min={0} step="any" value={f.deposit} onChange={(e) => setF({ ...f, deposit: e.target.value })} />
      </div>
      <p className="small muted" style={{ margin: 0 }}>Appel {f.periodicity === 'monthly' ? 'mensuel' : 'trimestriel'} : {money(monthly * (f.periodicity === 'monthly' ? 1 : 3) * (1 + Number(f.vatRate) / 100))} TTC, préparé en facture au début de chaque période.</p>
      <label className="field">Notes (reprises sur les appels de loyer)<textarea className="input" rows={2} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></label>
      <Buttons busy={busy} label="Créer le bail" onClose={onClose} />
    </Modal>
  );
}

/** Choix du compte de trésorerie (encaissement ou restitution de la caution). */
export function AccountForm({ title, text, label, options, onClose, onSubmit }: { title: string; text: string; label: string; options: RentalOptions; onClose: () => void; onSubmit: (b: { accountId: string; date: string }) => Promise<void> }) {
  const [f, setF] = useState({ accountId: '', date: today() });
  const { busy, error, run } = useAction();
  return (
    <Modal title={title} onClose={onClose} onSubmit={(e) => { e.preventDefault(); run(() => onSubmit(f)); }}>
      <Alert>{error}</Alert>
      <p className="small muted" style={{ margin: 0 }}>{text}</p>
      <label className="field">Compte<select className="input" required value={f.accountId} onChange={(e) => setF({ ...f, accountId: e.target.value })}>
        <option value="">— Choisir —</option>{options.accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
      <Field label="Date" type="date" required max={today()} value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} />
      <Buttons busy={busy} label={label} onClose={onClose} />
    </Modal>
  );
}
