/**
 * 2C de punta a punta: funcionar sin conexión en la tablet y en la web (`context.setOffline`), con el
 * service worker sirviendo la app ya cargada, la cola persistente del dispositivo (IndexedDB) y relojes
 * simulados (`page.clock`) para el reloj desajustado y la anotación de hace más de 24 h. Comprueba en la
 * base de datos que cada registro llega UNA vez, en orden, con su hora observada y su marca.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, login, apiHeaders, DEMO, ownerSql, createVerifiedAccount } from './helpers';
import type { Browser, BrowserContext, Page } from '@playwright/test';

test.describe.configure({ mode: 'serial' });

const RUNTIME = path.join(path.dirname(fileURLToPath(import.meta.url)), '.runtime');
const SHARED = path.join(RUNTIME, 'demo-state.json');
const STATE = path.join(RUNTIME, 'demo-state-11.json');
const SCHEME = process.env.E2E_SCHEME === 'dark' ? 'dark' : 'light';
test.beforeAll(async ({ browser }) => {
  const baseURL = `http://localhost:${process.env.E2E_PORT ?? '3100'}`;
  if (existsSync(SHARED)) {
    const ctx = await browser.newContext({ baseURL, storageState: SHARED });
    const ok = (await ctx.request.get('/api/account')).status() === 200;
    if (ok) await ctx.storageState({ path: STATE });
    await ctx.close();
    if (ok) return;
  }
  const ctx = await browser.newContext({ baseURL, locale: 'es-ES', storageState: { cookies: [], origins: [] } });
  await login(await ctx.newPage(), DEMO.email, DEMO.password);
  await ctx.storageState({ path: STATE });
  await ctx.close();
});
test.use({ storageState: STATE });

const shot = (p: Page, name: string) => p.screenshot({ path: path.join(RUNTIME, `11-${name}-${SCHEME}.png`), fullPage: false });
const keypad = async (k: Page, keys: string) => {
  for (const d of keys) await k.getByRole('button', { name: d === ',' ? 'Coma decimal' : d, exact: true }).click();
};

async function demoOrg(page: Page) {
  await page.goto('/app');
  await page.waitForURL(/\/hoy$/);
  const base = page.url().replace(/\/hoy$/, '');
  return { base, id: base.split('/locales/')[1]! };
}

/** La página la controla el service worker (la app abre sin conexión). */
async function swReady(p: Page) {
  await p.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  if (!(await p.evaluate(() => !!navigator.serviceWorker.controller))) await p.reload();
  await expect.poll(() => p.evaluate(() => !!navigator.serviceWorker.controller), { timeout: 15_000 }).toBe(true);
}

async function openTablet(page: Page, browser: Browser, orgId: string, name: string, opts: { clock?: Date; viewport?: { width: number; height: number } } = {}) {
  const dev = await page.request.post(`/api/orgs/${orgId}/devices`, { data: { name }, headers: apiHeaders(page) });
  expect(dev.status()).toBe(201);
  const { token, device } = (await dev.json()) as { token: string; device: { id: string } };
  const tablet = await browser.newContext({ viewport: opts.viewport ?? { width: 1024, height: 768 }, locale: 'es-ES', timezoneId: 'Europe/Madrid', hasTouch: true, colorScheme: SCHEME, storageState: { cookies: [], origins: [] } });
  const k = await tablet.newPage();
  if (opts.clock) await k.clock.install({ time: opts.clock });
  await k.goto(`/cocina/vincular#token=${token}`);
  await expect(k.getByRole('heading', { name: 'Registrar' })).toBeVisible();
  await swReady(k);
  await expect(k.getByRole('heading', { name: 'Registrar' })).toBeVisible();
  return { tablet, k, deviceId: device.id };
}

const home = (k: Page) => k.getByRole('button', { name: /Inicio del modo cocina/ }).click();

async function kioskTemp(k: Page, person: RegExp, equipment: RegExp, value: string, pin?: string, offlinePin = false) {
  await k.getByRole('button', { name: 'Temperatura', exact: true }).click();
  await k.getByRole('button', { name: person }).click();
  // I2: sin conexión, aviso ANTES de teclear el PIN.
  if (pin && offlinePin) await expect(k.getByTestId('kiosk-pin-offline')).toContainText('si es incorrecto, tus registros llegarán sin firma');
  if (pin) {
    await keypad(k, pin);
    await k.getByRole('button', { name: 'Entrar' }).click();
  }
  await k.getByRole('button', { name: equipment }).click();
  await keypad(k, value);
  await k.getByRole('button', { name: 'Guardar', exact: true }).click();
}

