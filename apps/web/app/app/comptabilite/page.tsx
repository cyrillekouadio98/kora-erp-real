'use client';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { date, date as fmtDate, JOURNALS, money } from '@/lib/format';
import { useSession } from '@/components/session';
import { ImportButton } from '@/components/import';
import { ENTRIES_IMPORT, OPENING_IMPORT } from '@/components/import-configs';
import { Formation } from '@/components/formation';
import { FixedAssets } from '@/components/fixed-assets';
import { Lettering } from '@/components/lettering';
import { YearEnd } from '@/components/year-end';
import { Appropriation } from '@/components/appropriation';
import { IncomeTax } from '@/components/income-tax';
import { Clip, EntryAttachments } from '@/components/entry-attachments';
import { SageExportButton } from '@/components/sage-export';
import { Budgets } from '@/components/budgets';
import { TaxReturns } from '@/components/tax-returns';
import { ExchangeRates, FxRevaluation } from '@/components/fx-accounting';
import { AccountantDashboard } from '@/components/accountant-dashboard';
import { AnalyticsAllocation, AnalyticsReport, AnalyticsSetup } from '@/components/analytics';
import { CounterpartSelect } from '@/components/opening-counterpart';
import { Alert, Field, Pill, useAction } from '@/components/ui';

const today = () => new Date().toISOString().slice(0, 10);
const yearStart = () => `${today().slice(0, 4)}-01-01`;
const TABS = [['home', 'Tableau de bord'], ['entries', 'Écritures'], ['ledger', 'Grand livre'], ['lettering', 'Lettrage'], ['balance', 'Balances'], ['sheet', 'Bilan'], ['sig', 'Soldes de gestion'], ['result', 'Compte de résultat'], ['cashflow', 'Flux de trésorerie'], ['dsf', 'Aide à la DSF'], ['analytic', 'Résultat analytique'], ['allocation', 'Ventilation'], ['axes', 'Axes et sections'], ['budget', 'Budget'], ['taxes', 'Déclarations fiscales'],
  ['vat', 'TVA'], ['assets', 'Immobilisations'], ['adjustments', 'Régularisations'], ['fxreval', 'Écarts de conversion'], ['closing', 'Clôture d\u2019exercice'], ['chart', 'Plan comptable'], ['currencies', 'Cours de change'], ['formation', 'Constitution']] as const;
type Tab = (typeof TABS)[number][0];
/** Vues regroupées par thème : un groupe à plusieurs vues s'ouvre en menu déroulant. */
const GROUPS: { label: string; tabs: Tab[] }[] = [
  { label: 'Tableau de bord', tabs: ['home'] },
  { label: 'Opérations', tabs: ['entries', 'lettering', 'assets'] },
  { label: 'Livres', tabs: ['ledger', 'balance'] },
  { label: 'États financiers', tabs: ['sheet', 'result', 'sig', 'cashflow', 'dsf'] },
  { label: 'Analytique', tabs: ['analytic', 'allocation', 'axes'] },
  { label: 'Budget', tabs: ['budget'] },
  { label: 'Fiscalité', tabs: ['vat', 'taxes'] },
  { label: 'Fin d\u2019exercice', tabs: ['adjustments', 'fxreval', 'closing'] },
  { label: 'Configuration', tabs: ['chart', 'currencies', 'formation'] },
];
const TAB_LABEL = Object.fromEntries(TABS) as Record<Tab, string>;

function TabMenu({ tab, visible, onPick }: { tab: Tab; visible: (k: Tab) => boolean; onPick: (k: Tab) => void }) {
  const [open, setOpen] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => { if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) setOpen(null); };
    document.addEventListener('mousedown', close); document.addEventListener('keydown', close);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', close); };
  }, [open]);
  return (
    <div ref={ref} className="row tab-menu" role="tablist" style={{ gap: 6 }}>
      {GROUPS.map((g) => {
        const items = g.tabs.filter(visible);
        if (!items.length) return null;
        const active = items.includes(tab);
        if (items.length === 1) {
          return <button key={g.label} type="button" role="tab" aria-selected={active} className={`btn sm${active ? ' primary' : ''}`} onClick={() => { setOpen(null); onPick(items[0]); }}>{TAB_LABEL[items[0]]}</button>;
        }
        return (
          <div key={g.label} className="tab-group">
            <button type="button" aria-haspopup="menu" aria-expanded={open === g.label} className={`btn sm${active ? ' primary' : ''}`} onClick={() => setOpen(open === g.label ? null : g.label)}>
              {g.label}{active && <span className="tab-current"> · {TAB_LABEL[tab]}</span>}
              <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </button>
            {open === g.label && (
              <div className="tab-pop" role="menu">
                {items.map((k) => <button key={k} type="button" role="menuitem" className={k === tab ? 'on' : undefined} onClick={() => { setOpen(null); onPick(k); }}>{TAB_LABEL[k]}</button>)}
              </div>)}
          </div>);
      })}
    </div>
  );
}
const num = (n: number) => (n ? money(n) : '');
const between = (p: { from: string; to: string }) => `du ${date(p.from)} au ${date(p.to)}`;
const CompanyCtx = createContext<any>(null);

/**
 * Enveloppe d'un état comptable : barre d'outils (filtres + « Imprimer / PDF ») à l'écran,
 * en-tête d'impression (entreprise, titre, période, date d'édition) sur papier.
 * « wide » imprime en paysage (balance, journal).
 */
function Report({ title, period, wide, tools, children }: { title: string; period: string; wide?: boolean; tools?: React.ReactNode; children: React.ReactNode }) {
  const company = useContext(CompanyCtx);
  const print = () => {
    // Le titre de la page devient le nom proposé pour le fichier PDF.
    const previous = document.title;
    document.title = `${title} ${period} - ${company?.name ?? ''}`.trim();
    window.addEventListener('afterprint', () => { document.title = previous; }, { once: true });
    window.print();
  };
  return (
    <div className={`report${wide ? ' wide' : ''}`}>
      <div className="row no-print" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>{tools}
        <button className="btn sm" style={{ marginLeft: 'auto' }} onClick={print}>Imprimer / PDF</button></div>
      <header className="report-head">
        <div><b>{company?.name}</b>
          {(company?.address || company?.city) && <div>{[company.address, company.city].filter(Boolean).join(' - ')}</div>}
          {(company?.rccm || company?.tax_id) && <div>{[company.rccm && `RCCM ${company.rccm}`, company.tax_id && `NCC ${company.tax_id}`].filter(Boolean).join(' · ')}</div>}</div>
        <div className="t"><h2>{title}</h2><div>{period}</div></div>
        <div className="e">Édité le {date(today())}<div>Montants en FCFA</div></div>
      </header>
      {children}
    </div>
  );
}

/** Charge une donnée et ignore les réponses arrivées après un changement de filtre (sinon une réponse ancienne écrase la bonne). */
function useLatest<T>(url: string | null, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!url) return;
    let current = true;
    const h = setTimeout(() => api<T>(url).then((d) => { if (current) { setData(d); setError(''); } }, (e) => { if (current) setError(e.message); }), 200);
    return () => { current = false; clearTimeout(h); };
  }, [url, ...deps]); // eslint-disable-line
  return { data, error };
}

