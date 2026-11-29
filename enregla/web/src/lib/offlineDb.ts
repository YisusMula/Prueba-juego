/**
 * Almacén persistente del dispositivo para trabajar sin conexión (2C): IndexedDB y, si no está
 * disponible (modo privado de algunos navegadores, pruebas), memoria. Dos almacenes:
 *  - `queue`: registros anotados sin conexión, pendientes de enviar (ver offlineQueue.ts).
 *  - `cache`: copia de los datos que necesitan los formularios para abrirse sin conexión (ver
 *    offlineCache.ts). Nunca respuestas de la API enteras ni de otros usuarios: solo lo de la lista
 *    blanca, guardado bajo el usuario o la tablet a los que pertenece y borrado al cerrar sesión.
 * POLÍTICA (lib/storage.ts): aquí no se guardan tokens de sesión. El PIN de la tablet se guarda en la
 * cola SOLO hasta que el registro se envía (lo verifica el servidor al sincronizar) y luego se borra.
 */

import { deviceName } from '@/lib/platform';

type StoreName = 'queue' | 'cache';
/** A3: `enregla-offline` en la app real; la demo (mismo origen) usa la suya, `enregla-demo-offline`. */
export const offlineDbName = () => deviceName('enregla-offline');
const DB_VERSION = 1;

export interface KV {
  get<T>(store: StoreName, key: string): Promise<T | undefined>;
  getAll<T>(store: StoreName): Promise<T[]>;
  put(store: StoreName, key: string, value: unknown): Promise<void>;
  del(store: StoreName, key: string): Promise<void>;
  clear(store: StoreName): Promise<void>;
  /** true si los datos sobreviven a recargar la página (IndexedDB). */
  readonly persistent: boolean;
}

export class MemoryKV implements KV {
  readonly persistent: boolean = false;
  private data: Record<StoreName, Map<string, unknown>> = { queue: new Map(), cache: new Map() };
  async get<T>(store: StoreName, key: string) {
    const v = this.data[store].get(key);
    return v === undefined ? undefined : (structuredClone(v) as T);
  }
  async getAll<T>(store: StoreName) {
    return [...this.data[store].values()].map((v) => structuredClone(v) as T);
  }
  async put(store: StoreName, key: string, value: unknown) {
    this.data[store].set(key, structuredClone(value));
  }
  async del(store: StoreName, key: string) {
    this.data[store].delete(key);
  }
  async clear(store: StoreName) {
    this.data[store].clear();
  }
}

class IdbKV implements KV {
  readonly persistent = true;
  constructor(private readonly db: IDBDatabase) {}
  private run<T>(store: StoreName, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(store, mode);
      const req = fn(tx.objectStore(store));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error ?? req.error);
      tx.onabort = () => reject(tx.error ?? new Error('Transacción cancelada'));
    });
  }
  get<T>(store: StoreName, key: string) {
    return this.run<T | undefined>(store, 'readonly', (s) => s.get(key) as IDBRequest<T | undefined>);
  }
  getAll<T>(store: StoreName) {
    return this.run<T[]>(store, 'readonly', (s) => s.getAll() as IDBRequest<T[]>);
  }
  async put(store: StoreName, key: string, value: unknown) {
    await this.run(store, 'readwrite', (s) => s.put(value, key));
  }
  async del(store: StoreName, key: string) {
    await this.run(store, 'readwrite', (s) => s.delete(key));
  }
  async clear(store: StoreName) {
    await this.run(store, 'readwrite', (s) => s.clear());
  }
}

function openIdb(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('queue')) db.createObjectStore('queue');
      if (!db.objectStoreNames.contains('cache')) db.createObjectStore('cache');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB bloqueada'));
  });
}

const instances = new Map<string, Promise<KV>>();
let testInstance: Promise<KV> | null = null;

/** Almacén del dispositivo (IndexedDB si se puede abrir; si no, memoria), del espacio del entorno. */
export function offlineDb(): Promise<KV> {
  if (testInstance) return testInstance;
  const name = offlineDbName();
  let instance = instances.get(name);
  if (!instance) {
    instance = (async () => {
      try {
        if (typeof indexedDB === 'undefined') return new MemoryKV();
        return new IdbKV(await openIdb(name));
      } catch {
        return new MemoryKV();
      }
    })();
    instances.set(name, instance);
  }
  return instance;
}

/** Solo pruebas: sustituye el almacén. */
export function setOfflineDbForTests(kv: KV | null): void {
  testInstance = kv ? Promise.resolve(kv) : null;
  if (!kv) instances.clear();
}
