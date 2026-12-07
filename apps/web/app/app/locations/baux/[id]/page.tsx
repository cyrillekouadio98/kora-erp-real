'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { useSession } from '@/components/session';
import { Alert, Field, Pill, useAction } from '@/components/ui';
import { AccountForm, Modal, PERIODICITY, period, today, UNIT_KINDS, useRentalOptions } from '@/components/rentals';

const INVOICE_STATUS: Record<string, [string, 'ok' | 'warn' | 'crit' | 'mute']> = { draft: ['Brouillon', 'mute'], issued: ['Émis', 'warn'], partially_paid: ['Payé en partie', 'warn'], paid: ['Payé', 'ok'], credited: ['Avoir', 'mute'], cancelled: ['Annulé', 'mute'] };

/** Fiche d'un bail : conditions, appels de loyer et quittances, caution, révision et fin de bail. */
export default function LeasePage() {
  const { id } = useParams<{ id: string }>();
  const { has, can, ctx } = useSession();
  const router = useRouter();
  const [l, setL] = useState<any>(null);
  const [form, setForm] = useState<null | 'revise' | 'end' | 'deposit' | 'refund'>(null);
  const [f, setF] = useState<any>({});
  const [notice, setNotice] = useState('');
  const { busy, error, run } = useAction();
  const options = useRentalOptions();
  const load = useCallback(() => run(async () => setL(await api(`/company/rentals/leases/${id}`))), [id]); // eslint-disable-line
  useEffect(() => { if (has('rentals')) load(); }, [load]); // eslint-disable-line
  if (!has('rentals')) return <Alert kind="info">La gestion locative n&apos;est pas activée pour votre entreprise.</Alert>;
  if (!l) return <><Alert>{error}</Alert>{!error && <p className="small muted">Chargement…</p>}</>;

  const writable = can('sales.update') && !ctx?.readOnly;
  const cash = !!options?.canCash;
  const done = (msg: string) => { setForm(null); setNotice(msg); load(); };
  const prepare = () => run(async () => { const r = await api<any>('/company/rentals/run', { body: { leaseId: l.id } }); done(r.created ? `${r.created} appel${r.created > 1 ? 's' : ''} de loyer préparé${r.created > 1 ? 's' : ''} en brouillon.` : 'Aucun appel de loyer à préparer.'); });
  const active = l.status === 'active';
  // Suppression d'un bail saisi par erreur : seulement tant qu'aucun appel de loyer n'est émis.
  const deletable = can('sales.cancel') && !ctx?.readOnly && l.invoices.every((i: any) => i.status === 'draft' && !i.number);
  const remove = () => {
    const drafts = l.invoices.length;
    if (!window.confirm(`Supprimer définitivement le bail ${l.number} (${l.tenant.name}) ?${drafts ? ` ${drafts > 1 ? `Ses ${drafts} appels de loyer en brouillon seront supprimés aussi.` : 'Son appel de loyer en brouillon sera supprimé aussi.'}` : ''} Le lot redeviendra libre.`)) return;
    run(async () => { await api(`/company/rentals/leases/${l.id}`, { method: 'DELETE' }); router.push('/app/locations/baux'); });
  };
  return (
    <>
      <div className="page-head"><div>
        <div className="small"><Link href="/app/locations/baux">← Baux</Link></div>
        <h1 style={{ marginBottom: 0 }}>Bail {l.number} {!active && <Pill>Terminé</Pill>}</h1>
        <p className="muted" style={{ margin: 0 }}>{l.unit.property.name}, {l.unit.name} ({UNIT_KINDS[l.unit.kind]}) — locataire : <b>{l.tenant.name}</b>{l.tenant.phone && <> · {l.tenant.phone}</>}</p>
      </div>
        {writable && active && <div className="row">
          {l.due && <button className="btn primary" disabled={busy} onClick={prepare}>Préparer l&apos;appel de loyer</button>}
          <button className="btn" onClick={() => { setF({ rent: l.rent, charges: l.charges, vatRate: l.vatRate, paymentDays: l.paymentDays, deposit: l.deposit.amount, notes: l.notes ?? '' }); setForm('revise'); }}>Réviser</button>
          {!l.endDate && <button className="btn" onClick={() => { setF({ endDate: today() }); setForm('end'); }}>Fin du bail</button>}
          {deletable && <button className="btn danger" disabled={busy} onClick={remove}>Supprimer</button>}
        </div>}
        {!(writable && active) && deletable && <div className="row"><button className="btn danger" disabled={busy} onClick={remove}>Supprimer</button></div>}
      </div>
      <Alert>{error}</Alert>
      {notice && <Alert kind="ok">{notice}</Alert>}

      <div className="kpis">
        <div className="card kpi"><div className="l">Loyer mensuel</div><div className="v">{money(l.rent)}</div><div className="small muted">+ {money(l.charges)} de charges{l.vatRate > 0 ? `, TVA ${l.vatRate} %` : ', sans TVA'}</div></div>
        <div className="card kpi"><div className="l">Durée</div><div className="v" style={{ fontSize: 18 }}>depuis le {date(l.startDate)}</div><div className="small muted">{l.endDate ? `jusqu'au ${date(l.endDate)}` : 'sans date de fin'} · {PERIODICITY[l.periodicity].toLowerCase()}</div></div>
        <div className="card kpi"><div className="l">Prochain appel</div><div className="v" style={{ fontSize: 18 }}>{l.nextPeriod ? period(l.nextPeriod.start, l.nextPeriod.end) : '—'}</div><div className="small muted">paiement sous {l.paymentDays} jour{l.paymentDays > 1 ? 's' : ''}</div></div>
        <div className="card kpi"><div className="l">Caution</div><div className="v">{money(l.deposit.amount)}</div>
          <div className="small muted">{l.deposit.refunded ? `restituée le ${date(l.deposit.refunded.date)}` : l.deposit.received ? `encaissée le ${date(l.deposit.received.date)} (${l.deposit.received.account})` : l.deposit.amount > 0 ? 'à encaisser' : 'aucune'}</div>
          {cash && !ctx?.readOnly && l.deposit.amount > 0 && !l.deposit.received && <button className="btn sm primary" onClick={() => setForm('deposit')}>Encaisser</button>}
          {cash && !ctx?.readOnly && l.deposit.received && !l.deposit.refunded && l.endDate && <button className="btn sm" onClick={() => setForm('refund')}>Restituer</button>}
        </div>
      </div>
      {l.notes && <p className="small" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{l.notes}</p>}

      <section className="card" style={{ display: 'grid', gap: 8 }}>
        <h2 style={{ margin: 0 }}>Appels de loyer</h2>
        {l.invoices.length ? <div className="table-wrap"><table>
          <thead><tr><th>Période</th><th>Facture</th><th>Échéance</th><th>État</th><th className="n">Montant TTC</th><th className="n">Reste dû</th><th /></tr></thead>
          <tbody>{l.invoices.map((i: any) => (
            <tr key={i.id}><td>{period(i.periodStart, i.periodEnd)}</td>
              <td><Link href={`/app/ventes/${i.id}`}>{i.number ?? 'Brouillon'}</Link></td>
              <td>{date(i.dueDate)}</td>
              <td>{i.overdue ? <Pill tone="crit">En retard</Pill> : <Pill tone={INVOICE_STATUS[i.status]?.[1] ?? 'mute'}>{INVOICE_STATUS[i.status]?.[0] ?? i.status}</Pill>}</td>
              <td className="n">{money(i.totalTtc)}</td><td className="n">{i.balance > 0 && i.status !== 'draft' ? money(i.balance) : ''}</td>
              <td className="n">{i.receipt ? <Link className="btn sm" href={`/app/locations/quittance/${i.id}`}>Quittance</Link> : i.status !== 'draft' && i.balance > 0 ? <Link className="btn sm" href={`/app/ventes/${i.id}`}>Encaisser</Link> : null}</td></tr>))}</tbody>
        </table></div> : <p className="small muted" style={{ margin: 0 }}>Aucun appel de loyer pour le moment. {l.due ? 'Préparez le premier appel.' : ''}</p>}
        <p className="small muted" style={{ margin: 0 }}>Chaque appel est une facture de vente : on l&apos;émet, on y enregistre les règlements, puis la quittance est disponible une fois le loyer entièrement payé.</p>
      </section>

      {form === 'revise' && <Modal title={`Réviser le bail ${l.number}`} onClose={() => setForm(null)} onSubmit={(e) => { e.preventDefault(); run(async () => {
        await api(`/company/rentals/leases/${l.id}`, { method: 'PATCH', body: { rent: Number(f.rent), charges: Number(f.charges || 0), vatRate: Number(f.vatRate), paymentDays: Number(f.paymentDays), notes: f.notes, ...(l.deposit.received ? {} : { deposit: Number(f.deposit || 0) }) } });
        done('Bail révisé : les nouveaux montants valent pour les prochains appels de loyer.'); }); }}>
        <div className="grid2">
          <Field label="Loyer mensuel HT" type="number" min={1} step="any" required value={f.rent} onChange={(e) => setF({ ...f, rent: e.target.value })} />
          <Field label="Charges mensuelles" type="number" min={0} step="any" value={f.charges} onChange={(e) => setF({ ...f, charges: e.target.value })} />
          <label className="field">TVA<select className="input" value={f.vatRate} onChange={(e) => setF({ ...f, vatRate: e.target.value })}><option value={0}>Sans TVA</option><option value={18}>18 %</option></select></label>
          <Field label="Délai de paiement (jours)" type="number" min={0} max={60} value={f.paymentDays} onChange={(e) => setF({ ...f, paymentDays: e.target.value })} />
          {!l.deposit.received && <Field label="Caution" type="number" min={0} step="any" value={f.deposit} onChange={(e) => setF({ ...f, deposit: e.target.value })} />}
        </div>
        <label className="field">Notes<textarea className="input" rows={2} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></label>
        <p className="small muted" style={{ margin: 0 }}>Les appels déjà préparés ne changent pas.</p>
        <div className="row"><button className="btn primary" disabled={busy}>Enregistrer</button><button type="button" className="btn" onClick={() => setForm(null)}>Annuler</button></div>
      </Modal>}
      {form === 'end' && <Modal title={`Fin du bail ${l.number}`} onClose={() => setForm(null)} onSubmit={(e) => { e.preventDefault(); run(async () => {
        const r = await api<any>(`/company/rentals/leases/${l.id}/end`, { body: { endDate: f.endDate } });
        done(r.ended ? 'Bail terminé : le lot est de nouveau disponible.' : 'Fin du bail enregistrée : le dernier appel de loyer sera calculé au prorata.'); }); }}>
        <Field label="Date de sortie du locataire" type="date" required min={l.startDate} value={f.endDate} onChange={(e) => setF({ ...f, endDate: e.target.value })} />
        <p className="small muted" style={{ margin: 0 }}>Plus aucun loyer n&apos;est appelé après cette date ; la dernière période est facturée au prorata des jours.{l.deposit.received && !l.deposit.refunded && ' Vous pourrez ensuite restituer la caution.'}</p>
        <div className="row"><button className="btn primary" disabled={busy}>Enregistrer la fin</button><button type="button" className="btn" onClick={() => setForm(null)}>Annuler</button></div>
      </Modal>}
      {form === 'deposit' && options && <AccountForm title={`Encaisser la caution — ${money(l.deposit.amount)}`} label="Encaisser" options={options} onClose={() => setForm(null)}
        text="La caution est enregistrée en trésorerie comme dépôt reçu du locataire (compte 165), et non comme un produit."
        onSubmit={async (b) => { await api(`/company/rentals/leases/${l.id}/deposit`, { body: b }); done('Caution encaissée.'); }} />}
      {form === 'refund' && options && <AccountForm title={`Restituer la caution — ${money(l.deposit.amount)}`} label="Restituer" options={options} onClose={() => setForm(null)}
        text="La caution est rendue au locataire depuis le compte choisi (sortie de trésorerie, débit du compte 165). Une retenue pour dégâts se facture au locataire à part."
        onSubmit={async (b) => { await api(`/company/rentals/leases/${l.id}/deposit-refund`, { body: b }); done('Caution restituée.'); }} />}
    </>
  );
}