export default function AccountingPage() {
  const { can, ctx, has } = useSession();
  const writable = !ctx?.readOnly;
  const [tab, setTab] = useState<Tab>('entries');
  // Avec le tableau de bord, la comptabilité s'ouvre dessus (une fois, quand les fonctionnalités sont connues).
  const landed = useRef(false);
  useEffect(() => { if (!landed.current && ctx) { landed.current = true; if (has('accountant_dashboard')) setTab('home'); } }, [ctx, has]);
  const [status, setStatus] = useState<any>(null);
  const [accounts, setAccounts] = useState<any[]>([]);
  const [period, setPeriod] = useState({ from: yearStart(), to: today() });
  const [modal, setModal] = useState<any>(null);
  const [version, setVersion] = useState(0);
  const [company, setCompany] = useState<any>(null);
  const { busy, error, run, setError } = useAction();
  useEffect(() => { api('/company').then(setCompany, () => {}); }, []);

  const loadStatus = useCallback(() => api('/company/accounting/status').then(setStatus), []);
  useEffect(() => { loadStatus(); api('/company/accounting/accounts').then(setAccounts); }, [loadStatus, version]);
  const changed = () => setVersion((v) => v + 1);
  const accountName = (code: string) => accounts.find((a) => a.code === code)?.name ?? '';

  return (
    <CompanyCtx.Provider value={company}>
      <div className="page-head no-print"><h1>Comptabilité</h1>
        <div className="row">
          {status?.lockedUntil && <Pill tone="mute">Clôturée jusqu'au {date(status.lockedUntil)}</Pill>}
          {can('accounting.export') && <a className="btn" href={`/api/company/accounting/entries/export?from=${period.from}&to=${period.to}`}>Exporter les écritures</a>}
          {can('accounting.export') && has('sage_export') && <SageExportButton period={period} />}
          {can('accounting.close') && writable && <button className="btn" onClick={() => { setError(''); setModal({ type: 'lock', until: '' }); }}>Clôturer une période</button>}
          {can('accounting.create') && writable && <ImportButton config={ENTRIES_IMPORT} onDone={changed} />}
          {can('accounting.create') && writable && has('opening_balance_import') && <ImportButton config={OPENING_IMPORT} onDone={changed} label="Balance d'ouverture" />}
          {can('accounting.create') && writable && <button className="btn primary" onClick={() => { setError(''); setModal({ type: 'entry', journal: 'OD', date: today(), label: '', reference: '', lines: [{ account: '', label: '', debit: '', credit: '' }, { account: '', label: '', debit: '', credit: '' }] }); }}>Nouvelle écriture</button>}
        </div>
      </div>
      <Alert>{!modal && error}</Alert>
      {status?.pending > 0 && (
        <Alert kind="warn">{status.pending} opération{status.pending > 1 ? 's' : ''} saisie{status.pending > 1 ? 's' : ''} avant l'activation de la comptabilité {status.pending > 1 ? 'ne sont' : "n'est"} pas encore comptabilisée{status.pending > 1 ? 's' : ''}.
          {can('accounting.admin') && writable && <> <button className="btn sm" disabled={busy} onClick={() => run(async () => { await api('/company/accounting/sync', { body: {} }); changed(); })}>Comptabiliser maintenant</button></>}</Alert>
      )}
      <p className="small muted no-print" style={{ margin: 0 }}>Les factures, avoirs, règlements et mouvements de trésorerie sont comptabilisés automatiquement selon le plan SYSCOHADA révisé. Saisissez ici les opérations diverses (reclassements, amortissements, salaires…).</p>

      <div className="row no-print" style={{ gap: 6 }}>
        <TabMenu tab={tab} onPick={setTab} visible={(k) => (k !== 'assets' || has('fixed_assets')) && (k !== 'lettering' || has('lettering')) && (k !== 'cashflow' || has('cash_flow')) && (k !== 'dsf' || has('dsf_help')) && (!['analytic', 'allocation', 'axes'].includes(k) || has('analytics')) && (k !== 'adjustments' || has('year_end_adjustments')) && (k !== 'budget' || has('budgets')) && (k !== 'taxes' || has('tax_returns')) && (k !== 'home' || has('accountant_dashboard')) && (!['fxreval', 'currencies'].includes(k) || has('multi_currency'))} />
        {!['chart', 'vat', 'sheet', 'closing', 'formation', 'lettering', 'adjustments', 'dsf', 'axes', 'budget', 'taxes', 'home', 'fxreval', 'currencies'].includes(tab) && <div className="row" style={{ marginLeft: 'auto', gap: 8 }}>
          <Field label="Du" type="date" value={period.from} onChange={(e) => setPeriod({ ...period, from: e.target.value })} />
          <Field label="Au" type="date" value={period.to} onChange={(e) => setPeriod({ ...period, to: e.target.value })} />
        </div>}
      </div>

      {tab === 'entries' && <Entries period={period} version={version} onEdit={(e) => { setError(''); setModal({ type: 'entry', ...e, reference: e.reference ?? '', lines: e.lines.map((l: any) => ({ ...l, debit: l.debit || '', credit: l.credit || '' })) }); }} onReverse={(e) => { setError(''); setModal({ type: 'reverse', entry: e, reason: '' }); }} changed={changed} />}
      {tab === 'ledger' && <Ledger period={period} accounts={accounts} version={version} />}
      {tab === 'lettering' && has('lettering') && <Lettering editable={writable && can('accounting.validate')} />}
      {tab === 'balance' && <Balances period={period} version={version} />}
      {tab === 'vat' && <Vat version={version} />}
      {tab === 'result' && <IncomeStatement period={period} version={version} />}
      {tab === 'sheet' && <BalanceSheet version={version} />}
      {tab === 'cashflow' && has('cash_flow') && <CashFlow period={period} version={version} />}
      {tab === 'dsf' && has('dsf_help') && <Dsf version={version} />}
      {tab === 'analytic' && has('analytics') && <AnalyticsReport period={period} version={version} />}
      {tab === 'allocation' && has('analytics') && <AnalyticsAllocation period={period} version={version} editable={writable && can('accounting.validate')} onChange={changed} />}
      {tab === 'home' && has('accountant_dashboard') && <AccountantDashboard key={version} onOpen={(k) => setTab(k as Tab)} />}
      {tab === 'taxes' && has('tax_returns') && <TaxReturns editable={writable && can('accounting.validate')} />}
      {tab === 'budget' && has('budgets') && <Budgets accounts={accounts} analytics={has('analytics')} editable={writable && can('accounting.validate')} canDelete={writable && can('accounting.admin')} />}
      {tab === 'axes' && has('analytics') && <AnalyticsSetup accounts={accounts} editable={writable && can('accounting.admin')} onChange={changed} />}
      {tab === 'sig' && <ManagementBalances period={period} version={version} />}
      {tab === 'assets' && has('fixed_assets') && <FixedAssets changed={changed} />}
      {tab === 'adjustments' && has('year_end_adjustments') && <YearEnd accounts={accounts} canCreate={writable && can('accounting.create')} canPost={writable && can('accounting.validate')} canCancel={writable && can('accounting.reverse')} canDelete={writable && can('accounting.cancel')} onChange={changed} />}
      {tab === 'fxreval' && has('multi_currency') && <FxRevaluation editable={writable && can('accounting.validate')} onChange={changed} />}
      {tab === 'currencies' && has('multi_currency') && <ExchangeRates editable={writable && can('accounting.create')} />}
      {tab === 'closing' && <Closing version={version} changed={changed} />}
      {tab === 'chart' && <Chart accounts={accounts} changed={changed} />}
      {tab === 'formation' && <Formation accounts={accounts} changed={changed} />}

      {modal && (
        <div className="modal-back" onClick={() => setModal(null)}>
          <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={(e) => {
            e.preventDefault();
            // Le bouton qui a déclenché l'envoi dit s'il faut aussi valider l'écriture.
            const post = (e.nativeEvent as SubmitEvent).submitter?.dataset.post === 'true';
            run(async () => {
              if (modal.type === 'lock') await api('/company/accounting/lock', { body: { until: modal.until } });
              if (modal.type === 'reverse') await api(`/company/accounting/entries/${modal.entry.id}/reverse`, { body: { reason: modal.reason } });
              if (modal.type === 'entry') {
                const body = { date: modal.date, label: modal.label, reference: modal.reference || null,
                  lines: modal.lines.filter((l: any) => l.account).map((l: any) => ({ account: l.account, ...(l.contactId ? { contactId: l.contactId } : {}), label: l.label || modal.label, debit: Number(l.debit || 0), credit: Number(l.credit || 0) })) };
                const saved = modal.id ? await api(`/company/accounting/entries/${modal.id}`, { method: 'PATCH', body }) : await api('/company/accounting/entries', { body: { ...body, journal: modal.journal } });
                if (post) await api(`/company/accounting/entries/${saved.id}/post`, { body: {} });
              }
              setModal(null); changed();
            });
          }}>
            {modal.type === 'lock' && <>
              <h2>Clôturer une période</h2>
              <p className="small" style={{ margin: 0 }}>Après clôture, plus aucune écriture ne pourra être passée à cette date ou avant, y compris par les factures et la trésorerie. <b>Une clôture est définitive.</b></p>
              <Alert>{error}</Alert>
              <Field label="Clôturer jusqu'au (inclus)" type="date" required max={today()} value={modal.until} onChange={(e) => setModal({ ...modal, until: e.target.value })} />
            </>}
            {modal.type === 'reverse' && <>
              <h2>Contre-passer {modal.entry.number}</h2>
              <p className="small muted" style={{ margin: 0 }}>Une écriture inverse sera passée à la date du jour ; l'écriture d'origine reste au journal.</p>
              <Alert>{error}</Alert>
              <Field label="Motif" required minLength={3} value={modal.reason} onChange={(e) => setModal({ ...modal, reason: e.target.value })} />
            </>}
            {modal.type === 'entry' && <EntryEditor modal={modal} setModal={setModal} accounts={accounts} accountName={accountName} error={error} />}
            <div className="row">
              {modal.type === 'entry' && can('accounting.validate') && <button className="btn primary" disabled={busy} data-post="true">Enregistrer et valider</button>}
              <button className={`btn${modal.type === 'entry' ? '' : ' primary'}`} disabled={busy}>{modal.type === 'entry' ? 'Enregistrer en brouillon' : 'Confirmer'}</button>
              <button type="button" className="btn" onClick={() => setModal(null)}>Annuler</button>
            </div>
          </form>
        </div>
      )}
    </CompanyCtx.Provider>
  );
}

/** Saisie d'une écriture d'opérations diverses, avec contrôle de l'équilibre en direct. */
function EntryEditor({ modal, setModal, accounts, accountName, error }: { modal: any; setModal: (m: any) => void; accounts: any[]; accountName: (c: string) => string; error: string }) {
  const setLine = (i: number, patch: any) => setModal({ ...modal, lines: modal.lines.map((l: any, j: number) => (j === i ? { ...l, ...patch } : l)) });
  const d = modal.lines.reduce((s: number, l: any) => s + Number(l.debit || 0), 0);
  const c = modal.lines.reduce((s: number, l: any) => s + Number(l.credit || 0), 0);
  return <>
    <h2>{modal.id ? 'Modifier le brouillon' : 'Nouvelle écriture'}</h2>
    <Alert>{error}</Alert>
    <div className="grid2">
      {!modal.id && <label className="field">Journal<select className="input" value={modal.journal} onChange={(e) => setModal({ ...modal, journal: e.target.value })}><option value="OD">OD — Opérations diverses</option><option value="AN">AN — À-nouveaux</option></select></label>}
      <Field label="Date" type="date" required value={modal.date} onChange={(e) => setModal({ ...modal, date: e.target.value })} />
      <Field label="Libellé" required minLength={2} placeholder="Ex. Dotation aux amortissements d'octobre" value={modal.label} onChange={(e) => setModal({ ...modal, label: e.target.value })} />
      <Field label="Pièce (facultatif)" value={modal.reference} onChange={(e) => setModal({ ...modal, reference: e.target.value })} />
    </div>
    <datalist id="chart">{accounts.filter((a) => !a.archivedAt).map((a) => <option key={a.code} value={a.code}>{a.name}</option>)}</datalist>
    <div className="table-wrap"><table className="lines">
      <thead><tr><th>Compte</th><th>Libellé de la ligne</th><th className="n">Débit</th><th className="n">Crédit</th><th></th></tr></thead>
      <tbody>{modal.lines.map((l: any, i: number) => (
        <tr key={i}>
          <td><input className="input" list="chart" required={i < 2} value={l.account} onChange={(e) => setLine(i, { account: e.target.value.trim() })} aria-label={`Compte ligne ${i + 1}`} style={{ width: 110 }} />
            <div className="small muted" style={{ maxWidth: 180 }}>{accountName(l.account)}</div></td>
          <td><input className="input" value={l.label} placeholder={modal.label} onChange={(e) => setLine(i, { label: e.target.value })} aria-label={`Libellé ligne ${i + 1}`} /></td>
          <td><input className="input n" type="number" min="0" step="any" value={l.debit} onChange={(e) => setLine(i, { debit: e.target.value, credit: e.target.value ? '' : l.credit })} aria-label={`Débit ligne ${i + 1}`} style={{ width: 120 }} /></td>
          <td><input className="input n" type="number" min="0" step="any" value={l.credit} onChange={(e) => setLine(i, { credit: e.target.value, debit: e.target.value ? '' : l.debit })} aria-label={`Crédit ligne ${i + 1}`} style={{ width: 120 }} /></td>
          <td>{modal.lines.length > 2 && <button type="button" className="btn sm danger" onClick={() => setModal({ ...modal, lines: modal.lines.filter((_: any, j: number) => j !== i) })} aria-label={`Supprimer la ligne ${i + 1}`}>✕</button>}</td>
        </tr>))}</tbody>
      <tfoot><tr><td colSpan={2}><button type="button" className="btn sm" onClick={() => setModal({ ...modal, lines: [...modal.lines, { account: '', label: '', debit: '', credit: '' }] })}>+ Ligne</button></td>
        <td className="n"><b>{money(d)}</b></td><td className="n"><b>{money(c)}</b></td><td></td></tr></tfoot>
    </table></div>
    {d !== c ? <Alert kind="warn">Écriture déséquilibrée : écart de {money(Math.abs(d - c))}. Elle peut être enregistrée en brouillon, mais pas validée.</Alert> : d > 0 && <Alert kind="ok">Écriture équilibrée.</Alert>}
  </>;
}

function Entries({ period, version, onEdit, onReverse, changed }: { period: any; version: number; onEdit: (e: any) => void; onReverse: (e: any) => void; changed: () => void }) {
  const { can, ctx, has } = useSession();
  const writable = !ctx?.readOnly;
  const [f, setF] = useState({ journal: '', q: '', status: '' });
  const [pieces, setPieces] = useState<any>(null);
  const { busy, error, run } = useAction();
  const params = new URLSearchParams(Object.entries({ ...period, ...f }).filter(([, v]) => v) as [string, string][]).toString();
  const { data: rows } = useLatest<any[]>(`/company/accounting/entries?${params}`, [version]);
  const total = (k: 'debit' | 'credit') => (rows ?? []).reduce((s, e) => s + e.lines.reduce((t: number, l: any) => t + Number(l[k] || 0), 0), 0);
  const subtitle = [between(period), f.journal && `journal ${f.journal} — ${JOURNALS[f.journal]}`, f.status && (f.status === 'posted' ? 'écritures validées' : 'brouillons'), f.q && `« ${f.q} »`].filter(Boolean).join(' · ');
  return (
    <Report title="Journal des écritures" period={subtitle} wide>
    <div className="card">
      <div className="row no-print" style={{ marginBottom: 12 }}>
        <label className="field" style={{ minWidth: 200 }}>Journal<select className="input" value={f.journal} onChange={(e) => setF({ ...f, journal: e.target.value })}>
          <option value="">Tous les journaux</option>{Object.entries(JOURNALS).map(([k, v]) => <option key={k} value={k}>{k} — {v}</option>)}</select></label>
        <label className="field" style={{ minWidth: 140 }}>État<select className="input" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}>
          <option value="">Tous</option><option value="posted">Validées</option><option value="draft">Brouillons</option></select></label>
        <div style={{ flex: 1, minWidth: 200 }}><Field label="Rechercher" type="search" placeholder="Libellé, numéro, pièce…" value={f.q} onChange={(e) => setF({ ...f, q: e.target.value })} /></div>
      </div>
      <Alert>{error}</Alert>
      <div className="table-wrap"><table>
        <thead><tr><th>Date</th><th>N°</th><th>Compte</th><th>Libellé</th><th className="n">Débit</th><th className="n">Crédit</th></tr></thead>
        {rows?.map((e) => (
          <tbody key={e.id} style={{ borderTop: '2px solid var(--line)', opacity: e.reversedBy ? 0.6 : 1 }}>
            <tr style={{ background: 'var(--surface-2)' }}>
              <td style={{ whiteSpace: 'nowrap' }}>{date(e.date)}</td>
              <td style={{ whiteSpace: 'nowrap' }}>{e.number ?? <Pill tone="warn">Brouillon</Pill>}</td>
              <td colSpan={2}><b>{e.label}</b>{e.reference && <span className="small muted"> · pièce {e.reference}</span>}{e.reversedBy && <> <Pill>Contre-passée</Pill></>}</td>
              <td colSpan={2} className="n"><div className="row no-print" style={{ justifyContent: 'flex-end', gap: 6, flexWrap: 'nowrap' }}>
                {has('entry_attachments') && (e.attachments > 0 || (writable && can('accounting.create'))) && <Clip count={e.attachments} onClick={() => setPieces(e)} />}
                {e.status === 'draft' && writable && can('accounting.update') && <button className="btn sm" onClick={() => api(`/company/accounting/entries/${e.id}`).then(onEdit)}>Modifier</button>}
                {e.status === 'draft' && writable && can('accounting.validate') && <button className="btn sm primary" disabled={busy} onClick={() => run(async () => { await api(`/company/accounting/entries/${e.id}/post`, { body: {} }); changed(); })}>Valider</button>}
                {e.status === 'draft' && writable && can('accounting.cancel') && <button className="btn sm danger" disabled={busy} onClick={() => run(async () => { await api(`/company/accounting/entries/${e.id}`, { method: 'DELETE' }); changed(); })}>Supprimer</button>}
                {e.status === 'posted' && e.sourceType === 'manual' && !e.reversedBy && writable && can('accounting.reverse') && <>
                  <button className="btn sm" disabled={busy} title="L'écriture est contre-passée à sa date et une copie s'ouvre en brouillon, à corriger puis valider" onClick={() => {
                    if (window.confirm(`Remettre l'écriture ${e.number} en brouillon pour la corriger ?\n\nUne écriture validée ne peut pas être effacée : elle sera contre-passée à sa date (${date(e.date)}) et une copie s'ouvrira en brouillon. Vous la corrigez puis la validez.`)) {
                      run(async () => { const draft = await api(`/company/accounting/entries/${e.id}/reset-to-draft`, { body: {} }); changed(); onEdit(draft); });
                    }
                  }}>Remettre en brouillon</button>
                  <button className="btn sm" onClick={() => onReverse(e)}>Contre-passer</button></>}
                {e.status === 'posted' && e.sourceType !== 'manual' && !e.reversedBy && SOURCE_LINK[e.sourceType] && <a className="btn sm" href={SOURCE_LINK[e.sourceType](e.sourceId)}
                  title="Cette écriture est passée automatiquement : corrigez le document d'origine (remise en brouillon), l'écriture suivra.">Corriger le document</a>}
              </div></td>
            </tr>
            {e.lines.map((l: any, i: number) => (
              <tr key={i}><td></td><td></td><td style={{ whiteSpace: 'nowrap' }}><code className="k">{l.account}</code></td>
                <td className="small">{l.label}{l.contactName && <span className="muted"> · {l.contactName}</span>}</td>
                <td className="n" style={{ whiteSpace: 'nowrap' }}>{num(l.debit)}</td><td className="n" style={{ whiteSpace: 'nowrap' }}>{num(l.credit)}</td></tr>
            ))}
          </tbody>
        ))}
        {rows && !rows.length && <tbody><tr><td colSpan={6} className="muted" style={{ textAlign: 'center', padding: 24 }}>Aucune écriture sur cette période.</td></tr></tbody>}
        {rows && rows.length > 0 && <tfoot><tr><td colSpan={4}><b>Totaux · {rows.length} écriture(s)</b></td><td className="n" style={{ whiteSpace: 'nowrap' }}><b>{money(total('debit'))}</b></td><td className="n" style={{ whiteSpace: 'nowrap' }}><b>{money(total('credit'))}</b></td></tr></tfoot>}
      </table></div>
    </div>
    {pieces && <EntryAttachments entry={pieces} canAdd={writable && can('accounting.create')} canRemove={writable && can('accounting.update')} onClose={() => setPieces(null)} onChange={changed} />}
    </Report>
  );
}

/** Page du document d'origine d'une écriture automatique, où elle se corrige. */
const SOURCE_LINK: Record<string, (id: string) => string> = {
  sales_document: (id) => `/app/ventes/${id}`, purchase_document: (id) => `/app/achats/${id}`, payroll_run: (id) => `/app/paie/fiches/${id}`, treasury_movement: () => '/app/tresorerie',
};

const VIEWS = [['account', 'Par compte'], ['all', 'Tous les tiers'], ['customer', 'Clients'], ['supplier', 'Fournisseurs']] as const;
type PartyKind = 'all' | 'customer' | 'supplier';

