'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { dateTime } from '@/lib/format';
import { Alert, useAction } from '@/components/ui';

/** Facture normalisée électronique (FNE) de la DGI : sticker, certification et paramètres. */
export const FNE_TEMPLATES: Record<string, string> = {
  B2B: 'B2B — entreprise avec NCC', B2C: 'B2C — particulier', B2G: 'B2G — administration publique', B2F: 'B2F — client à l’étranger',
};
export const FNE_PAYMENTS: Record<string, string> = {
  cash: 'Espèces', card: 'Carte bancaire', check: 'Chèque', 'mobile-money': 'Mobile money', transfer: 'Virement', deferred: 'À terme (non encore payé)',
};

/**
 * Sticker de la pièce certifiée, imprimé avec elle : logo FNE, numéro FNE en série annuelle et QR code de vérification.
 * Les trois éléments sont obligatoires ensemble.
 */
export function FneSticker({ fne, type }: { fne: any; type: string }) {
  if (!fne) return null;
  return (
    <div className="fne-sticker">
      {fne.qr && <img className="fne-qr" src={fne.qr} alt={`QR code de vérification de la ${type === 'credit_note' ? 'facture d’avoir' : 'facture'} ${fne.reference}`} />}
      <img className="fne-logo" src="/fne-logo.jpg" alt="Facture normalisée électronique" />
      <div className="fne-ref">
        <span className="small muted">{type === 'credit_note' ? 'Facture d’avoir' : 'Facture de vente'} FNE N°</span>
        <b>{fne.reference}</b>
        {fne.environment === 'test' && <span className="fne-test">Spécimen — environnement de test de la DGI, sans valeur fiscale</span>}
        {fne.verifyUrl && <a className="small no-print" href={fne.verifyUrl} target="_blank" rel="noopener noreferrer">Vérifier sur la plateforme FNE</a>}
      </div>
    </div>
  );
}

