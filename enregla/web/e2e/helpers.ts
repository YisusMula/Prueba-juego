import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { test as base, expect, request as playwrightRequest, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const runtime = path.join(here, '.runtime');

export const DEMO = { email: 'demo@example.com', password: 'Demo-EnRegla-2026' };

/** Último enlace con #token= enviado a `to` (transporte de email "console" del servidor). */
export async function lastEmailLink(to: string, pathPrefix: string, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const log = readFileSync(path.join(runtime, 'server.log'), 'utf8');
    const blocks = log.split('=== EMAIL (desarrollo) ===').slice(1).filter((b) => b.includes(`Para: ${to}`));
    for (const b of blocks.reverse()) {
      const m = b.match(new RegExp(`https?://[^\\s]+${pathPrefix}#token=[A-Za-z0-9_.-]+`));
      if (m) return m[0];
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`No llegó ningún email a ${to} con ${pathPrefix}`);
}

export function seedInfo() {
  const txt = readFileSync(path.join(runtime, 'seed.txt'), 'utf8');
  return { kioskToken: txt.match(/kd_[A-Za-z0-9_-]{43}/)?.[0] ?? '', menuSlug: txt.match(/menu\/([A-Za-z0-9_-]+)/)?.[1] ?? '' };
}

/** SQL como el PROPIETARIO (lo que hace el mantenimiento): E2E_SEED_DATABASE_URL si la app usa su rol propio. */
export async function ownerSql(query: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: process.env.E2E_SEED_DATABASE_URL ?? process.env.E2E_DATABASE_URL ?? 'postgres://enregla:enregla@localhost:5432/enregla_e2e' });
  await c.connect();
  try {
    return await c.query(query, params);
  } finally {
    await c.end();
  }
}

export async function sql(query: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL ?? 'postgres://enregla:enregla@localhost:5432/enregla_e2e' });
  await c.connect();
  try {
    return await c.query(query, params);
  } finally {
    await c.end();
  }
}

export async function login(page: Page, email = DEMO.email, password = DEMO.password) {
  await page.goto('/entrar');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Contraseña', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect(page).toHaveURL(/\/locales\/[0-9a-f-]+\/hoy|\/nuevo-local/);
}

export async function logout(page: Page) {
  // En escritorio el botón está en la barra lateral.
  await page.getByRole('button', { name: 'Cerrar sesión' }).first().click();
  await expect(page).toHaveURL(/\/entrar\?salida=1/);
  await expect(page.getByText('Has cerrado sesión')).toBeVisible();
}

/**
 * Fixture: falla la prueba si hay errores de JavaScript o violaciones de CSP en consola.
 * (Los 4xx esperados de la API —p. ej. 401 antes de entrar o PIN incorrecto— se ignoran.)
 */
export const test = base.extend<{ consoleGuard: void }>({
  consoleGuard: [
    async ({ page }, use) => {
      const problems: string[] = [];
      page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
      page.on('console', (m) => {
        if (m.type() !== 'error') return;
        const t = m.text();
        if (/Failed to load resource: the server responded with a status of (4\d\d|502|503)/.test(t)) return; // 502/503: errores de Stripe que la web debe mostrar (se simulan en la e2e)
        if (/Failed to load resource: net::ERR_INTERNET_DISCONNECTED/.test(t)) return; // 2C: peticiones sin conexión (context.setOffline), esperadas
        problems.push(`console: ${t}`);
      });
      await use();
      expect(problems, problems.join('\n')).toEqual([]);
    },
    { auto: true },
  ],
});
export { expect };

/** Cabeceras para llamar a la API desde page.request (CSRF de la SPA). */
export const apiHeaders = (page: Page) => ({ 'X-Requested-With': 'XMLHttpRequest', Origin: new URL(page.url() || 'http://localhost:3100').origin });

