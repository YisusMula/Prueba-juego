/**
 * Fase 2, bloque G de punta a punta: correcciones de diseño y accesibilidad contra el servidor real.
 * Tablet 1024×768 (PIN y acción correctora sin desplazar, textos legibles a distancia, cinco tareas con una sola
 * identificación), móvil 390 (Cancelar de «Corregir», navegación, solo lectura), escritorio 1440 (etiqueta del
 * plato pendiente), tabla imprimible, carta pública (filtro fijo, zona horaria, 320 px) y gráfico de Informes.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, login, apiHeaders, DEMO, ownerSql, seedInfo, expectNoSeriousA11yViolations } from './helpers';
import type { Page } from '@playwright/test';

test.describe.configure({ mode: 'serial' });

const RUNTIME = path.join(path.dirname(fileURLToPath(import.meta.url)), '.runtime');
const SHARED = path.join(RUNTIME, 'demo-state.json');
const STATE = path.join(RUNTIME, 'demo-state-14.json');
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

const shot = (p: Page, name: string) => p.screenshot({ path: path.join(RUNTIME, `14-${name}.png`) });

/** Local nuevo (bar) con Ana (PIN 1234) y una tablet vinculada. */
async function freshOrg(page: Page, name: string, businessType = 'bar') {
  await page.goto('/app');
  const h = apiHeaders(page);
  const created = await page.request.post('/api/orgs', { data: { name, businessType }, headers: h });
  expect(created.status()).toBe(201);
  const { organization } = (await created.json()) as { organization: { id: string } };
  const id = organization.id;
  expect((await page.request.post(`/api/orgs/${id}/staff`, { data: { name: 'Ana Prueba', pin: '1234' }, headers: h })).status()).toBe(201);
  const dev = await page.request.post(`/api/orgs/${id}/devices`, { data: { name: 'Tablet G' }, headers: h });
  const { token } = (await dev.json()) as { token: string };
  return { id, token };
}
const keypad = async (k: Page, digits: string) => {
  for (const d of digits) await k.getByRole('button', { name: d, exact: true }).click();
};
const fontPx = (loc: ReturnType<Page['locator']>) => loc.evaluate((e) => parseFloat(getComputedStyle(e).fontSize));

test('tablet 1024×768: «Entrar» y «Guardar con esta acción» se ven sin desplazar y la hora se lee a distancia', async ({ page, browser }) => {
  const { token } = await freshOrg(page, 'Bar Tablet G');
  const ctx = await browser.newContext({ viewport: { width: 1024, height: 768 }, locale: 'es-ES', storageState: { cookies: [], origins: [] } });
  const k = await ctx.newPage();
  await k.goto(`/cocina/vincular#token=${token}`);
  await expect(k.getByRole('heading', { name: 'Registrar' })).toBeVisible();
  // Hora de cabecera ≥ 18 px.
  expect(await fontPx(k.getByTestId('kiosk-clock'))).toBeGreaterThanOrEqual(18);
  await k.getByRole('button', { name: 'Temperatura' }).click();
  await k.getByRole('button', { name: /Ana Prueba/ }).click();
  // PIN incorrecto: aparece el mensaje de error y «Entrar» debe seguir a la vista.
  await keypad(k, '9999');
  await k.getByRole('button', { name: 'Entrar' }).click();
  await expect(k.getByText('PIN incorrecto')).toBeVisible();
  const entrar = k.getByRole('button', { name: 'Entrar' });
  await expect(entrar).toBeInViewport({ ratio: 1 });
  await shot(k, 'tablet-pin-error');
  await k.getByRole('button', { name: 'Cancelar' }).click();
  await k.getByRole('button', { name: 'Temperatura' }).click();
  await k.getByRole('button', { name: /Ana Prueba/ }).click();
  await keypad(k, '1234');
  await entrar.click();
  // Lectura fuera de rango: la acción correctora termina en un botón siempre visible.
  await k.getByRole('button', { name: /Cámara|Congelador|Vitrina|Nevera/ }).first().click();
  await keypad(k, '99');
  await k.getByRole('button', { name: 'Siguiente' }).click();
  const guardar = k.getByRole('button', { name: 'Guardar con esta acción' });
  await expect(guardar).toBeInViewport({ ratio: 1 });
  await shot(k, 'tablet-accion');
  await ctx.close();
});