/** Certification d'une facture ou d'un avoir émis : aperçu de ce qui sera envoyé, puis appel à la plateforme FNE. */
export function FneCertify({ doc, onClose, onDone }: { doc: any; onClose: () => void; onDone: (d: any) => void }) {
  const [p, setP] = useState<any>(null);
  const [method, setMethod] = useState('');
  const { busy, error, run } = useAction();
  useEffect(() => { run(async () => { const r = await api(`/company/fne/documents/${doc.id}`); setP(r); setMethod(r.paymentMethod ?? 'deferred'); }); }, [doc.id]); // eslint-disable-line
  const invoice = doc.type === 'invoice';
  return (
    <div className="modal-back" onClick={onClose}>
      <form className="modal" style={{ width: 'min(540px, 100%)' }} onClick={(e) => e.stopPropagation()} onSubmit={(e) => {
        e.preventDefault();
        run(async () => { onDone(await api(`/company/fne/documents/${doc.id}/certify`, { body: invoice ? { paymentMethod: method } : {} })); });
      }}>
        <h2>Certifier {invoice ? 'la facture' : "l'avoir"} {doc.number} (FNE)</h2>
        <Alert>{error}</Alert>
        {!p ? <p className="small muted">Préparation…</p> : <>
          {p.environment === 'test' && <Alert kind="info">Environnement de <b>test</b> de la DGI : la pièce reçoit un numéro de spécimen, sans valeur fiscale.</Alert>}
          {p.problems.length > 0 && <div className="alert warn"><b>À compléter avant de certifier :</b><ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{p.problems.map((x: string) => <li key={x}>{x}</li>)}</ul></div>}
          <dl className="fne-preview">
            <dt>Type de facturation</dt><dd>{FNE_TEMPLATES[p.template] ?? p.template}</dd>
            {p.customer && <><dt>Client</dt><dd>{p.customer.name}{p.customer.ncc && p.template === 'B2B' ? ` · NCC ${p.customer.ncc}` : ''}<div className="small muted">{[p.customer.phone, p.customer.email].filter(Boolean).join(' · ')}</div></dd></>}
            {p.site && <><dt>Établissement / point de vente</dt><dd>{p.site.establishment} · {p.site.pointOfSale}</dd></>}
            {p.stickerBalance !== null && p.stickerBalance !== undefined && <><dt>Solde de stickers</dt><dd>{p.stickerBalance.toLocaleString('fr-FR')} (au dernier envoi)</dd></>}
          </dl>
          {invoice && <label className="field">Mode de paiement déclaré à la DGI
            <select className="input" value={method} onChange={(e) => setMethod(e.target.value)}>{Object.entries(FNE_PAYMENTS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>}
          <p className="small muted" style={{ margin: 0 }}>{invoice
            ? 'La plateforme FNE attribue le numéro FNE et le QR code ; un sticker est consommé. La facture certifiée ne peut plus revenir en brouillon : elle se corrige par un avoir.'
            : "L'avoir reprend, en quantité, les articles de la facture certifiée. Un sticker est consommé."}</p>
        </>}
        <div className="row"><button className="btn primary" disabled={busy || !p || p.problems.length > 0}>{busy && p ? 'Certification…' : 'Certifier'}</button>
          <button type="button" className="btn" onClick={onClose}>Annuler</button></div>
      </form>
    </div>
  );
}

/** Paramètres FNE (fiche entreprise) : environnement, clé API, code du taux 0 %, établissement et point de vente de chaque site. */
export function FneSettings({ editable }: { editable: boolean }) {
  const [s, setS] = useState<any>(null);
  const [key, setKey] = useState('');
  const [saved, setSaved] = useState(false);
  const { busy, error, run } = useAction();
  useEffect(() => { api('/company/fne/settings').then(setS, () => {}); }, []);
  if (!s) return null;
  const save = (e: React.FormEvent, extra: Record<string, unknown> = {}) => {
    e.preventDefault();
    run(async () => {
      const r = await api('/company/fne/settings', { method: 'PUT', body: {
        environment: s.environment, zeroVatCode: s.zeroVatCode, ...(key ? { apiKey: key } : {}),
        sites: s.sites.map((x: any) => ({ siteId: x.siteId, establishment: x.establishment || null, pointOfSale: x.pointOfSale || null })), ...extra,
      } });
      setS(r); setKey(''); setSaved(true);
    });
  };
  const setSite = (i: number, patch: any) => setS({ ...s, sites: s.sites.map((x: any, j: number) => (j === i ? { ...x, ...patch } : x)) });
  return (
    <form className="card form" onSubmit={save}>
      <h2 style={{ margin: 0 }}>Facture normalisée électronique (FNE)</h2>
      <p className="small muted" style={{ margin: 0 }}>Les factures et avoirs émis dans Kora sont certifiés sur la plateforme FNE de la DGI : chacun reçoit un numéro FNE et un QR code, et consomme un sticker acheté dans votre espace FNE.</p>
      <Alert>{error}</Alert>{saved && <Alert kind="ok">Paramètres FNE enregistrés.</Alert>}
      {s.stickerWarning && <Alert kind="warn">Votre solde de stickers est bas : rechargez-le dans votre espace FNE (Gestion des stickers).</Alert>}
      <div className="grid2">
        <label className="field">Environnement
          <select className="input" disabled={!editable} value={s.environment} onChange={(e) => setS({ ...s, environment: e.target.value })}>
            <option value="test">Test (spécimens, avant validation par la DGI)</option>
            <option value="prod" disabled={!s.prodAvailable}>Production{s.prodAvailable ? '' : ' (adresse pas encore configurée par Kora)'}</option>
          </select></label>
        <label className="field">Clé API de l'espace FNE
          <input className="input" type="password" autoComplete="off" disabled={!editable} value={key} onChange={(e) => setKey(e.target.value)}
            placeholder={s.keySet ? `Clé enregistrée (…${s.keyHint ?? ''}) — saisir pour la remplacer` : 'Paramétrage › API Key de votre espace FNE'} />
          <span className="small muted">Visible par le gestionnaire principal dans l'onglet « Paramétrage » de l'espace FNE. Elle est chiffrée et ne sera plus affichée.</span></label>
        <label className="field">Articles à 0 % de TVA
          <select className="input" disabled={!editable} value={s.zeroVatCode} onChange={(e) => setS({ ...s, zeroVatCode: e.target.value })}>
            <option value="TVAD">TVAD — exonération légale (TEE, RME, micro-entreprise)</option>
            <option value="TVAC">TVAC — exonération conventionnelle</option>
          </select></label>
        <div className="field fne-field">Solde de stickers
          <b style={{ color: 'var(--ink)' }}>{s.stickerBalance === null ? '—' : s.stickerBalance.toLocaleString('fr-FR')}</b>
          <span className="small muted" style={{ fontWeight: 400 }}>{s.balanceAt ? `Au ${dateTime(s.balanceAt)}, d'après la dernière certification.` : 'Connu après la première certification.'}</span></div>
      </div>
      <div className="field fne-field">Établissement et point de vente de chaque site
        <span className="small muted" style={{ fontWeight: 400 }}>Les noms exacts créés dans « Établissements et points de vente » de votre espace FNE ; sinon la plateforme refuse la facture.</span>
        <div className="table-wrap"><table>
          <thead><tr><th>Site Kora</th><th>Établissement FNE</th><th>Point de vente FNE</th></tr></thead>
          <tbody>{s.sites.map((x: any, i: number) => (
            <tr key={x.siteId}><td>{x.siteName}</td>
              <td><input className="input" disabled={!editable} value={x.establishment ?? ''} onChange={(e) => setSite(i, { establishment: e.target.value })} aria-label={`Établissement FNE du site ${x.siteName}`} /></td>
              <td><input className="input" disabled={!editable} value={x.pointOfSale ?? ''} onChange={(e) => setSite(i, { pointOfSale: e.target.value })} aria-label={`Point de vente FNE du site ${x.siteName}`} /></td></tr>))}</tbody>
        </table></div>
      </div>
      {editable && <div className="row"><button className="btn primary" disabled={busy}>Enregistrer</button>
        {s.keySet && <button type="button" className="btn danger" disabled={busy} onClick={(e) => { if (window.confirm('Supprimer la clé API FNE ? Plus aucune pièce ne pourra être certifiée.')) save(e as any, { apiKey: null }); }}>Supprimer la clé</button>}</div>}
    </form>
  );
}
