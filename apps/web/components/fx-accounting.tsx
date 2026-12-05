'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { date, fxMoney, money } from '@/lib/format';
import { Alert, Pill, useAction } from '@/components/ui';

const today = () => new Date().toISOString().slice(0, 10);
const rateText = (r: number) => r.toLocaleString('fr-FR', { maximumFractionDigits: 6 });

/** Cours de change de l'entreprise : dernier cours de chaque devise, saisie et historique. */
export function ExchangeRates({ editable }: { editable: boolean }) {
  const [data, setData] = useState<any>(null);
  const [form, setForm] = useState({ currency: 'USD', date: today(), rate: '' });
  const { busy, error, run } = useAction();
  const load = () => run(async () => setData(await api('/company/fx/rates')));
  useEffect(() => { load(); }, []); // eslint-disable-line
  if (!data) return <Alert>{error || null}</Alert>;
  const floating = data.currencies.filter((c: any) => !c.fixed);
  const used = data.currencies.filter((c: any) => c.fixed || c.rate);

  return (
    <div className="fx-rates">
      <section className="card">
        <header><h2>Cours de change</h2><span className="small muted">Francs CFA pour une unité de devise</span></header>
        <p className="small muted" style={{ marginTop: 0 }}>Le cours enregistré à la date d'un document est proposé à sa saisie et à ses règlements ; il reste modifiable sur le document.
          L'euro et le franc CFA d'Afrique centrale ont une parité fixe.</p>
        <Alert>{error}</Alert>
        <div className="table-wrap"><table>
          <thead><tr><th>Devise</th><th className="n">Cours</th><th>Depuis le</th></tr></thead>
          <tbody>{used.map((c: any) => <tr key={c.code}><td><b>{c.code}</b> <span className="muted">· {c.name}</span></td><td className="n">{rateText(c.rate)} FCFA</td>
            <td>{c.fixed ? <Pill tone="mute">Parité fixe</Pill> : date(c.date)}</td></tr>)}</tbody>
        </table></div>
        {editable && <form className="row fx-rate-form" onSubmit={(e) => {
          e.preventDefault();
          run(async () => { await api('/company/fx/rates', { method: 'PUT', body: { ...form, rate: Number(form.rate) } }); setForm({ ...form, rate: '' }); setData(await api('/company/fx/rates')); });
        }}>
          <label className="field">Devise
            <select className="input" value={form.currency} onChange={(e) => setForm({ ...form, currency: e.target.value })}>
              {floating.map((c: any) => <option key={c.code} value={c.code}>{c.code} · {c.name}</option>)}
            </select></label>
          <label className="field">Date<input className="input" type="date" required value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} /></label>
          <label className="field">Cours (FCFA pour 1 {form.currency})<input className="input" type="number" min="0" step="any" required value={form.rate} onChange={(e) => setForm({ ...form, rate: e.target.value })} placeholder="Ex. 605,25" /></label>
          <button className="btn primary" disabled={busy}>Enregistrer le cours</button>
        </form>}
      </section>
      {data.rates.length > 0 && <section className="card">
        <header><h2>Historique</h2><span className="small muted">{data.rates.length} cours</span></header>
        <div className="table-wrap"><table>
          <thead><tr><th>Date</th><th>Devise</th><th className="n">Cours</th><th>Saisi par</th><th /></tr></thead>
          <tbody>{data.rates.map((r: any) => <tr key={r.id}><td>{date(r.date)}</td><td>{r.currency}</td><td className="n">{rateText(r.rate)}</td><td className="small muted">{r.by}</td>
            <td className="n">{editable && <button className="btn sm danger" disabled={busy} onClick={() => {
              if (window.confirm(`Supprimer le cours du ${r.currency} au ${date(r.date)} ? Les documents déjà établis gardent leur cours.`)) run(async () => { await api(`/company/fx/rates/${r.id}`, { method: 'DELETE' }); load(); });
            }}>Supprimer</button>}</td></tr>)}</tbody>
        </table></div>
      </section>}
    </div>
  );
}

