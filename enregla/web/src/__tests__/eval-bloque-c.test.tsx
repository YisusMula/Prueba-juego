/**
 * Evaluación del bloque C (web):
 *  - A1/A2 + N1: la verificación abierta en otro navegador confirma el email, no toca la sesión de este
 *    navegador y pide crear la contraseña (la del registro se anuló) en ese mismo paso.
 *  - A3: la demo (mismo origen) tiene su propio almacén sin conexión, canales y bloqueos.
 *  - B3: «volver a recibirlos» pasado el plazo pide entrar en la cuenta.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { configurePlatform, deviceName, platform } from '@/lib/platform';
import { offlineDb, offlineDbName, setOfflineDbForTests } from '@/lib/offlineDb';
import { announceSession, onSessionChange } from '@/lib/sessionChannel';
import { UnsubscribePage, VerifyEmailPage } from '@/pages/auth/AuthPages';

const original = { ...platform };
afterEach(() => {
  configurePlatform(original);
  setOfflineDbForTests(null);
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

function renderAt(path: string, el: React.ReactNode) {
  window.history.replaceState(null, '', path);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>{el}</MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('A1/A2 + N1 verificación en otro navegador', () => {
  it('signedIn:false → «Email confirmado. Por seguridad, crea tu contraseña para entrar», con la cuenta; no marca sesión hasta crearla', async () => {
    const posts: { url: string; body: unknown }[] = [];
    configurePlatform({
      fetch: (url, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        posts.push({ url: String(url), body });
        if (String(url) === '/api/auth/verify-email') {
          return json({ message: 'Email confirmado. Por seguridad, crea tu contraseña para entrar.', signedIn: false, replacedSession: false, passwordSetupRequired: true, passwordSetupToken: 'S'.repeat(43), email: 'marta@example.com' });
        }
        if (String(url) === '/api/auth/password-setup') return json({ message: 'Contraseña creada.', signedIn: true, user: { id: 'u', email: 'marta@example.com', name: 'Marta', emailVerified: true } });
        return json({ error: { code: 'UNAUTHENTICATED', message: 'x' } }, 401);
      },
    });
    const bc = new BroadcastChannel('enregla-session');
    const heard: unknown[] = [];
    bc.onmessage = (e) => heard.push(e.data);
    localStorage.removeItem('enregla.hasSession');
    renderAt('/verificar-email#token=abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG', <VerifyEmailPage />);
    expect(await screen.findByText('Email confirmado')).toBeInTheDocument();
    expect(screen.getByText('Por seguridad, crea tu contraseña para entrar.')).toBeInTheDocument();
    expect(screen.getByText('marta@example.com')).toBeInTheDocument();
    // Ya no se ofrece entrar con la contraseña del registro.
    expect(screen.queryByText(/Entra con la contraseña que elegiste/)).toBeNull();
    expect(posts.map((p) => p.url)).toEqual(['/api/auth/verify-email']);
    // Ni indicador de sesión ni aviso a otras pestañas todavía.
    expect(localStorage.getItem('enregla.hasSession')).toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    expect(heard).toEqual([]);
    // Mismas reglas que el registro (con el email de la cuenta): no se envía una contraseña que no las cumple.
    const user = userEvent.setup();
    const input = screen.getByLabelText('Crea tu contraseña');
    await user.type(input, 'marta2026x');
    await user.click(screen.getByRole('button', { name: 'Crear contraseña y entrar' }));
    expect(posts.map((p) => p.url)).toEqual(['/api/auth/verify-email']);
    await user.clear(input);
    await user.type(input, 'Cocina-Limpia-2026!');
    await user.click(screen.getByRole('button', { name: 'Crear contraseña y entrar' }));
    await vi.waitFor(() => expect(posts.map((p) => p.url)).toEqual(['/api/auth/verify-email', '/api/auth/password-setup']));
    expect(posts[1]!.body).toEqual({ token: 'S'.repeat(43), password: 'Cocina-Limpia-2026!' });
    await vi.waitFor(() => expect(localStorage.getItem('enregla.hasSession')).not.toBeNull());
    bc.close();
  });

  it('si el paso caduca (INVALID_TOKEN), ofrece crear la contraseña con un enlace', async () => {
    configurePlatform({
      fetch: (url) =>
        String(url) === '/api/auth/verify-email'
          ? json({ message: 'x', signedIn: false, replacedSession: false, passwordSetupRequired: true, passwordSetupToken: 'S'.repeat(43), email: 'marta@example.com' })
          : json({ error: { code: 'INVALID_TOKEN', message: 'Enlace no válido o caducado', details: [] } }, 400),
    });
    renderAt('/verificar-email#token=abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG', <VerifyEmailPage />);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Crea tu contraseña'), 'Cocina-Limpia-2026!');
    await user.click(screen.getByRole('button', { name: 'Crear contraseña y entrar' }));
    expect(await screen.findByText('Este paso ha caducado')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Crear contraseña con un enlace' })).toHaveAttribute('href', '/recuperar-contrasena');
  });
});

describe('A3 almacenamiento propio de la demo', () => {
  it('nombres: la app real usa enregla-offline; la demo, enregla-demo-offline (y canales y bloqueos propios)', () => {
    expect(offlineDbName()).toBe('enregla-offline');
    expect(deviceName('enregla-session')).toBe('enregla-session');
    configurePlatform({ storageNamespace: 'demo' });
    expect(offlineDbName()).toBe('enregla-demo-offline');
    expect(deviceName('enregla-session')).toBe('enregla-demo-session');
    expect(deviceName('enregla-offline-queue')).toBe('enregla-demo-offline-queue');
    expect(deviceName('enregla-queue')).toBe('enregla-demo-queue');
  });

  it('el almacén de la demo y el real son distintos: vaciar el de la demo no toca la cola real', async () => {
    const real = await offlineDb();
    await real.put('queue', 'real-1', { id: 'real-1', owner: 'kiosk:x', status: 'queued' });
    configurePlatform({ storageNamespace: 'demo' });
    const demo = await offlineDb();
    expect(demo).not.toBe(real);
    expect(await demo.getAll('queue')).toEqual([]);
    await demo.put('cache', 'demo|x', { scope: 'demo', key: 'x', data: 1, savedAt: 0 });
    await demo.clear('queue');
    await demo.clear('cache');
    configurePlatform({ storageNamespace: null });
    expect(await offlineDb()).toBe(real);
    expect(await real.getAll('queue')).toHaveLength(1);
    expect(await real.getAll('cache')).toEqual([]);
  });

  it('los avisos de sesión de la demo no llegan a la app real (ni al revés) y la demo ignora el indicador real de localStorage', async () => {
    const realBc = new BroadcastChannel('enregla-session');
    const demoBc = new BroadcastChannel('enregla-demo-session');
    const realHeard: unknown[] = [];
    const demoHeard: unknown[] = [];
    realBc.onmessage = (e) => realHeard.push(e.data);
    demoBc.onmessage = (e) => demoHeard.push(e.data);
    configurePlatform({ storageNamespace: 'demo' });
    announceSession('login');
    const cb = vi.fn();
    const off = onSessionChange(cb);
    // Otra pestaña de la app real cambia el indicador «hay sesión»: la demo no se entera.
    window.dispatchEvent(new StorageEvent('storage', { key: 'enregla.hasSession', newValue: '1' }));
    // Y la app real anuncia un cierre de sesión: tampoco.
    realBc.postMessage({ kind: 'logout' });
    await new Promise((r) => setTimeout(r, 30));
    expect(demoHeard).toEqual([{ kind: 'login' }]);
    expect(realHeard).toEqual([]);
    expect(cb).not.toHaveBeenCalled();
    off();
    realBc.close();
    demoBc.close();
  });
});

describe('B3 deshacer la baja pasado el plazo', () => {
  it('RESUBSCRIBE_REQUIRES_LOGIN → «Entra para volver a recibirlos» con el botón Entrar', async () => {
    configurePlatform({
      fetch: (url) =>
        String(url).endsWith('/unsubscribe')
          ? json({ category: 'alerts', label: 'las alertas de registros', enabled: false })
          : json({ error: { code: 'RESUBSCRIBE_REQUIRES_LOGIN', message: 'Este enlace ya no sirve para volver a activar las alertas de registros. Entra en tu cuenta y actívalos en Ajustes → Cuenta.' } }, 403),
    });
    renderAt('/baja#token=11111111-1111-4111-8111-111111111111.alerts.firma', <UnsubscribePage />);
    expect(await screen.findByText('Listo, te has dado de baja')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: /volver a recibirlos/ }));
    expect(await screen.findByText('Entra para volver a recibirlos')).toBeInTheDocument();
    expect(screen.getByText(/Ajustes → Cuenta/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Entrar' })).toHaveAttribute('href', '/entrar?next=%2Fapp');
  });
});
