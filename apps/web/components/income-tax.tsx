'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { Alert, Pill, useAction } from '@/components/ui';

const num = (v: string | undefined) => (v === undefined || v === '' ? 0 : Number(v.replace(/\s/g, '').replace(',', '.')) || 0);
const SECTORS: [string, string, number, number][] = [
  ['standard', 'Cas général', 25, 0.5], ['telecom', 'Télécommunications, TIC, jeux de hasard', 30, 0.5],
  ['energy', 'Produits pétroliers, eau, électricité', 25, 0.1], ['finance', 'Banques, établissements financiers, assurances', 25, 0.15],
];

/** Même calcul que l'API (computeIncomeTax), pour l'aperçu pendant la saisie. */
function preview(resultBeforeTax: number, f: Record<string, string>, exempt: boolean) {
  const fiscalBefore = resultBeforeTax + num(f.addBacks) - num(f.deductions);
  const deficitsUsed = fiscalBefore > 0 ? Math.min(num(f.priorDeficits), fiscalBefore) : 0;
  const fiscalResult = fiscalBefore - deficitsUsed;
  const incomeTax = fiscalResult > 0 ? Math.round(fiscalResult * num(f.isRate) / 100) : 0;
  const imf = exempt ? 0 : Math.round(Math.min(Math.max(num(f.revenueTtc) * num(f.imfRate) / 100, num(f.imfMin)), num(f.imfMax) || Infinity));
  return { fiscalResult, deficitsUsed, incomeTax, imf, kind: incomeTax >= imf ? 'is' : 'imf', taxDue: Math.max(incomeTax, imf) };
}

