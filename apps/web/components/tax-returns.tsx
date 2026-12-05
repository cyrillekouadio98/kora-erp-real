'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { downloadCsv } from '@/lib/import-files';
import { Alert, Field, Pill, useAction } from '@/components/ui';

type Kind = 'vat' | 'payroll_tax';
const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const monthLabel = (p: string) => `${MONTHS[Number(p.slice(5)) - 1]} ${p.slice(0, 4)}`;
const KIND_LABEL: Record<Kind, string> = { vat: 'TVA', payroll_tax: 'ITS et taxes sur salaires' };
const today = () => new Date().toISOString().slice(0, 10);

function StatusPill({ s }: { s: any }) {
  if (s.status === 'filed') return <Pill tone="ok">Déposée</Pill>;
  if (s.status === 'prepared') return <Pill tone={s.late ? 'crit' : 'warn'}>{s.late ? 'Établie, non déposée' : 'Établie'}</Pill>;
  if (s.status === 'todo') return <Pill tone={s.late ? 'crit' : 'warn'}>{s.late ? 'En retard' : 'À établir'}</Pill>;
  if (s.status === 'before') return <span className="muted small">—</span>;
  return <Pill tone="mute">À venir</Pill>;
}

/** Déclarations fiscales mensuelles : calendrier de l'année et détail d'une déclaration. */
export function TaxReturns({ editable }: { editable: boolean }) {
  const [year, setYear] = useState(() => new Date().getFullYear() - (new Date().getMonth() === 0 ? 1 : 0));
  const [cal, setCal] = useState<any>(null);
  const [sel, setSel] = useState<{ period: string; kind: Kind } | null>(null);
  const [version, setVersion] = useState(0);
  const [error, setError] = useState('');
  useEffect(() => {
    api<any>(`/company/accounting/tax-returns?year=${year}`).then((c) => {
      setCal(c); setError('');
      // Par défaut : la dernière déclaration de TVA du passé qui n'est pas déposée, sinon le dernier mois écoulé.
      setSel((cur) => cur && cur.period.startsWith(String(year)) ? cur : (() => {
        const past = c.months.filter((m: any) => !['upcoming', 'before'].includes(m.vat.status));
        const open = past.filter((m: any) => m.vat.status !== 'filed');
        const pick = open[open.length - 1] ?? past[past.length - 1];
        return pick ? { period: pick.period, kind: 'vat' as Kind } : null;
      })());
    }, (e) => setError(e.message));
  }, [year, version]);
  const refresh = useCallback(() => setVersion((v) => v + 1), []);

  return (
    <div className="tax-returns">
      <div className="row no-print" style={{ alignItems: 'flex-end', gap: 10 }}>
        <label className="field">Année
          <select className="input" value={year} onChange={(e) => { setYear(Number(e.target.value)); setSel(null); }}>
            {Array.from({ length: 6 }, (_, i) => new Date().getFullYear() + 1 - i).map((y) => <option key={y} value={y}>{y}</option>)}</select></label>
        {cal && !cal.taxId && <span className="small" style={{ paddingBottom: 10 }}><Pill tone="warn">NCC manquant</Pill> renseignez le numéro de compte contribuable dans la fiche Entreprise.</span>}
      </div>
      <Alert>{error}</Alert>
      {cal && <div className="table-wrap no-print"><table className="tax-calendar">
        <thead><tr><th>Mois</th><th>Échéance indicative</th><th>TVA</th><th>ITS et taxes sur salaires</th></tr></thead>
        <tbody>{cal.months.map((m: any) => (
          <tr key={m.period} className={sel?.period === m.period ? 'selected' : undefined}>
            <td style={{ textTransform: 'capitalize' }}>{monthLabel(m.period)}</td>
            <td className="small">{date(m.due)}</td>
            {(['vat', 'payroll_tax'] as Kind[]).map((k) => {
              const s = k === 'vat' ? m.vat : m.payroll;
              const active = sel?.period === m.period && sel?.kind === k;
              return <td key={k}><button type="button" className={`tax-cell${active ? ' active' : ''}`} disabled={s.status === 'upcoming' || s.status === 'before'} onClick={() => setSel({ period: m.period, kind: k })}>
                <StatusPill s={s} />
                {s.amount !== null && <span className="small">{s.credit ? <>crédit {money(s.credit)}</> : money(s.amount)}</span>}
              </button></td>;
            })}
          </tr>))}</tbody>
      </table></div>}
      {sel && <TaxReturn key={`${sel.period}-${sel.kind}`} period={sel.period} kind={sel.kind} editable={editable} onChange={refresh} />}
      <p className="small muted no-print" style={{ margin: 0 }}>
        Aide à la déclaration : les montants viennent des écritures validées (TVA) et des paies validées (ITS et taxes sur salaires) ; vérifiez-les avant le dépôt sur e-impôts.
        L'échéance affichée (le {cal?.dueDay ?? 15} du mois suivant) est indicative : elle dépend de votre centre des impôts et de votre activité.
        Les retenues à la source sur les fournisseurs et l'AIRSI ne sont pas encore calculées.
      </p>
    </div>
  );
}

