'use client';
import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import Link from 'next/link';
import { api, ApiError } from '@/lib/api';
import { SUB_STATUS } from '@/lib/format';
import { activeHref, AppIcon, appLabel, appTone, currentApp } from './apps';
import { Pill } from './ui';

/** Version affichée : majeure.mineure (ex. 1.0), injectée depuis package.json par next.config. */
const VERSION = (process.env.NEXT_PUBLIC_APP_VERSION ?? '').split('.').slice(0, 2).join('.');

export interface Me {
  user: { id: string; email: string; fullName: string; mfaEnabled: boolean };
  platformRoles: string[]; activeCompanyId: string | null;
  companies: { companyId: string; name: string; status: string; isOwner: boolean }[];
}
export interface CompanyContext {
  company: { id: string; name: string; currency: string; status: string; activity: 'trade' | 'services' | 'mixed' };
  isOwner: boolean; permissions: string[]; readOnly: boolean; subscriptionStatus: string | null;
  entitlements: { modules: string[]; quotas: Record<string, number | null> };
  /** Modules retirés pour l'entreprise depuis la console éditeur. */
  disabledModules?: string[];
  /** Nouveautés activées pour l'entreprise depuis la console éditeur. */
  features: string[];
  /** Sites proposés (ceux permis à l'utilisateur), site affiché (null : tous) et limite éventuelle. */
  sites: { id: string; code: string; name: string; isDefault: boolean }[]; siteId: string | null; siteRestricted: boolean;
}

const Ctx = createContext<{ me: Me; ctx: CompanyContext | null; can: (p: string) => boolean; has: (feature: string) => boolean; refresh: () => Promise<void> } | null>(null);
export const useSession = () => useContext(Ctx)!;
const OFFLINE_KEY = 'kora.pos.session';

/** Pastille des messages et annonces non lus (messagerie interne), relue chaque minute, à chaque page et sur demande. */
function MessagesBell({ path }: { path: string }) {
  const [n, setN] = useState(0);
  useEffect(() => {
    let alive = true;
    const read = () => { if (!document.hidden) api<{ total: number }>('/company/messages/unread').then((r) => alive && setN(r.total)).catch(() => {}); };
    read();
    const h = setInterval(read, 60_000);
    window.addEventListener('kora:messages', read);
    document.addEventListener('visibilitychange', read);
    return () => { alive = false; clearInterval(h); window.removeEventListener('kora:messages', read); document.removeEventListener('visibilitychange', read); };
  }, [path]);
  const label = n ? `Messages : ${n} non lu${n > 1 ? 's' : ''}` : 'Messages';
  return (
    <Link href="/app/messages" className="btn sm msg-bell" title={label} aria-label={label}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" /></svg>
      {n > 0 && <span className="msg-badge">{n > 99 ? '99+' : n}</span>}
    </Link>
  );
}


