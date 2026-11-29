/**
 * Demo: «Simular sin conexión» (2C). La demo no tiene servidor: su «API» corre en la página, así que
 * apagar la red del navegador no la cortaría. Este interruptor hace que las peticiones a /api fallen
 * como sin conexión (igual que con la red caída de verdad, que también se respeta), para enseñar la cola
 * de la tablet y de la web, el aviso «Guardado en esta tablet · se enviará al volver la conexión» y el
 * envío al reconectar. La «API» simulada calcula la hora observada como el servidor (ventana de 24 h,
 * desfase del reloj y firma sin verificar).
 */
let simulated = false;
const listeners = new Set<() => void>();

export const demoOnline = {
  get: () => !simulated && (typeof navigator === 'undefined' || navigator.onLine),
  subscribe: (cb: () => void) => {
    listeners.add(cb);
    window.addEventListener('online', cb);
    window.addEventListener('offline', cb);
    return () => {
      listeners.delete(cb);
      window.removeEventListener('online', cb);
      window.removeEventListener('offline', cb);
    };
  },
};

export function setSimulatedOffline(on: boolean): void {
  simulated = on;
  for (const l of listeners) l();
}

export const isSimulatedOffline = () => simulated;
