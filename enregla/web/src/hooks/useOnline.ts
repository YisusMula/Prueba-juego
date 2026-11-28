import { useSyncExternalStore } from 'react';
import { platform } from '@/lib/platform';

/** ¿Hay conexión? (navigator.onLine o, en la demo, el interruptor «Simular sin conexión»). */
export function useOnline(): boolean {
  return useSyncExternalStore(
    (cb) => platform.online.subscribe(cb),
    () => platform.online.get(),
    () => true,
  );
}

export const isOnline = () => platform.online.get();
