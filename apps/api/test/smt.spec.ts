import { cashJournal, smtEligibility } from '../src/modules/accounting/smt';

describe('SMT : recettes et dépenses de trésorerie, éligibilité', () => {
  it('ventile chaque mouvement de trésorerie selon ses comptes de contrepartie', () => {
    const l = (entry: string, account: string, debit: number, credit: number) => ({ entry, account, debit, credit });
    const r = cashJournal([
      l('a', '571000', 118_000, 0), l('a', '701000', 0, 100_000), l('a', '443100', 0, 18_000), // vente au comptant TTC
      l('b', '411000', 0, 50_000), l('b', '521000', 50_000, 0), // encaissement client
      l('c', '622200', 80_000, 0), l('c', '661000', 20_000, 0), l('c', '571000', 0, 100_000), // dépense mixte : loyer et salaire
      l('d', '521000', 30_000, 0), l('d', '571000', 0, 30_000), // virement caisse → banque : sans effet
      l('e', '104000', 10_000, 0), l('e', '552000', 0, 10_000), // prélèvement de l'exploitant
    ], 200_000, 258_000);
    const amount = (rows: any[], k: string) => rows.find((x) => x.key === k).amount;
    expect([amount(r.receipts, 'sales'), amount(r.receipts, 'other')]).toEqual([168_000, 0]);
    expect([amount(r.payments, 'external'), amount(r.payments, 'staff'), amount(r.payments, 'withdrawals')]).toEqual([80_000, 20_000, 10_000]);
    expect(r).toMatchObject({ totalReceipts: 168_000, totalPayments: 110_000, computed: 258_000, balanced: true });
  });

  it('applique le plafond de chiffre d’affaires selon l’activité', () => {
    expect(smtEligibility(50_000_000, 'trade')).toMatchObject({ eligible: true, threshold: 60_000_000 });
    expect(smtEligibility(50_000_000, 'services')).toMatchObject({ eligible: false, threshold: 30_000_000 });
    expect(smtEligibility(25_000_000, 'mixed')).toMatchObject({ eligible: true, threshold: 30_000_000 });
  });
});
