'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useSession } from '@/components/session';
import { ContractForm } from '@/components/contract-form';
import { Alert } from '@/components/ui';

export default function NewContractPage() {
  const { has } = useSession();
  const router = useRouter();
  if (!has('contracts')) return <Alert kind="info">Les contrats et abonnements ne sont pas activés pour votre entreprise.</Alert>;
  return (
    <>
      <div className="page-head"><div><Link href="/app/ventes/contrats" className="small">← Contrats</Link><h1>Nouveau contrat</h1></div></div>
      <ContractForm onSaved={(c) => router.push(`/app/ventes/contrats/${c.id}`)} onCancel={() => router.push('/app/ventes/contrats')} />
    </>
  );
}
