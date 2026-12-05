'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { date, money, PURCHASE_LABEL } from '@/lib/format';
import { useSession } from '@/components/session';
import { APPROVAL_STATUS } from '@/components/purchase-approval';
import { Alert, Pill, useAction } from '@/components/ui';

/** Validation des achats : documents à approuver par l'utilisateur, ses demandes en cours, et les paliers de l'entreprise. */
export default function PurchaseApprovalsPage() {
  const { has, can, ctx } = useSession();
  const [rows, setRows] = useState<any[] | null>(null);
  const { error, run } = useAction();
  useEffect(() => { if (has('purchase_approvals')) run(async () => setRows(await api('/company/purchases/approvals'))); }, []); // eslint-disable-line

  if (!has('purchase_approvals')) return <Alert kind="info">La validation des achats n'est pas activée pour votre entreprise.</Alert>;
  const mine = rows?.filter((r) => r.canDecide) ?? [];
  const asked = rows?.filter((r) => !r.canDecide && r.mine) ?? [];
  const others = rows?.filter((r) => !r.canDecide && !r.mine) ?? [];

  return (
    <>
      <div className="page-head"><div><h1>Approbations des achats</h1>
        <p className="small muted" style={{ margin: 0 }}>Au-delà d'un palier, un bon de commande ou une facture fournisseur doit être approuvé avant d'être validé.</p></div></div>
      <Alert>{error}</Alert>
      {!rows ? <div className="muted small">Chargement…</div> : <>
        <ApprovalTable title="À approuver par vous" rows={mine} empty="Aucun achat n'attend votre approbation." />
        {asked.length > 0 && <ApprovalTable title="Vos demandes" rows={asked} />}
        {others.length > 0 && <ApprovalTable title="Autres demandes en cours" rows={others} />}
      </>}
      <Levels editable={can('settings.admin') && !ctx?.readOnly} />
    </>
  );
}

function ApprovalTable({ title, rows, empty }: { title: string; rows: any[]; empty?: string }) {
  return (
    <section className="card"><header><h2>{title}</h2>{rows.length > 0 && <span className="small muted">{rows.length}</span>}</header>
      {!rows.length ? <p className="small muted" style={{ margin: 0 }}>{empty}</p> : <div className="table-wrap"><table>
        <thead><tr><th>Document</th><th>Fournisseur</th><th>Demandé par</th><th>État</th><th className="n">Montant TTC</th></tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.id}>
            <td><Link href={`/app/achats/${r.id}`}>{PURCHASE_LABEL[r.type as "order" | "invoice"]} {r.number ?? '(brouillon)'}</Link><div className="small muted">{r.supplierRef ? `Réf. ${r.supplierRef} · ` : ''}{date(r.issueDate)}</div></td>
            <td>{r.contact}</td><td className="small">{r.requester ?? '—'}</td>
            <td><Pill tone={APPROVAL_STATUS[r.status][1]}>{APPROVAL_STATUS[r.status][0]}</Pill>
              <div className="small muted">{r.status === 'pending' && r.next ? `${r.progress.done}/${r.progress.total} · attend : ${r.next.roleName}` : r.lastComment ? `« ${r.lastComment} »` : ''}</div></td>
            <td className="n"><b>{money(r.totalTtc)}</b></td>
          </tr>))}</tbody>
      </table></div>}
    </section>
  );
}

/** Paliers : montant TTC à partir duquel le rôle choisi doit approuver ; les paliers s'enchaînent par montant croissant. */
function Levels({ editable }: { editable: boolean }) {
  const [data, setData] = useState<any>(null);
  const [levels, setLevels] = useState<{ minAmount: string; roleId: string }[]>([]);
  const [saved, setSaved] = useState(false);
  const { busy, error, run } = useAction();
  const load = (d: any) => { setData(d); setLevels(d.levels.map((l: any) => ({ minAmount: String(l.minAmount), roleId: l.roleId }))); };
  useEffect(() => { api('/company/purchases/approval-levels').then(load, () => {}); }, []);
  if (!data) return null;
  const save = () => run(async () => {
    const levelsOut = await api('/company/purchases/approval-levels', { method: 'PUT', body: { levels: levels.map((l) => ({ minAmount: Number(l.minAmount), roleId: l.roleId })) } });
    load({ ...data, levels: levelsOut }); setSaved(true);
  });

  return (
    <section className="card">
      <header><h2>Paliers d'approbation</h2></header>
      <p className="small muted" style={{ margin: 0 }}>Un achat dont le montant TTC atteint un palier doit être approuvé par le rôle de ce palier, puis par ceux des paliers inférieurs d'abord. Le propriétaire peut approuver tous les paliers ; personne n'approuve son propre achat. Une facture issue d'une commande validée n'a pas besoin d'approbation si son montant ne dépasse pas celui de la commande.</p>
      <Alert>{error}</Alert>
      {saved && <Alert kind="ok">Paliers enregistrés.</Alert>}
      {!editable
        ? (!data.levels.length ? <p className="small muted">Aucun palier : les achats se valident sans approbation.</p>
          : <ul className="small">{data.levels.map((l: any) => <li key={l.id}>Dès <b>{money(l.minAmount)}</b> : {l.roleName}</li>)}</ul>)
        : <>
          {!levels.length && <p className="small muted" style={{ margin: 0 }}>Aucun palier : les achats se valident sans approbation.</p>}
          {levels.map((l, i) => (
            <div key={i} className="row approval-level">
              <label className="field">Dès (FCFA TTC)<input className="input" type="number" min={1} step={1} required value={l.minAmount} onChange={(e) => { setSaved(false); setLevels(levels.map((x, j) => (j === i ? { ...x, minAmount: e.target.value } : x))); }} /></label>
              <label className="field">Approuvé par le rôle<select className="input" value={l.roleId} onChange={(e) => { setSaved(false); setLevels(levels.map((x, j) => (j === i ? { ...x, roleId: e.target.value } : x))); }}>
                <option value="">— Choisir —</option>{data.roles.map((r: any) => <option key={r.id} value={r.id}>{r.name}</option>)}</select></label>
              <button type="button" className="btn sm" onClick={() => { setSaved(false); setLevels(levels.filter((_, j) => j !== i)); }}>Retirer</button>
            </div>))}
          <div className="row">
            {levels.length < 5 && <button type="button" className="btn" onClick={() => { setSaved(false); setLevels([...levels, { minAmount: '', roleId: '' }]); }}>Ajouter un palier</button>}
            <button className="btn primary" disabled={busy || levels.some((l) => !(Number(l.minAmount) > 0) || !l.roleId)} onClick={save}>Enregistrer les paliers</button>
          </div>
        </>}
    </section>
  );
}
