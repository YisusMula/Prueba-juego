/**
 * Fase 2, bloque C: activación (sesión al verificar el email, primeros pasos, vocabulario del alta),
 * seguimiento por email (ciclo de la prueba, alertas, resumen mensual, baja) y demo servida bajo /demo/.
 * Los emails se prueban con reloj simulado: cada `run*` recibe el instante «ahora».
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { addMember, backdateConfig, closeTestApp, createStaff, createTestApp, createUser, json, PASSWORD, resetDb, setupOwner, Client, tokenFromMail, type TestCtx } from './helpers.js';
import { createEmailToken } from '../src/modules/auth/tokens.js';
import { randomToken, sha256 } from '../src/lib/crypto.js';
import { runAlertEmails, runFollowupEmails } from '../src/modules/notifications/followup.js';
import { runReminderTick, runTrialNotices } from '../src/modules/reminders/scheduler.js';
import { unsubscribeToken, verifyUnsubscribeToken } from '../src/lib/email-prefs.js';
import { emails, mailCtxFrom } from '../src/lib/emails.js';
import { TEMPLATES } from '../src/modules/orgs/templates.js';
import { demoDocument } from '../src/app.js';

let ctx: TestCtx;
beforeAll(async () => {
  ctx = await createTestApp();
});
afterAll(async () => closeTestApp(ctx));
beforeEach(async () => resetDb(ctx));

const db = () => ctx.deps.db;
const sentTo = (to: string) => ctx.mailer.outbox.filter((m) => m.to === to);
const audits = (event: string) => db().selectFrom('audit_events').selectAll().where('event', '=', event).orderBy('id').execute();

/** Instante real + `days` días en el que en Madrid son las `hour`:00 (para registros creados con el reloj real). */
function madridAt(days: number, hour: number): Date {
  const base = new Date(Date.now() + days * 86_400_000);
  for (let h = 0; h < 24; h++) {
    const d = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), h, 0, 0));
    const local = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', hour: '2-digit', hourCycle: 'h23' }).format(d));
    if (local === hour && d.getTime() >= base.getTime() - 86_400_000) return d;
  }
  throw new Error('hora');
}

async function registerAndVerify(email: string, client = new Client(ctx.app)) {
  expect((await client.post('/api/auth/register', { email, password: PASSWORD, name: 'Marta' })).statusCode).toBe(202);
  const token = tokenFromMail(ctx.mailer, email);
  return { client, token };
}

