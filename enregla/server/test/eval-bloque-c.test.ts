/**
 * Correcciones de la evaluación del bloque C:
 *  - A1/A2: el enlace de verificación solo inicia sesión en el navegador en que se hizo el registro (cookie
 *    de registro ligada al enlace). En otro navegador confirma el email, sin tocar la sesión que hubiera, y
 *    (segunda evaluación, N1) anula la contraseña: se crea en ese paso (ver eval-bloque-c-2.test.ts). Incluye el escenario completo de la evaluación (apropiación previa de cuenta).
 *  - B1: el token de baja (y cualquier otro token en la query) no llega a los logs.
 *  - B2: EMAIL_LINK_SECRET obligatoria en producción, independiente del PIN, con rotación (_PREVIOUS).
 *  - B3: reactivar con el enlace solo durante 15 minutos después de una baja hecha con ese enlace.
 */
import { Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { buildApp, loggerOptions, redactUrl } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { sha256 } from '../src/lib/crypto.js';
import { unsubscribeToken, verifyUnsubscribeToken } from '../src/lib/email-prefs.js';
import { Client, closeTestApp, createTestApp, createUser, json, PASSWORD, resetDb, setupOwner, tokenFromMail, TEST_EMAIL_LINK_SECRET, TEST_KIOSK_PIN_KEY, type TestCtx } from './helpers.js';

let ctx: TestCtx;
beforeAll(async () => {
  ctx = await createTestApp();
});
afterAll(async () => closeTestApp(ctx));
beforeEach(async () => resetDb(ctx));

const db = () => ctx.deps.db;
const VERIFY_COOKIE = '__Host-enregla_verify';
const audits = (event: string) => db().selectFrom('audit_events').selectAll().where('event', '=', event).orderBy('id').execute();
const userByEmail = (email: string) => db().selectFrom('users').selectAll().where('email', '=', email).executeTakeFirstOrThrow();
const sessionsOf = async (userId: string) => (await db().selectFrom('sessions').select('id').where('user_id', '=', userId).execute()).length;

async function register(client: Client, email: string, password = PASSWORD, name = 'Marta') {
  const res = await client.post('/api/auth/register', { email, password, name });
  expect(res.statusCode).toBe(202);
  return res;
}

// ---------------------------------------------------------------------------
describe('A1/A2: la verificación solo inicia sesión en el navegador del registro', () => {
  it('POST /register fija la cookie de registro __Host- HttpOnly Secure SameSite=Strict y liga su hash al enlace', async () => {
    const c = new Client(ctx.app);
    const res = await register(c, 'cookie@example.com');
    const ck = res.cookies.find((x) => x.name === VERIFY_COOKIE)!;
    expect(ck).toBeTruthy();
    expect(ck).toMatchObject({ path: '/', httpOnly: true, secure: true, sameSite: 'Strict', maxAge: 7200 });
    expect(ck.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const tok = await db().selectFrom('email_tokens').select(['browser_binding_hash', 'token_hash']).where('purpose', '=', 'verify_email').executeTakeFirstOrThrow();
    // En la base de datos solo el hash (nunca el valor de la cookie).
    expect(tok.browser_binding_hash).toBe(sha256(ck.value));
    expect(JSON.stringify(tok)).not.toContain(ck.value);
  });

  it('mismo navegador: confirma, inicia sesión y borra la cookie de registro (un solo uso)', async () => {
    const c = new Client(ctx.app);
    await register(c, 'mismo@example.com');
    const res = await c.post('/api/auth/verify-email', { token: tokenFromMail(ctx.mailer, 'mismo@example.com') });
    expect(json(res)).toMatchObject({ signedIn: true, replacedSession: false, user: { email: 'mismo@example.com' } });
    const cleared = res.cookies.find((x) => x.name === VERIFY_COOKIE)!;
    expect(cleared.value === '' || (cleared.maxAge ?? 1) <= 0 || (cleared.expires?.getTime() ?? Infinity) < Date.now()).toBe(true);
    expect(c.cookies.has(VERIFY_COOKIE)).toBe(false);
    expect((await c.get('/api/account')).statusCode).toBe(200);
    expect((await audits('auth.email_verified'))[0]!.metadata).toMatchObject({ signedIn: true, browser: 'same' });
  });

  it('otro navegador (sin cookie): confirma el email pero NO inicia sesión ni crea sesiones', async () => {
    await register(new Client(ctx.app), 'otro@example.com');
    const other = new Client(ctx.app);
    const res = await other.post('/api/auth/verify-email', { token: tokenFromMail(ctx.mailer, 'otro@example.com') });
    expect(res.statusCode).toBe(200);
    expect(json(res)).toMatchObject({ message: 'Email confirmado. Por seguridad, crea tu contraseña para entrar.', signedIn: false, replacedSession: false, passwordSetupRequired: true });
    expect(res.headers['set-cookie']).toBeUndefined();
    const u = await userByEmail('otro@example.com');
    expect(u.email_verified_at).not.toBeNull();
    expect(await sessionsOf(u.id)).toBe(0);
    expect((await other.get('/api/account')).statusCode).toBe(401);
    expect((await audits('auth.email_verified'))[0]!.metadata).toEqual({ signedIn: false, browser: 'other', passwordCleared: true });
    // N1 (segunda evaluación): la contraseña elegida en el registro ya NO vale (eval-bloque-c-2.test.ts).
    expect((await other.post('/api/auth/login', { email: 'otro@example.com', password: PASSWORD })).statusCode).toBe(401);
  });

  it('A2: un navegador con la sesión de A que abre el enlace de B sigue con la sesión de A (no se cierra ni se cambia)', async () => {
    const a = await setupOwner(ctx, 'a@example.com');
    await register(new Client(ctx.app), 'b@example.com');
    const res = await a.client.post('/api/auth/verify-email', { token: tokenFromMail(ctx.mailer, 'b@example.com') });
    expect(json(res)).toMatchObject({ signedIn: false, replacedSession: false });
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(json(await a.client.get('/api/account')).user.email).toBe('a@example.com');
    expect(await sessionsOf(a.user.id)).toBe(1);
    expect(await sessionsOf((await userByEmail('b@example.com')).id)).toBe(0);
    expect(await audits('auth.session_replaced')).toHaveLength(0);
  });

  it('una cookie de registro de OTRO registro (u otra cualquiera) no sirve para este enlace; la respuesta es la misma', async () => {
    const x = new Client(ctx.app);
    await register(x, 'x@example.com');
    const y = new Client(ctx.app);
    await register(y, 'y@example.com');
    const tokenY = tokenFromMail(ctx.mailer, 'y@example.com');
    // x (con su propia cookie de registro) abre el enlace de y.
    const withOther = await x.post('/api/auth/verify-email', { token: tokenY });
    // Un tercero sin cookie, y otro con una cookie mal formada, abren el de x.
    const tokenX = tokenFromMail(ctx.mailer, 'x@example.com');
    const bad = new Client(ctx.app);
    bad.cookies.set(VERIFY_COOKIE, 'no-es-un-token');
    const withBad = await bad.post('/api/auth/verify-email', { token: tokenX });
    for (const r of [withOther, withBad]) {
      expect(r.statusCode).toBe(200);
      expect(r.headers['set-cookie']).toBeUndefined();
    }
    // Misma forma y mismo mensaje (cambian solo el token de creación y el email de la cuenta, N1).
    const shape = (r: typeof withOther) => {
      const { passwordSetupToken, email, ...rest } = json(r);
      return { ...rest, token: typeof passwordSetupToken, email: typeof email };
    };
    expect(shape(withOther)).toEqual(shape(withBad));
    // La cookie de x sigue en su navegador (no se borra con un enlace que no es suyo).
    expect(x.cookies.has(VERIFY_COOKIE)).toBe(true);
    expect(await db().selectFrom('sessions').selectAll().execute()).toHaveLength(0);
  });

  it('el registro responde igual (cuerpo y cookie) exista o no la cuenta; un registro repetido no liga su cookie', async () => {
    await createUser(ctx, 'verificada@example.com');
    const first = new Client(ctx.app);
    await register(first, 'pendiente@example.com');
    const firstHash = sha256(first.cookies.get(VERIFY_COOKIE)!);
    const responses = [];
    for (const email of ['nueva@example.com', 'verificada@example.com', 'pendiente@example.com']) {
      const c = new Client(ctx.app);
      const r = await register(c, email, 'Otra-Clave-Distinta-77');
      responses.push({ body: r.body, cookies: r.cookies.map((k) => `${k.name}|${k.path}|${k.httpOnly}|${k.secure}|${k.sameSite}|${k.maxAge}`), value: c.cookies.get(VERIFY_COOKIE)! });
    }
    expect(new Set(responses.map((r) => r.body)).size).toBe(1);
    expect(new Set(responses.map((r) => r.cookies.join(','))).size).toBe(1);
    // El enlace nuevo del registro repetido sigue ligado al PRIMER navegador, no al del segundo registro.
    const pending = await userByEmail('pendiente@example.com');
    const live = await db().selectFrom('email_tokens').select('browser_binding_hash').where('user_id', '=', pending.id).where('used_at', 'is', null).execute();
    expect(live).toEqual([{ browser_binding_hash: firstHash }]);
    expect(live[0]!.browser_binding_hash).not.toBe(sha256(responses[2]!.value));
  });

  it('reenviar el enlace desde el mismo navegador conserva la vinculación: sigue entrando', async () => {
    const c = new Client(ctx.app);
    await register(c, 'reenvio@example.com');
    await c.post('/api/auth/resend-verification', { email: 'reenvio@example.com' });
    expect(ctx.mailer.outbox.filter((m) => m.to === 'reenvio@example.com')).toHaveLength(2);
    expect(json(await c.post('/api/auth/verify-email', { token: tokenFromMail(ctx.mailer, 'reenvio@example.com') }))).toMatchObject({ signedIn: true });
  });

  it('escenario de la evaluación (a): el atacante registra el email de la víctima; la víctima abre el enlace, crea su contraseña y el atacante nunca entra', async () => {
    const victim = 'victima-a@example.com';
    const attacker = new Client(ctx.app);
    await register(attacker, victim, 'Otra-Clave-Ajena-55z', 'Víctima');
    // La víctima abre el enlace en su navegador (sin la cookie del atacante).
    const browser = new Client(ctx.app);
    const v = await browser.post('/api/auth/verify-email', { token: tokenFromMail(ctx.mailer, victim) });
    expect(json(v)).toMatchObject({ signedIn: false, passwordSetupRequired: true });
    expect((await browser.get('/api/account')).statusCode).toBe(401);
    expect((await browser.post('/api/orgs', { name: 'Bar de la Víctima', businessType: 'bar' })).statusCode).toBe(401);
    // N1: el atacante ya no entra con la contraseña que eligió, ni antes ni después de que la víctima cree la suya.
    expect((await new Client(ctx.app).post('/api/auth/login', { email: victim, password: 'Otra-Clave-Ajena-55z' })).statusCode).toBe(401);
    const set = await browser.post('/api/auth/password-setup', { token: json(v).passwordSetupToken, password: 'Mi-Clave-Secreta-77x' });
    expect(set.statusCode).toBe(200);
    expect((await browser.post('/api/orgs', { name: 'Bar de la Víctima', businessType: 'bar' })).statusCode).toBe(201);
    expect((await new Client(ctx.app).post('/api/auth/login', { email: victim, password: 'Otra-Clave-Ajena-55z' })).statusCode).toBe(401);
    expect((await new Client(ctx.app).post('/api/auth/login', { email: victim, password: 'Mi-Clave-Secreta-77x' })).statusCode).toBe(200);
    // La cookie de registro del atacante no le sirve de nada: el enlace ya está usado y no hay otro.
    expect((await attacker.get('/api/account')).statusCode).toBe(401);
    expect(await db().selectFrom('email_tokens').selectAll().where('used_at', 'is', null).execute()).toHaveLength(0);
  });

  it('escenario de la evaluación (b): la víctima se registra después con su contraseña; el enlace que recibe no la mete en la cuenta del atacante', async () => {
    const victim = 'victima-b@example.com';
    const attacker = new Client(ctx.app);
    await register(attacker, victim, 'Otra-Clave-Ajena-55z', 'Víctima');
    const browser = new Client(ctx.app);
    await register(browser, victim, 'Mi-Clave-Secreta-77x', 'Víctima real');
    const mail = ctx.mailer.outbox.filter((m) => m.to === victim).at(-1)!;
    expect(mail.text).toMatch(/te pediremos que crees una contraseña nueva: la elegida en ese primer registro deja de valer/);
    // Abre el enlace en el MISMO navegador en que se registró: aun así no entra (registro repetido, no ligado).
    const v = await browser.post('/api/auth/verify-email', { token: tokenFromMail(ctx.mailer, victim) });
    expect(json(v)).toMatchObject({ signedIn: false, passwordSetupRequired: true });
    expect((await browser.get('/api/account')).statusCode).toBe(401);
    expect((await browser.post('/api/orgs', { name: 'Bar de la Víctima', businessType: 'bar' })).statusCode).toBe(401);
    // Ninguna de las dos contraseñas vale hasta que crea la suya.
    expect((await browser.post('/api/auth/login', { email: victim, password: 'Mi-Clave-Secreta-77x' })).statusCode).toBe(401);
    expect((await new Client(ctx.app).post('/api/auth/login', { email: victim, password: 'Otra-Clave-Ajena-55z' })).statusCode).toBe(401);
    expect((await browser.post('/api/auth/password-setup', { token: json(v).passwordSetupToken, password: 'Mi-Clave-Secreta-77x' })).statusCode).toBe(200);
    expect((await new Client(ctx.app).post('/api/auth/login', { email: victim, password: 'Otra-Clave-Ajena-55z' })).statusCode).toBe(401);
    expect((await new Client(ctx.app).post('/api/auth/login', { email: victim, password: 'Mi-Clave-Secreta-77x' })).statusCode).toBe(200);
    expect(await sessionsOf((await userByEmail(victim)).id)).toBe(2);
  });
});

// ---------------------------------------------------------------------------
describe('B1: tokens en la query fuera de los logs', () => {
  it('redactUrl sustituye el valor de token y de otros parámetros sensibles', () => {
    expect(redactUrl('/api/email/unsubscribe?token=abc.def.ghi')).toBe('/api/email/unsubscribe?token=[REDACTED]');
    expect(redactUrl('/x?a=1&Token=zz&reset_token=yy&b=2&signature=s&key=k')).toBe('/x?a=1&Token=[REDACTED]&reset_token=[REDACTED]&b=2&signature=[REDACTED]&key=[REDACTED]');
    expect(redactUrl('/x?%74oken=zz')).toBe('/x?%74oken=[REDACTED]');
    expect(redactUrl('/x?from=2026-01-01&to=2026-01-31')).toBe('/x?from=2026-01-01&to=2026-01-31');
    expect(redactUrl('/sin-query')).toBe('/sin-query');
  });

  it('la línea «incoming request» del logger de producción no contiene el token de baja', async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const app = await buildApp(ctx.deps, { logger: { ...loggerOptions({ env: 'production', logLevel: 'info' }), stream } });
    const u = await createUser(ctx, 'log-baja@example.com');
    const token = unsubscribeToken(ctx.config.emailLinkKey, u.id, 'alerts');
    const r = await app.inject({ method: 'POST', url: `/api/email/unsubscribe?token=${token}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'List-Unsubscribe=One-Click' });
    expect(r.statusCode).toBe(200);
    await app.inject({ method: 'GET', url: `/api/email/unsubscribe?token=${token}` });
    await app.close();
    const all = lines.join('\n');
    expect(all).toContain('incoming request');
    expect(all).toContain('/api/email/unsubscribe?token=[REDACTED]');
    expect(all).not.toContain(token);
    expect(all).not.toContain(token.split('.')[2]!);
  });
});

// ---------------------------------------------------------------------------
describe('B2: EMAIL_LINK_SECRET', () => {
  const prod = {
    NODE_ENV: 'production',
    KIOSK_PIN_PRIVATE_KEY: TEST_KIOSK_PIN_KEY,
    DATABASE_URL: 'postgres://app:Muy-Segura-Clave-2026@db:5432/enregla',
    APP_URL: 'https://app.example.com',
    SMTP_HOST: 'smtp.example.com',
    MAIL_FROM: 'no-reply@example.com',
  };

  it('es obligatoria en producción (mensaje claro) y no se deriva de la clave del PIN', () => {
    expect(() => loadConfig(prod)).toThrow(/EMAIL_LINK_SECRET es obligatoria en producción.*generate-email-link-secret\.sh/);
    expect(() => loadConfig({ ...prod, EMAIL_LINK_SECRET: 'corta' })).toThrow(/EMAIL_LINK_SECRET/);
    const a = loadConfig({ ...prod, EMAIL_LINK_SECRET: TEST_EMAIL_LINK_SECRET });
    const b = loadConfig({ ...prod, EMAIL_LINK_SECRET: TEST_EMAIL_LINK_SECRET, KIOSK_PIN_PRIVATE_KEY: TEST_KIOSK_PIN_KEY.replace(/\n/g, '\\n') });
    // Cambiar la clave del PIN no cambia la de los enlaces.
    expect(a.emailLinkKey.equals(b.emailLinkKey)).toBe(true);
    expect(a.emailLinkKeys).toHaveLength(1);
  });

  it('en desarrollo y pruebas se genera al vuelo', () => {
    const dev = loadConfig({ NODE_ENV: 'development', DATABASE_URL: 'postgres://x:y@localhost/z' });
    expect(dev.emailLinkKey).toHaveLength(32);
  });

  it('rotación: con EMAIL_LINK_SECRET_PREVIOUS los enlaces firmados con la anterior siguen valiendo; sin ella, no', async () => {
    const old = loadConfig({ ...prod, EMAIL_LINK_SECRET: 'clave-antigua-de-enlaces-de-baja-0123456789' });
    const rotated = loadConfig({ ...prod, EMAIL_LINK_SECRET: TEST_EMAIL_LINK_SECRET, EMAIL_LINK_SECRET_PREVIOUS: 'clave-antigua-de-enlaces-de-baja-0123456789' });
    const fresh = loadConfig({ ...prod, EMAIL_LINK_SECRET: TEST_EMAIL_LINK_SECRET });
    const id = '11111111-1111-4111-8111-111111111111';
    const sent = unsubscribeToken(old.emailLinkKey, id, 'summary');
    expect(verifyUnsubscribeToken(rotated.emailLinkKeys, sent)).toEqual({ userId: id, category: 'summary' });
    expect(verifyUnsubscribeToken(fresh.emailLinkKeys, sent)).toBeNull();
    // Los nuevos se firman con la vigente.
    expect(verifyUnsubscribeToken(fresh.emailLinkKeys, unsubscribeToken(rotated.emailLinkKey, id, 'summary'))).not.toBeNull();
    expect(() => loadConfig({ ...prod, EMAIL_LINK_SECRET: TEST_EMAIL_LINK_SECRET, EMAIL_LINK_SECRET_PREVIOUS: TEST_EMAIL_LINK_SECRET })).toThrow(/no puede ser igual/);
    const { emailLinkPreviousWarning } = await import('../src/config.js');
    expect(emailLinkPreviousWarning(rotated)).toMatch(/EMAIL_LINK_SECRET_PREVIOUS/);
    expect(emailLinkPreviousWarning(fresh)).toBeNull();
  });

  it('la ruta de baja acepta la clave anterior durante la rotación', async () => {
    const previous = 'clave-anterior-de-los-enlaces-0123456789abc';
    const rotated = await createTestApp({ env: { EMAIL_LINK_SECRET: TEST_EMAIL_LINK_SECRET, EMAIL_LINK_SECRET_PREVIOUS: previous } });
    try {
      const u = await createUser(rotated, 'rotada@example.com');
      const oldKey = loadConfig({ ...prod, EMAIL_LINK_SECRET: previous }).emailLinkKey;
      const r = await new Client(rotated.app).post('/api/email/unsubscribe', { token: unsubscribeToken(oldKey, u.id, 'trial') });
      expect(r.statusCode).toBe(200);
    } finally {
      await closeTestApp(rotated);
    }
  });
});

// ---------------------------------------------------------------------------
describe('B3: reactivar con el enlace solo justo después de una baja con ese enlace', () => {
  async function withToken(email: string) {
    const u = await createUser(ctx, email);
    return { u, token: unsubscribeToken(ctx.config.emailLinkKey, u.id, 'alerts') };
  }
  const mailAlerts = async (id: string) => (await db().selectFrom('users').select('mail_alerts').where('id', '=', id).executeTakeFirstOrThrow()).mail_alerts;

  it('sin una baja previa con el enlace, reactivar exige sesión (403) y no cambia nada', async () => {
    const { u, token } = await withToken('sin-baja@example.com');
    // Se dio de baja en Ajustes (no con el enlace).
    await db().updateTable('users').set({ mail_alerts: false }).where('id', '=', u.id).execute();
    const r = await new Client(ctx.app).post('/api/email/resubscribe', { token });
    expect(r.statusCode).toBe(403);
    expect(json(r).error.code).toBe('RESUBSCRIBE_REQUIRES_LOGIN');
    expect(json(r).error.message).toMatch(/Ajustes → Cuenta/);
    expect(await mailAlerts(u.id)).toBe(false);
    // También con el formulario de un cliente de correo (sin CSRF, token en la query).
    const q = await ctx.app.inject({ method: 'POST', url: `/api/email/resubscribe?token=${token}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: '' });
    expect(q.statusCode).toBe(403);
  });

  it('dentro de los 15 minutos de la baja se puede deshacer (una vez por baja); pasado el plazo, no', async () => {
    const { u, token } = await withToken('deshacer@example.com');
    const anon = new Client(ctx.app);
    expect(json(await anon.post('/api/email/unsubscribe', { token }))).toMatchObject({ enabled: false });
    expect(json(await anon.post('/api/email/resubscribe', { token }))).toMatchObject({ enabled: true });
    expect(await mailAlerts(u.id)).toBe(true);
    // Deshacer solo una vez por baja.
    await db().updateTable('users').set({ mail_alerts: false }).where('id', '=', u.id).execute();
    expect((await anon.post('/api/email/resubscribe', { token })).statusCode).toBe(403);
    // Nueva baja con el enlace, pero hace 16 minutos.
    await anon.post('/api/email/unsubscribe', { token });
    await db().updateTable('email_link_unsubscribes').set({ unsubscribed_at: sql<Date>`now() - interval '16 minutes'` }).where('user_id', '=', u.id).execute();
    expect((await anon.post('/api/email/resubscribe', { token })).statusCode).toBe(403);
    expect(await mailAlerts(u.id)).toBe(false);
    // Con sesión, en Ajustes, sí.
    const c = new Client(ctx.app);
    await c.post('/api/auth/login', { email: 'deshacer@example.com', password: PASSWORD });
    expect(json(await c.patch('/api/account/email-preferences', { alerts: true })).preferences.alerts).toBe(true);
  });

  it('la baja de una categoría no permite reactivar otra', async () => {
    const { u, token } = await withToken('otra-cat@example.com');
    await new Client(ctx.app).post('/api/email/unsubscribe', { token });
    await db().updateTable('users').set({ mail_trial: false }).where('id', '=', u.id).execute();
    const trialToken = unsubscribeToken(ctx.config.emailLinkKey, u.id, 'trial');
    expect((await new Client(ctx.app).post('/api/email/resubscribe', { token: trialToken })).statusCode).toBe(403);
  });
});
