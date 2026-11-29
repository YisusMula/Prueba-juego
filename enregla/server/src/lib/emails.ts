import type { MailMessage } from './mailer.js';
import { MAIL_CATEGORY_LABELS, unsubscribeToken, type MailCategory } from './email-prefs.js';

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const ZWSP = '\u200B';
export const USER_TEXT_MAX = 60;

/**
 * Texto libre de un usuario (nombre del local, de quien invita…) dentro de un email:
 * sin caracteres de control ni saltos de línea, acotado en longitud, entre comillas «»
 * y con un espacio de anchura cero tras `.`, `:`, `/` y `@` para que los clientes de
 * correo no lo conviertan en un enlace. El escape HTML lo hace `layout`.
 * Nunca debe usarse en el asunto (el asunto solo lleva APP_NAME y texto fijo).
 */
export function userText(value: string, max = USER_TEXT_MAX): string {
  let v = value
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex -- se eliminan caracteres de control a propósito
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if ([...v].length > max) v = `${[...v].slice(0, max - 1).join('').trimEnd()}…`;
  return `«${v.replace(/([.:/@])/g, `$1${ZWSP}`)}»`;
}

/** n***@dominio para avisos al email antiguo. */
export function maskEmail(email: string): string {
  const [local = '', domain = ''] = email.split('@');
  return `${local.slice(0, 1)}***@${domain}`;
}

export interface Ctx {
  appName: string;
  appOrigin: string;
  /** Email de soporte (opcional): si está configurado, cada email lo indica al final. */
  supportEmail?: string | null;
  /** Clave de los enlaces de baja (bloque C). Sin ella un email no esencial no puede llevar baja. */
  linkKey?: Buffer;
}

/** A quién va un email no esencial y de qué categoría: añade el pie y la cabecera de baja de un clic. */
export interface Unsub {
  userId: string;
  category: MailCategory;
}

/** Contexto de los emails a partir de la configuración del servidor. */
export const mailCtxFrom = (config: { appName: string; appOrigin: string; supportEmail: string | null; emailLinkKey?: Buffer }): Ctx => ({
  appName: config.appName,
  appOrigin: config.appOrigin,
  supportEmail: config.supportEmail,
  linkKey: config.emailLinkKey,
});

function layout(ctx: Ctx, to: string, subject: string, paragraphs: string[], link?: { url: string; label: string }, unsub?: Unsub): MailMessage {
  const support = ctx.supportEmail ? `¿Necesitas ayuda? Escríbenos a ${ctx.supportEmail}.` : null;
  // Emails no esenciales: enlace de baja de un clic (token firmado, sin iniciar sesión) y cabeceras RFC 8058.
  const token = unsub && ctx.linkKey ? unsubscribeToken(ctx.linkKey, unsub.userId, unsub.category) : null;
  const unsubPage = token ? `${ctx.appOrigin}/baja#token=${token}` : null;
  const unsubHeader = token ? `${ctx.appOrigin}/api/email/unsubscribe?token=${token}` : null;
  const unsubLine = unsub && unsubPage ? `Recibes este aviso porque eres usuario de ${ctx.appName}. Para dejar de recibir ${MAIL_CATEGORY_LABELS[unsub.category]}: ${unsubPage}` : null;
  const text = [
    ...paragraphs,
    ...(link ? [`${link.label}: ${link.url}`] : []),
    '',
    `— ${ctx.appName}`,
    ...(unsubLine ? [unsubLine] : ['Si no esperabas este mensaje, puedes ignorarlo.']),
    ...(support ? [support] : []),
  ].join('\n\n');
  const html = `<!doctype html><html lang="es"><body style="font-family:Arial,sans-serif;color:#1f2933;max-width:560px;margin:auto;padding:16px">
<h2 style="color:#0f766e">${escapeHtml(ctx.appName)}</h2>
${paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join('\n')}
${link ? `<p><a href="${escapeHtml(link.url)}" style="display:inline-block;background:#0f766e;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">${escapeHtml(link.label)}</a></p><p style="font-size:12px;color:#52606d">Si el botón no funciona, copia este enlace en tu navegador:<br>${escapeHtml(link.url)}</p>` : ''}
${unsub && unsubPage ? `<p style="font-size:12px;color:#52606d">Recibes este aviso porque eres usuario de ${escapeHtml(ctx.appName)}. <a href="${escapeHtml(unsubPage)}">Dejar de recibir ${escapeHtml(MAIL_CATEGORY_LABELS[unsub.category])}</a>.</p>` : '<p style="font-size:12px;color:#52606d">Si no esperabas este mensaje, puedes ignorarlo.</p>'}
${ctx.supportEmail ? `<p style="font-size:12px;color:#52606d">¿Necesitas ayuda? Escríbenos a <a href="mailto:${escapeHtml(ctx.supportEmail)}">${escapeHtml(ctx.supportEmail)}</a>.</p>` : ''}
</body></html>`;
  return { to, subject: `${subject} · ${ctx.appName}`, text, html, ...(unsubHeader ? { listUnsubscribe: unsubHeader } : {}) };
}

