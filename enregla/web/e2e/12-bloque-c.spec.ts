/**
 * Fase 2, bloque C de punta a punta: registro → verificación con sesión directa → primeros pasos (que se
 * marcan solos y se ocultan); baja de emails por enlace (sin sesión, con deshacer) y preferencias en Ajustes;
 * portada con «Prueba la demo» y la demo servida en /demo/ por el propio servidor.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, lastEmailLink, logout, sql } from './helpers';

test.describe.configure({ mode: 'serial' });
const here = path.dirname(fileURLToPath(import.meta.url));
const email = `bloque-c-${Date.now()}@example.com`;
const password = 'Cocina-Limpia-2026!';

const mailBlocks = (to: string) =>
  readFileSync(path.join(here, '.runtime', 'server.log'), 'utf8')
    .split('=== EMAIL (desarrollo) ===')
    .slice(1)
    .filter((b) => b.includes(`Para: ${to}`));

test('registro → verificación con sesión directa → primeros pasos que se marcan solos', async ({ page }) => {
  await page.goto('/registro');
  await page.getByLabel('Tu nombre').fill('Marta Bloque C');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Contraseña', { exact: true }).fill(password);
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Crear cuenta gratis' }).click();
  await expect(page.getByRole('heading', { name: 'Revisa tu correo' })).toBeVisible();

  const link = await lastEmailLink(email, '/verificar-email');
  await page.goto(link);
  // Sesión iniciada por el propio enlace: directo al alta del local (cuenta nueva, sin locales).
  await expect(page).toHaveURL(/\/nuevo-local/);
  expect(page.url()).not.toContain('token=');
  expect((await page.request.get('/api/account')).status()).toBe(200);
  // Un solo uso: desde otro navegador, el mismo enlace ya no vale.
  const other = await page.context().browser()!.newContext();
  const op = await other.newPage();
  await op.goto(link);
  await expect(op.getByText('No hemos podido usar este enlace')).toBeVisible();
  await other.close();
  // La bienvenida se envió una sola vez.
  await expect.poll(() => mailBlocks(email).filter((b) => b.includes('Asunto: Te damos la bienvenida')).length).toBe(1);

  await page.getByLabel('Nombre del local').fill('Cafetería Bloque C');
  await page.getByText('Cafetería', { exact: true }).click();
  await page.getByRole('button', { name: 'Crear local y continuar' }).click();
  await expect(page.getByRole('heading', { name: 'Revisa tus equipos' })).toBeVisible();
  await page.getByRole('button', { name: 'Quitar Congelador' }).click();
  for (let i = 0; i < 3; i++) await page.getByRole('button', { name: 'Siguiente' }).click();
  await page.getByRole('button', { name: 'Saltar por ahora' }).click();
  await page.getByRole('button', { name: 'Ir al panel de hoy' }).click();

  const card = page.getByTestId('first-steps');
  await expect(card).toBeVisible();
  await expect(page.getByTestId('first-steps-progress')).toContainText('0 de 4 hechos');
  await page.screenshot({ path: path.join(here, '.runtime', '12-primeros-pasos-0.png') });

  // Anota una temperatura: el primer paso se marca solo.
  await card.getByRole('link', { name: 'Anotar temperatura' }).click();
  await page.locator('label').filter({ hasText: 'máx. 4 °C' }).first().click();
  await page.getByLabel('Temperatura (°C)').fill('3,1');
  await page.getByRole('button', { name: 'Guardar temperatura' }).click();
  await expect(page.getByTestId('record-saved')).toContainText('Hecho');
  await page.getByRole('link', { name: 'Volver a Hoy' }).click();
  await expect(page.getByTestId('first-steps-progress')).toContainText('1 de 4 hechos');
  await expect(page.getByTestId('first-step-temperature')).toHaveAttribute('data-done', 'true');

  // 2D.5: una tortilla sugiere «lleva huevo fresco» (solo sugerencia; la persona decide).
  await page.getByRole('link', { name: 'Otro registro' }).click();
  await page.getByRole('link', { name: /Cocinado/ }).first().click();
  await page.getByLabel('Producto', { exact: true }).fill('Tortilla de patatas');
  await expect(page.getByText('¿Lleva huevo fresco o poco cocinado?')).toBeVisible();
  await page.getByRole('radio', { name: /Cocinado/ }).check({ force: true }).catch(async () => page.getByText('Cocinado', { exact: true }).first().click());
  await expect(page.getByRole('checkbox', { name: /Lleva huevo fresco/ })).not.toBeChecked();
  await page.getByRole('button', { name: /Marcar «Lleva huevo fresco»/ }).click();
  await expect(page.getByRole('checkbox', { name: /Lleva huevo fresco/ })).toBeChecked();
  await page.screenshot({ path: path.join(here, '.runtime', '12-huevo.png') });

  // Ocultar la lista (por persona).
  await page.goto('/app');
  await expect(page.getByTestId('first-steps')).toBeVisible();
  await page.getByRole('button', { name: 'Ocultar esta lista' }).click();
  await expect(page.getByTestId('first-steps')).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { name: /Quedan|Sin tareas|Nada obligatorio|Todo hecho|¡Todo hecho/ }).first()).toBeVisible();
  await expect(page.getByTestId('first-steps')).toHaveCount(0);
});

test('descarga del PDF con confirmación visible', async ({ page }) => {
  await page.goto('/entrar');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Contraseña', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect(page).toHaveURL(/\/hoy/);
  await page.getByRole('navigation', { name: 'Principal' }).getByRole('link', { name: 'Informes' }).click();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Informe PDF' }).click()]);
  expect(download.suggestedFilename()).toMatch(/\.pdf$/);
  await expect(page.getByTestId('download-done')).toContainText('Informe descargado');
  await expect(page.getByTestId('download-done').getByRole('button', { name: 'Abrir' })).toBeVisible();
  await page.screenshot({ path: path.join(here, '.runtime', '12-descargado.png') });
  await logout(page).catch(() => undefined);
});

test('baja de emails por enlace, sin sesión, con deshacer; preferencias en Ajustes', async ({ page, browser }) => {
  const welcome = await lastEmailLink(email, '/baja');
  expect(mailBlocks(email).some((b) => /List-Unsubscribe: <http[^>]*\/api\/email\/unsubscribe\?token=/.test(b))).toBe(true);
  const anon = await browser.newContext({ locale: 'es-ES' });
  const p = await anon.newPage();
  await p.goto(welcome);
  await expect(p.getByText('Listo, te has dado de baja')).toBeVisible();
  await expect(p.getByText(/Ya no recibirás los emails del ciclo de la prueba gratuita/)).toBeVisible();
  expect((await sql('SELECT mail_trial FROM users WHERE email = $1', [email])).rows[0].mail_trial).toBe(false);
  expect(p.url()).not.toContain('token=');
  await p.screenshot({ path: path.join(here, '.runtime', '12-baja.png') });
  await p.getByRole('button', { name: /volver a recibirlos/ }).click();
  await expect(p.getByText('Volverás a recibirlos')).toBeVisible();
  expect((await sql('SELECT mail_trial FROM users WHERE email = $1', [email])).rows[0].mail_trial).toBe(true);
  // Un enlace roto no da de baja a nadie.
  const broken = await anon.newPage();
  await broken.goto(welcome.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')));
  await expect(broken.getByText('No hemos podido usar este enlace')).toBeVisible();
  expect((await sql('SELECT mail_trial FROM users WHERE email = $1', [email])).rows[0].mail_trial).toBe(true);
  await anon.close();

  // Ajustes → Cuenta: las preferencias por persona.
  await page.goto('/entrar');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Contraseña', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect(page).toHaveURL(/\/hoy/);
  await page.goto(page.url().replace(/\/hoy.*/, '/ajustes/cuenta'));
  const prefs = page.getByTestId('email-prefs');
  await expect(prefs.getByRole('switch', { name: 'Alertas de registros' })).toHaveAttribute('aria-checked', 'true');
  await prefs.getByRole('switch', { name: 'Alertas de registros' }).click();
  await expect(prefs.getByRole('switch', { name: 'Alertas de registros' })).toHaveAttribute('aria-checked', 'false');
  expect((await sql('SELECT mail_alerts FROM users WHERE email = $1', [email])).rows[0].mail_alerts).toBe(false);
  await page.screenshot({ path: path.join(here, '.runtime', '12-prefs.png') });
});

