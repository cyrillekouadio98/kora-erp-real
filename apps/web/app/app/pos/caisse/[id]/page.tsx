'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { api, ApiError } from '@/lib/api';
import { money } from '@/lib/format';
import { isOffline, kitGet, kitSave, newUuid, productQueueAll, QueuedProduct, queueAdd, queueAll, QueuedOrder, registerPosWorker, syncQueue } from '@/lib/pos-offline';
import { NewProductScreen } from '@/components/pos-new-product';
import { useSession } from '@/components/session';
import { CASH_IN, CASH_OUT, lineAmounts, PosTicket, qty as fmtQty, ticketText, ZReport } from '@/components/pos';
import { Alert, Field, useAction } from '@/components/ui';
import { CameraScan } from '@/components/pos-scan';

interface CartLine { key: string; productId: string; name: string; unit: string; listPrice: number; unitPrice: number; vatRate: number; quantity: number; discountPct: number; discountAmount: number; stock: number | null }
type PadMode = 'qty' | 'price' | 'disc';
const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const num = (v: string) => Number(String(v).replace(/\s/g, '').replace(',', '.')) || 0;
const seqOf = (number: string) => Number(number.split('-').pop()) || 0;
const ALL = '__all__';
/** Erreur affichée telle quelle (une erreur réseau, elle, s'affiche comme une coupure de connexion). */
const fail = (message: string) => new ApiError(400, 'pos', message);