function Ledger({ period, accounts, version }: { period: any; accounts: any[]; version: number }) {
  const [view, setView] = useState<(typeof VIEWS)[number][0]>('account');
  const viewPicker = (
    <div className="field">Vue
      <div className="row" role="tablist" aria-label="Vue du grand livre" style={{ gap: 4, flexWrap: 'wrap' }}>
        {VIEWS.map(([k, l]) => <button key={k} type="button" role="tab" aria-selected={view === k} className={`btn sm${view === k ? ' primary' : ''}`} onClick={() => setView(k)}>{l}</button>)}</div></div>
  );
  return view === 'account'
    ? <AccountLedger period={period} accounts={accounts} version={version} viewPicker={viewPicker} />
    : <PartyLedger key={view} kind={view} period={period} version={version} viewPicker={viewPicker} />;
}

/** Situation d'un tiers d'après le solde de son compte (411 débiteur : le client doit ; 401 créditeur : on doit au fournisseur). */
function situation(kind: PartyKind, closing: number): [string, 'ok' | 'warn' | 'crit' | undefined] {
  if (!closing) return ['Soldé', 'ok'];
  if (kind === 'all') return closing > 0 ? ['Nous doit', 'warn'] : ['Nous lui devons', 'warn'];
  if (kind === 'customer') return closing > 0 ? ['À recevoir', 'warn'] : ['Avance du client', undefined];
  return closing < 0 ? ['À payer', 'warn'] : ['Avance au fournisseur', undefined];
}

/**
 * Grand livre auxiliaire : un tableau de l'état de chaque client (ou fournisseur) sur la période,
 * puis le détail des écritures du tiers choisi, ou de tous les tiers pour l'impression.
 */
function PartyLedger({ kind, period, version, viewPicker }: { kind: PartyKind; period: any; version: number; viewPicker: React.ReactNode }) {
  const [party, setParty] = useState('');
  const [detail, setDetail] = useState(false);
  const [onlyOpen, setOnlyOpen] = useState(false);
  const { data, error } = useLatest<any>(`/company/accounting/third-party-ledger?kind=${kind}&from=${period.from}&to=${period.to}`, [version]);
  const who = kind === 'all' ? 'tiers' : kind === 'customer' ? 'client' : 'fournisseur';
  const whos = kind === 'all' ? 'tiers' : `${who}s`;
  const Who = kind === 'all' ? 'Tiers' : kind === 'customer' ? 'Client' : 'Fournisseur';
  const title = kind === 'all' ? 'Grand livre des tiers' : kind === 'customer' ? 'Grand livre des clients' : 'Grand livre des fournisseurs';
  const key = (p: any) => p.id ?? 'none';
  const parties = (data?.parties ?? []).filter((p: any) => !onlyOpen || p.closing);
  const selected = party && data?.parties.find((p: any) => key(p) === party);
  const shown = selected ? [selected] : detail ? parties : [];
  const tools = <>
    {viewPicker}
    <label className="field" style={{ minWidth: 280 }}>{Who}
      <select className="input" value={party} onChange={(e) => setParty(e.target.value)}>
        <option value="">Tous les {whos}</option>
        {data?.parties.map((p: any) => <option key={key(p)} value={key(p)}>{p.code ? `${p.code} · ` : ''}{p.name}</option>)}</select></label>
    {!party && <>
      <label className="row small" style={{ gap: 6, paddingBottom: 8 }}><input type="checkbox" checked={onlyOpen} onChange={(e) => setOnlyOpen(e.target.checked)} />Soldes non nuls seulement</label>
      <label className="row small" style={{ gap: 6, paddingBottom: 8 }}><input type="checkbox" checked={detail} onChange={(e) => setDetail(e.target.checked)} />Détail des écritures</label></>}
  </>;
  return (
    <Report title={title} period={`${selected ? `${selected.code ? `${selected.code} — ` : ''}${selected.name} · ` : ''}${between(period)}`} tools={tools}>
      <Alert>{error}</Alert>
      {data && !selected && <div className="card">
        <header><h2 style={{ fontSize: 15 }}>État des {whos} <span className="muted small">· {kind === 'all' ? 'tous leurs comptes de tiers (classe 4)' : `compte ${data.account.code} et sous-comptes`}</span></h2></header>
        <div className="table-wrap"><table>
          <thead><tr><th>{Who}</th><th className="n">Solde d'ouverture</th><th className="n">Débit</th><th className="n">Crédit</th><th className="n">Solde</th><th>Situation</th></tr></thead>
          <tbody>
            {parties.map((p: any) => {
              const [label, tone] = situation(kind, p.closing);
              return (
                <tr key={key(p)} style={{ cursor: 'pointer' }} onClick={() => setParty(key(p))} title="Voir le détail des écritures">
                  <td><b>{p.name}</b>{p.code && <div className="small muted">{p.code}</div>}</td>
                  <td className="n" style={{ whiteSpace: 'nowrap' }}>{money(p.opening)}</td><td className="n" style={{ whiteSpace: 'nowrap' }}>{num(p.totalDebit)}</td><td className="n" style={{ whiteSpace: 'nowrap' }}>{num(p.totalCredit)}</td>
                  <td className="n" style={{ whiteSpace: 'nowrap' }}><b>{money(Math.abs(p.closing))}</b></td><td><Pill tone={tone}>{label}</Pill></td></tr>);
            })}
            {!parties.length && <tr><td colSpan={6} className="muted" style={{ textAlign: 'center', padding: 24 }}>Aucun {who} avec un mouvement ou un solde sur cette période.</td></tr>}
          </tbody>
          {parties.length > 0 && <tfoot><tr><td><b>Total · {parties.length} {kind === 'all' ? 'tiers' : `${who}(s)`}</b></td>
            {(['opening', 'totalDebit', 'totalCredit'] as const).map((k) => <td key={k} className="n" style={{ whiteSpace: 'nowrap' }}><b>{money(parties.reduce((s: number, p: any) => s + p[k], 0))}</b></td>)}
            <td className="n" style={{ whiteSpace: 'nowrap' }}><b>{money(Math.abs(parties.reduce((s: number, p: any) => s + p.closing, 0)))}</b></td>
            <td><Pill tone={situation(kind, parties.reduce((s: number, p: any) => s + p.closing, 0))[1]}>{situation(kind, parties.reduce((s: number, p: any) => s + p.closing, 0))[0]}</Pill></td></tr></tfoot>}
        </table></div>
      </div>}
      {selected && <div className="row no-print"><button className="btn sm" onClick={() => setParty('')}>← Tous les {whos}</button>
        <span className="small">Situation : <Pill tone={situation(kind, selected.closing)[1]}>{situation(kind, selected.closing)[0]}</Pill> <b>{money(Math.abs(selected.closing))}</b></span></div>}
      {shown.map((p: any) => (
        <div key={key(p)} className="card gl-account">
          {!selected && <header style={{ marginBottom: 6 }}><h2 style={{ fontSize: 15 }}>{p.code && <code className="k">{p.code}</code>} {p.name}</h2></header>}
          <LedgerTable account={p} showAccount={(code) => code !== data.account.code} />
        </div>))}
    </Report>
  );
}

function AccountLedger({ period, accounts, version, viewPicker }: { period: any; accounts: any[]; version: number; viewPicker: React.ReactNode }) {
  const [account, setAccount] = useState('411000');
  const all = account === '*';
  const { data, error } = useLatest<any>(all ? null : /^\d{2,}$/.test(account) ? `/company/accounting/ledger?account=${account}&from=${period.from}&to=${period.to}` : null, [version]);
  const { data: gl, error: glError } = useLatest<any>(all ? `/company/accounting/general-ledger?from=${period.from}&to=${period.to}` : null, [version]);
  const tools = (<>{viewPicker}
    <label className="field" style={{ minWidth: 320 }}>Compte
      <select className="input" value={account} onChange={(e) => setAccount(e.target.value)}>
        <option value="*">Tous les comptes (grand livre complet)</option>
        {accounts.filter((a) => a.used || a.code === account).map((a) => <option key={a.code} value={a.code}>{a.code} — {a.name}</option>)}
      </select></label></>
  );
  return (
    <Report title="Grand livre" period={all ? between(period) : `${data ? `${data.account.code} — ${data.account.name} · ` : ''}${between(period)}`} tools={tools}>
      <p className="small muted no-print" style={{ margin: 0 }}>Un compte inclut ses sous-comptes (ex. 571000 regroupe toutes les caisses : 571100, 571200…).</p>
      <Alert>{error || glError}</Alert>
      {!all && data && <div className="card"><LedgerTable account={data} showAccount={(code) => code !== data.account.code} /></div>}
      {all && gl && <>
        {gl.accounts.map((a: any) => (
          <div key={a.code} className="card gl-account">
            <header style={{ marginBottom: 6 }}><h2 style={{ fontSize: 15 }}><code className="k">{a.code}</code> {a.name}</h2></header>
            <LedgerTable account={a} />
          </div>))}
        {!gl.accounts.length && <div className="card muted" style={{ textAlign: 'center' }}>Aucun mouvement sur cette période.</div>}
        {gl.accounts.length > 0 && <div className="card"><div className="row" style={{ justifyContent: 'space-between' }}><b>Total général · {gl.accounts.length} compte(s)</b>
          <span>Débit <b>{money(gl.totalDebit)}</b> · Crédit <b>{money(gl.totalCredit)}</b></span></div></div>}
      </>}
    </Report>
  );
}

/** Mouvements d'un compte avec solde progressif, encadrés par les soldes d'ouverture et de clôture. */
function LedgerTable({ account: a, showAccount }: { account: any; showAccount?: (code: string) => boolean }) {
  return (
    <div className="table-wrap"><table>
      <thead><tr><th>Date</th><th>Écriture</th><th>Libellé</th><th className="n">Débit</th><th className="n">Crédit</th><th className="n">Solde</th></tr></thead>
      <tbody>
        <tr className="muted"><td colSpan={5}>Solde d'ouverture</td><td className="n" style={{ whiteSpace: 'nowrap' }}>{money(a.opening)}</td></tr>
        {a.lines.map((l: any) => (
          <tr key={l.id}><td style={{ whiteSpace: 'nowrap' }}>{date(l.date)}</td><td style={{ whiteSpace: 'nowrap' }} className="small">{l.number}{showAccount?.(l.account) && <div className="muted">{l.account}</div>}</td>
            <td className="small">{l.label}{l.contactName && <span className="muted"> · {l.contactName}</span>}</td>
            <td className="n" style={{ whiteSpace: 'nowrap' }}>{num(l.debit)}</td><td className="n" style={{ whiteSpace: 'nowrap' }}>{num(l.credit)}</td><td className="n" style={{ whiteSpace: 'nowrap' }}>{money(l.balance)}</td></tr>))}
        {!a.lines.length && <tr><td colSpan={6} className="muted" style={{ textAlign: 'center' }}>Aucun mouvement sur cette période.</td></tr>}</tbody>
      <tfoot><tr><td colSpan={3}><b>Totaux · solde de clôture {a.closing >= 0 ? 'débiteur' : 'créditeur'}</b></td><td className="n" style={{ whiteSpace: 'nowrap' }}><b>{money(a.totalDebit)}</b></td><td className="n" style={{ whiteSpace: 'nowrap' }}><b>{money(a.totalCredit)}</b></td>
        <td className="n" style={{ whiteSpace: 'nowrap' }}><b>{money(a.closing)}</b></td></tr></tfoot>
    </table></div>
  );
}

/** Les six états de balance proposés par l'onglet « Balances ». */
const BALANCES = [['4', 'Balance des comptes'], ['6', 'Balance 6 colonnes'], ['8', 'Balance 8 colonnes'], ['dev', 'Balance développée (comparée)'],
  ['tiers', 'Balance des tiers'], ['aged', 'Balance âgée']] as const;
type BalanceKind = (typeof BALANCES)[number][0];
const AGE_STEPS = [['30,45,60', '30 / 45 / 60 jours'], ['30,60,90', '30 / 60 / 90 jours'], ['30,60,90,120', '30 / 60 / 90 / 120 jours']] as const;
const td = { whiteSpace: 'nowrap' } as const;
const subtotal = { fontWeight: 600, background: 'var(--surface-2)' } as const;
const lastYear = (d: string) => `${Number(d.slice(0, 4)) - 1}${d.slice(4)}`;
const dayBefore = (d: string) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() - 1); return x.toISOString().slice(0, 10); };
const signed = (n: number | null) => (n ? `${money(Math.abs(n))} ${n > 0 ? 'D' : 'C'}` : '');

