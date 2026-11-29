import { sql } from 'kysely';
import type { DB } from '../../db/index.js';
import type { Organization } from '../../db/types.js';
import type { AppDeps } from '../../http/context.js';
import { addDays, diffDays, formatDateEs, localDate, localHour, startOfMonth } from '../../lib/dates.js';
import { emails, mailCtxFrom, userText } from '../../lib/emails.js';
import { enqueueEmail, processOutbox } from '../../lib/outbox.js';
import { isWritable } from '../billing/status.js';
import { computeCompliance } from '../tasks/service.js';
import { HAS_CORRECTIVE_ACTION, periodAlertSummary } from '../reports/summary.js';

/**
 * Bloque C (2E): emails de seguimiento. Todos se ENCOLAN en la bandeja de salida dentro de la misma
 * transacción que su marca «ya enviado» (`lifecycle_emails`, clave única por persona y evento, o
 * `alert_marks` por registro) y bajo un advisory lock: una sola vez aunque haya varias instancias, y
 * nunca un email sin su marca (ni una marca sin su email). El primer intento de envío es posterior.
 * Se respeta la zona horaria del local: los de la prueba y el resumen mensual, entre las 9:00 y las
 * 20:00 locales; las alertas, entre las 7:00 y las 23:00.
 */
const FOLLOWUP_LOCK_KEY = 72_017_005;
const ALERT_LOCK_KEY = 72_017_006;

export const FOLLOWUP_HOURS = { from: 9, to: 20 } as const;
export const ALERT_HOURS = { from: 7, to: 23 } as const;
/** Intervalo mínimo entre emails de alertas de un mismo local. */
export const ALERT_MIN_INTERVAL_MS = 3600_000;

const inHours = (now: Date, tz: string, h: { from: number; to: number }) => {
  const hour = localHour(now, tz);
  return hour >= h.from && hour < h.to;
};

async function deliver(deps: AppDeps, ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const r = await processOutbox(deps.db, deps.mailer, { ids, limit: ids.length });
  return r.sent;
}

/** Marca «enviado» y, solo si es la primera vez, encola el email. Devuelve su id (o null si ya estaba). */
export async function queueOnce(db: DB, userId: string, key: string, orgId: string | null, message: () => ReturnType<typeof emails.welcome>): Promise<string | null> {
  const r = await db
    .insertInto('lifecycle_emails')
    .values({ user_id: userId, dedupe_key: key, organization_id: orgId })
    .onConflict((oc) => oc.columns(['user_id', 'dedupe_key']).doNothing())
    .returning('user_id')
    .executeTakeFirst();
  if (!r) return null;
  return enqueueEmail(db, message());
}

export interface FollowupResult {
  ran: boolean;
  emailsQueued: number;
  emailsSent: number;
}

/** ¿Ha contratado alguna vez esta persona? (alguna suscripción de Stripe en un local suyo). */
const CONTRACTED = sql<boolean>`EXISTS (SELECT 1 FROM memberships cm JOIN organizations co ON co.id = cm.organization_id
  WHERE cm.user_id = u.id AND cm.role = 'owner' AND (co.stripe_subscription_id IS NOT NULL OR co.subscription_status IN ('active', 'past_due', 'unpaid')))`;

/**
 * Ciclo de la prueba: día 1, día 3 (solo si aún no hay registros), día 7 (resumen de la semana) y +7 /
 * +30 días tras acabar la prueba (solo a quien no ha contratado), y resumen mensual de los locales de
 * pago. La bienvenida se encola al verificar el email (auth/routes.ts) y el día 11 es el aviso de fin
 * de prueba existente (`runTrialNotices`): no se duplican aquí.
 * Tolerancia: cada email sale el día indicado o, si el servicio estuvo parado, el siguiente.
 */
