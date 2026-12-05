/**
 * Lecture d'une facture fournisseur à partir du texte de son PDF (lignes de cellules, extraites dans le navigateur).
 * Règles simples et prudentes : chaque valeur trouvée est une proposition, vérifiée par l'utilisateur avant
 * l'enregistrement ; ce qui n'est pas reconnu est signalé plutôt que deviné.
 */

export type Cells = string[];
const VAT_RATES = [18, 9, 0];
const MONTHS: Record<string, number> = {
  janvier: 1, janv: 1, fevrier: 2, fevr: 2, fev: 2, mars: 3, avril: 4, avr: 4, mai: 5, juin: 6, juillet: 7, juil: 7, aout: 8,
  septembre: 9, sept: 9, octobre: 10, oct: 10, novembre: 11, nov: 11, decembre: 12, dec: 12,
};

/** Texte sans accents, en minuscules, ponctuation réduite à des blancs. */
export const simplify = (v: string) => v.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9%]+/g, ' ').trim();
const compact = (v: string) => v.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** « 1 234 567 », « 1.234.567,50 », « 1,234.50 », « 15 000 FCFA » → nombre ; NaN sinon. */
export function toNumber(v: string): number {
  let s = v.replace(/[\s  ]/g, '').replace(/(fcfa|xof|cfa|f|€|eur|usd|\$)$/i, '');
  if (!/^-?[\d.,]+$/.test(s) || !/\d/.test(s)) return NaN;
  const comma = s.lastIndexOf(','), dot = s.lastIndexOf('.');
  if (comma >= 0 && dot >= 0) s = comma > dot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (comma >= 0) s = /^-?\d{1,3}(,\d{3})+$/.test(s) && !/,\d{2}$/.test(s) ? s.replace(/,/g, '') : s.replace(',', '.');
  else if (/^-?\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  return /^-?\d*\.?\d+$/.test(s) ? Number(s) : NaN;
}

/** Montants d'une cellule : la cellule entière, sinon les nombres qu'elle contient (« Total TTC : 1 180 000 F »). */
function amounts(cell: string): number[] {
  const whole = toNumber(cell.replace(/%$/, ''));
  if (!Number.isNaN(whole) && !/%/.test(cell)) return [whole];
  return [...cell.matchAll(/-?\d{1,3}(?:[\s  .]\d{3})+(?:,\d{1,2})?|-?\d+(?:[.,]\d{1,2})?/g)]
    .filter((m) => !/%/.test(cell.slice(m.index! + m[0].length, m.index! + m[0].length + 2)))
    .map((m) => toNumber(m[0])).filter((n) => !Number.isNaN(n));
}

const iso = (y: number, m: number, d: number) => {
  if (y < 100) y += 2000;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d && y >= 2000 && y <= 2100 ? dt.toISOString().slice(0, 10) : null;
};
/** Dates d'un texte : 31/01/2026, 31-01-26, 31.01.2026, 2026-01-31, 31 janvier 2026. */
export function dates(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b|\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})\b/g)) {
    const d = m[1] ? iso(+m[1], +m[2], +m[3]) : iso(+m[6], +m[5], +m[4]);
    if (d) out.push(d);
  }
  for (const m of simplify(text).matchAll(/\b(\d{1,2})(?:er)? ([a-z]+) (\d{4})\b/g)) {
    const month = MONTHS[m[2]];
    const d = month ? iso(+m[3], month, +m[1]) : null;
    if (d) out.push(d);
  }
  return out;
}

export interface Party { id: string; name: string; code?: string | null; taxId?: string | null }
export interface ReadLine { description: string; quantity: number; unitPrice: number; vatRate: number; productId: string | null }
export interface InvoiceReading {
  supplier: { contactId: string | null; name: string | null; taxId: string | null; matchedBy: 'tax_id' | 'name' | null };
  supplierRef: string | null; issueDate: string | null; dueDate: string | null; currency: string | null;
  totals: { ht: number | null; vat: number | null; ttc: number | null }; vatRate: number | null;
  lines: ReadLine[]; linesFrom: 'table' | 'total' | null; warnings: string[];
}