/** Fichier CSV lisible par Excel (séparateur « ; », encodage UTF-8 avec BOM). */
function downloadCsv(name: string, rows: (string | number | null | undefined)[][]) {
  const cell = (v: string | number | null | undefined) => {
    const s = v == null ? '' : typeof v === 'number' ? String(v).replace('.', ',') : v;
    return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const blob = new Blob([`﻿${rows.map((r) => r.map(cell).join(';')).join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = `${name}.csv`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function Balances({ period, version }: { period: any; version: number }) {
  const [kind, setKind] = useState<BalanceKind>('4');
  // Les six états restent visibles en permanence : un bouton par balance.
  const picker = null;
  const tabs = (
    <div className="row no-print" role="tablist" aria-label="Type de balance" style={{ gap: 6, flexWrap: 'wrap' }}>
      {BALANCES.map(([k, l]) => <button key={k} type="button" role="tab" aria-selected={kind === k} className={`btn sm${kind === k ? ' primary' : ''}`} onClick={() => setKind(k)}>{l}</button>)}
    </div>
  );
  return <>
    {tabs}
    {kind === 'tiers' ? <ThirdPartyBalance period={period} version={version} picker={picker} />
      : kind === 'aged' ? <AgedBalance period={period} version={version} picker={picker} />
      : <AccountBalance key={kind} format={kind} period={period} version={version} picker={picker} />}
  </>;
}

/**
 * Balance des comptes : 4 colonnes (mouvements, soldes), 6 colonnes (mouvements antérieurs, mouvements, soldes cumulés),
 * 8 colonnes (+ soldes de la période) ou développée (+ solde de la période comparée et écart).
 */
function AccountBalance({ format, period, version, picker }: { format: '4' | '6' | '8' | 'dev'; period: any; version: number; picker: React.ReactNode }) {
  const [range, setRange] = useState({ from: '', to: '' });
  const [byClass, setByClass] = useState(false);
  const [withClosing, setWithClosing] = useState(false);
  const [cmp, setCmp] = useState({ from: lastYear(period.from), to: lastYear(period.to) });
  const q = new URLSearchParams({ from: period.from, to: period.to, ...(range.from && { accountFrom: range.from }), ...(range.to && { accountTo: range.to }),
    ...(withClosing && { withClosing: 'true' }), ...(format === 'dev' && cmp.from && cmp.to && { compareFrom: cmp.from, compareTo: cmp.to }) });
  const { data, error } = useLatest<any>(`/company/accounting/account-balance?${q}`, [version]);
  const prior = `Mouvements au ${date(dayBefore(period.from))}`;
  const groups: { label: string; cols: [string, string]; net?: [string, string] }[] = [
    ...(format === '6' || format === '8' ? [{ label: prior, cols: ['priorDebit', 'priorCredit'] as [string, string] }] : []),
    { label: 'Mouvements', cols: ['debit', 'credit'] },
    ...(format === '8' ? [{ label: 'Soldes période', cols: ['periodDebit', 'periodCredit'] as [string, string], net: ['netPeriodDebit', 'netPeriodCredit'] as [string, string] }] : []),
    { label: format === '4' || format === 'dev' ? 'Soldes' : 'Soldes cumulés', cols: ['closingDebit', 'closingCredit'], net: ['netClosingDebit', 'netClosingCredit'] },
  ];
  const dev = format === 'dev';
  const title = BALANCES.find(([k]) => k === format)![1];
  const cells = (r: any, net = false) => groups.flatMap((g) => (net && g.net ? g.net : g.cols).map((c) => r[c]));
  const devCells = (r: any) => (dev ? [r.compare, r.closingDebit - r.closingCredit - (r.compare ?? 0)] : []);
  const width = 2 + groups.length * 2 + (dev ? 2 : 0);
  const exportCsv = () => data && downloadCsv(`${title} ${period.from} ${period.to}`, [
    ['Compte', 'Intitulé', ...groups.flatMap((g) => [`${g.label} débit`, `${g.label} crédit`]), ...(dev ? ['Solde période comparée', 'Écart'] : [])],
    ...data.accounts.map((a: any) => [a.account, a.name, ...cells(a), ...devCells(a)]),
    ['', 'Totaux comptes de bilan', ...cells(data.groups.balanceSheet, true), ...devCells(data.groups.balanceSheet)],
    ['', 'Totaux comptes de gestion', ...cells(data.groups.management, true), ...devCells(data.groups.management)],
    ['', 'Totaux de la balance', ...cells(data.totals), ...devCells(data.totals)],
  ]);
  const tools = <>
    {picker}
    <Field label="Du compte" placeholder="1" value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value.replace(/\D/g, '').slice(0, 6) })} style={{ width: 90 }} />
    <Field label="Au compte" placeholder="8" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value.replace(/\D/g, '').slice(0, 6) })} style={{ width: 90 }} />
    {dev && <>
      <Field label="Comparer du" type="date" value={cmp.from} onChange={(e) => setCmp({ ...cmp, from: e.target.value })} />
      <Field label="au" type="date" value={cmp.to} onChange={(e) => setCmp({ ...cmp, to: e.target.value })} /></>}
    <label className="row small" style={{ gap: 6, paddingBottom: 8 }}><input type="checkbox" checked={byClass} onChange={(e) => setByClass(e.target.checked)} />Totaux par classe</label>
    <label className="row small" style={{ gap: 6, paddingBottom: 8 }} title="Écriture de détermination du résultat qui solde les comptes 6, 7 et 8"><input type="checkbox" checked={withClosing} onChange={(e) => setWithClosing(e.target.checked)} />Avec l&apos;écriture de clôture</label>
    <button className="btn sm" type="button" onClick={exportCsv} disabled={!data}>Exporter (Excel)</button>
  </>;
  const row = (r: any, key: string, label: React.ReactNode, style?: React.CSSProperties, net = false) => (
    <tr key={key} style={style}>{label}
      {cells(r, net).map((v, i) => <td key={i} className="n" style={td}>{num(v)}</td>)}
      {dev && <><td className="n" style={td}>{signed(r.compare)}</td><td className="n" style={td}>{signed(round2(r.closingDebit - r.closingCredit - (r.compare ?? 0)))}</td></>}
    </tr>
  );
  const body: React.ReactNode[] = [];
  if (data) {
    for (const c of data.classes) {
      for (const a of data.accounts.filter((x: any) => x.class === c.class)) body.push(row(a, a.account, <><td><code className="k">{a.account}</code></td><td className="small">{a.name}</td></>));
      if (byClass) body.push(row(c, `c${c.class}`, <td colSpan={2}>Total classe {c.class} · {c.label}</td>, subtotal));
    }
  }
  return (
    <Report title={title} period={`${between(period)}${range.from || range.to ? ` · comptes ${range.from || '1'} à ${range.to || '9'}` : ''}${dev && cmp.from ? ` · comparée au ${date(cmp.from)} - ${date(cmp.to)}` : ''}`} wide tools={tools}>
      <Alert>{error}</Alert>
      {data && <div className="card">
        <header><h2 className="no-print">{title}</h2>{data.balanced ? <Pill tone="ok">Équilibrée</Pill> : <Pill tone="crit">Déséquilibrée</Pill>}</header>
        <div className="table-wrap"><table>
          <thead>
            <tr><th rowSpan={2}>Compte</th><th rowSpan={2}>Intitulé</th>
              {groups.map((g) => <th key={g.label} colSpan={2} style={{ textAlign: 'center' }}>{g.label}</th>)}
              {dev && <><th rowSpan={2} className="n">Solde période comparée</th><th rowSpan={2} className="n">Écart</th></>}</tr>
            <tr>{groups.flatMap((g) => [<th key={`${g.label}d`} className="n">Débit</th>, <th key={`${g.label}c`} className="n">Crédit</th>])}</tr>
          </thead>
          <tbody>
            {body}
            {!data.accounts.length && <tr><td colSpan={width} className="muted" style={{ textAlign: 'center', padding: 24 }}>Aucun mouvement sur cette période.</td></tr>}
          </tbody>
          {data.accounts.length > 0 && <tfoot>
            {row(data.groups.balanceSheet, 'bs', <td colSpan={2}><b>Totaux comptes de bilan</b></td>, undefined, true)}
            {row(data.groups.management, 'mg', <td colSpan={2}><b>Totaux comptes de gestion</b></td>, undefined, true)}
            {row(data.totals, 'all', <td colSpan={2}><b>Totaux de la balance</b></td>, { fontWeight: 700 })}
          </tfoot>}
        </table></div>
        {data.groups.management.netPeriodDebit + data.groups.management.netPeriodCredit > 0 && <p className="small muted" style={{ margin: '8px 0 0' }}>
          Résultat de la période : <b>{data.groups.management.netPeriodCredit ? 'bénéfice' : 'perte'} de {money(data.groups.management.netPeriodCredit || data.groups.management.netPeriodDebit)}</b> (solde des mouvements des comptes de gestion).</p>}
      </div>}
    </Report>
  );
}
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Balance des tiers : un solde par client, fournisseur ou autre tiers, regroupé par compte collectif. */
function ThirdPartyBalance({ period, version, picker }: { period: any; version: number; picker: React.ReactNode }) {
  const [kind, setKind] = useState<'all' | 'customer' | 'supplier'>('all');
  const [onlyOpen, setOnlyOpen] = useState(false);
  const { data, error } = useLatest<any>(`/company/accounting/third-party-balance?kind=${kind}&from=${period.from}&to=${period.to}`, [version]);
  const parties = (data?.parties ?? []).filter((p: any) => !onlyOpen || p.balance);
  const showOpening = !!data && (data.totals.openingDebit || data.totals.openingCredit);
  const cols = [...(showOpening ? ['openingDebit', 'openingCredit'] : []), 'debit', 'credit', 'closingDebit', 'closingCredit'];
  const sum = (list: any[], k: string) => round2(list.reduce((s, p) => s + p[k], 0));
  const total = parties.reduce((s: number, p: any) => s + p.balance, 0);
  const exportCsv = () => downloadCsv(`Balance des tiers ${period.from} ${period.to}`, [
    ['Compte collectif', 'Code tiers', 'Tiers', ...(showOpening ? ['Solde antérieur débit', 'Solde antérieur crédit'] : []), 'Mouvements débit', 'Mouvements crédit', 'Solde débit', 'Solde crédit'],
    ...parties.map((p: any) => [p.account, p.code, p.name, ...cols.map((c) => p[c])]),
    ['', '', 'Total général', ...cols.map((c) => sum(parties, c))],
  ]);
  const tools = <>
    {picker}
    <label className="field">Tiers
      <select className="input" value={kind} onChange={(e) => setKind(e.target.value as any)}>
        <option value="all">Tous</option><option value="customer">Clients (41)</option><option value="supplier">Fournisseurs (40)</option></select></label>
    <label className="row small" style={{ gap: 6, paddingBottom: 8 }}><input type="checkbox" checked={onlyOpen} onChange={(e) => setOnlyOpen(e.target.checked)} />Soldes non nuls seulement</label>
    <button className="btn sm" type="button" onClick={exportCsv} disabled={!data}>Exporter (Excel)</button>
  </>;
  const accounts = [...new Set(parties.map((p: any) => p.account))] as string[];
  return (
    <Report title="Balance des tiers" period={`${kind === 'customer' ? 'Clients · ' : kind === 'supplier' ? 'Fournisseurs · ' : ''}${between(period)}`} wide tools={tools}>
      <Alert>{error}</Alert>
      {data && <div className="card">
        <div className="table-wrap"><table>
          <thead>
            <tr><th rowSpan={2}>Numéro</th><th rowSpan={2}>Intitulé du tiers</th>
              {showOpening && <th colSpan={2} style={{ textAlign: 'center' }}>Soldes au {date(dayBefore(period.from))}</th>}
              <th colSpan={2} style={{ textAlign: 'center' }}>Mouvements</th><th colSpan={2} style={{ textAlign: 'center' }}>Soldes</th></tr>
            <tr>{cols.map((c, i) => <th key={c} className="n">{i % 2 ? 'Crédit' : 'Débit'}</th>)}</tr>
          </thead>
          <tbody>
            {accounts.map((acc) => {
              const list = parties.filter((p: any) => p.account === acc);
              return [
                <tr key={`h${acc}`}><td colSpan={2 + cols.length}><b><code className="k">{acc}</code> {list[0].accountName}</b></td></tr>,
                ...list.map((p: any) => (
                  <tr key={`${acc}${p.contactId}`}><td className="small" style={td}>{p.code ?? '—'}</td><td className="small">{p.name}</td>
                    {cols.map((c) => <td key={c} className="n" style={td}>{num(p[c])}</td>)}</tr>)),
                <tr key={`t${acc}`} style={subtotal}><td colSpan={2}>Total compte {acc}</td>{cols.map((c) => <td key={c} className="n" style={td}>{num(sum(list, c))}</td>)}</tr>,
              ];
            })}
            {!parties.length && <tr><td colSpan={2 + cols.length} className="muted" style={{ textAlign: 'center', padding: 24 }}>Aucun tiers mouvementé sur cette période.</td></tr>}
          </tbody>
          {parties.length > 0 && <tfoot>
            <tr><td colSpan={2}><b>Total général · {parties.length} ligne(s)</b></td>{cols.map((c) => <td key={c} className="n" style={td}><b>{money(sum(parties, c))}</b></td>)}</tr>
            <tr><td colSpan={2 + cols.length - 2}><b>Solde de la balance</b></td>
              <td className="n" style={td}><b>{total > 0 ? money(total) : ''}</b></td><td className="n" style={td}><b>{total < 0 ? money(-total) : ''}</b></td></tr>
          </tfoot>}
        </table></div>
      </div>}
    </Report>
  );
}

/**
 * Balance âgée des clients ou des fournisseurs à la date de fin : règlements imputés sur les pièces les plus anciennes,
 * reste dû classé par retard sur l'échéance. Un montant négatif est une avance ou un avoir en faveur du tiers.
 */
function AgedBalance({ period, version, picker }: { period: any; version: number; picker: React.ReactNode }) {
  const [kind, setKind] = useState<'customer' | 'supplier'>('customer');
  const [steps, setSteps] = useState<string>(AGE_STEPS[0][0]);
  const { data, error } = useLatest<any>(`/company/accounting/aged-balance?kind=${kind}&date=${period.to}&steps=${steps}`, [version]);
  const who = kind === 'customer' ? 'clients' : 'fournisseurs';
  const exportCsv = () => data && downloadCsv(`Balance agee ${who} ${period.to}`, [
    ['Compte collectif', 'Code tiers', 'Tiers', 'Solde du compte', ...data.buckets.map((b: any) => b.label)],
    ...data.parties.map((p: any) => [p.account, p.code, p.name, p.balance, ...data.buckets.map((b: any) => p.amounts[b.key])]),
    ['', '', 'Totaux', data.totals.balance, ...data.buckets.map((b: any) => data.totals.amounts[b.key])],
    ['', '', '% période', '', ...data.buckets.map((b: any) => data.totals.shares[b.key])],
  ]);
  const tools = <>
    {picker}
    <label className="field">Tiers
      <select className="input" value={kind} onChange={(e) => setKind(e.target.value as any)}><option value="customer">Clients</option><option value="supplier">Fournisseurs</option></select></label>
    <label className="field">Tranches
      <select className="input" value={steps} onChange={(e) => setSteps(e.target.value)}>{AGE_STEPS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
    <button className="btn sm" type="button" onClick={exportCsv} disabled={!data}>Exporter (Excel)</button>
  </>;
  const amt = (v: number) => (v ? (v < 0 ? `-${money(-v)}` : money(v)) : '');
  const line = (r: any, key: string, label: React.ReactNode, style?: React.CSSProperties) => (
    <tr key={key} style={style}>{label}<td className="n" style={td}>{amt(r.balance)}</td>{data.buckets.map((b: any) => <td key={b.key} className="n" style={td}>{amt(r.amounts[b.key])}</td>)}</tr>
  );
  return (
    <Report title={`Balance âgée des ${who}`} period={`au ${date(period.to)} · d'après la date d'échéance`} wide tools={tools}>
      <p className="small muted no-print" style={{ margin: 0 }}>Les règlements soldent d&apos;abord les factures les plus anciennes ; le reste dû est classé selon son retard sur l&apos;échéance (date de l&apos;écriture à défaut). Montants positifs : {kind === 'customer' ? 'ce que le client doit' : 'ce qui est dû au fournisseur'} ; négatifs : avance ou avoir en sa faveur.</p>
      <Alert>{error}</Alert>
      {data && <div className="card">
        <div className="table-wrap"><table>
          <thead><tr><th>Numéro</th><th>Intitulé du tiers</th><th className="n">Solde du compte</th>{data.buckets.map((b: any) => <th key={b.key} className="n">{b.label}</th>)}</tr></thead>
          <tbody>
            {data.accounts.map((acc: any) => [
              <tr key={`h${acc.account}`}><td colSpan={3 + data.buckets.length}><b><code className="k">{acc.account}</code> {acc.name}</b></td></tr>,
              ...data.parties.filter((p: any) => p.account === acc.account).map((p: any) => line(p, `${acc.account}${p.contactId}`, <><td className="small" style={td}>{p.code ?? '—'}</td><td className="small">{p.name}</td></>)),
              line(acc, `t${acc.account}`, <td colSpan={2}>Total compte {acc.account}</td>, subtotal),
            ])}
            {!data.parties.length && <tr><td colSpan={3 + data.buckets.length} className="muted" style={{ textAlign: 'center', padding: 24 }}>Aucun solde {kind === 'customer' ? 'client' : 'fournisseur'} à cette date.</td></tr>}
          </tbody>
          {data.parties.length > 0 && <tfoot>
            {line(data.totals, 'tot', <td colSpan={2}><b>Totaux</b></td>, { fontWeight: 700 })}
            <tr><td colSpan={3}><b>% période</b></td>{data.buckets.map((b: any) => <td key={b.key} className="n" style={td}>{data.totals.shares[b.key] ? `${data.totals.shares[b.key].toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} %` : ''}</td>)}</tr>
          </tfoot>}
        </table></div>
      </div>}
    </Report>
  );
}

function Vat({ version }: { version: number }) {
  const [month, setMonth] = useState(today().slice(0, 7));
  const [y, m] = month.split('-').map(Number);
  const { data } = useLatest<any>(month ? `/company/accounting/vat?from=${month}-01&to=${new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)}` : null, [version]);
  const label = month ? new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : '';
  return (
    <Report title="Déclaration de TVA" period={`mois de ${label}`} tools={<Field label="Mois" type="month" value={month} onChange={(e) => setMonth(e.target.value)} />}>
    <div className="card">
      {data && <>
        <div className="kpis">
          <div className="card kpi"><div className="l">Chiffre d'affaires HT</div><div className="v">{money(data.revenueHt)}</div></div>
          <div className="card kpi"><div className="l">TVA facturée (443100)</div><div className="v">{money(data.collected)}</div>
            <div className="small muted">{data.collectedByRate.map((r: any) => `${r.rate} % : ${money(r.amount)}`).join(' · ')}</div></div>
          <div className="card kpi"><div className="l">TVA récupérable (445…)</div><div className="v">{money(data.deductible)}</div></div>
          <div className="card kpi"><div className="l">{data.credit ? 'Crédit de TVA' : 'TVA à payer'}</div><div className="v" style={{ color: data.due ? 'var(--crit)' : 'var(--ok)' }}>{money(data.due || data.credit)}</div></div>
        </div>
        <table className="vat" style={{ marginTop: 12 }}><tbody>
          {data.collectedByRate.map((r: any) => <tr key={r.rate}><td>TVA facturée à {r.rate} %</td><td className="n">{money(r.amount)}</td></tr>)}
          <tr><td><b>Total TVA facturée</b> (443100)</td><td className="n"><b>{money(data.collected)}</b></td></tr>
          <tr><td>Moins : TVA récupérable (445…)</td><td className="n">− {money(data.deductible)}</td></tr>
          <tr><td><b>{data.credit ? 'Crédit de TVA à reporter' : 'TVA nette à payer'}</b></td><td className="n"><b>{money(data.due || data.credit)}</b></td></tr>
        </tbody></table>
        <p className="small muted" style={{ marginBottom: 0 }}>Montants issus des écritures validées du mois. À reporter sur la déclaration mensuelle de la DGI (e-impôts) ; un crédit de TVA se reporte sur le mois suivant.</p>
      </>}
    </div>
    </Report>
  );
}

function IncomeStatement({ period, version }: { period: any; version: number }) {
  const { data } = useLatest<any>(`/company/accounting/income-statement?from=${period.from}&to=${period.to}`, [version]);
  if (!data) return null;
  const block = (kind: string, title: string, total: number) => (
    <div className="card" style={{ flex: 1, minWidth: 300 }}>
      <header><h2>{title}</h2><b>{money(total)}</b></header>
      <table><tbody>{data.lines.filter((l: any) => l.kind === kind).map((l: any) => <tr key={l.code}><td><code className="k">{l.code}</code></td><td>{l.label}</td><td className="n">{money(l.amount)}</td></tr>)}</tbody></table>
    </div>
  );
  return <Report title="Compte de résultat" period={between(period)}>
    <div className="row report-cols" style={{ alignItems: 'stretch' }}>{block('income', 'Produits', data.income)}{block('charge', 'Charges', data.charges)}</div>
    <div className="card"><header><h2>Résultat de la période</h2><b style={{ fontSize: 22, color: data.result >= 0 ? 'var(--ok)' : 'var(--crit)' }}>{data.result >= 0 ? 'Bénéfice' : 'Perte'} : {money(Math.abs(data.result))}</b></header>
      <p className="small muted" style={{ margin: 0 }}>Résultat avant écritures d'inventaire (stocks, amortissements, provisions) et impôt sur les bénéfices.</p></div>
  </Report>;
}

function Chart({ accounts, changed }: { accounts: any[]; changed: () => void }) {
  const { can, ctx } = useSession();
  const [q, setQ] = useState('');
  const [form, setForm] = useState({ code: '', name: '' });
  const { busy, error, run } = useAction();
  const shown = accounts.filter((a) => !q || a.code.startsWith(q) || a.name.toLowerCase().includes(q.toLowerCase()));
  return (
    <Report title="Plan comptable" period={`SYSCOHADA révisé${q ? ` · « ${q} »` : ''} · ${shown.length} compte(s)`}>
    <div className="card">
      {can('accounting.admin') && !ctx?.readOnly && (
        <form className="row no-print" style={{ marginBottom: 12 }} onSubmit={(e) => { e.preventDefault(); run(async () => { await api('/company/accounting/accounts', { body: form }); setForm({ code: '', name: '' }); changed(); }); }}>
          <div style={{ width: 140 }}><Field label="Nouveau sous-compte" required inputMode="numeric" pattern="[1-9][0-9]{5}" maxLength={6} title="6 chiffres, ex. 601100" placeholder="Ex. 601100" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} /></div>
          <div style={{ flex: 1, minWidth: 220 }}><Field label="Intitulé" required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
          <button className="btn" disabled={busy} style={{ alignSelf: 'flex-end' }}>Ajouter</button>
        </form>
      )}
      <Alert>{error}</Alert>
      <div className="no-print"><Field label="Rechercher" type="search" placeholder="Numéro ou intitulé" value={q} onChange={(e) => setQ(e.target.value)} /></div>
      <div className="table-wrap" style={{ marginTop: 12 }}><table>
        <thead><tr><th>Compte</th><th>Intitulé</th><th>Classe</th><th></th></tr></thead>
        <tbody>{shown.map((a) => (
          <tr key={a.code}><td><code className="k">{a.code}</code></td><td style={{ paddingLeft: 12 + (a.code.length - 3) * 14 }}>{a.name}</td>
            <td className="small muted">{['', 'Ressources durables', 'Actif immobilisé', 'Stocks', 'Tiers', 'Trésorerie', 'Charges', 'Produits', 'Autres charges et produits'][Number(a.code[0])]}</td>
            <td>{a.used && <Pill tone="ok">Mouvementé</Pill>}{!a.isSystem && <> <Pill>Ajouté</Pill></>}</td></tr>))}</tbody>
      </table></div>
    </div>
    </Report>
  );
}

/** Bilan à une date : actif (brut, amortissements, net) et passif, avec le détail des comptes de chaque rubrique. */
function BalanceSheet({ version }: { version: number }) {
  const [date, setDate] = useState(today());
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState(false);
  const { data } = useLatest<any>(`/company/accounting/balance-sheet?date=${date}`, [version]);
  const side = (title: string, sections: any[], total: number, isAssets: boolean) => (
    <div className="card" style={{ flex: 1, minWidth: 340 }}>
      <header><h2>{title}</h2><b>{money(total)}</b></header>
      <table className="vat" style={{ width: '100%' }}>
        {isAssets && <thead><tr><th></th><th className="n">Brut</th><th className="n">Amort./dépréc.</th><th className="n">Net</th></tr></thead>}
        {sections.map((s: any) => (
          <tbody key={s.section}>
            <tr><td colSpan={isAssets ? 3 : 1}><b>{s.section}</b></td><td className="n"><b>{money(s.total)}</b></td></tr>
            {s.rows.filter((r: any) => r.net || r.gross).map((r: any) => [
              <tr key={r.key} style={{ cursor: r.accounts?.length ? 'pointer' : undefined }} onClick={() => setOpen(open === r.key ? null : r.key)}>
                <td style={{ paddingLeft: 18 }}>{r.label}{r.accounts?.length ? <span className="muted small no-print"> {detail || open === r.key ? '▾' : '▸'}</span> : null}</td>
                {isAssets && <><td className="n">{r.gross !== undefined ? money(r.gross) : ''}</td><td className="n">{r.depreciation ? money(r.depreciation) : ''}</td></>}
                <td className="n" style={{ color: r.net < 0 ? 'var(--crit)' : undefined }}>{money(r.net)}</td></tr>,
              ...(detail || open === r.key ? r.accounts.map((a: any) => <tr key={`${r.key}-${a.code}`} className="small muted"><td style={{ paddingLeft: 32 }}><code className="k">{a.code}</code> {a.name}</td>{isAssets && <><td></td><td></td></>}<td className="n">{money(a.amount)}</td></tr>) : []),
            ])}
          </tbody>
        ))}
      </table>
    </div>
  );
  return (
    <Report title="Bilan" period={`arrêté au ${fmtDate(date)}`} wide tools={<>
      <Field label="Bilan arrêté au" type="date" max={today()} value={date} onChange={(e) => setDate(e.target.value)} />
      <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={detail} onChange={(e) => setDetail(e.target.checked)} /> Détail des comptes</label>
      {data && (data.balanced ? <Pill tone="ok">Actif = passif</Pill> : <Pill tone="crit">Bilan déséquilibré</Pill>)}</>}>
      {data && <div className="row report-cols" style={{ alignItems: 'flex-start' }}>{side('Actif', data.assets, data.totalAssets, true)}{side('Passif', data.liabilities, data.totalLiabilities, false)}</div>}
      <p className="small muted" style={{ margin: 0 }}>Présentation simplifiée du système normal SYSCOHADA révisé. Les comptes de tiers et de trésorerie figurent à l'actif ou au passif selon le sens de leur solde. Les états officiels (DSF) restent établis par votre expert-comptable.</p>
    </Report>
  );
}

/** Soldes significatifs de gestion SYSCOHADA. */
function ManagementBalances({ period, version }: { period: any; version: number }) {
  const { data } = useLatest<any>(`/company/accounting/management-balances?from=${period.from}&to=${period.to}`, [version]);
  if (!data) return null;
  const strong = ['revenue', 'addedValue', 'ebitda', 'operatingResult', 'netResult'];
  return (
    <Report title="Soldes significatifs de gestion" period={between(data)}>
    <div className="card">
      <header className="no-print"><h2>Soldes significatifs de gestion</h2><span className="small muted">du {date(data.from)} au {date(data.to)}</span></header>
      <table className="vat" style={{ width: '100%' }}><tbody>
        {data.lines.map((l: any) => (
          <tr key={l.key}><td>{strong.includes(l.key) ? <b>{l.label}</b> : l.label}
            {l.plus || l.minus ? <div className="small muted">{[l.plus ? `produits ${money(l.plus)}` : '', l.minus ? `charges ${money(l.minus)}` : ''].filter(Boolean).join(' · ')}</div> : null}</td>
            <td className="n" style={{ color: l.value < 0 ? 'var(--crit)' : undefined, fontWeight: strong.includes(l.key) ? 700 : 400 }}>{money(l.value)}</td></tr>))}
      </tbody></table>
      <p className="small muted" style={{ marginBottom: 0 }}>Marge commerciale = ventes de marchandises − achats de marchandises ± variation de stock. Valeur ajoutée = chiffre d'affaires et autres produits − consommations (60 à 65). EBE = valeur ajoutée − charges de personnel.</p>
    </div>
    </Report>
  );
}

/** Tableau des flux de trésorerie (SYSCOHADA révisé, méthode indirecte) : exercice N et même période N−1. */
function CashFlow({ period, version }: { period: any; version: number }) {
  const { data, error } = useLatest<any>(`/company/accounting/cash-flow?from=${period.from}&to=${period.to}`, [version]);
  if (error) return <Alert>{error}</Alert>;
  if (!data) return null;
  return (
    <Report title="Tableau des flux de trésorerie" period={between(data.current)}>
      <div className="card">
        <header className="no-print"><h2>Tableau des flux de trésorerie</h2><span className="small muted">du {date(data.current.from)} au {date(data.current.to)} · méthode indirecte SYSCOHADA révisé</span></header>
        <CashFlowTable data={data} />
        <p className="small muted" style={{ marginBottom: 0 }}>
          Calculé à partir des écritures validées de la période, hors à-nouveaux et écriture de clôture. Trésorerie = comptes de classe 5 (banques, caisses, monnaie électronique, découverts).
          CAFG = résultat net + dotations − reprises, hors résultats de cession. Les apports en nature et les acquisitions financées par crédit-bail ne sont pas retraités : à revoir avec votre expert-comptable pour la DSF.
        </p>
      </div>
    </Report>
  );
}

/** Tableau des flux (N et N−1) avec le contrôle de concordance de la trésorerie : onglet Flux et liasse fiscale. */
function CashFlowTable({ data }: { data: any }) {
  const { current: n, previous: p } = data;
  const line = (key: string) => data.lines.find((l: any) => l.key === key);
  const cell = (x: number, strong?: boolean) => <td className="n" style={{ whiteSpace: 'nowrap', fontWeight: strong ? 700 : 400, color: x < 0 ? 'var(--crit)' : undefined }}>{x ? money(x) : '—'}</td>;
  const row = (ref: string, label: React.ReactNode, a: number, b: number, strong?: boolean) => (
    <tr key={ref} className={strong ? 'cf-total' : undefined}><td className="small muted" style={{ width: 36 }}>{ref}</td><td>{strong ? <b>{label}</b> : label}</td>{cell(a, strong)}{cell(b, strong)}</tr>);
  const flows = (keys: string[]) => keys.map((k) => row(k, <>{line(k).label}{k === 'FA' && <div className="small muted">dont résultat net {money(n.result)}{p.result ? ` (N−1 : ${money(p.result)})` : ''}</div>}</>, n.values[k], p.values[k]));
  const head = (label: string) => <tr className="cf-head"><td /><td colSpan={3}>{label}</td></tr>;
  const year = (d: string) => `${date(d)}`;
  return (
    <>
        <div className="table-wrap"><table className="cash-flow">
        <thead><tr><th>Réf.</th><th>Libellé</th><th className="n">Exercice N<div className="small muted">{year(n.from)} – {year(n.to)}</div></th><th className="n">Exercice N−1<div className="small muted">{year(p.from)} – {year(p.to)}</div></th></tr></thead>
        <tbody>
          {row('ZA', `Trésorerie nette au ${date(n.from)} (trésorerie actif N − trésorerie passif N)`, n.ZA, p.ZA, true)}
          {head("Flux de trésorerie provenant des activités opérationnelles")}
          {flows(['FA', 'FB', 'FC', 'FD', 'FE'])}
          {row('', <span className="small muted">Variation du BFR lié aux activités opérationnelles (FB + FC + FD + FE)</span>, n.workingCapital, p.workingCapital)}
          {row('ZB', 'Flux de trésorerie provenant des activités opérationnelles (somme FA à FE)', n.ZB, p.ZB, true)}
          {head("Flux de trésorerie provenant des activités d’investissement")}
          {flows(['FF', 'FG', 'FH', 'FI', 'FJ'])}
          {row('ZC', 'Flux de trésorerie provenant des activités d’investissement (somme FF à FJ)', n.ZC, p.ZC, true)}
          {head('Flux de trésorerie provenant du financement par les capitaux propres')}
          {flows(['FK', 'FL', 'FM', 'FN'])}
          {row('ZD', 'Flux de trésorerie provenant des capitaux propres (somme FK à FN)', n.ZD, p.ZD, true)}
          {head('Trésorerie provenant du financement par les capitaux étrangers')}
          {flows(['FO', 'FP', 'FQ'])}
          {row('ZE', 'Flux de trésorerie provenant des capitaux étrangers (somme FO à FQ)', n.ZE, p.ZE, true)}
          {row('ZF', 'Flux de trésorerie provenant des activités de financement (D + E)', n.ZF, p.ZF, true)}
          {row('ZG', 'Variation de la trésorerie nette de la période (B + C + F)', n.ZG, p.ZG, true)}
          {row('ZH', `Trésorerie nette au ${date(n.to)} (G + A)`, n.ZH, p.ZH, true)}
        </tbody>
      </table></div>
      <p className="small" style={{ marginBottom: 0 }}>
        Contrôle : trésorerie au bilan au {date(n.to)} {money(n.closingTreasury)} {n.balanced ? <Pill tone="ok">concordant</Pill> : <Pill tone="crit">écart {money(n.closingTreasury - n.ZH)}</Pill>}
      </p>
    </>
  );
}

/** Clôture d'exercice : liste de contrôle, puis détermination du résultat et verrouillage. */
function Closing({ version, changed }: { version: number; changed: () => void }) {
  const { can, ctx } = useSession();
  const { data: years } = useLatest<any[]>('/company/accounting/fiscal-years', [version]);
  const [year, setYear] = useState<number | null>(null);
  const [ack, setAck] = useState(false);
  const { busy, error, run } = useAction();
  const selected = year ?? years?.find((y) => !y.closed && y.year < Number(today().slice(0, 4)))?.year ?? years?.[0]?.year ?? null;
  const { data: c } = useLatest<any>(selected ? `/company/accounting/fiscal-years/${selected}/checklist` : null, [version, selected]);
  return (
    <div style={{ display: 'grid', gap: 18 }}>
    <Suspense version={version} changed={changed} />
    <div className="row" style={{ alignItems: 'flex-start' }}>
      <div className="card" style={{ minWidth: 220 }}><header><h2>Exercices</h2></header>
        <div style={{ display: 'grid', gap: 6 }}>{years?.map((y) => (
          <button key={y.year} className={`btn sm${y.year === selected ? ' primary' : ''}`} style={{ justifyContent: 'space-between' }} onClick={() => { setYear(y.year); setAck(false); }}>
            {y.year} {y.closed ? <Pill tone="ok">Clôturé</Pill> : <Pill tone="warn">Ouvert</Pill>}</button>))}</div></div>
      {c && (
        <div className="card" style={{ flex: 1, minWidth: 320, display: 'grid', gap: 12 }}>
          <header><h2>Exercice {c.year}</h2><span className="small muted">du 01/01/{c.year} au 31/12/{c.year}</span></header>
          {c.closed ? <>
            <Alert kind="ok">Exercice clôturé le {date(c.closed.closedAt)} — {c.closed.result >= 0 ? 'bénéfice' : 'perte'} de <b>{money(Math.abs(c.closed.result))}</b>, porté au compte {c.closed.result >= 0 ? '131000' : '139000'}.</Alert>
            {!ctx?.features?.includes('result_appropriation') && <p className="small muted" style={{ margin: 0 }}>Après l'assemblée qui approuve les comptes, passez l'affectation du résultat par une écriture d'OD (ex. 131000 vers 111000 réserve légale, 121000 report à nouveau ou 465000 dividendes).</p>}
          </> : <>
            <div className="kpis"><div className="card kpi"><div className="l">Résultat provisoire</div><div className="v" style={{ color: c.result < 0 ? 'var(--crit)' : 'var(--ok)' }}>{money(c.result)}</div></div></div>
            {c.blocking.length > 0 && <Alert>{c.blocking.map((b: string) => <div key={b}>✕ {b}</div>)}</Alert>}
            {c.warnings.length > 0 && <Alert kind="warn">{c.warnings.map((w: string) => <div key={w}>⚠ {w}</div>)}</Alert>}
            {!c.blocking.length && !c.warnings.length && <Alert kind="ok">Tous les contrôles sont satisfaits.</Alert>}
            <Alert>{error}</Alert>
            {can('accounting.close') && !ctx?.readOnly && !c.blocking.length && <>
              {c.warnings.length > 0 && <label className="row small"><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> J'ai pris connaissance des points ci-dessus et je clôture malgré tout.</label>}
              <div><button className="btn primary" disabled={busy || (c.warnings.length > 0 && !ack)} onClick={() => {
                if (window.confirm(`Clôturer l'exercice ${c.year} ? Le résultat sera porté au bilan et plus aucune écriture ne pourra être passée sur cet exercice. Cette opération est définitive.`)) {
                  run(async () => { await api(`/company/accounting/fiscal-years/${c.year}/close`, { body: { acknowledgeWarnings: ack } }); changed(); });
                }
              }}>Clôturer l'exercice {c.year}</button></div>
            </>}
            <p className="small muted" style={{ margin: 0 }}>La clôture solde les comptes de charges et de produits (classes 6, 7 et 8) dans le résultat (131000 ou 139000), puis verrouille l'exercice. La comptabilité étant continue, les soldes de clôture deviennent les soldes d'ouverture de l'exercice suivant.</p>
          </>}
        </div>
      )}
    </div>
    {c && !c.closed && c.year < Number(today().slice(0, 4)) && ctx?.features?.includes('income_tax') && <IncomeTax key={c.year} year={c.year} canEdit={can('accounting.close') && !ctx?.readOnly} changed={changed} />}
    {c?.closed && ctx?.features?.includes('result_appropriation') && <Appropriation key={c.year} year={c.year} canEdit={can('accounting.close') && !ctx?.readOnly} changed={changed} />}
    </div>
  );
}