type Row = { id: string; type: string; staff_id: string | null; offline: boolean; observed_at: Date | null; effective_at: Date; created_at: Date; offline_status: string | null; clock_skew_seconds: number | null; unverified_signature: string | null; related_record_id: string | null; data: Record<string, unknown> };
const deviceRows = async (deviceId: string) =>
  (await ownerSql('SELECT id, type, staff_id, offline, observed_at, effective_at, created_at, offline_status, clock_skew_seconds, unverified_signature, related_record_id, data FROM records WHERE device_id = $1 ORDER BY seq', [deviceId])).rows as Row[];

function pdfText(buf: Buffer, png?: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'enregla-e2e-'));
  try {
    const f = path.join(dir, 'r.pdf');
    writeFileSync(f, buf);
    if (png) execFileSync('pdftoppm', ['-png', '-r', '70', f, png]);
    return execFileSync('pdftotext', ['-raw', '-enc', 'UTF-8', f, '-'], { encoding: 'utf8' }).replace(/\s+/g, ' ');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('tablet sin conexión: varios registros (PIN incorrecto y enfriamiento iniciado y cerrado), recarga sin conexión y llegada en orden, una vez', async ({ page, browser }) => {
  test.setTimeout(180_000);
  const { base, id } = await demoOrg(page);
  const { tablet, k, deviceId } = await openTablet(page, browser, id, `Tablet sin conexión ${Date.now()}`);
  await tablet.setOffline(true);
  await expect(k.getByTestId('kiosk-offline')).toContainText('se guarda en esta tablet');

  // 1) Luis (sin PIN): temperatura.
  await kioskTemp(k, /Luis Pérez/, /Cámara de verduras/, '3');
  const q1 = k.getByTestId('kiosk-queued');
  await expect(q1).toContainText('Guardado en esta tablet');
  await expect(q1).toContainText('Se enviará al volver la conexión');
  await expect(q1).not.toContainText('Hecho');
  await expect(q1).toContainText('¿Te has equivocado?');
  await shot(k, 'tablet-guardado-en-tablet');
  // I1: un dato mal tecleado (33 °C) se puede descartar en los 2 minutos siguientes: no ha llegado al servidor.
  await k.getByRole('button', { name: 'Siguiente equipo' }).click();
  await k.getByRole('button', { name: /Cámara de verduras/ }).click();
  await keypad(k, '33');
  await k.getByRole('button', { name: 'Siguiente', exact: true }).click();
  await k.getByRole('button', { name: 'Puerta cerrada y revisada' }).click();
  await k.getByRole('button', { name: 'Guardar con esta acción' }).click();
  await k.getByRole('button', { name: 'Ver los registros sin enviar' }).click();
  const wrong = k.getByTestId('offline-item').filter({ hasText: '33 °C' });
  await wrong.getByRole('button', { name: 'Descartar' }).click();
  await k.getByRole('dialog').getByRole('button', { name: 'Descartar' }).click();
  await expect(wrong).toContainText(/Descartado por Luis Pérez a las \d\d:\d\d: no se ha enviado/);
  await shot(k, 'tablet-descartado');
  await home(k);

  // 2) Ana con un PIN INCORRECTO: sin conexión no se puede comprobar (se avisa antes); lo hará el servidor.
  await kioskTemp(k, /Ana Martín/, /Cámara de verduras/, '4', '9999', true);
  await expect(k.getByTestId('kiosk-queued')).toContainText('lo comprobará el servidor');
  await expect(k.getByTestId('kiosk-signing-as')).toContainText('Registrando como Ana Martín (PIN sin comprobar)');
  await home(k);

  // 3) Enfriamiento iniciado y 4) cerrado sin conexión (el cierre enlaza con la clave local del inicio).
  await k.getByRole('button', { name: 'Enfriamiento', exact: true }).click();
  await k.getByRole('button', { name: /Luis Pérez/ }).click();
  const nueva = k.getByText('Empezar un enfriamiento nuevo');
  await expect(k.getByLabel('Producto', { exact: true }).or(nueva)).toBeVisible();
  if (await nueva.isVisible()) await nueva.click();
  await k.getByLabel('Producto', { exact: true }).fill('Caldo sin conexión');
  await keypad(k, '70');
  await k.getByRole('button', { name: 'Empezar el enfriamiento' }).click();
  await expect(k.getByTestId('kiosk-queued')).toContainText('Caldo sin conexión');
  await home(k);
  const tile = k.getByTestId('kiosk-coolings').getByRole('button', { name: /Terminar: Caldo sin conexión/ });
  await expect(tile).toContainText('inicio pendiente de enviar');
  await tile.click();
  const who = k.getByRole('heading', { name: '¿Quién eres?' });
  if (await who.isVisible().catch(() => false)) await k.getByRole('button', { name: /Luis Pérez/ }).click();
  await keypad(k, '6');
  await k.getByRole('button', { name: 'Terminar el enfriamiento' }).click();
  await expect(k.getByTestId('kiosk-queued')).toContainText('Fin del enfriamiento');
  await home(k);
  await expect(k.getByTestId('kiosk-coolings').getByText('Caldo sin conexión')).toHaveCount(0);
  expect(await deviceRows(deviceId)).toHaveLength(0);

  // Recargar SIN conexión: la tablet abre (service worker) con los datos guardados y la cola intacta.
  await k.reload();
  await expect(k.getByTestId('offline-pending')).toContainText('4 sin enviar');
  await expect(k.getByTestId('kiosk-offline')).toContainText('Datos de las');
  await shot(k, 'tablet-sin-conexion-inicio');
  await k.getByTestId('offline-pending').click();
  await expect(k.getByTestId('offline-item')).toHaveCount(5); // 4 en cola + 1 descartado
  await expect(k.getByTestId('offline-list')).toContainText('En cola');
  await shot(k, 'tablet-pendientes');
  // Corregir y salir necesitan conexión.
  await home(k);
  await expect(k.getByRole('button', { name: 'Salir del modo cocina' })).toBeDisabled();

  // Vuelve la conexión: se envía sola, en orden y una sola vez.
  await tablet.setOffline(false);
  await expect(k.getByTestId('offline-pending')).toHaveCount(0, { timeout: 30_000 });
  // I2: el aviso (que se queda arriba hasta cerrarlo) dice cuántos llegaron sin firma y de quién decían ser.
  await expect(k.getByTestId('kiosk-sync-notice')).toContainText(/Enviados 4 registros anotados sin conexión · 1 llegó SIN FIRMA .*decía ser Ana Martín.*avisa a un encargado/);
  await shot(k, 'tablet-aviso-envio');
  const rows = await deviceRows(deviceId);
  expect(rows.map((r) => r.type)).toEqual(['temperatura', 'temperatura', 'enfriamiento', 'enfriamiento']);
  for (const r of rows) {
    expect(r.offline).toBe(true);
    expect(r.offline_status).toBe('ok');
    expect(r.observed_at!.getTime()).toBe(r.effective_at.getTime());
    expect(r.effective_at.getTime()).toBeLessThan(r.created_at.getTime());
  }
  expect(rows[1]).toMatchObject({ staff_id: null, unverified_signature: 'invalid_pin' });
  expect(rows[0]!.staff_id).not.toBeNull();
  expect(rows[3]!.related_record_id).toBe(rows[2]!.id);
  expect(rows[3]!.data).toMatchObject({ phase: 'fin', startRecordId: rows[2]!.id });
  // Otra vuelta de la cola no duplica nada.
  await tablet.setOffline(true);
  await tablet.setOffline(false);
  await k.waitForTimeout(1500);
  expect(await deviceRows(deviceId)).toHaveLength(4);

  // En la web: alerta «firma sin verificar» en Hoy y el registro marcado como anotado sin conexión.
  await page.goto(`${base}/hoy`);
  // H6 / I3: UNA alerta con la lista; cada registro dice qué es y a quién eligió la tablet (sin verificar).
  const group = page.getByTestId('alert-unverified');
  await expect(group).toContainText('firma sin verificar');
  const alert = group.getByRole('link', { name: /Cámara de verduras.*: 4 °C a las .* · decía ser Ana Martín \(PIN incorrecto\)/ });
  await expect(alert).toBeVisible();
  await shot(page, 'web-hoy-firma-sin-verificar');
  await alert.click();
  await expect(page.getByTestId('record-unverified')).toContainText('En la tablet se eligió a Ana Martín (sin verificar)');
  await expect(page.getByTestId('record-signature')).toHaveText('Firma no verificada al enviar');
  await expect(page.getByTestId('record-offline')).toContainText(/Anotado sin conexión a las \d\d:\d\d del .* · recibido a las \d\d:\d\d/);
  await shot(page, 'web-detalle-sin-firma');
  await tablet.close();
});

test('tablet con reloj desajustado y anotación de hace más de 24 h: llegan marcados (y el de más de 24 h cuenta el día en que llega)', async ({ page, browser }) => {
  test.setTimeout(120_000);
  const { id } = await demoOrg(page);
  // Reloj de la tablet 40 min atrasado.
  const skewed = await openTablet(page, browser, id, `Tablet reloj atrasado ${Date.now()}`, { clock: new Date(Date.now() - 40 * 60_000) });
  await skewed.tablet.setOffline(true);
  await kioskTemp(skewed.k, /Luis Pérez/, /Cámara de verduras/, '3');
  await expect(skewed.k.getByTestId('kiosk-queued')).toBeVisible();
  await skewed.tablet.setOffline(false);
  await expect(skewed.k.getByTestId('offline-pending')).toHaveCount(0, { timeout: 30_000 });
  const [s] = await deviceRows(skewed.deviceId);
  expect(s).toMatchObject({ offline: true, offline_status: 'ok' });
  expect(s!.clock_skew_seconds!).toBeGreaterThan(38 * 60);
  // Corregido el desfase: la hora observada es la real (no la del reloj atrasado).
  expect(Math.abs(s!.observed_at!.getTime() - s!.created_at.getTime())).toBeLessThan(5 * 60_000);
  await skewed.tablet.close();

  // Anotación de hace 26 h: la tablet estaba sin conexión con el reloj de entonces y lo envía hoy.
  const late = await openTablet(page, browser, id, `Tablet fuera de plazo ${Date.now()}`, { clock: new Date(Date.now() - 26 * 3_600_000) });
  await late.tablet.setOffline(true);
  await kioskTemp(late.k, /Luis Pérez/, /Cámara de verduras/, '2');
  await expect(late.k.getByTestId('kiosk-queued')).toBeVisible();
  await late.k.clock.setSystemTime(new Date());
  await late.tablet.setOffline(false);
  await expect(late.k.getByTestId('offline-pending')).toHaveCount(0, { timeout: 30_000 });
  const [l] = await deviceRows(late.deviceId);
  expect(l).toMatchObject({ offline: true, offline_status: 'late', observed_at: null });
  expect(l!.effective_at.getTime()).toBe(l!.created_at.getTime());
  await late.tablet.close();

  // Historial y PDF: «fuera de plazo» y «reloj desajustado», y el recuento del resumen.
  const { base } = await demoOrg(page);
  await page.goto(`${base}/historial/${l!.id}`);
  await expect(page.getByTestId('record-offline')).toContainText(/hace más de 2[56] h \(fuera de plazo\); el dispositivo indicaba las/);
  await shot(page, 'web-detalle-fuera-de-plazo');
  await page.goto(`${base}/historial/${s!.id}`);
  await expect(page.getByTestId('record-offline')).toContainText(/reloj del dispositivo desajustado \(4\d min atrasado\)/);
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Madrid' });
  const from = new Date(Date.now() - 6 * 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Madrid' });
  const pdf = await page.request.get(`/api/orgs/${id}/reports/pdf?from=${from}&to=${today}&types=temperatura,enfriamiento`);
  expect(pdf.status()).toBe(200);
  const text = pdfText(await pdf.body(), path.join(RUNTIME, `11-pdf-${SCHEME}`));
  expect(text).toMatch(/Registros anotados sin conexión \(enviados después desde el dispositivo\) \d+ \(/);
  expect(text).toMatch(/Anotado sin conexión hace más de 2[56] h \(fuera de plazo\)/);
  expect(text).toMatch(/reloj del dispositivo desajustado/);
  expect(text).toMatch(/Firma no verificada al enviar \(PIN incorrecto\); persona indicada en la tablet, sin verificar: Ana Martín/);
  const csv = await page.request.get(`/api/orgs/${id}/reports/csv?from=${from}&to=${today}`);
  expect(await csv.text()).toContain('"anotado_sin_conexion"');
});

test('web sin conexión: anotar, recargar sin conexión, secciones que necesitan conexión, y envío al volver', async ({ page, context }) => {
  test.setTimeout(120_000);
  const { base, id } = await demoOrg(page);
  const eq = ((await (await page.request.get(`/api/orgs/${id}/equipment?limit=200`)).json()) as { items: { id: string; name: string }[] }).items.find((e) => e.name.includes('Cámara de verduras'))!;
  // Con conexión se abren Hoy y Registrar (quedan los datos guardados para trabajar sin conexión).
  await page.goto(`${base}/registrar/temperatura?equipo=${eq.id}`);
  await expect(page.getByLabel('Temperatura (°C)')).toBeVisible();
  await page.goto(`${base}/registrar/incidencia`);
  await expect(page.getByLabel('¿Qué ha pasado?')).toBeVisible();
  await page.goto(`${base}/hoy`);
  await swReady(page);
  const before = Number((await ownerSql("SELECT count(*) AS n FROM records r JOIN users u ON u.id = r.user_id WHERE u.email = $1 AND r.offline", [DEMO.email])).rows[0].n);

  await context.setOffline(true);
  await page.goto(`${base}/registrar/temperatura?equipo=${eq.id}`);
  await expect(page.getByTestId('offline-banner')).toContainText('se guardan en este dispositivo');
  await page.getByLabel('Temperatura (°C)').fill('3');
  await page.getByRole('button', { name: /Guardar/ }).click();
  const queued = page.getByTestId('record-queued');
  await expect(queued).toContainText('Guardado en este dispositivo');
  await expect(queued).toContainText('Se enviará al volver la conexión');
  await shot(page, 'web-guardado-en-dispositivo');
  await page.goto(`${base}/registrar/incidencia`);
  await page.getByLabel('¿Qué ha pasado?').fill('Sin wifi en el sótano (e2e)');
  await page.getByRole('button', { name: /Guardar/ }).click();
  await expect(page.getByTestId('record-queued')).toBeVisible();

  // Recarga sin conexión: la app abre con los datos guardados y la cola intacta.
  await page.goto(`${base}/hoy`);
  await page.reload();
  await expect(page.getByTestId('queued-notice')).toContainText('Aquí cuentan como hechos, pendientes de enviar');
  await expect(page.getByTestId('offline-pending').first()).toContainText('2 sin enviar');
  // M2: también en la primera carga sin conexión se dice de cuándo son los datos.
  await expect(page.getByTestId('offline-banner')).toContainText(/Datos de las \d\d:\d\d/);
  await shot(page, 'web-hoy-sin-conexion');
  // Correcciones, verificación, ajustes y facturación: deshabilitados con UN mensaje claro (M3), sin «Cargando…».
  await page.goto(`${base}/historial`);
  await expect(page.getByText('Esta sección necesita conexión')).toBeVisible();
  await expect(page.getByText(/Cargando|Sin conexión con el servidor/)).toHaveCount(0);
  await shot(page, 'web-historial-sin-conexion');
  await page.goto(`${base}/ajustes/equipos`);
  await expect(page.getByText('Esta sección necesita conexión')).toBeVisible();
  // I4: «Cerrar sesión» desactivado, con la razón al lado.
  await expect(page.getByTestId('logout-offline-reason').first()).toHaveText('Cerrar sesión necesita conexión.');
  await page.goto(`${base}/pendientes`);
  await expect(page.getByTestId('offline-item')).toHaveCount(2);
  await shot(page, 'web-pendientes');

  await context.setOffline(false);
  await expect(page.getByTestId('offline-pending')).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByTestId('offline-list')).toContainText('Enviado');
  const after = (await ownerSql("SELECT r.type, r.offline_status, r.observed_at, r.created_at, r.data FROM records r JOIN users u ON u.id = r.user_id WHERE u.email = $1 AND r.offline ORDER BY r.seq", [DEMO.email])).rows as { type: string; offline_status: string; data: Record<string, unknown> }[];
  expect(after.length - before).toBe(2);
  expect(after.slice(-2).map((r) => r.type)).toEqual(['temperatura', 'incidencia']);
  expect(after.at(-1)!.data).toMatchObject({ description: 'Sin wifi en el sótano (e2e)' });
  expect(after.slice(-2).every((r) => r.offline_status === 'ok')).toBe(true);
});

test('web: sesión caducada con registros en la cola → esperan al siguiente inicio de sesión del mismo usuario', async ({ browser }) => {
  test.setTimeout(120_000);
  const ctx: BrowserContext = await browser.newContext({ locale: 'es-ES', timezoneId: 'Europe/Madrid', storageState: { cookies: [], origins: [] } });
  const page = await ctx.newPage();
  // Tras la suite completa, el límite de logins por cuenta e IP puede estar agotado (otras pruebas entran mucho).
  await ownerSql("DELETE FROM rate_limits WHERE key LIKE 'login:%'");
  await login(page);
  const { base, id } = await demoOrg(page);
  const eq = ((await (await page.request.get(`/api/orgs/${id}/equipment?limit=200`)).json()) as { items: { id: string; name: string }[] }).items.find((e) => e.name.includes('Cámara de verduras'))!;
  await page.goto(`${base}/registrar/temperatura?equipo=${eq.id}`);
  await expect(page.getByLabel('Temperatura (°C)')).toBeVisible();
  await swReady(page);
  await ctx.setOffline(true);
  await page.getByLabel('Temperatura (°C)').fill('2,5');
  await page.getByRole('button', { name: /Guardar/ }).click();
  await expect(page.getByTestId('record-queued')).toBeVisible();
  const marker = async () => Number((await ownerSql("SELECT count(*) AS n FROM records WHERE organization_id = $1 AND offline AND data->>'value' = '2.5' AND user_id IS NOT NULL", [id])).rows[0].n);
  const before = await marker();
  // La sesión caduca mientras no hay conexión.
  await ownerSql("UPDATE sessions SET expires_at = now() - interval '1 second' WHERE id = (SELECT s.id FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = $1 ORDER BY s.created_at DESC LIMIT 1)", [DEMO.email]);
  await ctx.setOffline(false);
  await expect(page).toHaveURL(/\/entrar\?.*caducada=1/, { timeout: 30_000 });
  expect(await marker()).toBe(before);
  // Vuelve a entrar el MISMO usuario: la cola se envía entonces (una vez).
  await ownerSql("DELETE FROM rate_limits WHERE key LIKE 'login:%'");
  await page.getByLabel('Email').fill(DEMO.email);
  await page.getByLabel('Contraseña', { exact: true }).fill(DEMO.password);
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect(page).toHaveURL(/\/locales\//);
  await expect.poll(marker, { timeout: 30_000 }).toBe(before + 1);
  await page.waitForTimeout(1500);
  expect(await marker()).toBe(before + 1);
  await ctx.close();
});

test('capturas: tablet y web sin conexión en otros tamaños', async ({ page, browser }) => {
  test.setTimeout(120_000);
  const { base, id } = await demoOrg(page);
  // Tablet en vertical, con un registro en la cola.
  const t = await openTablet(page, browser, id, `Tablet vertical ${Date.now()}`, { viewport: { width: 768, height: 1024 } });
  await t.tablet.setOffline(true);
  await kioskTemp(t.k, /Luis Pérez/, /Cámara de verduras/, '3');
  await expect(t.k.getByTestId('kiosk-queued')).toBeVisible();
  await shot(t.k, 'tablet-vertical-guardado');
  await home(t.k);
  await shot(t.k, 'tablet-vertical-inicio');
  await t.tablet.setOffline(false);
  await expect(t.k.getByTestId('offline-pending')).toHaveCount(0, { timeout: 30_000 });
  await t.tablet.close();
  // Móvil y escritorio: Hoy sin conexión con un pendiente.
  for (const vp of [
    { name: 'movil', width: 390, height: 844 },
    { name: 'escritorio', width: 1440, height: 900 },
  ]) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, locale: 'es-ES', timezoneId: 'Europe/Madrid', colorScheme: SCHEME, storageState: STATE });
    const p = await ctx.newPage();
    await p.goto(`${base}/registrar/plagas`);
    await expect(p.getByText('Sin indicios', { exact: true })).toBeVisible();
    await p.goto(`${base}/hoy`);
    await expect(p.getByRole('heading', { level: 1 })).toBeVisible();
    await swReady(p);
    await ctx.setOffline(true);
    await p.goto(`${base}/registrar/plagas`);
    await p.getByText('Sin indicios', { exact: true }).click();
    await p.getByRole('button', { name: /Guardar/ }).click();
    await expect(p.getByTestId('record-queued')).toBeVisible();
    await p.waitForTimeout(600); // fin de la animación de entrada
    await shot(p, `${vp.name}-guardado`);
    await p.goto(`${base}/hoy`);
    await expect(p.getByTestId('queued-notice')).toBeVisible();
    await shot(p, `${vp.name}-hoy`);
    await ctx.setOffline(false);
    await expect(p.getByTestId('offline-pending')).toHaveCount(0, { timeout: 30_000 });
    await ctx.close();
  }
});

