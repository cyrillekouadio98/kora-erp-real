'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { useSession } from '@/components/session';
import { Alert, Pill, useAction } from '@/components/ui';
import { PERIODICITY } from '@/components/rentals';

const DEPOSIT: Record<string, [string, 'ok' | 'warn' | 'mute']> = { held: ['Encaissée', 'ok'], expected: ['À encaisser', 'warn'], refunded: ['Restituée', 'mute'], none: ['—', 'mute'] };

/** Liste des baux : en cours ou terminés. */
export default function LeasesPage() {
  const { has } = useSession();
  const [status, setStatus] = useState('active');
  const [rows, setRows] = useState<any[] | null>(null);
  const { error, run } = useAction();
  useEffect(() => { if (has('rentals')) run(async () => setRows(await api(`/company/rentals/leases?status=${status}`))); }, [status]); // eslint-disable-line
  if (!has('rentals')) return <Alert kind="info">La gestion locative n&apos;est pas activée pour votre entreprise.</Alert>;
  return (
    <>
      <div className="page-head"><h1>Baux</h1>
        <div className="seg" role="group" aria-label="Baux">{[['active', 'En cours'], ['ended', 'Terminés'], ['all', 'Tous']].map(([k, l]) => <button key={k} aria-pressed={status === k} onClick={() => setStatus(k)}>{l}</button>)}</div></div>
      <p className="small muted" style={{ margin: 0 }}>Un bail se crée depuis un lot vacant, avec le bouton « Louer » de la page Biens.</p>
      <Alert>{error}</Alert>
      {rows === null ? <p className="small muted">Chargement…</p> : <div className="table-wrap"><table>
        <thead><tr><th>Bail</th><th>Lot</th><th>Locataire</th><th>Période</th><th className="n">Loyer + charges</th><th>Caution</th><th className="n">Impayé</th></tr></thead>
        <tbody>
          {rows.map((l) => (
            <tr key={l.id}>
              <td><Link href={`/app/locations/baux/${l.id}`}><b>{l.number}</b></Link>{l.due && <div><Pill tone="warn">Appel à préparer</Pill></div>}</td>
              <td>{l.unit}<div className="small muted">{l.property}</div></td>
              <td>{l.tenant}</td>
              <td>depuis le {date(l.startDate)}{l.endDate && <div className="small muted">jusqu&apos;au {date(l.endDate)}</div>}<div className="small muted">{PERIODICITY[l.periodicity]}</div></td>
              <td className="n">{money(l.rent + l.charges)}{l.vatRate > 0 && <div className="small muted">HT, TVA {l.vatRate} %</div>}</td>
              <td>{l.deposit > 0 ? <><Pill tone={DEPOSIT[l.depositState][1]}>{DEPOSIT[l.depositState][0]}</Pill><div className="small muted">{money(l.deposit)}</div></> : '—'}</td>
              <td className="n">{l.unpaid ? <b style={{ color: '#b42318' }}>{money(l.unpaid)}</b> : ''}</td>
            </tr>))}
          {!rows.length && <tr><td colSpan={7} className="muted">Aucun bail.</td></tr>}
        </tbody>
      </table></div>}
    </>
  );
}