const SUSPENSE_ORIGINS: Record<string, string> = {
  stock_opening: 'Stocks initiaux', treasury_opening: "Soldes d'ouverture des caisses et banques", manual: 'Déjà reclassé (écritures d’OD)',
};

/** Compte d'attente 471000 : son origine et son reclassement vers le compte qui correspond aux fonds de départ. */
function Suspense({ version, changed }: { version: number; changed: () => void }) {
  const { can, ctx } = useSession();
  const { data: s } = useLatest<any>('/company/accounting/suspense', [version]);
  const [form, setForm] = useState({ counterpart: '121000', amount: '', date: today() });
  const { busy, error, run } = useAction();
  if (!s || !s.balance) return null;
  const total = Math.abs(s.balance);
  const amount = form.amount === '' ? total : Number(form.amount);
  return (
    <div className="card" style={{ display: 'grid', gap: 12 }}>
      <header><h2>Compte d'attente 471000 à reclasser</h2><span className="small muted">solde {s.balance < 0 ? 'créditeur' : 'débiteur'} de <b>{money(total)}</b></span></header>
      <p className="small muted" style={{ margin: 0 }}>Ce montant est la contrepartie provisoire de vos stocks et soldes de départ. Indiquez d'où viennent réellement ces fonds : Kora passe une écriture d'OD validée ({s.balance < 0 ? `débit 471000, crédit du compte choisi` : `débit du compte choisi, crédit 471000`}). Vous pouvez répartir le montant en plusieurs fois.</p>
      <div className="table-wrap"><table><thead><tr><th>Origine</th><th className="n">Écritures</th><th className="n">Montant</th></tr></thead>
        <tbody>{s.origins.map((o: any) => <tr key={o.sourceType}><td>{SUSPENSE_ORIGINS[o.sourceType] ?? o.sourceType}</td><td className="n">{o.entries}</td><td className="n">{money(-o.balance)}</td></tr>)}</tbody></table></div>
      <Alert>{error}</Alert>
      {can('accounting.validate') && !ctx?.readOnly && <form style={{ display: 'grid', gap: 10 }} onSubmit={(e) => {
        e.preventDefault();
        const name = form.counterpart;
        if (!window.confirm(`Reclasser ${money(amount)} du compte d'attente 471000 vers le compte ${name} ?\n\nUne écriture d'OD validée sera passée au ${fmtDate(form.date)}. Elle pourra être contre-passée si besoin.`)) return;
        run(async () => { await api('/company/accounting/suspense/reclassify', { body: { counterpart: form.counterpart, date: form.date, ...(form.amount !== '' ? { amount: Number(form.amount) } : {}) } }); setForm({ ...form, amount: '' }); changed(); });
      }}>
        <div className="grid2">
          <CounterpartSelect label="Vers le compte" exclude="471000" value={form.counterpart} onChange={(v) => setForm({ ...form, counterpart: v })} />
          <Field label="Montant (FCFA)" type="number" min={1} max={total} step="any" placeholder={`${total.toLocaleString('fr-FR')} (tout le solde)`} value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} />
          <Field label="Date de l'écriture" type="date" required value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
        </div>
        <div><button className="btn primary" disabled={busy || !(amount > 0 && amount <= total)}>Reclasser {money(amount)}</button></div>
      </form>}
      <p className="small muted" style={{ margin: 0 }}>En cas de doute sur l'origine des fonds, demandez à votre expert-comptable : c'est lui qui valide le bilan d'ouverture.</p>
    </div>
  );
}

