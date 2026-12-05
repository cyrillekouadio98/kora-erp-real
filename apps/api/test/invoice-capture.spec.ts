import { INestApplication } from '@nestjs/common';
import { readInvoice, toNumber } from '../src/modules/purchases/invoice-reader';
import { createApp, platformUser, resetDb, signup, TIERS } from './helpers';

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');

/** Facture telle que l'extrait le navigateur : une ligne par rangée du PDF, cellules de gauche à droite. */
const INVOICE = [
  ['QUINCAILLERIE DU PLATEAU SARL', 'FACTURE'],
  ['Boulevard de la République, Abidjan', 'N° FV-2026/0457'],
  ['NCC : 2201234 K', 'Date : 14/11/2026'],
  ['Client : Mon Entreprise', 'Échéance : 14/12/2026'],
  ['Désignation', 'Qté', 'P.U. HT', 'TVA', 'Montant HT'],
  ['Ciment CPJ 45 (sac 50 kg)', '200', '4 200', '18%', '840 000'],
  ['Fer à béton HA 10', '50', '3 500', '18%', '175 000'],
  ['Transport chantier', '1', '30 000', '18%', '30 000'],
  ['Total HT', '1 045 000'],
  ['TVA 18 %', '188 100'],
  ['Net à payer TTC', '1 233 100 FCFA'],
];
const ctx = (suppliers: any[] = [], products: any[] = []) => ({ suppliers, products, own: { name: 'Mon Entreprise', taxId: '1234567A' } });

describe('Lecture des factures fournisseurs (règles)', () => {
  it('lit les nombres écrits à la française ou à l’anglaise', () => {
    expect(toNumber('1 233 100')).toBe(1233100);
    expect(toNumber('1.234.567,50')).toBe(1234567.5);
    expect(toNumber('1,234.50')).toBe(1234.5);
    expect(toNumber('15 000 FCFA')).toBe(15000);
    expect(toNumber('Ciment')).toBeNaN();
  });

  it('lit le numéro, les dates, les lignes et les totaux ; reconnaît le fournisseur par son NCC et l’article par son nom', () => {
    const r = readInvoice(INVOICE, ctx([{ id: 's1', name: 'Quincaillerie du Plateau', taxId: '2201234K' }, { id: 's2', name: 'Autre', taxId: '9999999Z' }],
      [{ id: 'p1', name: 'Fer à béton', code: 'FER10' }]));
    expect(r.supplier).toMatchObject({ contactId: 's1', matchedBy: 'tax_id' });
    expect(r.supplierRef).toBe('FV-2026/0457');
    expect(r.issueDate).toBe('2026-11-14');
    expect(r.dueDate).toBe('2026-12-14');
    expect(r.totals).toEqual({ ht: 1045000, vat: 188100, ttc: 1233100 });
    expect(r.vatRate).toBe(18);
    expect(r.linesFrom).toBe('table');
    expect(r.lines).toEqual([
      { description: 'Ciment CPJ 45 (sac 50 kg)', quantity: 200, unitPrice: 4200, vatRate: 18, productId: null },
      { description: 'Fer à béton HA 10', quantity: 50, unitPrice: 3500, vatRate: 18, productId: 'p1' },
      { description: 'Transport chantier', quantity: 1, unitPrice: 30000, vatRate: 18, productId: null },
    ]);
    expect(r.warnings).toEqual([]);
  });

  it('fournisseur inconnu : propose son nom et son NCC ; lignes illisibles : une ligne au total hors taxes', () => {
    const rows = [...INVOICE.slice(0, 4), ['Prestations diverses du mois'], ...INVOICE.slice(8)];
    const r = readInvoice(rows, ctx());
    expect(r.supplier).toEqual({ contactId: null, name: 'QUINCAILLERIE DU PLATEAU SARL', taxId: '2201234K', matchedBy: null });
    expect(r.linesFrom).toBe('total');
    expect(r.lines).toEqual([expect.objectContaining({ quantity: 1, unitPrice: 1045000, vatRate: 18 })]);
    expect(r.warnings.join(' ')).toMatch(/Fournisseur non reconnu.*Lignes de détail non reconnues/);
  });

  it('total TTC seul avec mention du taux : retrouve le hors taxes', () => {
    const r = readInvoice([['Facture n° 88', 'du 3 novembre 2026'], ['Montant TTC (TVA 18 %)', '118 000']], ctx());
    expect(r.issueDate).toBe('2026-11-03');
    expect(r.supplierRef).toBe('88');
    expect(r.totals).toEqual({ ht: 100000, vat: 18000, ttc: 118000 });
  });
});