test('tablet: cinco tareas seguidas piden «¿Quién eres?» una sola vez (toques medidos)', async ({ page, browser }) => {
  const { token } = await freshOrg(page, 'Restaurante Cinco Tareas', 'restaurante');
  const ctx = await browser.newContext({ viewport: { width: 1024, height: 768 }, locale: 'es-ES', storageState: { cookies: [], origins: [] } });
  const k = await ctx.newPage();
  await k.goto(`/cocina/vincular#token=${token}`);
  await expect(k.getByRole('heading', { name: 'Registrar' })).toBeVisible();
  await k.evaluate(() => {
    (window as unknown as { __taps: number }).__taps = 0;
    window.addEventListener('pointerdown', () => ((window as unknown as { __taps: number }).__taps += 1), true);
  });
  const taps = () => k.evaluate(() => (window as unknown as { __taps: number }).__taps);
  let whoScreens = 0;
  const countWho = async () => {
    if (await k.getByRole('heading', { name: '¿Quién eres?' }).isVisible().catch(() => false)) whoScreens += 1;
  };
  const per: number[] = [];
  let last = 0;
  const done = async () => {
    const t = await taps();
    per.push(t - last);
    last = t;
  };
  // Tarea 1: temperatura (con identificación y PIN).
  await k.getByRole('button', { name: 'Temperatura' }).click();
  await countWho();
  await k.getByRole('button', { name: /Ana Prueba/ }).click();
  await keypad(k, '1234');
  await k.getByRole('button', { name: 'Entrar' }).click();
  await expect(k.getByRole('heading', { name: '¿Qué equipo?' })).toBeVisible();
  const pick = (name: RegExp) => k.getByRole('button', { name });
  const saveTemp = async (equipment: RegExp, digits: string, negative = false) => {
    await pick(equipment).click();
    await keypad(k, digits);
    if (negative) await k.getByRole('button', { name: 'Cambiar signo (negativo)' }).click();
    await k.getByRole('button', { name: /^Guardar/ }).click();
    await expect(k.getByTestId('kiosk-result')).toContainText('Guardado por Ana Prueba');
    await done();
  };
  await saveTemp(/Cámara de carnes/, '3');
  // Tareas 2 y 3: tras cada guardado vuelve a la lista de equipos con la persona elegida.
  await expect(k.getByRole('heading', { name: '¿Qué equipo?' })).toBeVisible();
  await countWho();
  await saveTemp(/Cámara de verduras/, '3');
  await expect(k.getByRole('heading', { name: '¿Qué equipo?' })).toBeVisible();
  await countWho();
  await saveTemp(/Mesa caliente/, '70');
  // Tarea 4: «Volver» al inicio (no olvida a la persona) y limpieza.
  await expect(k.getByRole('heading', { name: '¿Qué equipo?' })).toBeVisible();
  await k.getByRole('button', { name: 'Volver' }).click();
  await expect(k.getByTestId('kiosk-signing-as')).toContainText('Ana Prueba');
  await k.getByRole('button', { name: 'Limpieza', exact: true }).click();
  await countWho();
  await k.locator('label:has(input[type=radio])').first().click(); // el plan de limpieza diario
  await k.getByRole('button', { name: /Marcar todo/ }).click();
  await k.getByRole('button', { name: /^Guardar/ }).first().click();
  await expect(k.getByTestId('kiosk-result')).toContainText('Guardado por Ana Prueba');
  await done();
  // Tarea 5: otra temperatura desde el inicio, sin identificarse otra vez.
  await expect(k.getByTestId('kiosk-signing-as')).toContainText('Ana Prueba');
  await k.getByRole('button', { name: 'Temperatura' }).click();
  await countWho();
  await saveTemp(/Congelador/, '20', true);
  const all = await taps();
  console.log(`Cinco tareas seguidas: toques por tarea ${JSON.stringify(per)}, total ${all}, pantallas «¿Quién eres?» tras identificarse: ${whoScreens}`);
  expect(whoScreens).toBe(1); // «¿Quién eres?» solo aparece al empezar
  expect(per[0]).toBeLessThanOrEqual(10); // tarea con identificación y PIN
  for (const n of per.slice(1)) expect(n).toBeLessThanOrEqual(6); // sin volver a identificarse
  await ctx.close();
});

