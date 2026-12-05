'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { dateTime, money } from '@/lib/format';
import { useSession } from '@/components/session';
import { Alert, useAction } from '@/components/ui';

const share = (part: number, whole: number) => (whole > 0 ? Math.min(100, Math.round((part / whole) * 100)) : 0);

const ICONS = {
  ok: <svg viewBox="0 0 48 48" aria-hidden="true"><circle cx="24" cy="24" r="22" fill="currentColor" /><path d="M14 25l7 7 13-15" stroke="#fff" strokeWidth="5" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>,
  wait: <svg viewBox="0 0 48 48" aria-hidden="true"><circle cx="24" cy="24" r="19" stroke="currentColor" strokeWidth="5" fill="none" /><path d="M24 13v12h-8" stroke="currentColor" strokeWidth="4.5" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>,
  today: <svg viewBox="0 0 48 48" aria-hidden="true"><path d="M30 6h12v12M42 6L22 26" stroke="currentColor" strokeWidth="4.5" fill="none" strokeLinecap="round" strokeLinejoin="round" /><path d="M36 28v10a4 4 0 0 1-4 4H10a4 4 0 0 1-4-4V16a4 4 0 0 1 4-4h10" stroke="currentColor" strokeWidth="4.5" fill="none" strokeLinecap="round" /></svg>,
  rate: <svg viewBox="0 0 48 48" aria-hidden="true"><path d="M24 3l5 6 7.5-1.5L38 15l6.5 4-3 7 3 7-6.5 4-1.5 7.5L29 43l-5 6-5-6-7.5 1.5L10 37l-6.5-4 3-7-3-7L10 15l1.5-7.5L19 9z" fill="currentColor" /><circle cx="24" cy="26" r="11" fill="#fff" /></svg>,
};

function Tile({ tone, icon, value, label, amount, bar, href, title }: { tone: string; icon: keyof typeof ICONS; value: string; label: string; amount?: string; bar: number; href: string; title: string }) {
  return (
    <Link href={href} className={`fne-tile ${tone}`} title={title}>
      <span className="fne-tile-ico">{ICONS[icon]}</span>
      <b className="fne-tile-v">{value}</b>
      <span className="fne-tile-l">{label}</span>
      {amount && <span className="fne-tile-a">{amount}</span>}
      <span className="fne-tile-bar" role="presentation"><span style={{ width: `${bar}%` }} /></span>
    </Link>
  );
}

function Block({ title, icon, b, credit }: { title: string; icon?: React.ReactNode; b: any; credit?: boolean }) {
  const all = b.certified.amount + b.pending.amount;
  const w = credit ? 'Avoirs' : 'Factures';
  const list = (q: string) => `/app/fne/certification?${q}&type=${credit ? 'credit_note' : 'invoice'}`;
  const lw = w.toLowerCase();
  return (
    <section className="fne-block" aria-label={title}>
      <h2 className={credit ? 'fne-h credit' : 'fne-h'}>{icon}{title}</h2>
      <div className="fne-tiles">
        <Tile tone="ok" icon="ok" value={b.certified.count.toLocaleString('fr-FR')} label={`${w} certifié${credit ? 's' : 'es'}`} amount={money(b.certified.amount)} bar={share(b.certified.amount, all)} href={list('status=certified')} title={`Voir les ${lw} certifié${credit ? 's' : 'es'}`} />
        <Tile tone="wait" icon="wait" value={b.pending.count.toLocaleString('fr-FR')} label={credit ? 'Avoirs en attente' : 'En attente'} amount={money(b.pending.amount)} bar={share(b.pending.amount, all)} href={list('status=pending')} title={`Voir les ${lw} à certifier`} />
        <Tile tone="today" icon="today" value={b.today.count.toLocaleString('fr-FR')} label={credit ? 'Avoirs du jour' : "Aujourd'hui"} amount={money(b.today.amount)} bar={share(b.today.amount, b.certified.amount)} href={list('status=certified&jour=aujourdhui')} title={`Voir les ${lw} certifié${credit ? 's' : 'es'} aujourd'hui`} />
        <Tile tone="rate" icon="rate" value={b.rate === null ? '—' : `${b.rate} %`} label="Taux de certification" amount={w} bar={b.rate ?? 0} href="/app/fne/analyse" title="Voir l'analyse des certifications" />
      </div>
    </section>
  );
}

