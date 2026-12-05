import { INestApplication } from '@nestjs/common';
import { pnmRecord, PNM_LENGTH, sageCsv, sageTiers, toCp1252 } from '../src/modules/accounting/sage-export';
import { createApp, platformUser, resetDb, signup, TIERS } from './helpers';

const binary = (res: any, cb: (e: Error | null, b: Buffer) => void) => { const d: Buffer[] = []; res.on('data', (c: Buffer) => d.push(c)); res.on('end', () => cb(null, Buffer.concat(d))); };

describe('Export vers Sage 100', () => {
  it('enregistrement PNM : longueur fixe et zones à leur place', () => {
    const r = pnmRecord({ journal: 'VT', date: '2026-03-05', number: 'VT-2026-00012', reference: null, account: '411000', contactCode: 'CLI-00001', label: 'Facture FA-2026-00012 Société Générale', debit: 118000, credit: 0 });
    expect(r).toHaveLength(PNM_LENGTH);
    const at = (pos: number, len: number) => r.slice(pos - 1, pos - 1 + len);
    expect(at(1, 3)).toBe('VT ');
    expect(at(4, 6)).toBe('050326');
    expect(at(10, 2)).toBe('FC');
    expect(at(12, 13)).toBe('411000       ');
    expect(at(25, 1)).toBe('X');
    expect(at(26, 13)).toBe('CLI00001     ');
    expect(at(39, 13)).toBe('VT-2026-00012');
    expect(at(52, 25)).toBe('Facture FA-2026-00012 Soc');
    expect(at(84, 1)).toBe('D');
    expect(at(85, 20)).toBe('           118000.00');
    expect(at(105, 1)).toBe('N');
    const g = pnmRecord({ journal: 'OD', date: '2026-03-31', number: 'OD-2026-00001', reference: null, account: '661000', contactCode: null, label: 'Paie', debit: 0, credit: 5.5 });
    expect([g.slice(9, 11), g.slice(24, 25), g.slice(83, 84), g.slice(84, 104).trim()]).toEqual(['OD', 'G', 'C', '5.50']);
  });

  it('format paramétrable, codes tiers et encodage Windows-1252', () => {
    expect(sageCsv([{ journal: 'AC', date: '2026-01-31', number: 'AC-2026-00001', reference: 'F 12;3', account: '401000', contactCode: 'FRS-00002', label: 'Achat\nmarchandises', debit: 0, credit: 1500.5 }]))
      .toBe('AC;310126;FF;401000;FRS00002;AC-2026-00001;F 12 3;Achat marchandises;;1500,50\r\n');
    expect(sageTiers('tié-001')).toBe('TIE001');
    expect([...toCp1252('Échéance € œ')]).toEqual([0xc9, 0x63, 0x68, 0xe9, 0x61, 0x6e, 0x63, 0x65, 0x20, 0x80, 0x20, 0x9c]);
  });

  describe('route', () => {
    let app: INestApplication;
    let owner: Awaited<ReturnType<typeof signup>>;
    const year = Number(new Date().toISOString().slice(0, 4)) - 1;
    beforeAll(async () => {
      await resetDb();
      app = await createApp();
      owner = await signup(app);
      const client = (await owner.agent.post('/company/contacts').send({ kind: 'customer', name: 'Client Sage', ...TIERS })).body;
      const e = await owner.agent.post('/company/accounting/entries').send({ date: `${year}-02-10`, label: 'Vente', lines: [
        { account: '411000', label: 'Vente à Client Sage', debit: 50000, contactId: client.id }, { account: '701000', label: 'Vente', credit: 50000 }] });
      await owner.agent.post(`/company/accounting/entries/${e.body.id}/post`);
      await owner.agent.post('/company/accounting/entries').send({ date: `${year}-02-11`, label: 'Brouillon', lines: [
        { account: '622200', label: 'Loyer', debit: 1000 }, { account: '571100', label: 'Loyer', credit: 1000 }] });
    });
    afterAll(async () => { await app.close(); });
    const get = (q: Record<string, string>) => owner.agent.get('/company/accounting/sage-export').query({ from: `${year}-01-01`, to: `${year}-12-31`, ...q });

    it("reste fermée tant que la fonctionnalité n'est pas activée, puis exporte les seules écritures validées", async () => {
      expect((await get({})).body.error.code).toBe('feature_not_enabled');
      const sales = await platformUser(app, 'sales_admin');
      await sales.agent.put(`/platform/companies/${owner.companyId}/features/sage_export`).send({ enabled: true });

      const csv = await get({ format: 'csv' }).buffer(true).parse(binary);
      expect(csv.headers['content-disposition']).toContain(`sage-${year}-01-01-${year}-12-31.txt`);
      const rows = csv.body.toString('latin1').split('\r\n').filter(Boolean);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatch(new RegExp(`^OD;1002${String(year).slice(2)};OD;411000;CLI\\d{5};OD-${year}-\\d{5};;Vente à Client Sage;50000;$`));

      const pnm = await get({ format: 'pnm' }).buffer(true).parse(binary);
      const lines = pnm.body.toString('latin1').split('\r\n').filter(Boolean);
      expect(lines).toHaveLength(3); // nom de la société + 2 lignes
      expect(lines.slice(1).every((l: string) => l.length === PNM_LENGTH)).toBe(true);
      expect((await get({ from: `${year}-12-31`, to: `${year}-01-01` })).status).toBe(400);
    });
  });
});
