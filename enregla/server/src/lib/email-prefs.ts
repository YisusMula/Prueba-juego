import { createHmac } from 'node:crypto';
import { safeEqual } from './crypto.js';

/**
 * Emails NO esenciales y su interruptor por persona (columnas `users.mail_*`, 0016). Los emails de cuenta
 * y seguridad (verificación, restablecimiento, cambio de email, cambio de contraseña, borrado de cuenta
 * o de local, invitaciones) no pertenecen a ninguna categoría: no se pueden desactivar.
 */
export const MAIL_CATEGORIES = ['trial', 'alerts', 'summary', 'reminders'] as const;
export type MailCategory = (typeof MAIL_CATEGORIES)[number];

export const MAIL_COLUMN: Record<MailCategory, 'mail_trial' | 'mail_alerts' | 'mail_summary' | 'mail_reminders'> = {
  trial: 'mail_trial',
  alerts: 'mail_alerts',
  summary: 'mail_summary',
  reminders: 'mail_reminders',
};

export const MAIL_CATEGORY_LABELS: Record<MailCategory, string> = {
  trial: 'los emails del ciclo de la prueba gratuita',
  alerts: 'las alertas de registros',
  summary: 'el resumen mensual',
  reminders: 'los recordatorios diarios y semanales',
};

export const isMailCategory = (v: unknown): v is MailCategory => typeof v === 'string' && (MAIL_CATEGORIES as readonly string[]).includes(v);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const sign = (key: Buffer, userId: string, category: MailCategory) => createHmac('sha256', key).update(`unsubscribe:${userId}:${category}`).digest('base64url');

/**
 * Token de baja firmado (HMAC-SHA256): `<usuario>.<categoría>.<firma>`. No caduca (un enlace de baja
 * debe funcionar siempre) y solo permite darse de baja o volver a activar esa categoría de esa persona.
 */
export function unsubscribeToken(key: Buffer, userId: string, category: MailCategory): string {
  return `${userId}.${category}.${sign(key, userId, category)}`;
}

/**
 * Comprueba el token con la clave vigente o, durante una rotación (EMAIL_LINK_SECRET_PREVIOUS), con la
 * anterior. Se comparan todas las claves (sin cortar en la primera) en tiempo constante.
 */
export function verifyUnsubscribeToken(keys: Buffer | readonly Buffer[], token: unknown): { userId: string; category: MailCategory } | null {
  if (typeof token !== 'string' || token.length > 200) return null;
  const [userId, category, sig, ...rest] = token.split('.');
  if (rest.length > 0 || !userId || !category || !sig || !UUID.test(userId) || !isMailCategory(category)) return null;
  let ok = false;
  for (const key of Buffer.isBuffer(keys) ? [keys] : keys) ok = safeEqual(sig, sign(key, userId, category)) || ok;
  return ok ? { userId, category } : null;
}

/** B3: plazo durante el que el enlace de una baja permite deshacerla sin iniciar sesión. */
export const RESUBSCRIBE_WINDOW_MINUTES = 15;
