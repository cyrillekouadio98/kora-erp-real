'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { useSession } from '@/components/session';
import { Alert, Pill, useAction } from '@/components/ui';
import { LeaseForm, PropertyForm, UNIT_KINDS, UnitForm, UnitState, useRentalOptions } from '@/components/rentals';

/** Gestion locative : chiffres clés, points d'attention et biens avec leurs lots. */
export default function RentalsPage() {
  const { has, can, ctx } = useSession();
  const router = useRouter();
  const [d, setD] = useState<any>(null);
  const [form, setForm] = useState<null | { type: 'property'; property?: any } | { type: 'unit'; propertyId: string; unit?: any } | { type: 'lease'; unit: any }>(null);
  const [archived, setArchived] = useState(false);
  const [notice, setNotice] = useState('');
  const { busy, error, run } = useAction();
  const options = useRentalOptions();
  const load = useCallback(() => run(async () => setD(await api('/company/rentals'))), []); // eslint-disable-line
  useEffect(() => { if (has('rentals')) load(); }, [load]); // eslint-disable-line
  if (!has('rentals')) return <Alert kind="info">La gestion locative n&apos;est pas activée pour votre entreprise. Contactez Kora ERP pour l&apos;activer.</Alert>;

  const writable = can('sales.create') && !ctx?.readOnly;
  const done = (msg: string) => { setForm(null); setNotice(msg); load(); };
  const unarchive = (u: any) => run(async () => { await api(`/company/rentals/units/${u.id}`, { method: 'PATCH', body: { archived: false } }); done(`Lot ${u.name} restauré.`); });
  const archive = (u: any) => { if (window.confirm(`Archiver le lot « ${u.name} » ? Il ne sera plus proposé à la location.`)) run(async () => { await api(`/company/rentals/units/${u.id}`, { method: 'PATCH', body: { archived: true } }); done(`Lot ${u.name} archivé.`); }); };
  const deletable = can('sales.cancel') && !ctx?.readOnly;
  const removeUnit = (u: any) => { if (window.confirm(`Supprimer définitivement le lot « ${u.name} » ?`)) run(async () => { await api(`/company/rentals/units/${u.id}`, { method: 'DELETE' }); done(`Lot ${u.name} supprimé.`); }); };
  const removeProperty = (p: any) => {
    if (!window.confirm(`Supprimer définitivement le bien « ${p.name} »${p.units.length > 1 ? ` et ses ${p.units.length} lots` : p.units.length ? ' et son lot' : ''} ?`)) return;
    run(async () => { await api(`/company/rentals/properties/${p.id}`, { method: 'DELETE' }); done(`Bien ${p.name} supprimé.`); });
  };
  const t = d?.totals;
  return (
    <>
      <div className="page-head"><h1>Gestion locative</h1>
        {writable && <button className="btn primary" onClick={() => { setNotice(''); setForm({ type: 'property' }); }}>+ Nouveau bien</button>}</div>
      <Alert>{error}</Alert>
      {notice && <Alert kind="ok">{notice}</Alert>}
      {t && <>
        <div className="kpis">
          <div className="card kpi"><div className="l">Taux d&apos;occupation</div><div className="v">{t.occupancy === null ? '—' : `${t.occupancy} %`}</div><div className="small muted">{t.occupied} loué{t.occupied > 1 ? 's' : ''} · {t.vacant} vacant{t.vacant > 1 ? 's' : ''}</div></div>
          <div className="card kpi"><div className="l">Loyers et charges du mois</div><div className="v">{money(t.rentRoll)}</div><div className="small muted">baux en cours, hors taxes</div></div>
          <div className="card kpi"><div className="l">Encaissé ce mois</div><div className="v" style={{ color: 'var(--ok)' }}>{money(t.collectedThisMonth)}</div><div className="small muted">sur {money(t.billedThisMonth)} appelés</div></div>
          <Link href="/app/locations/impayes" className="card kpi" style={{ textDecoration: 'none', color: 'inherit' }}><div className="l">Loyers impayés</div>
            <div className="v" style={{ color: t.unpaid ? '#b42318' : 'var(--ok)' }}>{money(t.unpaid)}</div><div className="small muted">{t.unpaidLeases} locataire{t.unpaidLeases > 1 ? 's' : ''} en retard</div></Link>
        </div>
        {(t.dueCalls > 0 || t.drafts > 0 || t.ending > 0) && <div className="alert warn" style={{ display: 'grid', gap: 4 }}>
          {t.dueCalls > 0 && <div><b>{t.dueCalls > 1 ? `${t.dueCalls} baux ont` : '1 bail a'} un appel de loyer à préparer.</b> <Link href="/app/locations/appels">Préparer les appels</Link></div>}
          {t.drafts > 0 && <div>{t.drafts} appel{t.drafts > 1 ? 's' : ''} de loyer en brouillon, à émettre. <Link href="/app/locations/appels">Voir les appels</Link></div>}
          {t.ending > 0 && <div>{t.ending} départ{t.ending > 1 ? 's' : ''} de locataire dans les 60 jours.</div>}
        </div>}
        {t.deposits > 0 && <p className="small muted" style={{ margin: 0 }}>Cautions détenues : <b>{money(t.deposits)}</b> (compte 165).</p>}

        {d.properties.length === 0 && <div className="card"><p style={{ margin: 0 }}>Aucun bien enregistré. {writable && 'Ajoutez un immeuble, une villa ou un terrain, puis ses lots (appartements, magasins…), et signez les baux.'}</p></div>}
        {d.properties.map((p: any) => {
          const units = p.units.filter((u: any) => archived || !u.archived);
          return (
            <section key={p.id} className="card" style={{ display: 'grid', gap: 8 }}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <div><h2 style={{ margin: 0 }}>{p.name}</h2>{(p.address || p.city) && <div className="small muted">{[p.address, p.city].filter(Boolean).join(', ')}</div>}</div>
                {writable && <div className="row"><button className="btn sm" onClick={() => setForm({ type: 'property', property: p })}>Modifier</button>
                  {deletable && !p.units.some((u: any) => u.hasLeases) && <button className="btn sm danger" disabled={busy} onClick={() => removeProperty(p)}>Supprimer</button>}
                  <button className="btn sm primary" onClick={() => { setNotice(''); setForm({ type: 'unit', propertyId: p.id }); }}>+ Lot</button></div>}
              </div>
              {units.length ? <div className="table-wrap"><table>
                <thead><tr><th>Lot</th><th>État</th><th>Locataire</th><th className="n">Loyer + charges</th><th className="n">Impayé</th><th /></tr></thead>
                <tbody>{units.map((u: any) => (
                  <tr key={u.id} className={u.archived ? 'muted' : undefined}>
                    <td><b>{u.name}</b><div className="small muted">{[UNIT_KINDS[u.kind], u.area ? `${u.area.toLocaleString('fr-FR')} m²` : null].filter(Boolean).join(' · ')}</div></td>
                    <td>{u.archived ? <Pill>Archivé</Pill> : <UnitState s={u.state} />}{u.lease?.endDate && <div className="small muted">jusqu&apos;au {date(u.lease.endDate)}</div>}
                      {u.upcoming && <div className="small muted">bail {u.upcoming.number} dès le {date(u.upcoming.startDate)}</div>}</td>
                    <td>{u.lease ? <Link href={`/app/locations/baux/${u.lease.id}`}>{u.lease.tenant}</Link> : u.rent ? <span className="small muted">proposé {money(u.rent + (u.charges ?? 0))}</span> : <span className="muted">—</span>}</td>
                    <td className="n">{u.lease ? money(u.lease.rent + u.lease.charges) : ''}</td>
                    <td className="n">{u.lease?.unpaid ? <b style={{ color: '#b42318' }}>{money(u.lease.unpaid)}</b> : ''}</td>
                    <td className="n">{writable && <div className="row" style={{ justifyContent: 'flex-end', gap: 6, flexWrap: 'nowrap' }}>
                      {!u.archived && !u.lease && !u.upcoming && <button className="btn sm primary" disabled={!options} onClick={() => { setNotice(''); setForm({ type: 'lease', unit: { ...u, property: p.name } }); }}>Louer</button>}
                      {u.lease && <Link className="btn sm" href={`/app/locations/baux/${u.lease.id}`}>Bail {u.lease.number}</Link>}
                      <button className="btn sm" onClick={() => setForm({ type: 'unit', propertyId: p.id, unit: u })}>Modifier</button>
                      {u.archived ? <button className="btn sm" disabled={busy} onClick={() => unarchive(u)}>Restaurer</button> : !u.lease && !u.upcoming && <button className="btn sm" disabled={busy} onClick={() => archive(u)}>Archiver</button>}
                      {deletable && !u.hasLeases && <button className="btn sm danger" disabled={busy} onClick={() => removeUnit(u)}>Supprimer</button>}
                    </div>}</td>
                  </tr>))}</tbody>
              </table></div> : <p className="small muted" style={{ margin: 0 }}>{p.units.length ? `${p.units.length > 1 ? `Ses ${p.units.length} lots sont archivés` : 'Son lot est archivé'} : cochez « Afficher les lots archivés » en bas de page pour ${p.units.length > 1 ? 'les' : 'le'} voir.` : 'Aucun lot : ajoutez les appartements, magasins ou bureaux de ce bien.'}</p>}
            </section>
          );
        })}
        {d.properties.some((p: any) => p.units.some((u: any) => u.archived)) && <label className="small"><input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} /> Afficher les lots archivés</label>}
      </>}
      {form?.type === 'property' && options && <PropertyForm property={form.property} options={options} onClose={() => setForm(null)} onSaved={() => done(form.property ? 'Bien mis à jour.' : 'Bien ajouté : ajoutez maintenant ses lots.')} />}
      {form?.type === 'unit' && <UnitForm propertyId={form.propertyId} unit={form.unit} onClose={() => setForm(null)} onSaved={() => done(form.unit ? 'Lot mis à jour.' : 'Lot ajouté.')} />}
      {form?.type === 'lease' && options && <LeaseForm unit={form.unit} options={options} onClose={() => setForm(null)} onSaved={(id) => router.push(`/app/locations/baux/${id}`)} />}
    </>
  );
}
