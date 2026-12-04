import { badRequest } from './errors';

export const MAX_ATTACHMENT = 5 * 1024 * 1024;
export const ATTACHMENT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];

/** Le contenu du fichier correspond-il au type annoncé ? (signature des premiers octets) */
function sniff(mime: string, b: Buffer) {
  if (mime === 'image/jpeg') return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (mime === 'image/png') return b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (mime === 'image/webp') return b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP';
  if (mime === 'application/pdf') return b.subarray(0, 5).toString('latin1') === '%PDF-';
  return false;
}

/** Fichier envoyé tel quel (corps binaire, type dans l'en-tête Content-Type, nom dans l'adresse). */
export function parseFile(contentType: string | undefined, body: unknown, fileName: unknown) {
  const mime = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (!ATTACHMENT_TYPES.includes(mime) || !Buffer.isBuffer(body)) throw badRequest('Pièce jointe non reconnue : photo JPEG, PNG, WebP ou fichier PDF.', undefined, 'invalid_attachment');
  if (!body.length) throw badRequest('Le fichier est vide.', undefined, 'invalid_attachment');
  if (body.length > MAX_ATTACHMENT) throw badRequest('Pièce jointe trop lourde (5 Mo au plus).', undefined, 'attachment_too_large');
  if (!sniff(mime, body)) throw badRequest('Le contenu du fichier ne correspond pas à son type.', undefined, 'invalid_attachment');
  const n = String(fileName ?? '').replace(/[\u0000-\u001f/\\]/g, '').trim().slice(0, 160) || (mime === 'application/pdf' ? 'document.pdf' : 'photo');
  return { mime, data: body, file_name: n, size: body.length };
}

