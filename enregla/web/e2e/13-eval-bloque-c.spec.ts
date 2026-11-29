/**
 * Evaluación del bloque C, de punta a punta en Chromium:
 *  - A1/A2: el enlace de verificación solo inicia sesión en el navegador del registro. En otro navegador
 *    confirma el email y pide la contraseña (con «Restablécela»). Escenario de la apropiación previa: el
 *    atacante registra el email de la víctima; la víctima abre el enlace, no entra, restablece la
 *    contraseña y el atacante se queda fuera.
 *  - A3: la demo en /demo/ no borra la cola sin conexión real del mismo origen ni escribe en su caché.
 * Capturas (móvil y escritorio) de la pantalla de verificación en e2e/.runtime/13-*.png.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, Page } from '@playwright/test';
import { test, expect, lastEmailLink, ownerSql } from './helpers';

test.describe.configure({ mode: 'serial' });
const here = path.dirname(fileURLToPath(import.meta.url));
const shot = (name: string) => path.join(here, '.runtime', `13-${name}.png`);
const PASSWORD = 'Cocina-Limpia-2026!';
const MOBILE = { width: 390, height: 844 };

// Esta spec registra muchas cuentas desde 127.0.0.1: los límites por IP (registro: 10/h; enlaces; reset)
// se ponen a cero antes de cada prueba, como hace la spec 11 con los de login.
test.beforeEach(async () => {
  await ownerSql("DELETE FROM rate_limits WHERE key LIKE 'register:%' OR key LIKE 'token:%' OR key LIKE 'reset:%' OR key LIKE 'verify:%' OR key LIKE 'login:%'");
});

async function registerIn(page: Page, email: string, password = PASSWORD, name = 'Marta Prueba') {
  await page.goto('/registro');
  await page.getByLabel('Tu nombre').fill(name);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Contraseña', { exact: true }).fill(password);
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Crear cuenta gratis' }).click();
  await expect(page.getByRole('heading', { name: 'Revisa tu correo' })).toBeVisible();
}

const newPage = async (browser: Browser, viewport?: { width: number; height: number }) =>
  (await browser.newContext({ locale: 'es-ES', ...(viewport ? { viewport, isMobile: true, hasTouch: true } : {}) })).newPage();

for (const [label, viewport] of [['escritorio', undefined], ['movil', MOBILE]] as const) {
  test(`mismo navegador → entra directamente (${label})`, async ({ browser }) => {
    const email = `mismo-${label}-${Date.now()}@example.com`;
    const page = await newPage(browser, viewport);
    await registerIn(page, email);
    const cookies = await page.context().cookies();
    const verify = cookies.find((c) => c.name === 'enregla_verify');
    // En desarrollo (http) sin __Host-/Secure, como la de sesión; HttpOnly y SameSite=Strict siempre.
    expect(verify).toMatchObject({ httpOnly: true, sameSite: 'Strict', path: '/' });
    await page.goto(await lastEmailLink(email, '/verificar-email'));
    await expect(page).toHaveURL(/\/nuevo-local/);
    expect((await page.request.get('/api/account')).status()).toBe(200);
    // La cookie de registro es de un solo uso.
    expect((await page.context().cookies()).some((c) => c.name === 'enregla_verify')).toBe(false);
    await page.screenshot({ path: shot(`mismo-navegador-${label}`) });
    await page.context().close();
  });

  test(`otro navegador → confirma y pide la contraseña (${label})`, async ({ browser }) => {
    const email = `otro-${label}-${Date.now()}@example.com`;
    const reg = await newPage(browser);
    await registerIn(reg, email);
    const link = await lastEmailLink(email, '/verificar-email');
    await reg.context().close();
    const page = await newPage(browser, viewport);
    await page.goto(link);
    await expect(page.getByText('Email confirmado', { exact: true })).toBeVisible();
    await expect(page.getByText('Entra con la contraseña que elegiste al registrarte.')).toBeVisible();
    const reset = page.getByRole('link', { name: '¿No te registraste tú, o no recuerdas la contraseña? Restablécela' });
    await expect(reset).toBeVisible();
    expect(page.url()).not.toContain('token=');
    expect((await page.request.get('/api/account')).status()).toBe(401);
    await page.screenshot({ path: shot(`otro-navegador-${label}`), fullPage: true });
    // Entra con su contraseña.
    await page.getByRole('link', { name: 'Entrar', exact: true }).click();
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Contraseña', { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: 'Entrar', exact: true }).click();
    await expect(page).toHaveURL(/\/nuevo-local/);
    await page.context().close();
  });
}

test('otro navegador con sesión de otra cuenta: la sesión sigue siendo la suya', async ({ browser }) => {
  const a = `sesion-a-${Date.now()}@example.com`;
  const b = `sesion-b-${Date.now()}@example.com`;
  const pa = await newPage(browser);
  await registerIn(pa, a);
  await pa.goto(await lastEmailLink(a, '/verificar-email'));
  await expect(pa).toHaveURL(/\/nuevo-local/);
  const pb = await newPage(browser);
  await registerIn(pb, b);
  const linkB = await lastEmailLink(b, '/verificar-email');
  await pb.context().close();
  // A (con su sesión) abre el enlace de B: no entra en la cuenta de B ni pierde la suya.
  await pa.goto(linkB);
  await expect(pa.getByText('Entra con la contraseña que elegiste al registrarte.')).toBeVisible();
  expect((await (await pa.request.get('/api/account')).json()).user.email).toBe(a);
  await pa.context().close();
});

test('apropiación previa (informe A1): el atacante registra el email de la víctima y no se queda con la cuenta', async ({ browser }) => {
  const victim = `victima-${Date.now()}@example.com`;
  const attacker = await newPage(browser);
  await registerIn(attacker, victim, 'Otra-Clave-Ajena-55z', 'Víctima');
  // La víctima abre el enlace en su navegador (sin la cookie del atacante): no entra.
  const page = await newPage(browser);
  await page.goto(await lastEmailLink(victim, '/verificar-email'));
  await expect(page.getByText('Entra con la contraseña que elegiste al registrarte.')).toBeVisible();
  expect((await page.request.get('/api/account')).status()).toBe(401);
  await expect(page).not.toHaveURL(/\/nuevo-local/);
  // «¿No te registraste tú…? Restablécela»: elige su propia contraseña.
  await page.getByRole('link', { name: /Restablécela/ }).click();
  await expect(page).toHaveURL(/\/recuperar-contrasena/);
  await page.getByLabel('Email').fill(victim);
  await page.getByRole('button', { name: 'Enviar enlace' }).click();
  await page.goto(await lastEmailLink(victim, '/restablecer-contrasena'));
  await page.getByLabel('Nueva contraseña').fill('Mi-Clave-Secreta-77x');
  await page.getByRole('button', { name: 'Guardar contraseña' }).click();
  await expect(page.getByText('Contraseña cambiada')).toBeVisible();
  // El atacante, con la contraseña que eligió, ya no entra.
  const res = await attacker.request.post('/api/auth/login', {
    data: { email: victim, password: 'Otra-Clave-Ajena-55z' },
    headers: { 'x-requested-with': 'XMLHttpRequest', origin: new URL(attacker.url()).origin },
  });
  expect(res.status()).toBe(401);
  expect((await attacker.request.get('/api/account')).status()).toBe(401);
  await attacker.context().close();
  await page.context().close();
});

// ---------------------------------------------------------------------------
type Snapshot = { queue: string[]; cache: string[] };
/** Contenido de una base IndexedDB del origen (la crea vacía si no existe, como la app). */
const readIdb = (page: Page, name: string) =>
  page.evaluate(
    (dbName) =>
      new Promise<Snapshot>((res, rej) => {
        const r = indexedDB.open(dbName, 1);
        r.onupgradeneeded = () => {
          r.result.createObjectStore('queue');
          r.result.createObjectStore('cache');
        };
        r.onsuccess = () => {
          const tx = r.result.transaction(['queue', 'cache'], 'readonly');
          const q = tx.objectStore('queue').getAllKeys();
          const c = tx.objectStore('cache').getAllKeys();
          tx.oncomplete = () => {
            res({ queue: q.result.map(String), cache: c.result.map(String) });
            r.result.close();
          };
        };
        r.onerror = () => rej(r.error);
      }),
    name,
  );

