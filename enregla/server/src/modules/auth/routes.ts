import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import * as S from '../../schemas/index.js';
import { parse } from '../../http/validation.js';
import { requireUser } from '../../http/guards.js';
import { AppError, invalidToken, conflict } from '../../lib/errors.js';
import { enforce } from '../../lib/rate-limit.js';
import { checkPasswordPolicy, hashSecret, verifyAccountPassword } from '../../lib/password.js';
import { audit } from '../../lib/audit.js';
import { emails, mailCtxFrom } from '../../lib/emails.js';
import { clearSessionCookie, clearVerifyCookie, createSession, deleteUserSessions, setSessionCookie, setVerifyCookie, verifyCookieName } from './sessions.js';
import { queueOnce } from '../notifications/followup.js';
import { BROWSER_BINDING_TTL_MS, consumeEmailToken, createEmailToken, createEmailTokenIn, invalidateUserTokens, peekEmailToken } from './tokens.js';
import { isWellFormedToken, randomToken, safeEqual, sha256 } from '../../lib/crypto.js';

/** Hash con el que se compara una cookie de registro ausente o mal formada (misma operación, nunca coincide). */
const NO_BINDING = sha256('enregla-no-browser-binding');

export function userView(u: { id: string; email: string; name: string; email_verified_at: Date | null; created_at?: Date }) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    emailVerified: u.email_verified_at != null,
    ...(u.created_at ? { createdAt: u.created_at.toISOString() } : {}),
  };
}