/** Dernière ligne (la plus basse) dont le libellé correspond, et son dernier montant. */
function labelled(rows: Cells[], test: (label: string) => boolean): number | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const label = simplify(rows[i].join(' '));
    if (!test(label)) continue;
    const nums = rows[i].flatMap(amounts).filter((n) => Math.abs(n) >= 1);
    // Le pourcentage (18 %) et les petits nombres ne sont pas des totaux ; on prend le dernier montant de la ligne.
    if (nums.length) return Math.abs(nums[nums.length - 1]);
  }
  return null;
}

/**
 * Lit une facture : `rows` sont les lignes du PDF (cellules de gauche à droite), `suppliers` les fournisseurs
 * connus, `products` les articles, `own` l'entreprise qui reçoit la facture (à ne pas confondre avec le fournisseur).
 */
export function readInvoice(rows: Cells[], ctx: { suppliers: Party[]; products: Party[]; own: { name: string; taxId: string | null } }): InvoiceReading {
  rows = rows.map((r) => r.map((c) => String(c ?? '').trim()).filter(Boolean)).filter((r) => r.length);
  const lines = rows.map((r) => r.join('  '));
  const text = lines.join('\n');
  const flat = compact(text), simple = simplify(text);
  const warnings: string[] = [];

  // Fournisseur : NCC présent dans le document, sinon nom connu ; l'entreprise destinataire est écartée.
  const ownTax = ctx.own.taxId ? compact(ctx.own.taxId) : null;
  let supplier: InvoiceReading['supplier'] = { contactId: null, name: null, taxId: null, matchedBy: null };
  const byTax = ctx.suppliers.find((s) => s.taxId && compact(s.taxId).length >= 6 && compact(s.taxId) !== ownTax && flat.includes(compact(s.taxId)));
  if (byTax) supplier = { contactId: byTax.id, name: byTax.name, taxId: byTax.taxId ?? null, matchedBy: 'tax_id' };
  else {
    const byName = ctx.suppliers.filter((s) => simplify(s.name).length >= 4 && simplify(s.name) !== simplify(ctx.own.name) && ` ${simple} `.includes(` ${simplify(s.name)} `))
      .sort((a, b) => b.name.length - a.name.length)[0];
    if (byName) supplier = { contactId: byName.id, name: byName.name, taxId: byName.taxId ?? null, matchedBy: 'name' };
  }
  if (!supplier.contactId) {
    // NCC lu sur le document (7 chiffres et une lettre), autre que celui de l'entreprise.
    const ncc = [...text.matchAll(/\b(\d{7}\s?[A-Z])\b/g)].map((m) => m[1].replace(/\s/g, '')).find((n) => compact(n) !== ownTax) ?? null;
    // Nom : première cellule de texte en tête du document (l'émetteur), hors mentions et hors entreprise destinataire.
    const first = rows.slice(0, 12).map((r) => r[0]).find((c) => /[a-z]{3}/i.test(c) && !/factur|invoice|date|page|client|n[°º]|ncc|rccm|t[ée]l/i.test(c) && !simplify(c).includes(simplify(ctx.own.name)));
    supplier = { contactId: null, name: first?.slice(0, 120) ?? null, taxId: ncc, matchedBy: null };
    warnings.push(supplier.taxId ? `Fournisseur non reconnu (NCC ${supplier.taxId}) : choisissez-le ou créez sa fiche.` : 'Fournisseur non reconnu : choisissez-le dans la liste.');
  }

  // Numéro de la facture du fournisseur.
  let supplierRef: string | null = null;
  for (const l of lines) {
    const m = l.match(/\b(?:facture|invoice|fact\.?|fa)\b[^\n]*?(?:n[°ºo]\.?|num[ée]ro|no\.?|#|:)\s*:?\s*([A-Z0-9][A-Z0-9\-/_.]*\d[A-Z0-9\-/_.]*)/i)
      ?? l.match(/\b(?:n[°º]|num[ée]ro)\s*(?:de\s+)?(?:la\s+)?facture\s*:?\s*([A-Z0-9][A-Z0-9\-/_.]*\d[A-Z0-9\-/_.]*)/i);
    if (m && !dates(m[1]).length) { supplierRef = m[1].replace(/[.:]$/, '').slice(0, 60); break; }
  }
  if (!supplierRef && /factur|invoice/i.test(text)) {
    // « FACTURE » en titre et « N° FV-2026/0457 » dans une cellule voisine.
    for (const c of rows.slice(0, 15).flat()) {
      const m = c.match(/^(?:n[°º]|no\.?|num[ée]ro|r[ée]f(?:[ée]rence)?\.?)\s*:?\s*([A-Z0-9][A-Z0-9\-/_.]*\d[A-Z0-9\-/_.]*)$/i);
      if (m && !dates(m[1]).length) { supplierRef = m[1].replace(/[.:]$/, '').slice(0, 60); break; }
    }
  }
  if (!supplierRef) warnings.push('Numéro de facture du fournisseur non trouvé : recopiez-le.');

  // Dates : échéance sur sa ligne ; date de facture sur une ligne « date » ou « facture », sinon la première date.
  const dueLine = lines.find((l) => /[ée]ch[ée]ance|date limite|due date|payable (?:le|avant)|à payer avant/i.test(l) && dates(l).length);
  const dueDate = dueLine ? dates(dueLine)[0] : null;
  const dateLine = lines.find((l) => l !== dueLine && /\bdate\b|\bdu\b|factur/i.test(l) && !/livraison|commande|[ée]ch[ée]ance/i.test(l) && dates(l).length);
  const issueDate = dateLine ? dates(dateLine)[0] : lines.filter((l) => l !== dueLine).flatMap(dates)[0] ?? null;
  if (!issueDate) warnings.push('Date de la facture non trouvée.');

  // Devise : francs CFA par défaut.
  const currency = /\b(EUR|euros?)\b|€/i.test(text) && !/\b(FCFA|XOF|F CFA)\b/i.test(text) ? 'EUR' : /\bUSD\b|\$/.test(text) && !/\b(FCFA|XOF)\b/i.test(text) ? 'USD' : null;
  if (currency) warnings.push(`Montants en ${currency} : vérifiez la devise et le cours.`);

  // Totaux : lignes « total HT », « TVA », « total TTC / net à payer », complétés l'un par l'autre.
  let ht = labelled(rows, (s) => /\b(total|montant|sous total|base)\b.*\b(ht|hors taxes?|h t)\b|\bht\b.*\btotal\b|\btotal hors/.test(s) && !/\bttc\b/.test(s));
  let vat = labelled(rows, (s) => /\btva\b|\bt v a\b|\btaxe sur la valeur/.test(s) && !/\b(ht|ttc|hors)\b/.test(s) && !/\bncc|numero|n tva|tva intra|exon/.test(s));
  let ttc = labelled(rows, (s) => /\bttc\b|net a payer|total a payer|montant a payer|toutes taxes|total general|\btotal du\b/.test(s));
  const rateMention = (() => { const m = simple.match(/\btva\b[^%]{0,20}?(\d{1,2}(?:[.,]\d+)?)\s*%/); return m ? toNumber(m[1]) : null; })();
  if (ttc === null && ht !== null && vat !== null) ttc = ht + vat;
  if (ht === null && ttc !== null && vat !== null) ht = ttc - vat;
  if (vat === null && ht !== null && ttc !== null) vat = Math.max(0, ttc - ht);
  if (vat === null && ht === null && ttc !== null) {
    if (rateMention) { ht = Math.round(ttc / (1 + rateMention / 100)); vat = ttc - ht; } else { ht = ttc; vat = 0; }
  }
  if (ht !== null && vat === null) vat = rateMention ? Math.round((ht * rateMention) / 100) : 0;
  if (ttc === null && ht !== null && vat !== null) ttc = ht + vat;
  let vatRate: number | null = null;
  if (ht && vat !== null) {
    const r = (vat / ht) * 100;
    vatRate = VAT_RATES.find((x) => Math.abs(x - r) < 0.6) ?? null;
    if (vatRate === null) warnings.push(`TVA de ${Math.round(r * 100) / 100} % : plusieurs taux ou taux inhabituel, vérifiez chaque ligne.`);
  } else if (rateMention !== null) vatRate = VAT_RATES.find((x) => Math.abs(x - rateMention) < 0.6) ?? null;
  if (ttc === null) warnings.push('Totaux non trouvés : saisissez les montants.');

  // Lignes de détail : quantité × prix unitaire = montant (à un franc près), désignation dans les cellules de texte.
  const found: ReadLine[] = [];
  for (const r of rows) {
    const label = simplify(r.join(' '));
    if (/\b(total|tva|net a payer|sous total|remise|acompte)\b/.test(label)) continue;
    const nums = r.map((c) => (/%/.test(c) ? NaN : toNumber(c)));
    const idx = nums.map((n, i) => (Number.isNaN(n) ? -1 : i)).filter((i) => i >= 0);
    if (idx.length < 3) continue;
    let hit: { q: number; p: number } | null = null;
    const amount = nums[idx[idx.length - 1]];
    for (let a = 0; a < idx.length - 1 && !hit; a++) for (let b = a + 1; b < idx.length - 1 && !hit; b++) {
      const q = nums[idx[a]], p = nums[idx[b]];
      if (q > 0 && q <= 1e6 && p > 0 && Math.abs(q * p - amount) <= Math.max(1, amount * 0.002)) hit = { q, p };
    }
    if (!hit) continue;
    const description = r.filter((c, i) => Number.isNaN(nums[i]) && !/%$/.test(c) && /[a-z]{2}/i.test(c)).join(' ').slice(0, 500);
    if (!description) continue;
    const rateCell = r.find((c) => /^\d{1,2}(?:[.,]\d+)?\s*%$/.test(c));
    const lineRate = rateCell ? VAT_RATES.find((x) => Math.abs(x - toNumber(rateCell.replace('%', ''))) < 0.6) : undefined;
    const product = ctx.products.find((p) => (p.code && simplify(description).split(' ').includes(simplify(p.code))) || (simplify(p.name).length >= 4 && simplify(description).includes(simplify(p.name))));
    found.push({ description, quantity: hit.q, unitPrice: hit.p, vatRate: lineRate ?? vatRate ?? 18, productId: product?.id ?? null });
  }
  const sum = found.reduce((s, l) => s + l.quantity * l.unitPrice, 0);
  let out: ReadLine[] = [], linesFrom: InvoiceReading['linesFrom'] = null;
  if (found.length && (ht === null || Math.abs(sum - ht) <= Math.max(2, ht * 0.005))) {
    out = found; linesFrom = 'table';
    if (ht === null) { ht = Math.round(sum); vat ??= 0; ttc ??= ht + vat; }
  } else if (ht !== null && ht > 0) {
    // Lignes illisibles ou ne correspondant pas au total : une ligne par taux, au total hors taxes.
    out = [{ description: `Facture ${supplierRef ?? ''}${supplier.name ? ` — ${supplier.name}` : ''}`.trim(), quantity: 1, unitPrice: ht, vatRate: vatRate ?? 18, productId: null }];
    linesFrom = 'total';
    warnings.push(found.length ? 'Les lignes lues ne correspondent pas au total hors taxes : une seule ligne au total est proposée, détaillez-la si besoin.' : 'Lignes de détail non reconnues : une seule ligne au total hors taxes est proposée.');
  }
  return { supplier, supplierRef, issueDate, dueDate, currency, totals: { ht, vat, ttc }, vatRate, lines: out, linesFrom, warnings };
}
