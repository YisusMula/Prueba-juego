/**
 * Datos para trabajar sin conexión (2C): copia en el dispositivo de lo que necesitan «Hoy» y los
 * formularios de registro (local, equipos, planes, proveedores, personal, registros personalizados,
 * tareas de hoy; en la tablet, su contexto). Se usa SOLO cuando la petición falla por red o tiempo de
 * espera, y se dice con su hora («datos de las 09:12»).
 *
 * Decisiones (dispositivos compartidos):
 *  - El service worker NUNCA guarda respuestas de /api (vite.config.ts, runtimeCaching: []): estas
 *    copias las escribe la app, con una lista blanca, y no hay ninguna de historial, informes, ajustes,
 *    auditoría ni facturación.
 *  - En la web, las copias se guardan bajo el USUARIO (`web:<id>`) y solo se usan si este navegador
 *    tiene su sesión (el último usuario que entró y no ha cerrado sesión). Al cerrar sesión, o si la
 *    sesión caduca, se borran (la cola de registros pendientes de ese usuario se conserva, ligada a él,
 *    y no se envía con la sesión de nadie más).
 *  - En la tablet, bajo `kiosk` (la tablet no tiene usuarios: es del local). Se borran al desvincularla.
 */
import { useSyncExternalStore } from 'react';
import { offlineDb } from '@/lib/offlineDb';
import { isNetworkFailure } from '@/lib/offlineQueue';

type Entry = { scope: string; key: string; data: unknown; savedAt: number };
const POINTER = '__web_user__';

let webUser: string | null = null;
/** Claves servidas desde la copia del dispositivo → hora de la copia. */
const stale = new Map<string, number>();
const listeners = new Set<() => void>();
let staleSnapshot: number | null = null;
/** M2: hora de la última respuesta correcta del servidor (lo que se ve sin conexión es de entonces). */
let freshAt: number | null = null;
let shownSnapshot: number | null = null;
function emit() {
  staleSnapshot = stale.size ? Math.min(...stale.values()) : null;
  shownSnapshot = staleSnapshot ?? freshAt;
  for (const l of listeners) l();
}

/** Usuario con sesión en este navegador (lo fija la carga de la cuenta). */
export async function setWebUser(id: string | null): Promise<void> {
  const previous = await lastWebUser();
  webUser = id;
  const kv = await offlineDb();
  // Otro usuario en este navegador: las copias del anterior no se quedan (su cola sí, ligada a él).
  if (id && previous && previous !== id) await clearSnapshots(`web:${previous}`);
  if (id) await kv.put('cache', POINTER, { scope: POINTER, key: POINTER, data: id, savedAt: Date.now() });
  else await kv.del('cache', POINTER);
}

export async function lastWebUser(): Promise<string | null> {
  if (webUser) return webUser;
  const e = await (await offlineDb()).get<Entry>('cache', POINTER);
  return typeof e?.data === 'string' ? e.data : null;
}

export async function saveSnapshot(scope: string, key: string, data: unknown): Promise<void> {
  try {
    await (await offlineDb()).put('cache', `${scope}|${key}`, { scope, key, data, savedAt: Date.now() } satisfies Entry);
  } catch {
    // almacenamiento lleno o no disponible: sin copia
  }
}

export async function loadSnapshot<T>(scope: string, key: string): Promise<{ data: T; savedAt: number } | null> {
  try {
    const e = await (await offlineDb()).get<Entry>('cache', `${scope}|${key}`);
    return e ? { data: e.data as T, savedAt: e.savedAt } : null;
  } catch {
    return null;
  }
}

/** Borra todas las copias de un usuario (`web:<id>`) o de la tablet (`kiosk`). */
export async function clearSnapshots(scope: string): Promise<void> {
  const kv = await offlineDb();
  const all = await kv.getAll<Entry>('cache');
  for (const e of all) if (e?.scope === scope) await kv.del('cache', `${e.scope}|${e.key}`);
  for (const k of [...stale.keys()]) if (k.startsWith(`${scope}|`)) stale.delete(k);
  emit();
}

/** Al cerrar sesión o caducar: fuera las copias de ese usuario y el puntero (la cola se queda). */
export async function forgetWebUser(): Promise<void> {
  const id = await lastWebUser();
  await setWebUser(null);
  if (id) await clearSnapshots(`web:${id}`);
}

/**
 * Envuelve una consulta: si responde, guarda la copia; si falla por red, devuelve la copia (si hay) y
 * la marca como «datos de las …». `scope` null = sin copia (p. ej. no se sabe de quién es).
 */
export function withOfflineCopy<T>(scopeArg: string | (() => Promise<string | null> | string | null), key: string, fn: () => Promise<T>): () => Promise<T> {
  const scope = typeof scopeArg === 'string' ? () => scopeArg : scopeArg;
  return async () => {
    try {
      const data = await fn();
      const s = await scope();
      freshAt = Date.now();
      if (s) {
        void saveSnapshot(s, key, data);
        stale.delete(`${s}|${key}`);
      }
      emit();
      return data;
    } catch (err) {
      if (!isNetworkFailure(err)) throw err;
      const s = await scope();
      const snap = s ? await loadSnapshot<T>(s, key) : null;
      if (!snap) throw err;
      stale.set(`${s}|${key}`, snap.savedAt);
      emit();
      return snap.data;
    }
  };
}

export const webScope = async () => {
  const id = await lastWebUser();
  return id ? `web:${id}` : null;
};
export const KIOSK_SCOPE = 'kiosk';

/** Hora de la copia más antigua que se está mostrando (null si todo está al día). */
export function useOfflineDataTime(): number | null {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => staleSnapshot,
    () => null,
  );
}

/**
 * M2: hora de los datos que se están viendo: la de la copia más antigua del dispositivo o, si todo vino
 * del servidor, la de la última respuesta (sin conexión ya no se actualizan).
 */
export function useShownDataTime(): number | null {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => shownSnapshot,
    () => null,
  );
}

/** Solo pruebas. */
export function resetOfflineCacheForTests(): void {
  freshAt = null;
  webUser = null;
  stale.clear();
  emit();
}
