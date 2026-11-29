'use client';
import { useEffect, useRef, useState } from 'react';

/** Scan par la caméra (téléphone, tablette) avec le détecteur de codes-barres du navigateur. */
export function CameraScan({ onCode, onClose, formats = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'qr_code'] }: { onCode: (code: string) => void; onClose: () => void; formats?: string[] }) {
  const video = useRef<HTMLVideoElement>(null);
  const [msg, setMsg] = useState('Présentez le code-barres devant la caméra.');
  useEffect(() => {
    const Detector = (window as any).BarcodeDetector;
    if (!Detector) { setMsg('Ce navigateur ne lit pas les codes-barres par la caméra (Chrome sur Android le fait). Utilisez une douchette ou la recherche.'); return; }
    let stream: MediaStream | null = null; let stop = false; let last = '';
    const detector = new Detector({ formats });
    navigator.mediaDevices?.getUserMedia({ video: { facingMode: 'environment' } }).then(async (s) => {
      stream = s;
      if (!video.current) return;
      video.current.srcObject = s; await video.current.play();
      const tick = async () => {
        if (stop || !video.current) return;
        try {
          const found = await detector.detect(video.current);
          if (found[0]?.rawValue && found[0].rawValue !== last) { last = found[0].rawValue; onCode(last); setMsg(`Lu : ${last}`); }
        } catch { /* image suivante */ }
        setTimeout(tick, 250);
      };
      tick();
    }).catch(() => setMsg('Caméra indisponible : autorisez l’accès à la caméra pour ce site, ou utilisez une douchette.'));
    return () => { stop = true; stream?.getTracks().forEach((t) => t.stop()); };
  }, []); // eslint-disable-line
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal pos-scan" style={{ width: 'min(480px, 100%)' }} onClick={(e) => e.stopPropagation()}>
        <h2 style={{ margin: 0 }}>Scanner un article</h2>
        <video ref={video} muted playsInline />
        <p className="small muted" style={{ margin: 0 }}>{msg}</p>
        <div className="row"><button className="btn" onClick={onClose}>Fermer</button></div>
      </div>
    </div>
  );
}