/** FNE — Tableau de bord : factures et avoirs certifiés, en attente et du jour, taux de certification, totaux et solde de stickers. */
export default function FneDashboardPage() {
  const { has, can, ctx } = useSession();
  const [d, setD] = useState<any>(null);
  const { error, run } = useAction();
  useEffect(() => { if (has('fne')) run(async () => setD(await api('/company/fne/dashboard'))); }, []); // eslint-disable-line
  if (!has('fne')) return <Alert kind="info">La facture normalisée électronique (FNE) n&apos;est pas activée pour votre entreprise. Contactez Kora ERP pour l&apos;activer.</Alert>;

  return (
    <div className="fne-dash">
      <header className="fne-hero card">
        <div>
          <h1>Tableau de bord de facturation normalisée électronique</h1>
          <p className="muted" style={{ margin: 0 }}>Suivi des factures et avoirs certifiés sur la plateforme FNE de la DGI — République de Côte d&apos;Ivoire</p>
        </div>
        <img src="/fne-logo-blanc.png" alt="Facture normalisée électronique" className="fne-hero-logo" />
      </header>
      <Alert>{error}</Alert>
      {d && <>
        {!d.keySet && <Alert kind="warn">La clé API de votre espace FNE n&apos;est pas encore saisie : aucune pièce ne peut être certifiée.{can('settings.tax') && <> <Link href="/app/fne/parametres">Paramétrer la FNE</Link></>}</Alert>}
        {d.environment === 'test' && d.keySet && <Alert kind="info">Environnement de <b>test</b> de la DGI : les pièces certifiées sont des spécimens, sans valeur fiscale.</Alert>}
        {d.stickerWarning && <Alert kind="warn">Votre solde de stickers est bas : rechargez-le dans votre espace FNE (Gestion des stickers).</Alert>}

        <section className="fne-quick card" aria-label="Actions rapides FNE">
          <h2>Actions rapides FNE</h2>
          <div className="fne-quick-row">
            {can('sales.create') && !ctx?.readOnly && <Link className="btn" href="/app/ventes/nouveau?type=invoice">+ Nouvelle facture</Link>}
            {can('sales.validate') && !ctx?.readOnly && <Link className="btn" href="/app/fne/certification">⚡ Certification en masse</Link>}
            <Link href={can('settings.tax') ? '/app/fne/parametres' : '/app/fne/analyse'} className="fne-balance" title={d.balanceAt ? `D'après la certification du ${dateTime(d.balanceAt)}` : 'Connu après la première certification'}>
              <small>Solde de stickers</small><b>{d.stickerBalance === null ? '—' : `${d.stickerBalance.toLocaleString('fr-FR')} sticker${d.stickerBalance > 1 ? 's' : ''}`}</b>
            </Link>
          </div>
        </section>

        <Block title="Factures" b={d.invoices} />
        <Block title="Avoirs" credit b={d.creditNotes} icon={<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M5 12a7 7 0 1 0 2.1-5" stroke="currentColor" strokeWidth="2.6" fill="none" strokeLinecap="round" /><path d="M4 3v5h5" stroke="currentColor" strokeWidth="2.6" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>} />

        <section className="fne-block" aria-label="Totaux généraux">
          <h2 className="fne-h">Totaux généraux</h2>
          <div className="fne-totals">
            <Link href="/app/fne/certification?status=certified" className="fne-total certified" title="Voir les pièces certifiées"><svg className="fne-total-ico" viewBox="0 0 48 48" aria-hidden="true"><rect x="3" y="11" width="42" height="26" rx="3" stroke="currentColor" strokeWidth="4" fill="none" /><circle cx="24" cy="24" r="7" stroke="currentColor" strokeWidth="4" fill="none" /><path d="M9 17v14M39 17v14" stroke="currentColor" strokeWidth="4" /></svg><b>{money(d.totals.certified)}</b><span>Chiffre d&apos;affaires certifié</span><small>Factures certifiées moins avoirs certifiés (TTC)</small></Link>
            <Link href="/app/fne/certification?status=pending" className="fne-total pending" title="Voir les pièces à certifier"><svg className="fne-total-ico" viewBox="0 0 48 48" aria-hidden="true"><path d="M11 4h26M11 44h26M14 4c0 12 20 12 20 20S14 32 14 44M34 4c0 12-20 12-20 20s20 8 20 20" stroke="currentColor" strokeWidth="4" fill="none" strokeLinecap="round" /><path d="M17 41c2-5 12-5 14 0z" fill="currentColor" /></svg><b>{money(d.totals.pending)}</b><span>Chiffre d&apos;affaires en attente</span><small>Factures en attente moins avoirs en attente (TTC)</small></Link>
            <Link href="/app/fne/analyse" className="fne-total all" title="Voir l'analyse des certifications"><svg className="fne-total-ico" viewBox="0 0 48 48" aria-hidden="true"><path d="M5 5v38h38" stroke="currentColor" strokeWidth="4" fill="none" strokeLinecap="round" /><path d="M12 33l9-10 7 6 12-14" stroke="currentColor" strokeWidth="4.5" fill="none" strokeLinecap="round" strokeLinejoin="round" /><path d="M32 13h9v9" stroke="currentColor" strokeWidth="4.5" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg><b>{money(d.totals.all)}</b><span>Chiffre d&apos;affaires total</span><small>Toutes les factures émises moins les avoirs (TTC)</small></Link>
          </div>
        </section>
      </>}
    </div>
  );
}