/* ---------- Aide à la DSF ---------- */

const DSF_PARTS = [['id', 'Identification'], ['assets', 'Bilan actif'], ['liabilities', 'Bilan passif'], ['income', 'Compte de résultat'], ['cashflow', 'Flux de trésorerie'],
  ['fixed', 'Note 3 · Immobilisations'], ['notes', 'Notes annexes'], ['synthesis', 'Synthèse'], ['checks', 'Contrôles'], ['all', 'Liasse complète']] as const;
const SMT_PARTS = [['id', 'Identification'], ['smtSheet', 'Bilan'], ['smtIncome', 'Compte de résultat'], ['smtCash', 'Recettes et dépenses'],
  ['fixed', 'Immobilisations'], ['smtDebts', 'Créances et dettes'], ['checks', 'Contrôles'], ['all', 'États complets']] as const;
type DsfPart = (typeof DSF_PARTS)[number][0] | (typeof SMT_PARTS)[number][0];
const ACTIVITIES: Record<string, string> = { trade: 'Commerce', services: 'Services', mixed: 'Commerce et services' };
const SYNTHESIS: [string, string][] = [
  ['revenue', 'Chiffre d’affaires (XB)'], ['valueAdded', 'Valeur ajoutée (XC)'], ['ebitda', 'Excédent brut d’exploitation (XD)'], ['operatingResult', 'Résultat d’exploitation (XE)'],
  ['netResult', 'Résultat net (XI)'], ['caf', 'Capacité d’autofinancement'], ['equity', 'Capitaux propres (CP)'], ['totalAssets', 'Total du bilan (BZ)'],
  ['workingCapital', 'Fonds de roulement (DF − AZ)'], ['workingCapitalNeed', 'Besoin en fonds de roulement (BK − DP)'], ['netCash', 'Trésorerie nette (BT − DT)'],
];
const RATIOS: [string, string][] = [
  ['financialAutonomy', 'Autonomie financière (capitaux propres / total bilan)'], ['debtToEquity', 'Endettement (dettes financières / capitaux propres)'],
  ['netMargin', 'Marge nette (résultat net / chiffre d’affaires)'], ['returnOnEquity', 'Rentabilité des capitaux propres'],
  ['valueAddedRate', 'Taux de valeur ajoutée (VA / CA)'], ['staffCostShare', 'Part des charges de personnel dans la VA'],
];
/** Note annexe à saisir : affichage du contenu, et édition (textes et tableau) pour une liasse calculée en direct. */
function ManualNote({ note, year, editable, onSaved }: { note: any; year: number; editable: boolean; onSaved: () => void }) {
  const [draft, setDraft] = useState<any>(null);
  const { busy, error, run } = useAction();
  const content = note.content;
  const cols: any[] = note.columns ?? [];
  const show = (c: any, v: any) => (v === null || v === undefined || v === '' ? '' : c.type === 'number' ? money(Number(v)) : c.type === 'date' ? date(String(v)) : String(v));
  const save = () => run(async () => {
    await api(`/company/accounting/dsf/notes/${year}/${note.key}`, { method: 'PUT', body: { texts: draft.texts,
      rows: draft.rows.map((r: any) => Object.fromEntries(cols.map((c) => [c.key, r[c.key] === '' || r[c.key] === undefined ? null : c.type === 'number' ? Number(String(r[c.key]).replace(/\s/g, '').replace(',', '.')) : r[c.key]]))) } });
    setDraft(null); onSaved();
  });
  return (
    <div className="card dsf-note dsf-manual-note">
      <div className="row" style={{ alignItems: 'baseline', gap: 8 }}>
        <h3 style={{ margin: 0 }}>Note {note.key} · {note.title}</h3>
        {content && (note.filled ? <Pill tone="ok">{note.saved ? 'Complétée' : 'Proposée'}</Pill> : <Pill tone="warn">À compléter</Pill>)}
        {editable && !draft && <button type="button" className="btn sm no-print" style={{ marginLeft: 'auto' }}
          onClick={() => setDraft({ texts: { ...content.texts }, rows: content.rows.map((r: any) => ({ ...r })) })}>{note.filled || note.saved ? 'Modifier' : 'Saisir'}</button>}
      </div>
      {note.help && <p className="small muted" style={{ margin: '4px 0 8px' }}>{note.help}</p>}
      {!content && <p className="small muted">Note non saisie dans cette archive.</p>}
      {content && !draft && <>
        {(note.texts ?? []).filter((f: any) => content.texts[f.key]).map((f: any) => <div key={f.key} style={{ marginBottom: 8 }}><b className="small">{f.label}</b><div style={{ whiteSpace: 'pre-wrap' }}>{content.texts[f.key]}</div></div>)}
        {cols.length > 0 && content.rows.length > 0 && <div className="table-wrap"><table className="dsf"><thead><tr>{cols.map((c) => <th key={c.key} className={c.type === 'number' ? 'n' : undefined}>{c.label}</th>)}</tr></thead>
          <tbody>{content.rows.map((r: any, i: number) => <tr key={i}>{cols.map((c) => <td key={c.key} className={c.type === 'number' ? 'n' : undefined}>{show(c, r[c.key])}</td>)}</tr>)}</tbody></table></div>}
        {!note.filled && <p className="small muted" style={{ margin: 0 }}>Rien de saisi.</p>}
      </>}
      {draft && <div className="dsf-manual-edit">
        <Alert>{error}</Alert>
        {(note.texts ?? []).map((f: any) => <label key={f.key} className="field">{f.label}
          <textarea className="input" rows={3} value={draft.texts[f.key] ?? ''} onChange={(e) => setDraft({ ...draft, texts: { ...draft.texts, [f.key]: e.target.value } })} /></label>)}
        {cols.length > 0 && <div className="table-wrap"><table className="dsf"><thead><tr>{cols.map((c) => <th key={c.key}>{c.label}</th>)}<th /></tr></thead>
          <tbody>{draft.rows.map((r: any, i: number) => <tr key={i}>{cols.map((c) => <td key={c.key}>
            <input className="input" type={c.type === 'date' ? 'date' : 'text'} inputMode={c.type === 'number' ? 'decimal' : undefined} aria-label={c.label}
              style={{ minWidth: c.key === 'label' ? 180 : 90, textAlign: c.type === 'number' ? 'right' : undefined }} value={r[c.key] ?? ''}
              onChange={(e) => setDraft({ ...draft, rows: draft.rows.map((x: any, j: number) => (j === i ? { ...x, [c.key]: e.target.value } : x)) })} /></td>)}
            <td><button type="button" className="btn sm" aria-label="Supprimer la ligne" onClick={() => setDraft({ ...draft, rows: draft.rows.filter((_: any, j: number) => j !== i) })}>✕</button></td></tr>)}</tbody></table></div>}
        <div className="row" style={{ gap: 8, marginTop: 8 }}>
          {cols.length > 0 && <button type="button" className="btn sm" onClick={() => setDraft({ ...draft, rows: [...draft.rows, {}] })}>Ajouter une ligne</button>}
          <button type="button" className="btn sm" style={{ marginLeft: 'auto' }} disabled={busy} onClick={() => setDraft(null)}>Annuler</button>
          <button type="button" className="btn sm primary" disabled={busy} onClick={save}>Enregistrer</button>
        </div>
      </div>}
    </div>
  );
}