test('H1: navegador compartido, dos pestañas: los pendientes de A no se envían con la sesión de B; llegan cuando vuelve A', async ({ browser }) => {
  test.setTimeout(150_000);
  await ownerSql("DELETE FROM rate_limits WHERE key LIKE 'login:%'");
  const ctx: BrowserContext = await browser.newContext({ locale: 'es-ES', timezoneId: 'Europe/Madrid', colorScheme: SCHEME, storageState: { cookies: [], origins: [] } });
  const p1 = await ctx.newPage();
  await login(p1);
  const { base, id } = await demoOrg(p1);
  // B: encargada del mismo local.
  const bEmail = `bea-${Date.now()}@example.com`;
  await createVerifiedAccount(p1, bEmail, 'Otra-Clave-Larga-2026', 'Bea Empleada');
  await ownerSql("INSERT INTO memberships (organization_id, user_id, role) SELECT $1, id, 'manager' FROM users WHERE email = $2", [id, bEmail]);
  const eq = ((await (await p1.request.get(`/api/orgs/${id}/equipment?limit=200`)).json()) as { items: { id: string; name: string }[] }).items.find((e) => e.name.includes('Cámara de verduras'))!;
  await p1.goto(`${base}/registrar/temperatura?equipo=${eq.id}`);
  await expect(p1.getByLabel('Temperatura (°C)')).toBeVisible();
  // Pestaña 1 (A): el alta falla por red y el registro va a la cola de A.
  await p1.route('**/api/orgs/*/records', (r) => r.abort('internetdisconnected'));
  await p1.getByLabel('Temperatura (°C)').fill('3,3');
  await p1.getByRole('button', { name: /Guardar/ }).click();
  await expect(p1.getByTestId('record-queued')).toBeVisible();
  const t0 = new Date();
  const created = async () => Number((await ownerSql("SELECT count(*) AS n FROM records WHERE organization_id = $1 AND data->>'value' = '3.3' AND created_at > $2", [id, t0])).rows[0].n);
  // Cerrar sesión con pendientes: aviso propio (no el del navegador); se cancela.
  await p1.getByRole('button', { name: 'Cerrar sesión' }).first().click();
  await expect(p1.getByTestId('logout-pending-dialog')).toContainText('1 registro anotado sin conexión');
  await shot(p1, 'web-cerrar-sesion-con-pendientes');
  await p1.getByRole('dialog').getByRole('button', { name: 'Cancelar' }).click();
  await p1.route('**/api/**', (r) => r.abort('internetdisconnected'));
  // Pestaña 2, como en la evaluación: sin abrir el panel, A sale y entra B (misma cookie para las dos pestañas).
  const p2 = await ctx.newPage();
  await p2.goto('/robots.txt');
  expect(await p2.evaluate(async () => (await fetch('/api/auth/logout', { method: 'POST', headers: { 'X-Requested-With': 'XMLHttpRequest' } })).status)).toBe(204);
  await p2.goto('/entrar');
  await expect(p2.getByTestId('login-device-pending')).toBeVisible();
  await shot(p2, 'web-entrar-con-pendientes');
  await p2.getByLabel('Email').fill(bEmail);
  await p2.getByLabel('Contraseña', { exact: true }).fill('Otra-Clave-Larga-2026');
  await p2.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect(p2).toHaveURL(/\/locales\//);
  // Vuelve la red en la pestaña 1: ni el reintento automático (30 s) ni «Enviar ahora» lo envían con B.
  await p1.unrouteAll();
  await p1.waitForTimeout(33_000);
  expect(await created()).toBe(0);
  // B no ve los pendientes de A: solo un aviso neutro.
  await p2.goto(`${base}/pendientes`);
  await expect(p2.getByTestId('offline-other-accounts')).toContainText('1 registro pendiente de otra cuenta');
  await expect(p2.getByTestId('offline-list')).not.toContainText('3,3');
  await shot(p2, 'web-pendientes-otra-cuenta');
  // Backstop del servidor: aunque una pestaña antigua lo intentara, la cabecera de dueño lo impide.
  const forced = await p2.request.post(`/api/orgs/${id}/records`, {
    data: { type: 'temperatura', data: { equipmentId: eq.id, value: 3.3 }, offline: true, clientRecordedAt: new Date().toISOString(), clientSentAt: new Date().toISOString() },
    headers: { ...apiHeaders(p2), 'X-Queue-Owner': (await ownerSql('SELECT id FROM users WHERE email = $1', [DEMO.email])).rows[0].id as string },
  });
  expect(forced.status()).toBe(409);
  expect(((await forced.json()) as { error: { code: string } }).error.code).toBe('QUEUE_OWNER_MISMATCH');
  // B sale y vuelve A: se envía, una vez y a nombre de A.
  await p2.getByRole('button', { name: 'Cerrar sesión' }).first().click();
  await expect(p2).toHaveURL(/\/entrar/);
  await p2.getByLabel('Email').fill(DEMO.email);
  await p2.getByLabel('Contraseña', { exact: true }).fill(DEMO.password);
  await p2.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect.poll(created, { timeout: 40_000 }).toBe(1);
  const row = (await ownerSql("SELECT u.email FROM records r JOIN users u ON u.id = r.user_id WHERE r.organization_id = $1 AND r.data->>'value' = '3.3' AND r.created_at > $2", [id, t0])).rows[0];
  expect(row.email).toBe(DEMO.email);
  await p1.waitForTimeout(1500);
  expect(await created()).toBe(1);
  await ctx.close();
});

test('H4: sin almacenamiento en el dispositivo no se promete el guardado; M4: servidor caído distinto de «sin red»', async ({ browser, page }) => {
  test.setTimeout(120_000);
  const { base, id } = await demoOrg(page);
  // H4: IndexedDB bloqueado (p. ej. «no permitir que los sitios guarden datos»).
  const ctx = await browser.newContext({ locale: 'es-ES', timezoneId: 'Europe/Madrid', colorScheme: SCHEME, storageState: STATE });
  await ctx.addInitScript(() => {
    Object.defineProperty(window, 'indexedDB', { configurable: true, get() { throw new DOMException('Bloqueado', 'SecurityError'); } });
  });
  const p = await ctx.newPage();
  const eq = ((await (await p.request.get(`/api/orgs/${id}/equipment?limit=200`)).json()) as { items: { id: string; name: string }[] }).items.find((e) => e.name.includes('Cámara de verduras'))!;
  await p.goto(`${base}/registrar/temperatura?equipo=${eq.id}`);
  await expect(p.getByLabel('Temperatura (°C)')).toBeVisible();
  await p.route('**/api/**', (r) => r.abort('internetdisconnected'));
  await p.getByLabel('Temperatura (°C)').fill('3,6');
  await p.getByRole('button', { name: /Guardar/ }).click();
  await expect(p.getByTestId('record-queued')).toContainText('Pendiente de enviar');
  await expect(p.getByTestId('record-not-persistent')).toContainText('no cierres ni recargues esta página');
  await expect(p.getByTestId('offline-pending').first()).toContainText('solo en esta página');
  await shot(p, 'web-sin-almacenamiento');
  await p.unroute('**/api/**');
  await ctx.close();

  // M4: la tablet con el servidor devolviendo 500: «el servidor no responde; se reintentará».
  const t = await openTablet(page, browser, id, `Tablet 500 ${Date.now()}`);
  await t.tablet.setOffline(true);
  await kioskTemp(t.k, /Luis Pérez/, /Cámara de verduras/, '3');
  await home(t.k);
  await t.k.route('**/api/kiosk/records', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'Error interno' } }) }));
  await t.tablet.setOffline(false);
  await expect(t.k.getByTestId('kiosk-sync-notice')).toContainText('El servidor no responde');
  await expect(t.k.getByTestId('offline-pending')).toContainText('servidor sin respuesta');
  await shot(t.k, 'tablet-servidor-500');
  await t.tablet.close();
});