test('A3: reiniciar la demo en /demo/ no toca la cola sin conexión ni la caché de la app real', async ({ page }) => {
  await page.goto('/entrar');
  // Un registro real pendiente de enviar en la cola de este dispositivo (la tablet de cocina), con la forma
  // de QueueItem, y la copia y el puntero del usuario web real en la caché.
  await page.evaluate(
    () =>
      new Promise<void>((res) => {
        const r = indexedDB.open('enregla-offline', 1);
        r.onupgradeneeded = () => {
          r.result.createObjectStore('queue');
          r.result.createObjectStore('cache');
        };
        r.onsuccess = () => {
          const tx = r.result.transaction(['queue', 'cache'], 'readwrite');
          tx.objectStore('queue').put(
            { id: 'real-1', owner: 'kiosk:11111111-1111-4111-8111-111111111111', seq: 1, type: 'temperatura', data: { value: 3 }, staffId: null, staffName: 'Ana', recordedAt: new Date().toISOString(), summary: 'Cámara 1: 3 °C', status: 'queued', attempts: 0 },
            'real-1',
          );
          tx.objectStore('cache').put({ scope: 'kiosk', key: 'ctx', data: {}, savedAt: Date.now() }, 'kiosk|ctx');
          tx.objectStore('cache').put({ scope: '__web_user__', key: '__web_user__', data: 'usuario-real', savedAt: Date.now() }, '__web_user__');
          tx.oncomplete = () => {
            r.result.close();
            res();
          };
        };
      }),
  );
  const before = await readIdb(page, 'enregla-offline');
  expect(before).toEqual({ queue: ['real-1'], cache: ['__web_user__', 'kiosk|ctx'] });

  await page.goto('/demo/');
  // La demo entra con su usuario simulado y navega (escribe sus copias sin conexión en SU base).
  await expect(page.getByRole('button', { name: 'Reiniciar demo' })).toBeVisible();
  await page.waitForTimeout(1500);
  await page.getByRole('button', { name: 'Reiniciar demo' }).click();
  await page.getByRole('button', { name: 'Sí, reiniciar' }).click();
  await page.waitForTimeout(1500);
  expect(await readIdb(page, 'enregla-offline')).toEqual(before);
  const names = await page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name).sort());
  expect(names).toContain('enregla-demo-offline');
  // Las claves de la demo en localStorage llevan su prefijo; ninguna de la app real.
  const ls = await page.evaluate(() => Object.keys(localStorage));
  expect(ls.every((k) => k.startsWith('enregla.demo.'))).toBe(true);

  // De vuelta en la app real: el registro pendiente sigue ahí y la caché no tiene nada de la demo.
  await page.goto('/entrar');
  expect(await readIdb(page, 'enregla-offline')).toEqual(before);
});