export function AppShell({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const path = usePathname();
  const [me, setMe] = useState<Me | null>(null);
  const [ctx, setCtx] = useState<CompanyContext | null>(null);

  const refresh = useCallback(async () => {
    try {
      const m = await api<Me>('/auth/me');
      // Utilisateur et droits de l'entreprise sont posés ensemble : une page ne s'affiche jamais sans ses droits.
      const c = m.activeCompanyId ? await api<CompanyContext>('/company/context').catch(() => null) : null;
      setCtx(c);
      setMe(m);
      // Dernier contexte connu, pour rouvrir l'écran de caisse sans réseau (vente hors ligne).
      if (c) try { localStorage.setItem(OFFLINE_KEY, JSON.stringify({ me: m, ctx: c })); } catch { /* navigation privée */ }
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) { try { localStorage.removeItem(OFFLINE_KEY); } catch { /* */ } router.replace('/connexion'); return; }
      if (!(e instanceof ApiError) && window.location.pathname.startsWith('/app/pos/caisse/')) {
        try { const saved = JSON.parse(localStorage.getItem(OFFLINE_KEY) ?? 'null'); if (saved) { setCtx(saved.ctx); setMe(saved.me); } } catch { /* */ }
      }
    }
  }, [router]);
  useEffect(() => { refresh(); }, [refresh]);

  if (!me) return <main className="auth"><p className="muted">Chargement…</p></main>;
  const can = (p: string) => !!ctx?.permissions.includes(p);
  const has = (feature: string) => !!ctx?.features?.includes(feature);
  const switchTo = async (companyId: string) => { await api('/auth/switch-company', { body: { companyId } }); await refresh(); router.push('/app'); };
  const logout = async () => { try { localStorage.removeItem(OFFLINE_KEY); } catch { /* */ } await api('/auth/logout', { method: 'POST', body: {} }); router.replace('/connexion'); };
  const status = ctx?.subscriptionStatus ? SUB_STATUS[ctx.subscriptionStatus] : null;
  const home = path === '/app';
  const app = currentApp(path);
  const allowed = (x: { perm?: string; module?: string; feature?: string }) => (!x.perm || can(x.perm)) && (!x.module || (!!ctx?.entitlements.modules.includes(x.module) && !ctx?.disabledModules?.includes(x.module))) && (!x.feature || has(x.feature));
  const pages = app?.pages?.filter(allowed) ?? [];
  const activePage = activeHref(path, pages.map((p) => p.href));
  // Site affiché : filtre toute l'application ; la page est rechargée pour que chaque écran relise ses données.
  const switchSite = async (siteId: string) => { await api('/company/sites/active', { body: { siteId: siteId || null } }); window.location.reload(); };
  const sites = ctx?.sites ?? [];
  const siteSelect = sites.length > 1 ? (
    <select className="input site-select" value={ctx!.siteId ?? ''} onChange={(e) => switchSite(e.target.value)} aria-label="Site affiché">
      {!(ctx!.siteRestricted && sites.length === 1) && <option value="">{ctx!.siteRestricted ? 'Tous mes sites' : 'Tous les sites'}</option>}
      {sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
    </select>
  ) : ctx?.siteRestricted && sites[0] ? <span className="small site-badge" title="Vous êtes rattaché à ce site">{sites[0].name}</span> : null;
  const companySelect = me.companies.length > 0 && (
    <select className="input" value={me.activeCompanyId ?? ''} onChange={(e) => switchTo(e.target.value)} aria-label="Changer d'entreprise">
      {me.companies.map((c) => <option key={c.companyId} value={c.companyId}>{c.name}</option>)}
    </select>
  );

  return (
    <Ctx.Provider value={{ me, ctx, can, has, refresh }}>
      <div className={home ? 'shell home' : app ? 'shell module' : 'shell'} style={!home && app ? appTone(app.key) : undefined}>
        <header className="topbar">
          {home || !app
            ? <Link href="/app" className="brand" style={{ textDecoration: 'none', color: 'inherit' }}>Kora<span> ERP</span></Link>
            : <Link href="/app" className="app-title" title="Revenir à toutes les applications"><span className="app-title-ico"><AppIcon name={app.key} size={24} /></span>{appLabel(app, ctx?.company.activity)}</Link>}
          {pages.length > 1 && (
            <nav className="subnav" aria-label={`Menu ${app!.label}`}>
              {pages.map((p) => <Link key={p.href} href={p.href} className={p.href === activePage ? 'active' : ''} aria-current={p.href === activePage ? 'page' : undefined}>{p.label}</Link>)}
            </nav>
          )}
          <div className="row topbar-end">
            {status && <Pill tone={status[1]}>{status[0]}</Pill>}
            {companySelect && <div style={{ width: 200 }}>{companySelect}</div>}
            {siteSelect}
            {has('internal_messages') && can('messages.self') && <MessagesBell path={path} />}
            {me.platformRoles.length > 0 && <Link className="btn sm" href="/console">Console éditeur</Link>}
            <span className="small muted who">{me.user.fullName}</span>
            <button className="btn sm" onClick={logout}>Se déconnecter</button>
          </div>
        </header>
        <main className="main"><div className="wrap">
          {ctx?.readOnly && (
            <div className="alert warn">Votre espace est en <b>lecture seule</b> ({status?.[0].toLowerCase() ?? 'compte suspendu'}). Vous pouvez consulter et exporter vos données. {can('billing.admin') && <Link href="/app/abonnement">Régler l'abonnement</Link>}</div>
          )}
          {me.companies.length === 0 && !me.platformRoles.length && <div className="alert info">Vous n'avez accès à aucune entreprise. Créez-en une depuis le tableau de bord ou demandez une invitation.</div>}
          {children}
          <footer className="app-version small muted">Kora ERP v{VERSION}</footer>
        </div></main>
      </div>
    </Ctx.Provider>
  );
}
