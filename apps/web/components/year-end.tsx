'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { Alert, Field, Pill, useAction } from '@/components/ui';

type Kind = 'prepaid_expense' | 'deferred_revenue' | 'supplier_pending' | 'customer_pending' | 'accrued_expense';
const KINDS: Record<Kind, { short: string; label: string; side: 'expense' | 'revenue'; help: string; counterparts: [string, string][]; party?: 'supplier' | 'customer' }> = {
  prepaid_expense: { short: 'CCA', label: "Charge constatée d'avance", side: 'expense', counterparts: [['476000', "476 Charges constatées d'avance"]],
    help: "Charge comptabilisée cette année mais qui concerne l'exercice suivant (loyer de janvier payé en décembre, assurance annuelle à cheval…)." },
  deferred_revenue: { short: 'PCA', label: "Produit constaté d'avance", side: 'revenue', counterparts: [['477000', "477 Produits constatés d'avance"]],
    help: "Produit facturé cette année pour une prestation ou une livraison de l'exercice suivant (abonnement, acompte facturé…)." },
  supplier_pending: { short: 'FNP', label: 'Facture non parvenue', side: 'expense', party: 'supplier', counterparts: [['408000', '408 Fournisseurs, factures non parvenues']],
    help: "Achat ou service reçu avant le 31/12 dont la facture du fournisseur n'est pas encore arrivée (électricité de décembre, livraison non facturée…)." },
  customer_pending: { short: 'FAE', label: 'Facture à établir', side: 'revenue', party: 'customer', counterparts: [['418000', '418 Clients, produits à recevoir']],
    help: 'Vente livrée ou prestation réalisée avant le 31/12 que vous facturerez seulement l’an prochain.' },
  accrued_expense: { short: 'CAP', label: 'Autre charge à payer', side: 'expense',
    counterparts: [['428600', '4286 Personnel, charges à payer'], ['438600', '4386 Organismes sociaux, charges à payer'], ['448600', '4486 État, charges à payer']],
    help: "Charge de l'exercice qui sera payée plus tard sans facture : primes, congés payés acquis, charges sociales et impôts dus." },
};
const EXAMPLES: Record<Kind, string> = {
  prepaid_expense: 'Ex. Loyer de janvier payé en décembre', deferred_revenue: "Ex. Abonnement de l'an prochain facturé en décembre",
  supplier_pending: 'Ex. Électricité de décembre', customer_pending: 'Ex. Prestation de décembre à facturer', accrued_expense: 'Ex. Prime de fin d’année due au personnel',
};
const thisYear = () => Number(new Date().toISOString().slice(0, 4));
const blank = (kind: Kind = 'prepaid_expense') => ({ kind, account: '', counterpart: KINDS[kind].counterparts[0][0], contactId: '', label: '', amount: '' });

/**
 * Régularisations de fin d'exercice : on les saisit au fil de l'inventaire, puis on les passe (écriture au 31/12, extourne
 * automatique au 01/01 suivant). L'exercice ne se clôture pas tant qu'une régularisation saisie n'est pas passée.
 */
