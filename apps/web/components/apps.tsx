/** Applications de l'écran d'accueil : une tuile et une icône par domaine de Kora. */

const P = '#8a4f7d', T = '#5ccfb8', O = '#f08a3c', C = '#ef7b7b', Y = '#f4bf4f', N = '#2c5d7c', B = '#4f9be8', G = '#2f9a72', W = '#ffffff';

const ICONS: Record<string, React.ReactNode> = {
  timesheet: <>
    <circle cx="24" cy="25" r="18" fill={O} /><circle cx="24" cy="25" r="13" fill={W} />
    <rect x="20" y="3" width="8" height="5" rx="2" fill={N} />
    <path d="M24 16v9l6 4" stroke={N} strokeWidth="3.2" fill="none" strokeLinecap="round" strokeLinejoin="round" />
  </>,
  dashboard: <>
    <rect x="6" y="26" width="10" height="16" rx="2" fill={P} /><rect x="19" y="16" width="10" height="26" rx="2" fill={C} /><rect x="32" y="6" width="10" height="36" rx="2" fill={Y} />
  </>,
  daily: <>
    <rect x="7" y="9" width="34" height="33" rx="4" fill={O} /><rect x="7" y="9" width="34" height="9" rx="4" fill={C} />
    <rect x="14" y="4" width="4" height="10" rx="2" fill={N} /><rect x="30" y="4" width="4" height="10" rx="2" fill={N} />
    <rect x="13" y="30" width="5" height="7" rx="1" fill={W} /><rect x="21.5" y="25" width="5" height="12" rx="1" fill={Y} /><rect x="30" y="22" width="5" height="15" rx="1" fill={W} />
  </>,
  sales: <>
    <path d="M8 16h32l-3 26H11z" fill={O} /><path d="M8 16h32l-1.4 12H9.4z" fill={C} opacity=".85" />
    <path d="M17 19v-6a7 7 0 0 1 14 0v6" stroke={P} strokeWidth="3.5" fill="none" strokeLinecap="round" />
  </>,
  purchases: <>
    <rect x="15" y="13" width="24" height="14" rx="2" fill={T} />
    <path d="M4 7h6l5 23h23" stroke={N} strokeWidth="3.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    <circle cx="18" cy="38" r="4" fill={P} /><circle cx="34" cy="38" r="4" fill={P} />
  </>,
  treasury: <>
    <rect x="4" y="8" width="30" height="20" rx="3" fill={T} /><circle cx="19" cy="18" r="5" fill={W} opacity=".55" />
    <path d="M24 30h20v8a10 4 0 0 1-20 0z" fill={O} /><ellipse cx="34" cy="30" rx="10" ry="4" fill={Y} />
  </>,
  accounting: <>
    <rect x="10" y="4" width="28" height="40" rx="4" fill={N} /><rect x="14" y="8" width="20" height="9" rx="1.5" fill={T} />
    {[24, 31, 38].map((y, r) => [17, 24, 31].map((x, c) => <circle key={`${x}-${y}`} cx={x} cy={y} r="2.6" fill={r === 2 && c === 2 ? O : [Y, C, W][c]} opacity={c === 2 && r < 2 ? .8 : 1} />))}
  </>,
  stock: <>
    <rect x="6" y="24" width="18" height="18" rx="2" fill={O} /><rect x="24" y="24" width="18" height="18" rx="2" fill={T} /><rect x="15" y="6" width="18" height="18" rx="2" fill={P} />
    <rect x="13" y="24" width="4" height="6" fill={W} opacity=".55" /><rect x="31" y="24" width="4" height="6" fill={W} opacity=".55" /><rect x="22" y="6" width="4" height="6" fill={W} opacity=".55" />
  </>,
  pos: <>
    <rect x="6" y="20" width="36" height="22" rx="3" fill={P} /><rect x="10" y="6" width="22" height="12" rx="2" fill={B} /><rect x="13" y="9" width="16" height="6" rx="1" fill={W} opacity=".7" />
    <rect x="11" y="25" width="5" height="4" rx="1" fill={W} opacity=".75" /><rect x="19" y="25" width="5" height="4" rx="1" fill={W} opacity=".75" /><rect x="27" y="25" width="5" height="4" rx="1" fill={W} opacity=".75" />
    <rect x="11" y="32" width="21" height="4" rx="1" fill={W} opacity=".75" /><rect x="34" y="24" width="5" height="12" rx="1.5" fill={Y} />
  </>,
  products: <>
    <path d="M6 8v14l20 20 16-16L22 6H8a2 2 0 0 0-2 2z" fill={C} /><path d="M26 42l16-16-9-9-16 16z" fill={Y} opacity=".85" /><circle cx="14" cy="14" r="3.5" fill={W} />
  </>,
  contacts: <>
    <circle cx="18" cy="16" r="7" fill={P} /><path d="M4 42a14 13 0 0 1 28 0z" fill={P} />
    <circle cx="32" cy="18" r="6" fill={T} opacity=".9" /><path d="M20 42a12 11 0 0 1 24 0z" fill={T} opacity=".9" />
  </>,
  employees: <>
    <rect x="8" y="8" width="32" height="36" rx="4" fill={B} /><rect x="19" y="4" width="10" height="8" rx="2" fill={N} />
    <circle cx="24" cy="22" r="6" fill={W} /><rect x="14" y="33" width="20" height="4" rx="2" fill={Y} />
  </>,
  expenses: <>
    <rect x="9" y="5" width="30" height="38" rx="3" fill={T} /><path d="M9 39l5 4 5-4 5 4 5-4 5 4 5-4v4H9z" fill={T} />
    <rect x="14" y="12" width="20" height="3" rx="1.5" fill={W} /><rect x="14" y="19" width="14" height="3" rx="1.5" fill={W} opacity=".8" />
    <circle cx="31" cy="30" r="7" fill={Y} /><text x="31" y="33.5" textAnchor="middle" fontSize="9" fontWeight="700" fill={N}>F</text>
  </>,
  messages: <>
    <path d="M6 10a5 5 0 0 1 5-5h20a5 5 0 0 1 5 5v12a5 5 0 0 1-5 5H17l-7 6v-6a5 5 0 0 1-4-5z" fill="#4a3ab5" />
    <path d="M20 22a4 4 0 0 1 4-4h14a4 4 0 0 1 4 4v10a4 4 0 0 1-3 3.9V42l-6-6H24a4 4 0 0 1-4-4z" fill="#f2a93b" />
    <circle cx="14" cy="16" r="2" fill={W} /><circle cx="21" cy="16" r="2" fill={W} /><circle cx="28" cy="16" r="2" fill={W} opacity=".8" />
    <rect x="25" y="24" width="12" height="2.6" rx="1.3" fill="#e3623c" /><rect x="25" y="29" width="8" height="2.6" rx="1.3" fill="#e3623c" opacity=".8" />
  </>,
  tasks: <>
    <rect x="8" y="5" width="32" height="38" rx="5" fill="#4a3ab5" />
    <rect x="13" y="12" width="7" height="7" rx="2" fill="#f2a93b" /><path d="M14.5 15.5l1.8 1.8 3.2-3.6" stroke="#4a3ab5" strokeWidth="1.8" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    <rect x="23" y="14" width="12" height="3" rx="1.5" fill={W} />
    <rect x="13" y="24" width="7" height="7" rx="2" fill={W} opacity=".9" /><rect x="23" y="26" width="10" height="3" rx="1.5" fill={W} opacity=".8" />
    <rect x="13" y="34" width="7" height="5" rx="2" fill="#e3623c" /><rect x="23" y="35" width="8" height="3" rx="1.5" fill={W} opacity=".6" />
  </>,
  crm: <>
    <path d="M6 8h36l-12 15v13l-12 6V23z" fill={B} /><path d="M12 12h24l-6 8H18z" fill={T} opacity=".9" />
    <circle cx="36" cy="36" r="8" fill={Y} /><path d="M32.5 36l2.5 2.5 4.5-5" stroke={N} strokeWidth="2.4" fill="none" strokeLinecap="round" strokeLinejoin="round" />
  </>,
  odoo: <>
    <rect x="4" y="10" width="18" height="28" rx="3" fill={B} /><rect x="26" y="10" width="18" height="28" rx="3" fill={T} />
    <path d="M17 24h12m-4-5 5 5-5 5" stroke={Y} strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" fill="none" />
    <rect x="30" y="16" width="10" height="3" rx="1.5" fill={W} /><rect x="30" y="30" width="10" height="3" rx="1.5" fill={W} opacity=".8" />
  </>,
  leave: <>
    <circle cx="30" cy="16" r="10" fill={Y} />
    <path d="M4 31c6-5 10-5 16 0s10 5 16 0 8-4 8-4v17H4z" fill={B} /><path d="M4 38c6-5 10-5 16 0s10 5 16 0 8-4 8-4v10H4z" fill={T} />
  </>,
  payroll: <>
    <rect x="8" y="4" width="26" height="36" rx="3" fill={P} /><rect x="13" y="11" width="16" height="3" rx="1.5" fill={W} opacity=".6" /><rect x="13" y="18" width="11" height="3" rx="1.5" fill={W} opacity=".6" />
    <circle cx="34" cy="34" r="10" fill={G} /><path d="M29 34l3.5 3.5L39 31" stroke={W} strokeWidth="3" fill="none" strokeLinecap="round" strokeLinejoin="round" />
  </>,
  me: <>
    <circle cx="24" cy="24" r="20" fill={T} /><circle cx="24" cy="19" r="7" fill={W} />
    <path d="M12 38c2-7 7-10 12-10s10 3 12 10c-3.5 3-7.6 4.6-12 4.6S15.5 41 12 38z" fill={W} />
  </>,
  calendar: <>
    <rect x="6" y="9" width="36" height="33" rx="5" fill={W} stroke={B} strokeWidth="3" /><path d="M6 14a5 5 0 0 1 5-5h26a5 5 0 0 1 5 5v5H6z" fill={B} />
    <rect x="14" y="4" width="4" height="10" rx="2" fill={N} /><rect x="30" y="4" width="4" height="10" rx="2" fill={N} />
    {[25, 33].map((y) => [12, 21, 30].map((x) => <rect key={`${x}-${y}`} x={x} y={y} width="6" height="5" rx="1.5" fill={x === 21 && y === 25 ? O : Y} />))}
  </>,
  evaluations: <>
    <rect x="6" y="6" width="28" height="36" rx="3" fill={B} /><rect x="11" y="13" width="14" height="3" rx="1.5" fill={W} opacity=".6" /><rect x="11" y="20" width="10" height="3" rx="1.5" fill={W} opacity=".6" />
    <path d="M34 22l3.5 7.1 7.8 1.1-5.6 5.5 1.3 7.8-7-3.7-7 3.7 1.3-7.8-5.6-5.5 7.8-1.1z" fill={Y} stroke={O} strokeWidth="1.5" strokeLinejoin="round" />
  </>,
  sites: <>
    <path d="M4 18l4-10h32l4 10z" fill={O} /><rect x="6" y="18" width="36" height="24" rx="2" fill={N} />
    <path d="M4 18h40v3a4.4 4.4 0 0 1-8.8 0 4.4 4.4 0 0 1-8.8 0 4.4 4.4 0 0 1-8.8 0 4.4 4.4 0 0 1-8.8 0 4.4 4.4 0 0 1-4.8 0z" fill={Y} />
    <rect x="11" y="27" width="10" height="15" rx="1.5" fill={T} /><rect x="26" y="27" width="11" height="8" rx="1.5" fill={W} opacity=".75" />
  </>,
  company: <>
    <rect x="8" y="8" width="20" height="36" rx="2" fill={N} /><rect x="26" y="20" width="14" height="24" rx="2" fill={O} />
    {[14, 21, 28].map((y) => [12, 19].map((x) => <rect key={`${x}-${y}`} x={x} y={y} width="5" height="4" rx="1" fill={Y} />))}
    <rect x="30" y="26" width="6" height="4" rx="1" fill={W} opacity=".6" /><rect x="30" y="33" width="6" height="4" rx="1" fill={W} opacity=".6" />
  </>,
  users: <>
    <circle cx="11" cy="20" r="5" fill={Y} /><path d="M2 38a9 9 0 0 1 18 0z" fill={Y} />
    <circle cx="37" cy="20" r="5" fill={T} /><path d="M28 38a9 9 0 0 1 18 0z" fill={T} />
    <circle cx="24" cy="15" r="7" fill={P} /><path d="M12 42a12 12 0 0 1 24 0z" fill={P} />
  </>,
  roles: <>
    <path d="M24 21h18v6h-4v6h-6v-6h-8z" fill={P} /><circle cx="16" cy="24" r="11" fill={Y} /><circle cx="16" cy="24" r="4" fill={W} />
  </>,
  billing: <>
    <path d="M39 18A16 16 0 0 0 9 18" stroke={T} strokeWidth="5" fill="none" strokeLinecap="round" /><path d="M41 12l-1 9-8-4z" fill={T} />
    <path d="M9 30a16 16 0 0 0 30 0" stroke={O} strokeWidth="5" fill="none" strokeLinecap="round" /><path d="M7 36l1-9 8 4z" fill={O} />
  </>,
  emails: <>
    <rect x="4" y="10" width="38" height="28" rx="4" fill={C} /><path d="M6 14l17 13 17-13" stroke={W} strokeWidth="3" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    <circle cx="40" cy="11" r="6" fill={Y} />
  </>,
  audit: <>
    <rect x="8" y="6" width="26" height="36" rx="3" fill={B} /><rect x="13" y="13" width="16" height="3" rx="1.5" fill={W} opacity=".6" /><rect x="13" y="20" width="12" height="3" rx="1.5" fill={W} opacity=".6" />
    <path d="M37 36l6 6" stroke={N} strokeWidth="4.5" strokeLinecap="round" /><circle cx="32" cy="31" r="7" stroke={N} strokeWidth="4" fill={W} />
  </>,
  support: <>
    <circle cx="24" cy="24" r="18" fill={C} /><circle cx="24" cy="24" r="13" stroke={W} strokeWidth="10" fill="none" strokeDasharray="10.4 10" strokeDashoffset="5.2" opacity=".9" />
    <circle cx="24" cy="24" r="7" fill={W} />
  </>,
  reports: <>
    <rect x="6" y="6" width="36" height="36" rx="5" fill={W} stroke={N} strokeWidth="3" />
    <rect x="12" y="26" width="6" height="10" rx="1.5" fill={T} /><rect x="21" y="20" width="6" height="16" rx="1.5" fill={B} /><rect x="30" y="14" width="6" height="22" rx="1.5" fill={O} />
    <path d="M12 20l9-6 9 3 7-6" stroke={P} strokeWidth="2.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
  </>,
  fleet: <>
    <rect x="3" y="12" width="26" height="20" rx="2.5" fill={B} /><path d="M29 18h8l6 7v7H29z" fill={T} /><path d="M32 20.5h4.5l3.5 4.5h-8z" fill={W} opacity=".75" />
    <rect x="7" y="16" width="18" height="4" rx="1.5" fill={W} opacity=".55" />
    <circle cx="12" cy="35" r="5" fill={N} /><circle cx="12" cy="35" r="2" fill={W} /><circle cx="35" cy="35" r="5" fill={N} /><circle cx="35" cy="35" r="2" fill={W} />
  </>,
  rentals: <>
    <rect x="6" y="10" width="22" height="34" rx="2" fill={P} /><rect x="28" y="22" width="14" height="22" rx="2" fill={T} />
    {[15, 23, 31].map((y) => [10, 19].map((x) => <rect key={`${x}-${y}`} x={x} y={y} width="5" height="5" rx="1" fill={W} opacity=".75" />))}
    <rect x="32" y="27" width="6" height="5" rx="1" fill={W} opacity=".75" /><rect x="14" y="38" width="6" height="6" fill={Y} />
    <circle cx="38" cy="10" r="5" fill="none" stroke={O} strokeWidth="3" /><path d="M34.5 13.5L27 21l2.5 2.5M30 18l2.5 2.5" stroke={O} strokeWidth="3" fill="none" strokeLinecap="round" />
  </>,
  manual: <>
    <path d="M24 12c-5-4-12-5-18-4v30c6-1 13 0 18 4z" fill={B} /><path d="M24 12c5-4 12-5 18-4v30c-6-1-13 0-18 4z" fill={T} />
    <path d="M10 16c4-.4 7 .2 10 1.6M10 22c4-.4 7 .2 10 1.6M10 28c4-.4 7 .2 10 1.6" stroke={W} strokeWidth="2.2" fill="none" strokeLinecap="round" opacity=".7" />
    <circle cx="36" cy="34" r="8" fill={Y} /><path d="M33.4 32a2.8 2.8 0 1 1 3.6 2.7c-.7.3-1 .8-1 1.5" stroke={N} strokeWidth="2" fill="none" strokeLinecap="round" /><circle cx="36" cy="38.6" r="1.2" fill={N} />
  </>,
  security: <>
    <path d="M24 4l16 6v12c0 10-7 18-16 22C15 40 8 32 8 22V10z" fill={G} /><path d="M24 4l16 6v12c0 10-7 18-16 22z" fill={T} opacity=".8" />
    <path d="M17 24l5 5 9-10" stroke={W} strokeWidth="3.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
  </>,
};

