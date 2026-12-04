'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { Alert, Pill, useAction } from '@/components/ui';

const num = (n: number) => (n ? money(n) : '');
const key = (p: any) => p.id ?? 'none';

/**
 * Lettrage des comptes de tiers : à gauche les tiers du compte choisi et leurs lignes encore ouvertes, à droite les lignes
 * du tiers. On coche des débits et des crédits qui s'équilibrent (facture et règlements, facture et avoir) puis « Lettrer » ;
 * le lettrage automatique rapproche les montants égaux, puis les lignes restantes si elles se soldent à zéro.
 */
export function Lettering({ editable, onChange }: { editable: boolean; onChange?: () => void }) {
  const [accounts, setAccounts] = useState<any[] | null>(null);
  const [account, setAccount] = useState('');
  const [parties, setParties] = useState<any[] | null>(null);
  const [party, setParty] = useState('');
  const [lines, setLines] = useState<any[] | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState('');
  const [version, setVersion] = useState(0);
  const { busy, error, run, setError } = useAction();

  useEffect(() => {
    api('/company/accounting/lettering/accounts').then((list: any[]) => {
      setAccounts(list);
      setAccount((a) => a || (list.find((x) => x.code === '411000') ?? list.find((x) => x.open) ?? list[0])?.code || '');
    }, (e) => setError(e.message));
  }, [version, setError]);

  useEffect(() => {
    if (!account) return;
    api(`/company/accounting/lettering/parties?account=${account}`).then((list: any[]) => {
      setParties(list);
      setParty((p) => (list.some((x) => key(x) === p) ? p : list.find((x) => x.open) ? key(list.find((x) => x.open)) : list[0] ? key(list[0]) : ''));
    }, (e) => setError(e.message));
  }, [account, version, setError]);

  const loadLines = useCallback(() => {
    if (!account || !party) { setLines([]); return; }
    api(`/company/accounting/lettering/lines?${new URLSearchParams({ account, contactId: party, show: showAll ? 'all' : 'open' })}`).then(setLines, (e) => setError(e.message));
  }, [account, party, showAll, setError]);
  useEffect(() => { setPicked(new Set()); loadLines(); }, [loadLines, version]);

  const refresh = () => { setVersion((v) => v + 1); onChange?.(); };
  const sel = useMemo(() => {
    const chosen = (lines ?? []).filter((l) => picked.has(l.id));
    const debit = chosen.reduce((s, l) => s + l.debit, 0), credit = chosen.reduce((s, l) => s + l.credit, 0);
    return { count: chosen.length, debit, credit, gap: Math.round((debit - credit) * 100) / 100 };
  }, [lines, picked]);
  const toggle = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const letter = () => run(async () => {
    const g = await api('/company/accounting/lettering', { body: { lineIds: [...picked] } });
    setNotice(`Lettrage ${g.code} : ${g.lines} lignes rapprochées pour ${money(g.amount)}.`);
    refresh();
  });
  const auto = (wholeAccount: boolean) => run(async () => {
    const r = await api('/company/accounting/lettering/auto', { body: wholeAccount ? { account } : { account, contactId: party } });
    setNotice(r.letterings ? `${r.letterings} lettrage${r.letterings > 1 ? 's' : ''} automatique${r.letterings > 1 ? 's' : ''} (${r.lines} lignes).` : 'Aucune ligne à rapprocher automatiquement : lettrez à la main les règlements partiels.');
    refresh();
  });
  const unletter = (l: any) => {
    if (!confirm(`Délettrer ${l.letter} ? Toutes les lignes de ce lettrage redeviennent ouvertes.`)) return;
    run(async () => { await api(`/company/accounting/lettering/${l.letteringId}`, { method: 'DELETE' }); setNotice(`Lettrage ${l.letter} défait.`); refresh(); });
  };

  const current = parties?.find((p) => key(p) === party);
  const acc = accounts?.find((a) => a.code === account);

  if (accounts && !accounts.length) return <p className="muted">Aucun compte de tiers mouvementé pour le moment : le lettrage porte sur les écritures validées des comptes de classe 4 (clients 411, fournisseurs 401…).</p>;

  return (
    <div className="lettering">
      <div className="row" style={{ alignItems: 'flex-end' }}>
        <label className="field" style={{ minWidth: 300 }}>Compte
          <select className="input" value={account} onChange={(e) => { setAccount(e.target.value); setParty(''); setNotice(''); }}>
            {accounts?.map((a) => <option key={a.code} value={a.code}>{a.code} · {a.name}{a.open ? ` (${a.open} ouverte${a.open > 1 ? 's' : ''})` : ''}</option>)}</select></label>
        {acc && <span className="small muted" style={{ paddingBottom: 8 }}>{acc.open} ligne{acc.open > 1 ? 's' : ''} non lettrée{acc.open > 1 ? 's' : ''} sur {acc.total} · solde ouvert {money(acc.openBalance)}</span>}
        {editable && <button className="btn" style={{ marginLeft: 'auto' }} disabled={busy || !acc?.open} onClick={() => auto(true)}>Lettrage automatique du compte</button>}
      </div>
      <Alert>{error}</Alert>
      {notice && <Alert kind="info">{notice}</Alert>}

      <div className="lettering-grid">
        <div className="lettering-parties">
          {parties?.map((p) => (
            <button key={key(p)} type="button" className={`lettering-party${key(p) === party ? ' active' : ''}`} onClick={() => { setParty(key(p)); setNotice(''); }}>
              <span className="lp-name">{p.code ? <span className="muted">{p.code} · </span> : null}{p.name}</span>
              <span className="lp-meta">{p.open ? <Pill tone="warn">{p.open} ouverte{p.open > 1 ? 's' : ''}</Pill> : <Pill tone="ok">Lettré</Pill>}
                {!!p.open && <span className="small muted">{money(p.openBalance)}</span>}</span>
            </button>))}
          {parties && !parties.length && <p className="small muted">Aucun tiers sur ce compte.</p>}
        </div>

        <div className="lettering-lines">
          <div className="row" style={{ alignItems: 'center' }}>
            <b>{current?.name ?? '—'}</b>
            {showAll && editable && <span className="small muted">Cliquez sur une lettre pour la défaire.</span>}
            <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />Afficher les lignes lettrées</label>
            {editable && <button className="btn sm" style={{ marginLeft: 'auto' }} disabled={busy || !current?.open} onClick={() => auto(false)}>Lettrage automatique de ce tiers</button>}
          </div>
          <div className="table-wrap"><table>
            <thead><tr><th style={{ width: 44 }}>Lettre</th><th>Date</th><th>Écriture</th><th>Libellé</th><th className="n">Débit</th><th className="n">Crédit</th></tr></thead>
            <tbody>
              {lines?.map((l) => (
                <tr key={l.id} className={l.letter ? 'muted' : picked.has(l.id) ? 'selected' : ''} onClick={() => editable && !l.letter && toggle(l.id)} style={{ cursor: editable && !l.letter ? 'pointer' : undefined }}>
                  <td>{l.letter
                    ? (editable
                      ? <button type="button" className="lettering-letter" title={`Délettrer ${l.letter}`} aria-label={`Délettrer ${l.letter}`} disabled={busy} onClick={(e) => { e.stopPropagation(); unletter(l); }}><Pill tone={l.auto ? 'mute' : 'ok'}>{l.letter}</Pill></button>
                      : <Pill tone={l.auto ? 'mute' : 'ok'}>{l.letter}</Pill>)
                    : editable && <input type="checkbox" aria-label="Choisir la ligne" checked={picked.has(l.id)} onChange={() => toggle(l.id)} onClick={(e) => e.stopPropagation()} />}</td>
                  <td style={{ whiteSpace: 'nowrap' }}>{date(l.date)}</td>
                  <td className="small" style={{ whiteSpace: 'nowrap' }}>{l.number}{l.reference && <div className="muted">{l.reference}</div>}</td>
                  <td className="small">{l.label}</td>
                  <td className="n" style={{ whiteSpace: 'nowrap' }}>{num(l.debit)}</td>
                  <td className="n" style={{ whiteSpace: 'nowrap' }}>{num(l.credit)}</td>
                </tr>))}
              {lines && !lines.length && <tr><td colSpan={6} className="muted" style={{ textAlign: 'center' }}>{showAll ? 'Aucune ligne pour ce tiers.' : 'Toutes les lignes de ce tiers sont lettrées.'}</td></tr>}
            </tbody>
          </table></div>
          {editable && (
            <div className="lettering-bar">
              <span>{sel.count} ligne{sel.count > 1 ? 's' : ''} · débit <b>{money(sel.debit)}</b> · crédit <b>{money(sel.credit)}</b> ·
                {' '}{sel.count ? (sel.gap ? <span className="lettering-gap">écart {money(Math.abs(sel.gap))}</span> : <span className="lettering-ok">équilibré</span>) : 'cochez des débits et des crédits qui s’équilibrent'}</span>
              <button className="btn primary" disabled={busy || sel.count < 2 || !!sel.gap || !sel.debit} onClick={letter}>Lettrer la sélection</button>
            </div>)}
        </div>
      </div>
    </div>
  );
}
