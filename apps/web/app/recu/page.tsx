'use client';
import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { api, errorMessage } from '@/lib/api';
import { PosTicket } from '@/components/pos';

/** Ticket de caisse consulté par le client (lien reçu par e-mail ou WhatsApp), sans compte Kora. */
function PublicReceipt() {
  const token = useSearchParams().get('t') ?? '';
  const [t, setT] = useState<any>(null);
  const [error, setError] = useState('');
  useEffect(() => { api(`/public/receipt?token=${encodeURIComponent(token)}`).then(setT, (e) => setError(e.status === 404 ? 'Ce lien de ticket est invalide.' : errorMessage(e))); }, [token]);
  if (error) return <main className="auth"><div className="card"><p>{error}</p></div></main>;
  if (!t) return <main className="auth"><p className="muted">Chargement…</p></main>;
  return (
    <main style={{ maxWidth: 420, margin: '0 auto', padding: '24px 16px', display: 'grid', gap: 16 }}>
      <div className="row no-print" style={{ justifyContent: 'flex-end' }}><button className="btn" onClick={() => window.print()}>Imprimer / enregistrer en PDF</button></div>
      <div className="card"><PosTicket t={t} /></div>
    </main>
  );
}

export default function Page() { return <Suspense><PublicReceipt /></Suspense>; }
