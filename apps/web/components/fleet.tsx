'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { Field, Pill, useAction, Alert } from '@/components/ui';

export const VEHICLE_KINDS: Record<string, string> = { car: 'Voiture', pickup: 'Pick-up', van: 'Fourgonnette', truck: 'Camion', motorbike: 'Moto', machine: 'Engin', other: 'Autre' };
export const FUELS: Record<string, string> = { diesel: 'Gasoil', petrol: 'Super', electric: 'Électrique', hybrid: 'Hybride', other: 'Autre' };
export const VEHICLE_STATUS: Record<string, [string, 'ok' | 'warn' | 'mute']> = { active: ['En service', 'ok'], repair: ['En réparation', 'warn'], retired: ['Sorti de la flotte', 'mute'] };
export const DOC_KINDS: Record<string, string> = { insurance: 'Assurance', inspection: 'Visite technique', vignette: 'Vignette', transport_permit: 'Carte de transport', parking: 'Carte de stationnement', other: 'Autre document' };
export const COST_KINDS: Record<string, string> = { fuel: 'Carburant', service: 'Vidange / révision', repair: 'Réparation', tires: 'Pneus', insurance: 'Assurance', tax: 'Vignette, taxes', fine: 'Amende', toll: 'Péage, parking', other: 'Autre' };
/** Regroupement des natures pour les graphiques (quatre couleurs). */
export const COST_GROUPS: { key: string; label: string; kinds: string[]; color: string }[] = [
  { key: 'fuel', label: 'Carburant', kinds: ['fuel'], color: 'var(--series-1)' },
  { key: 'upkeep', label: 'Entretien et réparations', kinds: ['service', 'repair', 'tires'], color: 'var(--series-2)' },
  { key: 'admin', label: 'Assurance et taxes', kinds: ['insurance', 'tax'], color: 'var(--pay-cheque)' },
  { key: 'other', label: 'Autres', kinds: ['fine', 'toll', 'other'], color: 'var(--pay-card)' },
];
export const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
export const km = (n: number) => `${n.toLocaleString('fr-FR')} km`;
export const vehicleName = (v: { plate: string; make?: string | null; model?: string | null }) => [v.make, v.model].filter(Boolean).join(' ');

/** État d'une échéance : expirée, à renouveler (30 jours), à jour. */
export function DocState({ d }: { d?: { state: string; expiresOn: string } | null }) {
  if (!d) return <span className="small muted">—</span>;
  const tone = d.state === 'expired' ? 'crit' : d.state === 'soon' ? 'warn' : 'ok';
  return <span title={d.state === 'expired' ? 'Expirée' : d.state === 'soon' ? 'À renouveler' : 'À jour'}><Pill tone={tone}>{date(d.expiresOn)}</Pill></span>;
}

export function ServiceState({ s }: { s: { dueKm: number; remainingKm: number; state: string } | null }) {
  if (!s) return <span className="small muted">—</span>;
  const tone = s.state === 'expired' ? 'crit' : s.state === 'soon' ? 'warn' : 'ok';
  return <span title={`Prochaine vidange à ${km(s.dueKm)}`}><Pill tone={tone}>{s.remainingKm <= 0 ? `dépassée de ${km(-s.remainingKm)}` : `reste ${km(s.remainingKm)}`}</Pill></span>;
}