export async function runFollowupEmails(deps: AppDeps, now = deps.now()): Promise<FollowupResult> {
  const ctx = mailCtxFrom(deps.config);
  const queued: string[] = [];
  const res = await deps.db.transaction().execute(async (trx) => {
    const lock = await sql<{ ok: boolean }>`SELECT pg_try_advisory_xact_lock(${FOLLOWUP_LOCK_KEY}) AS ok`.execute(trx);
    if (!lock.rows[0]?.ok) return { ran: false };
    const nowTs = now.toISOString();

    // --- Ciclo de la prueba (por persona, con su primer local propio) ------------------------------
    const people = await sql<{ id: string; email: string; trial_ends_at: Date; org_id: string; org_name: string; timezone: string }>`
      SELECT u.id, u.email, u.trial_ends_at, o.id AS org_id, o.name AS org_name, o.timezone
      FROM users u
      JOIN LATERAL (
        SELECT o2.* FROM memberships m JOIN organizations o2 ON o2.id = m.organization_id
        WHERE m.user_id = u.id AND m.role = 'owner' AND o2.deletion_scheduled_at IS NULL
        ORDER BY o2.created_at LIMIT 1) o ON true
      WHERE u.email_verified_at IS NOT NULL AND u.mail_trial AND u.trial_ends_at IS NOT NULL
        AND u.trial_ends_at > ${nowTs}::timestamptz - interval '45 days'
        AND u.trial_ends_at - make_interval(days => ${deps.config.trialDays}) <= ${nowTs}::timestamptz
        AND NOT ${CONTRACTED}
      ORDER BY u.id LIMIT 500`.execute(trx);
    for (const p of people.rows) {
      if (!inHours(now, p.timezone, FOLLOWUP_HOURS)) continue;
      const today = localDate(now, p.timezone);
      const startDay = localDate(new Date(p.trial_ends_at.getTime() - deps.config.trialDays * 86_400_000), p.timezone);
      const d = diffDays(startDay, today);
      const e = diffDays(localDate(p.trial_ends_at, p.timezone), today);
      const push = async (key: string, make: () => ReturnType<typeof emails.welcome>) => {
        const id = await queueOnce(trx, p.id, key, p.org_id, make);
        if (id) queued.push(id);
      };
      if (d >= 1 && d <= 2) await push('trial_d1', () => emails.trialDay1(ctx, p.email, p.id, p.org_name, p.org_id));
      if (d >= 3 && d <= 4) {
        const any = await sql<{ n: number }>`SELECT count(*)::int AS n FROM (SELECT 1 FROM records r JOIN memberships m ON m.organization_id = r.organization_id
          WHERE m.user_id = ${p.id} AND m.role = 'owner' LIMIT 1) x`.execute(trx);
        if ((any.rows[0]?.n ?? 0) === 0) await push('trial_d3', () => emails.trialDay3(ctx, p.email, p.id, p.org_name, p.org_id));
      }
      if (d >= 7 && d <= 8) {
        const org = await trx.selectFrom('organizations').selectAll().where('id', '=', p.org_id).executeTakeFirstOrThrow();
        const to = addDays(today, -1);
        const from = addDays(today, -7);
        const week = await weekStats(trx, org, from, to, now);
        await push('trial_d7', () => emails.trialDay7(ctx, p.email, p.id, p.org_name, p.org_id, { from: formatDateEs(from), to: formatDateEs(to), ...week }));
      }
      if (e >= 7 && e <= 8) await push('trial_post7', () => emails.trialAfter(ctx, p.email, p.id, p.org_name, p.org_id, 7));
      if (e >= 30 && e <= 31) await push('trial_post30', () => emails.trialAfter(ctx, p.email, p.id, p.org_name, p.org_id, 30));
    }

    // --- Resumen mensual de los locales de pago (los 3 primeros días del mes local) -----------------
    const paid = await trx
      .selectFrom('organizations')
      .selectAll()
      .where('stripe_subscription_id', 'is not', null)
      .where('subscription_status', 'in', ['active', 'past_due'])
      .where('deletion_scheduled_at', 'is', null)
      .orderBy('id')
      .limit(500)
      .execute();
    for (const org of paid) {
      if (!inHours(now, org.timezone, FOLLOWUP_HOURS)) continue;
      const today = localDate(now, org.timezone);
      if (Number(today.slice(8, 10)) > 3 || !isWritable(org, now)) continue;
      const prevEnd = addDays(startOfMonth(today), -1);
      const prevStart = startOfMonth(prevEnd);
      // El local ya existía durante ese mes.
      if (localDate(org.created_at, org.timezone) > prevEnd) continue;
      const recipients = await trx
        .selectFrom('memberships as m')
        .innerJoin('users as u', 'u.id', 'm.user_id')
        .select(['u.id', 'u.email'])
        .where('m.organization_id', '=', org.id)
        .where('u.email_verified_at', 'is not', null)
        .where('u.mail_summary', '=', true)
        .orderBy('u.id')
        .execute();
      if (recipients.length === 0) continue;
      const month = prevStart.slice(0, 7);
      const comp = await computeCompliance(trx, org, prevStart, prevEnd, now);
      const alerts = await periodAlertSummary(trx, org, prevStart, prevEnd);
      const label = formatDateEs(prevStart).replace(/^1 de /, '').replace(/ de (\d{4})$/, ' de $1');
      for (const r of recipients) {
        const id = await queueOnce(trx, r.id, `monthly:${org.id}:${month}`, org.id, () =>
          emails.monthlySummary(ctx, r.email, r.id, org.name, org.id, {
            label,
            from: prevStart,
            to: prevEnd,
            percent: comp.overall.percent ?? 100,
            alerts: alerts.alerts,
            alertsWithoutAction: alerts.alerts - alerts.with_action,
            openIncidents: alerts.open_incidents,
            gapDays: comp.overall.daysWithGaps,
          }),
        );
        if (id) queued.push(id);
      }
    }
    return { ran: true };
  });
  const sent = await deliver(deps, queued);
  return { ran: res.ran, emailsQueued: queued.length, emailsSent: sent };
}