/** feature : nouveauté visible seulement quand elle est activée pour l'entreprise (console éditeur). */
export interface AppPage { href: string; label: string; perm?: string; module?: string; feature?: string }
/** base : préfixe des adresses de l'application ; pages : son menu, affiché dans la barre du haut. */
export interface App extends AppPage { key: string; base?: string; pages?: AppPage[] }

/** Même droits que le menu : une application n'apparaît que si le rôle et la formule l'autorisent. */
export const APPS: App[] = [
  { key: 'dashboard', label: 'Tableau de bord', href: '/app/tableau-de-bord' },
  { key: 'sales', label: 'Ventes', href: '/app/ventes/factures', perm: 'sales.read', base: '/app/ventes', pages: [
    { href: '/app/ventes/devis', label: 'Devis' }, { href: '/app/ventes/commandes', label: 'Bons de commande' }, { href: '/app/ventes/factures', label: 'Factures' },
    { href: '/app/ventes/avoirs', label: 'Avoirs' }, { href: '/app/ventes/relances', label: 'Relances clients' }, { href: '/app/ventes/relances-auto', label: 'Relances automatiques', feature: 'auto_reminders' }, { href: '/app/ventes/listes-prix', label: 'Listes de prix', feature: 'price_lists' },
    { href: '/app/ventes/contrats', label: 'Contrats', feature: 'contracts' },
    { href: '/app/ventes/projets', label: 'Projets', feature: 'projects' },
    { href: '/app/ventes/commissions', label: 'Commissions', feature: 'commissions' },
  ] },
  { key: 'fne', label: 'FNE', href: '/app/fne', perm: 'sales.read', feature: 'fne', base: '/app/fne', pages: [
    { href: '/app/fne', label: 'Tableau de bord' }, { href: '/app/fne/certification', label: 'Certification' }, { href: '/app/fne/analyse', label: 'Analyse' },
    { href: '/app/fne/parametres', label: 'Paramètres', perm: 'settings.tax' },
  ] },
  { key: 'crm', label: 'CRM', href: '/app/crm', perm: 'sales.read', feature: 'crm', base: '/app/crm', pages: [
    { href: '/app/crm', label: 'Opportunités' }, { href: '/app/crm/actions', label: 'Actions à faire' }, { href: '/app/crm/analyse', label: 'Analyse' },
  ] },
  { key: 'purchases', label: 'Achats', href: '/app/achats/factures', perm: 'purchases.read', module: 'purchases', base: '/app/achats', pages: [
    { href: '/app/achats/commandes', label: 'Bons de commande' }, { href: '/app/achats/factures', label: 'Factures fournisseurs' },
    { href: '/app/achats/echeancier', label: 'Échéancier' }, { href: '/app/achats/approbations', label: 'Approbations', feature: 'purchase_approvals' },
  ] },
  { key: 'treasury', label: 'Trésorerie', href: '/app/tresorerie', perm: 'cash.read', module: 'cash', pages: [
    { href: '/app/tresorerie', label: "Vue d'ensemble" }, { href: '/app/tresorerie/caisse', label: 'Caisse' },
    { href: '/app/tresorerie/banque', label: 'Banque', module: 'bank' }, { href: '/app/tresorerie/mobile-money', label: 'Mobile money' }, { href: '/app/tresorerie/rapprochement', label: 'Rapprochement', feature: 'bank_reconciliation' },
    { href: '/app/tresorerie/previsions', label: 'Prévisions', feature: 'cash_forecast' },
  ] },
  { key: 'rentals', label: 'Locations', href: '/app/locations', perm: 'sales.read', feature: 'rentals', base: '/app/locations', pages: [
    { href: '/app/locations', label: 'Biens' }, { href: '/app/locations/baux', label: 'Baux' }, { href: '/app/locations/appels', label: 'Appels de loyer' },
    { href: '/app/locations/impayes', label: 'Impayés' },
  ] },
  { key: 'fleet', label: 'Flotte', href: '/app/flotte', perm: 'purchases.read', feature: 'fleet', base: '/app/flotte', pages: [
    { href: '/app/flotte', label: 'Véhicules' }, { href: '/app/flotte/depenses', label: 'Dépenses' }, { href: '/app/flotte/analyse', label: 'Analyse' },
  ] },
  { key: 'pos', label: 'Point de vente', href: '/app/pos', perm: 'pos.read', module: 'sales', pages: [
    { href: '/app/pos', label: 'Caisses' }, { href: '/app/pos/sessions', label: 'Sessions' }, { href: '/app/pos/tickets', label: 'Tickets' }, { href: '/app/pos/rapports', label: 'Rapports' }, { href: '/app/pos/consignes', label: 'Consignes', feature: 'deposits' },
  ] },
  { key: 'reports', label: 'Rapports', href: '/app/rapports', perm: 'reports.read' },
  { key: 'daily', label: 'Point journalier', href: '/app/point-journalier', perm: 'reports.read' },
  { key: 'accounting', label: 'Comptabilité', href: '/app/comptabilite', perm: 'accounting.read', module: 'accounting' },
  { key: 'stock', label: 'Stocks', href: '/app/stocks', perm: 'stock.read', pages: [
    { href: '/app/stocks', label: "Vue d'ensemble" }, { href: '/app/stocks/operations', label: 'Entrées et sorties' },
    { href: '/app/stocks/inventaires', label: 'Inventaires' }, { href: '/app/stocks/mouvements', label: 'Mouvements' },
    { href: '/app/stocks/valorisation', label: 'Valorisation' }, { href: '/app/stocks/peremptions', label: 'Péremptions', feature: 'stock_lots' }, { href: '/app/stocks/reapprovisionnement', label: 'Réapprovisionnement', feature: 'restock' }, { href: '/app/stocks/entrepots', label: 'Entrepôts' },
  ] },
  { key: 'calendar', label: 'Calendrier', href: '/app/calendrier', perm: 'calendar.read' },
  { key: 'products', label: 'Articles', href: '/app/articles', perm: 'products.read' },
  { key: 'contacts', label: 'Contacts', href: '/app/contacts', perm: 'contacts.read' },
  { key: 'employees', label: 'Employés', href: '/app/employes', perm: 'employees.read', module: 'hr' },
  { key: 'leave', label: 'Congés', href: '/app/conges', perm: 'leave.read', module: 'hr' },
  { key: 'evaluations', label: 'Évaluations', href: '/app/evaluations', perm: 'evaluations.read', module: 'hr' },
  { key: 'payroll', label: 'Paie', href: '/app/paie', perm: 'payroll.read', module: 'payroll', pages: [
    { href: '/app/paie', label: "Vue d'ensemble" }, { href: '/app/paie/fiches', label: 'Bulletins' }, { href: '/app/paie/prestations', label: 'Temps et absences' },
    { href: '/app/paie/contrats', label: 'Contrats' }, { href: '/app/paie/solde', label: 'Départs' }, { href: '/app/paie/analyse', label: 'Masse salariale' }, { href: '/app/paie/declarations', label: 'Déclarations', feature: 'social_declarations' },
    { href: '/app/paie/configuration', label: 'Paramètres' },
  ] },
  { key: 'me', label: 'Mon espace', href: '/app/moi', perm: 'employees.self', module: 'hr' },
  { key: 'expenses', label: 'Notes de frais', href: '/app/notes-de-frais', feature: 'expenses' },
  { key: 'messages', label: 'Messages', href: '/app/messages', perm: 'messages.self', feature: 'internal_messages' },
  { key: 'tasks', label: 'Tâches', href: '/app/taches', feature: 'todo' },
  { key: 'timesheet', label: 'Temps passés', href: '/app/temps', feature: 'projects' },
  { key: 'sites', label: 'Sites et magasins', href: '/app/sites', perm: 'sales.read', pages: [
    { href: '/app/sites', label: 'Comparatif' }, { href: '/app/sites/parametres', label: 'Sites', perm: 'settings.read' },
  ] },
  { key: 'company', label: 'Entreprise', href: '/app/entreprise', perm: 'settings.read' },
  { key: 'users', label: 'Utilisateurs', href: '/app/utilisateurs', perm: 'users.read' },
  { key: 'roles', label: 'Rôles', href: '/app/roles', perm: 'users.read' },
  { key: 'billing', label: 'Abonnement', href: '/app/abonnement', perm: 'billing.read' },
  { key: 'emails', label: 'E-mails', href: '/app/emails', perm: 'settings.read' },
  { key: 'audit', label: "Journal d'audit", href: '/app/journal', perm: 'audit.read' },
  { key: 'odoo', label: 'Reprise Odoo', href: '/app/reprise-odoo', perm: 'settings.admin', feature: 'odoo_import' },
  { key: 'support', label: 'Support', href: '/app/support', perm: 'settings.admin' },
  { key: 'security', label: 'Ma sécurité', href: '/app/securite' },
  { key: 'manual', label: 'Manuel', href: '/app/manuel' },
];