/** Crea, verifica (por el enlace del email) y deja lista una cuenta nueva. */
export async function createVerifiedAccount(page: Page, email: string, password: string, name: string) {
  const origin = `http://localhost:${process.env.E2E_PORT ?? '3100'}`;
  const headers = { 'X-Requested-With': 'XMLHttpRequest', Origin: origin };
  const res = await page.request.post(`${origin}/api/auth/register`, { data: { email, password, name }, headers });
  expect(res.status()).toBe(202);
  const link = await lastEmailLink(email, '/verificar-email');
  const token = link.split('#token=')[1]!;
  // Se verifica en un contexto de peticiones aparte para no cambiar la sesión del navegador de la prueba. Como
  // no es el navegador del registro, el servidor anula la contraseña (N1) y se vuelve a crear la misma con el
  // token de un solo uso que devuelve la verificación.
  const isolated = await playwrightRequest.newContext({ storageState: { cookies: [], origins: [] } });
  try {
    const v = await isolated.post(`${origin}/api/auth/verify-email`, { data: { token }, headers });
    expect(v.status()).toBe(200);
    const { passwordSetupToken } = (await v.json()) as { passwordSetupToken: string };
    const s = await isolated.post(`${origin}/api/auth/password-setup`, { data: { token: passwordSetupToken, password }, headers });
    expect(s.status()).toBe(200);
  } finally {
    await isolated.dispose();
  }
}

/**
 * Pasada de axe-core: falla con violaciones serias o críticas (WCAG 2.x A/AA).
 */
export async function expectNoSeriousA11yViolations(page: Page, label: string) {
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice']).analyze();
  const serious = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  const summary = serious.map((v) => `${label}: [${v.impact}] ${v.id} — ${v.help}\n   ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join('\n   ')}`).join('\n');
  expect(serious, summary).toEqual([]);
}

/** Nombre de local de 100 caracteres sin espacios (peor caso de desbordamiento). */
export const LONG_ORG_NAME = `Local${'X'.repeat(95)}`;

/**
 * Crea (con la sesión del demo) un local con nombre larguísimo, un plato revisado con trazas, una persona sin PIN
 * y una tablet de cocina vinculable. Devuelve lo necesario para recorrer sus pantallas.
 */
export async function createLongNameOrg(page: Page, name = LONG_ORG_NAME) {
  const h = apiHeaders(page);
  const created = await page.request.post('/api/orgs', { data: { name, businessType: 'bar' }, headers: h });
  expect(created.status()).toBe(201);
  const { organization } = (await created.json()) as { organization: { id: string } };
  const id = organization.id;
  const IDS = ['gluten', 'crustaceans', 'eggs', 'fish', 'peanuts', 'soybeans', 'milk', 'nuts', 'celery', 'mustard', 'sesame', 'sulphites', 'lupin', 'molluscs'];
  const full = Object.fromEntries(IDS.map((a, i) => [a, i === 0 ? 'contains' : i === 1 ? 'traces' : 'no']));
  const dish = await page.request.post(`/api/orgs/${id}/dishes`, {
    data: { name: `Plato${'Y'.repeat(60)}`, category: 'Entrantes', description: 'Con trazas', allergens: full, allergensReviewed: true, visible: true },
    headers: h,
  });
  expect(dish.status()).toBe(201);
  const menu = await page.request.patch(`/api/orgs/${id}/public-menu`, { data: { enabled: true }, headers: h });
  const { publicMenu } = (await menu.json()) as { publicMenu: { slug: string } };
  const staff = await page.request.post(`/api/orgs/${id}/staff`, { data: { name: 'Ana Prueba' }, headers: h });
  expect(staff.status()).toBe(201);
  const staff2 = await page.request.post(`/api/orgs/${id}/staff`, { data: { name: 'Beatriz con un nombre de persona bastante largo', pin: '1234' }, headers: h });
  expect(staff2.status()).toBe(201);
  const dev = await page.request.post(`/api/orgs/${id}/devices`, { data: { name: 'Tablet de prueba' }, headers: h });
  expect(dev.status()).toBe(201);
  const { token } = (await dev.json()) as { token: string };
  return { id, name, kioskToken: token, publicMenu };
}
