import { ApiError } from '@/lib/api';

export const MAX_FILE = 5 * 1024 * 1024;
export const FILE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
export const FILE_ACCEPT = FILE_TYPES.join(',');
/** Taille lisible : 120 Ko, 1,4 Mo. */
export const fileSize = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} Ko` : `${(n / 1024 / 1024).toFixed(1).replace('.', ',')} Mo`);

/** Photo trop lourde : réduite (2 000 px, JPEG) avant l'envoi ; un PDF passe tel quel s'il tient en 5 Mo. */
export async function prepare(file: File): Promise<Blob> {
  if (!FILE_TYPES.includes(file.type)) throw new Error('Pièce jointe non reconnue : photo JPEG, PNG, WebP ou fichier PDF.');
  if (file.type === 'application/pdf' || file.size <= 1.5 * 1024 * 1024) {
    if (file.size > MAX_FILE) throw new Error('Pièce jointe trop lourde (5 Mo au plus).');
    return file;
  }
  const img = new Image();
  img.src = URL.createObjectURL(file);
  await img.decode().catch(() => { throw new Error('Photo illisible.'); });
  const scale = Math.min(1, 2000 / Math.max(img.width, img.height));
  const canvas = Object.assign(document.createElement('canvas'), { width: Math.round(img.width * scale), height: Math.round(img.height * scale) });
  canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
  URL.revokeObjectURL(img.src);
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.82));
  if (!blob || blob.size > MAX_FILE) throw new Error('Pièce jointe trop lourde (5 Mo au plus).');
  return blob;
}

/** Envoi binaire d'un fichier (corps brut, type dans l'en-tête). */
export async function upload(path: string, file: File, extra: Record<string, string> = {}) {
  const blob = await prepare(file);
  const name = blob === file ? file.name : `${file.name.replace(/\.[^.]+$/, '')}.jpg`;
  const res = await fetch(`/api${path}?${new URLSearchParams({ name, ...extra })}`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': blob.type }, body: blob });
  if (!res.ok) {
    const e = (await res.json().catch(() => null))?.error ?? {};
    throw new ApiError(res.status, e.code ?? 'error', e.message ?? (res.status === 413 ? 'Pièce jointe trop lourde (5 Mo au plus).' : "L'envoi a échoué."));
  }
  return res.json();
}