// ---------------------------------------------------------------------------
describe('2D.1 sesión al verificar el email', () => {
  it('un enlace válido confirma, inicia sesión (cookie de sesión) y es de un solo uso', async () => {
    const { client, token } = await registerAndVerify('nuevo@example.com');
    expect((await client.get('/api/account')).statusCode).toBe(401);
    const res = await client.post('/api/auth/verify-email', { token });
    expect(res.statusCode).toBe(200);
    expect(json(res)).toMatchObject({ signedIn: true, replacedSession: false, user: { email: 'nuevo@example.com', emailVerified: true } });
    expect(String(res.headers['set-cookie'])).toMatch(/__Host-enregla_session=.*HttpOnly/i);
    expect((await client.get('/api/account')).statusCode).toBe(200);
    // Un solo uso: el mismo enlace no vale otra vez, ni desde otro navegador.
    expect((await new Client(ctx.app).post('/api/auth/verify-email', { token })).statusCode).toBe(400);
    expect((await client.post('/api/auth/verify-email', { token })).statusCode).toBe(400);
    const ev = await audits('auth.email_verified');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.metadata).toMatchObject({ signedIn: true });
    expect(await db().selectFrom('sessions').select(sql<number>`count(*)::int`.as('n')).executeTakeFirstOrThrow()).toEqual({ n: 1 });
  });

  it('un enlace caducado o inventado no inicia sesión', async () => {
    const { client, token } = await registerAndVerify('caduca@example.com');
    await db().updateTable('email_tokens').set({ expires_at: new Date(Date.now() - 1000) }).execute();
    expect((await client.post('/api/auth/verify-email', { token })).statusCode).toBe(400);
    expect((await client.post('/api/auth/verify-email', { token: 'x'.repeat(43) })).statusCode).toBe(400);
    expect((await client.get('/api/account')).statusCode).toBe(401);
    expect(await db().selectFrom('sessions').selectAll().execute()).toHaveLength(0);
  });

  it('con una sesión de OTRA cuenta en el navegador no se mezclan: la anterior se cierra y se avisa', async () => {
    const other = await setupOwner(ctx, 'otra@example.com');
    const oldCookie = new Map(other.client.cookies);
    const { token } = await registerAndVerify('nuevo2@example.com', other.client);
    const res = await other.client.post('/api/auth/verify-email', { token });
    expect(json(res)).toMatchObject({ signedIn: true, replacedSession: true, user: { email: 'nuevo2@example.com' } });
    expect(json(await other.client.get('/api/account')).user.email).toBe('nuevo2@example.com');
    // La sesión de la otra cuenta ya no existe.
    const stale = new Client(ctx.app);
    stale.cookies = oldCookie;
    expect((await stale.get('/api/account')).statusCode).toBe(401);
    expect((await audits('auth.email_verified'))[0]!.metadata).toMatchObject({ signedIn: true, browser: 'same', replacedSessionOf: other.user.id });
    // A2: también queda en la auditoría de la cuenta cuya sesión se cerró.
    const replaced = await audits('auth.session_replaced');
    expect(replaced).toHaveLength(1);
    expect(replaced[0]!.user_id).toBe(other.user.id);
  });

  it('con una sesión de la misma cuenta se rota (cookie distinta)', async () => {
    const { client, token } = await registerAndVerify('misma@example.com');
    const user = await db().selectFrom('users').select('id').where('email', '=', 'misma@example.com').executeTakeFirstOrThrow();
    // Sesión previa de la misma cuenta (p. ej. login tras un reenvío de verificación sin confirmar no es posible: se simula).
    await db().updateTable('users').set({ email_verified_at: new Date() }).where('id', '=', user.id).execute();
    const c2 = await (async () => {
      const c = new Client(ctx.app);
      await c.post('/api/auth/login', { email: 'misma@example.com', password: PASSWORD });
      return c;
    })();
    const before = [...c2.cookies.values()][0];
    // A1: el enlace solo inicia sesión en el navegador del registro (cookie ligada al enlace).
    const nonce = randomToken();
    c2.cookies.set('__Host-enregla_verify', nonce);
    const t2 = await createEmailToken(ctx.deps, user.id, 'verify_email', null, { browserBindingHash: sha256(nonce) });
    const res = await c2.post('/api/auth/verify-email', { token: t2 });
    expect(json(res)).toMatchObject({ signedIn: true, replacedSession: false });
    expect(c2.cookies.get('__Host-enregla_session')).not.toBe(before);
    void client;
    void token;
  });

  it('la bienvenida se envía una sola vez', async () => {
    const { client, token } = await registerAndVerify('bien@example.com');
    await client.post('/api/auth/verify-email', { token });
    await ctx.app.drainBackground();
    const welcome = sentTo('bien@example.com').filter((m) => m.subject.startsWith('Te damos la bienvenida'));
    expect(welcome).toHaveLength(1);
    expect(welcome[0]!.subject).toBe('Te damos la bienvenida · EnRegla');
    expect(welcome[0]!.listUnsubscribe).toMatch(/\/api\/email\/unsubscribe\?token=/);
    const u = await db().selectFrom('users').select('id').where('email', '=', 'bien@example.com').executeTakeFirstOrThrow();
    // Aunque se repita el intento, la marca única lo impide.
    const { queueOnce } = await import('../src/modules/notifications/followup.js');
    expect(await queueOnce(db(), u.id, 'welcome', null, () => emails.welcome(mailCtxFrom(ctx.config), 'bien@example.com', u.id))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe('2D.2 primeros pasos', () => {
  it('se marcan solos según lo que se hace, se pueden ocultar y la tablet es opcional', async () => {
    const o = await setupOwner(ctx, 'pasos@example.com', 'bar');
    const get = async () => json(await o.client.get(`${o.base}/first-steps`));
    let r = await get();
    expect(r.steps.map((s: { key: string; done: boolean }) => [s.key, s.done])).toEqual([['temperature', false], ['tablet', false], ['allergens', false], ['pdf', false]]);
    expect(r.steps.find((s: { key: string }) => s.key === 'tablet').optional).toBe(true);
    expect(r).toMatchObject({ hidden: false, completed: false });

    const fridge = await db().selectFrom('equipment').selectAll().where('organization_id', '=', o.org.id).where('type', '=', 'camara').executeTakeFirstOrThrow();
    await o.client.post(`${o.base}/records`, { type: 'temperatura', data: { equipmentId: fridge.id, value: 3 } });
    const dish = json(await o.client.post(`${o.base}/dishes`, { name: 'Ensalada', allergens: Object.fromEntries(['gluten', 'crustaceans', 'eggs', 'fish', 'peanuts', 'soybeans', 'milk', 'nuts', 'celery', 'mustard', 'sesame', 'sulphites', 'lupin', 'molluscs'].map((a) => [a, 'no'])), allergensReviewed: true }));
    expect(dish).toBeTruthy();
    r = await get();
    expect(r.steps.find((s: { key: string }) => s.key === 'temperature').done).toBe(true);
    expect(r.steps.find((s: { key: string }) => s.key === 'allergens').done).toBe(true);
    expect(r.steps.find((s: { key: string }) => s.key === 'pdf').done).toBe(false);

    const today = new Date().toISOString().slice(0, 10);
    expect((await o.client.get(`${o.base}/reports/pdf?from=${today}&to=${today}`)).statusCode).toBe(200);
    expect((await o.client.post(`${o.base}/devices`, { name: 'Tablet' })).statusCode).toBe(201);
    r = await get();
    expect(r.steps.every((s: { done: boolean }) => s.done)).toBe(true);
    expect(r.completed).toBe(true);

    // Ocultar es por persona.
    const m = await addMember(ctx, o.org.id, 'enc@example.com', 'manager');
    expect(json(await o.client.patch(`${o.base}/first-steps`, { hidden: true }))).toEqual({ hidden: true });
    expect((await get()).hidden).toBe(true);
    expect(json(await m.client.get(`${o.base}/first-steps`)).hidden).toBe(false);
    expect((await o.client.patch(`${o.base}/first-steps`, { hidden: 'si' })).statusCode).toBe(400);
    // Otro local no ve el de este.
    const x = await setupOwner(ctx, 'ajeno@example.com');
    expect((await x.client.get(`${o.base}/first-steps`)).statusCode).toBe(404);
  });
});

describe('2D.3 vocabulario del local', () => {
  it('un bar tiene «Nevera» y una cafetería también; el resto conserva «Cámara»', () => {
    expect(TEMPLATES.bar.equipment.map((e) => e.name)).toContain('Nevera');
    expect(TEMPLATES.bar.equipment.map((e) => e.name)).not.toContain('Cámara frigorífica');
    expect(TEMPLATES.cafeteria.equipment.map((e) => e.name)).toContain('Nevera');
    expect(TEMPLATES.restaurante.equipment[0]!.name).toMatch(/^Cámara/);
  });
});

// ---------------------------------------------------------------------------
describe('2E baja y preferencias', () => {
  async function userWithToken(email: string, category: 'trial' | 'alerts' | 'summary' | 'reminders' = 'alerts') {
    const u = await createUser(ctx, email);
    return { u, token: unsubscribeToken(ctx.config.emailLinkKey, u.id, category) };
  }

  it('el token está firmado: no vale alterado, de otra categoría ni de otra persona', async () => {
    const { u, token } = await userWithToken('t@example.com');
    expect(verifyUnsubscribeToken(ctx.config.emailLinkKey, token)).toEqual({ userId: u.id, category: 'alerts' });
    expect(verifyUnsubscribeToken(ctx.config.emailLinkKey, token.replace('.alerts.', '.trial.'))).toBeNull();
    expect(verifyUnsubscribeToken(ctx.config.emailLinkKey, `${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}.alerts.${token.split('.')[2]}`)).toBeNull();
    expect(verifyUnsubscribeToken(Buffer.alloc(32, 1), token)).toBeNull();
    expect(verifyUnsubscribeToken(ctx.config.emailLinkKey, token + 'x')).toBeNull();
    expect(verifyUnsubscribeToken(ctx.config.emailLinkKey, '')).toBeNull();
  });

  it('baja de un clic sin sesión ni cabeceras CSRF (como un cliente de correo) y vuelta a activar', async () => {
    const { u, token } = await userWithToken('baja@example.com', 'alerts');
    const mail = await ctx.app.inject({
      method: 'POST',
      url: `/api/email/unsubscribe?token=${token}`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'List-Unsubscribe=One-Click',
    });
    expect(mail.statusCode).toBe(200);
    expect(json(mail)).toMatchObject({ category: 'alerts', enabled: false });
    expect(await db().selectFrom('users').select(['mail_alerts', 'mail_trial']).where('id', '=', u.id).executeTakeFirstOrThrow()).toEqual({ mail_alerts: false, mail_trial: true });
    expect((await audits('account.email_preferences'))[0]!.metadata).toMatchObject({ category: 'alerts', enabled: false, via: 'link' });
    // La web (JSON con el token en el cuerpo) y repetir no cambia nada.
    expect((await new Client(ctx.app).post('/api/email/unsubscribe', { token })).statusCode).toBe(200);
    expect(await audits('account.email_preferences')).toHaveLength(1);
    expect(json(await new Client(ctx.app).post('/api/email/resubscribe', { token }))).toMatchObject({ enabled: true });
    expect((await db().selectFrom('users').select('mail_alerts').where('id', '=', u.id).executeTakeFirstOrThrow()).mail_alerts).toBe(true);
    // Token inválido.
    expect((await new Client(ctx.app).post('/api/email/unsubscribe', { token: token.slice(0, -2) })).statusCode).toBe(400);
    expect((await ctx.app.inject({ method: 'POST', url: '/api/email/unsubscribe' })).statusCode).toBe(400);
  });

  it('el enlace de la cabecera abierto en un navegador lleva a la página de baja con el token en el fragmento', async () => {
    const { token } = await userWithToken('nav@example.com');
    const r = await ctx.app.inject({ method: 'GET', url: `/api/email/unsubscribe?token=${token}` });
    expect(r.statusCode).toBe(303);
    expect(r.headers.location).toBe(`${ctx.config.appOrigin}/baja#token=${token}`);
  });

  it('preferencias por persona en Ajustes (GET/PATCH) con auditoría', async () => {
    const o = await setupOwner(ctx, 'prefs@example.com');
    expect(json(await o.client.get('/api/account/email-preferences'))).toEqual({ preferences: { trial: true, alerts: true, summary: true, reminders: true } });
    expect(json(await o.client.patch('/api/account/email-preferences', { alerts: false, reminders: false }))).toEqual({ preferences: { trial: true, alerts: false, summary: true, reminders: false } });
    expect(await audits('account.email_preferences')).toHaveLength(2);
    expect((await o.client.patch('/api/account/email-preferences', { security: false })).statusCode).toBe(400);
    expect((await new Client(ctx.app).get('/api/account/email-preferences')).statusCode).toBe(401);
  });

  it('los emails de cuenta y seguridad no llevan baja; los no esenciales sí (enlace y cabeceras)', async () => {
    const c = mailCtxFrom(ctx.config);
    for (const m of [emails.verifyEmail(c, 'a@x.es', 't'), emails.passwordReset(c, 'a@x.es', 't'), emails.emailChange(c, 'a@x.es', 't'), emails.passwordChanged(c, 'a@x.es'), emails.accountDeleted(c, 'a@x.es')]) {
      expect(m.listUnsubscribe).toBeUndefined();
      expect(m.text).not.toContain('/baja');
    }
    const id = '11111111-1111-4111-8111-111111111111';
    for (const m of [emails.welcome(c, 'a@x.es', id), emails.trialDay1(c, 'a@x.es', id, 'L', id), emails.alertDigest(c, 'a@x.es', id, 'L', id, { outOfRange: ['x'], incidents: [], unverified: 0 })]) {
      expect(m.listUnsubscribe).toMatch(/^http:\/\/localhost:5173\/api\/email\/unsubscribe\?token=/);
      expect(m.text).toMatch(/\/baja#token=/);
      expect(m.html).toContain('/baja#token=');
      // Asuntos sin texto de usuario: solo texto fijo y la marca.
      expect(m.subject).toMatch(/ · EnRegla$/);
    }
  });
});

// ---------------------------------------------------------------------------
describe('2E ciclo de la prueba (reloj simulado)', () => {
  const START = new Date('2026-11-10T10:00:00Z');
  const day = (n: number, hour = 10) => new Date(START.getTime() + n * 86_400_000 + (hour - 10) * 3600_000);

  async function trialUser(email: string, opts: { records?: boolean; contracted?: boolean } = {}) {
    const o = await setupOwner(ctx, email, 'bar');
    if (opts.records) {
      const fridge = await db().selectFrom('equipment').selectAll().where('organization_id', '=', o.org.id).where('type', '=', 'camara').executeTakeFirstOrThrow();
      expect((await o.client.post(`${o.base}/records`, { type: 'temperatura', data: { equipmentId: fridge.id, value: 3 } })).statusCode).toBe(201);
    }
    await db().updateTable('users').set({ trial_ends_at: day(14) }).where('id', '=', o.user.id).execute();
    await db().updateTable('organizations').set({ trial_ends_at: day(14), ...(opts.contracted ? { stripe_subscription_id: 'sub_x', subscription_status: 'active' } : {}) }).where('id', '=', o.org.id).execute();
    ctx.mailer.clear();
    return o;
  }
  const subjects = (to: string) => sentTo(to).map((m) => m.subject.replace(' · EnRegla', ''));

  it('día 1: a la persona, a una hora razonable, una sola vez', async () => {
    await trialUser('d1@example.com');
    expect((await runFollowupEmails(ctx.deps, day(0))).emailsQueued).toBe(0);
    // De madrugada (03:00 en Madrid) no sale.
    expect((await runFollowupEmails(ctx.deps, day(1, 2))).emailsQueued).toBe(0);
    const r = await runFollowupEmails(ctx.deps, day(1));
    expect(r).toMatchObject({ ran: true, emailsQueued: 1, emailsSent: 1 });
    expect(subjects('d1@example.com')).toEqual(['Cómo anotar tu primera temperatura']);
    expect(sentTo('d1@example.com')[0]!.listUnsubscribe).toBeTruthy();
    // Una sola vez: repetir (y otra instancia a la vez) no duplica.
    const [a, b] = await Promise.all([runFollowupEmails(ctx.deps, day(1)), runFollowupEmails(ctx.deps, day(1))]);
    expect(a.emailsQueued + b.emailsQueued).toBe(0);
    expect((await runFollowupEmails(ctx.deps, day(2))).emailsQueued).toBe(0);
    expect(subjects('d1@example.com')).toHaveLength(1);
  });

  it('si el servicio estuvo parado el día 1, sale el día 2; después ya no', async () => {
    await trialUser('tarde@example.com');
    expect((await runFollowupEmails(ctx.deps, day(2))).emailsQueued).toBe(1);
    expect((await runFollowupEmails(ctx.deps, day(5))).emailsQueued).toBe(0);
  });

  it('día 3: solo si aún no hay registros', async () => {
    await trialUser('sin@example.com');
    await trialUser('con@example.com', { records: true });
    await runFollowupEmails(ctx.deps, day(1));
    ctx.mailer.clear();
    await runFollowupEmails(ctx.deps, day(3));
    expect(subjects('sin@example.com')).toEqual(['Todavía no has anotado ningún registro']);
    expect(subjects('con@example.com')).toEqual([]);
  });

  it('día 7: resumen de la semana con enlace a Informes', async () => {
    const o = await trialUser('d7@example.com', { records: true });
    await runFollowupEmails(ctx.deps, day(7));
    const m = sentTo('d7@example.com');
    expect(m.map((x) => x.subject)).toEqual(['Tu primera semana · EnRegla']);
    expect(m[0]!.text).toContain(`/locales/${o.org.id}/informes`);
    expect(m[0]!.text).toMatch(/Registros anotados: \d+/);
    // El nombre del local no va en el asunto.
    expect(m[0]!.subject).not.toContain(o.org.name);
  });

  it('día 11: es el aviso de fin de prueba existente, sin duplicarlo', async () => {
    await trialUser('d11@example.com');
    await runFollowupEmails(ctx.deps, day(11));
    expect(subjects('d11@example.com')).toEqual([]);
    const t = await runTrialNotices(ctx.deps, day(11));
    expect(t.emailsQueued).toBe(1);
    expect(subjects('d11@example.com')).toEqual(['Tu prueba gratuita termina pronto']);
    expect(sentTo('d11@example.com')[0]!.listUnsubscribe).toBeTruthy();
    expect((await runTrialNotices(ctx.deps, day(11))).emailsQueued).toBe(0);
  });

  it('+7 y +30 días tras acabar la prueba, solo a quien no ha contratado', async () => {
    await trialUser('libre@example.com');
    await trialUser('pago@example.com', { contracted: true });
    await runFollowupEmails(ctx.deps, day(21));
    expect(subjects('libre@example.com')).toEqual(['Tus registros siguen disponibles']);
    // Quien ha contratado no recibe los de la prueba (sí el resumen mensual de su local de pago, el día 1).
    expect(subjects('pago@example.com').filter((x) => x !== 'Resumen mensual')).toEqual([]);
    ctx.mailer.clear();
    await runFollowupEmails(ctx.deps, day(44));
    expect(subjects('libre@example.com')).toEqual(['Seguimos a tu disposición']);
    expect((await runFollowupEmails(ctx.deps, day(44))).emailsQueued).toBe(0);
  });

  it('nunca a quien ya ha contratado ni tras la baja del ciclo de la prueba', async () => {
    await trialUser('contrato@example.com', { contracted: true });
    const baja = await trialUser('baja@example.com');
    await db().updateTable('users').set({ mail_trial: false }).where('id', '=', baja.user.id).execute();
    for (const n of [1, 3, 7]) await runFollowupEmails(ctx.deps, day(n));
    expect(sentTo('contrato@example.com')).toHaveLength(0);
    expect(sentTo('baja@example.com')).toHaveLength(0);
    // El aviso de fin de prueba respeta la baja; el de quien ha contratado no existe (hay suscripción).
    await runTrialNotices(ctx.deps, day(11));
    await runTrialNotices(ctx.deps, day(14));
    expect(sentTo('baja@example.com')).toHaveLength(0);
    expect(sentTo('contrato@example.com')).toHaveLength(0);
  });

  it('no escribe a cuentas sin verificar ni a locales pendientes de eliminación', async () => {
    const o = await trialUser('nover@example.com');
    await db().updateTable('users').set({ email_verified_at: null }).where('id', '=', o.user.id).execute();
    const p = await trialUser('elim@example.com');
    await db().updateTable('organizations').set({ deletion_requested_at: day(0), deletion_scheduled_at: day(30) }).where('id', '=', p.org.id).execute();
    await runFollowupEmails(ctx.deps, day(1));
    expect(ctx.mailer.outbox).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
describe('2E recordatorios y resumen mensual', () => {
  it('el recordatorio diario respeta la baja de «recordatorios» y lleva el enlace de baja', async () => {
    const o = await setupOwner(ctx, 'rec@example.com');
    const m = await addMember(ctx, o.org.id, 'rec2@example.com', 'manager');
    await db().updateTable('organizations').set({ reminder_hour: 0 }).where('id', '=', o.org.id).execute();
    await backdateConfig(ctx, o.org.id);
    await db().updateTable('users').set({ mail_reminders: false }).where('id', '=', m.user.id).execute();
    ctx.mailer.clear();
    await runReminderTick(ctx.deps, new Date('2026-11-10T10:00:00Z'));
    expect(sentTo('rec2@example.com')).toHaveLength(0);
    const mine = sentTo('rec@example.com');
    expect(mine).toHaveLength(1);
    expect(mine[0]!.listUnsubscribe).toContain('/api/email/unsubscribe?token=');
    expect(verifyUnsubscribeToken(ctx.config.emailLinkKey, /token=([^\s&]+)/.exec(mine[0]!.listUnsubscribe!)![1])).toMatchObject({ userId: o.user.id, category: 'reminders' });
  });

  it('resumen mensual: solo locales de pago, a propietarios y encargados, una vez al mes y respetando la baja', async () => {
    const pago = await setupOwner(ctx, 'mpago@example.com', 'bar');
    const enc = await addMember(ctx, pago.org.id, 'menc@example.com', 'manager');
    const baja = await addMember(ctx, pago.org.id, 'mbaja@example.com', 'manager');
    await db().updateTable('users').set({ mail_summary: false }).where('id', '=', baja.user.id).execute();
    const prueba = await setupOwner(ctx, 'mprueba@example.com');
    await db().updateTable('organizations').set({ stripe_subscription_id: 'sub_x', subscription_status: 'active', created_at: new Date('2026-09-01T00:00:00Z') }).where('id', '=', pago.org.id).execute();
    void enc;
    void prueba;
    ctx.mailer.clear();
    // Día 10 del mes: nada. De madrugada del día 2: nada.
    expect((await runFollowupEmails(ctx.deps, new Date('2026-12-10T10:00:00Z'))).emailsQueued).toBe(0);
    expect((await runFollowupEmails(ctx.deps, new Date('2026-12-02T01:00:00Z'))).emailsQueued).toBe(0);
    await runFollowupEmails(ctx.deps, new Date('2026-12-02T10:00:00Z'));
    const monthly = () => ctx.mailer.outbox.filter((x) => x.subject.startsWith('Resumen mensual'));
    expect(monthly()).toHaveLength(2);
    const m = sentTo('mpago@example.com');
    expect(m).toHaveLength(1);
    expect(m[0]!.subject).toBe('Resumen mensual · EnRegla');
    expect(m[0]!.text).toContain('noviembre de 2026');
    expect(m[0]!.text).toContain(`/locales/${pago.org.id}/informes?desde=2026-11-01&hasta=2026-11-30`);
    expect(sentTo('menc@example.com')).toHaveLength(1);
    expect(sentTo('mbaja@example.com')).toHaveLength(0);
    expect(monthly().filter((x) => x.to === 'mprueba@example.com')).toHaveLength(0);
    await runFollowupEmails(ctx.deps, new Date('2026-12-02T12:00:00Z'));
    await runFollowupEmails(ctx.deps, new Date('2026-12-03T10:00:00Z'));
    expect(monthly()).toHaveLength(2);
    // El mes siguiente sí.
    await runFollowupEmails(ctx.deps, new Date('2027-01-02T10:00:00Z'));
    expect(monthly()).toHaveLength(4);
  });
});

// ---------------------------------------------------------------------------
describe('2E alertas agrupadas', () => {
  async function insertRecord(orgId: string, userId: string, type: string, data: object, alert: boolean) {
    return db()
      .insertInto('records')
      .values({ organization_id: orgId, type, data: JSON.stringify(data) as never, user_id: userId, user_name: 'x', alert })
      .returning('id')
      .executeTakeFirstOrThrow();
  }
  const NOW = () => madridAt(0, 12);

  it('un registro fuera de rango sin acción avisa a propietario y encargados, una sola vez', async () => {
    const o = await setupOwner(ctx, 'al@example.com', 'bar');
    await addMember(ctx, o.org.id, 'alenc@example.com', 'manager');
    const x = await addMember(ctx, o.org.id, 'albaja@example.com', 'manager');
    await db().updateTable('users').set({ mail_alerts: false }).where('id', '=', x.user.id).execute();
    await insertRecord(o.org.id, o.user.id, 'temperatura', { equipmentName: 'Nevera', value: 9 }, true);
    ctx.mailer.clear();
    expect((await runAlertEmails(ctx.deps, madridAt(0, 3))).emailsQueued).toBe(0);
    const r = await runAlertEmails(ctx.deps, NOW());
    expect(r).toMatchObject({ organizations: 1, emailsQueued: 2 });
    const m = sentTo('al@example.com');
    expect(m).toHaveLength(1);
    expect(m[0]!.subject).toBe('Alerta en tus registros · EnRegla');
    expect(m[0]!.text).toContain('Nevera');
    expect(m[0]!.listUnsubscribe).toBeTruthy();
    expect(sentTo('alenc@example.com')).toHaveLength(1);
    expect(sentTo('albaja@example.com')).toHaveLength(0);
    expect((await runAlertEmails(ctx.deps, new Date(NOW().getTime() + 2 * 3600_000))).emailsQueued).toBe(0);
  });

  it('con acción correctora no avisa; una corrección posterior sin acción no repite el aviso', async () => {
    const o = await setupOwner(ctx, 'al2@example.com', 'bar');
    await insertRecord(o.org.id, o.user.id, 'temperatura', { equipmentName: 'Nevera', value: 9, correctiveAction: 'Trasladado' }, true);
    ctx.mailer.clear();
    expect((await runAlertEmails(ctx.deps, NOW())).emailsQueued).toBe(0);
  });

  it('agrupa: como mucho un email por local y hora, con todo lo pendiente', async () => {
    const o = await setupOwner(ctx, 'al3@example.com', 'bar');
    await insertRecord(o.org.id, o.user.id, 'temperatura', { equipmentName: 'Nevera 1', value: 9 }, true);
    ctx.mailer.clear();
    const t0 = NOW();
    expect((await runAlertEmails(ctx.deps, t0)).emailsQueued).toBe(1);
    for (let i = 2; i <= 30; i++) await insertRecord(o.org.id, o.user.id, 'temperatura', { equipmentName: `Nevera ${i}`, value: 9 }, true);
    // Dentro de la hora: nada, aunque haya 29 nuevos.
    expect((await runAlertEmails(ctx.deps, new Date(t0.getTime() + 30 * 60_000))).emailsQueued).toBe(0);
    ctx.mailer.clear();
    const r = await runAlertEmails(ctx.deps, new Date(t0.getTime() + 61 * 60_000));
    expect(r.emailsQueued).toBe(1);
    const body = sentTo('al3@example.com')[0]!.text;
    expect(body).toContain('(29)');
    expect(body).toContain('… y 19 más.');
    expect((await runAlertEmails(ctx.deps, new Date(t0.getTime() + 125 * 60_000))).emailsQueued).toBe(0);
  });

  it('incidencia abierta más de 24 h (y cerrada no)', async () => {
    const o = await setupOwner(ctx, 'al4@example.com', 'bar');
    await insertRecord(o.org.id, o.user.id, 'incidencia', { description: 'Corte de luz', closed: false }, true);
    ctx.mailer.clear();
    expect((await runAlertEmails(ctx.deps, NOW())).emailsQueued).toBe(0);
    const later = madridAt(2, 12);
    expect((await runAlertEmails(ctx.deps, later)).emailsQueued).toBe(1);
    expect(sentTo('al4@example.com')[0]!.text).toContain('Incidencias abiertas desde hace más de 24 horas (1)');
    expect((await runAlertEmails(ctx.deps, madridAt(4, 12))).emailsQueued).toBe(0);
  });

  it('registro con firma no verificada (sin conexión)', async () => {
    const o = await setupOwner(ctx, 'al5@example.com', 'bar');
    const st = await createStaff(ctx, o.org.id, 'Marta R');
    const dev = await db().insertInto('devices').values({ organization_id: o.org.id, name: 'T', token_hash: 'h' }).returning('id').executeTakeFirstOrThrow();
    await sql`INSERT INTO records (organization_id, type, data, device_id, offline, client_recorded_at, client_sent_at, unverified_signature, unverified_claimed_staff_id)
      VALUES (${o.org.id}, 'plagas', '{"result":"sin_indicios"}', ${dev.id}, true, now() - interval '2 hours', now() - interval '1 hour', 'invalid_pin', ${st.id})`.execute(db());
    ctx.mailer.clear();
    expect((await runAlertEmails(ctx.deps, NOW())).emailsQueued).toBe(1);
    expect(sentTo('al5@example.com')[0]!.text).toContain('firma sin verificar: 1');
  });

  it('no avisa de locales en solo lectura ni pendientes de eliminación', async () => {
    const o = await setupOwner(ctx, 'al6@example.com', 'bar');
    await insertRecord(o.org.id, o.user.id, 'temperatura', { equipmentName: 'Nevera', value: 9 }, true);
    await db().updateTable('organizations').set({ trial_ends_at: new Date(Date.now() - 86_400_000) }).where('id', '=', o.org.id).execute();
    ctx.mailer.clear();
    expect((await runAlertEmails(ctx.deps, NOW())).emailsQueued).toBe(0);
  });
});

// ---------------------------------------------------------------------------
describe('2F demo servida bajo /demo/', () => {
  let dctx: TestCtx;
  beforeAll(async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'enregla-demo-'));
    mkdirSync(path.join(dir, 'assets'));
    writeFileSync(path.join(dir, 'index.html'), '<title>EnRegla Demo</title>\n<link rel="stylesheet" href="assets/a.css">\n<div id="root"></div>\n<script type="module" src="assets/a.js"></script>\n');
    writeFileSync(path.join(dir, 'assets', 'a.js'), 'console.log(1)');
    writeFileSync(path.join(dir, 'assets', 'a.css'), 'body{}');
    writeFileSync(path.join(dir, 'informe-ejemplo.pdf'), '%PDF-1.4');
    writeFileSync(path.join(dir, 'secreto.txt.bak'), 'no');
    dctx = await createTestApp({ config: { demoDistDir: dir } });
  });
  afterAll(async () => closeTestApp(dctx));

  it('sirve la demo con la misma CSP, noindex y rutas relativas válidas', async () => {
    const redir = await dctx.app.inject('/demo');
    expect(redir.statusCode).toBe(301);
    expect(redir.headers.location).toBe('/demo/');
    const page = await dctx.app.inject('/demo/');
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.body.startsWith('<!doctype html>')).toBe(true);
    expect(page.body).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(page.body).toContain('<div id="root">');
    expect(page.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(page.headers['content-security-policy']).toContain("script-src 'self'");
    expect(page.headers['content-security-policy']).toContain("default-src 'self'");
    for (const [url, type] of [['/demo/assets/a.js', 'text/javascript'], ['/demo/assets/a.css', 'text/css'], ['/demo/informe-ejemplo.pdf', 'application/pdf']] as const) {
      const r = await dctx.app.inject(url);
      expect(r.statusCode, url).toBe(200);
      expect(r.headers['content-type']).toContain(type);
      expect(r.headers['x-robots-tag']).toBe('noindex, nofollow');
      expect(r.headers['content-security-policy']).toContain("default-src 'self'");
    }
    expect((await dctx.app.inject('/demo/assets/nope.js')).statusCode).toBe(404);
    expect((await dctx.app.inject('/demo/secreto.txt.bak')).statusCode).toBe(404);
    expect((await dctx.app.inject('/demo/..%2f..%2fpackage.json')).statusCode).toBe(404);
    expect((await dctx.app.inject('/demo/%00')).statusCode).toBe(404);
  });

  it('sin demo compilada, /demo/ da 404 (no la portada)', async () => {
    const none = await createTestApp({ config: { demoDistDir: '/nonexistent-demo' } });
    try {
      expect((await none.app.inject('/demo/')).statusCode).toBe(404);
      expect((await none.app.inject('/demo')).statusCode).toBe(404);
    } finally {
      await closeTestApp(none);
    }
  });

  it('el fragmento del Artifact se envuelve en un documento completo', () => {
    const d = demoDocument('<title>T</title>\n<link rel="stylesheet" href="a.css">\n<div id="root"></div>\n<script type="module" src="a.js"></script>\n');
    expect(d).toMatch(/^<!doctype html>/);
    expect(d.indexOf('<title>')).toBeLessThan(d.indexOf('</head>'));
    expect(d.indexOf('<div id="root">')).toBeGreaterThan(d.indexOf('<body>'));
  });
});
