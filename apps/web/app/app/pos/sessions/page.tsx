'use client';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { api } from '@/lib/api';
import { money } from '@/lib/format';
import { useSession } from '@/components/session';
import { SESSION_STATUS, ZReport } from '@/components/pos';
import { Alert, Pill, useAction } from '@/components/ui';

const when = (v?: string | null) => (v ? new Date(v).toLocaleString('fr-FR', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');

/** Sessions de caisse : comptage, validation de clôture, écarts ; rapport X (en cours) ou Z (clôturée). */
export default function PosSessionsPage() {
  return <Suspense><PosSessions /></Suspense>;
}

function PosSessions() {
  const params = useSearchParams();
  const router = useRouter();
  const { can, ctx } = useSession();
  const [rows, setRows] = useState<any[] | null>(null);
  const [configs, setConfigs] = useState<any[]>([]);
  const [configId, setConfigId] = useState('');
  const [status, setStatus] = useState('');
  const [report, setReport] = useState<any>(null);
  const { busy, error, run } = useAction();
  const open = params.get('id');

  const load = useCallback(() => run(async () => setRows(await api(`/company/pos/sessions?${new URLSearchParams({ ...(configId ? { configId } : {}), ...(status ? { status } : {}) })}`))), [configId, status]); // eslint-disable-line
  useEffect(() => { load(); }, [load]);
  useEffect(() => { api<any[]>('/company/pos/configs?archived=true').then(setConfigs, () => {}); }, []);
  useEffect(() => { if (open) run(async () => setReport(await api(`/company/pos/sessions/${open}/z-report`))); else setReport(null); }, [open]); // eslint-disable-line
  const show = (id: string | null) => router.replace(id ? `/app/pos/sessions?id=${id}` : '/app/pos/sessions', { scroll: false });
  const validate = () => run(async () => { await api(`/company/pos/sessions/${report.session.id}/close`, { body: {} }); setReport(await api(`/company/pos/sessions/${report.session.id}/z-report`)); await load(); });

  return (
    <>
      <div className="page-head"><h1>Sessions de caisse</h1>
        <div className="row">
          <select className="input" style={{ width: 200 }} value={configId} onChange={(e) => setConfigId(e.target.value)} aria-label="Caisse"><option value="">Toutes les caisses</option>{configs.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select>
          <select className="input" style={{ width: 170 }} value={status} onChange={(e) => setStatus(e.target.value)} aria-label="État"><option value="">Tous les états</option>{Object.entries(SESSION_STATUS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        </div>
      </div>
      <Alert>{!report && error}</Alert>
      <div className="table-wrap"><table>
        <thead><tr><th>Session</th><th>Caisse</th><th>Ouverture</th><th>État</th><th className="n">Tickets</th><th className="n">Ventes nettes</th><th className="n">Fond</th><th className="n">Attendu</th><th className="n">Compté</th><th className="n">Écart</th><th></th></tr></thead>
        <tbody>
          {rows?.map((s) => (
            <tr key={s.id} style={{ cursor: 'pointer' }} onClick={() => show(s.id)}>
              <td style={{ whiteSpace: 'nowrap' }}><code className="k">{s.number}</code>{s.legacy && <div className="small muted">ancien point de vente</div>}</td>
              <td>{s.configName}</td>
              <td><span style={{ whiteSpace: 'nowrap' }}>{when(s.openedAt)}</span><div className="small muted">{s.openedBy}</div></td>
              <td>{s.status === 'closed' ? <><span style={{ whiteSpace: 'nowrap' }}>{when(s.closedAt)}</span><div className="small muted">{s.closedBy}</div></> : <Pill tone={s.status === 'open' ? 'ok' : 'warn'}>{SESSION_STATUS[s.status]}</Pill>}</td>
              <td className="n">{s.tickets}</td>
              <td className="n" style={{ whiteSpace: 'nowrap' }}>{money(s.total)}</td>
              <td className="n" style={{ whiteSpace: 'nowrap' }}>{money(s.openingFloat)}</td>
              <td className="n" style={{ whiteSpace: 'nowrap' }}>{s.expectedCash == null ? '—' : money(s.expectedCash)}</td>
              <td className="n" style={{ whiteSpace: 'nowrap' }}>{s.countedCash == null ? '—' : money(s.countedCash)}</td>
              <td className="n" style={{ whiteSpace: 'nowrap' }}>{s.difference == null ? '—' : s.difference === 0 ? <Pill tone="ok">0</Pill> : <Pill tone={Math.abs(s.difference) > 1000 ? 'crit' : 'warn'}>{s.difference > 0 ? '+' : ''}{money(s.difference)}</Pill>}</td>
              <td className="n"><button className="btn sm">{s.status === 'closed' ? 'Rapport Z' : 'Rapport X'}</button></td>
            </tr>
          ))}
          {rows && !rows.length && <tr><td colSpan={11} className="muted" style={{ textAlign: 'center', padding: 28 }}>Aucune session pour l’instant : ouvrez une caisse depuis Point de vente.</td></tr>}
        </tbody>
      </table></div>

      {report && (
        <div className="modal-back" onClick={() => show(null)}>
          <div className="modal" style={{ width: 'min(440px, 100%)' }} onClick={(e) => e.stopPropagation()}>
            <Alert>{error}</Alert>
            {report.session.status === 'closing' && <Alert kind="info">Tiroir compté : la validation sort le stock vendu, inscrit les encaissements en trésorerie et passe l’écriture récapitulative au journal des caisses.</Alert>}
            <ZReport r={report} />
            <div className="row no-print">
              {report.session.status === 'closing' && can('pos.session_close') && !ctx?.readOnly && <button className="btn primary" disabled={busy} onClick={validate}>Valider la clôture</button>}
              <button className="btn" onClick={() => window.print()}>Imprimer</button><button className="btn" onClick={() => show(null)}>Fermer</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
