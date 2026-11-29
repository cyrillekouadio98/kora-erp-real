'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { money } from '@/lib/format';
import { useSession } from '@/components/session';
import { METHOD_TYPES, OPERATORS, SESSION_STATUS } from '@/components/pos';
import { Alert, Field, Pill, useAction } from '@/components/ui';

const hour = (v: string) => new Date(v).toLocaleString('fr-FR', { weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
const EMPTY = { name: '', warehouseId: '', cashAccountId: '', ticketPrefix: '', maxDiscountPct: '10', printerWidth: 80, autoPrint: false, receiptHeader: '', receiptFooter: '', paymentMethodIds: [] as string[] };

/** Point de vente : les caisses et leur session, ouverture, paramétrage, moyens de paiement et code responsable. */
export default function PosHome() {
  const { can, ctx, me } = useSession();
  const router = useRouter();
  const writable = !ctx?.readOnly;
  const admin = can('pos.admin') && writable;
  const [rows, setRows] = useState<any[] | null>(null);
  const [methods, setMethods] = useState<any[]>([]);
  const [settings, setSettings] = useState<{ cashierCreatesProducts: boolean } | null>(null);
  const [archived, setArchived] = useState(false);
  const [edit, setEdit] = useState<any>(null);
  const [method, setMethod] = useState<any>(null);
  const [opening, setOpening] = useState<any>(null);
  const [pin, setPin] = useState<{ pin: string; done?: boolean } | null>(null);
  const [refs, setRefs] = useState<{ warehouses: any[]; accounts: any[] }>({ warehouses: [], accounts: [] });
  const { busy, error, run } = useAction();

  const load = useCallback(() => run(async () => {
    const [r, m] = await Promise.all([api<any[]>(`/company/pos/configs${archived ? '?archived=true' : ''}`), api<any[]>('/company/pos/payment-methods')]);
    setRows(r); setMethods(m);
    api<any>('/company/pos/settings').then(setSettings, () => {});
  }), [archived]); // eslint-disable-line
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!edit && !method) return;
    Promise.all([api<any[]>('/company/stock/warehouses').catch(() => []), api<any[]>('/company/treasury/accounts').catch(() => [])])
      .then(([w, a]) => setRefs({ warehouses: w.filter((x) => !x.archived), accounts: a.filter((x) => !x.archivedAt) }));
  }, [!!edit, !!method]); // eslint-disable-line

  const sites = ctx?.sites ?? [];
  const siteId = edit?.siteId || ctx?.siteId || sites[0]?.id || '';
  const active = methods.filter((m) => !m.archivedAt);
  const save = () => run(async () => {
    const body: any = { name: edit.name, maxDiscountPct: Number(edit.maxDiscountPct) || 0, printerWidth: Number(edit.printerWidth), autoPrint: edit.autoPrint,
      receiptHeader: edit.receiptHeader || null, receiptFooter: edit.receiptFooter || null, paymentMethodIds: edit.paymentMethodIds,
      ...(edit.warehouseId ? { warehouseId: edit.warehouseId } : {}), ...(edit.cashAccountId ? { cashAccountId: edit.cashAccountId } : {}), ...(edit.ticketPrefix ? { ticketPrefix: edit.ticketPrefix } : {}) };
    if (edit.id) await api(`/company/pos/configs/${edit.id}`, { method: 'PATCH', body });
    else await api('/company/pos/configs', { body: { ...body, siteId: siteId || null } });
    setEdit(null); await load();
  });
  const archive = (r: any, value: boolean) => run(async () => { await api(`/company/pos/configs/${r.id}`, { method: 'PATCH', body: { archived: value } }); await load(); });
  const open = () => run(async () => {
    await api(`/company/pos/configs/${opening.id}/sessions`, { body: { openingFloat: Number(opening.float) || 0 } });
    router.push(`/app/pos/caisse/${opening.id}`);
  });
  const validate = (s: any) => run(async () => { await api(`/company/pos/sessions/${s.id}/close`, { body: {} }); router.push(`/app/pos/sessions?id=${s.id}`); });
  const toggleMethod = (m: any) => run(async () => { await api(`/company/pos/payment-methods/${m.id}`, { method: 'PATCH', body: { archived: !m.archivedAt } }); await load(); });
  const saveMethod = () => run(async () => {
    if (method.id) await api(`/company/pos/payment-methods/${method.id}`, { method: 'PATCH', body: { name: method.name, ...(method.treasuryAccountId ? { treasuryAccountId: method.treasuryAccountId } : {}) } });
    else await api('/company/pos/payment-methods', { body: { name: method.name, type: method.type, operator: method.type === 'mobile_money' ? method.operator : null, treasuryAccountId: method.treasuryAccountId || null } });
    setMethod(null); await load();
  });
  const savePin = () => run(async () => { await api('/company/pos/pin', { method: 'PUT', body: { pin: pin!.pin } }); setPin({ pin: '', done: true }); });
  const kindFor = (type: string) => (type === 'mobile_money' ? 'mobile_money' : 'bank');

  return (
    <>
      <div className="page-head">
        <h1>Point de vente</h1>
        <div className="row">
          <label className="row small"><input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} /> Caisses archivées</label>
          {can('pos.discount_override') && writable && <button className="btn" onClick={() => setPin({ pin: '' })}>Mon code responsable</button>}
          {admin && <button className="btn primary" onClick={() => setEdit({ ...EMPTY, name: `Caisse ${(rows?.length ?? 0) + 1}`, paymentMethodIds: active.map((m) => m.id) })}>Nouvelle caisse</button>}
        </div>
      </div>
      <Alert>{!edit && !opening && !method && !pin && error}</Alert>

      {rows && !rows.length && <div className="card muted" style={{ textAlign: 'center', padding: 32 }}>
        {archived ? 'Aucune caisse archivée.' : <>Aucune caisse pour l’instant.{can('pos.admin') ? ' Créez une caisse pour chaque poste d’encaissement : elle vend la marchandise d’un entrepôt et garde ses espèces sur un compte de caisse.' : ' Demandez à un administrateur de créer une caisse.'}</>}
      </div>}

      <div className="pos-registers">
        {rows?.map((r) => {
          const s = r.session;
          const mine = s && s.openedById === me.user.id;
          return (
            <section key={r.id} className="card pos-register" style={r.archivedAt ? { opacity: .6 } : undefined}>
              <header className="row" style={{ justifyContent: 'space-between' }}>
                <h2 style={{ margin: 0 }}>{r.name}</h2>
                {r.archivedAt ? <Pill>Archivée</Pill> : s ? <Pill tone={s.status === 'open' ? 'ok' : 'warn'}>{SESSION_STATUS[s.status]}</Pill> : <Pill>Fermée</Pill>}
              </header>
              <dl className="stock-meta small">
                {sites.length > 1 && <><dt>Site</dt><dd>{r.siteName}</dd></>}
                <dt>Entrepôt</dt><dd>{r.warehouseName}</dd>
                <dt>Espèces sur</dt><dd>{r.cashAccountName}</dd>
                <dt>Tickets</dt><dd>{r.ticketPrefix}-… · remise libre jusqu’à {r.maxDiscountPct} %</dd>
                {s && <><dt>Session</dt><dd>{s.number} · {s.openedBy}, {hour(s.openedAt)}</dd>
                  <dt>Ventes</dt><dd><b>{money(s.total)}</b> · {s.tickets} ticket{s.tickets > 1 ? 's' : ''}</dd></>}
              </dl>
              {!r.archivedAt && <div className="row">
                {s ? (mine || can('pos.session_close')) && can('pos.sell') && <Link className="btn primary" href={`/app/pos/caisse/${r.id}`}>{mine ? (s.status === 'open' ? 'Reprendre la vente' : 'Voir la caisse') : 'Voir la caisse'}</Link>
                  : can('pos.sell') && writable && <button className="btn primary" onClick={() => setOpening({ ...r, float: '' })}>Ouvrir la caisse</button>}
                {s?.status === 'closing' && can('pos.session_close') && writable && <button className="btn primary" disabled={busy} onClick={() => validate(s)}>Valider la clôture</button>}
                {s && <Link className="btn" href={`/app/pos/sessions?id=${s.id}`}>Rapport X</Link>}
                {admin && <button className="btn" onClick={() => setEdit({ ...EMPTY, ...r, maxDiscountPct: String(r.maxDiscountPct), receiptHeader: r.receiptHeader ?? '', receiptFooter: r.receiptFooter ?? '' })}>Paramétrer</button>}
                {admin && !s && <button className="btn danger" disabled={busy} onClick={() => archive(r, true)}>Archiver</button>}
              </div>}
              {r.archivedAt && admin && <div><button className="btn" disabled={busy} onClick={() => archive(r, false)}>Restaurer</button></div>}
            </section>
          );
        })}
      </div>

      {admin && settings && <section className="card" style={{ display: 'grid', gap: 6 }}>
        <h2 style={{ margin: 0 }}>Réglages</h2>
        <label className="row"><input type="checkbox" checked={settings.cashierCreatesProducts} disabled={busy}
          onChange={(e) => run(async () => setSettings(await api('/company/pos/settings', { method: 'PUT', body: { cashierCreatesProducts: e.target.checked } })))} />
          Les caissiers peuvent créer des articles depuis la caisse (bouton « + Article », code-barres inconnu)</label>
        <p className="small muted" style={{ margin: 0 }}>Donne au rôle Caissier le droit « Articles : créer » ; il saisit alors aussi la quantité en stock de départ.</p>
      </section>}

      {can('pos.read') && methods.length > 0 && <section className="card" style={{ display: 'grid', gap: 10 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0 }}>Moyens de paiement</h2>
          {admin && <button className="btn sm" onClick={() => setMethod({ name: '', type: 'mobile_money', operator: 'orange', treasuryAccountId: '' })}>Nouveau moyen</button>}
        </div>
        <p className="small muted" style={{ margin: 0 }}>Chaque moyen encaisse sur un compte de trésorerie, donc sur son compte comptable : 571 caisse (les espèces vont sur la caisse de chaque poste), 521 banque, 552 monnaie électronique. Un opérateur mobile money activé sans compte reçoit le sien automatiquement.</p>
        <div className="table-wrap"><table>
          <thead><tr><th>Moyen</th><th>Type</th><th>Compte</th><th>État</th><th></th></tr></thead>
          <tbody>{methods.map((m) => (
            <tr key={m.id}><td><b>{m.name}</b></td><td className="small">{METHOD_TYPES[m.type]}{m.operator ? ` · ${OPERATORS[m.operator]}` : ''}</td>
              <td className="small">{m.type === 'cash' ? 'Caisse de chaque poste' : m.accountName ? `${m.accountName} (${m.ledgerCode})` : '—'}</td>
              <td>{m.archivedAt ? <Pill>Désactivé</Pill> : <Pill tone="ok">Actif</Pill>}</td>
              <td className="n">{admin && m.type !== 'cash' && <><button className="btn sm" onClick={() => setMethod({ ...m, treasuryAccountId: m.treasuryAccountId ?? '' })}>Modifier</button>{' '}
                <button className="btn sm" disabled={busy} onClick={() => toggleMethod(m)}>{m.archivedAt ? 'Activer' : 'Désactiver'}</button></>}</td></tr>
          ))}</tbody>
        </table></div>
      </section>}

      {opening && (
        <div className="modal-back" onClick={() => setOpening(null)}>
          <form className="modal" style={{ width: 'min(440px, 100%)' }} onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); open(); }}>
            <h2>Ouvrir {opening.name}</h2>
            <Alert>{error}</Alert>
            <Field label="Fond de caisse (espèces dans le tiroir, FCFA)" type="number" min={0} step="1" autoFocus value={opening.float} onChange={(e) => setOpening({ ...opening, float: e.target.value })} placeholder="0" />
            <p className="small muted" style={{ margin: 0 }}>Comptez la monnaie mise dans le tiroir avant la première vente. À la clôture, le caissier compte à nouveau et un responsable valide : l’écart est inscrit en trésorerie.</p>
            <div className="row"><button className="btn primary" disabled={busy}>Ouvrir et vendre</button><button type="button" className="btn" onClick={() => setOpening(null)}>Annuler</button></div>
          </form>
        </div>
      )}

      {edit && (
        <div className="modal-back" onClick={() => setEdit(null)}>
          <form className="modal" style={{ width: 'min(640px, 100%)' }} onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); save(); }}>
            <h2>{edit.id ? `Paramétrer ${edit.name}` : 'Nouvelle caisse'}</h2>
            <Alert>{error}</Alert>
            <div className="grid2">
              <Field label="Nom" required minLength={2} value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} placeholder="Caisse 1, Comptoir…" />
              <Field label="Préfixe des tickets" value={edit.ticketPrefix} maxLength={6} disabled={edit.id && edit.lastTicketSeq > 0} onChange={(e) => setEdit({ ...edit, ticketPrefix: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '') })} placeholder="C1 (automatique)" />
              {!edit.id && sites.length > 1 && <label className="field">Site
                <select className="input" value={siteId} onChange={(e) => setEdit({ ...edit, siteId: e.target.value, warehouseId: '', cashAccountId: '' })}>{sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>}
              <label className="field">Entrepôt (stock sorti à la clôture)
                <select className="input" value={edit.warehouseId} onChange={(e) => setEdit({ ...edit, warehouseId: e.target.value })}>
                  {!edit.id && <option value="">Entrepôt principal du site</option>}
                  {refs.warehouses.filter((w) => !siteId || w.siteId === siteId).map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                </select></label>
              <label className="field">Compte de caisse (espèces)
                <select className="input" value={edit.cashAccountId} onChange={(e) => setEdit({ ...edit, cashAccountId: e.target.value })}>
                  {!edit.id && <option value="">Caisse principale du site</option>}
                  {refs.accounts.filter((a) => a.kind === 'cash' && (!siteId || a.siteId === siteId || sites.length <= 1)).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select></label>
              <Field label="Remise sans validation (% max.)" type="number" min={0} max={100} step="any" value={edit.maxDiscountPct} onChange={(e) => setEdit({ ...edit, maxDiscountPct: e.target.value })} />
              <label className="field">Imprimante de tickets
                <select className="input" value={edit.printerWidth} onChange={(e) => setEdit({ ...edit, printerWidth: Number(e.target.value) })}><option value={80}>80 mm</option><option value={58}>58 mm</option></select></label>
            </div>
            <label className="row small"><input type="checkbox" checked={edit.autoPrint} onChange={(e) => setEdit({ ...edit, autoPrint: e.target.checked })} /> Imprimer le ticket automatiquement après chaque vente</label>
            <label className="field">En-tête du ticket (facultatif)<textarea className="input" rows={2} maxLength={300} value={edit.receiptHeader} onChange={(e) => setEdit({ ...edit, receiptHeader: e.target.value })} placeholder="Ex. Ouvert 7 j/7 de 8 h à 21 h" /></label>
            <label className="field">Pied du ticket (facultatif)<textarea className="input" rows={2} maxLength={300} value={edit.receiptFooter} onChange={(e) => setEdit({ ...edit, receiptFooter: e.target.value })} placeholder="Ex. Les articles ne sont ni repris ni échangés après 7 jours." /></label>
            <fieldset style={{ border: 0, padding: 0, display: 'grid', gap: 4 }}>
              <legend className="small" style={{ fontWeight: 600, marginBottom: 6 }}>Moyens acceptés</legend>
              {active.map((m) => <label key={m.id} className="row small"><input type="checkbox" disabled={m.type === 'cash'} checked={m.type === 'cash' || edit.paymentMethodIds.includes(m.id)}
                onChange={() => setEdit({ ...edit, paymentMethodIds: edit.paymentMethodIds.includes(m.id) ? edit.paymentMethodIds.filter((x: string) => x !== m.id) : [...edit.paymentMethodIds, m.id] })} /> {m.name}</label>)}
            </fieldset>
            <div className="row"><button className="btn primary" disabled={busy}>Enregistrer</button><button type="button" className="btn" onClick={() => setEdit(null)}>Annuler</button></div>
          </form>
        </div>
      )}

      {method && (
        <div className="modal-back" onClick={() => setMethod(null)}>
          <form className="modal" style={{ width: 'min(480px, 100%)' }} onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); saveMethod(); }}>
            <h2>{method.id ? `Modifier ${method.name}` : 'Nouveau moyen de paiement'}</h2>
            <Alert>{error}</Alert>
            {!method.id && <label className="field">Type
              <select className="input" value={method.type} onChange={(e) => setMethod({ ...method, type: e.target.value, treasuryAccountId: '' })}>
                <option value="mobile_money">Mobile money</option><option value="card">Carte bancaire</option><option value="bank_transfer">Virement</option></select></label>}
            {!method.id && method.type === 'mobile_money' && <label className="field">Opérateur
              <select className="input" value={method.operator} onChange={(e) => setMethod({ ...method, operator: e.target.value })}>{Object.entries(OPERATORS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>}
            <Field label="Nom affiché à la caisse" required minLength={2} maxLength={40} value={method.name} onChange={(e) => setMethod({ ...method, name: e.target.value })} placeholder="Ex. Wave marchand" />
            <label className="field">Compte de trésorerie
              <select className="input" value={method.treasuryAccountId} onChange={(e) => setMethod({ ...method, treasuryAccountId: e.target.value })}>
                {method.type === 'mobile_money' && <option value="">{method.id ? 'Inchangé' : 'Créer un compte à ce nom'}</option>}
                {method.type !== 'mobile_money' && <option value="">Choisir…</option>}
                {refs.accounts.filter((a) => a.kind === kindFor(method.type)).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select></label>
            <div className="row"><button className="btn primary" disabled={busy}>Enregistrer</button><button type="button" className="btn" onClick={() => setMethod(null)}>Annuler</button></div>
          </form>
        </div>
      )}

      {pin && (
        <div className="modal-back" onClick={() => setPin(null)}>
          <form className="modal" style={{ width: 'min(420px, 100%)' }} onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); savePin(); }}>
            <h2>Mon code responsable</h2>
            <p className="small muted" style={{ margin: 0 }}>Vous le saisissez sur la caisse pour valider une remise au-delà du plafond. Il vous est personnel : ne le communiquez pas au caissier. Cinq erreurs le bloquent quinze minutes.</p>
            <Alert>{error}</Alert>
            {pin.done ? <Alert kind="ok">Code enregistré.</Alert>
              : <Field label="Nouveau code (4 à 6 chiffres)" type="password" inputMode="numeric" autoComplete="new-password" required pattern="\d{4,6}" maxLength={6} autoFocus value={pin.pin} onChange={(e) => setPin({ pin: e.target.value.replace(/\D/g, '') })} />}
            <div className="row">{!pin.done && <button className="btn primary" disabled={busy || pin.pin.length < 4}>Enregistrer</button>}<button type="button" className="btn" onClick={() => setPin(null)}>Fermer</button></div>
          </form>
        </div>
      )}
    </>
  );
}
