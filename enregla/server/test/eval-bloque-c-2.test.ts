/**
 * Segunda evaluación del bloque C (informe eval-f2-c2):
 *  - N1: una verificación NO ligada al navegador del registro confirma el email y ANULA la contraseña en la
 *    misma operación; el dueño del buzón crea la suya con un token de un solo uso (`/password-setup`). Quien
 *    registró antes el email de otra persona no llega a entrar en ningún momento: ni crear local, ni invitar,
 *    ni vincular tablets (escenario completo de r-api.mjs paso 5 y r-kiosk.mjs).
 *  - N2: una baja con el enlace sobre una categoría ya desactivada no abre la ventana de /resubscribe
 *    (r-api.mjs paso 7).
 *  - N3: la cookie de registro dura 2 horas; pasado ese plazo el enlace se comporta como no ligado.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { unsubscribeToken } from '../src/lib/email-prefs.js';
import { hashSecret, verifyAccountPassword } from '../src/lib/password.js';
import { Client, closeTestApp, createTestApp, json, PASSWORD, resetDb, tokenFromMail, type TestCtx } from './helpers.js';

let ctx: TestCtx;
beforeAll(async () => {
  ctx = await createTestApp();
});
afterAll(async () => closeTestApp(ctx));
beforeEach(async () => resetDb(ctx));

const db = () => ctx.deps.db;
const VERIFY_COOKIE = '__Host-enregla_verify';
const ATTACKER_PW = 'Clave-Del-Atacante-1x';
const VICTIM_PW = 'Mi-Clave-Secreta-77x';
const audits = (event: string) => db().selectFrom('audit_events').selectAll().where('event', '=', event).orderBy('id').execute();
const userByEmail = (email: string) => db().selectFrom('users').selectAll().where('email', '=', email).executeTakeFirstOrThrow();
const sessionsOf = async (userId: string) => (await db().selectFrom('sessions').select('id').where('user_id', '=', userId).execute()).length;

async function register(client: Client, email: string, password = PASSWORD, name = 'Marta') {
  const res = await client.post('/api/auth/register', { email, password, name });
  expect(res.statusCode).toBe(202);
  return res;
}
const loginRes = (email: string, password: string, client = new Client(ctx.app)) => client.post('/api/auth/login', { email, password });

// ---------------------------------------------------------------------------
describe('N1: una verificación fuera del navegador del registro anula la contraseña', () => {
  it('confirma el email, anula la contraseña y las sesiones, no inicia sesión y devuelve un token para crearla', async () => {
    await register(new Client(ctx.app), 'otro@example.com');
    const before = await userByEmail('otro@example.com');
    expect(before.password_hash).not.toBeNull();
    const other = new Client(ctx.app);
    const res = await other.post('/api/auth/verify-email', { token: tokenFromMail(ctx.mailer, 'otro@example.com') });
    expect(res.statusCode).toBe(200);
    const body = json(res);
    expect(body).toEqual({
      message: 'Email confirmado. Por seguridad, crea tu contraseña para entrar.',
      signedIn: false,
      replacedSession: false,
      passwordSetupRequired: true,
      passwordSetupToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      email: 'otro@example.com',
    });
    expect(res.headers['set-cookie']).toBeUndefined();
    const u = await userByEmail('otro@example.com');
    expect(u.email_verified_at).not.toBeNull();
    expect(u.password_hash).toBeNull();
    expect(await sessionsOf(u.id)).toBe(0);
    expect((await other.get('/api/account')).statusCode).toBe(401);
    // El token de creación: un solo uso, 30 min, guardado con hash (nunca en claro).
    const setup = await db().selectFrom('email_tokens').selectAll().where('purpose', '=', 'password_setup').execute();
    expect(setup).toHaveLength(1);
    expect(JSON.stringify(setup)).not.toContain(body.passwordSetupToken);
    const ttl = setup[0]!.expires_at.getTime() - setup[0]!.created_at.getTime();
    expect(ttl).toBeGreaterThan(29 * 60_000);
    expect(ttl).toBeLessThanOrEqual(30 * 60_000 + 5_000);
    expect((await audits('auth.email_verified'))[0]!.metadata).toEqual({ signedIn: false, browser: 'other', passwordCleared: true });
    // La contraseña del registro ya no sirve.
    expect((await loginRes('otro@example.com', PASSWORD)).statusCode).toBe(401);
  });

  it('login de una cuenta sin contraseña: idéntico a unas credenciales incorrectas (no revela el estado)', async () => {
    await register(new Client(ctx.app), 'sinclave@example.com');
    await new Client(ctx.app).post('/api/auth/verify-email', { token: tokenFromMail(ctx.mailer, 'sinclave@example.com') });
    const noPw = await loginRes('sinclave@example.com', PASSWORD);
    const unknown = await loginRes('nadie@example.com', PASSWORD);
    // También con la contraseña del hash ficticio con el que se igualan los tiempos.
    const dummy = await loginRes('sinclave@example.com', 'dummy-password-for-timing-equalization');
    for (const r of [noPw, unknown, dummy]) {
      expect(r.statusCode).toBe(401);
      expect(r.body).toBe(unknown.body);
      expect(r.headers['set-cookie']).toBeUndefined();
    }
    expect(json(noPw).error.code).toBe('INVALID_CREDENTIALS');
    const failed = await audits('auth.login_failed');
    expect(failed.map((a) => (a.metadata as { reason: string }).reason)).toEqual(['no_password', 'credentials', 'no_password']);
    // Sin contraseña, ni siquiera se reenvía un enlace ni se crea sesión.
    expect(await db().selectFrom('sessions').selectAll().execute()).toHaveLength(0);
  });

  it('verifyAccountPassword (login, reautenticación, salir de la tablet): una cuenta sin contraseña no coincide con ninguna', async () => {
    expect(await verifyAccountPassword(null, 'dummy-password-for-timing-equalization')).toBe(false);
    expect(await verifyAccountPassword(undefined, 'dummy-password-for-timing-equalization')).toBe(false);
    expect(await verifyAccountPassword(await hashSecret(PASSWORD), PASSWORD)).toBe(true);
  });

  it('crear la contraseña con el token: mismas reglas que el registro, un solo uso, inicia sesión', async () => {
    await register(new Client(ctx.app), 'crea@example.com', PASSWORD, 'Marta Ruiz');
    const browser = new Client(ctx.app);
    const { passwordSetupToken } = json(await browser.post('/api/auth/verify-email', { token: tokenFromMail(ctx.mailer, 'crea@example.com') }));
    // Reglas del registro (con el email y el nombre de la cuenta).
    const weak = await browser.post('/api/auth/password-setup', { token: passwordSetupToken, password: 'corta' });
    expect(weak.statusCode).toBe(400);
    const personal = await browser.post('/api/auth/password-setup', { token: passwordSetupToken, password: 'crea2026xyz' });
    expect(personal.statusCode).toBe(400);
    expect(json(personal).error.details[0].path).toBe('password');
    // Un intento rechazado no gasta el token.
    const ok = await browser.post('/api/auth/password-setup', { token: passwordSetupToken, password: VICTIM_PW });
    expect(ok.statusCode).toBe(200);
    expect(json(ok)).toMatchObject({ message: 'Contraseña creada.', signedIn: true, user: { email: 'crea@example.com', emailVerified: true } });
    expect(json(await browser.get('/api/account')).user.email).toBe('crea@example.com');
    const u = await userByEmail('crea@example.com');
    expect(await sessionsOf(u.id)).toBe(1);
    expect((await audits('auth.password_set'))[0]!.metadata).toEqual({ via: 'verify_email' });
    // Un solo uso.
    expect((await new Client(ctx.app).post('/api/auth/password-setup', { token: passwordSetupToken, password: 'Otra-Clave-Distinta-88' })).statusCode).toBe(400);
    // Entra con la nueva; la del registro sigue sin valer.
    expect((await loginRes('crea@example.com', VICTIM_PW)).statusCode).toBe(200);
    expect((await loginRes('crea@example.com', PASSWORD)).statusCode).toBe(401);
  });

  it('el token de creación caduca, no vale para otro propósito y un restablecimiento lo anula', async () => {
    await register(new Client(ctx.app), 'caduca@example.com');
    const { passwordSetupToken } = json(await new Client(ctx.app).post('/api/auth/verify-email', { token: tokenFromMail(ctx.mailer, 'caduca@example.com') }));
    // No sirve en el restablecimiento.
    expect((await new Client(ctx.app).post('/api/auth/password-reset/confirm', { token: passwordSetupToken, password: VICTIM_PW })).statusCode).toBe(400);
    // Caducado.
    await db().updateTable('email_tokens').set({ expires_at: sql<Date>`now() - interval '1 second'` }).where('purpose', '=', 'password_setup').execute();
    expect((await new Client(ctx.app).post('/api/auth/password-setup', { token: passwordSetupToken, password: VICTIM_PW })).statusCode).toBe(400);
    // Siempre queda restablecerla (es lo que ofrece la pantalla de entrar) y, tras restablecer, el token de
    // creación (aunque no hubiera caducado) ya no sirve.
    await register(new Client(ctx.app), 'reset@example.com');
    const t2 = json(await new Client(ctx.app).post('/api/auth/verify-email', { token: tokenFromMail(ctx.mailer, 'reset@example.com') })).passwordSetupToken;
    await new Client(ctx.app).post('/api/auth/password-reset/request', { email: 'reset@example.com' });
    expect((await new Client(ctx.app).post('/api/auth/password-reset/confirm', { token: tokenFromMail(ctx.mailer, 'reset@example.com'), password: VICTIM_PW })).statusCode).toBe(200);
    expect((await new Client(ctx.app).post('/api/auth/password-setup', { token: t2, password: 'Otra-Clave-Distinta-88' })).statusCode).toBe(400);
    expect((await loginRes('reset@example.com', VICTIM_PW)).statusCode).toBe(200);
    // Un token de verificación tampoco vale para crear la contraseña.
    await register(new Client(ctx.app), 'mezcla@example.com');
    expect((await new Client(ctx.app).post('/api/auth/password-setup', { token: tokenFromMail(ctx.mailer, 'mezcla@example.com'), password: VICTIM_PW })).statusCode).toBe(400);
  });

  it('la verificación en el MISMO navegador no cambia: entra y conserva la contraseña del registro', async () => {
    const c = new Client(ctx.app);
    await register(c, 'mismo@example.com');
    const res = await c.post('/api/auth/verify-email', { token: tokenFromMail(ctx.mailer, 'mismo@example.com') });
    expect(json(res)).toMatchObject({ signedIn: true, user: { email: 'mismo@example.com' } });
    expect(json(res).passwordSetupToken).toBeUndefined();
    expect((await userByEmail('mismo@example.com')).password_hash).not.toBeNull();
    expect(await db().selectFrom('email_tokens').selectAll().where('purpose', '=', 'password_setup').execute()).toHaveLength(0);
    expect((await loginRes('mismo@example.com', PASSWORD)).statusCode).toBe(200);
  });

  it('escenario completo del informe: el atacante no entra en ningún momento tras la verificación de la víctima', async () => {
    const V = 'victima@example.com';
    // 1. El atacante registra V con su contraseña; la víctima se registra después con la suya.
    const attacker = new Client(ctx.app);
    await register(attacker, V, ATTACKER_PW, 'V');
    const victim = new Client(ctx.app);
    await register(victim, V, VICTIM_PW, 'V');
    // El atacante tiene además su propia cuenta (la «2ª cuenta» que invitaría).
    const attacker2 = new Client(ctx.app);
    await register(attacker2, 'segunda-cuenta@example.com', 'Clave-Del-Atacante-2y', 'Gestor');
    await attacker2.post('/api/auth/verify-email', { token: tokenFromMail(ctx.mailer, 'segunda-cuenta@example.com') });
    expect((await attacker2.get('/api/account')).statusCode).toBe(200);
    // El atacante pide más enlaces (login sin verificar), todos ligados a SU navegador.
    expect((await loginRes(V, ATTACKER_PW, attacker)).statusCode).toBe(403);

    // 2. La víctima abre el enlace (el último) en su navegador.
    const v = await victim.post('/api/auth/verify-email', { token: tokenFromMail(ctx.mailer, V) });
    expect(json(v)).toMatchObject({ signedIn: false, passwordSetupRequired: true });
    const vId = (await userByEmail(V)).id;

    // 3. El atacante, en su navegador (con su cookie de registro) y en uno limpio: no entra.
    for (const c of [attacker, new Client(ctx.app)]) {
      const r = await loginRes(V, ATTACKER_PW, c);
      expect(r.statusCode).toBe(401);
      expect(json(r).error.code).toBe('INVALID_CREDENTIALS');
      expect((await c.get('/api/account')).statusCode).toBe(401);
      expect((await c.post('/api/orgs', { name: 'Bar de la Víctima', businessType: 'bar' })).statusCode).toBe(401);
    }
    expect(await sessionsOf(vId)).toBe(0);
    // Los enlaces de verificación que pidió antes ya no valen.
    expect(await db().selectFrom('email_tokens').selectAll().where('user_id', '=', vId).where('used_at', 'is', null).where('purpose', '!=', 'password_setup').execute()).toHaveLength(0);

    // 4. La víctima crea su contraseña en el mismo paso y entra.
    const set = await victim.post('/api/auth/password-setup', { token: json(v).passwordSetupToken, password: VICTIM_PW });
    expect(set.statusCode).toBe(200);
    const org = await victim.post('/api/orgs', { name: 'Bar de la Víctima', businessType: 'bar' });
    expect(org.statusCode).toBe(201);
    const orgId = json(org).organization.id;
    expect((await victim.post(`/api/orgs/${orgId}/staff`, { name: 'Empleada de la víctima' })).statusCode).toBe(201);

    // 5. Después: el atacante sigue sin entrar con su contraseña.
    expect((await loginRes(V, ATTACKER_PW, attacker)).statusCode).toBe(401);
    // No pudo crear local, invitar ni vincular tablets: la víctima solo ve su local, sin miembros ajenos.
    const orgs = json(await victim.get('/api/orgs')).items.map((o: { name: string; role: string }) => [o.name, o.role]);
    expect(orgs).toEqual([['Bar de la Víctima', 'owner']]);
    const members = await db().selectFrom('memberships').select(['user_id']).where('organization_id', '=', orgId).execute();
    expect(members.map((m) => m.user_id)).toEqual([vId]);
    expect(await db().selectFrom('invitations').selectAll().execute()).toHaveLength(0);
    expect(await db().selectFrom('devices').selectAll().execute()).toHaveLength(0);
    // Su segunda cuenta no ve nada del local.
    expect((await attacker2.get(`/api/orgs/${orgId}/staff`)).statusCode).toBe(404);
    expect(json(await attacker2.get('/api/orgs')).items).toEqual([]);
    // Ninguna sesión de V que no sea la de la víctima, y ningún inicio de sesión del atacante en la auditoría.
    expect(await sessionsOf(vId)).toBe(1);
    expect((await audits('auth.login')).filter((a) => a.user_id === vId)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
describe('N3: la vinculación con el navegador del registro dura 2 horas', () => {
  it('la cookie de registro dura 2 h (Max-Age=7200) y el enlace guarda ese plazo', async () => {
    const c = new Client(ctx.app);
    const res = await register(c, 'dos-horas@example.com');
    expect(res.cookies.find((x) => x.name === VERIFY_COOKIE)).toMatchObject({ maxAge: 7200, httpOnly: true, secure: true, sameSite: 'Strict' });
    const t = await db().selectFrom('email_tokens').selectAll().where('purpose', '=', 'verify_email').executeTakeFirstOrThrow();
    const left = t.browser_binding_expires_at!.getTime() - Date.now();
    expect(left).toBeGreaterThan(7200_000 - 60_000);
    expect(left).toBeLessThanOrEqual(7200_000);
    // El enlace sigue durando 24 h.
    expect(t.expires_at.getTime() - Date.now()).toBeGreaterThan(23 * 3600_000);
  });

  it('pasadas las 2 h, el mismo navegador (con la cookie) se trata como otro: no entra y anula la contraseña', async () => {
    const c = new Client(ctx.app);
    await register(c, 'tarde@example.com');
    await db().updateTable('email_tokens').set({ browser_binding_expires_at: sql<Date>`now() - interval '1 second'` }).where('purpose', '=', 'verify_email').execute();
    expect(c.cookies.has(VERIFY_COOKIE)).toBe(true);
    const res = await c.post('/api/auth/verify-email', { token: tokenFromMail(ctx.mailer, 'tarde@example.com') });
    expect(json(res)).toMatchObject({ signedIn: false, passwordSetupRequired: true });
    expect(res.headers['set-cookie']).toBeUndefined();
    expect((await c.get('/api/account')).statusCode).toBe(401);
    expect((await userByEmail('tarde@example.com')).password_hash).toBeNull();
    expect((await audits('auth.email_verified'))[0]!.metadata).toEqual({ signedIn: false, browser: 'other', passwordCleared: true, bindingExpired: true });
  });

  it('un enlace reenviado hereda el plazo del registro (no lo alarga)', async () => {
    const c = new Client(ctx.app);
    await register(c, 'hereda@example.com');
    await db().updateTable('email_tokens').set({ browser_binding_expires_at: sql<Date>`now() + interval '5 minutes'` }).where('purpose', '=', 'verify_email').execute();
    const first = await db().selectFrom('email_tokens').select('browser_binding_expires_at').executeTakeFirstOrThrow();
    await c.post('/api/auth/resend-verification', { email: 'hereda@example.com' });
    const live = await db().selectFrom('email_tokens').select(['browser_binding_hash', 'browser_binding_expires_at']).where('used_at', 'is', null).executeTakeFirstOrThrow();
    expect(live.browser_binding_expires_at!.getTime()).toBe(first.browser_binding_expires_at!.getTime());
    expect(json(await c.post('/api/auth/verify-email', { token: tokenFromMail(ctx.mailer, 'hereda@example.com') }))).toMatchObject({ signedIn: true });
  });
});

// ---------------------------------------------------------------------------
describe('N2: una baja sobre una categoría ya desactivada no abre la ventana de /resubscribe', () => {
  it('r-api.mjs paso 7: Ajustes trial=false → resubscribe 403 → unsubscribe 200 → resubscribe sigue en 403', async () => {
    const c = new Client(ctx.app);
    await register(c, 'paso7@example.com');
    await c.post('/api/auth/verify-email', { token: tokenFromMail(ctx.mailer, 'paso7@example.com') });
    const u = await userByEmail('paso7@example.com');
    const token = unsubscribeToken(ctx.config.emailLinkKey, u.id, 'trial');
    expect(json(await c.patch('/api/account/email-preferences', { trial: false })).preferences.trial).toBe(false);
    const evil = new Client(ctx.app, { origin: 'https://evil.example' }, false);
    const re1 = await evil.post('/api/email/resubscribe', { token });
    expect(re1.statusCode).toBe(403);
    expect(json(re1).error.code).toBe('RESUBSCRIBE_REQUIRES_LOGIN');
    const un = await evil.post('/api/email/unsubscribe', { token });
    expect(un.statusCode).toBe(200);
    expect(json(un)).toMatchObject({ category: 'trial', enabled: false });
    const re2 = await evil.post('/api/email/resubscribe', { token });
    expect(re2.statusCode).toBe(403);
    expect(json(re2).error.code).toBe('RESUBSCRIBE_REQUIRES_LOGIN');
    expect(json(await c.get('/api/account/email-preferences')).preferences.trial).toBe(false);
    expect(await db().selectFrom('email_link_unsubscribes').selectAll().execute()).toHaveLength(0);
  });

  it('una baja repetida no renueva la ventana; la baja que sí desactiva la abre como antes', async () => {
    const c = new Client(ctx.app);
    await register(c, 'renueva@example.com');
    await c.post('/api/auth/verify-email', { token: tokenFromMail(ctx.mailer, 'renueva@example.com') });
    const u = await userByEmail('renueva@example.com');
    const token = unsubscribeToken(ctx.config.emailLinkKey, u.id, 'alerts');
    const anon = new Client(ctx.app);
    await anon.post('/api/email/unsubscribe', { token });
    expect(await db().selectFrom('email_link_unsubscribes').selectAll().execute()).toHaveLength(1);
    await db().updateTable('email_link_unsubscribes').set({ unsubscribed_at: sql<Date>`now() - interval '16 minutes'` }).execute();
    // Otra baja con el enlace (ya estaba desactivada): no reabre el plazo.
    expect((await anon.post('/api/email/unsubscribe', { token })).statusCode).toBe(200);
    expect((await anon.post('/api/email/resubscribe', { token })).statusCode).toBe(403);
    // Reactivada en Ajustes y otra baja con el enlace: esa sí abre la ventana.
    await c.patch('/api/account/email-preferences', { alerts: true });
    await anon.post('/api/email/unsubscribe', { token });
    expect(json(await anon.post('/api/email/resubscribe', { token }))).toMatchObject({ enabled: true });
  });
});
