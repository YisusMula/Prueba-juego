import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parse } from '../../http/validation.js';
import { requireUser } from '../../http/guards.js';
import { AppError, invalidToken } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import { enforce } from '../../lib/rate-limit.js';
import { sql } from 'kysely';
import { MAIL_CATEGORIES, MAIL_CATEGORY_LABELS, MAIL_COLUMN, RESUBSCRIBE_WINDOW_MINUTES, verifyUnsubscribeToken, type MailCategory } from '../../lib/email-prefs.js';
import type { DB } from '../../db/index.js';

export const emailPrefsBody = z
  .object({ trial: z.boolean(), alerts: z.boolean(), summary: z.boolean(), reminders: z.boolean() })
  .partial()
  .strict();

export async function emailPrefsOf(db: DB, userId: string) {
  const u = await db.selectFrom('users').select(['mail_trial', 'mail_alerts', 'mail_summary', 'mail_reminders']).where('id', '=', userId).executeTakeFirstOrThrow();
  return { trial: u.mail_trial, alerts: u.mail_alerts, summary: u.mail_summary, reminders: u.mail_reminders };
}

/** Pone una categoría a true/false (solo si cambia) y lo deja en la auditoría. Devuelve si cambió. */
export async function setEmailPref(db: DB, userId: string, category: MailCategory, enabled: boolean, via: 'settings' | 'link', ip: string | null): Promise<boolean> {
  const col = MAIL_COLUMN[category];
  const r = await db
    .updateTable('users')
    .set({ [col]: enabled })
    .where('id', '=', userId)
    .where(col, '=', !enabled)
    .returning('id')
    .executeTakeFirst();
  if (r) await audit(db, { event: 'account.email_preferences', userId, ip, metadata: { category, enabled, via } });
  return !!r;
}

/**
 * /api/email — baja de los emails NO esenciales con un clic, sin iniciar sesión. El enlace lleva un
 * token firmado (HMAC) con la persona y la categoría. `POST /unsubscribe` es también el destino de
 * `List-Unsubscribe-Post` (RFC 8058: los clientes de correo envían `List-Unsubscribe=One-Click` en un
 * formulario, sin cabecera CSRF). Los emails de cuenta y seguridad no tienen baja.
 * B3: `POST /resubscribe` con el token solo vale durante 15 minutos después de una baja hecha con ese
 * mismo enlace (el «deshacer» de la página /baja) y que de verdad los desactivó (N2: si ya estaban
 * desactivados, p. ej. en Ajustes, la baja no abre ninguna ventana); después, volver a activarlos exige iniciar sesión
 * (Ajustes → Cuenta). Así quien solo tenga el enlace (un email reenviado) no puede reactivarlos cuando quiera.
 */
export async function emailPublicRoutes(app: FastifyInstance): Promise<void> {
  const { config, db, rateLimiter } = app.deps;
  // Los clientes de correo envían un formulario: se acepta como texto y solo se mira el token de la URL.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 4096 }, (_req, body, done) => done(null, {}));

  const tokenOf = (req: { query: unknown; body: unknown }): string => {
    const q = (req.query as { token?: unknown } | undefined)?.token;
    const b = (req.body as { token?: unknown } | undefined)?.token;
    return typeof q === 'string' ? q : typeof b === 'string' ? b : '';
  };

  // Persona que abre el enlace de la cabecera en un navegador: a la página de baja (el token va en el fragmento).
  app.get('/unsubscribe', async (req, reply) => {
    await enforce(rateLimiter, `token:ip:${req.ip}`, config.rateLimits.tokenIp);
    const token = tokenOf(req);
    return reply.redirect(verifyUnsubscribeToken(config.emailLinkKeys, token) ? `${config.appOrigin}/baja#token=${encodeURIComponent(token)}` : `${config.appOrigin}/baja`, 303);
  });

  const act = (enabled: boolean) => async (req: { ip: string; query: unknown; body: unknown }) => {
    await enforce(rateLimiter, `token:ip:${req.ip}`, config.rateLimits.tokenIp);
    const t = verifyUnsubscribeToken(config.emailLinkKeys, tokenOf(req));
    if (!t) throw invalidToken();
    const exists = await db.selectFrom('users').select('id').where('id', '=', t.userId).executeTakeFirst();
    if (!exists) throw invalidToken();
    if (enabled) {
      // Solo si hubo una baja con este enlace hace menos de 15 minutos (y una sola vez por baja).
      const undo = await db
        .deleteFrom('email_link_unsubscribes')
        .where('user_id', '=', t.userId)
        .where('category', '=', t.category)
        .where('unsubscribed_at', '>', sql<Date>`now() - make_interval(mins => ${RESUBSCRIBE_WINDOW_MINUTES})`)
        .returning('user_id')
        .executeTakeFirst();
      if (!undo) {
        throw new AppError(
          403,
          'RESUBSCRIBE_REQUIRES_LOGIN',
          `Este enlace ya no sirve para volver a activar ${MAIL_CATEGORY_LABELS[t.category]}. Entra en tu cuenta y actívalos en Ajustes → Cuenta.`,
        );
      }
      await setEmailPref(db, t.userId, t.category, true, 'link', req.ip);
    } else {
      // N2: la ventana para deshacer solo se abre si ESTA baja pasó la categoría de activa a inactiva.
      // Una baja sobre una categoría ya desactivada no abre ni renueva ninguna ventana.
      const changed = await setEmailPref(db, t.userId, t.category, false, 'link', req.ip);
      if (changed) {
        await db
          .insertInto('email_link_unsubscribes')
          .values({ user_id: t.userId, category: t.category })
          .onConflict((oc) => oc.columns(['user_id', 'category']).doUpdateSet({ unsubscribed_at: sql<Date>`now()` }))
          .execute();
      }
    }
    return { category: t.category, label: MAIL_CATEGORY_LABELS[t.category], enabled };
  };
  app.post('/unsubscribe', act(false));
  app.post('/resubscribe', act(true));
}

/** /api/account/email-preferences (con sesión). */
export async function emailPrefsRoutes(app: FastifyInstance): Promise<void> {
  const { db } = app.deps;
  app.get('/', async (req) => ({ preferences: await emailPrefsOf(db, requireUser(req).user.id) }));
  app.patch('/', async (req) => {
    const auth = requireUser(req);
    const body = parse(emailPrefsBody, req.body);
    for (const c of MAIL_CATEGORIES) {
      const v = body[c];
      if (v !== undefined) await setEmailPref(db, auth.user.id, c, v, 'settings', req.ip);
    }
    return { preferences: await emailPrefsOf(db, auth.user.id) };
  });
}