export function YearEnd({ accounts, canCreate, canPost, canCancel, canDelete, onChange }: { accounts: any[]; canCreate: boolean; canPost: boolean; canCancel: boolean; canDelete: boolean; onChange?: () => void }) {
  const [year, setYear] = useState(new Date().getMonth() >= 9 ? thisYear() : thisYear() - 1);
  const [data, setData] = useState<any>(null);
  const [form, setForm] = useState(blank());
  const [contacts, setContacts] = useState<any[]>([]);
  const [notice, setNotice] = useState('');
  const { busy, error, run, setError } = useAction();

  const load = useCallback(() => api(`/company/accounting/adjustments?year=${year}`).then(setData, (e) => setError(e.message)), [year, setError]);
  useEffect(() => { setData(null); load(); }, [load]);
  const kind = KINDS[form.kind as Kind];
  useEffect(() => {
    if (!kind.party) { setContacts([]); return; }
    api<any[]>(`/company/contacts?kind=${kind.party}`).then(setContacts, () => setContacts([]));
  }, [kind.party]);

  const options = useMemo(() => accounts.filter((a) => !a.archivedAt && a.code.startsWith(kind.side === 'expense' ? '6' : '7') && !/^(603|68|69|78|79)/.test(a.code)), [accounts, kind.side]);
  const changed = (msg: string) => { setNotice(msg); load(); onChange?.(); };
  const setKind = (k: Kind) => setForm({ ...blank(k), label: form.label, amount: form.amount });

  const add = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      await api('/company/accounting/adjustments', { body: { year, kind: form.kind, account: form.account, counterpart: form.counterpart, contactId: form.contactId || null, label: form.label, amount: form.amount } });
      setForm((f) => blank(f.kind as Kind));
      changed(`${kind.short} ajoutée en brouillon : passez-la pour créer ses écritures.`);
    });
  };
  const act = (msg: string, f: () => Promise<any>) => run(async () => { await f(); changed(msg); });
  const open = data && !data.closed;
  const totals = data ? (Object.keys(KINDS) as Kind[]).filter((k) => data.totals[k]) : [];

  return (
    <div className="year-end">
      <div className="row" style={{ alignItems: 'flex-end' }}>
        <label className="field">Exercice
          <select className="input" value={year} onChange={(e) => { setYear(Number(e.target.value)); setNotice(''); }}>
            {[thisYear() + 1, thisYear(), thisYear() - 1, thisYear() - 2, thisYear() - 3].map((y) => <option key={y} value={y}>{y}</option>)}</select></label>
        <span className="small muted" style={{ paddingBottom: 8 }}>Écritures au {date(`${year}-12-31`)}, extournées le {date(`${year + 1}-01-01`)}.</span>
        {data?.closed && <Pill tone="mute">Exercice clôturé</Pill>}
        {open && canPost && data.drafts > 0 && <button className="btn primary" style={{ marginLeft: 'auto' }} disabled={busy}
          onClick={() => act(`${data.drafts} régularisation${data.drafts > 1 ? 's' : ''} passée${data.drafts > 1 ? 's' : ''}.`, () => api('/company/accounting/adjustments/post-all', { body: { year } }))}>
          {data.drafts > 1 ? `Passer les ${data.drafts} régularisations en brouillon` : 'Passer la régularisation en brouillon'}</button>}
      </div>
      <Alert>{error}</Alert>
      {notice && <Alert kind="info">{notice}</Alert>}

      {data && (
        <div className="ye-summary">
          {totals.map((k) => <div key={k}><span className="small muted">{KINDS[k].label}</span><b>{money(data.totals[k])}</b></div>)}
          <div><span className="small muted">Effet des régularisations passées sur le résultat {year}</span>
            <b style={{ color: data.effect < 0 ? 'var(--crit)' : data.effect > 0 ? 'var(--ok)' : undefined }}>{data.effect > 0 ? '+' : ''}{money(data.effect)}</b></div>
        </div>
      )}

      {open && canCreate && (
        <form className="card ye-form" onSubmit={add}>
          <header><h2>Nouvelle régularisation {year}</h2></header>
          <fieldset disabled={busy} style={{ border: 0, padding: 0, margin: 0, display: 'grid', gap: 12, minWidth: 0 }}>
          <div className="ye-kinds" role="radiogroup" aria-label="Type de régularisation">
            {(Object.keys(KINDS) as Kind[]).map((k) => (
              <button key={k} type="button" role="radio" aria-checked={form.kind === k} className={`btn sm${form.kind === k ? ' primary' : ''}`} onClick={() => setKind(k)}>
                {KINDS[k].short} · {KINDS[k].label}</button>))}
          </div>
          <p className="small muted" style={{ margin: 0 }}>{kind.help}</p>
          <div className="grid2">
            <label className="field">Compte de {kind.side === 'expense' ? 'charge' : 'produit'}
              <select className="input" required value={form.account} onChange={(e) => setForm({ ...form, account: e.target.value })}>
                <option value="">Choisir…</option>
                {options.map((a) => <option key={a.code} value={a.code}>{a.code} · {a.name}</option>)}</select></label>
            {kind.counterparts.length > 1
              ? <label className="field">Compte de régularisation
                <select className="input" value={form.counterpart} onChange={(e) => setForm({ ...form, counterpart: e.target.value })}>
                  {kind.counterparts.map(([c, l]) => <option key={c} value={c}>{l}</option>)}</select></label>
              : <label className="field">Compte de régularisation<input className="input" readOnly value={kind.counterparts[0][1]} /></label>}
            {kind.party && <label className="field">{kind.party === 'supplier' ? 'Fournisseur' : 'Client'} (facultatif)
              <select className="input" value={form.contactId} onChange={(e) => setForm({ ...form, contactId: e.target.value })}>
                <option value="">—</option>
                {contacts.map((c) => <option key={c.id} value={c.id}>{c.code ? `${c.code} · ` : ''}{c.name}</option>)}</select></label>}
            <Field label="Libellé" required minLength={2} maxLength={200} placeholder={EXAMPLES[form.kind as Kind]}
              value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} />
            <Field label="Montant (FCFA, hors taxes)" type="number" min={1} step="1" required value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} />
          </div>
          <div className="row"><button className="btn primary" disabled={busy}>Ajouter en brouillon</button></div>
          </fieldset>
        </form>
      )}

      <div className="table-wrap"><table>
        <thead><tr><th>Type</th><th>Libellé</th><th>Comptes</th><th className="n">Montant</th><th>État</th><th /></tr></thead>
        <tbody>
          {data?.items.map((i: any) => {
            const k = KINDS[i.kind as Kind];
            return (
              <tr key={i.id}>
                <td title={k.label}><Pill tone={k.side === 'expense' ? 'warn' : 'ok'}>{k.short}</Pill></td>
                <td style={{ minWidth: 180 }}>{i.label}{i.contactName && <div className="small muted">{i.contactName}</div>}</td>
                <td className="small" style={{ whiteSpace: 'nowrap' }}>{i.account} {i.accountName && <span className="muted">{i.accountName}</span>}<div className="muted">↔ {i.counterpart}</div></td>
                <td className="n" style={{ whiteSpace: 'nowrap' }}>{money(i.amount)}</td>
                <td className="small" style={{ whiteSpace: 'nowrap' }}>{i.status === 'posted'
                  ? <><Pill tone="ok">Passée</Pill><div className="muted">{i.entryNumber} · extourne {i.reversalNumber}</div></>
                  : <Pill tone="mute">Brouillon</Pill>}</td>
                <td style={{ whiteSpace: 'nowrap', textAlign: 'right' }}>
                  {open && i.status === 'draft' && canPost && <button className="btn sm primary" disabled={busy} onClick={() => act(`${k.short} passée au 31/12/${year}, extournée au 01/01/${year + 1}.`, () => api(`/company/accounting/adjustments/${i.id}/post`, { body: {} }))}>Passer</button>}
                  {open && i.status === 'draft' && canDelete && <button className="btn sm danger" style={{ marginLeft: 6 }} disabled={busy} onClick={() => act('Régularisation supprimée.', () => api(`/company/accounting/adjustments/${i.id}`, { method: 'DELETE' }))}>Supprimer</button>}
                  {open && i.status === 'posted' && canCancel && <button className="btn sm" disabled={busy} onClick={() => {
                    if (confirm('Annuler cette régularisation ? Ses deux écritures seront contre-passées et elle redeviendra un brouillon.')) act('Régularisation annulée : elle est revenue en brouillon.', () => api(`/company/accounting/adjustments/${i.id}/cancel`, { body: {} }));
                  }}>Annuler</button>}
                </td>
              </tr>);
          })}
          {data && !data.items.length && <tr><td colSpan={6} className="muted" style={{ textAlign: 'center' }}>Aucune régularisation pour {year}.</td></tr>}
        </tbody>
      </table></div>
      <p className="small muted" style={{ margin: 0 }}>
        Chaque régularisation est passée au journal des opérations diverses le 31/12 puis extournée le 01/01 suivant, pour que la charge ou le produit
        retrouve son exercice. Montants hors taxes : la TVA suit la facture quand elle arrive. Tant qu'une régularisation reste en brouillon, l'exercice ne se clôture pas.
      </p>
    </div>
  );
}
