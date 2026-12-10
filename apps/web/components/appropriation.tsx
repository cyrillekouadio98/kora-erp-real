'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { Alert, Field, Pill, useAction } from '@/components/ui';

const today = () => new Date().toISOString().slice(0, 10);
const PROFIT: [string, string, string][] = [
  ['clearDeficit', 'Apurement du report à nouveau débiteur', '129'], ['legalReserve', 'Réserve légale', '111'], ['statutoryReserves', 'Réserves statutaires', '112'],
  ['otherReserves', 'Autres réserves (libres)', '118'], ['retainedEarnings', 'Report à nouveau', '121'], ['dividends', 'Dividendes aux associés', '465'], ['owner', "Compte de l'exploitant (entreprise individuelle)", '104'],
];
const LOSS: [string, string, string][] = [
  ['fromRetainedEarnings', 'Imputée sur le report à nouveau créditeur', '121'], ['fromReserves', 'Imputée sur les autres réserves', '118'], ['toDeficit', 'Portée en report à nouveau débiteur', '129'],
];
const num = (v: string | undefined) => (v === undefined || v === '' ? 0 : Number(v.replace(/\s/g, '').replace(',', '.')) || 0);

/** Affectation du résultat d'un exercice clôturé, décidée par l'assemblée qui approuve les comptes. */
export function Appropriation({ year, canEdit, changed }: { year: number; canEdit: boolean; changed: () => void }) {
  const [s, setS] = useState<any>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const { busy, error, run } = useAction();
  const load = useCallback(() => api(`/company/accounting/appropriation/${year}`).then(setS).catch(() => setS(null)), [year]);
  useEffect(() => { load(); }, [load]);

  // Proposition : apurement des pertes antérieures, réserve légale, le reste en report à nouveau (ou au compte de l'exploitant).
  useEffect(() => {
    if (!s || s.active || !s.result) return;
    if (s.result > 0) {
      const { clearDeficit, legalReserve } = s.suggestion;
      const rest = Math.max(0, s.result - clearDeficit - legalReserve);
      const individual = !s.reserveRequired && s.balances.owner !== 0 && s.balances.capital === 0;
      setForm({ decidedOn: today(), clearDeficit: String(clearDeficit), legalReserve: String(legalReserve), [individual ? 'owner' : 'retainedEarnings']: String(rest), irvmRate: '15' });
    } else {
      const loss = -s.result;
      const fromRetained = Math.min(loss, s.balances.retainedCredit);
      setForm({ decidedOn: today(), fromRetainedEarnings: String(fromRetained), toDeficit: String(loss - fromRetained) });
    }
  }, [s]);

  if (!s || s.result === null) return null;
  const profit = s.result > 0;
  const rows = profit ? PROFIT : LOSS;
  const target = Math.abs(s.result);
  const total = rows.reduce((sum, [k]) => sum + num(form[k]), 0);
  const gap = Math.round((target - total) * 100) / 100;
  const dividends = num(form.dividends);
  const irvm = Math.round(dividends * num(form.irvmRate) / 100);
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value });
  const a = s.active;

  return (
    <div className="card" style={{ display: 'grid', gap: 12 }}>
      <header><h2>Affectation du résultat {year}</h2>
        {a ? <Pill tone="ok">Affecté le {date(a.decidedOn)}</Pill> : s.result ? <Pill tone="warn">À affecter</Pill> : null}</header>
      {!s.result && <p className="small muted" style={{ margin: 0 }}>Résultat nul : il n'y a rien à affecter.</p>}

      {a && <>
        <table className="table"><tbody>
          {rows.filter(([k]) => Number(a.data[k] ?? 0) > 0).map(([k, l, acc]) => <tr key={k}><td>{l} <span className="muted small">({acc})</span></td><td className="n">{money(a.data[k])}</td></tr>)}
          {profit && a.data.irvm > 0 && <tr><td className="muted">dont retenue IRVM ({a.data.irvmRate} %) reversée à l'État (447) · dividendes nets à payer</td><td className="n muted">{money(a.data.irvm)} · {money(a.data.netDividends)}</td></tr>}
        </tbody></table>
        <p className="small muted" style={{ margin: 0 }}>Écriture {a.entryNumber} du journal des opérations diverses, passée par {a.createdBy ?? '—'}.</p>
        {canEdit && <div><button className="btn sm" disabled={busy} onClick={() => {
          if (window.confirm(`Annuler l'affectation du résultat ${year} ? Son écriture sera contre-passée et vous pourrez en saisir une nouvelle.`)) run(async () => { setS(await api(`/company/accounting/appropriation/${year}/cancel`, { body: {} })); changed(); });
        }}>Annuler cette affectation</button></div>}
      </>}

      {!a && !!s.result && <>
        <p className="small muted" style={{ margin: 0 }}>
          {profit ? <>Bénéfice de <b>{money(s.result)}</b> à répartir selon la décision de l'assemblée qui a approuvé les comptes.</>
            : <>Perte de <b>{money(-s.result)}</b> à imputer selon la décision de l'assemblée qui a approuvé les comptes.</>}
          {profit && s.reserveRequired && <> Réserve légale ({s.legalForm}) : 1/10 du bénéfice diminué des pertes antérieures, jusqu'à ce qu'elle atteigne 1/5 du capital{s.balances.capital > 0 ? <> ({money(s.balances.capital / 5)}) ; elle est déjà de {money(s.balances.legalReserve)}.</> : <> ; le capital n'étant pas enregistré aux comptes 101 à 103, ce plafond n'est pas appliqué.</>}</>}
          {profit && !s.reserveRequired && <> Pas de réserve légale proposée pour la forme « {s.legalForm || 'non renseignée'} » : vérifiez vos statuts.</>}
        </p>
        {canEdit ? <>
          <div className="grid2">
            <Field label="Date de l'assemblée" type="date" value={form.decidedOn ?? ''} onChange={set('decidedOn')} min={`${year + 1}-01-01`} max={today()} />
          </div>
          <table className="table"><tbody>
            {rows.map(([k, l, acc]) => (
              <tr key={k}><td>{l} <span className="muted small">({acc})</span>
                {k === 'clearDeficit' && <div className="small muted">solde débiteur : {money(s.balances.retainedDebit)}</div>}
                {k === 'fromRetainedEarnings' && <div className="small muted">disponible : {money(s.balances.retainedCredit)}</div>}
                {k === 'fromReserves' && <div className="small muted">disponible : {money(s.balances.freeReserves)}</div>}</td>
                <td style={{ width: 180 }}><input className="input" inputMode="decimal" style={{ textAlign: 'right' }} value={form[k] ?? ''} onChange={set(k)} aria-label={l} /></td></tr>))}
            {profit && dividends > 0 && <tr><td>Taux de la retenue IRVM sur les dividendes (%)<div className="small muted">retenue {money(irvm)} au compte 447 · net à payer aux associés {money(dividends - irvm)}</div></td>
              <td><input className="input" inputMode="decimal" style={{ textAlign: 'right' }} value={form.irvmRate ?? ''} onChange={set('irvmRate')} aria-label="Taux IRVM" /></td></tr>}
            <tr><td><b>Total</b></td><td className="n"><b>{money(total)}</b>{gap !== 0 && <div className="small" style={{ color: 'var(--crit)' }}>{gap > 0 ? `reste ${money(gap)}` : `dépasse de ${money(-gap)}`}</div>}</td></tr>
          </tbody></table>
          <Alert>{error}</Alert>
          <div><button className="btn primary" disabled={busy || gap !== 0 || !form.decidedOn} onClick={() => run(async () => {
            const body: Record<string, unknown> = { decidedOn: form.decidedOn };
            for (const [k] of rows) body[k] = num(form[k]);
            if (profit) body.irvmRate = num(form.irvmRate);
            setS(await api(`/company/accounting/appropriation/${year}`, { body })); changed();
          })}>Passer l'écriture d'affectation</button></div>
          <p className="small muted" style={{ margin: 0 }}>Le taux de l'IRVM dépend des titres et des conventions fiscales : faites-le confirmer par votre expert-comptable.</p>
        </> : <p className="small muted" style={{ margin: 0 }}>L'affectation est passée par un utilisateur autorisé à clôturer les exercices.</p>}
      </>}

      {s.history.filter((h: any) => h.cancelledAt).length > 0 && <p className="small muted" style={{ margin: 0 }}>
        Affectations annulées : {s.history.filter((h: any) => h.cancelledAt).map((h: any) => `${date(h.decidedOn)} (écriture ${h.entryNumber}, annulée le ${date(h.cancelledAt)})`).join(' · ')}</p>}
    </div>
  );
}
