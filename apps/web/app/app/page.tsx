'use client';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { money } from '@/lib/format';
import { AppIcon, appLabel, APP_HUE, APPS } from '@/components/apps';
import { useSession } from '@/components/session';

const WEEKDAY = (d: Date) => d.toLocaleDateString('fr-FR', { weekday: 'long' });

/** Courbe des ventes cumulées du jour (trait plein) face au même jour la semaine dernière (pointillés). */
function Spark({ today, lastWeek }: { today: number[]; lastWeek: number[] }) {
  const max = Math.max(1, ...today, ...lastWeek);
  const pts = (xs: number[]) => xs.map((v, i) => `${(i / 23) * 300},${56 - (v / max) * 52}`).join(' ');
  return (
    <svg className="pulse-spark" viewBox="0 0 300 60" preserveAspectRatio="none" aria-hidden="true">
      <polyline points={pts(lastWeek)} fill="none" stroke="rgba(255,255,255,.35)" strokeWidth="1.5" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
      <polyline points={pts(today)} fill="none" stroke="var(--brand-ocre)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
      {today.length > 0 && <circle cx={((today.length - 1) / 23) * 300} cy={56 - (today[today.length - 1] / max) * 52} r="3.5" fill="var(--brand-ocre)" />}
    </svg>
  );
}

/**
 * Écran d'accueil « pouls du jour » : les chiffres du jour, ce qui demande une action, des raccourcis,
 * puis toutes les applications. Chaque bloc suit les droits de l'utilisateur.
 */