test('portada: «Prueba la demo» lleva a la demo servida en /demo/ con la CSP del servidor', async ({ page, request }) => {
  await page.goto('/');
  const demo = page.getByRole('link', { name: 'Prueba la demo' });
  await expect(demo).toHaveAttribute('href', '/demo/');
  await expect(page.getByRole('link', { name: 'Ver cómo funciona' })).toHaveCount(0);
  const sample = page.getByRole('link', { name: /Ver un informe de ejemplo/ });
  await expect(sample).toHaveAttribute('href', '/demo/informe-ejemplo.pdf');
  const pdf = await request.get('/demo/informe-ejemplo.pdf');
  expect(pdf.status()).toBe(200);
  expect(pdf.headers()['content-type']).toContain('application/pdf');
  expect(pdf.headers()['x-robots-tag']).toBe('noindex, nofollow');
  expect((await pdf.body()).subarray(0, 5).toString()).toBe('%PDF-');
  // Quién está detrás: marcadores visibles (el build de pruebas no lleva los datos reales).
  await expect(page.getByRole('region', { name: 'Quién está detrás' })).toBeVisible();

  await demo.click();
  await expect(page).toHaveURL(/\/demo\/$/);
  // La demo arranca (la consola sin errores ni violaciones de CSP la comprueba el fixture).
  await expect(page.getByText('Demo', { exact: false }).first()).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('#root')).not.toBeEmpty();
  const res = await request.get('/demo/');
  expect(res.headers()['content-security-policy']).toContain("script-src 'self'");
  expect(res.headers()['x-robots-tag']).toBe('noindex, nofollow');
  expect(await res.text()).toContain('<meta name="robots" content="noindex, nofollow">');
  // /demo sin barra final redirige.
  const bare = await request.get('/demo', { maxRedirects: 0 });
  expect(bare.status()).toBe(301);
  // robots.txt no permite indexar /demo/.
  expect(await (await request.get('/robots.txt')).text()).toContain('Disallow: /demo/');
});