/** Impôt sur le résultat d'un exercice non clôturé : IS / BIC, IMF, impôt dû et écriture au 31/12. */
export function IncomeTax({ year, canEdit, changed }: { year: number; canEdit: boolean; changed: () => void }) {
  const [s, setS] = useState<any>(null);
  const [f, setF] = useState<Record<string, string>>({});
  const [exempt, setExempt] = useState(false);
  const { busy, error, run } = useAction();
  const load = useCallback(() => api(`/company/accounting/income-tax/${year}`).then(setS).catch(() => setS(null)), [year]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!s) return;
    const d = s.defaults;
    setF({ sector: 'standard', addBacks: '0', deductions: '0', priorDeficits: '0', revenueTtc: String(s.revenueTtc), isRate: String(d.isRate), imfRate: String(d.imfRate), imfMin: String(d.imfMin), imfMax: String(d.imfMax) });
    setExempt(false);
  }, [s]);
  if (!s) return null;

  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    const v = e.target.value;
    if (k === 'sector') { const sec = SECTORS.find(([id]) => id === v)!; setF({ ...f, sector: v, isRate: String(sec[2]), imfRate: String(sec[3]) }); }
    else setF({ ...f, [k]: v });
  };
  const input = (k: string, label: string, help?: string) => (
    <tr key={k}><td>{label}{help && <div className="small muted">{help}</div>}</td>
      <td style={{ width: 180 }}><input className="input" inputMode="decimal" style={{ textAlign: 'right' }} value={f[k] ?? ''} onChange={set(k)} aria-label={label} disabled={!canEdit} /></td></tr>);
  const p = preview(s.resultBeforeTax, f, exempt);
  const a = s.active;
  const ad = a?.data;

  return (
    <div className="card" style={{ display: 'grid', gap: 12 }}>
      <header><h2>Impôt sur le résultat {year}</h2>{a ? <Pill tone="ok">Comptabilisé</Pill> : <Pill tone="warn">À calculer</Pill>}</header>
      {a ? <>
        <table className="table"><tbody>
          <tr><td>Résultat comptable avant impôt</td><td className="n">{money(ad.resultBeforeTax)}</td></tr>
          <tr><td>+ Réintégrations · − déductions · − déficits imputés</td><td className="n">{money(ad.addBacks)} · {money(ad.deductions)} · {money(ad.deficitsUsed)}</td></tr>
          <tr><td>Résultat fiscal</td><td className="n">{money(ad.fiscalResult)}</td></tr>
          <tr><td>Impôt sur les bénéfices ({ad.isRate} %)</td><td className="n">{money(ad.incomeTax)}</td></tr>
          <tr><td>IMF ({ad.imfRate} % de {money(ad.revenueTtc)}, entre {money(ad.imfMin)} et {money(ad.imfMax)}){ad.imfExempt ? ' — exonéré' : ''}</td><td className="n">{money(ad.imf)}</td></tr>
          <tr><td><b>Impôt dû ({ad.kind === 'is' ? 'impôt sur les bénéfices' : 'IMF'})</b></td><td className="n"><b>{money(ad.taxDue)}</b></td></tr>
          <tr><td>Acomptes déjà versés (débit du 441) · reste à payer</td><td className="n">{money(ad.installmentsPaid)} · {money(ad.balance)}</td></tr>
          {ad.deficitCarriedForward > 0 && <tr><td className="muted">Déficit reportable sur les exercices suivants</td><td className="n muted">{money(ad.deficitCarriedForward)}</td></tr>}
        </tbody></table>
        <p className="small muted" style={{ margin: 0 }}>{a.entryNumber ? <>Écriture {a.entryNumber} au 31/12/{year} ({ad.kind === 'is' ? '891' : '895'} par 441)</> : 'Aucune écriture (impôt nul)'}, calculée par {a.createdBy ?? '—'} le {date(a.createdAt)}. La note 37 de la liasse reprend ce calcul.</p>
        <Alert>{error}</Alert>
        {canEdit && <div><button className="btn sm" disabled={busy} onClick={() => {
          if (window.confirm(`Annuler le calcul de l'impôt ${year} ? Son écriture sera contre-passée et vous pourrez refaire le calcul.`)) run(async () => { setS(await api(`/company/accounting/income-tax/${year}/cancel`, { body: {} })); changed(); });
        }}>Annuler ce calcul</button></div>}
      </> : <>
        <p className="small muted" style={{ margin: 0 }}>Résultat comptable avant impôt : <b>{money(s.resultBeforeTax)}</b>{s.otherTax ? <> (hors {money(s.otherTax)} d'impôt déjà passé en classe 89)</> : null}. L'impôt dû est le plus élevé entre l'impôt sur les bénéfices et l'impôt minimum forfaitaire (IMF).</p>
        <table className="table"><tbody>
          {input('addBacks', 'Réintégrations', 'charges non déductibles : amendes, part non déductible des cadeaux, de certaines provisions…')}
          {input('deductions', 'Déductions', 'produits non imposables ou déjà taxés : dividendes reçus sous régime mère-fille, reprises non taxables…')}
          {input('priorDeficits', 'Déficits antérieurs reportables', 'imputés dans la limite du bénéfice fiscal')}
          <tr><td>Secteur (taux proposés)</td><td><select className="input" value={f.sector ?? 'standard'} onChange={set('sector')} disabled={!canEdit} aria-label="Secteur">{SECTORS.map(([id, l]) => <option key={id} value={id}>{l}</option>)}</select></td></tr>
          {input('isRate', "Taux de l'impôt sur les bénéfices (%)")}
          {input('revenueTtc', "Chiffre d'affaires TTC (base de l'IMF)", `ventes ${money(s.revenue)} + TVA collectée ${money(s.vat)}`)}
          {input('imfRate', "Taux de l'IMF (%)")}
          {input('imfMin', 'Minimum de l’IMF')}
          {input('imfMax', 'Maximum de l’IMF')}
          <tr><td colSpan={2}><label className="row small"><input type="checkbox" checked={exempt} onChange={(e) => setExempt(e.target.checked)} disabled={!canEdit} /> Exonéré d'IMF (par exemple premier exercice d'une entreprise nouvelle){s.firstYear ? ' — cet exercice semble être le premier' : ''}</label></td></tr>
        </tbody></table>
        <table className="table"><tbody>
          <tr><td>Résultat fiscal{p.deficitsUsed > 0 ? ` (après ${money(p.deficitsUsed)} de déficits imputés)` : ''}</td><td className="n">{money(p.fiscalResult)}</td></tr>
          <tr><td>Impôt sur les bénéfices</td><td className="n">{money(p.incomeTax)}</td></tr>
          <tr><td>IMF</td><td className="n">{money(p.imf)}</td></tr>
          <tr><td><b>Impôt dû ({p.kind === 'is' ? 'impôt sur les bénéfices' : 'IMF'})</b></td><td className="n"><b>{money(p.taxDue)}</b></td></tr>
          <tr><td>Acomptes déjà versés · reste à payer</td><td className="n">{money(s.installmentsPaid)} · {money(p.taxDue - s.installmentsPaid)}</td></tr>
        </tbody></table>
        <Alert>{error}</Alert>
        {canEdit && <div><button className="btn primary" disabled={busy} onClick={() => run(async () => {
          const body = { addBacks: num(f.addBacks), deductions: num(f.deductions), priorDeficits: num(f.priorDeficits), revenueTtc: num(f.revenueTtc),
            isRate: num(f.isRate), imfRate: num(f.imfRate), imfMin: num(f.imfMin), imfMax: num(f.imfMax), imfExempt: exempt };
          setS(await api(`/company/accounting/income-tax/${year}`, { body })); changed();
        })}>Comptabiliser l'impôt au 31/12/{year}</button></div>}
        <p className="small muted" style={{ margin: 0 }}>Taux proposés pour la Côte d'Ivoire (réel normal) : impôt sur les bénéfices 25 %, IMF 0,5 % du chiffre d'affaires TTC entre 3 et 35 millions. Faites-les confirmer par votre expert-comptable selon la loi de finances en vigueur.</p>
      </>}
    </div>
  );
}
