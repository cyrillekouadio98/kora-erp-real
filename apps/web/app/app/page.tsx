'use client';
import Link from 'next/link';
import { useState } from 'react';
import { AppIcon, appLabel, APP_HUE, APPS } from '@/components/apps';
import { useSession } from '@/components/session';

/** Écran d'accueil : la grille des applications accessibles à l'utilisateur. */
export default function Home() {
  const { me, ctx, can, has } = useSession();
  const [q, setQ] = useState('');
  const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const apps = APPS.filter((a) => (!a.perm || can(a.perm)) && (!a.module || (ctx?.entitlements.modules.includes(a.module) && !ctx?.disabledModules?.includes(a.module))) && (!a.feature || has(a.feature)))
    .map((a) => ({ ...a, label: appLabel(a, ctx?.company.activity) })).filter((a) => norm(a.label).includes(norm(q.trim())));
  const company = me.companies.find((c) => c.companyId === me.activeCompanyId)?.name;
  // Salutation selon l'heure, et la date du jour en surtitre.
  const hour = new Date().getHours();
  const hello = hour < 12 ? 'Bonjour' : hour < 18 ? 'Bon après-midi' : 'Bonsoir';
  const today = new Date().toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });

  return (
    <div className="launcher">
      <div className="launcher-head">
        <span className="launcher-kicker">{today}</span>
        <h1>{hello} {me.user.fullName.split(' ')[0]}</h1>
        {company && <p className="launcher-company">{company}</p>}
        <input className="input" type="search" placeholder="Rechercher une application…" aria-label="Rechercher une application" value={q}
          onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && apps[0]) (document.querySelector('.apps a') as HTMLElement | null)?.click(); }} />
      </div>
      <nav className="apps" aria-label="Applications">
        {apps.map((a, i) => (
          <Link key={a.key} href={a.href} className="app" style={{ '--i': i, '--app-h': APP_HUE[a.key] ?? 40 } as React.CSSProperties}>
            <span className="app-ico"><AppIcon name={a.key} /></span>
            <span className="app-name">{a.label}</span>
          </Link>
        ))}
        {!apps.length && <p className="muted">Aucune application ne correspond à « {q} ».</p>}
      </nav>
    </div>
  );
}
