'use client';
import { money } from '@/lib/format';

export const METHOD_TYPES: Record<string, string> = { cash: 'Espèces', card: 'Carte bancaire', mobile_money: 'Mobile money', bank_transfer: 'Virement' };
export const OPERATORS: Record<string, string> = { orange: 'Orange Money', mtn: 'MTN MoMo', moov: 'Moov Money', wave: 'Wave' };
/** Catégories des mouvements de caisse (contrepartie comptable). */
export const CASH_IN: Record<string, string> = { transfer: 'Apport de fonds (coffre, banque)', other_income: 'Autre entrée' };
export const CASH_OUT: Record<string, string> = {
  transfer: 'Dépôt en banque ou au coffre', transport: 'Transport', fuel: 'Carburant', supplies: 'Fournitures', maintenance: 'Entretien, réparation', telecom: 'Téléphone, internet',
  electricity: 'Électricité', water: 'Eau', rent: 'Loyer', salaries: 'Avance sur salaire', taxes: 'Impôts et taxes', bank_fees: 'Frais bancaires', owner_withdrawal: "Retrait de l'exploitant", other_expense: 'Autre dépense',
};
export const SESSION_STATUS: Record<string, string> = { open: 'Ouverte', closing: 'En clôture', closed: 'Clôturée' };

