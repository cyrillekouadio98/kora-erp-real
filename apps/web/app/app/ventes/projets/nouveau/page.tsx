'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useSession } from '@/components/session';
import { ProjectForm } from '@/components/project-form';
import { Alert } from '@/components/ui';

export default function NewProjectPage() {
  const { has } = useSession();
  const router = useRouter();
  if (!has('projects')) return <Alert kind="info">Les projets et le suivi du temps ne sont pas activés pour votre entreprise.</Alert>;
  return (
    <>
      <div className="page-head"><div><Link href="/app/ventes/projets" className="small">← Projets</Link><h1>Nouveau projet</h1></div></div>
      <ProjectForm onSaved={(p) => router.push(`/app/ventes/projets/${p.id}`)} onCancel={() => router.push('/app/ventes/projets')} />
    </>
  );
}