export function policyError(message: string): AppError {
  return new AppError(400, 'VALIDATION_ERROR', message, [{ path: 'password', message }]);
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  const deps = app.deps;
  const { config, db, rateLimiter } = deps;
  const ctx = mailCtxFrom(config);

  const ACCEPTED = { message: 'Si los datos son correctos, recibirás un email en unos minutos.' };

  /** Email de verificación limitado por cuenta (clave propia, separada de la de reset). Se omite en silencio si se supera. */
  async function sendVerification(userId: string, email: string, opts: { pendingAccount?: boolean; browserBindingHash?: string } = {}): Promise<void> {
    const r = await rateLimiter.hit(`verify:acct:${email}`, config.rateLimits.verifyAccount);
    if (!r.allowed) return;
    const token = await createEmailToken(deps, userId, 'verify_email', null, opts.browserBindingHash ? { browserBindingHash: opts.browserBindingHash } : {});
    app.sendMail(emails.verifyEmail(ctx, email, token, opts));
  }

  app.post('/register', async (req, reply) => {
    await enforce(rateLimiter, `register:ip:${req.ip}`, config.rateLimits.registerIp);
    const body = parse(S.registerBody, req.body);
    const policy = checkPasswordPolicy(body.password, { email: body.email, name: body.name });
    if (policy) throw policyError(policy);
    const ip = req.ip;
    // A1/A2: cookie de registro de este navegador. Se fija SIEMPRE (la respuesta no revela si el email ya
    // tenía cuenta), pero su hash solo se liga al enlace de verificación si este registro crea la cuenta:
    // en un registro repetido la contraseña la eligió el primero, así que no se liga nada.
    const browserNonce = randomToken();
    const browserBindingHash = sha256(browserNonce);
    setVerifyCookie(reply, deps, browserNonce, BROWSER_BINDING_TTL_MS);
    // Todo lo que depende de si el email existe se hace DESPUÉS de responder, para que el
    // tiempo de respuesta sea el mismo exista o no la cuenta.
    app.runInBackground('register', async () => {
      const existing = await db.selectFrom('users').select(['id', 'email_verified_at']).where('email', '=', body.email).executeTakeFirst();
      if (existing?.email_verified_at) {
        const r = await rateLimiter.hit(`verify:acct:${body.email}`, config.rateLimits.verifyAccount);
        if (r.allowed) app.sendMail(emails.alreadyRegistered(ctx, body.email));
        return;
      }
      if (existing) {
        // Cuenta sin verificar: NO se sobrescriben contraseña ni nombre (quien se registró
        // después no puede fijar la contraseña de la cuenta). Solo se reenvía el enlace.
        await sendVerification(existing.id, body.email, { pendingAccount: true });
        return;
      }
      const passwordHash = await hashSecret(body.password);
      const inserted = await db
        .insertInto('users')
        .values({ email: body.email, password_hash: passwordHash, name: body.name })
        .onConflict((oc) => oc.column('email').doNothing())
        .returning('id')
        .executeTakeFirst();
      if (!inserted) return;
      await audit(db, { event: 'auth.register', userId: inserted.id, ip });
      await sendVerification(inserted.id, body.email, { browserBindingHash });
    });
    return reply.status(202).send(ACCEPTED);
  });

  /**
   * Confirma el email. Inicia sesión SOLO si el enlace se abre en el navegador en que se hizo el registro
   * (A1/A2): la petición trae la cookie de registro, su hash es el ligado a este enlace y la vinculación
   * sigue en plazo (2 h desde el registro, N3). Entonces, misma rotación y misma cookie que el login; si el
   * navegador tenía la sesión de OTRA cuenta, se cierra (nunca se mezclan dos cuentas), se dice
   * (`replacedSession`) y queda en la auditoría de las dos cuentas.
   * En cualquier otro caso (otro navegador u otro dispositivo, enlace reenviado por otra persona, registro
   * repetido, vinculación caducada) el email queda confirmado y, en la MISMA transacción (N1), se ANULA la
   * contraseña guardada (`password_hash = NULL`: la eligió quien hizo el registro, que puede no ser el dueño
   * del buzón), se cierran las sesiones y se anulan los demás enlaces de la cuenta. No se inicia sesión ni se
   * toca la sesión que hubiera en el navegador. La respuesta lleva un token de un solo uso
   * (`passwordSetupToken`, 30 min, guardado con hash) para crear la contraseña en ese mismo paso
   * (`POST /password-setup`). Así quien registró antes el email de otra persona nunca llega a entrar.
   * Misma forma de respuesta, sin cookies nuevas y la misma comparación en tiempo constante haya o no cookie.
   */
  app.post('/verify-email', async (req, reply) => {
    await enforce(rateLimiter, `token:ip:${req.ip}`, config.rateLimits.tokenIp);
    const { token } = parse(S.tokenBody, req.body);
    const presented = req.cookies[verifyCookieName(deps)];
    const row = await consumeEmailToken(deps, token, 'verify_email');
    if (!row) throw invalidToken();
    const presentedHash = typeof presented === 'string' && isWellFormedToken(presented) ? sha256(presented) : NO_BINDING;
    const hashMatches = safeEqual(presentedHash, row.browser_binding_hash ?? NO_BINDING);
    const sameBrowser = hashMatches && row.browser_binding_hash != null && presentedHash !== NO_BINDING && row.binding_live;
    const returning = ['id', 'email', 'name', 'email_verified_at', 'created_at'] as const;
    let user: { id: string; email: string; name: string; email_verified_at: Date | null; created_at: Date };
    let passwordSetupToken: string | null = null;
    if (sameBrowser) {
      user = await db
        .updateTable('users')
        .set({ email_verified_at: sql<Date>`coalesce(email_verified_at, now())` })
        .where('id', '=', row.user_id)
        .returning(returning)
        .executeTakeFirstOrThrow();
    } else {
      // N1: confirmar y anular la contraseña es una sola operación: no hay ningún instante en que la cuenta
      // esté confirmada con la contraseña de quien hizo el registro.
      const r = await db.transaction().execute(async (trx) => {
        const u = await trx
          .updateTable('users')
          .set({ email_verified_at: sql<Date>`coalesce(email_verified_at, now())`, password_hash: null, updated_at: sql<Date>`now()` })
          .where('id', '=', row.user_id)
          .returning(returning)
          .executeTakeFirstOrThrow();
        await trx.deleteFrom('sessions').where('user_id', '=', u.id).execute();
        await invalidateUserTokens(trx, u.id);
        const setup = await createEmailTokenIn(trx, u.id, 'password_setup');
        return { u, setup };
      });
      user = r.u;
      passwordSetupToken = r.setup;
    }
    let replacedSession = false;
    if (sameBrowser) {
      replacedSession = !!req.auth && req.auth.user.id !== user.id;
      // Rotación: cualquier sesión presentada en esta petición se descarta (la de otra cuenta, también).
      if (req.auth) await db.deleteFrom('sessions').where('id', '=', req.auth.sessionId).execute();
      const sessionToken = await createSession(deps, user.id, req);
      setSessionCookie(reply, deps, sessionToken);
      // De un solo uso: la cookie de registro ya no sirve para nada más.
      clearVerifyCookie(reply, deps);
      if (replacedSession) {
        await audit(db, { event: 'auth.session_replaced', userId: req.auth!.user.id, ip: req.ip, metadata: { reason: 'email_verified_other_account', byUser: user.id } });
      }
    }
    await audit(db, {
      event: 'auth.email_verified',
      userId: user.id,
      ip: req.ip,
      metadata: {
        signedIn: sameBrowser,
        browser: sameBrowser ? 'same' : 'other',
        ...(sameBrowser ? {} : { passwordCleared: true, ...(hashMatches && row.browser_binding_hash != null && presentedHash !== NO_BINDING ? { bindingExpired: true } : {}) }),
        ...(replacedSession ? { replacedSessionOf: req.auth!.user.id } : {}),
      },
    });
    // Bienvenida: una sola vez por persona (clave única), en la bandeja de salida.
    const welcome = await queueOnce(db, user.id, 'welcome', null, () => emails.welcome(ctx, user.email, user.id));
    if (welcome) app.deliverEmails([welcome]);
    if (!sameBrowser) {
      return {
        message: 'Email confirmado. Por seguridad, crea tu contraseña para entrar.',
        signedIn: false,
        replacedSession: false,
        passwordSetupRequired: true,
        passwordSetupToken,
        email: user.email,
      };
    }
    return { message: 'Email confirmado.', user: userView(user), signedIn: true, replacedSession };
  });

  /**
   * N1: crea la contraseña de una cuenta cuya verificación se hizo fuera del navegador del registro (y que
   * por eso no tiene ninguna). Token `password_setup` de un solo uso y 30 min que devolvió `verify-email`;
   * mismas reglas de contraseña que el registro. Inicia sesión (misma rotación que el login: la sesión que
   * hubiera en la petición se descarta) y anula los demás enlaces y sesiones de la cuenta.
   */
  app.post('/password-setup', async (req, reply) => {
    await enforce(rateLimiter, `token:ip:${req.ip}`, config.rateLimits.tokenIp);
    const body = parse(S.passwordResetConfirmBody, req.body);
    const peek = await peekEmailToken(deps, body.token, 'password_setup');
    if (!peek) throw invalidToken();
    const found = await db.selectFrom('users').select(['id', 'email', 'name']).where('id', '=', peek.user_id).executeTakeFirstOrThrow();
    const policy = checkPasswordPolicy(body.password, { email: found.email, name: found.name });
    if (policy) throw policyError(policy);
    const passwordHash = await hashSecret(body.password);
    const row = await consumeEmailToken(deps, body.token, 'password_setup');
    if (!row) throw invalidToken();
    const user = await db.transaction().execute(async (trx) => {
      // Solo si la cuenta sigue sin contraseña (un restablecimiento posterior ya anula este token).
      const u = await trx
        .updateTable('users')
        .set({ password_hash: passwordHash, updated_at: sql<Date>`now()` })
        .where('id', '=', row.user_id)
        .where('password_hash', 'is', null)
        .where('email_verified_at', 'is not', null)
        .returning(['id', 'email', 'name', 'email_verified_at', 'created_at'])
        .executeTakeFirst();
      if (!u) return null;
      await invalidateUserTokens(trx, u.id);
      await trx.deleteFrom('sessions').where('user_id', '=', u.id).execute();
      return u;
    });
    if (!user) throw invalidToken();
    const replaced = req.auth && req.auth.user.id !== user.id ? req.auth.user.id : null;
    if (req.auth) await db.deleteFrom('sessions').where('id', '=', req.auth.sessionId).execute();
    const sessionToken = await createSession(deps, user.id, req);
    setSessionCookie(reply, deps, sessionToken);
    await audit(db, { event: 'auth.password_set', userId: user.id, ip: req.ip, metadata: { via: 'verify_email', ...(replaced ? { replacedSessionOf: replaced } : {}) } });
    return { message: 'Contraseña creada.', user: userView(user), signedIn: true };
  });

  app.post('/resend-verification', async (req, reply) => {
    await enforce(rateLimiter, `verify:ip:${req.ip}`, config.rateLimits.verifyIp);
    const { email } = parse(S.emailBody, req.body);
    app.runInBackground('resend-verification', async () => {
      const user = await db.selectFrom('users').select(['id', 'email_verified_at']).where('email', '=', email).executeTakeFirst();
      if (user && !user.email_verified_at) await sendVerification(user.id, email);
    });
    return reply.status(202).send(ACCEPTED);
  });

  app.post('/login', async (req, reply) => {
    await enforce(rateLimiter, `login:ip:${req.ip}`, config.rateLimits.loginIp);
    const body = parse(S.loginBody, req.body);
    // Umbral normal por (cuenta + IP): un tercero desde su IP no bloquea al titular.
    const acctIpKey = `login:acct-ip:${body.email}:${req.ip}`;
    await enforce(rateLimiter, acctIpKey, config.rateLimits.loginAccountIp);
    // Techo por cuenta (todas las IP), mucho más alto, contra fuerza bruta distribuida.
    const acctKey = `login:acct:${body.email}`;
    await enforce(rateLimiter, acctKey, config.rateLimits.loginAccount);
    const user = await db.selectFrom('users').selectAll().where('email', '=', body.email).executeTakeFirst();
    // N1: una cuenta sin contraseña (verificada fuera del navegador del registro y sin crearla todavía)
    // responde exactamente igual que unas credenciales incorrectas: se compara con el hash ficticio.
    const ok = await verifyAccountPassword(user?.password_hash, body.password);
    if (!user || !ok) {
      await audit(db, { event: 'auth.login_failed', userId: user?.id ?? null, ip: req.ip, metadata: { reason: user && !user.password_hash ? 'no_password' : 'credentials' } });
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Email o contraseña incorrectos');
    }
    if (!user.email_verified_at) {
      await sendVerification(user.id, user.email);
      throw new AppError(403, 'EMAIL_NOT_VERIFIED', 'Debes confirmar tu email antes de iniciar sesión. Te hemos enviado un nuevo enlace.');
    }
    // Rotación: cualquier sesión previa presentada en esta petición se descarta.
    if (req.auth) await db.deleteFrom('sessions').where('id', '=', req.auth.sessionId).execute();
    const token = await createSession(deps, user.id, req);
    setSessionCookie(reply, deps, token);
    await rateLimiter.reset(acctIpKey);
    await rateLimiter.release(acctKey);
    await audit(db, { event: 'auth.login', userId: user.id, ip: req.ip });
    return { user: userView(user) };
  });

  app.post('/logout', async (req, reply) => {
    if (req.auth) {
      await db.deleteFrom('sessions').where('id', '=', req.auth.sessionId).execute();
      await audit(db, { event: 'auth.logout', userId: req.auth.user.id, ip: req.ip });
    }
    clearSessionCookie(reply, deps);
    return reply.status(204).send();
  });

  app.post('/logout-all', async (req, reply) => {
    const auth = requireUser(req);
    await deleteUserSessions(deps, auth.user.id);
    await audit(db, { event: 'auth.logout_all', userId: auth.user.id, ip: req.ip });
    clearSessionCookie(reply, deps);
    return reply.status(204).send();
  });

  app.post('/password-reset/request', async (req, reply) => {
    await enforce(rateLimiter, `reset:ip:${req.ip}`, config.rateLimits.passwordResetIp);
    const { email } = parse(S.emailBody, req.body);
    const acct = await rateLimiter.hit(`reset:acct:${email}`, config.rateLimits.passwordResetAccount);
    // Por cuenta: se responde igual (202) para no revelar nada, simplemente no se envía más.
    // La búsqueda, el token, la auditoría y el email van fuera del camino de la respuesta.
    if (acct.allowed) {
      const ip = req.ip;
      app.runInBackground('password-reset', async () => {
        const user = await db.selectFrom('users').select(['id']).where('email', '=', email).executeTakeFirst();
        if (!user) return;
        const token = await createEmailToken(deps, user.id, 'password_reset');
        app.sendMail(emails.passwordReset(ctx, email, token));
        await audit(db, { event: 'auth.password_reset_requested', userId: user.id, ip });
      });
    }
    return reply.status(202).send(ACCEPTED);
  });

  app.post('/password-reset/confirm', async (req) => {
    await enforce(rateLimiter, `token:ip:${req.ip}`, config.rateLimits.tokenIp);
    const body = parse(S.passwordResetConfirmBody, req.body);
    const peek = await peekEmailToken(deps, body.token, 'password_reset');
    if (!peek) throw invalidToken();
    const user = await db.selectFrom('users').select(['id', 'email', 'name']).where('id', '=', peek.user_id).executeTakeFirstOrThrow();
    const policy = checkPasswordPolicy(body.password, { email: user.email, name: user.name });
    if (policy) throw policyError(policy);
    const passwordHash = await hashSecret(body.password);
    const row = await consumeEmailToken(deps, body.token, 'password_reset');
    if (!row) throw invalidToken();
    await db.transaction().execute(async (trx) => {
      await trx
        .updateTable('users')
        .set({ password_hash: passwordHash, email_verified_at: sql<Date>`coalesce(email_verified_at, now())`, updated_at: sql<Date>`now()` })
        .where('id', '=', user.id)
        .execute();
      // Anula cualquier otro enlace pendiente (p. ej. un cambio de email pedido por quien conocía la contraseña antigua).
      await invalidateUserTokens(trx, user.id);
    });
    await deleteUserSessions(deps, user.id);
    await audit(db, { event: 'auth.password_reset', userId: user.id, ip: req.ip });
    app.sendMail(emails.passwordChanged(ctx, user.email));
    return { message: 'Contraseña actualizada. Ya puedes iniciar sesión.' };
  });

  app.post('/email-change/confirm', async (req) => {
    await enforce(rateLimiter, `token:ip:${req.ip}`, config.rateLimits.tokenIp);
    const { token } = parse(S.tokenBody, req.body);
    const peek = await peekEmailToken(deps, token, 'email_change');
    if (!peek?.new_email) throw invalidToken();
    const taken = await db.selectFrom('users').select('id').where('email', '=', peek.new_email).executeTakeFirst();
    if (taken) throw conflict('Ese email ya está en uso por otra cuenta');
    const row = await consumeEmailToken(deps, token, 'email_change');
    if (!row?.new_email) throw invalidToken();
    const old = await db.selectFrom('users').select(['email']).where('id', '=', row.user_id).executeTakeFirstOrThrow();
    const newEmail = row.new_email;
    try {
      await db.transaction().execute(async (trx) => {
        await trx
          .updateTable('users')
          .set({ email: newEmail, email_verified_at: sql<Date>`now()`, updated_at: sql<Date>`now()` })
          .where('id', '=', row.user_id)
          .execute();
        // I-7: los enlaces ya emitidos (restablecer contraseña al email ANTIGUO, otros cambios de
        // email, verificación) dejan de valer: quien controlara el buzón antiguo ya no puede usarlos.
        await invalidateUserTokens(trx, row.user_id);
      });
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw conflict('Ese email ya está en uso por otra cuenta');
      throw err;
    }
    // I-7: se cierran las demás sesiones (se conserva solo la de quien confirma, si es el titular).
    await deleteUserSessions(deps, row.user_id, req.auth?.user.id === row.user_id ? req.auth.sessionId : undefined);
    await audit(db, { event: 'auth.email_changed', userId: row.user_id, ip: req.ip, metadata: { from: old.email, to: row.new_email } });
    app.sendMail(emails.emailChangedNotice(ctx, old.email, row.new_email));
    return { message: 'Email actualizado.' };
  });
}