/**
 * Réévaluation de fin d'exercice : créances et dettes en devise encore ouvertes au 31/12, converties au cours
 * de clôture ; écarts de conversion (478 / 479), provision des pertes latentes et extourne au 1er janvier.
 */
export function FxRevaluation({ editable, onChange }: { editable: boolean; onChange: () => void }) {
  const now = new Date();
  // De janvier à mars, on prépare le plus souvent la clôture de l'exercice précédent.
  const [year, setYear] = useState(now.getFullYear() - (now.getMonth() < 3 ? 1 : 0));
  const [data, setData] = useState<any>(null);
  const [rates, setRates] = useState<Record<string, string>>({});
  const [provision, setProvision] = useState(true);
  const { busy, error, run } = useAction();
  const show = (d: any) => { setData(d); if (!d.saved) setRates(Object.fromEntries(d.currencies.map((c: any) => [c.currency, c.rate ? String(c.rate) : '']))); };
  useEffect(() => { setData(null); run(async () => show(await api(`/company/accounting/fx-revaluation/${year}`))); }, [year]); // eslint-disable-line
  const numeric = () => Object.fromEntries(Object.entries(rates).filter(([, v]) => Number(v) > 0).map(([k, v]) => [k, Number(v)]));
  const recompute = () => run(async () => show(await api(`/company/accounting/fx-revaluation/${year}/preview`, { body: { rates: numeric() } })));
  const years = Array.from({ length: 4 }, (_, i) => now.getFullYear() - i);

  return (
    <div className="fx-reval">
      <div className="row" style={{ alignItems: 'center' }}>
        <label className="row small">Exercice
          <select className="input" value={year} onChange={(e) => setYear(Number(e.target.value))}>{years.map((y) => <option key={y} value={y}>{y}</option>)}</select></label>
        <span className="small muted">Créances et dettes en devise ouvertes au 31/12/{year}, converties au cours de clôture.</span>
      </div>
      <Alert>{error}</Alert>
      {!data ? <div className="muted small">Chargement…</div> : data.saved ? <Saved data={data} year={year} editable={editable} busy={busy} onCancel={() => {
        if (window.confirm(`Annuler la réévaluation de ${year} ? Ses écritures (réévaluation, extourne et provision) seront contre-passées.`)) {
          run(async () => { await api(`/company/accounting/fx-revaluation/${year}`, { method: 'DELETE' }); onChange(); show(await api(`/company/accounting/fx-revaluation/${year}`)); });
        }
      }} /> : !data.rows.length ? (
        <section className="card"><p className="muted small" style={{ margin: 0 }}>Aucune facture en devise (hors euro et franc CFA CEMAC, à parité fixe) n'est ouverte au 31/12/{year} : rien à réévaluer.</p></section>
      ) : <>
        <section className="card">
          <header><h2>Cours de clôture au 31/12/{year}</h2><span className="small muted">FCFA pour une unité</span></header>
          <form className="row fx-rate-form" onSubmit={(e) => { e.preventDefault(); recompute(); }}>
            {data.currencies.map((c: any) => <label key={c.currency} className="field">{c.currency}
              <input className="input" type="number" min="0" step="any" required value={rates[c.currency] ?? ''} onChange={(e) => setRates({ ...rates, [c.currency]: e.target.value })} />
              <span className="small muted" style={{ fontWeight: 400 }}>{c.suggested ? `Dernier cours : ${rateText(c.suggested.rate)} (${date(c.suggested.date)})` : 'Aucun cours enregistré'}</span>
            </label>)}
            <button className="btn" disabled={busy}>Recalculer</button>
          </form>
          {data.missing.length > 0 && <Alert kind="warn">Saisissez le cours de clôture : {data.missing.join(', ')}.</Alert>}
        </section>
        <Rows rows={data.rows} />
        <section className="card">
          <dl className="totals fx-totals"><dt>Pertes latentes (478)</dt><dd className="neg">{money(data.loss)}</dd><dt>Gains latents (479)</dt><dd className="pos">{money(data.gain)}</dd></dl>
          <p className="small muted">L'écriture est datée du 31/12/{year} et extournée automatiquement au 01/01/{year + 1}, les factures étant ensuite soldées à leur cours d'origine.
            Les gains latents ne sont pas comptés en résultat ; les pertes latentes sont couvertes par une provision.</p>
          {editable && <>
            <label className="row small"><input type="checkbox" checked={provision} onChange={(e) => setProvision(e.target.checked)} />
              Provisionner les pertes latentes de {money(data.loss)} (697100 / 194000) — à reprendre sur l'exercice suivant (194 / 797)</label>
            <div className="row" style={{ marginTop: 8 }}>
              <button className="btn primary" disabled={busy || data.missing.length > 0 || (!data.loss && !data.gain)} onClick={() => {
                if (window.confirm(`Passer les écarts de conversion au 31/12/${year} et leur extourne au 01/01/${year + 1} ?`)) {
                  run(async () => { show(await api(`/company/accounting/fx-revaluation/${year}`, { body: { rates: numeric(), provision } })); onChange(); });
                }
              }}>Passer l'écriture au 31/12/{year}</button>
            </div>
          </>}
        </section>
      </>}
    </div>
  );
}