/** Écran de caisse : grille par catégorie, scan ou recherche, panier avec clavier numérique, encaissement, ticket. */
export default function PosScreen() {
  const { id } = useParams<{ id: string }>();
  const { can, ctx, me } = useSession();
  const [kit, setKit] = useState<any>(null);          // { session, config, methods, company, site } ; false : caisse introuvable
  const [config, setConfig] = useState<any>(null);
  const [catalog, setCatalog] = useState<any[]>([]);
  const [customers, setCustomers] = useState<any[]>([]);
  const [online, setOnline] = useState(true);
  const [queue, setQueue] = useState<QueuedOrder[]>([]);
  const [contactId, setContactId] = useState('');
  const [q, setQ] = useState('');
  const [cat, setCat] = useState(ALL);
  const [cart, setCart] = useState<CartLine[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [pad, setPad] = useState<{ mode: PadMode; buf: string }>({ mode: 'qty', buf: '' });
  const [pay, setPay] = useState<Record<string, string> | null>(null);
  const [refs, setRefs] = useState<Record<string, string>>({});
  const [approval, setApproval] = useState<{ managers: any[]; userId: string; pin: string } | null>(null);
  const [ticket, setTicket] = useState<any>(null);
  const [share, setShare] = useState<{ url?: string; email: string; phone: string; sent?: boolean }>({ email: '', phone: '' });
  const [modal, setModal] = useState<null | 'count' | 'move' | 'report' | 'scan' | 'queue' | 'tabs'>(null);
  // Additions ouvertes : celle reprise dans le panier, la liste du site, le nom d'une nouvelle addition.
  const [tab, setTab] = useState<{ id: string; name: string; updatedAt: string } | null>(null);
  const [tabs, setTabs] = useState<any[]>([]);
  const [tabName, setTabName] = useState('');
  const [pendingProducts, setPendingProducts] = useState<QueuedProduct[]>([]);
  const [unknown, setUnknown] = useState<string | null>(null);
  const [creating, setCreating] = useState<{ barcode?: string; toCart: boolean } | null>(null);
  const [form, setForm] = useState<any>({});
  const [report, setReport] = useState<any>(null);
  const [opening, setOpening] = useState('');
  const [notice, setNotice] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const lastSeq = useRef(0);
  const { busy, error, setError, run } = useAction();

  // ------------------------------------------------------------------ chargement (réseau, sinon dernier état gardé)
  const load = useCallback(async () => {
    try {
      const c = await api<any>(`/company/pos/configs/${id}`);
      const list = await api<any[]>('/company/pos/configs');
      const session = list.find((r) => r.id === id)?.session ?? null;
      setConfig(c); setOnline(true);
      if (!session) { setKit({ session: null, config: c, methods: [] }); return; }
      const [k, cat, cus] = await Promise.all([api<any>(`/company/pos/sessions/${session.id}`), api<any[]>(`/company/pos/configs/${id}/catalog`),
        api<any[]>('/company/contacts?kind=customer').catch(() => [])]);
      const saved = await kitGet(id);
      lastSeq.current = Math.max(k.config.lastTicketSeq, saved && saved.kit.session?.id === k.session.id ? saved.lastSeq : 0);
      setKit(k); setCatalog(cat); setCustomers(cus);
      await kitSave({ configId: id, kit: k, catalog: cat, customers: cus, lastSeq: lastSeq.current, savedAt: new Date().toISOString() });
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) { setKit(false); return; }
      if (!isOffline(e)) throw e;
      const saved = await kitGet(id);
      setOnline(false);
      if (!saved) throw fail('Pas de réseau, et cette caisse n’a encore jamais été ouverte sur cet appareil.');
      lastSeq.current = saved.lastSeq;
      setKit(saved.kit); setConfig(saved.kit.config); setCatalog(saved.catalog); setCustomers(saved.customers);
    }
  }, [id]);
  const refreshQueue = useCallback(async () => { setQueue(await queueAll()); setPendingProducts(await productQueueAll()); }, []);
  useEffect(() => { registerPosWorker(); run(load); refreshQueue(); }, [load]); // eslint-disable-line

  // Retour du réseau : la file d'attente part d'elle-même (et toutes les 30 s tant qu'il en reste).
  const sync = useCallback(async () => {
    if (!(await queueAll()).length && !(await productQueueAll()).length) return;
    try { const r = await syncQueue(); setOnline(true); if (r.sent) setNotice(`${r.sent} vente${r.sent > 1 ? 's' : ''} hors ligne envoyée${r.sent > 1 ? 's' : ''}.`); }
    catch (e) { if (isOffline(e)) setOnline(false); }
    await refreshQueue();
  }, [refreshQueue]);
  useEffect(() => {
    const up = () => { setOnline(true); sync(); };
    const down = () => setOnline(false);
    window.addEventListener('online', up); window.addEventListener('offline', down);
    const h = setInterval(sync, 30_000);
    return () => { window.removeEventListener('online', up); window.removeEventListener('offline', down); clearInterval(h); };
  }, [sync]);

  // Le champ de scan garde la main quand aucune fenêtre n'est ouverte (la douchette tape vite).
  const modalOpen = useRef(false);
  modalOpen.current = !!(pay || ticket || modal || approval || unknown || creating);
  const focus = () => { setTimeout(() => { if (!modalOpen.current) search.current?.focus(); }, 30); };
  useEffect(() => { if (!modalOpen.current) focus(); }, [kit, !!pay, !!ticket, modal, !!approval]); // eslint-disable-line

  const session = kit?.session;
  const cap = config?.maxDiscountPct ?? 0;
  const methods: any[] = kit?.methods ?? [];
  const cashMethod = methods.find((m) => m.type === 'cash');
  const amounts = (l: CartLine) => lineAmounts(l);
  const totals = useMemo(() => cart.reduce((a, l) => { const x = amounts(l); return { ttc: a.ttc + x.ttc, ht: a.ht + x.ht, vat: a.vat + x.vat, discount: a.discount + x.discount, items: a.items + l.quantity }; },
    { ttc: 0, ht: 0, vat: 0, discount: 0, items: 0 }), [cart]); // eslint-disable-line
  const needsApproval = cart.some((l) => amounts(l).reductionPct > cap + 1e-9);

  // ------------------------------------------------------------------ panier
  const add = (p: any, quantity = 1) => {
    setNotice('');
    setCart((c) => {
      const i = c.findIndex((l) => l.productId === p.id && l.unitPrice === p.price && !l.discountPct && !l.discountAmount);
      if (i >= 0) { setSelected(c[i].key); return c.map((l, j) => (j === i ? { ...l, quantity: Math.round((l.quantity + quantity) * 1000) / 1000 } : l)); }
      const key = `${p.id}-${Date.now()}`;
      setSelected(key);
      return [...c, { key, productId: p.id, name: p.name, unit: p.unit, listPrice: p.price, unitPrice: p.price, vatRate: p.vatRate, quantity, discountPct: 0, discountAmount: 0, stock: p.stock }];
    });
    setPad((x) => ({ ...x, buf: '' }));
    setQ(''); focus();
  };
  const tabsOn = !!ctx?.features?.includes('pos_tabs');
  const [takeaway, setTakeaway] = useState(false);
  const tabLines = () => cart.map((l) => ({ productId: l.productId, quantity: l.quantity, ...(l.unitPrice !== l.listPrice ? { unitPrice: l.unitPrice } : {}), ...(l.discountPct ? { discountPct: l.discountPct } : {}), ...(l.discountAmount ? { discountAmount: l.discountAmount } : {}) }));
  const clearCart = () => { setCart([]); setSelected(null); setContactId(''); setTab(null); };
  const showTabs = () => run(async () => { setTabs(await api<any[]>(`/company/pos/configs/${id}/tabs`)); setTabName(''); setModal('tabs'); });
  /** Reprend une addition dans le panier, avec les prix et le stock de la caisse. */
  const resume = (b: any) => {
    setCart(b.lines.map((l: any, i: number) => {
      const p = catalog.find((x) => x.id === l.productId);
      const listPrice = p?.price ?? l.unitPrice ?? Math.round(l.totalTtc / l.quantity);
      return { key: `${l.productId}-${Date.now()}-${i}`, productId: l.productId, name: p?.name ?? l.name, unit: p?.unit ?? l.unit, listPrice, unitPrice: l.unitPrice ?? listPrice,
        vatRate: p?.vatRate ?? 0, quantity: l.quantity, discountPct: l.discountPct ?? 0, discountAmount: l.discountAmount ?? 0, stock: p?.stock ?? null };
    }));
    setContactId(b.contactId ?? ''); setTab({ id: b.id, name: b.name, updatedAt: b.updatedAt }); setSelected(null); setModal(null); focus();
  };
  /** Garde le panier dans l'addition (nouvelle ou reprise) et libère la caisse pour le client suivant. */
  const holdTab = (name?: string) => run(async () => {
    const body = { name: name ?? tab!.name, contactId: contactId || null, lines: tabLines() };
    if (tab) await api(`/company/pos/tabs/${tab.id}`, { method: 'PUT', body: { ...body, updatedAt: tab.updatedAt } });
    else await api(`/company/pos/configs/${id}/tabs`, { body });
    clearCart(); setModal(null); focus();
  });
  const cancelTab = (b: any) => run(async () => {
    const reason = b.lines.length ? window.prompt(`Motif de l'annulation de l'addition « ${b.name} » (${money(b.totalTtc)}) :`) : '';
    if (reason === null) return;
    await api(`/company/pos/tabs/${b.id}/cancel`, { body: reason ? { reason } : {} });
    if (tab?.id === b.id) clearCart();
    setTabs(await api<any[]>(`/company/pos/configs/${id}/tabs`));
  });
  const patch = (key: string, v: Partial<CartLine>) => setCart((c) => c.map((l) => (l.key === key ? { ...l, ...v } : l)));
  const remove = (key: string) => { setCart((c) => c.filter((l) => l.key !== key)); if (selected === key) setSelected(null); };

  // Clavier numérique : la valeur tapée remplace la quantité, le prix ou la remise (%) de la ligne choisie.
  const line = cart.find((l) => l.key === selected);
  const press = (k: string) => {
    if (!line) return;
    let buf = pad.buf;
    if (k === 'C') buf = '';
    else if (k === '⌫') buf = buf.slice(0, -1);
    else if (k === ',' ) buf = buf.includes(',') ? buf : `${buf || '0'},`;
    else buf = `${buf}${k}`.replace(/^0+(?=\d)/, '');
    setPad({ ...pad, buf });
    const v = num(buf);
    if (pad.mode === 'qty') { if (v > 0) patch(line.key, { quantity: Math.round(v * 1000) / 1000 }); }
    else if (pad.mode === 'price') patch(line.key, { unitPrice: Math.round(v), discountPct: 0, discountAmount: 0 });
    else patch(line.key, { discountPct: Math.min(100, v), discountAmount: 0 });
  };
  const padValue = !line ? '' : pad.buf || (pad.mode === 'qty' ? fmtQty(line.quantity) : pad.mode === 'price' ? String(line.unitPrice) : String(line.discountPct));

  // Recherche : « 3*6151100000017 » multiplie la quantité ; un code-barres ou un code exact ajoute directement.
  const parsed = useMemo(() => { const m = q.trim().match(/^(\d+(?:[.,]\d+)?)\s*[*x×]\s*(.+)$/i); return m ? { qty: num(m[1]), text: m[2].trim() } : { qty: 1, text: q.trim() }; }, [q]);
  const categories = useMemo(() => [...new Set(catalog.map((p) => p.category).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'fr')), [catalog]);
  const matches = useMemo(() => {
    const t = norm(parsed.text);
    const base = t ? catalog : cat === ALL ? catalog : catalog.filter((p) => (cat ? p.category === cat : !p.category));
    return (t ? base.filter((p) => norm(p.name).includes(t) || norm(p.code).includes(t) || (p.barcode && p.barcode.includes(parsed.text))) : base).slice(0, 120);
  }, [catalog, parsed, cat]);
  const scanned = (code: string, quantity = 1) => {
    const exact = catalog.find((p) => p.barcode === code || p.code.toLowerCase() === code.toLowerCase());
    if (exact) { add(exact, quantity); return true; }
    // Code-barres inconnu : proposer de créer l'article (avec ce code), à qui peut créer des articles.
    if (/^[0-9]{8,14}$/.test(code) && can('products.create') && !ctx?.readOnly) { setUnknown(code); setQ(''); return true; }
    setNotice(`Aucun article pour le code « ${code} ».`);
    return false;
  };
  /** Article créé depuis la caisse : il rejoint le catalogue (et l'appareil), et le panier s'il vient d'un scan. */
  const productSaved = (item: any, opts: { again: boolean }) => {
    setCatalog((c) => { const next = [...c.filter((p) => p.id !== item.id), item].sort((a, b) => a.name.localeCompare(b.name, 'fr')); kitGet(id).then((k) => k && kitSave({ ...k, catalog: next })); return next; });
    if (creating?.toCart && session?.status === 'open') add(item);
    refreshQueue();
    if (!opts.again) { setCreating(null); focus(); } else setCreating({ toCart: false });
  };
  const onEnter = () => {
    if (!parsed.text) { if (cart.length) startPay(); return; }
    if (scanned(parsed.text, parsed.qty)) return;
    if (matches.length === 1) return add(matches[0], parsed.qty);
    setNotice(matches.length ? `${matches.length} articles correspondent : touchez celui à vendre.` : `Aucun article pour « ${parsed.text} ».`);
  };

  // ------------------------------------------------------------------ encaissement
  const startPay = () => { if (cart.length && session?.status === 'open') { setError(''); setPay(Object.fromEntries(methods.map((m) => [m.id, '']))); setRefs({}); } };
  const paid = pay ? methods.map((m) => ({ m, v: num(pay[m.id] ?? '') })) : [];
  const cashIn = paid.filter((x) => x.m.type === 'cash').reduce((a, x) => a + x.v, 0);
  const otherIn = paid.filter((x) => x.m.type !== 'cash').reduce((a, x) => a + x.v, 0);
  // Consigne des emballages (vente à emporter) : même calcul que le serveur, emballages entiers par type.
  const deposits = useMemo(() => {
    const by = new Map<string, { name: string; quantity: number; unitPrice: number }>();
    for (const l of cart) {
      const d = catalog.find((p) => p.id === l.productId)?.deposit;
      if (!d) continue;
      const cur = by.get(d.itemId) ?? { name: d.name, quantity: 0, unitPrice: d.unitPrice };
      cur.quantity += l.quantity * d.quantity; by.set(d.itemId, cur);
    }
    return [...by.values()].map((d) => { const quantity = Math.ceil(d.quantity - 1e-9); return { ...d, quantity, amount: Math.round(quantity * d.unitPrice) }; }).filter((d) => d.amount > 0);
  }, [cart, catalog]);
  const depositTotal = takeaway ? deposits.reduce((a, d) => a + d.amount, 0) : 0;
  const due = totals.ttc + depositTotal;
  const missing = Math.max(0, due - cashIn - otherIn);
  const change = Math.max(0, cashIn + otherIn - due);
  const nonCashOver = otherIn > due;
  const notes = useMemo(() => {
    const t = due, out = new Set<number>();
    for (const step of [500, 1000, 2000, 5000, 10000]) { const v = Math.ceil(t / step) * step; if (v > t) out.add(v); }
    return [...out].sort((a, b) => a - b).slice(0, 4);
  }, [due]);
  const rest = (methodId: string) => {
    const others = paid.filter((x) => x.m.id !== methodId).reduce((a, x) => a + x.v, 0);
    setPay({ ...pay!, [methodId]: String(Math.max(0, due - others)) });
  };

  const buildOrder = (appr?: { userId: string; pin: string } | null) => ({
    clientUuid: newUuid(), seq: lastSeq.current + 1, soldAt: new Date().toISOString(), contactId: contactId || null,
    lines: cart.map((l) => ({ productId: l.productId, quantity: l.quantity, unitPrice: l.unitPrice, ...(l.discountPct ? { discountPct: l.discountPct } : {}), ...(l.discountAmount ? { discountAmount: l.discountAmount } : {}) })),
    payments: paid.filter((x) => x.v > 0).map((x) => ({ methodId: x.m.id, amount: Math.round(x.v), ...(refs[x.m.id] ? { reference: refs[x.m.id] } : {}) })),
    ...(appr ? { approval: appr } : {}), ...(tab ? { tabId: tab.id } : {}), ...(depositTotal ? { deposit: true } : {}),
  });

  /** Ticket affiché pour une vente gardée hors ligne (le serveur le recalculera à l'identique). */
  const localTicket = (o: any) => {
    const lines = cart.map((l) => { const a = amounts(l); return { description: l.name, unit: l.unit, quantity: l.quantity, unitPrice: l.unitPrice, discountAmount: a.discount, vatRate: l.vatRate, totalHt: a.ht, totalVat: a.vat, totalTtc: a.ttc }; });
    const vat = new Map<number, { rate: number; ht: number; vat: number }>();
    for (const l of lines) { const v = vat.get(l.vatRate) ?? { rate: l.vatRate, ht: 0, vat: 0 }; v.ht += l.totalHt; v.vat += l.totalVat; vat.set(l.vatRate, v); }
    let toKeep = cashIn - change;
    const payments = paid.filter((x) => x.v > 0).map((x) => {
      if (x.m.type !== 'cash') return { method: x.m.name, amount: x.v, tendered: null, reference: refs[x.m.id] ?? null };
      const keep = Math.min(x.v, toKeep); toKeep -= keep; return { method: x.m.name, amount: keep, tendered: x.v, reference: null };
    });
    return { number: `${config.ticketPrefix}-${String(o.seq).padStart(6, '0')}`, type: 'sale', soldAt: o.soldAt, offline: true, company: kit.company, siteName: kit.site?.name, siteAddress: kit.site?.address,
      sitePhone: kit.site?.phone, configName: config.name, sessionNumber: session.number, cashier: me.user.fullName, customer: customers.find((c) => c.id === contactId)?.name ?? null,
      receiptHeader: config.receiptHeader, receiptFooter: config.receiptFooter, lines, vat: [...vat.values()], totalHt: totals.ht, totalVat: totals.vat, totalTtc: totals.ttc, totalDiscount: totals.discount, change, payments,
      depositTotal, deposits: takeaway ? deposits : [] };
  };

  const done = (t: any) => {
    lastSeq.current = Math.max(lastSeq.current + 1, seqOf(t.number));
    kitGet(id).then((k) => k && kitSave({ ...k, lastSeq: lastSeq.current }));
    setTicket(t); setShare({ email: t.customerEmail ?? '', phone: t.customerPhone ?? '' }); setPay(null); setApproval(null); setCart([]); setSelected(null); setContactId(''); setTab(null); setTakeaway(false);
    if (config?.autoPrint) setTimeout(() => window.print(), 300);
  };

  const sell = (appr?: { userId: string; pin: string } | null) => run(async () => {
    if (needsApproval && !appr) {
      if (!online) throw fail(`Remise au-delà de ${cap} % : la validation par un responsable demande le réseau. Réduisez la remise ou attendez le retour du réseau.`);
      const managers = await api<any[]>('/company/pos/managers');
      if (!managers.length) throw fail(`Remise au-delà de ${cap} % : aucun responsable n'a défini son code (Point de vente → Caisses → Mon code responsable).`);
      setApproval({ managers, userId: managers[0].id, pin: '' });
      return;
    }
    const o = buildOrder(appr);
    try {
      const t = await api<any>(`/company/pos/sessions/${session.id}/orders`, { body: o });
      done(t);
      api<any[]>(`/company/pos/configs/${id}/catalog`).then(setCatalog, () => {});
    } catch (e) {
      if (!isOffline(e)) throw e;
      // Réseau coupé : la vente est gardée sur l'appareil et partira au retour du réseau.
      const tk = localTicket(o);
      await queueAdd({ clientUuid: o.clientUuid, sessionId: session.id, configId: id, order: o, ticket: tk, createdAt: o.soldAt });
      setOnline(false); await refreshQueue();
      setCatalog((c) => c.map((p) => { const l = cart.filter((x) => x.productId === p.id).reduce((a, x) => a + x.quantity, 0); return l && p.stock != null ? { ...p, stock: p.stock - l } : p; }));
      done(tk);
    }
  });
  const next = () => { setTicket(null); setShare({ email: '', phone: '' }); focus(); };

  const loadShare = () => run(async () => { if (ticket?.id && !share.url) { const r = await api<any>(`/company/pos/orders/${ticket.id}/share`); setShare((s) => ({ ...s, url: r.url })); } });
  const sendMail = () => run(async () => { await api(`/company/pos/orders/${ticket.id}/send`, { body: { email: share.email } }); setShare((s) => ({ ...s, sent: true })); });
  const whatsapp = async () => {
    let url = share.url;
    if (ticket?.id && !url) try { url = (await api<any>(`/company/pos/orders/${ticket.id}/share`)).url; setShare((s) => ({ ...s, url })); } catch { /* hors ligne : texte seul */ }
    const phone = share.phone.replace(/[^\d]/g, '').replace(/^0/, '225');
    window.open(`https://wa.me/${phone}?text=${encodeURIComponent(ticketText(ticket, url))}`, '_blank', 'noopener');
  };

  // ------------------------------------------------------------------ session
  const openSession = () => run(async () => { await api(`/company/pos/configs/${id}/sessions`, { body: { openingFloat: num(opening) } }); await load(); });
  const count = () => run(async () => {
    if (queue.length) { await sync(); if ((await queueAll()).length) throw fail('Des ventes hors ligne ne sont pas encore envoyées : rétablissez le réseau (ou régularisez-les) avant de compter le tiroir.'); }
    await api(`/company/pos/sessions/${session.id}/count`, { body: { countedCash: num(form.counted), note: form.note || null } });
    setModal(null); await load();
  });
  const reopen = () => run(async () => { await api(`/company/pos/sessions/${session.id}/reopen`, { body: {} }); await load(); });
  const validate = () => run(async () => { await api(`/company/pos/sessions/${session.id}/close`, { body: {} }); setReport(await api(`/company/pos/sessions/${session.id}/z-report`)); setModal('report'); await load(); });
  const move = () => run(async () => {
    await api(`/company/pos/sessions/${session.id}/cash-moves`, { body: { direction: form.direction, category: form.category, amount: num(form.amount), reason: form.reason } });
    setModal(null); setNotice('Mouvement de caisse enregistré.');
  });
  const showReport = () => run(async () => { setReport(await api(`/company/pos/sessions/${session.id}/z-report`)); setModal('report'); });

  // Raccourcis : F9 encaisse, Échap ferme le ticket.
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === 'F9') { e.preventDefault(); startPay(); }
      if (e.key === 'Escape' && ticket) next();
    };
    window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h);
  }); // eslint-disable-line

  if (kit === false) return <><h1>Caisse introuvable</h1><p><Link href="/app/pos">Revenir aux caisses</Link></p></>;
  if (!kit) return <>{error ? <Alert>{error}</Alert> : <p className="muted">Chargement de la caisse…</p>}</>;
  const mine = session && session.openedById === me.user.id;
  const canSell = can('pos.sell') && !ctx?.readOnly;

  if (!session) return (
    <>
      <div className="page-head"><h1>{config?.name}</h1><Link className="btn" href="/app/pos">Toutes les caisses</Link></div>
      <Alert>{error}</Alert>
      {report && <Alert kind={report.cash.difference === 0 ? 'ok' : 'warn'}>Session {report.session.number} clôturée{report.entryNumber ? `, écriture ${report.entryNumber}` : ''}. Écart de caisse : {money(report.cash.difference ?? 0)}.</Alert>}
      {canSell ? <form className="card form" style={{ maxWidth: 440 }} onSubmit={(e) => { e.preventDefault(); openSession(); }}>
        <h2 style={{ margin: 0 }}>La caisse est fermée</h2>
        <Field label="Fond de caisse (espèces dans le tiroir, FCFA)" type="number" min={0} step="1" value={opening} onChange={(e) => setOpening(e.target.value)} placeholder="0" />
        <div><button className="btn primary" disabled={busy || !online}>Ouvrir la caisse</button></div>
        {!online && <p className="small muted" style={{ margin: 0 }}>L’ouverture d’une session demande le réseau.</p>}
      </form> : <p className="muted">La caisse est fermée.</p>}
    </>
  );

  const failed = queue.filter((x) => x.error);
  return (
    <>
    {(!online || queue.length > 0 || pendingProducts.length > 0) && <div className="pos-offline no-print" style={{ marginBottom: 10 }}>
      <b>{online ? 'Ventes à envoyer' : 'Hors ligne'}</b>
      <span>{online ? '' : 'Les ventes sont gardées sur cet appareil et partiront au retour du réseau. '}{queue.length ? `${queue.length} vente${queue.length > 1 ? 's' : ''} en attente${failed.length ? `, dont ${failed.length} refusée${failed.length > 1 ? 's' : ''}` : ''}. ` : ''}{pendingProducts.length ? `${pendingProducts.length} article${pendingProducts.length > 1 ? 's' : ''} à créer.` : ''}</span>
      <span style={{ flex: 1 }} />
      {(queue.length > 0 || pendingProducts.length > 0) && <button className="btn sm" onClick={() => setModal('queue')}>Détail</button>}
      {(queue.length > 0 || pendingProducts.length > 0) && <button className="btn sm" onClick={() => sync()}>Envoyer maintenant</button>}
    </div>}
    <div className="pos-screen">
      <div className="pos-left">
        <div className="pos-bar">
          <b>{config.name}</b>
          <span className="small muted">Session {session.number} · {session.openedBy}</span>
          <span style={{ flex: 1 }} />
          <Link className="btn sm" href="/app/pos">Caisses</Link>
          {can('products.create') && !ctx?.readOnly && <button className="btn sm" onClick={() => setCreating({ toCart: false })}>+ Article</button>}
          {online && can('pos.read') && <button className="btn sm" onClick={showReport}>Rapport X</button>}
          {session.status === 'open' && canSell && (mine || can('pos.session_close')) && online && <>
            <button className="btn sm" onClick={() => { setForm({ direction: 'out', category: 'transport', amount: '', reason: '' }); setModal('move'); }}>Entrée / sortie</button>
            <button className="btn sm" onClick={() => { setForm({ counted: '', note: '' }); setModal('count'); }}>Clôturer</button>
          </>}
        </div>
        {session.status === 'closing' && <Alert kind="info">Tiroir compté ({money(session.countedCash ?? 0)}) : la vente est arrêtée en attendant la validation de la clôture par un responsable.{' '}
          {(mine || can('pos.session_close')) && <button className="btn sm" disabled={busy} onClick={reopen}>Reprendre la vente</button>}{' '}
          {can('pos.session_close') && <button className="btn sm primary" disabled={busy} onClick={validate}>Valider la clôture</button>}</Alert>}
        <Alert>{!pay && !modal && !approval && error}</Alert>
        <div className="pos-search-row">
          <input ref={search} className="input pos-search" type="search" autoFocus placeholder="Scanner un code-barres ou rechercher (3*code pour 3 unités)…"
            value={q} onChange={(e) => { setQ(e.target.value); setNotice(''); }} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); onEnter(); } }} aria-label="Scanner ou rechercher" />
          <button type="button" className="btn" onClick={() => setModal('scan')} aria-label="Scanner avec la caméra" title="Scanner avec la caméra">📷</button>
        </div>
        {notice && <div className="small" style={{ color: 'var(--warn)' }}>{notice}</div>}
        {categories.length > 0 && !parsed.text && <div className="pos-cats" role="group" aria-label="Catégories">
          <button aria-pressed={cat === ALL} onClick={() => setCat(ALL)}>Tout</button>
          {categories.map((c) => <button key={c} aria-pressed={cat === c} onClick={() => setCat(c)}>{c}</button>)}
          {catalog.some((p) => !p.category) && <button aria-pressed={cat === ''} onClick={() => setCat('')}>Autres</button>}
        </div>}
        <div className="pos-grid">
          {matches.map((p) => (
            <button key={p.id} type="button" className="pos-tile" disabled={session.status !== 'open'} onClick={() => add(p, parsed.qty)}>
              <span className="pos-tile-name">{p.name}</span>
              <b>{money(p.price)}</b>
              <span className="small muted">{p.stock == null ? (p.kind === 'service' ? 'Service' : '') : <span style={p.stock <= 0 ? { color: 'var(--crit)' } : undefined}>Stock {p.stock.toLocaleString('fr-FR')} {p.unit}</span>}</span>
            </button>
          ))}
          {!matches.length && <p className="muted">Aucun article. {can('products.create') && <Link href="/app/articles">Créer des articles</Link>}</p>}
        </div>
      </div>

      <aside className="pos-cart">
        <div className="pos-cart-head">
          <select className="input" value={contactId} onChange={(e) => setContactId(e.target.value)} aria-label="Client">
            <option value="">Client de passage</option>
            {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          {cart.length > 0 && <button className="btn sm" onClick={() => { if (tab) clearCart(); else { setCart([]); setSelected(null); } focus(); }}>{tab ? 'Laisser' : 'Vider'}</button>}
        </div>
        {tabsOn && session.status === 'open' && canSell && <div className="row small" style={{ padding: '6px 10px', gap: 6, alignItems: 'center', borderBottom: '1px solid var(--line)' }}>
          {tab ? <span>Addition <b>{tab.name}</b></span> : <span className="muted">Ticket direct</span>}
          <span style={{ flex: 1 }} />
          {tab && cart.length > 0 && <button className="btn sm" disabled={busy || !online} onClick={() => holdTab()}>Garder en attente</button>}
          <button className="btn sm" disabled={busy || !online} onClick={showTabs} title={online ? undefined : 'Les additions demandent le réseau'}>Additions</button>
        </div>}
        <div className="pos-lines">
          {!cart.length && <p className="muted" style={{ textAlign: 'center', padding: '24px 8px' }}>Scannez ou touchez un article pour commencer le ticket.</p>}
          {cart.map((l) => {
            const a = amounts(l);
            const over = l.stock != null && l.quantity > l.stock;
            return (
              <div key={l.key} className={`pos-line${selected === l.key ? ' selected' : ''}`} onClick={() => { setSelected(l.key); setPad({ ...pad, buf: '' }); }}>
                <div className="pos-line-top"><span>{l.name}</span><b>{money(a.ttc)}</b></div>
                <div className="row small muted" style={{ justifyContent: 'space-between' }}>
                  <span>{fmtQty(l.quantity)} {l.unit} × {money(l.unitPrice)}{l.unitPrice !== l.listPrice ? ` (au lieu de ${money(l.listPrice)})` : ''}</span>
                  <button type="button" className="btn sm danger" onClick={(e) => { e.stopPropagation(); remove(l.key); }} aria-label={`Supprimer ${l.name}`}>×</button>
                </div>
                {a.discount > 0 && <div className="disc">Remise {l.discountPct ? `${l.discountPct} % ` : ''}: − {money(a.discount)}{a.reductionPct > cap + 1e-9 ? ' · validation responsable' : ''}</div>}
                {over && <div className="small" style={{ color: 'var(--warn)' }}>Stock disponible : {l.stock!.toLocaleString('fr-FR')} {l.unit} — à régulariser avant la clôture.</div>}
              </div>
            );
          })}
        </div>
        {line && session.status === 'open' && <div style={{ padding: 10, borderTop: '1px solid var(--line)' }}>
          <div className="pos-pad">
            <div className="pos-pad-display"><span className="small muted">{line.name} · {pad.mode === 'qty' ? 'quantité' : pad.mode === 'price' ? 'prix TTC' : 'remise %'}</span><b>{padValue}</b></div>
            {(['qty', 'price', 'disc'] as PadMode[]).map((m) => <button key={m} type="button" className="mode" aria-pressed={pad.mode === m} onClick={() => setPad({ mode: m, buf: '' })}>{m === 'qty' ? 'Qté' : m === 'price' ? 'Prix' : 'Remise %'}</button>)}
            <button type="button" className="mode" onClick={() => press('C')}>Effacer</button>
            {['7', '8', '9', '⌫', '4', '5', '6', ',', '1', '2', '3', '0'].map((k) => <button key={k} type="button" onClick={() => press(k)}>{k}</button>)}
          </div>
        </div>}
        <div className="pos-sum">
          <div className="row small muted" style={{ justifyContent: 'space-between' }}><span>{totals.items.toLocaleString('fr-FR')} article{totals.items > 1 ? 's' : ''} · HT {money(totals.ht)}</span><span>TVA {money(totals.vat)}</span></div>
          {totals.discount > 0 && <div className="row small" style={{ justifyContent: 'space-between' }}><span>Remises</span><span>− {money(totals.discount)}</span></div>}
          <div className="pos-total"><span>Total</span><b>{money(totals.ttc)}</b></div>
          <button className="btn primary pos-pay" disabled={!cart.length || !canSell || session.status !== 'open'} onClick={startPay}>Encaisser <span className="small">(F9)</span></button>
        </div>
      </aside>
    </div>
    {/* Téléphone : le panier est sous la grille ; le total et l'encaissement restent à portée de pouce. */}
    <button type="button" className="pos-mobile-bar no-print" disabled={!cart.length || !canSell || session.status !== 'open'}
      onClick={() => (cart.length ? startPay() : undefined)}>
      <span>{totals.items.toLocaleString('fr-FR')} article{totals.items > 1 ? 's' : ''} · Encaisser</span><span>{money(totals.ttc)}</span>
    </button>

      {pay && (
        <div className="modal-back" onClick={() => setPay(null)}>
          <form className="modal" style={{ width: 'min(560px, 100%)' }} onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); if (!missing && !nonCashOver) sell(); }}>
            <h2 style={{ margin: 0 }}>Encaisser {money(due)}</h2>
            <Alert>{!approval && error}</Alert>
            {deposits.length > 0 && <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', cursor: 'pointer' }}>
              <input type="checkbox" style={{ marginTop: 3 }} checked={takeaway} onChange={(e) => { setTakeaway(e.target.checked); setPay(Object.fromEntries(methods.map((m) => [m.id, '']))); }} />
              <span><b>À emporter : consigne des emballages</b>{' '}(+ {money(deposits.reduce((a, d) => a + d.amount, 0))})
                <span className="small muted" style={{ display: 'block' }}>{deposits.map((d) => `${d.quantity.toLocaleString('fr-FR')} × ${d.name} à ${money(d.unitPrice)}`).join(' · ')}. Remboursée au retour des vides (Point de vente → Consignes).</span></span>
            </label>}
            <div className="pos-methods">
              {methods.map((m, i) => (
                <div key={m.id} className="pos-method">
                  <label htmlFor={`pm-${m.id}`}><b>{m.name}</b></label>
                  <input id={`pm-${m.id}`} className="input" type="number" min={0} step="1" inputMode="numeric" autoFocus={i === 0} value={pay[m.id] ?? ''} onChange={(e) => setPay({ ...pay, [m.id]: e.target.value })} placeholder="0" />
                  <button type="button" className="btn sm" onClick={() => rest(m.id)}>{m.type === 'cash' ? 'Compte juste' : 'Le reste'}</button>
                  {m.type !== 'cash' && num(pay[m.id] ?? '') > 0 && <input className="input" style={{ gridColumn: '1 / -1' }} value={refs[m.id] ?? ''} onChange={(e) => setRefs({ ...refs, [m.id]: e.target.value })} placeholder={`Référence de la transaction ${m.name} (facultatif)`} />}
                </div>
              ))}
            </div>
            {cashMethod && <div className="row">{notes.map((v) => <button key={v} type="button" className="btn sm" onClick={() => setPay({ ...pay, [cashMethod.id]: String(v) })}>{money(v)}</button>)}</div>}
            <div className="pos-change">
              {missing > 0 ? <><span>Reste à payer</span><b style={{ color: 'var(--crit)' }}>{money(missing)}</b></> : <><span>Monnaie à rendre</span><b>{money(change)}</b></>}
            </div>
            {nonCashOver && <Alert kind="warn">Carte, mobile money et virement ne peuvent pas dépasser le total : seule la monnaie en espèces se rend.</Alert>}
            {change > 0 && cashIn < change && !nonCashOver && <Alert kind="warn">La monnaie se rend en espèces : elle ne peut pas dépasser les espèces reçues.</Alert>}
            {needsApproval && <Alert kind="info">Une remise dépasse le plafond de la caisse ({cap} %) : un responsable la validera avec son code.</Alert>}
            {!online && <Alert kind="warn">Hors ligne : la vente sera gardée sur cet appareil et envoyée au retour du réseau.</Alert>}
            <div className="row"><button className="btn primary" disabled={busy || missing > 0 || nonCashOver || (change > 0 && cashIn < change)}>{busy ? 'Enregistrement…' : 'Valider le ticket'}</button>
              <button type="button" className="btn" onClick={() => setPay(null)}>Retour</button></div>
          </form>
        </div>
      )}

      {approval && (
        <div className="modal-back" onClick={() => setApproval(null)}>
          <form className="modal" style={{ width: 'min(420px, 100%)' }} onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); sell({ userId: approval.userId, pin: approval.pin }); }}>
            <h2 style={{ margin: 0 }}>Validation de la remise</h2>
            <p className="small muted" style={{ margin: 0 }}>Remise au-delà de {cap} % : un responsable saisit son code sur cet appareil.</p>
            <Alert>{error}</Alert>
            <label className="field">Responsable
              <select className="input" value={approval.userId} onChange={(e) => setApproval({ ...approval, userId: e.target.value })}>{approval.managers.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
            <Field label="Code responsable" type="password" inputMode="numeric" autoComplete="off" autoFocus required pattern="\d{4,6}" maxLength={6} value={approval.pin} onChange={(e) => setApproval({ ...approval, pin: e.target.value.replace(/\D/g, '') })} />
            <div className="row"><button className="btn primary" disabled={busy || approval.pin.length < 4}>Valider et encaisser</button><button type="button" className="btn" onClick={() => setApproval(null)}>Annuler</button></div>
          </form>
        </div>
      )}

      {ticket && (
        <div className="modal-back" onClick={next}>
          <div className="modal" style={{ width: 'min(440px, 100%)' }} onClick={(e) => e.stopPropagation()}>
            <div className="no-print">
              {ticket.change > 0 ? <div className="pos-change big"><span>Monnaie à rendre</span><b>{money(ticket.change)}</b></div>
                : <Alert kind="ok">Ticket {ticket.number} enregistré : {money(ticket.totalTtc)}.</Alert>}
              {ticket.offline && <Alert kind="warn">Vente gardée sur l’appareil (hors ligne) : elle sera envoyée au retour du réseau.</Alert>}
            </div>
            <PosTicket t={ticket} width={config.printerWidth} />
            <div className="row no-print">
              <button className="btn primary" autoFocus onClick={next}>Nouvelle vente</button>
              <button className="btn" onClick={() => window.print()}>Imprimer</button>
            </div>
            <div className="no-print" style={{ display: 'grid', gap: 8 }}>
              <div className="row">
                <input className="input" style={{ flex: 1, minWidth: 160 }} type="tel" value={share.phone} onChange={(e) => setShare({ ...share, phone: e.target.value })} placeholder="WhatsApp du client (07 00 00 00 00)" aria-label="Numéro WhatsApp" />
                <button className="btn" onClick={whatsapp}>Envoyer par WhatsApp</button>
              </div>
              {ticket.id && online && <div className="row">
                <input className="input" style={{ flex: 1, minWidth: 160 }} type="email" value={share.email} onChange={(e) => setShare({ ...share, email: e.target.value, sent: false })} placeholder="E-mail du client" aria-label="E-mail du client" />
                <button className="btn" disabled={busy || !share.email.includes('@') || share.sent} onClick={sendMail}>{share.sent ? 'Envoyé' : 'Envoyer par e-mail'}</button>
              </div>}
              {ticket.id && online && !share.url && <button type="button" className="btn sm" style={{ justifySelf: 'start' }} onClick={loadShare}>Lien du ticket</button>}
              {share.url && <input className="input small" readOnly value={share.url} onFocus={(e) => e.target.select()} aria-label="Lien du ticket" />}
            </div>
          </div>
        </div>
      )}

      {modal === 'count' && (
        <div className="modal-back" onClick={() => setModal(null)}>
          <form className="modal" style={{ width: 'min(460px, 100%)' }} onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); count(); }}>
            <h2 style={{ margin: 0 }}>Compter le tiroir</h2>
            <Alert>{error}</Alert>
            <p className="small muted" style={{ margin: 0 }}>Comptez toutes les espèces du tiroir, fond de caisse compris. Le montant attendu n’est pas affiché (comptage à l’aveugle) ; la vente s’arrête jusqu’à la validation par un responsable, qui sort le stock et passe l’écriture comptable.</p>
            <Field label="Espèces comptées (FCFA)" type="number" min={0} step="1" required autoFocus value={form.counted} onChange={(e) => setForm({ ...form, counted: e.target.value })} />
            <Field label="Note (facultatif)" value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} placeholder="Billet abîmé, erreur de rendu…" />
            <div className="row"><button className="btn primary" disabled={busy}>Enregistrer le comptage</button><button type="button" className="btn" onClick={() => setModal(null)}>Annuler</button></div>
          </form>
        </div>
      )}

      {modal === 'move' && (
        <div className="modal-back" onClick={() => setModal(null)}>
          <form className="modal" style={{ width: 'min(460px, 100%)' }} onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); move(); }}>
            <h2 style={{ margin: 0 }}>Entrée ou sortie d’espèces</h2>
            <Alert>{error}</Alert>
            <div className="seg" role="group" aria-label="Sens">
              <button type="button" aria-pressed={form.direction === 'in'} onClick={() => setForm({ ...form, direction: 'in', category: 'transfer' })}>Entrée</button>
              <button type="button" aria-pressed={form.direction === 'out'} onClick={() => setForm({ ...form, direction: 'out', category: 'transport' })}>Sortie</button>
            </div>
            <label className="field">Nature
              <select className="input" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
                {Object.entries(form.direction === 'in' ? CASH_IN : CASH_OUT).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
            <Field label="Montant (FCFA)" type="number" min={1} step="1" required value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} />
            <Field label="Motif" required minLength={2} maxLength={200} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} placeholder="Ex. Taxi pour livraison, monnaie apportée du coffre" />
            <div className="row"><button className="btn primary" disabled={busy}>Enregistrer</button><button type="button" className="btn" onClick={() => setModal(null)}>Annuler</button></div>
          </form>
        </div>
      )}

      {modal === 'report' && report && (
        <div className="modal-back" onClick={() => setModal(null)}>
          <div className="modal" style={{ width: 'min(440px, 100%)' }} onClick={(e) => e.stopPropagation()}>
            <ZReport r={report} />
            <div className="row no-print"><button className="btn primary" onClick={() => window.print()}>Imprimer</button><button className="btn" onClick={() => setModal(null)}>Fermer</button></div>
          </div>
        </div>
      )}

      {unknown && (
        <div className="modal-back" onClick={() => { setUnknown(null); focus(); }}>
          <div className="modal" role="alertdialog" aria-labelledby="unknown-title" style={{ width: 'min(400px, 100%)' }} onClick={(e) => e.stopPropagation()}>
            <h2 id="unknown-title" style={{ margin: 0 }}>Article introuvable. Le créer ?</h2>
            <p style={{ margin: 0 }}>Aucun article n’a le code-barres <b>{unknown}</b>.</p>
            <div className="row"><button className="btn primary np-tap" autoFocus onClick={() => { setCreating({ barcode: unknown, toCart: true }); setUnknown(null); }}>Créer l’article</button>
              <button className="btn np-tap" onClick={() => { setUnknown(null); focus(); }}>Annuler</button></div>
          </div>
        </div>
      )}

      {creating && <NewProductScreen key={creating.barcode ?? 'new'} config={{ id, name: config.name }} catalog={catalog} online={online} barcode={creating.barcode}
        onClose={() => { setCreating(null); focus(); }} onSaved={productSaved} />}

      {modal === 'scan' && <CameraScan onClose={() => { setModal(null); focus(); }} onCode={(c) => { if (scanned(c)) setModal(null); }} />}

      {modal === 'tabs' && (
        <div className="modal-back" onClick={() => setModal(null)}>
          <div className="modal" style={{ width: 'min(560px, 100%)', display: 'grid', gap: 12 }} onClick={(e) => e.stopPropagation()}>
            <h2 style={{ margin: 0 }}>Additions ouvertes</h2>
            <Alert>{error}</Alert>
            {!tab && cart.length > 0 && <form className="row" style={{ alignItems: 'end' }} onSubmit={(e) => { e.preventDefault(); if (tabName.trim()) holdTab(tabName.trim()); }}>
              <Field label={`Mettre ce ticket (${money(totals.ttc)}) en attente sous le nom`} value={tabName} onChange={(e) => setTabName(e.target.value)} placeholder="Table 4, Koffi…" autoFocus maxLength={60} />
              <button className="btn primary" disabled={busy || !tabName.trim()}>Ouvrir l'addition</button>
            </form>}
            {!tab && !cart.length && <form className="row" style={{ alignItems: 'end' }} onSubmit={(e) => { e.preventDefault(); if (tabName.trim()) holdTab(tabName.trim()); }}>
              <Field label="Nouvelle addition vide" value={tabName} onChange={(e) => setTabName(e.target.value)} placeholder="Table 4, Koffi…" maxLength={60} />
              <button className="btn" disabled={busy || !tabName.trim()}>Ouvrir</button>
            </form>}
            {tab && <p className="small muted" style={{ margin: 0 }}>L'addition « {tab.name} » est dans le panier : gardez-la en attente ou encaissez-la avant d'en reprendre une autre.</p>}
            <div className="table-wrap"><table><thead><tr><th>Addition</th><th>Ouverte</th><th className="n">Total</th><th /></tr></thead><tbody>
              {tabs.map((b) => <tr key={b.id}><td><b>{b.name}</b><div className="small muted">{b.lines.reduce((a: number, l: any) => a + l.quantity, 0).toLocaleString('fr-FR')} article(s)</div></td>
                <td className="small">{new Date(b.openedAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}{b.openedBy ? ` · ${b.openedBy}` : ''}</td>
                <td className="n">{money(b.totalTtc)}</td>
                <td style={{ whiteSpace: 'nowrap' }}><button className="btn sm primary" disabled={busy || !!tab || cart.length > 0} onClick={() => resume(b)}>Reprendre</button>{' '}
                  <button className="btn sm danger" disabled={busy} onClick={() => cancelTab(b)}>Annuler</button></td></tr>)}
              {!tabs.length && <tr><td colSpan={4} className="muted" style={{ textAlign: 'center' }}>Aucune addition ouverte.</td></tr>}
            </tbody></table></div>
            {!tab && cart.length > 0 && tabs.length > 0 && <p className="small muted" style={{ margin: 0 }}>Pour reprendre une addition, mettez d'abord le ticket en cours en attente ou videz-le.</p>}
            <div className="row"><button className="btn" onClick={() => { setModal(null); focus(); }}>Fermer</button></div>
          </div>
        </div>
      )}

      {modal === 'queue' && (
        <div className="modal-back" onClick={() => setModal(null)}>
          <div className="modal" style={{ width: 'min(560px, 100%)' }} onClick={(e) => e.stopPropagation()}>
            <h2 style={{ margin: 0 }}>Ventes gardées sur cet appareil</h2>
            <p className="small muted" style={{ margin: 0 }}>Elles partent d’elles-mêmes au retour du réseau. Une vente refusée par le serveur reste ici avec son motif : montrez-la à un responsable pour la régulariser (elle ne sera jamais comptée deux fois).</p>
            {pendingProducts.length > 0 && <div className="table-wrap"><table><thead><tr><th>Article à créer</th><th>État</th></tr></thead><tbody>
              {pendingProducts.map((p) => <tr key={p.id}><td>{p.name}</td><td className="small">{p.error ? <span style={{ color: 'var(--crit)' }}>{p.error.message}</span> : 'En attente'}</td></tr>)}
            </tbody></table></div>}
            <div className="table-wrap"><table><thead><tr><th>Ticket</th><th>Heure</th><th className="n">Total</th><th>État</th></tr></thead><tbody>
              {queue.map((x) => <tr key={x.clientUuid}><td>{x.ticket?.number}</td><td>{new Date(x.createdAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}</td>
                <td className="n">{money(x.ticket?.totalTtc ?? 0)}</td><td className="small">{x.error ? <span style={{ color: 'var(--crit)' }}>{x.error.message}</span> : 'En attente'}</td></tr>)}
            </tbody></table></div>
            <div className="row"><button className="btn primary" onClick={() => sync()}>Envoyer maintenant</button><button className="btn" onClick={() => setModal(null)}>Fermer</button></div>
          </div>
        </div>
      )}
    </>
  );
}
