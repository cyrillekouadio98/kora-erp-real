'use client';
import { useSession } from '@/components/session';
import { Alert } from '@/components/ui';
import { FneSettings } from '@/components/fne';

/** FNE — Paramètres : les mêmes que sur la fiche entreprise (environnement, clé API, sites). */
export default function FneSettingsPage() {
  const { has, can, ctx } = useSession();
  if (!has('fne')) return <Alert kind="info">La facture normalisée électronique (FNE) n&apos;est pas activée pour votre entreprise.</Alert>;
  if (!can('settings.tax')) return <Alert kind="warn">Vous n&apos;avez pas accès aux paramètres FNE.</Alert>;
  return <>
    <div className="page-head"><h1>Paramètres FNE</h1></div>
    <FneSettings editable={!ctx?.readOnly} />
  </>;
}
