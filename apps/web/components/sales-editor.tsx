'use client';
import { useEffect, useRef, useState } from 'react';
import { Tariff, tariffPrice } from '@/lib/pricing';
import Link from 'next/link';
import { api } from '@/lib/api';
import { DOC_LABEL, fxMoney, fxRate as fxRateLabel, money, PURCHASE_LABEL, VAT_RATES } from '@/lib/format';
import { Alert, Field, useAction } from '@/components/ui';
import { useSession } from '@/components/session';

interface Line { productId: string | null; description: string; quantity: number | string; unit: string | null; unitPrice: number | string; discountPct: number | string; discountAmount: number | string; vatRate: number; lotNumber: string; expiryDate: string; unitId: string }
const EMPTY_LINE: Line = { productId: null, description: '', quantity: 1, unit: null, unitPrice: 0, discountPct: 0, discountAmount: 0, vatRate: 18, lotNumber: '', expiryDate: '', unitId: '' };
/** Ne garde que les champs saisissables d'une ligne (l'API refuse les champs calculés comme totalHt). */
const toLine = (l: any): Line => ({ productId: l.productId ?? null, description: l.description ?? '', quantity: l.quantity ?? 1, unit: l.unit ?? null, unitPrice: l.unitPrice ?? 0, discountPct: l.discountPct ?? 0, discountAmount: l.discountAmount ?? 0, vatRate: l.vatRate ?? 18, lotNumber: l.lotNumber ?? '', expiryDate: l.expiryDate ?? '', unitId: l.unitId ?? '' });
/** Remise saisie en FCFA plutôt qu'en % (ligne déjà enregistrée avec un montant, ou choix de l'utilisateur). */
const inAmount = (l: Line) => Number(l.discountAmount || 0) > 0 || (l as any).mode === 'amount';

/** Même règle que l'API : chaque ligne arrondie au franc (au centime pour une devise), puis additionnée. */
function lineTotals(l: Line, fx = false) {
  const r = fx ? (n: number) => Math.round(n * 100) / 100 : Math.round;
  const ht = Math.max(0, r(Number(l.quantity || 0) * Number(l.unitPrice || 0) * (1 - Number(l.discountPct || 0) / 100) - Number(l.discountAmount || 0)));
  return { ht, vat: r((ht * l.vatRate) / 100) };
}
/** Ligne d'un document en devise : prix et remise repris dans la devise. */
const fromDoc = (l: any) => toLine(l.fx ? { ...l, unitPrice: l.fx.unitPrice, discountAmount: l.fx.discountAmount } : l);

/** Ce qui distingue la saisie d'un document de vente de celle d'un document d'achat. */
const SCOPES = {
  sales: {
    base: '/company/sales/documents', party: 'client', excludeKind: 'supplier', labels: DOC_LABEL as Record<string, string>,
    price: (p: any) => p.salePrice, newTitle: (t: string) => ({ invoice: 'Nouvelle facture', order: 'Nouveau bon de commande client' }[t] ?? 'Nouveau devis'),
  },
  purchases: {
    base: '/company/purchases/documents', party: 'fournisseur', excludeKind: 'customer', labels: PURCHASE_LABEL as Record<string, string>,
    price: (p: any) => p.purchasePrice ?? 0, newTitle: (t: string) => (t === 'invoice' ? 'Nouvelle facture fournisseur' : 'Nouveau bon de commande'),
  },
};
const today = () => new Date().toISOString().slice(0, 10);