test('N1: un alta con conexión cuya respuesta se perdió no se puede descartar (llegó al servidor); lo guardado sin conexión sí', async ({ browser, page }) => {
  test.setTimeout(120_000);
  const { id } = await demoOrg(page);
  const t = await openTablet(page, browser, id, `Tablet N1 ${Date.now()}`);
  const k = t.k;
  // La petición llega al servidor, pero la respuesta se pierde y la tablet se queda sin red.
  await k.route('**/api/kiosk/records', async (r) => {
    if (r.request().method() !== 'POST') return r.continue();
    await r.fetch();
    await t.tablet.setOffline(true);
    await r.abort('internetdisconnected');
  });
  await kioskTemp(k, /Luis Pérez/, /Cámara de verduras/, '2,9');
  await expect(k.getByTestId('kiosk-queued')).toBeVisible({ timeout: 20_000 });
  // En la base ya está el registro (la clave coincide con la de la cola).
  await expect.poll(async () => (await deviceRows(t.deviceId)).length).toBe(1);
  await k.getByRole('button', { name: /registros sin enviar/i }).first().click();
  await expect(k.getByTestId('queue-maybe-delivered')).toContainText('Puede que ya haya llegado: si está mal, pide a un encargado que lo corrija desde la web.');
  await expect(k.getByRole('button', { name: 'Descartar' })).toHaveCount(0);
  // Al volver la red llega como repetición: sigue habiendo un solo registro.
  await k.unroute('**/api/kiosk/records');
  await t.tablet.setOffline(false);
  await expect(k.getByTestId('offline-list')).toContainText(/Enviado/, { timeout: 30_000 });
  expect(await deviceRows(t.deviceId)).toHaveLength(1);
  // Lo guardado directamente sin conexión (nunca se intentó enviar) sí se puede descartar, con el texto verdadero.
  await home(k);
  await t.tablet.setOffline(true);
  await kioskTemp(k, /Luis Pérez/, /Cámara de verduras/, '3,1');
  await expect(k.getByTestId('kiosk-queued')).toBeVisible({ timeout: 20_000 });
  await k.getByRole('button', { name: /registros sin enviar/i }).first().click();
  await k.getByRole('button', { name: 'Descartar' }).first().click();
  await expect(k.getByRole('dialog')).toContainText('Este registro no ha salido de la tablet');
  await t.tablet.close();
});
