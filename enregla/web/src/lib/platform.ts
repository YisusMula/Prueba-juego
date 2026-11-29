import { createElement, type ComponentType, type ReactNode } from 'react';
import type { IconName } from '@/components/icons/Icon';
import type { ButtonVariant } from '@/components/ui/Button';

/**
 * Puntos de extensión del entorno en el que corre la SPA. En la app normal todos tienen el
 * comportamiento por defecto (fetch real, localStorage, origen de la página…) y nada cambia.
 * Un entorno alternativo (p. ej. una compilación aislada que no tiene servidor) puede sustituirlos
 * llamando a `configurePlatform` ANTES de renderizar la aplicación.
 */
export type DownloadButtonProps = {
  url: string;
  fallbackName: string;
  children: ReactNode;
  icon?: IconName;
  variant?: ButtonVariant;
  disabled?: boolean;
  className?: string;
  busyLabel?: string;
};

/** Textos o avisos que un entorno puede añadir en puntos concretos de la interfaz. */
export type PlatformNoteId =
  | 'login'
  | 'register'
  | 'password-reset'
  | 'billing'
  | 'invitations'
  | 'export'
  | 'audit'
  | 'account-email'
  | 'print'
  | 'public-menu-link'
  | 'kiosk-pair'
  | 'device-token';

export type Platform = {
  /** Transporte HTTP de la API y de las descargas. */
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  /** Almacenamiento de preferencias (por defecto, localStorage con try/catch en `lib/storage`). */
  storage: { get: (key: string) => string | null; set: (key: string, value: string | null) => void } | null;
  /** Sustituto del botón de descarga (PDF, CSV, exportación). */
  DownloadButton: ComponentType<DownloadButtonProps> | null;
  /** Origen público con el que se construyen los enlaces que se comparten (carta, vinculación de tablets). */
  appOrigin: () => string;
  /** Si se puede imprimir con window.print(). */
  canPrint: boolean;
  /** Credenciales con las que se rellena el formulario de entrar. */
  loginPrefill: { email: string; password: string } | null;
  notes: Partial<Record<PlatformNoteId, ReactNode>>;
  /**
   * ¿Hay conexión? (2C). Por defecto `navigator.onLine` y los eventos online/offline; un entorno sin
   * servidor puede simularlo (la demo tiene un interruptor «Simular sin conexión»).
   */
  online: { get: () => boolean; subscribe: (cb: () => void) => () => void };
  /**
   * A3: espacio propio de almacenamiento del entorno (null = la app real). Con un valor (la demo usa
   * `demo`), la base IndexedDB de la cola y las copias sin conexión, los canales entre pestañas y los
   * bloqueos de envío llevan otro nombre (`enregla-demo-offline`…): la demo, servida en el mismo origen,
   * nunca lee, borra ni avisa sobre la cola, las copias o la sesión de la app real, ni al revés.
   */
  storageNamespace: string | null;
};

const defaults: Platform = {
  fetch: (input, init) => window.fetch(input, init),
  storage: null,
  DownloadButton: null,
  appOrigin: () => window.location.origin,
  canPrint: true,
  loginPrefill: null,
  notes: {},
  storageNamespace: null,
  online: {
    get: () => (typeof navigator === 'undefined' ? true : navigator.onLine),
    subscribe: (cb) => {
      window.addEventListener('online', cb);
      window.addEventListener('offline', cb);
      return () => {
        window.removeEventListener('online', cb);
        window.removeEventListener('offline', cb);
      };
    },
  },
};

export const platform: Platform = { ...defaults };

export function configurePlatform(overrides: Partial<Platform>): void {
  Object.assign(platform, overrides);
}

/**
 * A3: nombre de un almacén, canal o bloqueo del dispositivo (`enregla-offline`, `enregla-session`…) en el
 * espacio del entorno: `enregla-demo-offline` en la demo, el mismo nombre en la app real.
 */
export function deviceName(base: `enregla-${string}`): string {
  const ns = platform.storageNamespace;
  return ns ? base.replace(/^enregla-/, `enregla-${ns}-`) : base;
}

/** Canal entre pestañas con el nombre del espacio del entorno (se crea al primer uso, ya configurado). */
export function lazyChannel(base: `enregla-${string}`): () => BroadcastChannel | null {
  const channels = new Map<string, BroadcastChannel>();
  return () => {
    if (typeof BroadcastChannel !== 'function') return null;
    const name = deviceName(base);
    let c = channels.get(name);
    if (!c) {
      c = new BroadcastChannel(name);
      channels.set(name, c);
    }
    return c;
  };
}

/** Aviso del entorno para un punto de la interfaz (null si no hay ninguno). */
export function PlatformNote({ id }: { id: PlatformNoteId }) {
  const note = platform.notes[id];
  return note ? createElement('div', { className: 'mb-5', 'data-platform-note': id }, note) : null;
}

export const hasPlatformNote = (id: PlatformNoteId) => !!platform.notes[id];
