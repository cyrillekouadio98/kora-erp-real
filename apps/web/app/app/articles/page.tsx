'use client';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { ACTIVITIES, date, DEFAULT_OPENING_COUNTERPART, money, VAT_RATES } from '@/lib/format';
import { CounterpartSelect } from '@/components/opening-counterpart';
import { useSession } from '@/components/session';
import { ImportButton } from '@/components/import';
import { productsImport } from '@/components/import-configs';
import { Alert, Field, Pill, useAction } from '@/components/ui';

const EMPTY = { kind: 'good', name: '', description: '', unit: 'unité', salePrice: 0, purchasePrice: '', vatRate: 18, barcode: '', categoryId: '', posAvailable: true, siteId: 'auto' };
const FIELDS = Object.keys(EMPTY) as (keyof typeof EMPTY)[];

/** Le module s'adapte à l'activité de l'entreprise (fiche entreprise) : libellés, type par défaut, colonnes et champs. */
const MODES = {
  trade: { title: 'Articles', create: 'Nouvel article', one: 'article', empty: { kind: 'good', unit: 'unité' }, units: 'unité, sac, carton, kg, litre…',
    price: 'Prix de vente HT (FCFA)', cost: "Prix d'achat HT", none: 'Aucun article pour l’instant. Créez vos marchandises pour suivre leur stock et votre marge, et les retrouver dans vos devis et factures.',
    kinds: { good: 'Marchandise (stockée)', service: 'Service (livraison, installation…)' } },
  services: { title: 'Prestations', create: 'Nouvelle prestation', one: 'prestation', empty: { kind: 'service', unit: 'forfait' }, units: 'heure, jour, forfait, mois…',
    price: 'Tarif HT (FCFA)', cost: 'Coût de revient HT (facultatif)', none: 'Aucune prestation pour l’instant. Créez vos prestations et leurs tarifs pour les retrouver dans vos devis et factures.',
    kinds: { good: 'Bien (marchandise)', service: 'Prestation de service' } },
  mixed: { title: 'Articles', create: 'Nouvel article', one: 'article', empty: { kind: 'good', unit: 'unité' }, units: 'unité, sac, kg, heure…',
    price: 'Prix de vente HT (FCFA)', cost: "Prix d'achat HT (facultatif)", none: 'Aucun article pour l’instant. Créez vos produits et services pour les retrouver dans vos devis et factures.',
    kinds: { good: 'Bien (marchandise)', service: 'Service' } },
} as const;
/** Marge unitaire et taux de marque, quand le prix d'achat est connu. */
const margin = (p: { salePrice: number; purchasePrice: number | null }) => (p.purchasePrice == null ? null : { value: p.salePrice - p.purchasePrice, rate: p.salePrice > 0 ? ((p.salePrice - p.purchasePrice) / p.salePrice) * 100 : null });