function TaxReturn({ period, kind, editable, onChange }: { period: string; kind: Kind; editable: boolean; onChange: () => void }) {
  const [d, setD] = useState<any>(null);
  const [filing, setFiling] = useState({ filedOn: today(), reference: '' });
  const { busy, error, run, setError } = useAction();
  const load = useCallback(() => api<any>(`/company/accounting/tax-returns/${period}/${kind}`).then(setD, (e) => setError(e.message)), [period, kind]); // eslint-disable-line
  useEffect(() => { load(); }, [load]);
  if (!d) return <Alert>{error}</Alert>;
  const v = d.saved ? d.saved.details : d.live;
  const ended = d.to < today();
  const act = (fn: () => Promise<unknown>) => run(async () => { await fn(); await load(); onChange(); });
  const prepare = () => act(() => api(`/company/accounting/tax-returns/${period}/${kind}`, { method: 'POST' }));
  const file = (filedOn: string | null) => act(() => api(`/company/accounting/tax-returns/${period}/${kind}`, { method: 'PATCH', body: { filedOn, ...(filedOn ? { reference: filing.reference } : {}) } }));
  const cancel = () => { if (confirm(kind === 'vat' ? `Annuler la déclaration de TVA de ${monthLabel(period)} ? Son écriture de liquidation sera contre-passée.` : `Annuler la déclaration de ${monthLabel(period)} ?`)) act(() => api(`/company/accounting/tax-returns/${period}/${kind}`, { method: 'DELETE' })); };
  const rows: [string, string, number | null, number | null][] = kind === 'vat' ? [
    ...v.rates.map((r: any) => [r.rate === null ? 'TVA facturée, taux non identifié' : `Opérations taxables à ${String(r.rate).replace('.', ',')} %`, 'I', r.base, r.vat] as [string, string, number | null, number]),
    ['Opérations non taxables (exonérées, exportations, hors champ)', 'I', v.untaxed, null],
    ["Chiffre d'affaires hors taxes du mois", 'I', v.revenue, null],
    ['TVA brute (TVA facturée)', 'II', null, v.collected],
    ...v.deductible.map((a: any) => [`TVA déductible · ${a.name} (${a.account})`, 'III', null, a.amount] as [string, string, null, number]),
    ['Total TVA déductible', 'III', null, v.deductibleTotal],
    ['Crédit de TVA du mois précédent', 'IV', null, v.priorCredit],
    [v.credit ? 'Crédit de TVA à reporter' : 'TVA nette à payer', 'V', null, v.credit || v.amount],
  ] : [
    ...v.lines.map((l: any) => [l.label, l.code, null, l.amount] as [string, string, null, number]),
    ['Total à reverser', '', null, v.amount],
  ];
  const exportCsv = () => downloadCsv(`${KIND_LABEL[kind]} ${period}.csv`, [['Rubrique', 'Base', 'Montant'], ...rows.map(([l, , base, amt]) => [l, base ?? '', amt ?? ''])]);
  const part = (p: string) => rows.filter((r) => r[1] === p);
  const vatBlock = (p: string, title: string) => part(p).length > 0 && <>
    <tr className="head"><td colSpan={3}>{p}. {title}</td></tr>
    {part(p).map(([l, , base, amt], i) => <tr key={i} className={/^(Total|Chiffre)/.test(l) ? 'sub' : undefined}><td>{l}</td><td className="n">{base === null ? '' : money(base)}</td><td className="n">{amt === null ? '' : money(amt)}</td></tr>)}
  </>;

  return (
    <div className="card tax-return">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 18 }}>{KIND_LABEL[kind]} · <span style={{ textTransform: 'capitalize' }}>{monthLabel(period)}</span></h2>
          <div className="small muted">Échéance indicative le {date(d.due)}{d.saved ? ` · établie le ${date(d.saved.createdAt)}` : ''}{d.saved?.entry ? <> · écriture <b>{d.saved.entry.number}</b></> : ''}</div>
        </div>
        <div className="row no-print" style={{ gap: 8 }}>
          <button className="btn sm" onClick={exportCsv}>Exporter (Excel)</button>
          <button className="btn sm" onClick={() => window.print()}>Imprimer / PDF</button>
        </div>
      </div>
      <Alert>{error}</Alert>
      {v.warnings.map((w: string) => <Alert key={w} kind="warn">{w}</Alert>)}
      {d.saved && d.changed && <Alert kind="warn">La comptabilité a changé depuis l'établissement : {money(d.saved.amount || d.saved.credit)} établis, {money(d.live.amount || d.live.credit)} aujourd'hui. {!d.saved.filedOn && 'Annulez puis établissez à nouveau la déclaration pour la mettre à jour.'}</Alert>}
      {kind === 'payroll_tax' && <p className="small" style={{ margin: 0 }}>{v.employees} bulletin(s) validé(s) · base imposable {money(v.taxable)} · compte 447 crédité de {money(v.booked)} sur le mois.</p>}
      <div className="table-wrap"><table className="tax-form">
        <thead><tr><th>Rubrique</th><th className="n">Base</th><th className="n">Montant</th></tr></thead>
        <tbody>
          {kind === 'vat' ? <>
            {vatBlock('I', "Chiffre d'affaires")}{vatBlock('II', 'TVA brute')}{vatBlock('III', 'TVA déductible')}{vatBlock('IV', 'Crédit antérieur')}
          </> : rows.slice(0, -1).map(([l, code, , amt]) => <tr key={code}><td><code className="k">{code}</code> {l}</td><td /><td className="n">{money(amt ?? 0)}</td></tr>)}
        </tbody>
        <tfoot><tr><td>{kind === 'vat' ? (v.credit ? 'Crédit de TVA à reporter' : 'TVA nette à payer') : 'Total à reverser'}</td><td /><td className="n">{money(v.credit || v.amount)}</td></tr></tfoot>
      </table></div>

      <div className="tax-actions no-print">
        {!d.saved && (ended
          ? editable && <>
            <button className="btn primary" disabled={busy} onClick={prepare}>{kind === 'vat' ? 'Établir et liquider la TVA' : 'Établir la déclaration'}</button>
            <span className="small muted">{kind === 'vat'
              ? `Fige les montants et passe au ${date(d.to)} l'écriture de liquidation : TVA facturée (4431) et récupérable (445) soldées vers 4441 TVA due ou 4449 crédit à reporter.`
              : 'Fige les montants repris des bulletins ; la paie a déjà passé l’écriture vers le compte 447.'}</span>
          </>
          : <span className="small muted">Le mois n'est pas terminé : montants provisoires.</span>)}
        {d.saved && !d.saved.filedOn && editable && <>
          <Field label="Déposée le" type="date" value={filing.filedOn} max={today()} onChange={(e) => setFiling({ ...filing, filedOn: e.target.value })} />
          <Field label="Référence e-impôts" placeholder="N° de déclaration" maxLength={60} value={filing.reference} onChange={(e) => setFiling({ ...filing, reference: e.target.value })} />
          <button className="btn primary" disabled={busy || !filing.filedOn} onClick={() => file(filing.filedOn)}>Marquer déposée</button>
          <button className="btn danger" style={{ marginLeft: 'auto' }} disabled={busy} onClick={cancel}>Annuler la déclaration</button>
        </>}
        {d.saved?.filedOn && <>
          <span><Pill tone="ok">Déposée</Pill> le {date(d.saved.filedOn)}{d.saved.reference ? <> · réf. <b>{d.saved.reference}</b></> : ''}</span>
          {editable && <button className="btn sm" style={{ marginLeft: 'auto' }} disabled={busy} onClick={() => file(null)}>Retirer le dépôt</button>}
        </>}
      </div>
    </div>
  );
}
