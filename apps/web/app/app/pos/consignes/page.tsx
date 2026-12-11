'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { date, money } from '@/lib/format';
import { useSession } from '@/components/session';
import { Alert, Field, Pill, useAction } from '@/components/ui';

const today = () => new Date().toISOString().slice(0, 10);
const num = (v: string) => Number(String(v).replace(/\s/g, '').replace(',', '.')) || 0;
type Side = 'customer' | 'supplier';
const KINDS: Record<Side, { out: string; return: string; outHelp: string; returnHelp: string }> = {
  customer: { out: 'Prêt au client', return: 'Retour du client', outHelp: 'Le client emporte des bouteilles ou des casiers et paie la consigne.', returnHelp: 'Le client rapporte les vides : sa consigne lui est remboursée.' },
  supplier: { out: 'Reçus du fournisseur', return: 'Rendus au fournisseur', outHelp: 'Casiers et bouteilles reçus du dépôt ou de la brasserie, consigne payée.', returnHelp: 'Vides rendus au dépôt : la consigne est remboursée ou déduite.' },
};

/** Consignes d'emballages : parc, encours chez les clients et auprès des fournisseurs, mouvements. */
export default function Deposits() {
  const { can, ctx } = useSession();
  const manager = can('pos.session_close') && !ctx?.readOnly;
  const seller = can('pos.sell') && !ctx?.readOnly;
  const [d, setD] = useState<any>(null);
  const [contacts, setContacts] = useState<any[]>([]);
  const [accounts, setAccounts] = useState<any[]>([]);
  const [configs, setConfigs] = useState<any[]>([]);
  const [side, setSide] = useState<Side>('customer');
  const [kind, setKind] = useState<'out' | 'return'>('out');
  const [form, setForm] = useState<{ contactId: string; via: string; date: string; note: string; lines: { itemId: string; quantity: string; unitPrice: string }[] }>({ contactId: '', via: '', date: today(), note: '', lines: [] });
  const [item, setItem] = useState({ name: '', unitPrice: '' });
  const [products, setProducts] = useState<any[]>([]);
  const [link, setLink] = useState({ productId: '', itemId: '', quantity: '1' });
  const [done, setDone] = useState('');
  const { busy, error, run } = useAction();

  const load = useCallback(() => run(async () => setD(await api('/company/pos/deposits'))), []); // eslint-disable-line
  useEffect(() => {
    load();
    api<any[]>('/company/contacts').then(setContacts, () => {});
    api<any[]>('/company/treasury/accounts').then((a) => setAccounts(a.filter((x) => !x.archivedAt)), () => {});
    api<any[]>('/company/pos/configs').then(setConfigs, () => {});
    api<any[]>('/company/products').then((p) => setProducts(p.filter((x) => x.kind === 'good')), () => {});
  }, [load]);

  const items = (d?.items ?? []).filter((i: any) => !i.archived);
  const openRegisters = configs.filter((c) => c.session?.status === 'open');
  // Ligne vide par défaut, et règlement proposé : le tiroir d'une caisse ouverte pour les clients, sinon le premier compte.
  useEffect(() => {
    if (!d) return;
    setForm((f) => ({ ...f, lines: f.lines.length ? f.lines : [{ itemId: items[0]?.id ?? '', quantity: '', unitPrice: '' }],
      via: f.via || (side === 'customer' && openRegisters[0] ? `config:${openRegisters[0].id}` : accounts[0] ? `account:${accounts[0].id}` : 'none') }));
  }, [d, configs, accounts]); // eslint-disable-line

  const parties = contacts.filter((c) => (side === 'customer' ? c.kind !== 'supplier' : c.kind !== 'customer'));
  const price = (l: { itemId: string; unitPrice: string }) => (l.unitPrice === '' ? items.find((i: any) => i.id === l.itemId)?.unitPrice ?? 0 : num(l.unitPrice));
  const total = form.lines.reduce((a, l) => a + num(l.quantity) * price(l), 0);
  const setLine = (i: number, v: Partial<{ itemId: string; quantity: string; unitPrice: string }>) => setForm({ ...form, lines: form.lines.map((l, j) => (j === i ? { ...l, ...v } : l)) });
  const outstanding = (itemId: string) => (d?.balances ?? []).filter((b: any) => b.side === side && b.itemId === itemId && (b.contactId ?? '') === form.contactId).reduce((a: number, b: any) => a + b.quantity, 0);
  const moneyIn = (side === 'customer') === (kind === 'out');

  const submit = () => run(async () => {
    const lines = form.lines.filter((l) => l.itemId && num(l.quantity) > 0).map((l) => ({ itemId: l.itemId, quantity: Math.round(num(l.quantity)), ...(l.unitPrice !== '' ? { unitPrice: num(l.unitPrice) } : {}) }));
    const [via, viaId] = form.via.split(':');
    const r = await api('/company/pos/deposits/moves', { body: {
      side, kind, date: form.date, contactId: form.contactId || null, lines, ...(form.note ? { note: form.note } : {}),
      ...(via === 'config' ? { configId: viaId } : via === 'account' ? { accountId: viaId } : {}),
    } });
    setD(r); setDone(`${KINDS[side][kind]} enregistré${total && via !== 'none' ? ` : ${money(total)} ${moneyIn ? 'encaissés' : 'versés'}` : ' (sans argent)'}.`);
    setForm({ ...form, note: '', lines: [{ itemId: items[0]?.id ?? '', quantity: '', unitPrice: '' }] });
  });
  const cancel = (m: any) => run(async () => {
    if (!window.confirm(`Annuler « ${m.label} » du ${date(m.date)} (${m.quantity} ${m.item}) ? Le règlement éventuel sera contre-passé.`)) return;
    setD(await api(`/company/pos/deposits/moves/${m.id}/cancel`, { body: {} })); setDone('Mouvement annulé.');
  });
  const addItem = () => run(async () => { setD(await api('/company/pos/deposits/items', { body: { name: item.name, unitPrice: num(item.unitPrice) } })); setItem({ name: '', unitPrice: '' }); });
  const saveLink = (productId: string, itemId: string | null, quantity = 1) => run(async () => {
    setD(await api(`/company/pos/deposits/products/${productId}`, { body: { itemId, quantity } })); setLink({ productId: '', itemId: '', quantity: '1' });
  });
  const patchItem = (i: any, body: any) => run(async () => setD(await api(`/company/pos/deposits/items/${i.id}`, { method: 'PATCH', body })));

  if (!d) return <><div className="page-head"><h1>Consignes</h1></div><Alert>{error}</Alert></>;
  return (
    <>
      <div className="page-head"><h1>Consignes d&apos;emballages</h1></div>
      <Alert>{error}</Alert>
      {done && <Alert kind="ok">{done}</Alert>}

      {items.length > 0 && <div className="table-wrap"><table>
        <thead><tr><th>Emballage</th><th className="n">Consigne</th><th className="n">Reçus des fournisseurs (à leur rendre)</th><th className="n">Chez les clients</th><th className="n">Parc chez nous</th></tr></thead>
        <tbody>{items.map((i: any) => <tr key={i.id}><td>{i.name}</td><td className="n">{money(i.unitPrice)}</td><td className="n">{i.fromSuppliers.toLocaleString('fr-FR')}</td>
          <td className="n">{i.atCustomers.toLocaleString('fr-FR')}</td><td className="n"><b style={i.onHand < 0 ? { color: 'var(--crit)' } : undefined}>{i.onHand.toLocaleString('fr-FR')}</b></td></tr>)}</tbody>
      </table></div>}

      {seller && items.length > 0 && <section className="card" style={{ display: 'grid', gap: 12 }}>
        <header><h2>Nouveau mouvement</h2>
          <div className="seg" role="group" aria-label="Avec">{(['customer', 'supplier'] as Side[]).filter((s) => s === 'customer' || manager).map((s) => (
            <button key={s} aria-pressed={side === s} onClick={() => { setSide(s); setForm({ ...form, contactId: '', via: s === 'customer' && openRegisters[0] ? `config:${openRegisters[0].id}` : accounts[0] ? `account:${accounts[0].id}` : 'none' }); }}>{s === 'customer' ? 'Clients' : 'Fournisseurs'}</button>))}</div></header>
        <div className="seg" role="group" aria-label="Mouvement">{(['out', 'return'] as const).map((k) => <button key={k} aria-pressed={kind === k} onClick={() => setKind(k)}>{KINDS[side][k]}</button>)}</div>
        <p className="small muted" style={{ margin: 0 }}>{KINDS[side][kind === 'out' ? 'outHelp' : 'returnHelp']}</p>
        <div className="grid2">
          <label className="field">{side === 'customer' ? 'Client' : 'Fournisseur'}
            <select className="input" value={form.contactId} onChange={(e) => setForm({ ...form, contactId: e.target.value })}>
              <option value="">{side === 'customer' ? 'Client de passage' : 'Choisir le fournisseur…'}</option>
              {parties.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
          <Field label="Date" type="date" value={form.date} max={today()} onChange={(e) => setForm({ ...form, date: e.target.value })} />
        </div>
        <table className="table"><thead><tr><th>Emballage</th><th className="n">Quantité</th><th className="n">Consigne unitaire</th><th className="n">Montant</th><th /></tr></thead><tbody>
          {form.lines.map((l, i) => <tr key={i}>
            <td><select className="input" value={l.itemId} onChange={(e) => setLine(i, { itemId: e.target.value, unitPrice: '' })} aria-label="Emballage">{items.map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
              {kind === 'return' && <div className="small muted">{side === 'customer' ? 'en consigne chez ce client' : 'à rendre à ce fournisseur'} : {outstanding(l.itemId).toLocaleString('fr-FR')}</div>}</td>
            <td style={{ width: 110 }}><input className="input" inputMode="numeric" style={{ textAlign: 'right' }} value={l.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} aria-label="Quantité" /></td>
            <td style={{ width: 140 }}><input className="input" inputMode="numeric" style={{ textAlign: 'right' }} value={l.unitPrice} placeholder={String(items.find((x: any) => x.id === l.itemId)?.unitPrice ?? '')} onChange={(e) => setLine(i, { unitPrice: e.target.value })} aria-label="Consigne unitaire" /></td>
            <td className="n">{money(num(l.quantity) * price(l))}</td>
            <td>{form.lines.length > 1 && <button className="btn sm danger" onClick={() => setForm({ ...form, lines: form.lines.filter((_, j) => j !== i) })} aria-label="Retirer la ligne">×</button>}</td></tr>)}
        </tbody></table>
        <div><button className="btn sm" onClick={() => setForm({ ...form, lines: [...form.lines, { itemId: items[0]?.id ?? '', quantity: '', unitPrice: '' }] })}>+ Ligne</button></div>
        <div className="grid2">
          <label className="field">{moneyIn ? 'Consigne encaissée' : 'Consigne versée'} ({money(total)})
            <select className="input" value={form.via} onChange={(e) => setForm({ ...form, via: e.target.value })}>
              {side === 'customer' && openRegisters.map((c) => <option key={c.id} value={`config:${c.id}`}>Tiroir de « {c.name} » (session ouverte)</option>)}
              {accounts.map((a) => <option key={a.id} value={`account:${a.id}`}>{a.name}</option>)}
              <option value="none">Sans argent (quantités seulement)</option></select></label>
          <Field label="Note (facultatif)" value={form.note} maxLength={200} onChange={(e) => setForm({ ...form, note: e.target.value })} />
        </div>
        <div><button className="btn primary" disabled={busy || (side === 'supplier' && !form.contactId) || !form.lines.some((l) => num(l.quantity) > 0)} onClick={submit}>Enregistrer</button></div>
      </section>}

      <section className="card" style={{ display: 'grid', gap: 10 }}>
        <header><h2>Emballages en cours</h2></header>
        <div className="table-wrap"><table><thead><tr><th>Chez</th><th>Emballage</th><th className="n">Quantité</th><th className="n">Consigne</th></tr></thead><tbody>
          {d.balances.filter((b: any) => b.quantity !== 0).map((b: any, i: number) => <tr key={i}>
            <td>{b.side === 'supplier' ? <><Pill tone="mute">Fournisseur</Pill> {b.contact}</> : <><Pill tone="ok">Client</Pill> {b.contact ?? 'Clients de passage'}</>}</td>
            <td>{b.item}</td><td className="n">{b.quantity.toLocaleString('fr-FR')}</td><td className="n">{money(b.amount)}</td></tr>)}
          {!d.balances.some((b: any) => b.quantity !== 0) && <tr><td colSpan={4} className="muted" style={{ textAlign: 'center' }}>Aucun emballage en cours.</td></tr>}
        </tbody></table></div>
        <p className="small muted" style={{ margin: 0 }}>Côté fournisseurs : emballages reçus et pas encore rendus (consigne à récupérer, compte 4094). Côté clients : emballages prêtés et pas encore rapportés (consigne à rembourser, compte 4194).</p>
      </section>

      <section className="card" style={{ display: 'grid', gap: 10 }}>
        <header><h2>Derniers mouvements</h2></header>
        <div className="table-wrap"><table><thead><tr><th>Date</th><th>Mouvement</th><th>Tiers</th><th>Emballage</th><th className="n">Quantité</th><th className="n">Montant</th><th>Règlement</th><th /></tr></thead><tbody>
          {d.moves.map((m: any) => <tr key={m.id} style={m.cancelledAt ? { opacity: 0.5 } : undefined}>
            <td>{date(m.date)}</td><td>{m.label}{m.cancelledAt && <> <Pill tone="crit">Annulé</Pill></>}{m.note && <div className="small muted">{m.note}</div>}</td>
            <td>{m.contact ?? (m.side === 'customer' ? 'Client de passage' : '')}</td><td>{m.item}</td><td className="n">{m.quantity.toLocaleString('fr-FR')}</td><td className="n">{money(m.amount)}</td>
            <td className="small">{m.fromTicket ? 'Avec la vente' : m.settlement === 'register' ? 'Tiroir de caisse' : m.settlement === 'account' ? 'Compte de trésorerie' : '—'}</td>
            <td>{manager && !m.cancelledAt && !m.fromTicket && <button className="btn sm" disabled={busy} onClick={() => cancel(m)}>Annuler</button>}</td></tr>)}
          {!d.moves.length && <tr><td colSpan={8} className="muted" style={{ textAlign: 'center' }}>Aucun mouvement.</td></tr>}
        </tbody></table></div>
      </section>

      {manager && <section className="card" style={{ display: 'grid', gap: 10 }}>
        <header><h2>Emballages consignés</h2></header>
        {!d.items.length && <p className="small muted" style={{ margin: 0 }}>Créez d&apos;abord vos emballages avec leur consigne : par exemple « Casier 24 bouteilles » et « Bouteille 65 cl ».</p>}
        <div className="table-wrap"><table><tbody>
          {d.items.map((i: any) => <tr key={i.id} style={i.archived ? { opacity: 0.5 } : undefined}><td>{i.name}</td><td className="n">{money(i.unitPrice)}</td>
            <td style={{ whiteSpace: 'nowrap' }}><button className="btn sm" disabled={busy} onClick={() => { const v = window.prompt(`Nouvelle consigne pour « ${i.name} » (FCFA) :`, String(i.unitPrice)); if (v !== null) patchItem(i, { unitPrice: num(v) }); }}>Consigne</button>{' '}
              <button className="btn sm" disabled={busy} onClick={() => patchItem(i, { archived: !i.archived })}>{i.archived ? 'Restaurer' : 'Archiver'}</button></td></tr>)}
        </tbody></table></div>
        <form className="row" style={{ alignItems: 'end' }} onSubmit={(e) => { e.preventDefault(); addItem(); }}>
          <Field label="Nouvel emballage" value={item.name} maxLength={80} placeholder="Casier 24 bouteilles" onChange={(e) => setItem({ ...item, name: e.target.value })} />
          <Field label="Consigne (FCFA)" inputMode="numeric" value={item.unitPrice} onChange={(e) => setItem({ ...item, unitPrice: e.target.value })} />
          <button className="btn" disabled={busy || item.name.trim().length < 2}>Ajouter</button>
        </form>
      </section>}

      {manager && items.length > 0 && <section className="card" style={{ display: 'grid', gap: 10 }}>
        <header><h2>Consigne à la caisse</h2></header>
        <p className="small muted" style={{ margin: 0 }}>Liez un article à son emballage : quand le caissier coche « À emporter » à l&apos;encaissement, la consigne s&apos;ajoute au ticket et les emballages sont suivis chez le client. Sur place, rien ne change.</p>
        {d.links.length > 0 && <div className="table-wrap"><table><thead><tr><th>Article</th><th>Emballage</th><th className="n">Par unité vendue</th><th /></tr></thead><tbody>
          {d.links.map((l: any) => <tr key={l.productId}><td>{l.product}</td><td>{l.item}</td><td className="n">{l.quantity.toLocaleString('fr-FR')}</td>
            <td><button className="btn sm" disabled={busy} onClick={() => saveLink(l.productId, null)}>Retirer</button></td></tr>)}
        </tbody></table></div>}
        <form className="row" style={{ alignItems: 'end' }} onSubmit={(e) => { e.preventDefault(); saveLink(link.productId, link.itemId, num(link.quantity) || 1); }}>
          <label className="field">Article
            <select className="input" value={link.productId} onChange={(e) => setLink({ ...link, productId: e.target.value })}>
              <option value="">Choisir…</option>{products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
          <label className="field">Emballage
            <select className="input" value={link.itemId} onChange={(e) => setLink({ ...link, itemId: e.target.value })}>
              <option value="">Choisir…</option>{items.map((i: any) => <option key={i.id} value={i.id}>{i.name}</option>)}</select></label>
          <Field label="Emballages par unité" inputMode="decimal" value={link.quantity} onChange={(e) => setLink({ ...link, quantity: e.target.value })} />
          <button className="btn" disabled={busy || !link.productId || !link.itemId}>Lier</button>
        </form>
        <p className="small muted" style={{ margin: 0 }}>Exemple : « Bière 65 cl » → « Bouteille 65 cl », 1 par unité. Un article vendu au casier de 24 → « Casier 24 bouteilles », 1 par unité.</p>
      </section>}
    </>
  );
}