function Rows({ rows }: { rows: any[] }) {
  return (
    <section className="card">
      <header><h2>Factures en devise ouvertes</h2><span className="small muted">{rows.length} facture(s)</span></header>
      <div className="table-wrap"><table>
        <thead><tr><th>Facture</th><th>Tiers</th><th className="n">Reste dû</th><th className="n">Cours facture</th><th className="n">Comptabilisé</th><th className="n">Cours clôture</th><th className="n">Réévalué</th><th className="n">Écart</th></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.id}>
          <td style={{ whiteSpace: 'nowrap' }}><Link href={`/app/${r.side === 'customer' ? 'ventes' : 'achats'}/${r.id}`}>{r.number}</Link><div className="small muted">{r.side === 'customer' ? 'Créance client' : 'Dette fournisseur'}</div></td>
          <td>{r.contactName}</td><td className="n">{fxMoney(r.fxOpen, r.currency)}</td><td className="n">{rateText(r.docRate)}</td><td className="n">{money(r.xofOpen)}</td>
          <td className="n">{r.closingRate ? rateText(r.closingRate) : '—'}</td><td className="n">{r.revalued === null ? '—' : money(r.revalued)}</td>
          <td className="n">{r.kind ? <Pill tone={r.kind === 'loss' ? 'crit' : 'ok'}>{r.kind === 'loss' ? 'Perte' : 'Gain'} {money(Math.abs(r.difference))}</Pill> : '—'}</td>
        </tr>)}</tbody>
      </table></div>
    </section>
  );
}

function Saved({ data, year, editable, busy, onCancel }: { data: any; year: number; editable: boolean; busy: boolean; onCancel: () => void }) {
  const s = data.saved;
  return <>
    <Alert kind="ok">Réévaluation de {year} passée le {date(s.createdAt)}{s.by ? ` par ${s.by}` : ''} : écriture <b>{s.entryNumber}</b> au 31/12/{year}, extourne <b>{s.reversalNumber}</b> au 01/01/{year + 1}
      {s.provisionNumber ? <>, provision <b>{s.provisionNumber}</b></> : ''}. Cours de clôture : {Object.entries(s.rates).map(([c, r]) => `${c} ${rateText(r as number)}`).join(', ')}.</Alert>
    <Rows rows={s.details.rows} />
    <section className="card">
      <dl className="totals fx-totals"><dt>Pertes latentes (478)</dt><dd className="neg">{money(s.details.loss)}</dd><dt>Gains latents (479)</dt><dd className="pos">{money(s.details.gain)}</dd></dl>
      {editable && <div className="row"><button className="btn danger" disabled={busy} onClick={onCancel}>Annuler la réévaluation</button></div>}
    </section>
  </>;
}
