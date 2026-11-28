/**
 * H1 (2C): aviso entre pestañas de inicio y cierre de sesión. Si en otra pestaña del mismo navegador
 * sale una persona y entra otra, esta pestaña vuelve a preguntar al servidor quién es (y su cola deja de
 * enviarse con una sesión que ya no es la suya). BroadcastChannel y, como respaldo, el evento `storage`
 * del indicador «hay sesión».
 */
const channel: BroadcastChannel | null = typeof BroadcastChannel === 'function' ? new BroadcastChannel('enregla-session') : null;

export type SessionEvent = { kind: 'login' | 'logout' };

export function announceSession(kind: SessionEvent['kind']): void {
  channel?.postMessage({ kind } satisfies SessionEvent);
}

export function onSessionChange(cb: (e: SessionEvent) => void): () => void {
  const onMsg = (ev: MessageEvent<SessionEvent>) => {
    if (ev.data?.kind === 'login' || ev.data?.kind === 'logout') cb(ev.data);
  };
  const onStorage = (ev: StorageEvent) => {
    if (ev.key === 'enregla.hasSession') cb({ kind: ev.newValue === '1' ? 'login' : 'logout' });
  };
  channel?.addEventListener('message', onMsg);
  window.addEventListener('storage', onStorage);
  return () => {
    channel?.removeEventListener('message', onMsg);
    window.removeEventListener('storage', onStorage);
  };
}
