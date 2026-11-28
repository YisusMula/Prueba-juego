/**
 * Fase 2, bloque B (2C): registros anotados sin conexión y enviados después desde la cola del
 * dispositivo. La hora observada la calcula la base de datos (0014); el PIN de la tablet lo verifica
 * el servidor al sincronizar. Las pruebas con el rol real de la app están en `eval-fase1c.test.ts`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { LightMyRequestResponse } from 'fastify';
import { sql } from 'kysely';
import { closeTestApp, createStaff, createTestApp, firstEquipment, json, resetDb, setupOwner, type TestCtx } from './helpers.js';
import { CSV_HEADERS, csvRow, formatRow, notes, type ReportRecord } from '../src/modules/reports/format.js';
import { offlineSummaryText } from '../src/modules/reports/pdf.js';
import { offlineNote } from '../src/schemas/index.js';

// Reloj del servidor controlable: el propietario (base de pruebas) inserta con la hora que da la app.
let clock = new Date('2026-11-10T23:10:00Z'); // 00:10 del 11/11 en Madrid
let ctx: TestCtx;
beforeAll(async () => {
  ctx = await createTestApp({ now: () => clock });
});
afterAll(async () => closeTestApp(ctx));
beforeEach(async () => {
  clock = new Date('2026-11-10T23:10:00Z');
  await resetDb(ctx);
});

const min = (n: number) => n * 60_000;
const iso = (t: number | Date) => new Date(t).toISOString();

async function withKiosk(email: string) {
  const o = await setupOwner(ctx, email);
  const dev = json(await o.client.post(`${o.base}/devices`, { name: 'Tablet' }));
  const k = (method: 'GET' | 'POST', url: string, payload?: object, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> =>
    ctx.app.inject({ method, url, headers: { authorization: `Bearer ${dev.token}`, ...headers }, ...(payload ? { payload } : {}) });
  return { ...o, k, deviceToken: dev.token as string };
}

describe('2C web: hora observada de un registro anotado sin conexión', () => {
  it('una lectura de las 23:50 enviada a las 00:10 cuenta en su día, con las dos horas', async () => {
    const o = await setupOwner(ctx, 'web-off@example.com');
    const fridge = await firstEquipment(ctx, o.org.id, 'camara');
    const now = clock.getTime();
    const res = await o.client.post(
      `${o.base}/records`,
      { type: 'temperatura', data: { equipmentId: fridge.id, value: 3 }, offline: true, clientRecordedAt: iso(now - min(20)), clientSentAt: iso(now) },
      { 'idempotency-key': randomUUID() },
    );
    expect(res.statusCode).toBe(201);
    const r = json(res).record;
    expect(r.createdAt).toBe(iso(now));
    expect(r.effectiveAt).toBe(iso(now - min(20)));
    expect(r.offline).toMatchObject({ status: 'ok', observedAt: iso(now - min(20)), receivedAt: iso(now), clockSkewSeconds: 0, clockSkewed: false });
    // Del día 10 en Madrid (23:50), aunque llegó el 11.
    const day10 = json(await o.client.get(`${o.base}/records?from=2026-11-10&to=2026-11-10`)).items;
    expect(day10.map((x: { id: string }) => x.id)).toContain(r.id);
    const day11 = json(await o.client.get(`${o.base}/records?from=2026-11-11&to=2026-11-11`)).items;
    expect(day11).toHaveLength(0);
    // Un registro normal no lleva marca.
    const normal = json(await o.client.post(`${o.base}/records`, { type: 'temperatura', data: { equipmentId: fridge.id, value: 3 } })).record;
    expect(normal.offline).toBeNull();
    expect(normal.effectiveAt).toBe(normal.createdAt);
  });

  it('corrige el desfase del reloj del dispositivo y lo marca si supera 5 minutos', async () => {
    const o = await setupOwner(ctx, 'skew@example.com');
    const fridge = await firstEquipment(ctx, o.org.id, 'camara');
    const now = clock.getTime();
    // El reloj de la tablet va 30 min atrasado: anotó «hace 10 min» según él y lo envía «ahora» según él.
    const dev = now - min(30);
    const r = json(
      await o.client.post(`${o.base}/records`, { type: 'temperatura', data: { equipmentId: fridge.id, value: 2 }, offline: true, clientRecordedAt: iso(dev - min(10)), clientSentAt: iso(dev) }),
    ).record;
    expect(r.effectiveAt).toBe(iso(now - min(10)));
    expect(r.offline).toMatchObject({ status: 'ok', clockSkewSeconds: 1800, clockSkewed: true });
    // 3 min de desfase: corregido pero sin marca.
    const r2 = json(
      await o.client.post(`${o.base}/records`, { type: 'temperatura', data: { equipmentId: fridge.id, value: 2 }, offline: true, clientRecordedAt: iso(now + min(3) - min(5)), clientSentAt: iso(now + min(3)) }),
    ).record;
    expect(r2.effectiveAt).toBe(iso(now - min(5)));
    expect(r2.offline).toMatchObject({ clockSkewSeconds: -180, clockSkewed: false });
    const note = offlineNote({ ...r.offline, deviceRecordedAt: r.offline.deviceRecordedAt }, 'Europe/Madrid');
    expect(note).toBe('Anotado sin conexión a las 00:00 del 11/11/2026 · recibido a las 00:10 del 11/11/2026 · reloj del dispositivo desajustado (30 min atrasado)');
  });

  it('anotado hace más de 24 h: no se pierde, cuenta el día en que llega y queda marcado', async () => {
    const o = await setupOwner(ctx, 'late@example.com');
    const fridge = await firstEquipment(ctx, o.org.id, 'camara');
    const now = clock.getTime();
    const res = await o.client.post(`${o.base}/records`, {
      type: 'temperatura',
      data: { equipmentId: fridge.id, value: 9, correctiveAction: 'Revisada la puerta' },
      offline: true,
      clientRecordedAt: iso(now - min(26 * 60)),
      clientSentAt: iso(now),
    });
    expect(res.statusCode).toBe(201);
    const r = json(res).record;
    expect(r.effectiveAt).toBe(r.createdAt);
    expect(r.offline).toMatchObject({ status: 'late', observedAt: null, deviceRecordedAt: iso(now - min(26 * 60)) });
    expect(offlineNote(r.offline, 'Europe/Madrid')).toBe(
      'Anotado sin conexión hace más de 26 h (fuera de plazo); el dispositivo indicaba las 22:10 del 09/11/2026 · recibido a las 00:10 del 11/11/2026 · cuenta en la fecha de recepción',
    );
    // Justo dentro de la ventana (23 h 59 min): sí cuenta en su hora.
    const r2 = json(
      await o.client.post(`${o.base}/records`, { type: 'temperatura', data: { equipmentId: fridge.id, value: 3 }, offline: true, clientRecordedAt: iso(now - min(23 * 60 + 59)), clientSentAt: iso(now) }),
    ).record;
    expect(r2.offline.status).toBe('ok');
    expect(r2.effectiveAt).toBe(iso(now - min(23 * 60 + 59)));
  });

  it('la ventana la fija el propietario del servicio (enregla_owner_settings), no la petición', async () => {
    const o = await setupOwner(ctx, 'window@example.com');
    const fridge = await firstEquipment(ctx, o.org.id, 'camara');
    await sql`UPDATE enregla_owner_settings SET value = '2' WHERE key = 'offline_window_hours'`.execute(ctx.deps.db);
    try {
      const now = clock.getTime();
      const r = json(
        await o.client.post(`${o.base}/records`, { type: 'temperatura', data: { equipmentId: fridge.id, value: 3 }, offline: true, clientRecordedAt: iso(now - min(3 * 60)), clientSentAt: iso(now) }),
      ).record;
      expect(r.offline.status).toBe('late');
      expect(r.effectiveAt).toBe(r.createdAt);
    } finally {
      await sql`UPDATE enregla_owner_settings SET value = '24' WHERE key = 'offline_window_hours'`.execute(ctx.deps.db);
    }
  });

  it('hora del dispositivo posterior al envío: se guarda con la hora de recepción y marcado como incoherente', async () => {
    const o = await setupOwner(ctx, 'incoh@example.com');
    const fridge = await firstEquipment(ctx, o.org.id, 'camara');
    const now = clock.getTime();
    const r = json(
      await o.client.post(`${o.base}/records`, { type: 'temperatura', data: { equipmentId: fridge.id, value: 3 }, offline: true, clientRecordedAt: iso(now + min(10)), clientSentAt: iso(now) }),
    ).record;
    expect(r.offline.status).toBe('inconsistent');
    expect(r.effectiveAt).toBe(r.createdAt);
    // Un minuto «en el futuro» (reloj corregido entre anotar y enviar) se admite y se guarda como la recepción.
    const r2 = json(
      await o.client.post(`${o.base}/records`, { type: 'temperatura', data: { equipmentId: fridge.id, value: 3 }, offline: true, clientRecordedAt: iso(now + min(1)), clientSentAt: iso(now) }),
    ).record;
    expect(r2.offline.status).toBe('ok');
    expect(r2.effectiveAt).toBe(r2.createdAt);
  });

  it('validación: faltan las horas, fechas absurdas, y las correcciones no se envían sin conexión', async () => {
    const o = await setupOwner(ctx, 'val@example.com');
    const fridge = await firstEquipment(ctx, o.org.id, 'camara');
    const data = { equipmentId: fridge.id, value: 3 };
    const bad = await o.client.post(`${o.base}/records`, { type: 'temperatura', data, offline: true, clientSentAt: iso(clock) });
    expect(bad.statusCode).toBe(400);
    expect(json(bad).error.details[0].path).toBe('clientRecordedAt');
    expect((await o.client.post(`${o.base}/records`, { type: 'temperatura', data, offline: true, clientRecordedAt: '1999-01-01T00:00:00Z', clientSentAt: iso(clock) })).statusCode).toBe(400);
    expect((await o.client.post(`${o.base}/records`, { type: 'temperatura', data, offline: true, clientRecordedAt: 'ayer', clientSentAt: iso(clock) })).statusCode).toBe(400);
    const r = json(await o.client.post(`${o.base}/records`, { type: 'temperatura', data })).record;
    const am = await o.client.post(`${o.base}/records/${r.id}/amendments`, { reason: 'x', data, offline: true, clientRecordedAt: iso(clock), clientSentAt: iso(clock) });
    expect(am.statusCode).toBe(400);
    expect(json(am).error.details[0].path).toBe('offline');
    // Sin «offline: true», las horas del dispositivo se ignoran (no hay forma de atrasar nada).
    const ign = json(await o.client.post(`${o.base}/records`, { type: 'temperatura', data, offline: false, clientRecordedAt: iso(clock.getTime() - min(60)), clientSentAt: iso(clock) })).record;
    expect(ign.offline).toBeNull();
    expect(ign.effectiveAt).toBe(ign.createdAt);
  });

  it('idempotencia: los reintentos de la cola (otra hora de envío, o tras un primer intento con conexión) no duplican', async () => {
    const o = await setupOwner(ctx, 'idem@example.com');
    const fridge = await firstEquipment(ctx, o.org.id, 'camara');
    const key = randomUUID();
    const now = clock.getTime();
    const body = { type: 'temperatura', data: { equipmentId: fridge.id, value: 3 }, offline: true, clientRecordedAt: iso(now - min(5)) };
    const a = await o.client.post(`${o.base}/records`, { ...body, clientSentAt: iso(now) }, { 'idempotency-key': key });
    clock = new Date(now + min(1));
    const b = await o.client.post(`${o.base}/records`, { ...body, clientSentAt: iso(now + min(1)) }, { 'idempotency-key': key });
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(200);
    expect(json(b).record.id).toBe(json(a).record.id);
    // Primer intento «con conexión» que llegó al servidor pero cuya respuesta se perdió; la cola lo reenvía.
    const key2 = randomUUID();
    const c = await o.client.post(`${o.base}/records`, { type: 'temperatura', data: { equipmentId: fridge.id, value: 4 } }, { 'idempotency-key': key2 });
    const d = await o.client.post(`${o.base}/records`, { type: 'temperatura', data: { equipmentId: fridge.id, value: 4 }, offline: true, clientRecordedAt: iso(now), clientSentAt: iso(now + min(1)) }, { 'idempotency-key': key2 });
    expect(d.statusCode).toBe(200);
    expect(json(d).record.id).toBe(json(c).record.id);
    expect(json(d).record.offline).toBeNull();
    const n = await ctx.deps.db.selectFrom('records').select(sql<number>`count(*)::int`.as('n')).where('organization_id', '=', o.org.id).executeTakeFirstOrThrow();
    expect(n.n).toBe(2);
  });

  it('un enfriamiento iniciado y cerrado sin conexión: el cierre usa la hora a la que se anotó', async () => {
    const o = await setupOwner(ctx, 'cool@example.com');
    const now = clock.getTime();
    const start = json(
      await o.client.post(`${o.base}/records`, {
        type: 'enfriamiento',
        data: { phase: 'inicio', product: 'Caldo', startTemp: 65 },
        offline: true,
        clientRecordedAt: iso(now - min(100)),
        clientSentAt: iso(now),
      }),
    ).record;
    expect(start.effectiveAt).toBe(iso(now - min(100)));
    const close = await o.client.post(`${o.base}/records`, {
      type: 'enfriamiento',
      data: { phase: 'fin', startRecordId: start.id, endTemp: 8 },
      offline: true,
      clientRecordedAt: iso(now - min(10)),
      clientSentAt: iso(now),
    });
    expect(close.statusCode).toBe(201);
    const c = json(close).record;
    expect(c.effectiveAt).toBe(iso(now - min(10)));
    expect(c.data).toMatchObject({ minutes: 90, overTime: false, endedAt: iso(now - min(10)), startedAt: iso(now - min(100)) });
    // Más de 2 h entre las dos anotaciones → fuera de tiempo (con acción correctora).
    const s2 = json(
      await o.client.post(`${o.base}/records`, { type: 'enfriamiento', data: { phase: 'inicio', product: 'Arroz', startTemp: 70 }, offline: true, clientRecordedAt: iso(now - min(200)), clientSentAt: iso(now) }),
    ).record;
    const bad = await o.client.post(`${o.base}/records`, { type: 'enfriamiento', data: { phase: 'fin', startRecordId: s2.id, endTemp: 8 }, offline: true, clientRecordedAt: iso(now - min(30)), clientSentAt: iso(now) });
    expect(bad.statusCode).toBe(400);
    expect(json(bad).error.details[0].path).toBe('data.correctiveAction');
  });
});

describe('2C tablet: firma sin conexión verificada al sincronizar', () => {
  const offlineBody = (staffId: string, pin: string | undefined, equipmentId: string, minutesAgo = 5) => ({
    staffId,
    ...(pin !== undefined ? { pin } : {}),
    type: 'temperatura',
    data: { equipmentId, value: 3 },
    offline: true,
    clientRecordedAt: iso(clock.getTime() - min(minutesAgo)),
    clientSentAt: iso(clock),
  });

  it('PIN correcto: firmado por la persona; PIN incorrecto: sin firmante, con alerta en Hoy y el fallo contado', async () => {
    const o = await withKiosk('kpin@example.com');
    const fridge = await firstEquipment(ctx, o.org.id, 'camara');
    const ana = await createStaff(ctx, o.org.id, 'Ana', '1234');
    const ok = await o.k('POST', '/api/kiosk/records', offlineBody(ana.id, '1234', fridge.id));
    expect(ok.statusCode).toBe(201);
    expect(json(ok).record).toMatchObject({ staff: { id: ana.id, name: 'Ana' }, signature: 'Ana', signatureUnverified: null, offline: { status: 'ok' } });

    const bad = await o.k('POST', '/api/kiosk/records', offlineBody(ana.id, '9999', fridge.id), { 'idempotency-key': randomUUID() });
    expect(bad.statusCode).toBe(201);
    const r = json(bad).record;
    expect(r.staff).toBeNull();
    expect(r.user).toBeNull();
    expect(r.signature).toBe('Firma no verificada al enviar');
    expect(r.signatureUnverified).toBe('invalid_pin');
    // I3: la persona elegida solo figura aparte, como «indicada sin verificar»; nunca como firmante.
    const { claimedStaff, ...rest } = r;
    expect(JSON.stringify(rest)).not.toContain('Ana');
    expect(claimedStaff).toMatchObject({ name: 'Ana' });
    const st = await ctx.deps.db.selectFrom('staff').select('pin_failed_count').where('id', '=', ana.id).executeTakeFirstOrThrow();
    expect(st.pin_failed_count).toBe(1);
    const ev = await ctx.deps.db.selectFrom('audit_events').selectAll().where('event', '=', 'record.signature_unverified').execute();
    expect(ev[0]!.metadata).toMatchObject({ recordId: r.id, claimedStaffId: ana.id, reason: 'invalid_pin' });
    // Alerta en Hoy (web y tablet).
    const today = json(await o.client.get(`${o.base}/tasks/today`));
    const alert = today.alerts.find((a: { kind: string }) => a.kind === 'firma_no_verificada');
    expect(alert).toMatchObject({ recordId: r.id, message: expect.stringMatching(/firma sin verificar: .*decía ser Ana \(PIN incorrecto\)/) });
    // Con conexión, un PIN incorrecto sigue rechazándose (no se guarda nada).
    const online = await o.k('POST', '/api/kiosk/records', { staffId: ana.id, pin: '9999', type: 'temperatura', data: { equipmentId: fridge.id, value: 3 } });
    expect(online.statusCode).toBe(401);
    // El responsable lo corrige en la web indicando quién lo hizo: la alerta desaparece.
    const am = await o.client.post(`${o.base}/records/${r.id}/amendments`, { reason: 'Lo hizo Ana (comprobado)', staffId: ana.id, data: { equipmentId: fridge.id, value: 3 } });
    expect(am.statusCode).toBe(201);
    expect(json(am).record.signature).toMatch(/^Ana \(anotado por /);
    const after = json(await o.client.get(`${o.base}/tasks/today`));
    expect(after.alerts.some((a: { kind: string }) => a.kind === 'firma_no_verificada')).toBe(false);
  });

  it('persona bloqueada, desactivada o sin PIN enviado: sin firmante; persona sin PIN: firmado con su nombre', async () => {
    const o = await withKiosk('klock@example.com');
    const fridge = await firstEquipment(ctx, o.org.id, 'camara');
    const marta = await createStaff(ctx, o.org.id, 'Marta', '5678');
    await sql`UPDATE staff SET pin_locked_until = now() + interval '10 minutes' WHERE id = ${marta.id}`.execute(ctx.deps.db);
    const locked = json(await o.k('POST', '/api/kiosk/records', offlineBody(marta.id, '5678', fridge.id))).record;
    expect(locked).toMatchObject({ staff: null, signatureUnverified: 'locked' });
    const luis = await createStaff(ctx, o.org.id, 'Luis', '1111');
    await sql`UPDATE staff SET active = false WHERE id = ${luis.id}`.execute(ctx.deps.db);
    expect(json(await o.k('POST', '/api/kiosk/records', offlineBody(luis.id, '1111', fridge.id))).record).toMatchObject({ staff: null, signatureUnverified: 'inactive' });
    const eva = await createStaff(ctx, o.org.id, 'Eva', '2222');
    expect(json(await o.k('POST', '/api/kiosk/records', offlineBody(eva.id, undefined, fridge.id))).record).toMatchObject({ staff: null, signatureUnverified: 'pin_required' });
    const pepe = await createStaff(ctx, o.org.id, 'Pepe');
    expect(json(await o.k('POST', '/api/kiosk/records', offlineBody(pepe.id, undefined, fridge.id))).record).toMatchObject({ staff: { name: 'Pepe' }, signatureUnverified: null });
    // Con conexión, la persona desactivada se sigue rechazando.
    expect((await o.k('POST', '/api/kiosk/records', { staffId: luis.id, type: 'temperatura', data: { equipmentId: fridge.id, value: 3 } })).statusCode).toBe(400);
    // Una persona de otro local: 404 (la cola lo enseña como error; nunca se guarda a nombre de nadie).
    const other = await setupOwner(ctx, 'otro-local@example.com');
    const ajena = await createStaff(ctx, other.org.id, 'Ajena');
    expect((await o.k('POST', '/api/kiosk/records', offlineBody(ajena.id, undefined, fridge.id))).statusCode).toBe(404);
  });

  it('una sincronización de 100 registros seguidos tras horas sin conexión pasa los límites (y el exceso se frena)', async () => {
    const o = await withKiosk('kburst@example.com');
    const fridge = await firstEquipment(ctx, o.org.id, 'camara');
    const ana = await createStaff(ctx, o.org.id, 'Ana', '1234');
    for (let i = 0; i < 100; i++) {
      const res = await o.k('POST', '/api/kiosk/records', offlineBody(ana.id, '1234', fridge.id, 600 - i * 5), { 'idempotency-key': randomUUID() });
      expect(res.statusCode, `registro ${i}: ${res.body}`).toBe(201);
    }
    let limited = false;
    for (let i = 0; i < 40 && !limited; i++) {
      const res = await o.k('POST', '/api/kiosk/records', offlineBody(ana.id, '1234', fridge.id, 1), { 'idempotency-key': randomUUID() });
      limited = res.statusCode === 429;
    }
    expect(limited).toBe(true);
    const rows = await ctx.deps.db.selectFrom('records').select(['effective_at', 'seq']).where('organization_id', '=', o.org.id).orderBy('seq').execute();
    expect(rows.length).toBeGreaterThanOrEqual(100);
    // En orden: la hora observada de los 100 primeros crece con el orden de envío (FIFO).
    for (let i = 1; i < 100; i++) expect(rows[i]!.effective_at.getTime()).toBeGreaterThan(rows[i - 1]!.effective_at.getTime());
  }, 60_000);
});

describe('2C transparencia: PDF y CSV', () => {
  it('Notas, columnas del CSV y resumen del PDF', async () => {
    const o = await withKiosk('report@example.com');
    const fridge = await firstEquipment(ctx, o.org.id, 'camara');
    const ana = await createStaff(ctx, o.org.id, 'Ana', '1234');
    const now = clock.getTime();
    const mk = async (body: object) => json(await o.k('POST', '/api/kiosk/records', { staffId: ana.id, type: 'temperatura', data: { equipmentId: fridge.id, value: 3 }, offline: true, ...body })).record;
    const ok = await mk({ pin: '1234', clientRecordedAt: iso(now - min(20)), clientSentAt: iso(now) });
    const late = await mk({ pin: '1234', clientRecordedAt: iso(now - min(30 * 60)), clientSentAt: iso(now) });
    const skew = await mk({ pin: '0000', clientRecordedAt: iso(now - min(60)), clientSentAt: iso(now - min(45)) });
    const rows = await ctx.deps.db.selectFrom('records').selectAll().where('organization_id', '=', o.org.id).orderBy('seq').execute();
    const rr = (id: string) => ({ ...rows.find((x) => x.id === id)!, amended_by: null }) as ReportRecord;
    expect(notes(rr(ok.id), 'Europe/Madrid')).toBe('Anotado sin conexión a las 23:50 del 10/11/2026 · recibido a las 00:10 del 11/11/2026 · Cuenta en el día del hecho aunque se recibió el 11/11/2026');
    expect(notes(rr(late.id), 'Europe/Madrid')).toMatch(/^Anotado sin conexión hace más de 30 h \(fuera de plazo\); el dispositivo indicaba las 18:10 del 09\/11\/2026/);
    const skewNote = notes(rr(skew.id), 'Europe/Madrid');
    expect(skewNote).toMatch(/Anotado sin conexión a las 23:55 del 10\/11\/2026 · recibido a las 00:10 del 11\/11\/2026 · reloj del dispositivo desajustado \(45 min atrasado\)/);
    expect(skewNote).toMatch(/Firma no verificada al enviar \(PIN incorrecto\)/);
    expect(formatRow('temperatura', rr(skew.id), 'Europe/Madrid')[4]).toBe('Firma no verificada al enviar');
    const csv = csvRow(rr(skew.id), 'Europe/Madrid');
    const col = (h: string) => csv[CSV_HEADERS.indexOf(h)];
    expect(col('anotado_sin_conexion')).toBe('sí');
    expect(col('hora_observada')).toBe('10/11/2026 23:55');
    expect(col('reloj_desajustado')).toBe('sí');
    expect(col('desfase_reloj_s')).toBe('2700');
    expect(col('firma_no_verificada')).toBe('PIN incorrecto');
    expect(col('firma')).toBe('Firma no verificada al enviar');
    expect(csvRow(rr(late.id), 'Europe/Madrid')[CSV_HEADERS.indexOf('estado_sin_conexion')]).toBe('fuera de plazo');
    // CSV por HTTP: las columnas nuevas al final.
    const res = await o.client.get(`${o.base}/reports/csv?from=2026-11-09&to=2026-11-11`);
    expect(res.statusCode).toBe(200);
    expect(res.body.split('\r\n')[0]).toContain('"anotado_sin_conexion";"hora_anotada_dispositivo"');
    // Resumen del PDF.
    expect(offlineSummaryText({ total: 3, late: 1, inconsistent: 0, skewed: 1, unverified: 1 })).toBe(
      '3 (1 anotado hace más del plazo (cuenta en la fecha de recepción), 1 con el reloj del dispositivo desajustado, 1 con la firma sin verificar); cada uno lleva en Notas la hora a la que se anotó y la de recepción',
    );
    expect(offlineSummaryText({ total: 0, late: 0, inconsistent: 0, skewed: 0, unverified: 0 })).toBe('Ninguno');
    const pdf = await o.client.get(`${o.base}/reports/pdf?from=2026-11-09&to=2026-11-11&types=temperatura`);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
  });
});

describe('2C base de datos (propietario de las pruebas)', () => {
  it('lo que envíe quien inserta en la hora observada, el desfase o el estado se ignora; un registro normal no puede llevar horas del dispositivo', async () => {
    const o = await setupOwner(ctx, 'dbown@example.com');
    const fridge = await firstEquipment(ctx, o.org.id, 'camara');
    const r = await sql<{ observed_at: Date | null; effective_at: Date; created_at: Date; offline_status: string; offline: boolean; client_recorded_at: Date | null }>`
      INSERT INTO records (organization_id, type, data, user_id, user_name, equipment_id, offline, client_recorded_at, client_sent_at, observed_at, effective_at)
      VALUES (${o.org.id}, 'temperatura', ${JSON.stringify({ equipmentId: fridge.id, value: 2 })}::jsonb, ${o.user.id}, 'x', ${fridge.id}, true,
              now() - interval '3 days', now(), now() - interval '3 days', now() - interval '3 days')
      RETURNING observed_at, effective_at, created_at, offline_status, offline, client_recorded_at`.execute(ctx.deps.db);
    expect(r.rows[0]).toMatchObject({ observed_at: null, offline_status: 'late' });
    expect(r.rows[0]!.effective_at.getTime()).toBe(r.rows[0]!.created_at.getTime());
    const n = await sql<{ offline: boolean; client_recorded_at: Date | null; offline_status: string | null }>`
      INSERT INTO records (organization_id, type, data, user_id, user_name, equipment_id, offline, client_recorded_at, client_sent_at, offline_status)
      VALUES (${o.org.id}, 'temperatura', ${JSON.stringify({ equipmentId: fridge.id, value: 2 })}::jsonb, ${o.user.id}, 'x', ${fridge.id}, false, now() - interval '1 hour', now(), 'ok')
      RETURNING offline, client_recorded_at, offline_status`.execute(ctx.deps.db);
    expect(n.rows[0]).toMatchObject({ offline: false, client_recorded_at: null, offline_status: null });
    await expect(sql`UPDATE records SET observed_at = now() WHERE organization_id = ${o.org.id}`.execute(ctx.deps.db)).rejects.toThrow(/append-only/);
  });
});
