import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql } from 'kysely';
import * as S from '../../schemas/index.js';
import { idParam, parse } from '../../http/validation.js';
import { orgCtx, requireUser, requireWritable } from '../../http/guards.js';
import { AppError, notFound } from '../../lib/errors.js';
import { enforce } from '../../lib/rate-limit.js';
import { toPage } from '../../lib/pagination.js';
import type { DB } from '../../db/index.js';
import { recordView } from '../views.js';
import { createRecord, parseOfflineMeta } from './service.js';
import { idempotencyKey, withIdempotency } from './idempotency.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * H1 (2C): la cola de la web envía `X-Queue-Owner: <id del usuario que anotó>`. Si la sesión es de otra
 * persona (navegador compartido), 409 QUEUE_OWNER_MISMATCH y no se guarda nada: el registro espera en la
 * cola a que vuelva a entrar su dueño. Sin cabecera (altas normales), nada cambia.
 */
export function queueOwnerMatches(req: FastifyRequest, userId: string): void {
  const raw = req.headers['x-queue-owner'];
  if (raw === undefined) return;
  const v = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
  if (!UUID_RE.test(v)) throw new AppError(400, 'VALIDATION_ERROR', 'La cabecera X-Queue-Owner debe ser un UUID', [{ path: 'X-Queue-Owner', message: 'Debe ser un UUID' }]);
  if (v.toLowerCase() !== userId.toLowerCase()) {
    throw new AppError(409, 'QUEUE_OWNER_MISMATCH', 'Este registro lo anotó otra cuenta en este dispositivo: se enviará cuando vuelva a entrar esa persona.');
  }
}

export function amendedBySelect() {
  return sql<string | null>`(SELECT a.id FROM records a WHERE a.amends_record_id = r.id)`.as('amended_by');
}

/**
 * Historial: del hecho más reciente al más antiguo y, a igual fecha del hecho (un original y sus
 * correcciones la comparten), en orden de inserción: original → corrección → corrección…
 * Paginación keyset por (effective_at DESC, seq ASC); un cursor ajeno da una página vacía.
 */
function historyAfter(cursor: string, orgId: string) {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM records c WHERE c.id = ${cursor} AND c.organization_id = ${orgId}
      AND (r.effective_at < c.effective_at OR (r.effective_at = c.effective_at AND r.seq > c.seq)))`;
}

async function getRecord(db: DB, orgId: string, id: string) {
  return db.selectFrom('records as r').selectAll('r').select(amendedBySelect()).where('r.id', '=', id).where('r.organization_id', '=', orgId).executeTakeFirst();
}

export async function recordRoutes(app: FastifyInstance): Promise<void> {
  const { db, config, rateLimiter } = app.deps;
  /** Límite holgado de altas (registros y enmiendas) por usuario y local. */
  const limitCreate = (userId: string, orgId: string) =>
    enforce(rateLimiter, `records:user:${userId}:org:${orgId}`, config.rateLimits.recordCreateUser, 'Demasiados registros seguidos. Espera un minuto.');

  app.get('/', async (req) => {
    const ctx = orgCtx(req);
    const q = parse(S.listRecordsQuery, req.query);
    const tz = ctx.org.timezone;
    let query = db.selectFrom('records as r').selectAll('r').select(amendedBySelect()).where('r.organization_id', '=', ctx.org.id);
    if (q.type) query = query.where('r.type', '=', q.type);
    if (q.equipmentId) query = query.where('r.equipment_id', '=', q.equipmentId);
    if (q.staffId) query = query.where('r.staff_id', '=', q.staffId);
    if (q.alert !== undefined) query = query.where('r.alert', '=', q.alert);
    // Fechas y orden por la fecha del hecho (effective_at): una enmienda aparece junto al original.
    if (q.from) query = query.where('r.effective_at', '>=', sql<Date>`(${q.from}::date)::timestamp AT TIME ZONE ${tz}`);
    if (q.to) query = query.where('r.effective_at', '<', sql<Date>`(${q.to}::date + 1)::timestamp AT TIME ZONE ${tz}`);
    if (q.cursor) query = query.where(historyAfter(q.cursor, ctx.org.id));
    const rows = await query.orderBy('r.effective_at', 'desc').orderBy('r.seq', 'asc').limit(q.limit + 1).execute();
    return toPage(rows, q.limit, (r) => r.id, recordView);
  });

  app.get('/:recordId', async (req) => {
    const ctx = orgCtx(req);
    const id = idParam(req.params, 'recordId', 'Registro');
    const rec = await getRecord(db, ctx.org.id, id);
    if (!rec) throw notFound('Registro');
    const amends = rec.amends_record_id ? await getRecord(db, ctx.org.id, rec.amends_record_id) : undefined;
    const amendedBy = rec.amended_by ? await getRecord(db, ctx.org.id, rec.amended_by) : undefined;
    return {
      record: recordView(rec),
      amends: amends ? recordView(amends) : null,
      amendedBy: amendedBy ? recordView(amendedBy) : null,
    };
  });

  app.post('/', async (req, reply) => {
    const ctx = requireWritable(req);
    const auth = requireUser(req);
    const body = parse(S.createRecordBody, req.body);
    // 2C: registro enviado desde la cola sin conexión (hora del dispositivo). No entra en la huella de
    // idempotencia: la hora de envío cambia en cada reintento.
    const offline = parseOfflineMeta(req.body);
    // N4: la huella incluye el usuario de la sesión: la misma clave con OTRO usuario del local → 409.
    // H1: un envío de la cola web lleva su dueño; con la sesión de otra persona no se guarda nada.
    queueOwnerMatches(req, auth.user.id);
    const key = idempotencyKey(req);
    await limitCreate(auth.user.id, ctx.org.id);
    const { record, replayed } = await withIdempotency(db, { orgId: ctx.org.id, key, scope: `records:user:${auth.user.id}`, payload: body }, (tx) =>
      createRecord(
        tx,
        ctx.org,
        { userId: auth.user.id, userName: auth.user.name, staffId: body.staffId ?? null, deviceId: null },
        body.type,
        body.data,
        undefined,
        { now: app.deps.now(), offline },
      ),
    );
    if (replayed) reply.header('Idempotent-Replayed', 'true');
    return reply.status(replayed ? 200 : 201).send({ record: recordView(record) });
  });

  app.post('/:recordId/amendments', async (req, reply) => {
    const ctx = requireWritable(req);
    const auth = requireUser(req);
    const id = idParam(req.params, 'recordId', 'Registro');
    const body = parse(S.amendmentBody, req.body);
    const offline = parseOfflineMeta(req.body);
    const key = idempotencyKey(req);
    await limitCreate(auth.user.id, ctx.org.id);
    const { record, replayed } = await withIdempotency(db, { orgId: ctx.org.id, key, scope: `amendment:${id}`, payload: body }, (tx) =>
      createRecord(
        tx,
        ctx.org,
        // Sin `staffId` se conserva el firmante del original; con otro, se cambia (el motivo es obligatorio).
        { userId: auth.user.id, userName: auth.user.name, staffId: body.staffId, deviceId: null },
        null, // el tipo es el del registro original
        body.data,
        { originalId: id, reason: body.reason },
        { now: app.deps.now(), offline },
      ),
    );
    if (replayed) reply.header('Idempotent-Replayed', 'true');
    return reply.status(replayed ? 200 : 201).send({ record: recordView(record) });
  });
}