const time = (v?: string | null) => (v ? new Date(v).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
export const qty = (n: number) => n.toLocaleString('fr-FR', { maximumFractionDigits: 3 });

/**
 * Montants d'une ligne, exactement comme l'API : prix TTC en francs, remise (montant, sinon pourcentage),
 * HT = TTC / (1 + taux) arrondi, TVA = TTC − HT ; la réduction se mesure contre le prix catalogue.
 */
export function lineAmounts(l: { quantity: number; listPrice: number; unitPrice: number; discountPct?: number; discountAmount?: number; vatRate: number }) {
  const gross = Math.round(l.unitPrice * l.quantity);
  const discount = Math.min(gross, l.discountAmount ? Math.round(l.discountAmount) : Math.round((gross * (l.discountPct ?? 0)) / 100));
  const ttc = gross - discount;
  const ht = Math.round(ttc / (1 + l.vatRate / 100));
  const list = Math.round(l.listPrice * l.quantity);
  return { gross, discount, ttc, ht, vat: ttc - ht, reductionPct: list ? (Math.max(0, list - ttc) / list) * 100 : 0 };
}

function Head({ company, title, sub }: { company: any; title: string; sub: React.ReactNode }) {
  return (
    <div className="tk-head">
      {company?.logo && <img src={company.logo} alt="" />}
      <b className="tk-name">{company?.name}</b>
      {sub}
      {(company?.taxId || company?.rccm) && <span>{company.taxId ? `NCC ${company.taxId}` : ''}{company.taxId && company.rccm ? ' · ' : ''}{company.rccm ? `RCCM ${company.rccm}` : ''}</span>}
      <b className="tk-title">{title}</b>
    </div>
  );
}

/** Ticket de caisse ou avoir, au format de l'imprimante de la caisse (80 ou 58 mm). */
export function PosTicket({ t, width = 80 }: { t: any; width?: number }) {
  const refund = t.type === 'refund';
  return (
    <div className={`tk print-area${width === 58 ? ' tk58' : ''}`}>
      <Head company={t.company} title={`${refund ? 'Avoir' : 'Ticket'} ${t.number}`} sub={<>
        {t.receiptHeader && <span style={{ whiteSpace: 'pre-line' }}>{t.receiptHeader}</span>}
        <span>{t.siteName}{t.siteAddress ? ` — ${t.siteAddress}` : ''}</span>
        {t.sitePhone && <span>Tél. {t.sitePhone}</span>}
      </>} />
      <div className="tk-meta"><span>{time(t.soldAt)}</span><span>{t.configName}</span></div>
      <div className="tk-meta"><span>Caissier : {t.cashier ?? '—'}</span>{t.sessionNumber && <span>{t.sessionNumber}</span>}</div>
      {t.customer && <div className="tk-meta"><span>Client : {t.customer}</span></div>}
      {refund && <div className="tk-meta"><span>Retour sur le ticket {t.originNumber}{t.reason ? ` — ${t.reason}` : ''}</span></div>}
      {t.offline && <div className="tk-meta"><span>Vente enregistrée hors connexion</span></div>}
      <div className="tk-lines">
        {t.lines.map((l: any, i: number) => (
          <div key={i} className="tk-line">
            <div>{l.description}</div>
            <div className="tk-row"><span>{qty(l.quantity)} × {money(l.unitPrice)}{l.discountAmount ? ` − ${money(l.discountAmount)}` : ''}</span><b>{refund ? '− ' : ''}{money(l.totalTtc)}</b></div>
          </div>
        ))}
      </div>
      {t.totalDiscount > 0 && <div className="tk-row small"><span>Dont remises</span><span>{money(t.totalDiscount)}</span></div>}
      <div className="tk-total"><span>{refund ? 'REMBOURSÉ TTC' : 'TOTAL TTC'}</span><b>{money(t.totalTtc)}</b></div>
      {t.depositTotal > 0 && <div className="tk-sub">
        {(t.deposits ?? []).map((d: any, i: number) => <div key={i} className="tk-row"><span>Consigne {qty(d.quantity)} × {d.name} à {money(d.unitPrice)}</span><span>{money(d.amount)}</span></div>)}
        <div className="tk-row"><b>À PAYER (consigne comprise)</b><b>{money(t.totalTtc + t.depositTotal)}</b></div>
        <div className="small">La consigne est remboursée au retour des emballages vides.</div>
      </div>}
      <div className="tk-sub">
        {t.payments.map((p: any, i: number) => <div key={i} className="tk-row"><span>{p.method}{p.tendered ? ' reçues' : ''}{p.reference ? ` (${p.reference})` : ''}</span><span>{money(p.tendered ?? p.amount)}</span></div>)}
        {t.change > 0 && <div className="tk-row"><b>Monnaie rendue</b><b>{money(t.change)}</b></div>}
      </div>
      <div className="tk-sub">
        {t.vat.map((v: any) => <div key={v.rate} className="tk-row"><span>TVA {v.rate} % sur {money(v.ht)}</span><span>{money(v.vat)}</span></div>)}
        <div className="tk-row"><span>Total HT</span><span>{money(t.totalHt)}</span></div>
      </div>
      {t.approvedBy && <div className="tk-meta"><span>Remise validée par {t.approvedBy}</span></div>}
      <p className="tk-foot" style={{ whiteSpace: 'pre-line' }}>{t.receiptFooter || 'Merci de votre visite et à bientôt !'}<br />Articles : {t.lines.reduce((a: number, l: any) => a + l.quantity, 0).toLocaleString('fr-FR')}</p>
    </div>
  );
}

/** Rapport X (session en cours) ou Z (clôture) d'une session de caisse. */
export function ZReport({ r }: { r: any }) {
  const s = r.session;
  const moves = r.cashMoves ?? [];
  return (
    <div className="tk print-area">
      <Head company={r.company} title={r.kind === 'Z' ? 'Rapport de clôture (Z)' : 'Rapport intermédiaire (X)'} sub={<span>{s.configName} · session {s.number}</span>} />
      <div className="tk-sub">
        <div className="tk-row"><span>Ouverture</span><span>{time(s.openedAt)}</span></div>
        <div className="tk-row"><span>par</span><span>{s.openedBy}</span></div>
        {s.countedAt && <><div className="tk-row"><span>Comptage</span><span>{time(s.countedAt)}</span></div><div className="tk-row"><span>par</span><span>{s.countedBy}</span></div></>}
        {s.closedAt && <><div className="tk-row"><span>Clôture validée</span><span>{time(s.closedAt)}</span></div><div className="tk-row"><span>par</span><span>{s.closedBy}</span></div></>}
        {r.entryNumber && <div className="tk-row"><span>Écriture comptable</span><span>{r.entryNumber}</span></div>}
      </div>
      {s.legacy && <p className="small" style={{ margin: 0 }}>Session de l’ancien point de vente : ses tickets sont des factures, consultables dans Ventes.</p>}
      <div className="tk-sub">
        <div className="tk-row"><span>Ventes ({r.sales.count} tickets)</span><span>{money(r.sales.ttc)}</span></div>
        {r.refunds.count > 0 && <div className="tk-row"><span>Retours ({r.refunds.count})</span><span>− {money(r.refunds.ttc)}</span></div>}
        {r.sales.discount > 0 && <div className="tk-row"><span>Remises accordées</span><span>{money(r.sales.discount)}</span></div>}
        <div className="tk-row"><span>Panier moyen</span><span>{money(r.average)}</span></div>
        <div className="tk-row"><span>Total HT net</span><span>{money(r.net.ht)}</span></div>
        {r.byVat.map((v: any) => <div key={v.rate} className="tk-row"><span>TVA {v.rate} % sur {money(v.ht)}</span><span>{money(v.vat)}</span></div>)}
      </div>
      <div className="tk-total"><span>CHIFFRE NET TTC</span><b>{money(r.net.ttc)}</b></div>
      {r.deposits > 0 && <div className="tk-row"><span>Consignes encaissées avec les ventes (hors chiffre)</span><span>{money(r.deposits)}</span></div>}
      <div className="tk-sub">
        <b>Encaissements nets</b>
        {r.byMethod.map((m: any) => <div key={m.method} className="tk-row"><span>{m.method}{m.out ? ` (− ${money(m.out)} remboursés)` : ''}</span><span>{money(m.net)}</span></div>)}
        {!r.byMethod.length && <span>Aucun encaissement.</span>}
      </div>
      <div className="tk-sub">
        <b>Tiroir-caisse</b>
        <div className="tk-row"><span>Fond de caisse</span><span>{money(r.cash.openingFloat)}</span></div>
        {moves.map((m: any, i: number) => <div key={i} className="tk-row"><span>{m.direction === 'in' ? 'Entrée' : 'Sortie'} : {m.reason}</span><span>{m.direction === 'in' ? '+ ' : '− '}{money(m.amount)}</span></div>)}
        <div className="tk-row"><span>Espèces attendues</span><span>{money(r.cash.expected ?? 0)}</span></div>
        {r.cash.counted != null && <div className="tk-row"><span>Espèces comptées</span><span>{money(r.cash.counted)}</span></div>}
        {r.cash.difference != null && <div className="tk-row"><b>Écart</b><b>{r.cash.difference > 0 ? '+ ' : ''}{money(r.cash.difference)}</b></div>}
        {s.closingNote && <span>Note : {s.closingNote}</span>}
      </div>
      {r.top.length > 0 && <div className="tk-sub">
        <b>Meilleures ventes</b>
        {r.top.map((x: any, i: number) => <div key={i} className="tk-row"><span>{qty(x.quantity)} × {x.description}</span><span>{money(x.ttc)}</span></div>)}
      </div>}
      <p className="tk-foot">Édité le {time(new Date().toISOString())}</p>
    </div>
  );
}

/** Texte du ticket pour WhatsApp (avec le lien de consultation quand il est connu). */
export function ticketText(t: any, url?: string | null) {
  const lines = t.lines.map((l: any) => `${qty(l.quantity)} × ${l.description} : ${money(l.totalTtc)}`).join('\n');
  return `${t.company?.name ?? ''}\n${t.type === 'refund' ? 'Avoir' : 'Ticket'} ${t.number} du ${time(t.soldAt)}\n${lines}\nTotal TTC : ${money(t.totalTtc)}${t.depositTotal > 0 ? `\nConsigne des emballages : ${money(t.depositTotal)}\nÀ payer : ${money(t.totalTtc + t.depositTotal)}` : ''}${url ? `\n\nVotre ticket : ${url}` : ''}\nMerci de votre visite !`;
}
