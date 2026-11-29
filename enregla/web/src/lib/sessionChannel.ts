/**
 * H1 (2C): aviso entre pestañas de inicio y cierre de sesión. Si en otra pestaña del mismo navegador
 * sale una persona y entra otra, esta pestaña vuelve a preguntar al servidor quién es (y su cola deja de
 * enviarse con una sesión que ya no es la suya). BroadcastChannel y, como respaldo, el evento `storage`
 * del indicador «hay sesión».
 * A3: el canal lleva el nombre del espacio del entorno (`enregla-demo-session` en la demo) y el respaldo
 * por `storage` solo existe en la app real (la demo no guarda el indicador en localStorage): la demo
 * nunca recibe ni emite avisos de la sesión real.
 */
import { lazyChannel, platform } from '@/lib/platform';

const channel = lazyChannel('enregla-session');
const SESSION_HINT_KEY = 'enregla.hasSession';

export type SessionEvent = { kind: 'login' | 'logout' };

export function announceSession(kind: SessionEvent['kind']): void {
  channel()?.postMessage({ kind } satisfies SessionEvent);
}

export function onSessionChange(cb: (e: SessionEvent) => void): () => void {
  const onMsg = (ev: MessageEvent<SessionEvent>) => {
    if (ev.data?.kind === 'login' || ev.data?.kind === 'logout') cb(ev.data);
  };
  const onStorage = (ev: StorageEvent) => {
    if (ev.key === SESSION_HINT_KEY) cb({ kind: ev.newValue === '1' ? 'login' : 'logout' });
  };
  const c = channel();
  // Con un almacenamiento propio del entorno (la demo), el indicador real de localStorage no es suyo.
  const watchStorage = !platform.storage && !platform.storageNamespace;
  c?.addEventListener('message', onMsg);
  if (watchStorage) window.addEventListener('storage', onStorage);
  return () => {
    c?.removeEventListener('message', onMsg);
    if (watchStorage) window.removeEventListener('storage', onStorage);
  };
}
