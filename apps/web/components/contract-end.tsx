'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { CONTRACTS, date, money, SETTLEMENT_REASONS } from '@/lib/format';
import { Alert, Field, Pill, useAction } from '@/components/ui';

const today = () => new Date().toISOString().slice(0, 10);
const DAY = 86_400_000;

/** Ancienneté entre deux dates ISO : « 3 ans 2 mois ». */
function seniority(from: string, to: string) {
  let m = (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7));
  if (Number(to.slice(8, 10)) < Number(from.slice(8, 10))) m--;
  m = Math.max(0, m);
  const y = Math.floor(m / 12), r = m % 12;
  return [y && `${y} an${y > 1 ? 's' : ''}`, (r || !y) && `${r} mois`].filter(Boolean).join(' ');
}

/**
 * Vue « Fin de contrat » de la fiche employé : échéance du contrat, date et motif de sortie, aperçu des
 * indemnités de départ (calcul indicatif du solde de tout compte) et accès au reçu imprimable.
 * La date de sortie choisie remplit la fiche ; elle n'est enregistrée qu'avec le bouton « Enregistrer ».
 */
export function ContractEnd({ e, onEndDate, salaries, editable }: { e: any; onEndDate: (v: string) => void; salaries: boolean; editable: boolean }) {
  const [reason, setReason] = useState(e.contractType === 'cdd' && e.endDate ? 'end_of_contract' : 'resignation');
  const [end, setEnd] = useState<string>(e.endDate || today());
  const [r, setR] = useState<any>(null);
  const { busy, error, run } = useAction();
  useEffect(() => setR(null), [reason, end]);

  const saved = e.savedEndDate as string | null; // date de sortie déjà enregistrée
  const left = saved && saved <= today();
  const daysLeft = saved && !left ? Math.round((Date.parse(saved) - Date.parse(today())) / DAY) : null;
  const fixedTerm = ['cdd', 'stage'].includes(e.contractType);
  const valid = !!e.hireDate && end >= e.hireDate;

  const compute = () => run(async () => setR(await api(`/company/payroll/final-settlement?${new URLSearchParams({ employeeId: e.id, endDate: end, reason })}`)));
  const receipt = `/app/paie/solde?${new URLSearchParams({ employe: e.id, fin: end, motif: reason })}`;

  return (
    <div className="contract-end">
      <section className="ce-status">
        <div><span className="small muted">Contrat</span><b>{CONTRACTS[e.contractType] ?? e.contractType}</b></div>
        <div><span className="small muted">Embauché le</span><b>{date(e.hireDate)}</b></div>
        <div><span className="small muted">Ancienneté</span><b>{e.hireDate ? seniority(e.hireDate, left ? saved! : today()) : '—'}</b></div>
        <div><span className="small muted">Échéance</span>
          {left ? <b><Pill>Sorti le {date(saved)}</Pill></b>
            : saved ? <b><Pill tone={daysLeft! <= 30 ? 'warn' : 'ok'}>{daysLeft === 0 ? "Aujourd'hui" : `Dans ${daysLeft} jour${daysLeft! > 1 ? 's' : ''}`}</Pill> {date(saved)}</b>
            : <b>{fixedTerm ? <Pill tone="warn">Date de fin à renseigner</Pill> : 'Sans terme'}</b>}</div>
      </section>
      {fixedTerm && !saved && <Alert kind="info">Un contrat {e.contractType === 'cdd' ? 'à durée déterminée' : 'de stage'} doit avoir une date de fin : renseignez-la ci-dessous.</Alert>}

      <div className="grid2">
        <label className="field">Motif du départ<select className="input" value={reason} onChange={(ev) => setReason(ev.target.value)}>
          {Object.entries(SETTLEMENT_REASONS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
        <Field label="Date de fin du contrat" type="date" min={e.hireDate} value={end} onChange={(ev) => setEnd(ev.target.value)} />
      </div>
      <div className="row">
        {editable && <button type="button" className="btn" disabled={!valid || end === (e.endDate || '')} onClick={() => onEndDate(end)}>Fixer la sortie au {date(end)}</button>}
        {editable && e.endDate && <button type="button" className="btn" onClick={() => onEndDate('')}>Retirer la date de sortie</button>}
        {salaries && <button type="button" className="btn primary" disabled={busy || !valid} onClick={compute}>{busy ? 'Calcul…' : 'Calculer les indemnités'}</button>}
      </div>
      {e.endDate !== (saved ?? '') && <Alert kind="warn">Date de sortie {e.endDate ? `fixée au ${date(e.endDate)}` : 'retirée'} : cliquez sur « Enregistrer » pour la prendre en compte. {e.endDate ? "L'employé ne figurera plus dans les paies après cette date." : ''}</Alert>}
      <Alert>{error}</Alert>

      {r && (
        <section className="ce-settle">
          <div className="table-wrap"><table>
            <thead><tr><th>Indemnité</th><th>Base de calcul</th><th className="n">Montant</th></tr></thead>
            <tbody>
              {r.lines.map((l: any) => <tr key={l.code}><td><b>{l.label}</b><div className="small muted">{l.taxable ? 'Soumis à ITS et CNPS' : 'Exonéré dans la limite légale'}</div></td><td className="small">{l.basis}</td><td className="n" style={{ whiteSpace: 'nowrap' }}>{money(l.amount)}</td></tr>)}
              {!r.lines.length && <tr><td colSpan={3} className="muted" style={{ textAlign: 'center' }}>Aucune indemnité due pour ce motif de départ.</td></tr>}
            </tbody>
            <tfoot><tr><td colSpan={2}><b>Total brut dû</b></td><td className="n" style={{ whiteSpace: 'nowrap' }}><b>{money(r.total)}</b></td></tr></tfoot>
          </table></div>
          <p className="small muted" style={{ margin: 0 }}>
            Salaire de référence {money(r.average)} par mois · préavis {String(r.noticeMonths).replace('.', ',')} mois · {r.leaveDays} jour(s) de congés indemnisé(s).
            Calcul indicatif selon le Code du travail ivoirien, à faire valider avant remise au salarié.
          </p>
          <div className="row"><Link className="btn" href={receipt}>Reçu pour solde de tout compte</Link></div>
        </section>
      )}
      {!salaries && <p className="small muted" style={{ margin: 0 }}>Le calcul des indemnités est réservé aux personnes autorisées à voir les salaires.</p>}
    </div>
  );
}