export default function Home() {
  const { me, ctx, can, has } = useSession();
  const [q, setQ] = useState('');
  const [pulse, setPulse] = useState<any>(null);
  const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const all = APPS.filter((a) => (!a.perm || can(a.perm)) && (!a.module || (ctx?.entitlements.modules.includes(a.module) && !ctx?.disabledModules?.includes(a.module))) && (!a.feature || has(a.feature)))
    .map((a) => ({ ...a, label: appLabel(a, ctx?.company.activity) }));
  const apps = all.filter((a) => norm(a.label).includes(norm(q.trim())));
  const company = me.companies.find((c) => c.companyId === me.activeCompanyId)?.name;

  useEffect(() => {
    if (!ctx) return;
    const load = () => api('/company/dashboard/pulse').then(setPulse, () => {});
    load();
    // Le pouls se rafraîchit tout seul toutes les 2 minutes tant que l'accueil est ouvert.
    const h = setInterval(load, 120_000);
    return () => clearInterval(h);
  }, [ctx?.company.id]); // eslint-disable-line

  const now = new Date();
  const hour = now.getHours();
  const hello = hour < 12 ? 'Bonjour' : hour < 18 ? 'Bon après-midi' : 'Bonsoir';
  const dateLabel = now.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
  const s = pulse?.sales;
  // Comparaison honnête : avec la semaine dernière à la même heure, pas avec sa journée entière.
  const mood = useMemo(() => {
    if (!s) return null;
    if (!s.today && !s.lastWeekSameTime) return 'La journée commence : aucune vente pour l’instant.';
    if (!s.lastWeekSameTime) return `${money(s.today)} de ventes déjà, contre rien ${WEEKDAY(now)} dernier à la même heure.`;
    const pct = Math.round(((s.today - s.lastWeekSameTime) / s.lastWeekSameTime) * 100);
    if (pct >= 5) return `En avance : +${pct} % par rapport à ${WEEKDAY(now)} dernier à la même heure.`;
    if (pct <= -5) return `${pct} % par rapport à ${WEEKDAY(now)} dernier à la même heure.`;
    return `Au même rythme que ${WEEKDAY(now)} dernier.`;
  }, [s]); // eslint-disable-line
  const delta = s && s.lastWeekSameTime ? Math.round(((s.today - s.lastWeekSameTime) / s.lastWeekSameTime) * 100) : null;

  const registers: any[] = pulse?.registers ?? [];
  const mine = registers.find((r) => r.mine && r.status === 'open');
  const actions = [
    can('pos.sell') && !ctx?.disabledModules?.includes('pos') && { href: mine ? `/app/pos/caisse/${mine.configId}` : '/app/pos', label: mine ? `Reprendre ${mine.name}` : 'Ouvrir la caisse', icon: 'pos', main: true },
    can('sales.create') && { href: '/app/ventes/factures', label: 'Nouvelle facture', icon: 'sales' },
    can('cash.create') && { href: '/app/tresorerie', label: 'Nouvelle dépense', icon: 'treasury' },
    can('products.create') && { href: '/app/articles', label: 'Nouvel article', icon: 'products' },
    can('contacts.create') && { href: '/app/contacts', label: 'Nouveau client', icon: 'contacts' },
  ].filter(Boolean) as { href: string; label: string; icon: string; main?: boolean }[];
  const dock = all.slice(0, 4);

  return (
    <div className="launcher pulse-home">
      <header className="launcher-head pulse-head">
        <span className="launcher-kicker">{dateLabel}</span>
        <h1>{hello} {me.user.fullName.split(' ')[0]}</h1>
        <p className="launcher-company">{mood ?? company}</p>
      </header>

      {pulse && (s || pulse.cash || pulse.alerts.length > 0) && (
        <section className="pulse-grid" aria-label="Pouls du jour">
          {s && <Link href={can('reports.read') ? '/app/point-journalier' : can('pos.read') ? '/app/pos/rapports' : '/app/ventes/factures'} className="pulse-card pulse-sales">
            <span className="pulse-label">Ventes du jour</span>
            <span className="pulse-value" style={{ '--len': money(s.today).length } as React.CSSProperties}>{money(s.today)}</span>
            <span className="pulse-meta">
              {delta !== null && <b className={delta >= 0 ? 'up' : 'down'}>{delta >= 0 ? '▲' : '▼'} {Math.abs(delta)} %</b>}
              {[s.tickets ? `${s.tickets} ticket${s.tickets > 1 ? 's' : ''}` : '', s.invoices ? `${s.invoices} facture${s.invoices > 1 ? 's' : ''}` : ''].filter(Boolean).join(' · ') || 'Aucune vente encore'}
            </span>
            <Spark today={s.hourly} lastWeek={s.lastWeekHourly} />
            <span className="pulse-legend"><i className="dot now" /> aujourd’hui <i className="dot prev" /> {WEEKDAY(now)} dernier</span>
          </Link>}
          {pulse.cash && <Link href="/app/tresorerie/caisse" className="pulse-card">
            <span className="pulse-label">Espèces en caisse</span>
            <span className="pulse-value" style={{ '--len': money(pulse.cash.balance).length } as React.CSSProperties}>{money(pulse.cash.balance)}</span>
            <span className="pulse-meta">{pulse.cash.inDrawers ? `dont ${money(pulse.cash.inDrawers)} encaissés par ${registers.length > 1 ? 'les caisses ouvertes' : registers[0]?.name ?? 'la caisse ouverte'}` : registers.length ? `${registers.map((r) => r.name).join(', ')} ouverte${registers.length > 1 ? 's' : ''}` : 'Caisses et coffres'}</span>
          </Link>}
          <div className="pulse-card pulse-todo">
            <span className="pulse-label">À faire</span>
            {pulse.alerts.length ? <ul>{pulse.alerts.map((a: any) => (
              <li key={a.kind}><Link href={a.href}><span className={`sev ${a.severity}`} aria-hidden="true" /><span className="t">{a.label}</span>
                <b>{a.count}{a.amount ? ` · ${money(a.amount)}` : ''}</b></Link></li>
            ))}</ul> : <p className="pulse-calm">Rien d’urgent. Tout est à jour.</p>}
          </div>
        </section>
      )}

      {actions.length > 0 && <nav className="pulse-actions" aria-label="Raccourcis">
        {actions.map((a) => <Link key={a.label} href={a.href} className={a.main ? 'pulse-action is-primary' : 'pulse-action'}><AppIcon name={a.icon} size={22} />{a.label}</Link>)}
      </nav>}

      <section className="pulse-apps" id="applications" aria-label="Applications">
        <div className="pulse-apps-head">
          <h2>Applications</h2>
          <input className="input" type="search" placeholder="Rechercher une application…" aria-label="Rechercher une application" value={q}
            onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && apps[0]) (document.querySelector('.apps a') as HTMLElement | null)?.click(); }} />
        </div>
        <nav className="apps" aria-label="Toutes les applications">
          {apps.map((a, i) => (
            <Link key={a.key} href={a.href} className="app" style={{ '--i': i, '--app-h': APP_HUE[a.key] ?? 40 } as React.CSSProperties}>
              <span className="app-ico"><AppIcon name={a.key} /></span>
              <span className="app-name">{a.label}</span>
            </Link>
          ))}
          {!apps.length && <p className="muted">Aucune application ne correspond à « {q} ».</p>}
        </nav>
      </section>

      {/* Téléphone : les applications principales restent à portée de pouce. */}
      <nav className="pulse-dock" aria-label="Applications principales">
        {dock.map((a) => <Link key={a.key} href={a.href} aria-label={a.label}><AppIcon name={a.key} size={30} /><span>{a.label}</span></Link>)}
        <a href="#applications" aria-label="Toutes les applications"><span className="dock-all" aria-hidden="true">⋯</span><span>Toutes</span></a>
      </nav>
    </div>
  );
}