type OdoVehicle = { id: string; plate: string; odometer: number; lastReading?: { date: string; odometer: number } | null; serviceIntervalKm?: number | null; service: { dueKm: number } | null };
/** Relevé du compteur kilométrique, avec le décompte avant la prochaine vidange. */
export function OdometerForm({ vehicles, vehicleId, onClose, onSaved }: { vehicles: OdoVehicle[]; vehicleId?: string; onClose: () => void; onSaved: (msg: string) => void }) {
  const [f, setF] = useState({ vehicleId: vehicleId ?? vehicles[0]?.id ?? '', date: today(), odometer: '', note: '' });
  const { busy, error, run } = useAction();
  const v = vehicles.find((x) => x.id === f.vehicleId);
  const reading = f.odometer === '' ? null : Number(f.odometer);
  const left = v?.service && reading !== null ? v.service.dueKm - reading : null;
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      const r = await api<{ odometer: number; service: { dueKm: number; remainingKm: number } | null }>(`/company/fleet/vehicles/${f.vehicleId}/odometer`, { body: { date: f.date, odometer: Number(f.odometer), note: f.note } });
      onSaved(`Compteur de ${v?.plate} relevé à ${km(r.odometer)}.${r.service ? (r.service.remainingKm > 0 ? ` Prochaine vidange dans ${km(r.service.remainingKm)}.` : ` Vidange dépassée de ${km(-r.service.remainingKm)} !`) : ''}`);
    });
  };
  return (
    <Modal title={vehicleId && v ? `Relever le compteur — ${v.plate}` : 'Relever le compteur'} onClose={onClose} onSubmit={submit}>
      <Alert>{error}</Alert>
      <div className="grid2">
        {!vehicleId && <label className="field">Véhicule<select className="input" required value={f.vehicleId} onChange={(e) => setF({ ...f, vehicleId: e.target.value })}>{vehicles.map((x) => <option key={x.id} value={x.id}>{x.plate}</option>)}</select></label>}
        <Field label="Date" type="date" required max={today()} value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} />
        <Field label="Kilométrage au compteur" type="number" min={0} required autoFocus placeholder={v ? `Dernier : ${v.odometer.toLocaleString('fr-FR')}` : undefined} value={f.odometer} onChange={(e) => setF({ ...f, odometer: e.target.value })} />
        <Field label="Note" placeholder="Ex. retour de mission" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} />
      </div>
      {v && <p className="small muted" style={{ margin: 0 }}>
        Dernier kilométrage connu : <b>{km(v.odometer)}</b>{v.lastReading ? ` (le ${date(v.lastReading.date)})` : ''}.{' '}
        {v.service ? <>Prochaine vidange à <b>{km(v.service.dueKm)}</b>{left !== null && reading! >= v.odometer && <> : {left > 0 ? <>il restera <b>{km(left)}</b> à parcourir.</> : <b style={{ color: '#b42318' }}>vidange dépassée de {km(-left)}.</b>}</>}</>
          : 'Indiquez un intervalle de vidange sur la fiche du véhicule pour suivre la prochaine vidange.'}
      </p>}
      <div className="row"><button className="btn primary" disabled={busy || !f.vehicleId}>Enregistrer le relevé</button><button type="button" className="btn" onClick={onClose}>Annuler</button></div>
    </Modal>
  );
}

export type FleetOptions = { sites: { id: string; name: string }[]; defaultSiteId: string | null; drivers: { id: string; name: string; jobTitle: string | null }[]; assets: { id: string; code: string; name: string }[]; accounts: { id: string; name: string; kind: string }[]; canPay: boolean };
export function useFleetOptions() {
  const [o, setO] = useState<FleetOptions | null>(null);
  useEffect(() => { api<FleetOptions>('/company/fleet/options').then(setO, () => {}); }, []);
  return o;
}

const Modal = ({ title, onClose, onSubmit, children }: { title: string; onClose: () => void; onSubmit: (e: React.FormEvent) => void; children: React.ReactNode }) => (
  <div className="modal-back" onClick={onClose}><form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={onSubmit} style={{ display: 'grid', gap: 10 }}>
    <h2>{title}</h2>{children}</form></div>
);