async function weekStats(db: DB, org: Organization, from: string, to: string, now: Date) {
  const tz = org.timezone;
  const comp = await computeCompliance(db, org, from, to, now);
  const a = await periodAlertSummary(db, org, from, to);
  const n = await sql<{ n: number }>`SELECT count(*)::int AS n FROM records r WHERE r.organization_id = ${org.id}
    AND r.effective_at >= (${from}::date)::timestamp AT TIME ZONE ${tz} AND r.effective_at < (${to}::date + 1)::timestamp AT TIME ZONE ${tz}`.execute(db);
  return { records: n.rows[0]?.n ?? 0, percent: comp.overall.percent ?? 100, alerts: a.alerts };
}

// ---------------------------------------------------------------------------------------------------
// Alertas
// ---------------------------------------------------------------------------------------------------
export interface AlertsResult {
  ran: boolean;
  organizations: number;
  emailsQueued: number;
  emailsSent: number;
}

interface Candidate {
  id: string;
  type: string;
  data: Record<string, unknown>;
  amends_record_id: string | null;
}

async function rootOf(db: DB, c: Candidate): Promise<string> {
  let id = c.id;
  let parent = c.amends_record_id;
  for (let i = 0; parent && i < 50; i++) {
    id = parent;
    const next = await db.selectFrom('records').select('amends_record_id').where('id', '=', parent).executeTakeFirst();
    parent = next?.amends_record_id ?? null;
  }
  return id;
}

function describeRecord(c: Candidate): string {
  const d = c.data;
  const v = (x: unknown) => userText(String(x ?? ''), 40);
  const n = (x: unknown) => String(x).replace('.', ',');
  switch (c.type) {
    case 'temperatura':
      return `Temperatura de ${v(d.equipmentName)}: ${n(d.value)} °C`;
    case 'aceite':
      return `Aceite de ${v(d.fryerName)}: ${n(d.polarCompounds)} % de compuestos polares`;
    case 'recepcion':
      return `Recepción de ${v(d.product)}`;
    case 'cocinado':
      return `Cocinado de ${v(d.product)}: ${n(d.coreTemp)} °C en el centro`;
    case 'enfriamiento':
      return `Enfriamiento de ${v(d.product)}`;
    case 'plagas':
      return 'Revisión de plagas con indicios';
    case 'incidencia':
      return `Incidencia: ${v(d.description)}`;
    default:
      return `Registro de ${c.type}`;
  }
}

/**
 * Alertas por email a propietarios y encargados: un registro fuera de rango sin acción correctora, una
 * incidencia abierta más de 24 h o un registro con la firma sin verificar. Agrupadas: como mucho un
 * email por local y hora (`organizations.last_alert_email_at`) con el resumen de todo lo pendiente.
 * Cada registro (por su registro raíz, para que una corrección que sigue sin acción no lo repita) se
 * avisa una sola vez (`alert_marks`).
 */