// Los tokens se envían en el fragmento (#) de la URL: no llegan a los logs del servidor ni a cabeceras Referer.
const linkWithToken = (ctx: Ctx, path: string, token: string) => `${ctx.appOrigin}${path}#token=${token}`;

export const emails = {
  // Saludo neutro: el nombre lo escribe quien se registra (podría no ser el dueño del email).
  verifyEmail: (ctx: Ctx, to: string, token: string, opts: { pendingAccount?: boolean } = {}) =>
    layout(
      ctx,
      to,
      'Confirma tu email',
      [
        'Hola:',
        `Confirma tu dirección de email para activar tu cuenta en ${ctx.appName}. El enlace caduca en 24 horas.`,
        ...(opts.pendingAccount
          ? [
              'Ya había un registro pendiente de confirmar con este email; se mantiene la contraseña elegida en ese primer registro.',
              `Si no lo creaste tú o no recuerdas esa contraseña, no lo confirmes: restablece la contraseña en ${ctx.appOrigin}/recuperar-contrasena`,
            ]
          : []),
      ],
      { url: linkWithToken(ctx, '/verificar-email', token), label: 'Confirmar email' },
    ),
  alreadyRegistered: (ctx: Ctx, to: string) =>
    layout(ctx, to, 'Intento de registro', [
      `Alguien (probablemente tú) ha intentado crear una cuenta en ${ctx.appName} con este email, pero ya existe una cuenta.`,
      'Si has olvidado tu contraseña, puedes restablecerla desde la pantalla de inicio de sesión.',
    ], { url: `${ctx.appOrigin}/recuperar-contrasena`, label: 'Recuperar contraseña' }),
  passwordReset: (ctx: Ctx, to: string, token: string) =>
    layout(ctx, to, 'Restablecer contraseña', [
      'Hemos recibido una solicitud para restablecer tu contraseña. El enlace caduca en 1 hora y solo puede usarse una vez.',
    ], { url: linkWithToken(ctx, '/restablecer-contrasena', token), label: 'Elegir nueva contraseña' }),
  passwordChanged: (ctx: Ctx, to: string) =>
    layout(ctx, to, 'Tu contraseña ha cambiado', [
      'La contraseña de tu cuenta se ha cambiado, se han cerrado las demás sesiones y se han anulado los enlaces pendientes (cambio de email, restablecimiento…).',
      `Si no has sido tú, restablece tu contraseña inmediatamente${ctx.supportEmail ? ` y escríbenos a ${ctx.supportEmail}` : ''}.`,
    ]),
  emailChange: (ctx: Ctx, to: string, token: string) =>
    layout(ctx, to, 'Confirma tu nuevo email', ['Confirma este email como nueva dirección de tu cuenta. El enlace caduca en 24 horas.'], {
      url: linkWithToken(ctx, '/confirmar-email', token),
      label: 'Confirmar nuevo email',
    }),
  /** Aviso al email ANTIGUO cuando se solicita el cambio. */
  emailChangeRequested: (ctx: Ctx, to: string, newEmail: string) =>
    layout(ctx, to, 'Solicitud de cambio de email', [
      `Se ha solicitado cambiar el email de tu cuenta a ${userText(maskEmail(newEmail), 254)}. El cambio solo se hará si se confirma desde ese nuevo email.`,
      'Si no has sido tú, cambia la contraseña inmediatamente: al hacerlo se anula la solicitud y se cierran las demás sesiones.',
    ], { url: `${ctx.appOrigin}/recuperar-contrasena`, label: 'Cambiar la contraseña' }),
  /** Aviso al email ANTIGUO cuando el cambio se confirma. */
  emailChangedNotice: (ctx: Ctx, to: string, newEmail: string) =>
    layout(ctx, to, 'Tu email ha cambiado', [
      `El email de tu cuenta se ha cambiado a ${userText(newEmail, 254)}.`,
      ctx.supportEmail ? `Si no has sido tú, escríbenos inmediatamente a ${ctx.supportEmail}.` : 'Si no has sido tú, restablece tu contraseña inmediatamente.',
    ]),
  // Asunto fijo: el nombre del local y el de quien invita son texto libre y solo van, acotados, en el cuerpo.
  invitation: (ctx: Ctx, to: string, orgName: string, inviterName: string, role: string, token: string) =>
    layout(ctx, to, 'Invitación para colaborar en un local', [
      `${userText(inviterName)} te ha invitado a colaborar en el local ${userText(orgName)} en ${ctx.appName} con el rol de ${role === 'owner' ? 'propietario' : 'encargado'}.`,
      'La invitación caduca en 7 días. Si no tienes cuenta, podrás crearla con este mismo email. Si no conoces a quien te invita, ignora este mensaje.',
    ], { url: linkWithToken(ctx, '/invitacion', token), label: 'Ver la invitación' }),
  /**
   * Recordatorio diario (tareas pendientes) y, el lunes, aviso de que la semana anterior no está
   * marcada como revisada (fase 2; cada persona puede desactivar cualquiera de los dos).
   */
  dailyReminder: (ctx: Ctx, to: string, orgName: string, pending: string[], review: { from: string; to: string } | null = null, orgId?: string, userId?: string) =>
    layout(ctx, to, pending.length > 0 ? 'Registros pendientes hoy' : 'Revisión semanal pendiente', [
      ...(pending.length > 0
        ? [
            `Quedan registros pendientes hoy en el local ${userText(orgName)}:`,
            ...pending.slice(0, 20).map((p) => `• ${p}`),
            ...(pending.length > 20 ? [`… y ${pending.length - 20} más.`] : []),
          ]
        : []),
      ...(review
        ? [
            `${pending.length > 0 ? 'Además, la' : 'La'} semana pasada (del ${review.from} al ${review.to}) del local ${userText(orgName)} no está marcada como revisada. Revisa sus registros y márcala en Informes → «Marcar como revisado»: así constará en el PDF.`,
          ]
        : []),
      'Puedes desactivar estos avisos con el enlace de abajo o en Ajustes → Cuenta.',
    ], pending.length === 0 && review && orgId ? { url: `${ctx.appOrigin}/locales/${orgId}/informes`, label: 'Abrir informes' } : { url: `${ctx.appOrigin}/`, label: 'Abrir tareas de hoy' }, userId ? { userId, category: 'reminders' } : undefined),
  /** Aviso de fin de prueba (3 días antes). Sin presión: informa y enlaza a facturación. */
  trialEndingSoon: (ctx: Ctx, to: string, orgName: string, orgId: string, endsOn: string, daysLeft: number, userId?: string) =>
    layout(ctx, to, 'Tu prueba gratuita termina pronto', [
      `La prueba gratuita del local ${userText(orgName)} termina el ${endsOn} (${daysLeft === 1 ? 'queda 1 día' : `quedan ${daysLeft} días`}).`,
      'Si quieres seguir registrando después de esa fecha, puedes elegir un plan (mensual o anual) en la sección de facturación del local. Si no haces nada, no se te cobrará: el local pasará a solo lectura y podrás seguir consultando y descargando tus registros e informes.',
    ], { url: `${ctx.appOrigin}/locales/${orgId}/facturacion`, label: 'Ver facturación' }, userId ? { userId, category: 'trial' } : undefined),
  /** Aviso el día en que caduca la prueba. */
  trialEndsToday: (ctx: Ctx, to: string, orgName: string, orgId: string, ended: boolean, userId?: string) =>
    layout(ctx, to, ended ? 'Tu prueba gratuita ha terminado' : 'Tu prueba gratuita termina hoy', [
      ended
        ? `La prueba gratuita del local ${userText(orgName)} ha terminado hoy. El local está en solo lectura: tus registros, informes y la exportación siguen disponibles.`
        : `La prueba gratuita del local ${userText(orgName)} termina hoy. A partir de entonces el local quedará en solo lectura: tus registros, informes y la exportación seguirán disponibles.`,
      'Para seguir registrando, elige un plan en la sección de facturación del local cuando te venga bien. No se te cobra nada sin que lo contrates.',
    ], { url: `${ctx.appOrigin}/locales/${orgId}/facturacion`, label: 'Ver facturación' }, userId ? { userId, category: 'trial' } : undefined),
  /** Confirmación de eliminación programada de un local. */
  orgDeletionScheduled: (ctx: Ctx, to: string, orgName: string, orgId: string, deleteOn: string) =>
    layout(ctx, to, 'Local programado para eliminación', [
      `Se ha solicitado eliminar el local ${userText(orgName)}. Quedará eliminado definitivamente, con todos sus registros, el ${deleteOn}.`,
      'Hasta entonces el local está en solo lectura: puedes consultar y exportar sus datos e informes, y un propietario puede restaurarlo desde los ajustes del local. Si no lo pediste tú, restáuralo y revisa quién tiene acceso.',
    ], { url: `${ctx.appOrigin}/locales/${orgId}/ajustes/datos`, label: 'Ver el local' }),
  // ---------------------------------------------------------------------------------------------
  // Bloque C (2E): seguimiento. Asuntos fijos (sin texto de usuario); nombres de local solo en el cuerpo.
  // ---------------------------------------------------------------------------------------------
  /** Al verificar el email. */
  welcome: (ctx: Ctx, to: string, userId: string) =>
    layout(ctx, to, 'Te damos la bienvenida', [
      `Tu email está confirmado y ya puedes usar ${ctx.appName}. Tienes 14 días de prueba gratuita, sin tarjeta.`,
      'Para empezar solo hace falta dar de alta tu local (unos minutos): cargamos una plantilla orientativa de equipos y limpieza que podrás adaptar. Después, anota tu primera temperatura desde Hoy.',
    ], { url: `${ctx.appOrigin}/app`, label: 'Abrir mi panel' }, { userId, category: 'trial' }),
  trialDay1: (ctx: Ctx, to: string, userId: string, orgName: string, orgId: string) =>
    layout(ctx, to, 'Cómo anotar tu primera temperatura', [
      `Un primer paso sencillo en el local ${userText(orgName)}:`,
      '1. Abre «Hoy» y pulsa «Temperatura».',
      '2. Elige el equipo (cámara, vitrina, congelador…) y escribe la temperatura que marca el termómetro.',
      '3. Pulsa «Guardar». Si la lectura queda fuera de rango, la aplicación te pide qué has hecho al respecto.',
      'Con eso ya tienes tu primer registro, con fecha, hora y firma.',
    ], { url: `${ctx.appOrigin}/locales/${orgId}/registrar/temperatura`, label: 'Anotar una temperatura' }, { userId, category: 'trial' }),
  trialDay3: (ctx: Ctx, to: string, userId: string, orgName: string, orgId: string) =>
    layout(ctx, to, 'Todavía no has anotado ningún registro', [
      `En el local ${userText(orgName)} aún no hay ningún registro. Si algo se ha atascado, suele bastar con anotar una temperatura para ver cómo funciona.`,
      'Si prefieres que tu equipo lo haga desde la cocina, puedes vincular una tablet o un móvil en Ajustes → Dispositivos de cocina (opcional).',
      ctx.supportEmail ? `Si tienes dudas, escríbenos a ${ctx.supportEmail}.` : 'Si tienes dudas, responde a este correo o consulta la ayuda de la aplicación.',
    ], { url: `${ctx.appOrigin}/locales/${orgId}/hoy`, label: 'Abrir Hoy' }, { userId, category: 'trial' }),
  trialDay7: (ctx: Ctx, to: string, userId: string, orgName: string, orgId: string, week: { from: string; to: string; records: number; percent: number; alerts: number }) =>
    layout(ctx, to, 'Tu primera semana', [
      `Resumen de los últimos 7 días del local ${userText(orgName)} (del ${week.from} al ${week.to}):`,
      `• Registros anotados: ${week.records}`,
      `• Tareas hechas: ${week.percent} %`,
      `• Alertas: ${week.alerts === 0 ? 'ninguna' : week.alerts}`,
      'En Informes puedes ver qué tarea faltó cada día y descargar el PDF con el que se enseña el autocontrol en una inspección.',
    ], { url: `${ctx.appOrigin}/locales/${orgId}/informes`, label: 'Abrir informes' }, { userId, category: 'trial' }),
  /** +7 y +30 días después de acabar la prueba, solo a quien no ha contratado. Sin presión. */
  trialAfter: (ctx: Ctx, to: string, userId: string, orgName: string, orgId: string, daysAfter: 7 | 30) =>
    layout(ctx, to, daysAfter === 7 ? 'Tus registros siguen disponibles' : 'Seguimos a tu disposición', [
      daysAfter === 7
        ? `La prueba gratuita del local ${userText(orgName)} terminó hace una semana. El local está en solo lectura: puedes seguir consultando y descargando tus registros e informes.`
        : `Hace un mes terminó la prueba gratuita del local ${userText(orgName)}. Tus registros e informes siguen disponibles en solo lectura.`,
      'Si quieres volver a registrar, puedes elegir un plan mensual o anual en Facturación. Si no es el momento, no tienes que hacer nada.',
      ctx.supportEmail ? `Si algo te frenó, cuéntanoslo en ${ctx.supportEmail}: nos ayuda a mejorar.` : 'Si algo te frenó, cuéntanoslo respondiendo a este correo.',
    ], { url: `${ctx.appOrigin}/locales/${orgId}/facturacion`, label: 'Ver facturación' }, { userId, category: 'trial' }),
  /** Alerta agrupada de un local (como mucho una por hora). */
  alertDigest: (
    ctx: Ctx,
    to: string,
    userId: string,
    orgName: string,
    orgId: string,
    items: { outOfRange: string[]; incidents: string[]; unverified: number },
  ) => {
    const cap = (list: string[]) => [...list.slice(0, 10).map((x) => `• ${x}`), ...(list.length > 10 ? [`… y ${list.length - 10} más.`] : [])];
    return layout(ctx, to, 'Alerta en tus registros', [
      `Hay novedades que requieren atención en el local ${userText(orgName)}:`,
      ...(items.outOfRange.length > 0 ? [`Registros fuera de rango sin acción correctora (${items.outOfRange.length}):`, ...cap(items.outOfRange)] : []),
      ...(items.incidents.length > 0 ? [`Incidencias abiertas desde hace más de 24 horas (${items.incidents.length}):`, ...cap(items.incidents)] : []),
      ...(items.unverified > 0 ? [`Registros con la firma sin verificar: ${items.unverified}. Corrígelos indicando quién los hizo.`] : []),
      'Te enviamos como mucho un aviso por hora y por local.',
    ], { url: `${ctx.appOrigin}/locales/${orgId}/hoy`, label: 'Ver las alertas' }, { userId, category: 'alerts' });
  },
  monthlySummary: (
    ctx: Ctx,
    to: string,
    userId: string,
    orgName: string,
    orgId: string,
    m: { label: string; from: string; to: string; percent: number; alerts: number; alertsWithoutAction: number; openIncidents: number; gapDays: number },
  ) =>
    layout(ctx, to, 'Resumen mensual', [
      `Resumen de ${m.label} del local ${userText(orgName)}:`,
      `• Cumplimiento de las tareas: ${m.percent} %`,
      `• Días con tareas sin registrar: ${m.gapDays}`,
      `• Alertas: ${m.alerts} (${m.alertsWithoutAction === 0 ? 'todas con acción correctora' : `${m.alertsWithoutAction} sin acción correctora`})`,
      `• Incidencias abiertas: ${m.openIncidents}`,
      'En Informes puedes marcar el mes como revisado y descargar el PDF.',
    ], { url: `${ctx.appOrigin}/locales/${orgId}/informes?desde=${m.from}&hasta=${m.to}`, label: 'Abrir el informe del mes' }, { userId, category: 'summary' }),
  accountDeleted: (ctx: Ctx, to: string) =>
    layout(ctx, to, 'Cuenta eliminada', [`Tu cuenta de ${ctx.appName} se ha eliminado.`]),
};
