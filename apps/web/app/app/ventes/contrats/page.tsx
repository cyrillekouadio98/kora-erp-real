'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { useSession } from '@/components/session';
import { CONTRACT_STATUS, PERIODICITIES } from '@/components/contract-form';
import { Alert, Pill, useAction } from '@/components/ui';

/** Contrats et abonnements : factures des périodes préparées en brouillon, à émettre ; liste des contrats. */
export default function ContractsPage() {
  const { has, can, ctx } = useSession();
  const [status, setStatus] = useState('active');
  const [rows, setRows] = useState<any[] | null>(null);
  const [drafts, setDrafts] = useState<any[]>([]);
  const [notice, setNotice] = useState('');
  const { busy, error, run } = useAction();
  const writable = !ctx?.readOnly;
  const load = () => run(async () => {
    setRows(await api(`/company/contracts?status=${status}`));
    setDrafts(await api('/company/contracts/drafts'));
  });
  useEffect(() => { if (has('contracts')) load(); }, [status]); // eslint-disable-line

  if (!has('contracts')) return <Alert kind="info">Les contrats et abonnements ne sont pas activés pour votre entreprise.</Alert>;
  const due = rows?.filter((r) => r.due).length ?? 0;
  const prepare = () => run(async () => {
    const r = await api<any>('/company/contracts/run', { body: {} });
    setNotice(r.created ? `${r.created} facture${r.created > 1 ? 's' : ''} préparée${r.created > 1 ? 's' : ''} en brouillon.` : 'Aucune période à facturer pour le moment.');
    await load();
  });
  const issue = (ids: string[]) => {
    if (!window.confirm(ids.length > 1 ? `Émettre ces ${ids.length} factures ? Elles recevront leur numéro définitif.` : 'Émettre cette facture ? Elle recevra son numéro définitif.')) return;
    run(async () => {
      let ok = 0;
      for (const id of ids) { await api(`/company/sales/documents/${id}/validate`, { body: {} }); ok++; }
      setNotice(`${ok} facture${ok > 1 ? 's' : ''} émise${ok > 1 ? 's' : ''}.`);
      await load();
    });
  };

  return (
    <>
      <div className="page-head"><div><h1>Contrats et abonnements</h1>
        <p className="small muted" style={{ margin: 0 }}>Maintenance, location, abonnement : dès le premier jour de chaque période, sa facture est préparée automatiquement en brouillon ; vérifiez-la puis émettez-la.</p></div>
        <div className="row">
          {writable && can('sales.create') && <button className="btn" disabled={busy} onClick={prepare}>Préparer les factures dues{due ? ` (${due})` : ''}</button>}
          {writable && can('sales.create') && <Link className="btn primary" href="/app/ventes/contrats/nouveau">Nouveau contrat</Link>}
        </div></div>
      <Alert>{error}</Alert>
      <Alert kind="ok">{notice}</Alert>

      {drafts.length > 0 && (
        <section className="card"><header><h2>Factures à émettre</h2>
          {writable && can('sales.validate') && drafts.length > 1 && <button className="btn primary" disabled={busy} onClick={() => issue(drafts.map((d) => d.id))}>Émettre les {drafts.length} factures</button>}</header>
          <div className="table-wrap"><table>
            <thead><tr><th>Client</th><th>Contrat</th><th>Période</th><th className="n">Montant TTC</th><th /></tr></thead>
            <tbody>{drafts.map((d) => (
              <tr key={d.id}><td>{d.contactName}</td><td><Link href={`/app/ventes/contrats/${d.contract.id}`}>{d.contract.number}</Link><div className="small muted">{d.contract.title}</div></td>
                <td className="small">{date(d.periodStart)} → {date(d.periodEnd)}</td><td className="n"><b>{money(d.totalTtc)}</b></td>
                <td className="n"><div className="row" style={{ justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
                  <Link className="btn sm" href={`/app/ventes/${d.id}`}>Vérifier</Link>
                  {writable && can('sales.validate') && <button className="btn sm primary" disabled={busy} onClick={() => issue([d.id])}>Émettre</button>}</div></td></tr>))}</tbody>
          </table></div>
        </section>)}

      <section className="card">
        <header><h2>Contrats</h2>
          <div className="seg" role="group" aria-label="État">{[['active', 'Actifs'], ['suspended', 'Suspendus'], ['ended', 'Terminés'], ['all', 'Tous']].map(([k, l]) => (
            <button key={k} type="button" aria-pressed={status === k} onClick={() => setStatus(k)}>{l}</button>))}</div></header>
        {!rows ? <div className="muted small">Chargement…</div> : !rows.length
          ? <p className="small muted" style={{ margin: 0 }}>{status === 'active' ? 'Aucun contrat actif. Créez le premier avec « Nouveau contrat ».' : 'Aucun contrat.'}</p>
          : <div className="table-wrap"><table>
            <thead><tr><th>Contrat</th><th>Client</th><th>Périodicité</th><th className="n">Par période TTC</th><th>Prochaine facture</th><th>État</th></tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.id}>
                <td><Link href={`/app/ventes/contrats/${r.id}`}><b>{r.number}</b></Link><div className="small muted">{r.title}</div></td>
                <td>{r.contact.name}</td><td>{PERIODICITIES[r.periodicity]}</td><td className="n">{money(r.totalTtc)}</td>
                <td>{r.nextDate ? <>{date(r.nextDate)}{r.due && <> <Pill tone="warn">À préparer</Pill></>}</> : '—'}{r.drafts > 0 && <div className="small muted">{r.drafts} brouillon{r.drafts > 1 ? 's' : ''} à émettre</div>}</td>
                <td><Pill tone={CONTRACT_STATUS[r.status][1]}>{CONTRACT_STATUS[r.status][0]}</Pill>{r.endDate && <div className="small muted">jusqu'au {date(r.endDate)}</div>}</td>
              </tr>))}</tbody>
          </table></div>}
      </section>
    </>
  );
}
