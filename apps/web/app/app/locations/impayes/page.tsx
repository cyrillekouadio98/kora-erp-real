'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { useSession } from '@/components/session';
import { Alert, Pill, useAction } from '@/components/ui';
import { period } from '@/components/rentals';

/** Loyers impayés : appels émis dont l'échéance est passée, regroupés par locataire. */
export default function UnpaidRentPage() {
  const { has } = useSession();
  const [d, setD] = useState<any>(null);
  const { error, run } = useAction();
  useEffect(() => { if (has('rentals')) run(async () => setD(await api('/company/rentals/unpaid'))); }, []); // eslint-disable-line
  if (!has('rentals')) return <Alert kind="info">La gestion locative n&apos;est pas activée pour votre entreprise.</Alert>;

  const groups = new Map<string, any[]>();
  for (const i of d?.invoices ?? []) groups.set(i.leaseId, [...(groups.get(i.leaseId) ?? []), i]);
  return (
    <>
      <div className="page-head"><div><h1>Loyers impayés</h1>
        {d && <p className="small muted" style={{ margin: 0 }}>{groups.size} locataire{groups.size > 1 ? 's' : ''} en retard · <b>{money(d.total)}</b> à recouvrer</p>}</div>
        <Link className="btn" href="/app/ventes/relances">Relances clients</Link></div>
      <Alert>{error}</Alert>
      {d && !d.invoices.length && <Alert kind="ok">Aucun loyer en retard.</Alert>}
      {[...groups.values()].map((list) => {
        const first = list[0];
        const total = list.reduce((s, i) => s + i.balance, 0);
        const late = Math.max(...list.map((i) => i.daysLate));
        return (
          <section key={first.leaseId} className="card" style={{ display: 'grid', gap: 8 }}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <div><h2 style={{ margin: 0 }}>{first.tenant.name} {first.tenant.phone && <span className="small muted">· {first.tenant.phone}</span>}</h2>
                <div className="small muted">{first.property}, {first.unit} — <Link href={`/app/locations/baux/${first.leaseId}`}>bail {first.leaseNumber}</Link></div></div>
              <div style={{ textAlign: 'right' }}><b style={{ color: '#b42318', fontSize: 18 }}>{money(total)}</b><div><Pill tone={late > 30 ? 'crit' : 'warn'}>{late} jour{late > 1 ? 's' : ''} de retard</Pill></div></div>
            </div>
            <div className="table-wrap"><table>
              <thead><tr><th>Période</th><th>Facture</th><th>Échéance</th><th className="n">Montant TTC</th><th className="n">Reste dû</th><th /></tr></thead>
              <tbody>{list.map((i) => (
                <tr key={i.id}><td>{period(i.periodStart, i.periodEnd)}</td><td><Link href={`/app/ventes/${i.id}`}>{i.number}</Link></td><td>{date(i.dueDate)}</td>
                  <td className="n">{money(i.totalTtc)}</td><td className="n"><b>{money(i.balance)}</b></td>
                  <td className="n"><Link className="btn sm" href={`/app/ventes/${i.id}`}>Encaisser</Link></td></tr>))}</tbody>
            </table></div>
          </section>
        );
      })}
    </>
  );
}