/** Création ou modification d'un véhicule. */
export function VehicleForm({ vehicle, options, onClose, onSaved }: { vehicle?: any; options: FleetOptions; onClose: () => void; onSaved: (id: string) => void }) {
  const [f, setF] = useState<any>(() => vehicle ? {
    plate: vehicle.plate, kind: vehicle.kind, make: vehicle.make ?? '', model: vehicle.model ?? '', fuel: vehicle.fuel, year: vehicle.year ?? '', siteId: vehicle.site.id, driverId: vehicle.driver?.id ?? '',
    fixedAssetId: vehicle.fixedAssetId ?? '', initialOdometer: vehicle.initialOdometer, serviceIntervalKm: vehicle.serviceIntervalKm ?? '', status: vehicle.status, notes: vehicle.notes ?? '',
  } : { plate: '', kind: 'car', make: '', model: '', fuel: 'diesel', year: '', siteId: options.defaultSiteId ?? '', driverId: '', fixedAssetId: '', initialOdometer: '', serviceIntervalKm: 5000, status: 'active', notes: '' });
  const { busy, error, run } = useAction();
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      const body = { plate: f.plate, kind: f.kind, make: f.make, model: f.model, fuel: f.fuel, year: f.year === '' ? null : Number(f.year), siteId: f.siteId || null, driverId: f.driverId || null,
        ...(options.assets.length || f.fixedAssetId ? { fixedAssetId: f.fixedAssetId || null } : {}),
        initialOdometer: Number(f.initialOdometer || 0), serviceIntervalKm: f.serviceIntervalKm === '' ? null : Number(f.serviceIntervalKm), notes: f.notes, ...(vehicle ? { status: f.status } : {}) };
      if (vehicle) { await api(`/company/fleet/vehicles/${vehicle.id}`, { method: 'PATCH', body }); onSaved(vehicle.id); }
      else onSaved((await api<{ id: string }>('/company/fleet/vehicles', { body })).id);
    });
  };
  return (
    <Modal title={vehicle ? `Modifier ${vehicle.plate}` : 'Nouveau véhicule'} onClose={onClose} onSubmit={submit}>
      <Alert>{error}</Alert>
      <div className="grid2">
        <Field label="Immatriculation" required minLength={2} placeholder="Ex. 1234 AB 01" value={f.plate} onChange={set('plate')} />
        <label className="field">Type<select className="input" value={f.kind} onChange={set('kind')}>{Object.entries(VEHICLE_KINDS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
        <Field label="Marque" placeholder="Ex. Toyota" value={f.make} onChange={set('make')} />
        <Field label="Modèle" placeholder="Ex. Hilux" value={f.model} onChange={set('model')} />
        <label className="field">Carburant<select className="input" value={f.fuel} onChange={set('fuel')}>{Object.entries(FUELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
        <Field label="Année" type="number" min={1950} max={2100} value={f.year} onChange={set('year')} />
        <label className="field">Site<select className="input" value={f.siteId} onChange={set('siteId')}>{options.sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
        <label className="field">Conducteur attitré<select className="input" value={f.driverId} onChange={set('driverId')}><option value="">— Aucun —</option>{options.drivers.map((d) => <option key={d.id} value={d.id}>{d.name}{d.jobTitle ? ` · ${d.jobTitle}` : ''}</option>)}</select></label>
        <Field label={vehicle ? 'Compteur à la mise en flotte (km)' : 'Compteur actuel (km)'} type="number" min={0} value={f.initialOdometer} onChange={set('initialOdometer')} />
        <Field label="Vidange tous les… (km)" type="number" min={500} step={500} placeholder="Vide : pas de suivi" value={f.serviceIntervalKm} onChange={set('serviceIntervalKm')} />
        {options.assets.length > 0 && <label className="field">Immobilisation liée<select className="input" value={f.fixedAssetId} onChange={set('fixedAssetId')}><option value="">— Aucune —</option>{options.assets.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</select></label>}
        {vehicle && <label className="field">État<select className="input" value={f.status} onChange={set('status')}>{Object.entries(VEHICLE_STATUS).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}</select></label>}
      </div>
      <label className="field">Notes<textarea className="input" rows={2} maxLength={2000} value={f.notes} onChange={set('notes')} /></label>
      <div className="row"><button className="btn primary" disabled={busy}>{vehicle ? 'Enregistrer' : 'Ajouter le véhicule'}</button><button type="button" className="btn" onClick={onClose}>Annuler</button></div>
    </Modal>
  );
}

/** Nouvelle échéance ou renouvellement (assurance, visite technique…). */
export function DocumentForm({ vehicle, kind, onClose, onSaved }: { vehicle: { id: string; plate: string }; kind?: string; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ kind: kind ?? 'insurance', label: '', reference: '', startDate: today(), expiresOn: '' });
  const { busy, error, run } = useAction();
  const submit = (e: React.FormEvent) => { e.preventDefault(); run(async () => { await api(`/company/fleet/vehicles/${vehicle.id}/documents`, { body: { ...f, startDate: f.startDate || null } }); onSaved(); }); };
  return (
    <Modal title={`${kind ? 'Renouveler' : 'Nouvelle échéance'} — ${vehicle.plate}`} onClose={onClose} onSubmit={submit}>
      <Alert>{error}</Alert>
      <div className="grid2">
        <label className="field">Nature<select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{Object.entries(DOC_KINDS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
        <Field label="Référence (police, n° de PV…)" value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} />
        <Field label="Valable du" type="date" value={f.startDate} onChange={(e) => setF({ ...f, startDate: e.target.value })} />
        <Field label="Expire le" type="date" required min={f.startDate || undefined} value={f.expiresOn} onChange={(e) => setF({ ...f, expiresOn: e.target.value })} />
        {f.kind === 'other' && <Field label="Libellé" value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} />}
      </div>
      <p className="small muted" style={{ margin: 0 }}>Kora vous alerte 30 jours avant l&apos;expiration. Le paiement se saisit à part, comme dépense du véhicule.</p>
      <div className="row"><button className="btn primary" disabled={busy}>Enregistrer</button><button type="button" className="btn" onClick={onClose}>Annuler</button></div>
    </Modal>
  );
}

/** Dépense d'un véhicule : carburant (litres et compteur), entretien, réparation… éventuellement payée depuis un compte de trésorerie. */
export function CostForm({ vehicles, vehicleId, options, onClose, onSaved }: { vehicles: { id: string; plate: string; odometer?: number }[]; vehicleId?: string; options: FleetOptions; onClose: () => void; onSaved: (msg: string) => void }) {
  const [f, setF] = useState({ vehicleId: vehicleId ?? vehicles[0]?.id ?? '', date: today(), kind: 'fuel', label: '', amount: '', liters: '', odometer: '', supplier: '', accountId: '' });
  const { busy, error, run } = useAction();
  const v = vehicles.find((x) => x.id === f.vehicleId);
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      const r = await api<{ movementId: string | null }>(`/company/fleet/vehicles/${f.vehicleId}/costs`, { body: {
        date: f.date, kind: f.kind, label: f.label || COST_KINDS[f.kind], amount: Number(f.amount), liters: f.kind === 'fuel' && f.liters ? Number(f.liters) : null,
        odometer: f.odometer ? Number(f.odometer) : null, supplier: f.supplier, accountId: f.accountId || null } });
      onSaved(r.movementId ? 'Dépense enregistrée, et sortie de trésorerie passée.' : 'Dépense enregistrée.');
    });
  };
  return (
    <Modal title="Nouvelle dépense de véhicule" onClose={onClose} onSubmit={submit}>
      <Alert>{error}</Alert>
      <div className="grid2">
        {!vehicleId && <label className="field">Véhicule<select className="input" required value={f.vehicleId} onChange={set('vehicleId')}>{vehicles.map((x) => <option key={x.id} value={x.id}>{x.plate}</option>)}</select></label>}
        <label className="field">Nature<select className="input" value={f.kind} onChange={set('kind')}>{Object.entries(COST_KINDS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
        <Field label="Date" type="date" required max={today()} value={f.date} onChange={set('date')} />
        <Field label="Description" placeholder={COST_KINDS[f.kind]} value={f.label} onChange={set('label')} />
        <Field label="Montant TTC (FCFA)" type="number" min={1} step="any" required value={f.amount} onChange={set('amount')} />
        {f.kind === 'fuel' && <Field label="Litres" type="number" min={0.1} step="any" value={f.liters} onChange={set('liters')} />}
        <Field label="Compteur (km)" type="number" min={0} placeholder={v?.odometer ? `Dernier : ${v.odometer.toLocaleString('fr-FR')}` : undefined} value={f.odometer} onChange={set('odometer')} />
        <Field label="Fournisseur / station" value={f.supplier} onChange={set('supplier')} />
        {options.canPay && <label className="field">Payée depuis<select className="input" value={f.accountId} onChange={set('accountId')}>
          <option value="">— Déjà enregistrée ailleurs (facture, note de frais…) —</option>{options.accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>}
      </div>
      <p className="small muted" style={{ margin: 0 }}>{f.accountId ? 'La dépense sera aussi enregistrée en trésorerie sur ce compte, avec son écriture comptable.' : "Sans compte de paiement, la dépense sert au suivi du véhicule uniquement : elle n'entre pas en trésorerie."}
        {f.kind === 'fuel' && ' Le compteur et les litres à chaque plein donnent la consommation aux 100 km.'}{f.kind === 'service' && ' Le compteur de la vidange relance le décompte de la prochaine.'}</p>
      <div className="row"><button className="btn primary" disabled={busy || !f.vehicleId}>Enregistrer</button><button type="button" className="btn" onClick={onClose}>Annuler</button></div>
    </Modal>
  );
}