/** Nom affiché d'une application : « Articles » devient « Prestations » pour une entreprise de services. */
export const appLabel = (a: { key: string; label: string }, activity?: string) => (a.key === 'products' && activity === 'services' ? 'Prestations' : a.label);

/** Teinte (degrés HSL) de chaque application, reprise de la couleur dominante de son icône : elle colore l'intérieur du module. */
export const APP_HUE: Record<string, number> = {
  dashboard: 262, fne: 26, fleet: 210, rentals: 296, daily: 32, sales: 22, crm: 330, pos: 340, purchases: 172, treasury: 40, reports: 222, accounting: 206, stock: 318, calendar: 214, products: 2,
  contacts: 296, employees: 212, leave: 192, evaluations: 44, payroll: 152, me: 172, expenses: 168, messages: 250, tasks: 248, timesheet: 28, sites: 22, company: 206, users: 280,
  roles: 44, billing: 172, odoo: 280, emails: 2, audit: 214, support: 2, security: 152, manual: 196,
};

/** Variables CSS d'un module : teinte, et saturation / luminosité adaptées pour que le texte blanc reste lisible sur l'accent
 *  (les teintes chaudes brunissent si on les fonce trop, les verts et bleus clairs manquent de contraste si on ne les fonce pas). */
export function appTone(key: string): React.CSSProperties {
  const h = APP_HUE[key] ?? 152;
  const warm = h <= 55 || h >= 345, green = h > 90 && h < 200;
  return { '--mod-h': h, '--mod-s': warm ? '78%' : green ? '62%' : '56%', '--mod-l': h >= 30 && h <= 60 ? '30%' : warm ? '37%' : green ? '27%' : '34%' } as React.CSSProperties;
}

const under = (path: string, href: string) => path === href || path.startsWith(`${href}/`);
/** L'adresse la plus précise l'emporte : /app/tresorerie/caisse → « Caisse », pas « Vue d'ensemble ». */
export const activeHref = (path: string, hrefs: string[]) => hrefs.filter((h) => under(path, h)).sort((x, y) => y.length - x.length)[0];
export const currentApp = (path: string) => {
  const base = activeHref(path, APPS.map((a) => a.base ?? a.href));
  return APPS.find((a) => (a.base ?? a.href) === base);
};

export function AppIcon({ name, size = 62 }: { name: string; size?: number }) {
  // FNE : logo officiel de la facture normalisée électronique de la DGI.
  if (name === 'fne') return <img src="/fne-logo-blanc.png" alt="" aria-hidden="true" width={size * 1.15} height={size * 1.15} style={{ objectFit: 'contain', borderRadius: 6 }} />;
  return <svg viewBox="0 0 48 48" width={size} height={size} aria-hidden="true">{ICONS[name]}</svg>;
}
