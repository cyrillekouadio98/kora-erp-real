'use client';
import { useCallback, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { Alert, Field, useAction } from '@/components/ui';

/** Les 21 cordes de la kora, l'instrument mandingue qui donne son nom au logiciel. */
const STRINGS = 21;
const FEATURES = ['Caisse, même hors ligne', 'Comptabilité SYSCOHADA', 'Paie CNPS et ITS', 'Mobile Money', 'Stocks multi-sites'];

/**
 * Kora stylisée : une calebasse, un manche, deux rangées de cordes en éventail. Chaque touche tapée
 * dans le formulaire pince une corde (rien ne bouge si l'utilisateur a demandé moins d'animations).
 */
function KoraArt({ plucked }: { plucked: Record<number, number> }) {
  const strings = Array.from({ length: STRINGS }, (_, i) => {
    const left = i % 2 === 0; // deux rangées, comme sur l'instrument
    const k = Math.floor(i / 2);
    const x1 = 200 + (left ? -1 : 1) * (6 + k * 4.2);
    const x2 = 200 + (left ? -1 : 1) * (14 + k * 9.5);
    return { i, x1, y1: 70 + k * 3, x2, y2: 430 + (k % 3) * 4 };
  });
  return (
    <svg className="kora-art" viewBox="0 0 400 600" role="img" aria-label="Une kora, instrument à 21 cordes">
      <defs>
        <radialGradient id="kora-gourd" cx="45%" cy="35%" r="70%">
          <stop offset="0%" stopColor="#f6c56b" /><stop offset="55%" stopColor="#d9822b" /><stop offset="100%" stopColor="#7a3412" />
        </radialGradient>
        <linearGradient id="kora-neck" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stopColor="#8a4a1c" /><stop offset="100%" stopColor="#4a240c" /></linearGradient>
        <linearGradient id="kora-string" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stopColor="#fff5e0" stopOpacity=".95" /><stop offset="100%" stopColor="#ffd38a" stopOpacity=".55" /></linearGradient>
      </defs>
      <circle cx="200" cy="470" r="118" fill="url(#kora-gourd)" />
      <circle cx="200" cy="470" r="118" fill="none" stroke="#fff3d6" strokeOpacity=".18" strokeWidth="2" />
      {Array.from({ length: 14 }, (_, k) => <circle key={k} cx={200 + 104 * Math.cos((k / 14) * 2 * Math.PI)} cy={470 + 104 * Math.sin((k / 14) * 2 * Math.PI)} r="2.6" fill="#fff3d6" fillOpacity=".55" />)}
      <rect x="192" y="24" width="16" height="520" rx="8" fill="url(#kora-neck)" />
      <rect x="150" y="420" width="100" height="10" rx="5" fill="#3a1a08" />
      {strings.map((s) => (
        <line key={`${s.i}-${plucked[s.i] ?? 0}`} className={plucked[s.i] ? 'kora-string plucked' : 'kora-string'} x1={s.x1} y1={s.y1} x2={s.x2} y2={s.y2}
          stroke="url(#kora-string)" strokeWidth={1.4 + (s.i % 3) * 0.3} strokeLinecap="round" style={{ transformOrigin: `${(s.x1 + s.x2) / 2}px ${(s.y1 + s.y2) / 2}px` }} />
      ))}
    </svg>
  );
}

export default function LoginPage() {
  const router = useRouter();
  const [step, setStep] = useState<'password' | 'mfa'>('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [plucked, setPlucked] = useState<Record<number, number>>({});
  const n = useRef(0);
  const { busy, error, run } = useAction();

  // Chaque caractère tapé pince une corde (toujours la même pour une même lettre) ; la clé relance l'animation.
  // Événement de saisie (et non de touche) : il marche aussi avec les claviers de téléphone et le copier-coller.
  const pluck = useCallback((e: React.FormEvent) => {
    const ch = (e.nativeEvent as InputEvent).data ?? ' ';
    const i = (ch.charCodeAt(ch.length - 1) * 7) % STRINGS;
    n.current += 1;
    setPlucked((p) => ({ ...p, [i]: n.current }));
  }, []);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      if (step === 'password') {
        const r = await api('/auth/login', { body: { email, password } });
        if (r.mfaRequired) return setStep('mfa');
      } else {
        await api('/auth/mfa/verify', { body: { code } });
      }
      const me = await api('/auth/me');
      router.replace(me.companies.length || !me.platformRoles.length ? '/app' : '/console');
    });
  };

  return (
    <main className="login">
      <div className="login-aurora" aria-hidden="true"><span /><span /><span /></div>
      <section className="login-hero">
        <div className="login-mark">Kora<span>ERP</span></div>
        <h1>Votre entreprise joue juste.</h1>
        <p>Ventes, caisse, stocks, comptabilité et paie, accordés sur un même instrument. Pensé pour les PME d’Afrique de l’Ouest.</p>
        <ul className="login-chips">{FEATURES.map((f) => <li key={f}>{f}</li>)}</ul>
        <KoraArt plucked={plucked} />
      </section>
      <section className="login-panel">
        <form className="login-card form" onSubmit={submit} onInput={pluck}>
          <div>
            <div className="login-mark small-mark" aria-hidden="true">Kora<span>ERP</span></div>
            <h2>{step === 'password' ? 'Bon retour parmi nous' : 'Double authentification'}</h2>
            <p className="login-sub">{step === 'password' ? 'Connectez-vous à votre espace de gestion.' : 'Saisissez le code à 6 chiffres de votre application d’authentification.'}</p>
          </div>
          <Alert>{error}</Alert>
          {step === 'password' ? (
            <>
              <Field label="Adresse e-mail" type="email" autoComplete="email" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} placeholder="vous@entreprise.ci" />
              <Field label="Mot de passe" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
              <Link className="login-forgot" href="/mot-de-passe-oublie">Mot de passe oublié ?</Link>
            </>
          ) : (
            <Field label="Code de double authentification (6 chiffres)" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" required autoFocus value={code} onChange={(e) => setCode(e.target.value)} />
          )}
          <button className="login-submit" disabled={busy}>{busy ? 'Connexion…' : step === 'password' ? 'Se connecter' : 'Valider le code'}<span aria-hidden="true">→</span></button>
          <p className="login-foot">Pas encore de compte ? <Link href="/inscription">Créer mon entreprise</Link></p>
        </form>
        <p className="login-legal">© {new Date().getFullYear()} Kora ERP · Connexion chiffrée</p>
      </section>
    </main>
  );
}