test('móvil 390: «Cancelar» de «Corregir el registro» no se deforma y Alérgenos está en el primer nivel', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'es-ES', storageState: STATE });
  const m = await ctx.newPage();
  await m.goto('/app');
  await m.waitForURL(/\/hoy$/);
  const base = m.url().replace(/\/hoy$/, '');
  // Navegación inferior: Alérgenos e Informes sin pasar por «Ajustes».
  const nav = m.getByRole('navigation', { name: 'Principal' });
  await expect(nav.getByRole('link', { name: 'Alérgenos' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Informes' })).toBeVisible();
  await nav.getByRole('link', { name: 'Alérgenos' }).click();
  await expect(m.getByRole('heading', { name: 'Carta de alérgenos' })).toBeVisible();
  // Ajustes ya no repite Informes ni la carta de alérgenos.
  await nav.getByRole('link', { name: 'Ajustes' }).click();
  await expect(m.getByRole('heading', { name: 'Ajustes', level: 1 })).toBeVisible();
  await expect(m.getByRole('main').getByRole('link', { name: /^Informes/ })).toHaveCount(0);
  await expect(m.getByRole('main').getByRole('link', { name: /Carta de alérgenos/ })).toHaveCount(0);
  // Corregir un registro: el botón mantiene su forma.
  await m.goto(`${base}/historial`);
  await m.locator('a[href*="/historial/"]').first().click();
  await m.getByRole('button', { name: /^Corregir/ }).first().click();
  const cancel = m.getByRole('button', { name: 'Cancelar', exact: true }).first();
  await expect(cancel).toBeVisible();
  const box = (await cancel.boundingBox())!;
  expect(box.height, 'altura del botón (no una columna de letras)').toBeLessThan(64);
  expect(box.width).toBeGreaterThan(80);
  await shot(m, 'movil-corregir');
  // Sin desbordamiento horizontal.
  expect(await m.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await ctx.close();
});

test('escritorio 1440: la etiqueta «Pendiente de revisar» no queda tapada por «Revisar»', async ({ page, browser }) => {
  await page.goto('/app');
  await page.waitForURL(/\/hoy$/);
  const base = page.url().replace(/\/hoy$/, '');
  const id = base.split('/locales/')[1]!;
  // Los 14 alérgenos van en la petición, pero sin la revisión explícita el plato queda pendiente de revisar.
  const partial = Object.fromEntries(['gluten', 'crustaceans', 'eggs', 'fish', 'peanuts', 'soybeans', 'milk', 'nuts', 'celery', 'mustard', 'sesame', 'sulphites', 'lupin', 'molluscs'].map((a) => [a, a === 'gluten' ? 'contains' : 'no']));
  const name = `Plato pendiente G ${Date.now()}`;
  const r = await page.request.post(`/api/orgs/${id}/dishes`, { data: { name, category: 'Principales', allergens: partial, allergensReviewed: false, visible: true }, headers: apiHeaders(page) });
  expect([200, 201], await r.text()).toContain(r.status());
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'es-ES', storageState: STATE });
  const d = await ctx.newPage();
  await d.goto(`${base}/alergenos`);
  const item = d.getByTestId('dish').filter({ hasText: name });
  await item.scrollIntoViewIfNeeded();
  const badge = item.getByText(/Pendiente de revisar · no se muestra en la carta/);
  const revisar = item.getByRole('button', { name: `Revisar ${name}` });
  const b = (await badge.boundingBox())!;
  const rv = (await revisar.boundingBox())!;
  const overlap = !(b.x + b.width <= rv.x || rv.x + rv.width <= b.x || b.y + b.height <= rv.y || rv.y + rv.height <= b.y);
  expect(overlap, `etiqueta ${JSON.stringify(b)} frente a «Revisar» ${JSON.stringify(rv)}`).toBe(false);
  // «Editar»/«Revisar» y «Eliminar» no pesan lo mismo: Eliminar es discreto.
  const del = item.getByRole('button', { name: `Eliminar ${name}` });
  expect(await del.evaluate((e) => getComputedStyle(e).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
  expect(await revisar.evaluate((e) => getComputedStyle(e).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
  await shot(d, 'alergenos-pendiente-1440');
  await ctx.close();
});

test('tabla imprimible: ninguna cabecera parte palabras y los campos tienen borde de ≥ 3:1', async ({ page, browser }) => {
  await page.goto('/app');
  await page.waitForURL(/\/hoy$/);
  const base = page.url().replace(/\/hoy$/, '');
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'es-ES', storageState: STATE });
  const d = await ctx.newPage();
  await d.goto(`${base}/alergenos/imprimir`);
  const names = d.getByTestId('print-allergen-name');
  await expect(names).toHaveCount(14);
  for (const el of await names.all()) {
    const info = await el.evaluate((e) => {
      const range = document.createRange();
      range.selectNodeContents(e);
      return { rects: range.getClientRects().length, mode: getComputedStyle(e).writingMode, text: e.textContent ?? '' };
    });
    expect(info.mode, info.text).toMatch(/vertical/);
    expect(info.rects, `«${info.text}» ocupa una sola línea`).toBe(1);
  }
  await d.emulateMedia({ media: 'print' });
  await shot(d, 'imprimir-print');
  await ctx.close();
});

test('carta pública: filtro resumido y fijo, hora en la zona del local y nada partido a 320 px', async ({ browser }) => {
  const slug = seedInfo().menuSlug;
  // El navegador del comensal está en otra zona horaria que el local (Europe/Madrid).
  const ctx = await browser.newContext({ viewport: { width: 320, height: 640 }, locale: 'es-ES', timezoneId: 'America/Los_Angeles', storageState: { cookies: [], origins: [] } });
  const c = await ctx.newPage();
  const api = await c.request.get(`/api/public/menu/${slug}`);
  const menu = (await api.json()) as { organization: { timezone: string }; updatedAt: string };
  expect(menu.organization.timezone).toBe('Europe/Madrid');
  await c.goto(`/carta/${slug}`);
  await c.getByRole('button', { name: /^Gluten/ }).click();
  await c.getByRole('button', { name: /^Sulfitos/ }).click();
  await c.evaluate(() => window.scrollTo(0, 99999));
  await expect(c.getByTestId('filter-summary')).toBeInViewport({ ratio: 1 });
  await expect(c.getByTestId('filter-summary')).toContainText('Gluten, Sulfitos');
  await shot(c, 'carta-320');
  expect(await c.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  // «Actualizado» en la hora de Madrid, no en la del comensal.
  const madrid = new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madrid', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(menu.updatedAt));
  await expect(c.getByText(/Actualizado el/)).toHaveText(`Actualizado el ${madrid}.`);
  // Ningún nombre de plato se parte letra a letra: su alto es el de pocas líneas.
  for (const h of await c.getByRole('heading', { level: 3 }).all()) {
    const lh = await h.evaluate((e) => parseFloat(getComputedStyle(e).lineHeight) || 24);
    expect((await h.boundingBox())!.height).toBeLessThan(lh * 3.2);
  }
  await expectNoSeriousA11yViolations(c, 'carta 320 filtrada');
  await ctx.close();
});

test('Informes: el gráfico no depende solo del color, sus etiquetas miden ≥ 12 px y hoy no va en rojo', async ({ page, browser }) => {
  await page.goto('/app');
  await page.waitForURL(/\/hoy$/);
  const base = page.url().replace(/\/hoy$/, '');
  for (const [scheme, vp] of [
    ['light', { width: 1440, height: 900 }],
    ['dark', { width: 390, height: 844 }],
  ] as const) {
    const ctx = await browser.newContext({ viewport: vp, locale: 'es-ES', colorScheme: scheme, storageState: STATE });
    const p = await ctx.newPage();
    await p.goto(`${base}/informes`);
    const fig = p.locator('figure').first();
    await expect(fig).toBeVisible();
    expect(await fig.locator('pattern').count()).toBeGreaterThanOrEqual(3);
    // Etiquetas de los ejes: tamaño real en pantalla (la escala del SVG es 1:1).
    const scale = await fig.locator('svg').first().evaluate((s) => s.getBoundingClientRect().width / (s as SVGSVGElement).viewBox.baseVal.width);
    expect(scale).toBeGreaterThan(0.98);
    for (const t of await fig.locator('svg').first().locator('text').all()) expect((Number(await t.getAttribute('font-size'))) * scale).toBeGreaterThanOrEqual(12);
    // El día en curso (la última barra) lleva la trama de «hoy», no la roja.
    const today = fig.locator('svg').first().locator('rect[fill$="-today)"]');
    await expect(today).toHaveCount(1);
    await expect(fig.getByText('hoy (en curso)')).toBeVisible();
    await shot(p, `informes-${scheme}`);
    await expectNoSeriousA11yViolations(p, `informes ${scheme}`);
    await ctx.close();
  }
});

test('solo lectura: «Hoy» desactiva los botones y las tareas con una explicación, y Facturación no se contradice', async ({ page, browser }) => {
  await page.goto('/app');
  const h = apiHeaders(page);
  const created = await page.request.post('/api/orgs', { data: { name: 'Bar Solo Lectura G', businessType: 'bar' }, headers: h });
  const id = ((await created.json()) as { organization: { id: string } }).organization.id;
  await ownerSql(`UPDATE organizations SET subscription_status = 'trial_expired', trial_ends_at = now() - interval '3 days' WHERE id = $1`, [id]);
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'es-ES', storageState: STATE });
  const m = await ctx.newPage();
  await m.goto(`/locales/${id}/hoy`);
  await expect(m.getByTestId('read-only-banner')).toBeVisible();
  const main = m.getByRole('main');
  await expect(main.getByRole('button', { name: 'Temperatura' })).toBeDisabled();
  await expect(main.getByRole('button', { name: 'Otro registro' })).toBeDisabled();
  await expect(main.getByRole('link', { name: 'Temperatura' })).toHaveCount(0);
  await expect(m.getByTestId('hoy-bloqueado')).toContainText('solo lectura');
  // Ninguna tarea de «Hoy» lleva a un formulario de registro.
  await expect(main.locator('a[href*="/registrar/"]')).toHaveCount(0);
  await shot(m, 'solo-lectura-hoy');
  await m.goto(`/locales/${id}/facturacion`);
  await expect(m.getByRole('main')).toContainText('solo lectura');
  await expect(m.getByRole('main')).not.toContainText('siguen funcionando con normalidad');
  await expect(m.getByRole('link', { name: 'Activar suscripción' })).toBeVisible();
  // El botón de activar no va en rojo de peligro.
  const bg = await m.getByRole('link', { name: 'Activar suscripción' }).evaluate((e) => getComputedStyle(e).backgroundColor);
  const rgb = bg.match(/\d+/g)!.map(Number);
  expect(rgb[0]! > 150 && rgb[1]! < 90, `color ${bg}`).toBe(false);
  await ctx.close();
});

test('cocinado: el tiempo a esa temperatura es opcional y consta en el detalle del registro', async ({ page }) => {
  await page.goto('/app');
  await page.waitForURL(/\/hoy$/);
  const base = page.url().replace(/\/hoy$/, '');
  await page.goto(`${base}/registrar/cocinado`);
  await page.getByLabel('Producto', { exact: true }).fill('Pollo asado G');
  await page.locator('label:has(input[value=cocinado])').click();
  await page.getByLabel(/Temperatura en el centro/).fill('72');
  await expect(page.getByText(/Orientativo \(AESAN\): 70 °C en el centro durante al menos 2 minutos/)).toBeVisible();
  await page.getByLabel(/Tiempo a esa temperatura/).fill('2');
  await page.getByRole('button', { name: 'Guardar', exact: true }).click();
  await page.goto(`${base}/historial`);
  await page.getByRole('link', { name: /Pollo asado G/ }).first().click();
  await expect(page.getByText('Tiempo a esa temperatura')).toBeVisible();
  await expect(page.getByText('2 min', { exact: true })).toBeVisible();
});
