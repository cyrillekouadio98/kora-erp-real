'use client';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { api, ApiError } from '@/lib/api';
import { money } from '@/lib/format';
import { newUuid } from '@/lib/pos-offline';
import { useSession } from '@/components/session';
import { PosTicket, qty, ticketText } from '@/components/pos';
import { Alert, Field, Pill, useAction } from '@/components/ui';

const when = (v: string) => new Date(v).toLocaleString('fr-FR', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

/** Tickets et avoirs de caisse : recherche, réimpression, envoi, retour sur un ticket. */
export default function PosTicketsPage() {
  return <Suspense><PosTickets /></Suspense>;
}

function PosTickets() {
  const params = useSearchParams();
  const router = useRouter();
  const { can, ctx, me } = useSession();
  const [q, setQ] = useState('');
  const [date, setDate] = useState('');
  const [rows, setRows] = useState<any[] | null>(null);
  const [t, setT] = useState<any>(null);
  const [refund, setRefund] = useState<any>(null);
  const [sessions, setSessions] = useState<any[]>([]);
  const [share, setShare] = useState<{ url?: string; email: string; phone: string; sent?: boolean }>({ email: '', phone: '' });
  const { busy, error, run } = useAction();
  const open = params.get('id');

  const load = useCallback(() => run(async () => setRows(await api(`/company/pos/orders?${new URLSearchParams({ ...(q ? { q } : {}), ...(date ? { from: date, to: date } : {}) })}`))), [q, date]); // eslint-disable-line
  useEffect(() => { const h = setTimeout(load, 250); return () => clearTimeout(h); }, [load]);
  useEffect(() => {
    if (open) run(async () => { const x = await api<any>(`/company/pos/orders/${open}`); setT(x); setShare({ email: x.customerEmail ?? '', phone: x.customerPhone ?? '' }); });
    else { setT(null); setRefund(null); }
  }, [open]); // eslint-disable-line
  const show = (id: string | null) => router.replace(id ? `/app/pos/tickets?id=${id}` : '/app/pos/tickets', { scroll: false });

  // Retour : sur une session ouverte (de préférence la sienne), lignes et quantités rendues, remboursement.
  const startRefund = () => run(async () => {
    const open = (await api<any[]>('/company/pos/sessions?status=open'));
    setSessions(open);
    const mine = open.find((s) => s.openedById === me.user.id) ?? open[0];
    if (!mine) throw new ApiError(400, 'pos', 'Aucune session de caisse ouverte : ouvrez une caisse pour rembourser le client.');
    const kit = await api<any>(`/company/pos/sessions/${mine.id}`);
    setRefund({ sessionId: mine.id, methods: kit.methods, methodId: kit.methods.find((m: any) => m.type === 'cash')?.id, reason: '', restock: true, qty: Object.fromEntries(t.lines.map((l: any) => [l.id, ''])) });
  });
  const changeSession = (sessionId: string) => run(async () => { const kit = await api<any>(`/company/pos/sessions/${sessionId}`); setRefund({ ...refund, sessionId, methods: kit.methods, methodId: kit.methods.find((m: any) => m.type === 'cash')?.id }); });
  const chosen = refund ? t.lines.filter((l: any) => Number(String(refund.qty[l.id]).replace(',', '.')) > 0).map((l: any) => ({ lineId: l.id, quantity: Number(String(refund.qty[l.id]).replace(',', '.')), l })) : [];
  // Estimation affichée (le serveur fait le calcul exact au prorata, reliquat compris).
  const estimate = chosen.reduce((a: number, x: any) => a + Math.round((x.l.totalTtc * x.quantity) / x.l.quantity), 0);
  const doRefund = () => run(async () => {
    const r = await api<any>(`/company/pos/orders/${t.id}/refund`, { body: { clientUuid: newUuid(), sessionId: refund.sessionId, reason: refund.reason, restock: refund.restock,
      lines: chosen.map((x: any) => ({ lineId: x.lineId, quantity: x.quantity })), ...(refund.methodId ? { methodId: refund.methodId } : {}) } });
    setRefund(null); await load(); show(r.id);
  });

  const sendMail = () => run(async () => { await api(`/company/pos/orders/${t.id}/send`, { body: { email: share.email } }); setShare({ ...share, sent: true }); });
  const whatsapp = () => run(async () => {
    const url = share.url ?? (await api<any>(`/company/pos/orders/${t.id}/share`)).url;
    setShare({ ...share, url });
    const phone = share.phone.replace(/[^\d]/g, '').replace(/^0/, '225');
    window.open(`https://wa.me/${phone}?text=${encodeURIComponent(ticketText(t, url))}`, '_blank', 'noopener');
  });

  return (
    <>
      <div className="page-head"><h1>Tickets de caisse</h1>
        <div className="row">
          <input className="input" style={{ width: 240 }} type="search" placeholder="Numéro de ticket ou client" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Rechercher" />
          <input className="input" style={{ width: 170 }} type="date" value={date} onChange={(e) => setDate(e.target.value)} aria-label="Jour" />
        </div>
      </div>
      <Alert>{!t && error}</Alert>
      <div className="table-wrap"><table>
        <thead><tr><th>Ticket</th><th>Heure</th><th>Caisse</th><th>Articles</th><th>Paiement</th><th>Caissier</th><th className="n">Total TTC</th></tr></thead>
        <tbody>
          {rows?.map((r) => (
            <tr key={r.id} style={{ cursor: 'pointer' }} onClick={() => show(r.id)}>
              <td style={{ whiteSpace: 'nowrap' }}><code className="k">{r.number}</code> {r.type === 'refund' && <Pill tone="warn">Avoir</Pill>}{r.offline && <span className="small muted"> hors ligne</span>}</td>
              <td style={{ whiteSpace: 'nowrap' }}>{when(r.soldAt)}</td>
              <td>{r.configName}<div className="small muted">{r.sessionNumber}</div></td>
              <td className="small" style={{ maxWidth: 320 }}>{r.itemNames}{r.customer && <div className="muted">Client : {r.customer}</div>}</td>
              <td className="small">{r.methods}</td>
              <td className="small">{r.cashier}</td>
              <td className="n" style={{ whiteSpace: 'nowrap' }}>{r.type === 'refund' ? '− ' : ''}{money(r.totalTtc)}</td>
            </tr>
          ))}
          {rows && !rows.length && <tr><td colSpan={7} className="muted" style={{ textAlign: 'center', padding: 28 }}>Aucun ticket.</td></tr>}
        </tbody>
      </table></div>

      {t && !refund && (
        <div className="modal-back" onClick={() => show(null)}>
          <div className="modal" style={{ width: 'min(460px, 100%)' }} onClick={(e) => e.stopPropagation()}>
            <Alert>{error}</Alert>
            <PosTicket t={t} width={t.printerWidth} />
            {t.refunds?.length > 0 && <div className="small no-print">Retours : {t.refunds.map((r: any) => <a key={r.id} href={`/app/pos/tickets?id=${r.id}`} onClick={(e) => { e.preventDefault(); show(r.id); }}>{r.number} ({money(r.totalTtc)}) </a>)}</div>}
            <div className="row no-print">
              <button className="btn primary" onClick={() => window.print()}>Imprimer</button>
              {t.type === 'sale' && can('pos.refund') && !ctx?.readOnly && t.lines.some((l: any) => l.refundable > 0) && <button className="btn" disabled={busy} onClick={startRefund}>Faire un retour</button>}
              <button className="btn" onClick={() => show(null)}>Fermer</button>
            </div>
            <div className="no-print" style={{ display: 'grid', gap: 8 }}>
              <div className="row"><input className="input" style={{ flex: 1, minWidth: 160 }} type="tel" value={share.phone} onChange={(e) => setShare({ ...share, phone: e.target.value })} placeholder="WhatsApp du client" aria-label="Numéro WhatsApp" />
                <button className="btn" disabled={busy} onClick={whatsapp}>WhatsApp</button></div>
              {can('pos.sell') && <div className="row"><input className="input" style={{ flex: 1, minWidth: 160 }} type="email" value={share.email} onChange={(e) => setShare({ ...share, email: e.target.value, sent: false })} placeholder="E-mail du client" aria-label="E-mail du client" />
                <button className="btn" disabled={busy || !share.email.includes('@') || share.sent} onClick={sendMail}>{share.sent ? 'Envoyé' : 'E-mail'}</button></div>}
            </div>
          </div>
        </div>
      )}

      {t && refund && (
        <div className="modal-back" onClick={() => setRefund(null)}>
          <form className="modal" style={{ width: 'min(620px, 100%)' }} onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); doRefund(); }}>
            <h2 style={{ margin: 0 }}>Retour sur le ticket {t.number}</h2>
            <Alert>{error}</Alert>
            <div className="table-wrap"><table><thead><tr><th>Article</th><th className="n">Vendu</th><th className="n">Encore rendable</th><th className="n">Rendu</th></tr></thead><tbody>
              {t.lines.map((l: any) => <tr key={l.id}><td>{l.description}<div className="small muted">{money(l.totalTtc)}</div></td><td className="n">{qty(l.quantity)}</td><td className="n">{qty(l.refundable)}</td>
                <td className="n"><input className="input" style={{ width: 90 }} type="number" min={0} max={l.refundable} step="any" disabled={l.refundable <= 0} value={refund.qty[l.id]}
                  onChange={(e) => setRefund({ ...refund, qty: { ...refund.qty, [l.id]: e.target.value } })} aria-label={`Quantité rendue de ${l.description}`} /></td></tr>)}
            </tbody></table></div>
            <Field label="Motif du retour" required minLength={2} value={refund.reason} onChange={(e) => setRefund({ ...refund, reason: e.target.value })} placeholder="Article défectueux, erreur de caisse…" />
            <label className="row small"><input type="checkbox" checked={refund.restock} onChange={(e) => setRefund({ ...refund, restock: e.target.checked })} /> Remettre la marchandise en stock (décochez pour un article abîmé)</label>
            <div className="grid2">
              {sessions.length > 1 && <label className="field">Session qui rembourse
                <select className="input" value={refund.sessionId} onChange={(e) => changeSession(e.target.value)}>{sessions.map((s) => <option key={s.id} value={s.id}>{s.configName} · {s.number} ({s.openedBy})</option>)}</select></label>}
              <label className="field">Remboursement
                <select className="input" value={refund.methodId ?? ''} onChange={(e) => setRefund({ ...refund, methodId: e.target.value })}>{refund.methods.map((m: any) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
            </div>
            <div className="pos-change"><span>À rembourser (environ)</span><b>{money(estimate)}</b></div>
            <p className="small muted" style={{ margin: 0 }}>Le montant exact est celui payé pour ces articles, remises comprises ; il figure sur l’avoir.</p>
            <div className="row"><button className="btn primary" disabled={busy || !chosen.length}>Valider le retour</button><button type="button" className="btn" onClick={() => setRefund(null)}>Annuler</button></div>
          </form>
        </div>
      )}
    </>
  );
}