const pct = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${v.toLocaleString('fr-FR')} %`);

/**
 * Liasse fiscale SYSCOHADA révisé (système normal) : états, tableau des flux, notes annexes calculées, synthèse et contrôles,
 * calculés en direct ou lus dans une archive figée à la clôture. À reporter dans la DSF (e-impots) ou à remettre au cabinet.
 */
function Dsf({ version }: { version: number }) {
  const { can, ctx } = useSession();
  const thisYear = Number(today().slice(0, 4));
  const [year, setYear] = useState(thisYear - 1);
  const [part, setPart] = useState<DsfPart>('id');
  const [chosen, setChosen] = useState<'normal' | 'smt' | null>(null);
  const [source, setSource] = useState('live');
  const [showEmpty, setShowEmpty] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const { busy, error: actionError, run } = useAction();
  const { data: archives } = useLatest<any[]>('/company/accounting/dsf/archives', [version, refresh]);
  const yearArchives = (archives ?? []).filter((a) => a.year === year);
  useEffect(() => { setSource(yearArchives[0]?.id ?? 'live'); }, [year, archives?.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const { data: live, error } = useLatest<any>(source === 'live' ? `/company/accounting/dsf?year=${year}` : null, [version, source, refresh]);
  const { data: archived, error: archiveError } = useLatest<any>(source !== 'live' ? `/company/accounting/dsf/archives/${source}` : null, [source]);
  const d = source === 'live' ? live : archived?.data;
  const meta = source === 'live' ? null : archived;
  // Système : choisi, sinon le SMT si le chiffre d'affaires le permet (absent des archives antérieures : système normal).
  const system: 'normal' | 'smt' = d?.smt ? (chosen ?? (d.smt.eligibility.eligible ? 'smt' : 'normal')) : 'normal';
  const parts: readonly (readonly [DsfPart, string])[] = system === 'smt' ? SMT_PARTS : DSF_PARTS;
  const pick = (s: 'normal' | 'smt') => { setChosen(s); if (!(s === 'smt' ? SMT_PARTS : DSF_PARTS).some(([k]) => k === part)) setPart('id'); };
  const closed = d?.checks.find((c: any) => c.key === 'closed')?.ok;
  const failed = d?.checks.filter((c: any) => !c.ok && !c.warning).length ?? 0;
  const n = (v: number | undefined) => (v ? money(v) : '');
  const notes = (d?.notes ?? []).filter((x: any) => showEmpty || !x.empty);

  const smtRows = (rows: any[]) => rows.map((r: any) => ['', r.label, r.net, r.previous]);
  const exportSmt = () => d && downloadCsv(`SMT ${year}${meta ? ` v${meta.version}` : ''}`, [
    ['Bilan — actif', '', `${year}`, `${year - 1}`], ...smtRows(d.smt.assets), [],
    ['Bilan — passif', '', `${year}`, `${year - 1}`], ...smtRows(d.smt.liabilities), [],
    ['Compte de résultat', '', `${year}`, `${year - 1}`], ...smtRows(d.smt.income.lines),
    ['', 'Total des produits', d.smt.income.totalIncome.net, d.smt.income.totalIncome.previous], ['', 'Total des charges', d.smt.income.totalCharges.net, d.smt.income.totalCharges.previous],
    ['', 'RÉSULTAT DE L’EXERCICE', d.smt.income.result.net, d.smt.income.result.previous], [],
    ['Recettes et dépenses de trésorerie', '', `${year}`], ['', 'Trésorerie au 1er janvier', d.smt.cash.opening],
    ...d.smt.cash.receipts.map((r: any) => ['Recette', r.label, r.amount]), ['', 'Total des recettes', d.smt.cash.totalReceipts],
    ...d.smt.cash.payments.map((r: any) => ['Dépense', r.label, r.amount]), ['', 'Total des dépenses', d.smt.cash.totalPayments], ['', 'Trésorerie au 31 décembre', d.smt.cash.closing], [],
    ['Créances et dettes', '', `${year}`, `${year - 1}`], ...smtRows(d.smt.debts),
  ]);
  const exportCsv = () => d && downloadCsv(`Liasse ${year}${meta ? ` v${meta.version}` : ''}`, [
    ['Bilan actif', '', 'Brut', 'Amort./Dépréc.', `Net ${year}`, `Net ${year - 1}`],
    ...d.assets.map((r: any) => [r.ref, r.label, r.gross, r.depreciation, r.net, r.previous]), [],
    ['Bilan passif', '', '', '', `${year}`, `${year - 1}`],
    ...d.liabilities.map((r: any) => [r.ref, r.label, '', '', r.net, r.previous]), [],
    ['Compte de résultat', '', '', '', `${year}`, `${year - 1}`],
    ...d.income.map((r: any) => [r.ref, r.label, '', '', r.net, r.previous]), [],
    ...(d.cashFlow ? [['Tableau des flux de trésorerie', '', '', '', `${year}`, `${year - 1}`],
      ['ZA', 'Trésorerie nette d’ouverture', '', '', d.cashFlow.current.ZA, d.cashFlow.previous.ZA],
      ...d.cashFlow.lines.map((l: any) => [l.ref, l.label, '', '', d.cashFlow.current.values[l.key], d.cashFlow.previous.values[l.key]]),
      ...['ZB', 'ZC', 'ZD', 'ZE', 'ZF', 'ZG', 'ZH'].map((k) => [k, '', '', '', d.cashFlow.current[k], d.cashFlow.previous[k]]), []] : []),
    ['Note 3 — Immobilisations', '', 'Brut début', 'Augmentations', 'Diminutions', 'Brut fin', 'Amort. début', 'Dotations', 'Reprises', 'Amort. fin'],
    ...d.fixedAssets.lines.map((l: any) => ['', l.label, l.gross.opening, l.gross.increase, l.gross.decrease, l.gross.closing, l.depreciation.opening, l.depreciation.increase, l.depreciation.decrease, l.depreciation.closing]), [],
    ...(d.notes ?? []).flatMap((x: any) => x.kind === 'movement'
      ? [[`Note ${x.key} — ${x.title}`, '', 'Début', 'Augmentations', 'Diminutions', 'Fin'], ...x.lines.map((l: any) => ['', l.label, l.opening, l.increase, l.decrease, l.closing]), []]
      : [[`Note ${x.key} — ${x.title}`, '', `${year}`, `${year - 1}`, 'Variation %'], ...x.lines.map((l: any) => ['', l.label, l.current, l.previous, l.variation]), []]),
    ...(d.manualNotes ?? []).filter((m: any) => m.content && m.filled).flatMap((m: any) => [[`Note ${m.key} — ${m.title}`],
      ...(m.texts ?? []).filter((f: any) => m.content.texts[f.key]).map((f: any) => ['', f.label, m.content.texts[f.key]]),
      ...(m.columns?.length && m.content.rows.length ? [['', ...m.columns.map((c: any) => c.label)], ...m.content.rows.map((r: any) => ['', ...m.columns.map((c: any) => r[c.key] ?? '')])] : []), []]),
    ...(d.synthesis ? [['Note 34 — Fiche de synthèse', '', `${year}`, `${year - 1}`],
      ...SYNTHESIS.map(([k, l]) => ['', l, d.synthesis.current[k], d.synthesis.previous[k]]),
      ...RATIOS.map(([k, l]) => ['', `${l} (%)`, d.synthesis.current.ratios[k], d.synthesis.previous.ratios[k]]), [],
      ['Note 31 — Cinq derniers exercices', 'Exercice', 'Capital', 'Chiffre d’affaires', 'Résultat avant impôt', 'Impôt sur le résultat', 'Résultat net', 'Dividendes distribués', 'Charges de personnel', 'Effectif'],
      ...d.history.map((h: any) => ['', h.year, h.capital, h.revenue, h.resultBeforeTax, h.tax, h.netResult, h.appropriation?.dividends ?? '', h.staffCosts, h.staff])] : []),
  ]);

  const tools = <>
    <label className="field">Exercice
      <select className="input" value={year} onChange={(e) => setYear(Number(e.target.value))}>
        {Array.from({ length: 6 }, (_, i) => thisYear - i).map((y) => <option key={y} value={y}>{y}</option>)}</select></label>
    {d?.smt && <label className="field">Système
      <select className="input" value={system} onChange={(e) => pick(e.target.value as 'normal' | 'smt')}>
        <option value="normal">Normal</option><option value="smt">Minimal de trésorerie (SMT)</option></select></label>}
    <label className="field">Version
      <select className="input" value={source} onChange={(e) => setSource(e.target.value)}>
        {yearArchives.map((a) => <option key={a.id} value={a.id}>Archive v{a.version} du {date(a.generatedAt.slice(0, 10))}{a.trigger === 'closing' ? ' (clôture)' : ''}</option>)}
        <option value="live">Calcul en direct</option></select></label>
    <div className="row" role="tablist" aria-label="États de la liasse" style={{ gap: 4, flexWrap: 'wrap', paddingBottom: 2, minWidth: 0, flex: '1 1 100%', justifyContent: 'flex-start', order: 9 }}>
      {parts.map(([k, l]) => <button key={k} type="button" role="tab" aria-selected={part === k} className={`btn sm${part === k ? ' primary' : ''}`} onClick={() => setPart(k)}>
        {l}{k === 'checks' && d && (failed ? <span className="dsf-badge bad">{failed}</span> : <span className="dsf-badge">✓</span>)}</button>)}
    </div>
    <button type="button" className="btn sm" disabled={!d} onClick={system === 'smt' ? exportSmt : exportCsv}>Exporter (Excel)</button>
    {closed && can('accounting.close') && !ctx?.readOnly && <button type="button" className="btn sm" disabled={busy} title="Fige de nouveau la liasse de cet exercice clôturé (après une régularisation, par exemple)"
      onClick={() => run(async () => { const r = await api<any>(`/company/accounting/dsf/archives/${year}`, { body: {} }); setRefresh((x) => x + 1); setSource(r.id); })}>Archiver une nouvelle version</button>}
  </>;
  const title = (parts.find(([k]) => k === part) ?? parts[0])[1];

  const sheet = (rows: any[], asset: boolean) => (
    <div className="table-wrap"><table className="dsf">
      <thead><tr><th>Réf.</th><th>Rubrique</th>{asset && <><th className="n">Brut</th><th className="n">Amort. / Dépréc.</th></>}<th className="n">Net {year}</th><th className="n">Net {year - 1}</th></tr></thead>
      <tbody>{rows.map((r) => (
        <tr key={r.ref} className={r.total ? 'total' : undefined} title={r.accounts?.length ? `Comptes : ${r.accounts.join(', ')}` : undefined}>
          <td><code className="k">{r.ref}</code></td><td>{r.label}</td>
          {asset && <><td className="n">{n(r.gross)}</td><td className="n">{n(r.depreciation)}</td></>}
          <td className="n">{n(r.net)}</td><td className="n">{n(r.previous)}</td></tr>))}</tbody>
    </table></div>
  );
  const id = d?.identification;
  const section = (k: DsfPart, body: React.ReactNode) => !parts.some(([x]) => x === k) ? null : part === 'all'
    ? <section key={k} className="dsf-section"><h2>{parts.find(([x]) => x === k)![1]}</h2>{body}</section> : part === k ? <div key={k}>{body}</div> : null;
  const smtTable = (rows: any[], first: string) => <div className="table-wrap"><table className="dsf">
    <thead><tr><th>{first}</th><th className="n">{year}</th><th className="n">{year - 1}</th></tr></thead>
    <tbody>{rows.map((r: any) => <tr key={r.key ?? r.label} className={r.total ? 'total' : undefined}><td>{r.label}{r.gross !== undefined && r.gross !== 0 && <div className="small muted">brut {money(r.gross)} · amortissements {money(r.depreciation)}</div>}</td><td className="n">{money(r.net)}</td><td className="n">{money(r.previous)}</td></tr>)}</tbody></table></div>;
  const el = d?.smt?.eligibility;
  const needsUpdate = d && !d.notes;

  return (
    <Report title={`Liasse ${year} · ${title}`} period={`Exercice du 01/01/${year} au 31/12/${year} · SYSCOHADA révisé, ${system === 'smt' ? 'système minimal de trésorerie' : 'système normal'}${meta ? ` · archive v${meta.version}` : ''}`} tools={tools}>
      <Alert>{error || archiveError || actionError}</Alert>
      {meta && <Alert kind="info">Liasse figée le {date(meta.generatedAt.slice(0, 10))} à {meta.generatedAt.slice(11, 16)}{meta.trigger === 'closing' ? ' à la clôture de l’exercice' : ''}{meta.generatedBy ? ` par ${meta.generatedBy}` : ''} (version {meta.version}) : elle ne change plus, même si la comptabilité est modifiée ensuite.</Alert>}
      {source === 'live' && closed === false && <Alert kind="info">Calcul en direct depuis les écritures validées. À la clôture de l’exercice, la liasse sera figée et archivée automatiquement.</Alert>}
      {d && failed > 0 && part !== 'checks' && <Alert kind="warn">{failed} contrôle{failed > 1 ? 's' : ''} à revoir avant de déclarer : <button type="button" className="btn sm" onClick={() => setPart('checks')}>Voir les contrôles</button></Alert>}
      {d && <>
        {section('id', <div className="card"><table className="dsf-id"><tbody>
          {([['Dénomination', id.name], ['Forme juridique', id.legalForm], ['N° de compte contribuable (NCC)', id.taxId], ['RCCM', id.rccm], ['Régime d’imposition', id.taxRegime],
            ['N° employeur CNPS', id.cnpsNumber], ['Adresse', id.address], ['Téléphone', id.phone], ['E-mail', id.email], ['Activité', ACTIVITIES[id.activity] ?? id.activity],
            ['Exercice', `du ${date(id.fiscalYear.start)} au ${date(id.fiscalYear.end)} (${id.fiscalYear.months} mois)`], ['Effectif au 31/12', id.staff],
            ['Chiffre d’affaires (XB)', money(id.revenue)], ['Résultat net (XI)', money(id.result)]] as [string, any][]).map(([k, v]) => (
            <tr key={k}><th>{k}</th><td>{v === null || v === undefined || v === '' ? <span className="muted">À compléter dans les paramètres de l’entreprise</span> : v}</td></tr>))}
        </tbody></table>
          {el && <p className="small" style={{ margin: '10px 0 0' }}>{el.eligible
            ? <>Chiffre d’affaires de {money(el.revenue)} : sous le plafond du système minimal de trésorerie ({money(el.threshold)}, {el.basis}). L’entreprise peut présenter des états simplifiés (SMT).</>
            : <>Chiffre d’affaires de {money(el.revenue)} : au-dessus du plafond du système minimal de trésorerie ({money(el.threshold)}, {el.basis}). Le système normal s’applique.</>}</p>}</div>)}
        {d.smt && section('smtSheet', <div className="grid2">
          <div><h3 style={{ margin: '0 0 6px' }}>Actif</h3>{smtTable(d.smt.assets, 'Actif')}</div><div><h3 style={{ margin: '0 0 6px' }}>Passif</h3>{smtTable(d.smt.liabilities, 'Passif')}</div></div>)}
        {d.smt && section('smtIncome', <div className="table-wrap"><table className="dsf">
          <thead><tr><th>Rubrique</th><th className="n">{year}</th><th className="n">{year - 1}</th></tr></thead>
          <tbody>
            <tr className="total"><td colSpan={3}>Produits</td></tr>
            {d.smt.income.lines.filter((l: any) => l.kind === 'income').map((l: any) => <tr key={l.key}><td>{l.label}</td><td className="n">{money(l.net)}</td><td className="n">{money(l.previous)}</td></tr>)}
            <tr className="total"><td>Total des produits</td><td className="n">{money(d.smt.income.totalIncome.net)}</td><td className="n">{money(d.smt.income.totalIncome.previous)}</td></tr>
            <tr className="total"><td colSpan={3}>Charges</td></tr>
            {d.smt.income.lines.filter((l: any) => l.kind === 'charge').map((l: any) => <tr key={l.key}><td>{l.label}</td><td className="n">{money(l.net)}</td><td className="n">{money(l.previous)}</td></tr>)}
            <tr className="total"><td>Total des charges</td><td className="n">{money(d.smt.income.totalCharges.net)}</td><td className="n">{money(d.smt.income.totalCharges.previous)}</td></tr>
            <tr className="total"><td>RÉSULTAT DE L’EXERCICE (bénéfice + ou perte −)</td><td className="n">{money(d.smt.income.result.net)}</td><td className="n">{money(d.smt.income.result.previous)}</td></tr>
          </tbody></table></div>)}
        {d.smt && section('smtCash', <><div className="table-wrap"><table className="dsf">
          <thead><tr><th>Rubrique</th><th className="n">{year}</th></tr></thead>
          <tbody>
            <tr className="total"><td>Trésorerie au 1er janvier</td><td className="n">{money(d.smt.cash.opening)}</td></tr>
            {d.smt.cash.receipts.map((r: any) => <tr key={`r${r.key}`}><td>+ {r.label}</td><td className="n">{money(r.amount)}</td></tr>)}
            <tr className="total"><td>Total des recettes</td><td className="n">{money(d.smt.cash.totalReceipts)}</td></tr>
            {d.smt.cash.payments.map((r: any) => <tr key={`p${r.key}`}><td>− {r.label}</td><td className="n">{money(r.amount)}</td></tr>)}
            <tr className="total"><td>Total des dépenses</td><td className="n">{money(d.smt.cash.totalPayments)}</td></tr>
            <tr className="total"><td>Trésorerie au 31 décembre</td><td className="n">{money(d.smt.cash.closing)}</td></tr>
          </tbody></table></div>
          <p className="small" style={{ margin: '8px 0 0' }}>Contrôle : trésorerie d’ouverture + recettes − dépenses = {money(d.smt.cash.computed)} {d.smt.cash.balanced ? <Pill tone="ok">concordant</Pill> : <Pill tone="crit">écart {money(d.smt.cash.closing - d.smt.cash.computed)}</Pill>}</p>
          <p className="small muted" style={{ margin: '4px 0 0' }}>Chaque encaissement ou décaissement (caisse, banque, monnaie électronique) est rangé selon la contrepartie de son écriture ; les virements entre vos comptes de trésorerie s’annulent.</p></>)}
        {d.smt && section('smtDebts', smtTable(d.smt.debts, 'Créances et dettes'))}
        {section('assets', sheet(d.assets, true))}
        {section('liabilities', sheet(d.liabilities, false))}
        {section('income', sheet(d.income, false))}
        {section('cashflow', d.cashFlow ? <CashFlowTable data={d.cashFlow} /> : <p className="muted">Non repris dans cette archive.</p>)}
        {section('fixed', <div className="table-wrap"><table className="dsf">
          <thead><tr><th rowSpan={2}>Rubrique</th><th colSpan={4} className="c">Valeurs brutes</th><th colSpan={4} className="c">Amortissements</th><th rowSpan={2} className="n">Net fin</th></tr>
            <tr><th className="n">Début</th><th className="n">Augm.</th><th className="n">Dimin.</th><th className="n">Fin</th><th className="n">Début</th><th className="n">Dotations</th><th className="n">Reprises</th><th className="n">Fin</th></tr></thead>
          <tbody>{[...d.fixedAssets.lines, { key: 'total', label: 'TOTAL', ...d.fixedAssets.total, total: true }].map((l: any) => (
            <tr key={l.key} className={l.total ? 'total' : undefined}><td>{l.label}</td>
              {(['opening', 'increase', 'decrease', 'closing'] as const).map((k) => <td key={`g${k}`} className="n">{n(l.gross[k])}</td>)}
              {(['opening', 'increase', 'decrease', 'closing'] as const).map((k) => <td key={`d${k}`} className="n">{n(l.depreciation[k])}</td>)}
              <td className="n">{n(l.gross.closing - l.depreciation.closing)}</td></tr>))}
            {!d.fixedAssets.lines.length && <tr><td colSpan={10} className="muted" style={{ textAlign: 'center' }}>Aucune immobilisation sur l’exercice.</td></tr>}</tbody>
        </table></div>)}
        {section('notes', needsUpdate ? <p className="muted">Cette archive ne contient pas encore les notes annexes.</p> : <>
          <label className="row small no-print" style={{ gap: 6, marginBottom: 8 }}><input type="checkbox" checked={showEmpty} onChange={(e) => setShowEmpty(e.target.checked)} /> Afficher aussi les notes et les lignes sans montant</label>
          {notes.map((x: any) => <div key={x.key} className="dsf-note">
            <h3>Note {x.key} · {x.title}</h3>
            <div className="table-wrap">{x.kind === 'movement'
              ? <table className="dsf"><thead><tr><th>Rubrique</th><th className="n">Début</th><th className="n">Dotations</th><th className="n">Reprises</th><th className="n">Fin</th></tr></thead>
                <tbody>{x.lines.filter((l: any) => showEmpty || l.total || l.opening || l.increase || l.closing).map((l: any) => <tr key={l.label} className={l.total ? 'total' : undefined}><td>{l.label}</td><td className="n">{n(l.opening)}</td><td className="n">{n(l.increase)}</td><td className="n">{n(l.decrease)}</td><td className="n">{n(l.closing)}</td></tr>)}</tbody></table>
              : <table className="dsf"><thead><tr><th>Rubrique</th><th className="n">{year}</th><th className="n">{year - 1}</th><th className="n">Variation</th></tr></thead>
                <tbody>{x.lines.filter((l: any) => showEmpty || l.total || l.current || l.previous).map((l: any, i: number) => <tr key={i} className={l.total ? 'total' : undefined} title={l.accounts?.length ? `Comptes : ${l.accounts.join(', ')}` : undefined}>
                  <td>{l.label}</td><td className="n">{n(l.current)}</td><td className="n">{n(l.previous)}</td><td className="n">{l.variation === null ? '' : pct(l.variation)}</td></tr>)}</tbody></table>}</div>
          </div>)}
          {!notes.length && <p className="muted">Aucune note avec un montant sur l’exercice.</p>}
          <h3 style={{ margin: '18px 0 4px' }}>Notes à saisir</h3>
          <p className="small muted" style={{ margin: '0 0 10px' }}>Ces notes demandent des informations absentes des écritures. Certaines sont pré-remplies à partir de Kora : vérifiez-les puis enregistrez. Laissez vide une note sans objet pour votre entreprise.{meta ? '' : ' Après une modification d’un exercice clôturé, archivez une nouvelle version de la liasse.'}</p>
          {d.manualNotes.map((m: any) => <ManualNote key={m.key} note={m} year={year} editable={!meta && can('accounting.update') && !ctx?.readOnly} onSaved={() => setRefresh((x) => x + 1)} />)}
        </>)}
        {section('synthesis', needsUpdate ? <p className="muted">Cette archive ne contient pas encore la fiche de synthèse.</p> : <>
          <div className="dsf-note"><h3>Note 34 · Fiche de synthèse des principaux indicateurs</h3>
            <div className="table-wrap"><table className="dsf"><thead><tr><th>Indicateur</th><th className="n">{year}</th><th className="n">{year - 1}</th></tr></thead>
              <tbody>{SYNTHESIS.map(([k, l]) => <tr key={k}><td>{l}</td><td className="n">{money(d.synthesis.current[k])}</td><td className="n">{money(d.synthesis.previous[k])}</td></tr>)}
                {RATIOS.map(([k, l]) => <tr key={k}><td>{l}</td><td className="n">{pct(d.synthesis.current.ratios[k])}</td><td className="n">{pct(d.synthesis.previous.ratios[k])}</td></tr>)}</tbody></table></div></div>
          <div className="dsf-note"><h3>Note 31 · Résultats et autres éléments des cinq derniers exercices</h3>
            <div className="table-wrap"><table className="dsf"><thead><tr><th>Exercice</th><th className="n">Capital</th><th className="n">Chiffre d’affaires</th><th className="n">Résultat avant impôt</th><th className="n">Impôt sur le résultat</th><th className="n">Résultat net</th><th className="n">Dividendes distribués</th><th className="n">Charges de personnel</th><th className="n">Effectif</th></tr></thead>
              <tbody>{d.history.map((h: any) => <tr key={h.year}><td>{h.year}</td><td className="n">{money(h.capital)}</td><td className="n">{money(h.revenue)}</td><td className="n">{money(h.resultBeforeTax)}</td><td className="n">{money(h.tax)}</td><td className="n">{money(h.netResult)}</td><td className="n">{h.appropriation ? money(h.appropriation.dividends) : '—'}</td><td className="n">{money(h.staffCosts)}</td><td className="n">{h.staff}</td></tr>)}
                {!d.history.length && <tr><td colSpan={9} className="muted" style={{ textAlign: 'center' }}>Aucun exercice avec une activité.</td></tr>}</tbody></table></div>
            <p className="small muted">La répartition du résultat (dividendes, réserves) se décide en assemblée : elle reste à compléter.</p></div>
        </>)}
        {section('checks', <div className="card"><ul className="dsf-checks">
          {d.checks.map((c: any) => <li key={c.key} className={c.ok ? 'ok' : c.warning ? 'warn' : 'bad'}>
            <span className="dot" aria-hidden="true">{c.ok ? '✓' : c.warning ? '!' : '✕'}</span>
            <div><b>{c.label}</b>{c.detail && <div className="small muted">{c.detail}</div>}</div></li>)}
        </ul>
          <p className="small muted" style={{ margin: '10px 0 0' }}>Ces états reprennent les écritures validées de l’exercice. Les montants sont à reporter dans la DSF sur le portail de la DGI ou à remettre à votre expert-comptable, qui reste responsable de la liasse déposée.</p></div>)}
      </>}
    </Report>
  );
}
