'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { date, money, SUB_STATUS } from '@/lib/format';
import { useRouter } from 'next/navigation';
import { Alert, Pill, useAction } from '@/components/ui';

export default function ConsoleHome() {
  const [m, setM] = useState<any>(null);
  const [companies, setCompanies] = useState<any[]>([]);
  const [q, setQ] = useState('');
  const [ok, setOk] = useState('');
  const [roles, setRoles] = useState<string[]>([]);
  const router = useRouter();
  const { busy, error, run } = useAction();
  // L'intégrateur seul ne voit pas les indicateurs commerciaux : seulement la liste des entreprises.
  const load = useCallback(async () => {
    const me = await api('/auth/me'); setRoles(me.platformRoles);
    if (me.platformRoles.some((r: string) => r !== 'integrator')) setM(await api('/platform/metrics'));
    setCompanies(await api(`/platform/companies${q ? `?q=${encodeURIComponent(q)}` : ''}`)); }, [q]);
  const integrator = roles.includes('integrator');
  const staff = roles.some((r) => r !== 'integrator');
  const enter = (c: any) => run(async () => { await api(`/platform/companies/${c.id}/enter`, { body: {} }); router.push('/app'); });
  useEffect(() => { run(load); }, [load]); // eslint-disable-line

  const suspend = (c: any) => { const reason = window.prompt(`Motif de la suspension de « ${c.name} » (visible par le client) :`); if (reason) run(async () => { await api(`/platform/companies/${c.id}/suspend`, { body: { reason } }); await load(); }); };
  const reactivate = (c: any) => { const reason = window.prompt('Motif de la réactivation :', 'Situation régularisée'); if (reason) run(async () => { await api(`/platform/companies/${c.id}/reactivate`, { body: { reason } }); await load(); }); };
  const requestAccess = (c: any) => { const reason = window.prompt(`Motif de la demande d'accès à « ${c.name} » (10 caractères min., visible par le client) :`); if (reason) run(async () => { await api('/platform/support-access', { body: { companyId: c.id, reason, scope: ['users', 'audit'], durationMinutes: 240 } }); setOk(`Demande envoyée à ${c.name}. L'accès sera possible après accord de son administrateur.`); }); };

  return (
    <>
      <div className="page-head"><h1>Clients et indicateurs</h1></div>
      <Alert>{error}</Alert><Alert kind="ok">{ok}</Alert>
      {m && (
        <div className="kpis">
          <div className="card kpi"><div className="l">Entreprises</div><div className="v">{Object.values(m.companies as Record<string, number>).reduce((a, b) => a + b, 0)}</div><div className="small muted">{m.companies.active ?? 0} actives · {m.companies.suspended ?? 0} suspendues</div></div>
          <div className="card kpi"><div className="l">Revenu récurrent estimé</div><div className="v">{money(m.mrrEstimated)}</div><div className="small muted">par mois · {money(m.arrEstimated)} par an</div></div>
          <div className="card kpi"><div className="l">Facturé ce mois</div><div className="v">{money(m.invoicedThisMonth)}</div><div className="small muted">encaissé : {money(m.collectedThisMonth)}</div></div>
          <div className="card kpi"><div className="l">Impayés</div><div className="v">{money(m.openInvoices.amount)}</div><div className="small muted">{m.openInvoices.count} facture(s) · {m.cancellationsLast30Days} résiliation(s) sur 30 j</div></div>
        </div>
      )}
      {m && <div className="row small">{Object.entries(m.subscriptions as Record<string, number>).map(([s, n]) => <Pill key={s} tone={SUB_STATUS[s]?.[1]}>{SUB_STATUS[s]?.[0] ?? s} : {n}</Pill>)}{Object.entries(m.byPlan as Record<string, number>).map(([p, n]) => <Pill key={p}>{p} : {n}</Pill>)}</div>}
      <div className="row"><input className="input" style={{ maxWidth: 320 }} placeholder="Rechercher une entreprise" value={q} onChange={(e) => setQ(e.target.value)} /></div>
      <div className="table-wrap"><table>
        <thead><tr><th>Entreprise</th><th>Formule</th><th>Abonnement</th><th className="n">Utilisateurs</th><th>Créée le</th><th></th></tr></thead>
        <tbody>{companies.map((c) => (
          <tr key={c.id}><td><b>{c.name}</b>{c.preparing && <> <Link href={`/console/preparation/${c.id}`}><Pill tone="warn">En préparation</Pill></Link></>}{c.status === 'suspended' && <> <Pill tone="crit">Suspendue</Pill><div className="small muted">{c.statusReason}</div></>}</td>
            <td>{c.planCode}</td><td>{c.subscriptionStatus && <Pill tone={SUB_STATUS[c.subscriptionStatus]?.[1]}>{SUB_STATUS[c.subscriptionStatus]?.[0]}</Pill>}<div className="small muted">échéance {date(c.currentPeriodEnd)}</div></td>
            <td className="n">{c.activeUsers}</td><td className="small">{date(c.createdAt)}</td>
            <td className="n"><div className="row" style={{ justifyContent: 'flex-end' }}>
              {integrator && <button className="btn sm primary" disabled={busy} onClick={() => enter(c)}>Entrer</button>}
              {staff && <>
                <Link className="btn sm" href={`/console/fonctionnalites/${c.id}`}>Fonctionnalités{Number(c.features) > 0 && ` (${c.features})`}</Link>
                <button className="btn sm" disabled={busy} onClick={() => requestAccess(c)}>Demander un accès</button>
                {c.status === 'active' ? <button className="btn sm danger" disabled={busy} onClick={() => suspend(c)}>Suspendre</button> : <button className="btn sm" disabled={busy} onClick={() => reactivate(c)}>Réactiver</button>}
              </>}
            </div></td></tr>))}</tbody>
      </table></div>
      {integrator && <p className="small muted">Intégrateur : « Entrer » vous ouvre l'entreprise avec tous les droits d'administration. Vous apparaissez dans la liste de ses utilisateurs et chaque entrée est inscrite dans son journal d'audit.</p>}
      {!integrator && <p className="small muted">La console n'affiche que les informations commerciales. Les données métier d'un client ne sont consultables qu'avec son accord, pour une durée limitée, et chaque consultation est inscrite dans son journal d'audit.</p>}
    </>
  );
}
