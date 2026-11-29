'use client';
import { useEffect, useRef, useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import { VAT_RATES } from '@/lib/format';
import { isOffline, newUuid, productQueueAdd } from '@/lib/pos-offline';
import { CameraScan } from '@/components/pos-scan';
import { useSession } from '@/components/session';

const UNITS = ['Unité', 'kg', 'sac', 'carton', 'litre', 'paquet', 'bouteille', 'boîte'];
const digits = (v: string) => v.replace(/\D/g, '').replace(/^0+(?=\d)/, '').slice(0, 12);
const thousands = (v: string) => (v ? Number(v).toLocaleString('fr-FR') : '');

/** Clé de contrôle EAN-13 (même calcul que l'API). */
function ean13(d12: string) { const sum = [...d12].reduce((a, c, i) => a + Number(c) * (i % 2 ? 3 : 1), 0); return d12 + String((10 - (sum % 10)) % 10); }

/** Photo réduite sur le téléphone (800 px au plus, JPEG) avant l'envoi : quelques dizaines de kilo-octets. */
async function compress(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((ok, ko) => { const i = new Image(); i.onload = () => ok(i); i.onerror = ko; i.src = url; });
    const scale = Math.min(1, 800 / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
    c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
    for (const q of [0.8, 0.65, 0.5, 0.35]) { const d = c.toDataURL('image/jpeg', q); if (d.length < 380_000) return d; }
    return c.toDataURL('image/jpeg', 0.25);
  } finally { URL.revokeObjectURL(url); }
}

const EMPTY = { name: '', price: '', categoryId: '', barcode: '', trackStock: true, qty: 0, photo: '' as string, purchasePrice: '', supplierId: '', unit: '', minStock: '', trackLots: false, vatRate: '' as string | number };

/**
 * Nouvel article depuis la caisse, pensé pour le téléphone : nom, prix TTC, catégorie, code-barres et stock ;
 * le reste vient de la catégorie (TVA, unité, comptes). Sans réseau, l'article est gardé sur l'appareil et
 * envoyé au retour du réseau, avant les ventes qui l'utilisent.
 */
export function NewProductScreen({ config, catalog, online, barcode, onClose, onSaved }: {
  config: { id: string; name: string }; catalog: any[]; online: boolean; barcode?: string;
  onClose: () => void; onSaved: (item: any, opts: { again: boolean }) => void;
}) {
  const { has, ctx } = useSession();
  const [f, setF] = useState({ ...EMPTY, barcode: barcode ?? '' });
  const [categories, setCategories] = useState<any[]>([]);
  const [code, setCode] = useState('');
  const [more, setMore] = useState(false);
  const [suppliers, setSuppliers] = useState<any[] | null>(null);
  const [newCat, setNewCat] = useState<string | null>(null);
  const [scan, setScan] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const nameRef = useRef<HTMLInputElement>(null);
  const cat = categories.find((c) => c.id === f.categoryId);
  const set = (patch: Partial<typeof f>) => setF((x) => ({ ...x, ...patch }));

  // Catégories : celles de l'entreprise ; sans réseau, celles connues par le catalogue de la caisse.
  const loadMeta = () => {
    api<any>('/company/product-categories').then((r) => setCategories(r.categories), () => {
      const seen = new Map<string, any>();
      for (const p of catalog) if (p.categoryId && !seen.has(p.categoryId)) seen.set(p.categoryId, { id: p.categoryId, name: p.category, vatRate: p.vatRate, unit: p.unit, kind: p.kind });
      setCategories([...seen.values()]);
    });
    api<any>('/company/products/next-code').then((r) => setCode(r.code), () => setCode('sync'));
  };
  useEffect(() => { loadMeta(); nameRef.current?.focus(); }, []); // eslint-disable-line
  useEffect(() => { if (more && suppliers === null) api<any[]>('/company/contacts?kind=supplier').then(setSuppliers, () => setSuppliers([])); }, [more]); // eslint-disable-line

  const pickPhoto = async (file?: File | null) => { if (!file) return; try { set({ photo: await compress(file) }); } catch { setError('Photo illisible : essayez une autre image.'); } };
  const generate = async () => {
    setError('');
    try { set({ barcode: (await api<any>('/company/products/new-barcode')).barcode }); }
    catch (e) {
      if (!isOffline(e)) { setError(errorMessage(e)); return; }
      // Sans réseau : code interne tiré sur l'appareil, vérifié à la synchronisation.
      let c = ''; do c = ean13(`20${Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => b % 10).join('')}`); while (catalog.some((p) => p.barcode === c));
      set({ barcode: c });
    }
  };
  const addCategory = async () => {
    const name = (newCat ?? '').trim();
    if (!name) return;
    setError('');
    try { const c = await api<any>('/company/product-categories', { body: { name } }); setCategories((x) => [...x, c]); set({ categoryId: c.id, vatRate: '' }); setNewCat(null); }
    catch (e) { setError(isOffline(e) ? 'Une nouvelle catégorie demande le réseau : enregistrez l’article sans catégorie, vous la choisirez plus tard dans Articles.' : errorMessage(e)); }
  };

  const save = async (again: boolean) => {
    setError(''); setSaved('');
    if (f.name.trim().length < 2) { setError('Indiquez le nom de l’article (2 caractères au moins).'); nameRef.current?.focus(); return; }
    if (f.price === '') { setError('Indiquez le prix de vente TTC.'); return; }
    if (f.barcode && catalog.some((p) => p.barcode === f.barcode)) { setError(`Le code-barres ${f.barcode} est déjà celui de « ${catalog.find((p) => p.barcode === f.barcode).name} ».`); return; }
    const vatRate = f.vatRate !== '' ? Number(f.vatRate) : cat ? Number(cat.vatRate) : 18;
    const service = cat?.kind === 'service';
    const body: any = {
      id: newUuid(), name: f.name.trim(), priceTtc: Number(f.price), categoryId: f.categoryId || null, barcode: f.barcode || null, trackStock: !service && f.trackStock, configId: config.id,
      ...(!service && f.trackStock && f.qty > 0 ? { openingQty: f.qty } : {}),
      ...(f.purchasePrice !== '' ? { purchasePrice: Number(f.purchasePrice) } : {}), ...(f.supplierId ? { supplierId: f.supplierId } : {}), ...(f.unit ? { unit: f.unit } : {}),
      ...(f.minStock !== '' ? { minStock: Number(f.minStock) } : {}), ...(f.trackLots ? { trackLots: true } : {}), ...(f.vatRate !== '' ? { vatRate } : {}),
    };
    const item = { id: body.id, code: '', barcode: body.barcode, name: body.name, kind: service ? 'service' : 'good', unit: f.unit || cat?.unit || 'Unité', category: cat?.name ?? null, categoryId: body.categoryId,
      vatRate, price: body.priceTtc, stock: body.trackStock ? (body.openingQty ?? 0) : null, photo: null as string | null };
    setBusy(true);
    try {
      const p = await api<any>('/company/products/quick', { body });
      item.code = p.code;
      if (f.photo) { try { item.photo = (await api<any>(`/company/products/${p.id}/photo`, { method: 'PUT', body: { photo: f.photo } })).photo; } catch { /* la photo se remettra depuis Articles */ } }
    } catch (e) {
      if (!isOffline(e)) { setError(errorMessage(e)); setBusy(false); return; }
      await productQueueAdd({ id: body.id, body, photo: f.photo || null, name: body.name, createdAt: new Date().toISOString() });
      item.code = 'hors ligne';
    }
    setBusy(false);
    onSaved(item, { again });
    if (again) { setF({ ...EMPTY }); setSaved(`« ${item.name} » enregistré.`); loadMeta(); nameRef.current?.focus(); }
  };

  const service = cat?.kind === 'service';
  const lots = has('stock_lots');
  return (
    <div className="np-screen" role="dialog" aria-modal="true" aria-labelledby="np-title">
      <header className="np-head">
        <button type="button" className="np-back" onClick={onClose} aria-label="Revenir à la caisse">←</button>
        <div style={{ minWidth: 0 }}><h1 id="np-title">Nouvel article</h1><div className="small muted">{config.name}</div></div>
        <span className="pill np-ref" title="Référence interne">{code && code !== 'sync' ? code : code === 'sync' || !online ? 'Réf. à la synchronisation' : '…'}</span>
      </header>

      <form className="np-body" id="np-form" onSubmit={(e) => { e.preventDefault(); save(false); }}>
        {error && <div className="alert err" role="alert">{error}</div>}
        {saved && <div className="alert ok" role="status">{saved}</div>}
        {!online && <div className="alert warn">Hors ligne : l’article sera gardé sur cet appareil et créé au retour du réseau. Il est déjà utilisable en caisse.</div>}

        <div className="np-photo">
          {f.photo ? <img src={f.photo} alt="Photo de l’article" /> : <span className="muted small">Photo (facultative)</span>}
          <div className="row">
            <label className="btn np-tap">Prendre une photo<input type="file" accept="image/*" capture="environment" hidden onChange={(e) => pickPhoto(e.target.files?.[0])} /></label>
            <label className="btn np-tap">Galerie<input type="file" accept="image/*" hidden onChange={(e) => pickPhoto(e.target.files?.[0])} /></label>
            {f.photo && <button type="button" className="btn np-tap" onClick={() => set({ photo: '' })}>Retirer</button>}
          </div>
        </div>

        <label className="field"><span>Nom de l’article <span aria-hidden="true" style={{ color: 'var(--crit)' }}>*</span></span>
          <input ref={nameRef} className="input np-input" required minLength={2} maxLength={160} value={f.name} onChange={(e) => set({ name: e.target.value })} placeholder="Ex. Bière 65 cl" autoComplete="off" /></label>

        <label className="field"><span>Prix de vente TTC (F CFA) <span aria-hidden="true" style={{ color: 'var(--crit)' }}>*</span></span>
          <input className="input np-input np-price" required inputMode="numeric" value={thousands(f.price)} onChange={(e) => set({ price: digits(e.target.value) })} placeholder="13 500" autoComplete="off" /></label>

        <fieldset className="np-field">
          <legend>Catégorie</legend>
          <div className="np-pills" role="radiogroup" aria-label="Catégorie">
            {categories.map((c) => <button key={c.id} type="button" role="radio" aria-checked={f.categoryId === c.id} className="np-pill" onClick={() => set({ categoryId: f.categoryId === c.id ? '' : c.id, vatRate: '' })}>{c.name}</button>)}
            {newCat === null && <button type="button" className="np-pill add" onClick={() => setNewCat('')}>+ Nouvelle</button>}
          </div>
          {newCat !== null && <div className="row" style={{ marginTop: 8 }}>
            <input className="input np-input" style={{ flex: 1, minWidth: 0 }} autoFocus maxLength={40} value={newCat} onChange={(e) => setNewCat(e.target.value)} placeholder="Nom de la catégorie" aria-label="Nom de la nouvelle catégorie"
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addCategory(); } }} />
            <button type="button" className="btn np-tap" disabled={!newCat.trim()} onClick={addCategory}>Créer</button>
            <button type="button" className="btn np-tap" onClick={() => setNewCat(null)}>Annuler</button>
          </div>}
        </fieldset>

        <div className="field">
          <label htmlFor="np-barcode">Code-barres</label>
          <div className="row" style={{ flexWrap: 'nowrap' }}>
            <input id="np-barcode" className="input np-input" style={{ flex: 1, minWidth: 0 }} inputMode="numeric" maxLength={40} value={f.barcode} onChange={(e) => set({ barcode: e.target.value.replace(/[^A-Za-z0-9._-]/g, '') })} placeholder="Facultatif" autoComplete="off" />
            <button type="button" className="btn np-tap" onClick={() => setScan(true)}>Scanner</button>
          </div>
          <button type="button" className="np-link" onClick={generate}>Générer un code</button>
        </div>

        {!service && <div className="card np-stock">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <span id="np-track"><b>Suivre le stock</b></span>
            <button type="button" role="switch" aria-checked={f.trackStock} aria-labelledby="np-track" className="np-switch" onClick={() => set({ trackStock: !f.trackStock })}><span /></button>
          </div>
          {f.trackStock && <div className="field" style={{ marginTop: 10 }}>
            <label htmlFor="np-qty">Quantité en stock</label>
            <div className="np-qty">
              <button type="button" className="btn np-tap" onClick={() => set({ qty: Math.max(0, Math.round((f.qty - 1) * 1000) / 1000) })} aria-label="Retirer une unité">−</button>
              <input id="np-qty" className="input np-input" inputMode="decimal" value={f.qty} onChange={(e) => set({ qty: Math.max(0, Number(e.target.value.replace(',', '.')) || 0) })} />
              <button type="button" className="btn np-tap" onClick={() => set({ qty: Math.round((f.qty + 1) * 1000) / 1000 })} aria-label="Ajouter une unité">+</button>
            </div>
            {f.trackLots && f.qty > 0 && <span className="small" style={{ color: 'var(--warn)' }}>Un article suivi par lots entre en stock par une réception avec son numéro de lot.</span>}
          </div>}
        </div>}

        <div className="alert info small">Rempli automatiquement : TVA {cat ? Number(cat.vatRate) : 18} %, unité « {cat?.unit ?? 'Unité'} », comptes SYSCOHADA de la catégorie, disponible en caisse.</div>

        <section className="np-more">
          <button type="button" className="np-more-head" aria-expanded={more} aria-controls="np-more" onClick={() => setMore(!more)}>Plus d’options <span aria-hidden="true">{more ? '▴' : '▾'}</span></button>
          {more && <div id="np-more" className="np-more-body">
            <label className="field">Prix d’achat HT (F CFA)
              <input className="input np-input" inputMode="numeric" value={thousands(f.purchasePrice)} onChange={(e) => set({ purchasePrice: digits(e.target.value) })} placeholder="Coût, si connu" /></label>
            <label className="field">Fournisseur
              <select className="input np-input" value={f.supplierId} onChange={(e) => set({ supplierId: e.target.value })}>
                <option value="">Aucun</option>{(suppliers ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
            <label className="field">Unité de vente
              <input className="input np-input" list="np-units" maxLength={20} value={f.unit} onChange={(e) => set({ unit: e.target.value })} placeholder={cat?.unit ?? 'Unité'} />
              <datalist id="np-units">{UNITS.map((u) => <option key={u} value={u} />)}</datalist></label>
            {!service && f.trackStock && <label className="field">Seuil d’alerte de stock
              <input className="input np-input" inputMode="decimal" value={f.minStock} onChange={(e) => set({ minStock: e.target.value.replace(/[^\d.,]/g, '').replace(',', '.') })} placeholder="Ex. 5" /></label>}
            {lots && !service && f.trackStock && <div className="row" style={{ justifyContent: 'space-between' }}>
              <span id="np-lots">Lots et date d’expiration</span>
              <button type="button" role="switch" aria-checked={f.trackLots} aria-labelledby="np-lots" className="np-switch" onClick={() => set({ trackLots: !f.trackLots })}><span /></button>
            </div>}
            <label className="field">TVA
              <select className="input np-input" value={f.vatRate === '' ? '' : String(f.vatRate)} onChange={(e) => set({ vatRate: e.target.value === '' ? '' : Number(e.target.value) })}>
                <option value="">Celle de la catégorie ({cat ? Number(cat.vatRate) : 18} %)</option>{VAT_RATES.map((r) => <option key={r} value={r}>{r} %</option>)}</select></label>
          </div>}
        </section>
        {ctx?.readOnly && <div className="alert warn">Votre espace est en lecture seule.</div>}
      </form>

      <footer className="np-foot">
        <button type="button" className="btn np-tap" disabled={busy || ctx?.readOnly} onClick={() => save(true)}>Enregistrer + nouveau</button>
        <button type="submit" form="np-form" className="btn primary np-tap" disabled={busy || ctx?.readOnly}>{busy ? 'Enregistrement…' : 'Enregistrer'}</button>
      </footer>

      {scan && <CameraScan formats={['ean_13', 'ean_8', 'code_128']} onClose={() => setScan(false)} onCode={(c) => { set({ barcode: c }); setScan(false); }} />}
    </div>
  );
}