/** Saisie d'un brouillon (devis, facture, avoir, bon de commande, facture fournisseur), en création ou modification. */
export function SalesEditor({ type, doc, initial, onSaved, onDirtyChange, scope = 'sales' }: { type: string; doc?: any; initial?: any; onSaved: (doc: any) => void; onDirtyChange?: (dirty: boolean) => void; scope?: keyof typeof SCOPES }) {
  const cfg = SCOPES[scope];
  // Valeurs de départ : le brouillon rouvert, sinon une proposition (facture fournisseur chargée depuis son PDF).
  const seed = doc ?? initial;
  const { has } = useSession();
  const isCredit = type === 'credit_note';
  const isPurchaseInvoice = scope === 'purchases' && type === 'invoice';
  // Date limite propre au document : échéance (facture), validité (devis), livraison prévue (commande)
  const limitKey = type === 'invoice' ? 'dueDate' : type === 'quote' ? 'validUntil' : type === 'order' ? (scope === 'sales' ? 'deliveryDate' : 'expectedDate') : null;
  const isSalesOrder = scope === 'sales' && type === 'order';
  // Entrepôt de départ (vente) ou d'arrivée (achat) : proposé dès qu'il y en a plusieurs
  const movesStock = type === 'invoice' || type === 'order';
  const [warehouses, setWarehouses] = useState<any[]>([]);
  const [warehouseId, setWarehouseId] = useState<string>(seed?.warehouseId ?? '');
  const [contacts, setContacts] = useState<any[]>([]);
  const [products, setProducts] = useState<any[]>([]);
  const [contactId, setContactId] = useState<string>(seed?.contact?.id ?? '');
  // Commissions : commercial de la pièce, proposé d'après le commercial attitré du client.
  const withSalesperson = scope === 'sales' && !isCredit && has('commissions');
  const [salespeople, setSalespeople] = useState<{ id: string; name: string }[]>([]);
  const [salespersonId, setSalespersonId] = useState<string>(seed?.salespersonId ?? '');
  useEffect(() => { if (withSalesperson) api<any[]>('/company/commissions/salespeople').then(setSalespeople, () => {}); }, [withSalesperson]);
  const pickContact = (id: string) => {
    setContactId(id);
    if (withSalesperson) setSalespersonId(contacts.find((c) => c.id === id)?.salespersonId ?? '');
  };
  const [notes, setNotes] = useState<string>(seed?.notes ?? '');
  const [limitDate, setLimitDate] = useState<string>((limitKey && seed?.[limitKey]) ?? '');
  const [supplierRef, setSupplierRef] = useState<string>(seed?.supplierRef ?? '');
  const [customerRef, setCustomerRef] = useState<string>(seed?.customerRef ?? '');
  const [issueDate, setIssueDate] = useState<string>(seed?.issueDate ?? today());
  const [lines, setLines] = useState<Line[]>(seed?.lines?.length ? seed.lines.map(fromDoc) : [{ ...EMPTY_LINE }]);
  // Multi-devises : devise du document et cours (francs CFA pour une unité) ; les prix se saisissent dans la devise.
  const fxOn = has('multi_currency') || (seed?.currency ?? 'XOF') !== 'XOF';
  const [currency, setCurrency] = useState<string>(seed?.currency ?? 'XOF');
  const [rate, setRate] = useState<string>(seed?.fx?.rate ? String(seed.fx.rate) : '');
  const [currencies, setCurrencies] = useState<any[]>([]);
  useEffect(() => { if (fxOn) api<any>('/company/fx/rates').then((r) => setCurrencies(r.currencies), () => {}); }, [fxOn]);
  const isFx = currency !== 'XOF';
  const fixedRate = currencies.find((c) => c.code === currency)?.fixed;
  const fmt = (n: number) => (isFx ? fxMoney(n, currency) : money(n));
  const pickCurrency = (c: string) => {
    setDirty(true); setCurrency(c);
    if (c === 'XOF') return setRate('');
    // Cours proposé : parité fixe ou dernier cours enregistré à la date du document.
    api<any>(`/company/fx/rate?currency=${c}&date=${issueDate}`).then((r) => setRate(r.rate ? String(r.rate) : ''), () => setRate(''));
  };
  const [restock, setRestock] = useState<boolean>(doc?.restock ?? true);
  const [dirty, setDirty] = useState(false);
  const { busy, error, run } = useAction();
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty]); // eslint-disable-line

  useEffect(() => {
    api('/company/contacts').then((c) => setContacts(c.filter((x: any) => x.kind !== cfg.excludeKind)), () => {});
    api('/company/products').then((ps: any[]) => {
      setProducts(ps);
      // Brouillon rouvert : retrouve l'unité choisie (nom et coefficient enregistrés sur la ligne).
      setLines((ls) => ls.map((l, i) => {
        const saved = doc?.lines?.[i];
        const u = saved && Number(saved.unitFactor ?? 1) !== 1 ? ps.find((p) => p.id === l.productId)?.units?.find((x: any) => x.name === saved.unit && x.factor === Number(saved.unitFactor)) : null;
        return u ? { ...l, unitId: u.id } : l;
      }));
    }, () => {});
    if (movesStock) api('/company/stock/warehouses').then((w) => setWarehouses(w.filter((x: any) => !x.archived)), () => {});
  }, [cfg.excludeKind, movesStock]);
  const showWarehouse = warehouses.length > 1;

  // Listes de prix (fonctionnalité activée, ventes) : prix du client selon l'article, l'unité et la quantité.
  const [tariff, setTariff] = useState<Tariff | null>(null);
  const tariffReady = useRef(false);
  const catalogueOf = (p: any, unitId: string) => {
    const u = unitId ? p.units?.find((x: any) => x.id === unitId) : null;
    return u ? (scope === 'purchases' ? u.purchasePrice : u.salePrice) ?? Math.round(cfg.price(p) * u.factor) : cfg.price(p);
  };
  // Prix catalogue en FCFA, converti au cours pour un document en devise.
  const inCurrency = (xof: number) => (isFx && Number(rate) > 0 ? Math.round((xof / Number(rate)) * 100) / 100 : xof);
  const autoPrice = (p: any, unitId: string, quantity: number, tr: Tariff | null = tariff) =>
    inCurrency(scope === 'sales' ? tariffPrice(tr, p.id, unitId || null, quantity || 1, catalogueOf(p, unitId)) : catalogueOf(p, unitId));
  useEffect(() => {
    if (scope !== 'sales' || !has('price_lists')) return;
    const load = contactId ? api<any>(`/company/price-lists/for-contact/${contactId}`).then((r) => r.tariff as Tariff | null, () => null) : Promise.resolve(null);
    load.then((next) => {
      const prev = tariff;
      setTariff(next);
      // Client changé : les lignes encore au prix automatique prennent les prix du nouveau client (pas à l'ouverture d'un brouillon).
      if (tariffReady.current) {
        setLines((ls) => ls.map((l) => {
          const p = products.find((x) => x.id === l.productId);
          return p && Number(l.unitPrice) === autoPrice(p, l.unitId, Number(l.quantity), prev) ? { ...l, unitPrice: autoPrice(p, l.unitId, Number(l.quantity), next) } : l;
        }));
      }
      tariffReady.current = true;
    });
  }, [contactId]); // eslint-disable-line
  const editLines = (next: Line[]) => { setDirty(true); setLines(next); };
  const setLine = (i: number, patch: Partial<Line>) => editLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const pickProduct = (i: number, id: string) => {
    const p = products.find((x) => x.id === id);
    setLine(i, p ? { productId: p.id, description: p.name, unit: p.unit, unitPrice: autoPrice(p, '', Number(lines[i].quantity)), vatRate: p.vatRate, unitId: '' } : { productId: null, unitId: '' });
  };
  // Unités de mesure : vendre ou acheter dans une autre unité de l'article (prix de l'unité, sinon prix × coefficient).
  const pickUnit = (i: number, unitId: string) => {
    const p = products.find((x) => x.id === lines[i].productId);
    if (!p) return;
    const u = p.units?.find((x: any) => x.id === unitId);
    setLine(i, { unitId: u ? u.id : '', unit: u ? u.name : p.unit, unitPrice: autoPrice(p, u ? u.id : '', Number(lines[i].quantity)) });
  };
  // Quantité changée : une ligne restée au prix automatique suit le palier de la liste de prix.
  const setQuantity = (i: number, quantity: string) => {
    const l = lines[i]; const p = products.find((x) => x.id === l.productId);
    const keep = p && Number(l.unitPrice) === autoPrice(p, l.unitId, Number(l.quantity));
    setLine(i, { quantity, ...(keep ? { unitPrice: autoPrice(p, l.unitId, Number(quantity)) } : {}) });
  };
  const totals = lines.map((l) => lineTotals(l, isFx));
  const r2 = (n: number) => (isFx ? Math.round(n * 100) / 100 : n);
  const ht = r2(totals.reduce((s, t) => s + t.ht, 0));
  const vat = r2(totals.reduce((s, t) => s + t.vat, 0));

  const save = () => run(async () => {
    const body: any = {
      contactId, notes: notes || null,
      lines: lines.map(toLine).map(({ lotNumber, expiryDate, unitId, ...l }) => ({ ...l, ...(unitId ? { unitId } : {}), ...(scope === 'purchases' ? { lotNumber: lotNumber.trim() || null, expiryDate: expiryDate || null } : {}), quantity: Number(l.quantity), unitPrice: Number(l.unitPrice), discountPct: Number(l.discountPct || 0), discountAmount: Number(l.discountAmount || 0), unit: l.unit || null })),
      ...(limitKey ? { [limitKey]: limitDate || null } : {}),
      ...(isPurchaseInvoice ? { supplierRef: supplierRef || null, issueDate } : {}),
      ...(isCredit ? { restock } : {}),
      ...(isSalesOrder ? { customerRef: customerRef || null } : {}),
      ...(showWarehouse ? { warehouseId: warehouseId || null } : {}),
      ...(withSalesperson ? { salespersonId: salespersonId || null } : {}),
      ...(fxOn ? { currency, ...(isFx && !fixedRate ? { fxRate: Number(rate) || null } : {}) } : {}),
    };
    const saved = doc ? await api(`${cfg.base}/${doc.id}`, { method: 'PATCH', body }) : await api(cfg.base, { body: { ...body, type } });
    setDirty(false);
    onSaved(saved);
  });

  const limitLabel = {
    dueDate: `Échéance (vide : selon le délai de paiement du ${cfg.party})`, validUntil: 'Valable jusqu’au (vide : 30 jours)', expectedDate: 'Livraison prévue le (facultatif)',
    deliveryDate: 'Livraison prévue le (facultatif)',
  }[limitKey ?? 'dueDate'];
  const Party = cfg.party[0].toUpperCase() + cfg.party.slice(1);

  return (
    <form className="card form" onChange={() => setDirty(true)} onSubmit={(e) => { e.preventDefault(); save(); }}>
      <header><h2>{doc ? `${cfg.labels[type]} — brouillon` : cfg.newTitle(type)}</h2>
        <span className="small muted">{isCredit ? 'Réduisez les quantités ou les prix pour un avoir partiel.' : isPurchaseInvoice ? 'Recopiez la facture reçue du fournisseur.' : doc?.number ? `Numéro ${doc.number}, repris à la nouvelle émission.` : 'Le numéro définitif est attribué à la validation.'}</span></header>
      <Alert>{error}</Alert>
      <div className="grid2">
        <label className="field">{Party}
          <select className="input" required disabled={isCredit} value={contactId} onChange={(e) => pickContact(e.target.value)}>
            <option value="">— Choisir un {cfg.party} —</option>
            {contacts.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}
          </select>
          {!contacts.length && <span className="small muted" style={{ fontWeight: 400 }}>Aucun {cfg.party} : <Link href="/app/contacts">créez-en un d'abord</Link>.</span>}
          {tariff && <span className="small muted" style={{ fontWeight: 400 }}>Liste de prix : <b>{tariff.name}</b>{tariff.discountPct ? ` (remise générale ${tariff.discountPct} %)` : ''}</span>}
        </label>
        {withSalesperson && <label className="field">Commercial
          <select className="input" value={salespersonId} onChange={(e) => setSalespersonId(e.target.value)}>
            <option value="">— Aucun —</option>
            {salespeople.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            {salespersonId && !salespeople.some((p) => p.id === salespersonId) && <option value={salespersonId}>{seed?.salespersonName ?? 'Commercial inactif'}</option>}
          </select>
        </label>}
        {isSalesOrder && <Field label="Référence de commande du client (facultatif)" value={customerRef} onChange={(e) => setCustomerRef(e.target.value)} placeholder="Ex. son n° de bon de commande" />}
        {isPurchaseInvoice && <Field label="N° de la facture du fournisseur (obligatoire pour valider)" value={supplierRef} onChange={(e) => setSupplierRef(e.target.value)} placeholder="Ex. FV-2026/118" />}
        {isPurchaseInvoice && <Field label="Date de la facture du fournisseur" type="date" required max={today()} value={issueDate} onChange={(e) => setIssueDate(e.target.value)} />}
        {showWarehouse && <label className="field">{scope === 'sales' ? 'Livré depuis l’entrepôt' : 'Réceptionné dans l’entrepôt'}
          <select className="input" value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
            {warehouses.map((w) => <option key={w.id} value={w.isDefault ? '' : w.id}>{w.code} · {w.name}{w.isDefault ? ' (par défaut)' : ''}</option>)}
          </select>
        </label>}
        {fxOn && <label className="field">Devise
          <select className="input" value={currency} disabled={isCredit} onChange={(e) => pickCurrency(e.target.value)}>
            <option value="XOF">Franc CFA (FCFA)</option>
            {currencies.map((c) => <option key={c.code} value={c.code}>{c.code} · {c.name}</option>)}
          </select>
          {isFx && <span className="small muted" style={{ fontWeight: 400 }}>Prix saisis en {currency} ; la comptabilité reçoit les montants en FCFA au cours du document.</span>}
        </label>}
        {isFx && (fixedRate
          ? <div className="field">Cours<div className="small muted" style={{ fontWeight: 400, paddingTop: 8 }}>Parité fixe : {fxRateLabel(currencies.find((c) => c.code === currency).rate, currency)}</div></div>
          : <label className="field">Cours (FCFA pour 1 {currency})
            <input className="input" type="number" min="0" step="any" required disabled={isCredit} value={rate} onChange={(e) => setRate(e.target.value)} placeholder="Ex. 605,25" />
            {!rate && <span className="small muted" style={{ fontWeight: 400 }}>Aucun cours enregistré à cette date : saisissez celui du jour.</span>}
          </label>)}
        {limitKey && <label className="field">{limitLabel}
          <input className="input" type="date" value={limitDate} onChange={(e) => setLimitDate(e.target.value)} />
        </label>}
      </div>

      <div className="table-wrap"><table className="lines">
        <thead><tr><th style={{ minWidth: 170 }}>Article</th><th style={{ minWidth: 200 }}>Désignation</th><th className="n">Qté</th><th className="n">Prix unit. HT</th><th className="n">Remise</th><th>TVA</th><th className="n">Total HT</th><th></th></tr></thead>
        <tbody>
          {lines.map((l, i) => (
            <tr key={i}>
              <td><select className="input" value={l.productId ?? ''} onChange={(e) => pickProduct(i, e.target.value)} aria-label={`Article ligne ${i + 1}`}>
                <option value="">Saisie libre</option>{products.map((p) => <option key={p.id} value={p.id}>{p.code} · {p.name}{p.trackStock ? ` (stock : ${p.stockQty.toLocaleString('fr-FR')})` : ''}</option>)}
              </select>
              {isPurchaseInvoice && has('stock_lots') && products.find((p) => p.id === l.productId)?.trackLots && <div className="row" style={{ gap: 6, marginTop: 6, flexWrap: 'nowrap' }}>
                <input className="input" required placeholder="N° de lot" value={l.lotNumber} onChange={(e) => setLine(i, { lotNumber: e.target.value })} aria-label={`Numéro de lot ligne ${i + 1}`} style={{ width: 110 }} />
                <input className="input" type="date" value={l.expiryDate} onChange={(e) => setLine(i, { expiryDate: e.target.value })} aria-label={`Date limite ligne ${i + 1}`} title="Date limite (péremption)" style={{ width: 150 }} />
              </div>}</td>
              <td><input className="input" required value={l.description} onChange={(e) => setLine(i, { description: e.target.value })} aria-label={`Désignation ligne ${i + 1}`} /></td>
              <td><input className="input n" type="number" min="0.001" step="any" required value={l.quantity} onChange={(e) => setQuantity(i, e.target.value)} aria-label={`Quantité ligne ${i + 1}`} style={{ width: 80 }} />
                {has('units') && (() => { const p = products.find((x) => x.id === l.productId); return p?.units?.length ? (
                  <select className="input" value={l.unitId} onChange={(e) => pickUnit(i, e.target.value)} aria-label={`Unité ligne ${i + 1}`} title="Unité de la ligne" style={{ width: 96, marginTop: 6 }}>
                    <option value="">{p.unit || 'unité'}</option>{p.units.map((u: any) => <option key={u.id} value={u.id}>{u.name} ×{u.factor.toLocaleString('fr-FR')}</option>)}
                  </select>) : null; })()}</td>
              <td><input className="input n" type="number" min="0" step="any" required value={l.unitPrice} onChange={(e) => setLine(i, { unitPrice: e.target.value })} aria-label={`Prix ligne ${i + 1}`} style={{ width: 120 }} /></td>
              <td><div className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
                {inAmount(l)
                  ? <input className="input n" type="number" min="0" step="any" value={l.discountAmount} onChange={(e) => setLine(i, { discountAmount: e.target.value })} aria-label={`Remise ligne ${i + 1} en ${isFx ? currency : 'FCFA'}`} style={{ width: 100 }} />
                  : <input className="input n" type="number" min="0" max="100" step="any" value={l.discountPct} onChange={(e) => setLine(i, { discountPct: e.target.value })} aria-label={`Remise ligne ${i + 1} en %`} style={{ width: 70 }} />}
                <select className="input" value={inAmount(l) ? 'amount' : 'pct'} aria-label={`Type de remise ligne ${i + 1}`} style={{ minWidth: 76 }}
                  onChange={(e) => setLine(i, e.target.value === 'amount' ? { mode: 'amount', discountPct: 0 } as any : { mode: 'pct', discountAmount: 0 } as any)}>
                  <option value="pct">%</option><option value="amount">{isFx ? currency : 'FCFA'}</option></select>
              </div></td>
              <td><select className="input" value={l.vatRate} onChange={(e) => setLine(i, { vatRate: Number(e.target.value) })} aria-label={`TVA ligne ${i + 1}`} style={{ minWidth: 78 }}>{VAT_RATES.map((r) => <option key={r} value={r}>{r} %</option>)}</select></td>
              <td className="n" style={{ whiteSpace: 'nowrap' }}>{fmt(totals[i].ht)}</td>
              <td>{lines.length > 1 && <button type="button" className="btn sm danger" onClick={() => editLines(lines.filter((_, j) => j !== i))} aria-label={`Supprimer la ligne ${i + 1}`}>✕</button>}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <button type="button" className="btn" onClick={() => editLines([...lines, { ...EMPTY_LINE }])}>+ Ajouter une ligne</button>
        <dl className="totals"><dt>Total HT</dt><dd>{fmt(ht)}</dd><dt>TVA</dt><dd>{fmt(vat)}</dd><dt className="grand">Total TTC</dt><dd className="grand">{fmt(r2(ht + vat))}</dd>
          {isFx && Number(rate) > 0 && <><dt className="small muted">Soit environ</dt><dd className="small muted">{money((ht + vat) * Number(rate))}</dd></>}</dl>
      </div>
      {isCredit && <label className="row small"><input type="checkbox" checked={restock} onChange={(e) => setRestock(e.target.checked)} />
        Les marchandises de cet avoir reviennent en stock (décochez pour une simple remise de prix)</label>}
      <label className="field">{scope === 'purchases' ? 'Notes internes, conditions (facultatif)' : 'Conditions, mentions (facultatif)'}<textarea className="input" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
      <div className="row"><button className="btn primary" disabled={busy || !contactId}>{busy ? 'Enregistrement…' : 'Enregistrer le brouillon'}</button></div>
    </form>
  );
}