export async function runAlertEmails(deps: AppDeps, now = deps.now()): Promise<AlertsResult> {
  const ctx = mailCtxFrom(deps.config);
  const queued: string[] = [];
  const nowTs = now.toISOString();
  const res = await deps.db.transaction().execute(async (trx) => {
    const lock = await sql<{ ok: boolean }>`SELECT pg_try_advisory_xact_lock(${ALERT_LOCK_KEY}) AS ok`.execute(trx);
    if (!lock.rows[0]?.ok) return { ran: false, organizations: 0 };
    const orgs = await trx
      .selectFrom('organizations')
      .selectAll()
      .where('deletion_scheduled_at', 'is', null)
      .where(sql<boolean>`(last_alert_email_at IS NULL OR last_alert_email_at <= ${nowTs}::timestamptz - make_interval(secs => ${ALERT_MIN_INTERVAL_MS / 1000}))`)
      .where(sql<boolean>`EXISTS (SELECT 1 FROM records r WHERE r.organization_id = organizations.id AND r.effective_at > ${nowTs}::timestamptz - interval '8 days' AND (r.alert OR r.unverified_signature IS NOT NULL))`)
      .orderBy('id')
      .limit(300)
      .execute();
    let sentOrgs = 0;
    for (const org of orgs) {
      if (!isWritable(org, now) || !inHours(now, org.timezone, ALERT_HOURS)) continue;
      const notSuperseded = sql<boolean>`NOT EXISTS (SELECT 1 FROM records a WHERE a.amends_record_id = r.id)`;
      const base = () => trx.selectFrom('records as r').select(['r.id', 'r.type', 'r.data', 'r.amends_record_id']).where('r.organization_id', '=', org.id).where(notSuperseded).orderBy('r.effective_at', 'desc').limit(60);
      const found: { kind: 'out_of_range' | 'incident_open' | 'unverified'; rows: Candidate[] }[] = [
        {
          kind: 'out_of_range',
          rows: await base()
            .where('r.alert', '=', true)
            .where('r.type', '!=', 'incidencia')
            .where('r.unverified_signature', 'is', null)
            .where(sql<boolean>`NOT ${HAS_CORRECTIVE_ACTION}`)
            .where(sql<boolean>`r.effective_at > ${nowTs}::timestamptz - interval '48 hours'`)
            .execute(),
        },
        {
          kind: 'incident_open',
          rows: await base()
            .where('r.type', '=', 'incidencia')
            .where('r.alert', '=', true)
            .where(sql<boolean>`r.effective_at <= ${nowTs}::timestamptz - interval '24 hours' AND r.effective_at > ${nowTs}::timestamptz - interval '7 days'`)
            .execute(),
        },
        {
          kind: 'unverified',
          rows: await base()
            .where('r.unverified_signature', 'is not', null)
            .where(sql<boolean>`r.created_at > ${nowTs}::timestamptz - interval '7 days'`)
            .execute(),
        },
      ];
      const fresh: { kind: 'out_of_range' | 'incident_open' | 'unverified'; root: string; c: Candidate }[] = [];
      for (const f of found) {
        const seen = new Set<string>();
        const roots = new Map<string, Candidate>();
        for (const c of f.rows) roots.set(await rootOf(trx, c), c);
        if (roots.size === 0) continue;
        const marked = await trx.selectFrom('alert_marks').select('record_id').where('organization_id', '=', org.id).where('kind', '=', f.kind).where('record_id', 'in', [...roots.keys()]).execute();
        for (const m of marked) seen.add(m.record_id);
        for (const [root, c] of roots) if (!seen.has(root)) fresh.push({ kind: f.kind, root, c });
      }
      if (fresh.length === 0) continue;
      const recipients = await trx
        .selectFrom('memberships as m')
        .innerJoin('users as u', 'u.id', 'm.user_id')
        .select(['u.id', 'u.email'])
        .where('m.organization_id', '=', org.id)
        .where('u.email_verified_at', 'is not', null)
        .where('u.mail_alerts', '=', true)
        .orderBy('u.id')
        .execute();
      // Todos los avisos se marcan aunque nadie los reciba (alguien se dio de baja): no se acumulan para el futuro.
      await trx
        .insertInto('alert_marks')
        .values(fresh.map((f) => ({ organization_id: org.id, kind: f.kind, record_id: f.root })))
        .onConflict((oc) => oc.doNothing())
        .execute();
      await trx.updateTable('organizations').set({ last_alert_email_at: now }).where('id', '=', org.id).execute();
      if (recipients.length === 0) continue;
      const items = {
        outOfRange: fresh.filter((f) => f.kind === 'out_of_range').map((f) => describeRecord(f.c)),
        incidents: fresh.filter((f) => f.kind === 'incident_open').map((f) => describeRecord(f.c)),
        unverified: fresh.filter((f) => f.kind === 'unverified').length,
      };
      for (const r of recipients) queued.push(await enqueueEmail(trx, emails.alertDigest(ctx, r.email, r.id, org.name, org.id, items)));
      sentOrgs += 1;
    }
    return { ran: true, organizations: sentOrgs };
  });
  const sent = await deliver(deps, queued);
  return { ran: res.ran, organizations: res.organizations, emailsQueued: queued.length, emailsSent: sent };
}
