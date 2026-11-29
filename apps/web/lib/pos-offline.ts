'use client';
import { api, ApiError } from '@/lib/api';

/**
 * Caisse hors ligne. Chaque vente reçoit un identifiant créé par l'appareil (clientUuid) : enregistrée sur le
 * serveur quand le réseau répond, sinon gardée ici (IndexedDB) puis envoyée au retour du réseau. Le serveur
 * reconnaît une vente déjà reçue à son identifiant : un envoi répété ne crée jamais de doublon.
 * Le catalogue, les moyens de paiement et le dernier numéro de ticket de la caisse sont gardés aussi.
 */
const DB = 'kora-pos';
const VERSION = 2;

export interface QueuedOrder { clientUuid: string; sessionId: string; configId: string; order: any; ticket: any; createdAt: string; error?: { code: string; message: string } | null }

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('IndexedDB indisponible'));
    const req = indexedDB.open(DB, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('queue')) db.createObjectStore('queue', { keyPath: 'clientUuid' });
      if (!db.objectStoreNames.contains('kits')) db.createObjectStore('kits', { keyPath: 'configId' });
      if (!db.objectStoreNames.contains('products')) db.createObjectStore('products', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const r = fn(t.objectStore(store));
    t.oncomplete = () => { resolve(r ? (r as IDBRequest<T>).result : undefined); db.close(); };
    t.onerror = () => { reject(t.error); db.close(); };
  });
}

export const queueAdd = (q: QueuedOrder) => tx('queue', 'readwrite', (s) => { s.put(q); });
export const queueRemove = (id: string) => tx('queue', 'readwrite', (s) => { s.delete(id); });
export async function queueAll(): Promise<QueuedOrder[]> {
  try { return ((await tx<QueuedOrder[]>('queue', 'readonly', (s) => s.getAll())) ?? []).sort((a, b) => a.createdAt.localeCompare(b.createdAt)); } catch { return []; }
}

/** Article créé hors ligne (formulaire « Nouvel article ») : envoyé avant les ventes qui l'utilisent. */
export interface QueuedProduct { id: string; body: any; photo?: string | null; name: string; createdAt: string; error?: { code: string; message: string } | null }
export const productQueueAdd = (p: QueuedProduct) => tx('products', 'readwrite', (s) => { s.put(p); });
const productQueueRemove = (id: string) => tx('products', 'readwrite', (s) => { s.delete(id); });
export async function productQueueAll(): Promise<QueuedProduct[]> {
  try { return ((await tx<QueuedProduct[]>('products', 'readonly', (s) => s.getAll())) ?? []).sort((a, b) => a.createdAt.localeCompare(b.createdAt)); } catch { return []; }
}

export interface Kit { configId: string; kit: any; catalog: any[]; customers: any[]; lastSeq: number; savedAt: string }
export const kitSave = (k: Kit) => tx('kits', 'readwrite', (s) => { s.put(k); }).catch(() => undefined);
export async function kitGet(configId: string): Promise<Kit | undefined> {
  try { return await tx<Kit>('kits', 'readonly', (s) => s.get(configId)); } catch { return undefined; }
}

/** Erreur de réseau (serveur injoignable) : la vente part dans la file d'attente au lieu d'échouer. */
export const isOffline = (e: unknown) => !(e instanceof ApiError) || e.status === 502 || e.status === 503 || e.status === 504;

export function newUuid(): string {
  const c: Crypto = globalThis.crypto;
  if (typeof c.randomUUID === 'function') return c.randomUUID();
  // Navigateur sans randomUUID (page non sécurisée, ancien appareil) : UUID v4 tiré au hasard.
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

let syncing: Promise<{ sent: number; failed: QueuedOrder[]; failedProducts: QueuedProduct[] }> | null = null;
/** Envoie la file d'attente ; une vente refusée (et non perdue de réseau) reste à régulariser, avec son motif. */
export function syncQueue(): Promise<{ sent: number; failed: QueuedOrder[]; failedProducts: QueuedProduct[] }> {
  if (syncing) return syncing;
  syncing = (async () => {
    let sent = 0;
    // Les articles d'abord : une vente hors ligne peut porter sur un article créé hors ligne.
    for (const p of await productQueueAll()) {
      try {
        await api('/company/products/quick', { body: p.body });
        if (p.photo) await api(`/company/products/${p.id}/photo`, { method: 'PUT', body: { photo: p.photo } }).catch(() => undefined);
        await productQueueRemove(p.id);
      } catch (e) {
        if (isOffline(e)) throw e;
        await productQueueAdd({ ...p, error: { code: (e as ApiError).code, message: (e as ApiError).message } });
      }
    }
    const all = await queueAll();
    for (let i = 0; i < all.length; i += 50) {
      const batch = all.slice(i, i + 50);
      const r = await api<{ results: { clientUuid: string; status: string; error?: { code: string; message: string } }[] }>('/company/pos/orders/sync', {
        body: { orders: batch.map((q) => ({ ...q.order, sessionId: q.sessionId, clientUuid: q.clientUuid })) },
      });
      for (const x of r.results) {
        const q = batch.find((b) => b.clientUuid === x.clientUuid)!;
        if (x.status === 'error') await queueAdd({ ...q, error: x.error ?? null });
        else { await queueRemove(x.clientUuid); sent++; }
      }
    }
    return { sent, failed: (await queueAll()).filter((q) => q.error), failedProducts: (await productQueueAll()).filter((p) => p.error) };
  })().finally(() => { syncing = null; });
  return syncing;
}

/** Service worker de la caisse : l'écran se recharge sans réseau (pages et fichiers déjà vus). */
export function registerPosWorker() {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  // En développement les fichiers de l'application ne sont pas versionnés : pas de cache, il servirait du code périmé.
  if (process.env.NODE_ENV !== 'production') {
    navigator.serviceWorker.getRegistrations().then((rs) => rs.forEach((r) => { if (r.active?.scriptURL.includes('/pos-sw.js')) r.unregister(); })).catch(() => undefined);
    return;
  }
  // Un cache par version de l'application : les fichiers des versions précédentes sont effacés à la mise à jour.
  navigator.serviceWorker.register(`/pos-sw.js?v=${encodeURIComponent(process.env.NEXT_PUBLIC_APP_VERSION ?? '1')}`).catch(() => undefined);
}