export default function ProductsPage() {
  const { can, ctx, has } = useSession();
  const writable = !ctx?.readOnly;
  const activity = ctx?.company.activity ?? 'mixed';
  const m = MODES[activity] ?? MODES.mixed;
  const blank = { ...EMPTY, ...m.empty };
  const [rows, setRows] = useState<any[] | null>(null);
  const [q, setQ] = useState('');
  const [archived, setArchived] = useState('false');
  const [edit, setEdit] = useState<any>(null);
  const [nextCode, setNextCode] = useState('');
  const [categories, setCategories] = useState<any[]>([]);
  const [catEdit, setCatEdit] = useState<any>(null);
  const loadCategories = useCallback(() => api<any>('/company/product-categories').then((r) => { setCategories(r.categories); return r; }, () => null), []);
  useEffect(() => { loadCategories(); }, [loadCategories]);
  const { busy, error, run } = useAction();
  const params = new URLSearchParams({ archived, ...(q.trim() ? { q: q.trim() } : {}) }).toString();

  const load = useCallback(() => run(async () => setRows(await api(`/company/products?${params}`))), [params]); // eslint-disable-line
  useEffect(() => { const h = setTimeout(load, 250); return () => clearTimeout(h); }, [load]);
  // Nouvel article : aperçu du code qu'il recevra (attribué à l'enregistrement).
  const creating = !!edit && !edit.id;
  // Stock initial saisi avec l'article : réservé à qui administre les stocks ; entrepôt au choix s'il y en a plusieurs.
  const canOpening = can('stock.admin');
  // Plusieurs sites : un article peut être réservé à l'un d'eux (il n'est alors proposé que là).
  const sites = ctx?.sites ?? [];
  const multiSite = sites.length > 1;
  const siteName = (id: string | null) => sites.find((x) => x.id === id)?.name;
  const [warehouses, setWarehouses] = useState<any[]>([]);
  // Site qui donnera son code au nouvel article (même règle que l'API) : choisi, sinon celui de l'entrepôt du stock initial.
  const codeSite = !creating || !multiSite ? null : edit.siteId !== 'auto' ? (edit.siteId || null)
    : edit.kind === 'good' && Number(edit.openingQty) > 0
      ? (warehouses.find((w) => w.id === edit.openingWarehouse)?.siteId ?? ctx?.siteId ?? sites.find((x) => x.isDefault)?.id ?? null) : null;
  useEffect(() => {
    if (!creating) return;
    setNextCode('');
    api(`/company/products/next-code${codeSite ? `?siteId=${codeSite}` : ''}`).then((r) => setNextCode(r.code), () => {});
  }, [creating, codeSite]);
  useEffect(() => { if (edit && canOpening && !warehouses.length) api('/company/stock/warehouses').then((r: any[]) => setWarehouses(r.filter((w) => !w.archived)), () => {}); }, [!!edit, canOpening]); // eslint-disable-line react-hooks/exhaustive-deps
  // Modification d'une marchandise : stock initial déjà saisi (affiché) ou, sans aucun mouvement, encore saisissable.
  const [history, setHistory] = useState<{ opening: any | null; moves: number; stockQty: number } | null>(null);
  useEffect(() => {
    setHistory(null);
    if (edit?.id && edit.kind === 'good' && can('stock.read')) {
      api(`/company/stock/${edit.id}/movements`).then((r: any) => setHistory({
        opening: r.movements.find((m: any) => m.reason === 'opening') ?? null, moves: r.movements.length, stockQty: r.product.stock_qty,
      }), () => {});
    }
  }, [edit?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const openingEditable = edit?.kind === 'good' && canOpening && (!edit?.id || history?.moves === 0);

  const save = () => run(async () => {
    const body: any = Object.fromEntries(FIELDS.map((k) => [k, edit[k]]));
    body.purchasePrice = body.purchasePrice === '' || body.purchasePrice === null ? null : Number(body.purchasePrice);
    body.barcode = body.barcode?.trim() || null;
    body.categoryId = body.categoryId || null;
    if (!multiSite) delete body.siteId; else if (body.siteId === 'auto') delete body.siteId; else body.siteId = body.siteId || null;
    if (openingEditable && Number(edit.openingQty) > 0) {
      body.openingStock = { quantity: Number(edit.openingQty), warehouseId: edit.openingWarehouse || null, counterpart: edit.openingCounterpart || DEFAULT_OPENING_COUNTERPART,
        ...(edit.openingCost !== '' && edit.openingCost != null ? { unitCost: Number(edit.openingCost) } : {}) };
    }
    if (edit.id) await api(`/company/products/${edit.id}`, { method: 'PATCH', body }); else await api('/company/products', { body });
    // Unités de mesure (fonctionnalité activée) : enregistrées avec l'article existant.
    if (edit.id && edit.units && has('units')) {
      await api(`/company/products/${edit.id}/units`, { method: 'PUT', body: { units: edit.units.filter((u: any) => u.name.trim()).map((u: any) => ({ ...(u.id ? { id: u.id } : {}), name: u.name.trim(), factor: Number(u.factor),
        salePrice: u.salePrice === '' || u.salePrice == null ? null : Number(u.salePrice), purchasePrice: u.purchasePrice === '' || u.purchasePrice == null ? null : Number(u.purchasePrice) })) } });
    }
    setEdit(null); await load();
  });
  // Suppression : seulement un article jamais utilisé ; sinon l'API répond qu'il faut l'archiver.
  const remove = (p: any) => {
    if (!window.confirm(`Supprimer définitivement « ${p.name} » (${p.code}) ?\n\nPossible seulement s'il n'a jamais servi (aucun devis, facture, achat ni mouvement de stock). Cette action ne peut pas être annulée.`)) return;
    run(async () => { await api(`/company/products/${p.id}`, { method: 'DELETE' }); await load(); });
  };
  const toggleArchive = (p: any) => run(async () => { await api(`/company/products/${p.id}/${p.archivedAt ? 'restore' : 'archive'}`, { body: {} }); await load(); });
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setEdit({ ...edit, [k]: e.target.value });

  const trade = activity === 'trade', services = activity === 'services';
  // Une entreprise de services ne voit le type et le stock que si elle a malgré tout des biens.
  const showType = !services || !!rows?.some((p) => p.kind === 'good');
  const showStock = !services || !!rows?.some((p) => p.trackStock);
  const cols = 6 + (showType ? 1 : 0) + (showStock ? 1 : 0) + (trade ? 2 : 0);
  const editMargin = edit && trade && edit.kind === 'good' && edit.purchasePrice !== '' && edit.purchasePrice != null ? margin({ salePrice: Number(edit.salePrice), purchasePrice: Number(edit.purchasePrice) }) : null;

  return (
    <>
      <div className="page-head">
        <div><h1>{m.title}</h1>
          <p className="small muted" style={{ margin: '4px 0 0' }}>Activité : {ACTIVITIES[activity][0]}{can('settings.read') && <> · <Link href="/app/entreprise">modifier dans la fiche entreprise</Link></>}</p></div>
        {can('products.create') && writable && <div className="row">
          <ImportButton config={productsImport(activity)} onDone={load} />
          {can('products.update') && <button className="btn" onClick={() => run(async () => { const r = await loadCategories(); setCatEdit({ list: r?.categories ?? [], accounts: r, name: '' }); })}>Catégories</button>}
          <button className="btn primary" onClick={() => setEdit({ ...blank })}>{m.create}</button>
        </div>}
      </div>
      <Alert>{!edit && error}</Alert>
      <div className="row">
        <div style={{ flex: 2, minWidth: 220 }}><Field label="Rechercher" type="search" placeholder="Nom, code, description…" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        <label className="field" style={{ flex: 1, minWidth: 130 }}>Affichage
          <select className="input" value={archived} onChange={(e) => setArchived(e.target.value)}><option value="false">Actifs</option><option value="true">Archivés</option><option value="all">Tous</option></select>
        </label>
      </div>
      <div className="table-wrap"><table>
        <thead><tr><th>Code</th><th>Désignation</th>{showType && <th>Type</th>}{trade && <th className="n">Prix d&apos;achat HT</th>}<th className="n">{services ? 'Tarif HT' : 'Prix de vente HT'}</th>{trade && <th className="n">Marge</th>}<th className="n">TVA</th><th className="n">Prix TTC</th>{showStock && <th className="n">Stock</th>}<th></th></tr></thead>
        <tbody>
          {rows?.map((p) => { const mg = margin(p); return (
            <tr key={p.id} style={p.archivedAt ? { opacity: .6 } : undefined}>
              <td style={{ whiteSpace: 'nowrap' }}><code className="k">{p.code}</code></td>
              <td><b>{p.name}</b>{p.archivedAt && <> <Pill>Archivé</Pill></>}<div className="small muted">par {p.unit}{p.barcode ? ` · ${p.barcode}` : ''}{p.description ? ` · ${p.description}` : ''}</div>{multiSite && <div className="small muted">{p.siteId ? <>Site : <b>{siteName(p.siteId) ?? 'autre site'}</b></> : 'Tous les sites'}</div>}</td>
              {showType && <td><Pill tone={p.kind === 'good' ? 'ok' : 'mute'}>{p.kind === 'good' ? (trade ? 'Marchandise' : 'Bien') : (services ? 'Prestation' : 'Service')}</Pill></td>}
              {trade && <td className="n" style={{ whiteSpace: 'nowrap' }}>{p.purchasePrice == null ? <span className="muted">—</span> : money(p.purchasePrice)}</td>}
              <td className="n" style={{ whiteSpace: 'nowrap' }}>{money(p.salePrice)}</td>
              {trade && <td className="n" style={{ whiteSpace: 'nowrap' }}>{mg ? <span style={mg.value < 0 ? { color: 'var(--crit)' } : undefined}>{money(mg.value)}{mg.rate != null && <div className="small muted">{mg.rate.toLocaleString('fr-FR', { maximumFractionDigits: 1 })} %</div>}</span> : <span className="muted">—</span>}</td>}
              <td className="n">{p.vatRate} %</td>
              <td className="n" style={{ whiteSpace: 'nowrap' }}>{money(p.salePrice * (1 + p.vatRate / 100))}</td>
              {showStock && <td className="n" style={{ whiteSpace: 'nowrap' }}>{p.trackStock ? <Link href="/app/stocks">{p.stockQty.toLocaleString('fr-FR')} {p.unit}</Link> : <span className="muted">—</span>}</td>}
              <td className="n"><div className="row" style={{ justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
                {writable && can('products.update') && !p.archivedAt && <button className="btn sm" onClick={() => setEdit({ ...Object.fromEntries(FIELDS.map((k) => [k, p[k] ?? EMPTY[k]])), siteId: p.siteId ?? '', id: p.id, code: p.code, ...(p.units ? { units: p.units.map((u: any) => ({ ...u, salePrice: u.salePrice ?? '', purchasePrice: u.purchasePrice ?? '' })) } : {}) })}>Modifier</button>}
                {writable && can('products.cancel') && <button className={`btn sm${p.archivedAt ? '' : ' danger'}`} disabled={busy} onClick={() => toggleArchive(p)}>{p.archivedAt ? 'Restaurer' : 'Archiver'}</button>}
                {writable && can('products.cancel') && <button className="btn sm danger" disabled={busy} onClick={() => remove(p)}>Supprimer</button>}
              </div></td>
            </tr>
          ); })}
          {rows && !rows.length && <tr><td colSpan={cols} className="muted" style={{ textAlign: 'center', padding: 28 }}>
            {q || archived !== 'false' ? `Aucun${services ? 'e prestation' : ' article'} ne correspond à ces critères.` : m.none}
          </td></tr>}
        </tbody>
      </table></div>

      {edit && (
        <div className="modal-back" onClick={() => setEdit(null)}>
          <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); save(); }}>
            <h2>{edit.id ? `Modifier ${edit.code}` : m.create}</h2>
            <Alert>{error}</Alert>
            <div className="grid2">
              <Field label="Désignation" required minLength={2} value={edit.name} onChange={set('name')} placeholder={services ? 'Ex. Maintenance informatique' : trade ? 'Ex. Huile végétale 5 L' : undefined} />
              {/* Services : le type n'est proposé que pour un bien déjà existant. */}
              {(!services || edit.kind === 'good') && <label className="field">Type
                <select className="input" value={edit.kind} onChange={set('kind')}><option value="good">{m.kinds.good}</option><option value="service">{m.kinds.service}</option></select>
              </label>}
              <label className="field">Code (automatique)
                <span className="input contact-code">{edit.id ? edit.code : (nextCode || '…')}{!edit.id && <span className="small muted"> attribué à l&apos;enregistrement</span>}</span></label>
              <Field label="Unité" value={edit.unit} onChange={set('unit')} placeholder={m.units} />
              <label className="field">Catégorie (onglet de la caisse)
                <select className="input" value={edit.categoryId ?? ''} onChange={(e) => {
                  const c = categories.find((x) => x.id === e.target.value);
                  // Nouvel article : la catégorie propose sa TVA et son unité.
                  setEdit({ ...edit, categoryId: e.target.value, ...(!edit.id && c ? { vatRate: c.vatRate, unit: c.unit } : {}) });
                }}>
                  <option value="">Sans catégorie</option>{categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
              <label className="row small" style={{ alignSelf: 'end', minHeight: 40 }}><input type="checkbox" checked={edit.posAvailable !== false} onChange={(e) => setEdit({ ...edit, posAvailable: e.target.checked })} /> Proposé à la caisse</label>
              {edit.kind === 'good' && <Field label="Code-barres (scanné à la caisse)" value={edit.barcode ?? ''} onChange={set('barcode')} placeholder="Ex. 6151100000017" pattern="[A-Za-z0-9._\-]*" maxLength={40} />}
              {trade && edit.kind === 'good' && <Field label={m.cost} type="number" min={0} step="any" value={edit.purchasePrice ?? ''} onChange={set('purchasePrice')} />}
              <Field label={edit.kind === 'service' && !services ? 'Prix de vente HT (FCFA)' : m.price} type="number" min={0} step="any" required value={edit.salePrice} onChange={set('salePrice')} />
              <label className="field">TVA
                <select className="input" value={edit.vatRate} onChange={set('vatRate')}>{VAT_RATES.map((r) => <option key={r} value={r}>{r === 18 ? '18 % (taux normal)' : r === 9 ? '9 % (taux réduit)' : '0 % (exonéré)'}</option>)}</select>
              </label>
              {multiSite && <label className="field">Site
                <select className="input" value={edit.siteId ?? ''} onChange={set('siteId')}>
                  {!edit.id && <option value="auto">Automatique (site du stock initial)</option>}
                  <option value="">Tous les sites</option>{sites.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
                <span className="small muted">{edit.siteId === 'auto' ? "Avec un stock initial, l'article n'est visible que sur le site de son entrepôt ; sans stock, sur tous les sites." : edit.siteId ? 'Visible seulement sur ce site.' : 'Visible sur tous les sites.'}</span></label>}
              {!(trade && edit.kind === 'good') && <Field label={trade ? "Coût d'achat HT (facultatif)" : m.cost} type="number" min={0} step="any" value={edit.purchasePrice ?? ''} onChange={set('purchasePrice')} />}
            </div>
            {has('units') && edit.id && edit.kind === 'good' && edit.units && <fieldset style={{ border: 0, padding: 0, margin: 0, display: 'grid', gap: 6 }}>
              <legend className="small" style={{ fontWeight: 600, marginBottom: 6 }}>Autres unités de vente et d&apos;achat</legend>
              <p className="small muted" style={{ margin: 0 }}>Le stock reste compté en <b>{edit.unit || 'unités'}</b>. Exemple : un sac de 50 {edit.unit || 'unités'} se vend et s&apos;achète au sac, le stock bouge de 50. Le coefficient d&apos;une unité déjà enregistrée ne change plus.</p>
              {edit.units.map((u: any, i: number) => {
                const setU = (patch: any) => setEdit({ ...edit, units: edit.units.map((x: any, j: number) => (j === i ? { ...x, ...patch } : x)) });
                return <div key={u.id ?? `n${i}`} className="row" style={{ gap: 6, alignItems: 'end' }}>
                  <Field label="Unité" required value={u.name} onChange={(e) => setU({ name: e.target.value })} placeholder="sac" style={{ width: 110 }} />
                  <Field label={`= combien de ${edit.unit || 'unités'}`} type="number" min="0.000001" step="any" required disabled={!!u.id} value={u.factor} onChange={(e) => setU({ factor: e.target.value })} style={{ width: 130 }} />
                  <Field label="Prix de vente HT" type="number" min={0} step="any" value={u.salePrice} onChange={(e) => setU({ salePrice: e.target.value })} placeholder={edit.salePrice && u.factor ? String(Math.round(Number(edit.salePrice) * Number(u.factor))) : ''} style={{ width: 140 }} />
                  {trade && <Field label="Prix d'achat HT" type="number" min={0} step="any" value={u.purchasePrice} onChange={(e) => setU({ purchasePrice: e.target.value })} placeholder={edit.purchasePrice && u.factor ? String(Math.round(Number(edit.purchasePrice) * Number(u.factor))) : ''} style={{ width: 140 }} />}
                  <button type="button" className="btn sm danger" onClick={() => setEdit({ ...edit, units: edit.units.filter((_: any, j: number) => j !== i) })} aria-label={`Retirer l'unité ${u.name}`}>✕</button>
                </div>;
              })}
              <div><button type="button" className="btn sm" onClick={() => setEdit({ ...edit, units: [...edit.units, { name: '', factor: '', salePrice: '', purchasePrice: '' }] })}>+ Ajouter une unité</button></div>
              <p className="small muted" style={{ margin: 0 }}>Prix vides : prix de l&apos;article × coefficient.</p>
            </fieldset>}
            {editMargin && <p className="small" style={{ margin: 0 }}>Marge unitaire : <b style={editMargin.value < 0 ? { color: 'var(--crit)' } : undefined}>{money(editMargin.value)}</b>{editMargin.rate != null && <> ({editMargin.rate.toLocaleString('fr-FR', { maximumFractionDigits: 1 })} % du prix de vente)</>}</p>}
            {edit.kind === 'good' && edit.id && history && !openingEditable && <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
              <legend className="small" style={{ fontWeight: 600, marginBottom: 6 }}>Stock initial</legend>
              {history.opening
                ? <p className="small" style={{ margin: 0 }}><b>{history.opening.quantity.toLocaleString('fr-FR')} {edit.unit}</b> à {money(history.opening.quantity ? history.opening.value / history.opening.quantity : 0)} l&apos;unité, soit {money(history.opening.value)} — {history.opening.warehouseName}, le {date(history.opening.date)}</p>
                : <p className="small" style={{ margin: 0 }}>{history.moves ? 'Aucun stock initial : le stock de cet article vient de ses achats, ventes et bons.' : 'Aucun stock initial saisi.'}</p>}
              <p className="small muted" style={{ margin: '4px 0 0' }}>Stock actuel : <b>{history.stockQty.toLocaleString('fr-FR')} {edit.unit}</b>. Le stock initial ne se modifie plus une fois l&apos;article mouvementé : corrigez le stock par un inventaire dans <Link href="/app/stocks">Stocks</Link>.</p>
            </fieldset>}
            {edit.kind === 'good' && (!edit.id || (history && openingEditable)) && (canOpening ? <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
              <legend className="small" style={{ fontWeight: 600, marginBottom: 6 }}>Stock initial (facultatif)</legend>
              <div className="grid2">
                <Field label={`Quantité en stock${edit.unit ? ` (${edit.unit})` : ''}`} type="number" min={0} step="any" value={edit.openingQty ?? ''} onChange={set('openingQty')} placeholder="0" />
                <Field label="Coût unitaire HT (FCFA)" type="number" min={0} step="any" value={edit.openingCost ?? ''} onChange={set('openingCost')}
                  placeholder={edit.purchasePrice !== '' && edit.purchasePrice != null ? `${edit.purchasePrice} (prix d'achat)` : "Prix d'achat"} />
                {warehouses.length > 1 && <label className="field">Entrepôt<select className="input" value={edit.openingWarehouse ?? ''} onChange={(e) => { const w = warehouses.find((x) => x.id === e.target.value); setEdit({ ...edit, openingWarehouse: e.target.value, ...(w && edit.siteId && edit.siteId !== 'auto' ? { siteId: w.siteId } : {}) }); }}>
                  <option value="">Entrepôt du site</option>{warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}{w.siteName ? ` — ${w.siteName}` : ''}</option>)}</select></label>}
              </div>
              {Number(edit.openingQty) > 0 && <CounterpartSelect label="Origine du stock (contrepartie comptable)" value={edit.openingCounterpart || DEFAULT_OPENING_COUNTERPART} onChange={(v) => setEdit({ ...edit, openingCounterpart: v })} />}
              <p className="small muted" style={{ margin: '4px 0 0' }}>Les quantités déjà en rayon ou en magasin. Le coût unitaire reprend le prix d&apos;achat s&apos;il n&apos;est pas saisi. Ensuite, le stock évolue avec les achats, les ventes et les inventaires.</p>
            </fieldset> : <p className="small muted" style={{ margin: 0 }}>Le stock de cette marchandise se suit dans Stocks : le stock initial s&apos;y saisit après l&apos;enregistrement.</p>)}
            <label className="field">Description<textarea className="input" rows={2} value={edit.description ?? ''} onChange={set('description')} /></label>
            <div className="row"><button className="btn primary" disabled={busy}>Enregistrer</button><button type="button" className="btn" onClick={() => setEdit(null)}>Annuler</button></div>
          </form>
        </div>
      )}
      {catEdit && (
        <div className="modal-back" onClick={() => setCatEdit(null)}>
          <div className="modal" style={{ width: 'min(1100px, 100%)' }} onClick={(e) => e.stopPropagation()}>
            <h2 style={{ margin: 0 }}>Catégories d’articles</h2>
            <p className="small muted" style={{ margin: 0 }}>Chaque catégorie donne ses valeurs aux articles qu’on y crée (nature, TVA, unité) et ses comptes SYSCOHADA aux ventes et aux achats. Changer une TVA ne modifie pas les articles déjà créés.</p>
            <Alert>{error}</Alert>
            <div className="table-wrap"><table style={{ minWidth: 980 }}>
              <thead><tr><th>Nom</th><th>Nature</th><th>TVA</th><th>Unité</th><th>Compte de vente</th><th>Compte d’achat</th><th className="n">Articles</th><th></th></tr></thead>
              <tbody>{catEdit.list.map((c: any, i: number) => {
                const upd = (patch: any) => setCatEdit({ ...catEdit, list: catEdit.list.map((x: any, j: number) => (j === i ? { ...x, ...patch, dirty: true } : x)) });
                return (
                  <tr key={c.id}>
                    <td><input className="input" style={{ minWidth: 150 }} value={c.name} maxLength={40} onChange={(e) => upd({ name: e.target.value })} aria-label="Nom" /></td>
                    <td><select className="input" style={{ minWidth: 90 }} value={c.kind} onChange={(e) => upd({ kind: e.target.value })} aria-label="Nature"><option value="good">Bien</option><option value="service">Service</option></select></td>
                    <td><select className="input" style={{ minWidth: 76 }} value={c.vatRate} onChange={(e) => upd({ vatRate: Number(e.target.value) })} aria-label="TVA">{VAT_RATES.map((r) => <option key={r} value={r}>{r} %</option>)}</select></td>
                    <td><input className="input" style={{ width: 90 }} value={c.unit} maxLength={20} onChange={(e) => upd({ unit: e.target.value })} aria-label="Unité" /></td>
                    <td><select className="input" value={c.salesAccount} onChange={(e) => upd({ salesAccount: e.target.value })} aria-label="Compte de vente">{Object.entries(catEdit.accounts?.salesAccounts ?? {}).map(([k, v]: any) => <option key={k} value={k}>{k} {v}</option>)}</select></td>
                    <td><select className="input" value={c.purchaseAccount} onChange={(e) => upd({ purchaseAccount: e.target.value })} aria-label="Compte d’achat">{Object.entries(catEdit.accounts?.purchaseAccounts ?? {}).map(([k, v]: any) => <option key={k} value={k}>{k} {v}</option>)}</select></td>
                    <td className="n">{c.products}</td>
                    <td className="n" style={{ whiteSpace: 'nowrap' }}>
                      {c.dirty && <button className="btn sm primary" disabled={busy} onClick={() => run(async () => {
                        const r = await api(`/company/product-categories/${c.id}`, { method: 'PATCH', body: { name: c.name, kind: c.kind, vatRate: c.vatRate, unit: c.unit, salesAccount: c.salesAccount, purchaseAccount: c.purchaseAccount } });
                        setCatEdit({ ...catEdit, list: catEdit.list.map((x: any, j: number) => (j === i ? r : x)) }); loadCategories();
                      })}>Enregistrer</button>}{' '}
                      <button className="btn sm" disabled={busy} onClick={() => run(async () => { await api(`/company/product-categories/${c.id}`, { method: 'PATCH', body: { archived: true } }); setCatEdit({ ...catEdit, list: catEdit.list.filter((_: any, j: number) => j !== i) }); loadCategories(); })}>Archiver</button>
                    </td>
                  </tr>
                );
              })}
              {!catEdit.list.length && <tr><td colSpan={8} className="muted" style={{ textAlign: 'center', padding: 20 }}>Aucune catégorie.</td></tr>}</tbody>
            </table></div>
            <form className="row" onSubmit={(e) => { e.preventDefault(); run(async () => { const c = await api('/company/product-categories', { body: { name: catEdit.name } }); setCatEdit({ ...catEdit, list: [...catEdit.list, c], name: '' }); loadCategories(); }); }}>
              <input className="input" style={{ flex: 1, minWidth: 180 }} value={catEdit.name} maxLength={40} onChange={(e) => setCatEdit({ ...catEdit, name: e.target.value })} placeholder="Nouvelle catégorie (ex. Boissons)" aria-label="Nouvelle catégorie" />
              <button className="btn" disabled={busy || !catEdit.name.trim()}>Ajouter</button>
              <button type="button" className="btn" onClick={() => setCatEdit(null)}>Fermer</button>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