describe('Chargement des factures fournisseurs (API)', () => {
  let app: INestApplication;
  let owner: Awaited<ReturnType<typeof signup>>;
  let supplierId: string;

  beforeAll(async () => {
    await resetDb();
    app = await createApp();
    owner = await signup(app);
    supplierId = (await owner.agent.post('/company/contacts').send({ ...TIERS, kind: 'supplier', name: 'Quincaillerie du Plateau', taxId: '2201234K' })).body.id;
  });
  afterAll(async () => { await app.close(); });

  it("reste fermé tant que la fonctionnalité n'est pas activée", async () => {
    expect((await owner.agent.post('/company/purchases/documents/read').send({ lines: INVOICE })).body.error.code).toBe('feature_not_enabled');
    const sales = await platformUser(app, 'sales_admin');
    expect((await sales.agent.put(`/platform/companies/${owner.companyId}/features/supplier_invoice_capture`).send({ enabled: true })).body).toEqual({ ok: true });
  });

  it('propose le brouillon, garde le fichier joint et signale le doublon', async () => {
    const r = (await owner.agent.post('/company/purchases/documents/read').send({ lines: INVOICE })).body;
    expect(r).toMatchObject({ supplier: { contactId: supplierId }, supplierRef: 'FV-2026/0457', duplicate: null, totals: { ttc: 1233100 } });

    const doc = await owner.agent.post('/company/purchases/documents').send({ type: 'invoice', contactId: supplierId, supplierRef: r.supplierRef, issueDate: r.issueDate, dueDate: r.dueDate,
      lines: r.lines.map((l: any) => ({ description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, vatRate: l.vatRate })) });
    expect(doc.body.totalTtc).toBe(1233100);
    const a = await owner.agent.post(`/company/purchases/documents/${doc.body.id}/attachments`).query({ name: 'FV-0457.pdf' }).set('content-type', 'application/pdf').send(PDF);
    expect(a.status).toBe(201);
    const list = (await owner.agent.get(`/company/purchases/documents/${doc.body.id}/attachments`)).body;
    expect(list).toEqual([expect.objectContaining({ name: 'FV-0457.pdf', size: PDF.length })]);
    const file = await owner.agent.get(list[0].url).buffer(true).parse((res, cb) => { const d: Buffer[] = []; res.on('data', (c: Buffer) => d.push(c)); res.on('end', () => cb(null, Buffer.concat(d))); });
    expect(Buffer.compare(file.body, PDF)).toBe(0);

    const again = (await owner.agent.post('/company/purchases/documents/read').send({ lines: INVOICE })).body;
    expect(again.duplicate).toMatchObject({ id: doc.body.id });
    expect(again.warnings[0]).toMatch(/déjà enregistrée/);

    // Validé, le document garde son fichier.
    expect((await owner.agent.post(`/company/purchases/documents/${doc.body.id}/validate`)).status).toBe(200);
    expect((await owner.agent.delete(`/company/purchases/attachments/${list[0].id}`)).body.error.code).toBe('document_not_draft');
    const features = (await (await platformUser(app, 'sales_admin')).agent.get(`/platform/companies/${owner.companyId}/features`)).body;
    expect(JSON.stringify(features)).toMatch(/supplier_invoice_capture/);
  });
});
