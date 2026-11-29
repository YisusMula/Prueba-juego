/**
 * Evaluación del bloque B de la fase 2 (sin conexión): H1 cola web enviada con la sesión de otro
 * usuario, H2 registro sin conexión que tapa el hueco de un día anterior sin señalarlo, H3 cierre de
 * enfriamiento atrasado que anula el «fuera de tiempo», H5 PIN cifrado y ligado al registro, H6
 * registros sin firma (límite propio y alerta agrupada) e I3 persona indicada sin verificar.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { LightMyRequestResponse } from 'fastify';
import { addMember, backdateConfig, closeTestApp, createStaff, createTestApp, firstEquipment, json, resetDb, setupOwner, type TestCtx } from './helpers.js';
import { encryptOfflinePin } from '../src/schemas/index.js';
import { notes, type ReportRecord } from '../src/modules/reports/format.js';

let clock = new Date('2026-11-10T09:00:00Z'); // 10:00 en Madrid
let ctx: TestCtx;
beforeAll(async () => {
  ctx = await createTestApp({ now: () => clock });
});
afterAll(async () => closeTestApp(ctx));
beforeEach(async () => {
  clock = new Date('2026-11-10T09:00:00Z');
  await resetDb(ctx);
});
const min = (n: number) => n * 60_000;
const iso = (t: number | Date) => new Date(t).toISOString();

async function withKiosk(email: string) {
  const o = await setupOwner(ctx, email);
  const dev = json(await o.client.post(`${o.base}/devices`, { name: 'Tablet' }));
  const k = (method: 'GET' | 'POST', url: string, payload?: object, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> =>
    ctx.app.inject({ method, url, headers: { authorization: `Bearer ${dev.token}`, ...headers }, ...(payload ? { payload } : {}) });
  return { ...o, k };
}

describe('H1 la cola web solo se envía con la sesión de su dueño', () => {
  it('X-Queue-Owner distinto del usuario con sesión → 409 QUEUE_OWNER_MISMATCH y no se guarda nada', async () => {
    const o = await setupOwner(ctx, 'h1@example.com');
    const bea = await addMember(ctx, o.org.id, 'bea@example.com', 'manager');
    const fridge = await firstEquipment(ctx, o.org.id, 'camara');
    const body = { type: 'temperatura', data: { equipmentId: fridge.id, value: 3.3 }, offline: true, clientRecordedAt: iso(clock.getTime() - min(5)), clientSentAt: iso(clock) };
    const key = randomUUID();
    // Los pendientes de A (o.user) llegan con la sesión de Bea.
    const bad = await bea.client.post(`${o.base}/records`, body, { 'idempotency-key': key, 'x-queue-owner': o.user.id });
    expect(bad.statusCode).toBe(409);
    expect(json(bad).error.code).toBe('QUEUE_OWNER_MISMATCH');
    const n = await ctx.deps.db.selectFrom('records').select('id').where('organization_id', '=', o.org.id).execute();
    expect(n).toHaveLength(0);
    // La clave no se consume: con la sesión de A se guarda a nombre de A.
    const ok = await o.client.post(`${o.base}/records`, body, { 'idempotency-key': key, 'x-queue-owner': o.user.id });
    expect(ok.statusCode).toBe(201);
    expect(json(ok).record.user.id).toBe(o.user.id);
    // Cabecera mal formada → 400.
    expect((await o.client.post(`${o.base}/records`, body, { 'x-queue-owner': 'x' })).statusCode).toBe(400);
  });
});

describe('N4 la clave de idempotencia de la web va ligada al usuario', () => {
  it('otro usuario del mismo local con la misma clave → 409; el mismo usuario sigue recibiendo 200', async () => {
    const o = await setupOwner(ctx, 'n4@example.com');
    const bea = await addMember(ctx, o.org.id, 'bea-n4@example.com', 'manager');
    const fridge = await firstEquipment(ctx, o.org.id, 'camara');
    const body = { type: 'temperatura', data: { equipmentId: fridge.id, value: 3.3 } };
    const key = randomUUID();
    const first = await bea.client.post(`${o.base}/records`, body, { 'idempotency-key': key });
    expect(first.statusCode).toBe(201);
    // El dueño copia la clave de Bea: no recibe el registro de Bea.
    const stolen = await o.client.post(`${o.base}/records`, body, { 'idempotency-key': key });
    expect(stolen.statusCode).toBe(409);
    // Bea reintenta la suya: 200 con su registro.
    const again = await bea.client.post(`${o.base}/records`, body, { 'idempotency-key': key });
    expect(again.statusCode).toBe(200);
    expect(json(again).record.id).toBe(json(first).record.id);
    // Y si el dueño llega primero con la clave de Bea, Bea no recibe el del dueño.
    const k2 = randomUUID();
    expect((await o.client.post(`${o.base}/records`, body, { 'idempotency-key': k2 })).statusCode).toBe(201);
    expect((await bea.client.post(`${o.base}/records`, body, { 'idempotency-key': k2 })).statusCode).toBe(409);
  });
});

describe('H2 un registro sin conexión recibido otro día cuenta como «registrado después»', () => {
  it('tapa el hueco del día anterior, pero el cumplimiento y Hoy lo señalan', async () => {
    const o = await setupOwner(ctx, 'h2@example.com');
    await backdateConfig(ctx, o.org.id, clock, 10);
    const fridge = await firstEquipment(ctx, o.org.id, 'camara');
    // 09/11 a las 20:30 (Madrid), recibido el 10/11 a las 10:00: dentro de la ventana de 24 h.
    const r = await o.client.post(`${o.base}/records`, {
      type: 'temperatura',
      data: { equipmentId: fridge.id, value: 3 },
      offline: true,
      clientRecordedAt: '2026-11-09T19:30:00.000Z',
      clientSentAt: iso(clock),
    });
    expect(r.statusCode).toBe(201);
    expect(json(r).record.offline.status).toBe('ok');
    const comp = json(await o.client.get(`${o.base}/tasks/compliance?from=2026-11-09&to=2026-11-09`));
    expect(comp.days[0].correctedLater).toBeGreaterThanOrEqual(1);
    expect(comp.overall.correctedLater).toBeGreaterThanOrEqual(1);
    // Un registro sin conexión del MISMO día no se señala.
    clock = new Date('2026-11-10T21:00:00Z');
    await o.client.post(`${o.base}/records`, { type: 'temperatura', data: { equipmentId: fridge.id, value: 3 }, offline: true, clientRecordedAt: '2026-11-10T19:00:00.000Z', clientSentAt: iso(clock) });
    const comp2 = json(await o.client.get(`${o.base}/tasks/compliance?from=2026-11-10&to=2026-11-10`));
    expect(comp2.days[0].correctedLater).toBe(0);
  });
});

describe('H3 cierre de enfriamiento con hora observada anterior al inicio', () => {
  it('cuenta hasta la recepción, queda marcado como incoherente y exige acción si pasa del tiempo', async () => {
    const o = await setupOwner(ctx, 'h3@example.com');
    const start = json(await o.client.post(`${o.base}/records`, { type: 'enfriamiento', data: { phase: 'inicio', product: 'Caldo', startTemp: 70 } })).record;
    clock = new Date(clock.getTime() + min(6 * 60)); // el cierre llega 6 h después
    const body = (extra: object = {}) => ({
      type: 'enfriamiento',
      data: { phase: 'fin', startRecordId: start.id, endTemp: 8, ...extra },
      offline: true,
      clientRecordedAt: iso(clock.getTime() - min(6 * 60 + 60)), // «una hora antes del inicio»
      clientSentAt: iso(clock),
    });
    const bad = await o.client.post(`${o.base}/records`, body());
    expect(bad.statusCode).toBe(400);
    expect(json(bad).error.details[0].path).toBe('data.correctiveAction');
    const ok = json(await o.client.post(`${o.base}/records`, body({ correctiveAction: 'Producto desechado' }))).record;
    expect(ok.data).toMatchObject({ minutes: 360, overTime: true, observedBeforeStart: true, endedAt: iso(clock) });
    expect(ok.alert).toBe(true);
    expect(ok.offline.status).toBe('inconsistent');
    expect(ok.effectiveAt).toBe(ok.createdAt);
  });
});

describe('H5 PIN cifrado con la clave pública del servidor y ligado al registro', () => {
  it('el contexto da la clave; el PIN cifrado firma ESE registro y no sirve para otro', async () => {
    const o = await withKiosk('h5@example.com');
    const fridge = await firstEquipment(ctx, o.org.id, 'camara');
    const ana = await createStaff(ctx, o.org.id, 'Ana', '1234');
    const kctx = json(await o.k('GET', '/api/kiosk/context'));
    expect(kctx.pinPublicKey).toMatch(/^[A-Za-z0-9+/=]{300,}$/);
    const meta = { offline: true, clientRecordedAt: iso(clock.getTime() - min(5)), clientSentAt: iso(clock) };
    const payload = { staffId: ana.id, type: 'temperatura', data: { equipmentId: fridge.id, value: 3 } };
    const key = randomUUID();
    const pinEncrypted = await encryptOfflinePin(kctx.pinPublicKey, '1234', key, { ...payload, clientRecordedAt: meta.clientRecordedAt });
    expect(pinEncrypted).not.toContain('1234');
    const ok = await o.k('POST', '/api/kiosk/records', { ...payload, pinEncrypted, ...meta }, { 'idempotency-key': key });
    expect(ok.statusCode).toBe(201);
    expect(json(ok).record).toMatchObject({ staff: { name: 'Ana' }, signatureUnverified: null });
    // El mismo cifrado con OTROS datos o con otra clave de idempotencia no firma nada.
    const other = await o.k('POST', '/api/kiosk/records', { ...payload, data: { equipmentId: fridge.id, value: 9, correctiveAction: 'x' }, pinEncrypted, ...meta }, { 'idempotency-key': randomUUID() });
    expect(other.statusCode).toBe(400);
    expect(json(other).error.details[0].path).toBe('pinEncrypted');
    const other2 = await o.k('POST', '/api/kiosk/records', { ...payload, pinEncrypted, ...meta }, { 'idempotency-key': randomUUID() });
    expect(other2.statusCode).toBe(400);
    // N2: con la misma clave y los mismos datos pero OTRA hora de anotación, el PIN cifrado tampoco firma.
    const k3 = randomUUID();
    const enc3 = await encryptOfflinePin(kctx.pinPublicKey, '1234', k3, { ...payload, clientRecordedAt: meta.clientRecordedAt });
    const late = await o.k('POST', '/api/kiosk/records', { ...payload, pinEncrypted: enc3, ...meta, clientRecordedAt: iso(clock.getTime() - min(20 * 60)) }, { 'idempotency-key': k3 });
    expect(late.statusCode).toBe(400);
    expect(json(late).error.details[0].path).toBe('pinEncrypted');
    expect((await o.k('POST', '/api/kiosk/records', { ...payload, pinEncrypted: enc3, ...meta }, { 'idempotency-key': k3 })).statusCode).toBe(201);
    // PIN incorrecto cifrado → sin firma, con la persona indicada aparte (I3).
    const k2 = randomUUID();
    const wrong = await encryptOfflinePin(kctx.pinPublicKey, '9999', k2, { ...payload, clientRecordedAt: meta.clientRecordedAt });
    const r = json(await o.k('POST', '/api/kiosk/records', { ...payload, pinEncrypted: wrong, ...meta }, { 'idempotency-key': k2 })).record;
    expect(r).toMatchObject({ staff: null, signatureUnverified: 'invalid_pin', claimedStaff: { id: ana.id, name: 'Ana' } });
    expect(r.signature).toBe('Firma no verificada al enviar');
  });
});

describe('H6 / I3 registros sin firma: límite propio y alerta agrupada con la persona indicada', () => {
  it('más de 20 sin firma por hora y tablet → 429 UNVERIFIED_LIMIT; Hoy los agrupa en una sola alerta', async () => {
    const o = await withKiosk('h6@example.com');
    const fridge = await firstEquipment(ctx, o.org.id, 'camara');
    const marta = await createStaff(ctx, o.org.id, 'Marta Gil');
    await ctx.deps.db.updateTable('staff').set({ active: false }).where('id', '=', marta.id).execute();
    const send = () =>
      o.k('POST', '/api/kiosk/records', { staffId: marta.id, type: 'temperatura', data: { equipmentId: fridge.id, value: 3 }, offline: true, clientRecordedAt: iso(clock.getTime() - min(2)), clientSentAt: iso(clock) }, { 'idempotency-key': randomUUID() });
    for (let i = 0; i < 20; i++) expect((await send()).statusCode).toBe(201);
    const over = await send();
    expect(over.statusCode).toBe(429);
    expect(json(over).error.code).toBe('UNVERIFIED_LIMIT');
    const today = json(await o.client.get(`${o.base}/tasks/today`));
    const grouped = today.alerts.filter((a: { kind: string }) => a.kind === 'firma_no_verificada');
    expect(grouped).toHaveLength(1);
    expect(grouped[0].count).toBe(20);
    expect(grouped[0].records).toHaveLength(20);
    expect(grouped[0].records[0].message).toMatch(/Cámara.*: 3 °C a las \d\d:\d\d del .* · decía ser Marta Gil/);
    // PDF: la persona indicada sale como «sin verificar», nunca como firma.
    const row = await ctx.deps.db.selectFrom('records').selectAll().where('organization_id', '=', o.org.id).executeTakeFirstOrThrow();
    expect(notes({ ...row, amended_by: null } as ReportRecord, 'Europe/Madrid')).toMatch(/persona indicada en la tablet, sin verificar: Marta Gil/);
  });
});

describe('N3 reenvío de un registro sin firma ya creado con el límite agotado', () => {
  it('el reenvío de uno ya creado recibe 200 (no 429) con el límite agotado', async () => {
    const o = await withKiosk('n3@example.com');
    const fridge = await firstEquipment(ctx, o.org.id, 'camara');
    const marta = await createStaff(ctx, o.org.id, 'Marta Gil');
    await ctx.deps.db.updateTable('staff').set({ active: false }).where('id', '=', marta.id).execute();
    const meta = { offline: true, clientRecordedAt: iso(clock.getTime() - min(2)), clientSentAt: iso(clock) };
    const body = { staffId: marta.id, type: 'temperatura', data: { equipmentId: fridge.id, value: 3 }, ...meta };
    const first = randomUUID();
    expect((await o.k('POST', '/api/kiosk/records', body, { 'idempotency-key': first })).statusCode).toBe(201);
    for (let i = 1; i < 20; i++) expect((await o.k('POST', '/api/kiosk/records', body, { 'idempotency-key': randomUUID() })).statusCode).toBe(201);
    // Límite agotado: uno nuevo → 429, pero la repetición del ya creado → 200 con el mismo registro.
    expect((await o.k('POST', '/api/kiosk/records', body, { 'idempotency-key': randomUUID() })).statusCode).toBe(429);
    const again = await o.k('POST', '/api/kiosk/records', { ...body, clientSentAt: iso(clock.getTime() + 1000) }, { 'idempotency-key': first });
    expect(again.statusCode).toBe(200);
    expect(again.headers['idempotent-replayed']).toBe('true');
    const n = await ctx.deps.db.selectFrom('records').select('id').where('organization_id', '=', o.org.id).execute();
    expect(n).toHaveLength(20);
  });
});

describe('H5 configuración de la clave del PIN', () => {
  it('obligatoria y válida en producción; en desarrollo se genera', async () => {
    const { loadConfig } = await import('../src/config.js');
    const { TEST_KIOSK_PIN_KEY, TEST_EMAIL_LINK_SECRET } = await import('./helpers.js');
    const prod = { NODE_ENV: 'production', EMAIL_LINK_SECRET: TEST_EMAIL_LINK_SECRET, DATABASE_URL: 'postgres://app:Muy-Segura-Clave-2026@db:5432/enregla', APP_URL: 'https://app.example.com', SMTP_HOST: 'smtp.example.com', MAIL_FROM: 'no-reply@example.com' };
    expect(() => loadConfig(prod)).toThrow(/KIOSK_PIN_PRIVATE_KEY es obligatoria/);
    expect(() => loadConfig({ ...prod, KIOSK_PIN_PRIVATE_KEY: 'no es una clave' })).toThrow(/no es una clave privada PEM/);
    const ok = loadConfig({ ...prod, KIOSK_PIN_PRIVATE_KEY: TEST_KIOSK_PIN_KEY.replace(/\n/g, '\\n') });
    expect(ok.kioskPinKeys.publicSpkiB64.length).toBeGreaterThan(300);
    expect(loadConfig({ NODE_ENV: 'development', DATABASE_URL: 'postgres://x:y@db/z' }).kioskPinKeys.private).toHaveLength(1);
    // N5: con la clave anterior configurada, al arrancar se avisa de que hay que retirarla.
    const { kioskPinPreviousWarning } = await import('../src/config.js');
    expect(kioskPinPreviousWarning(ok.kioskPinKeys)).toBeNull();
    const rotated = loadConfig({ ...prod, KIOSK_PIN_PRIVATE_KEY: TEST_KIOSK_PIN_KEY.replace(/\n/g, '\\n'), KIOSK_PIN_PRIVATE_KEY_PREVIOUS: TEST_KIOSK_PIN_KEY.replace(/\n/g, '\\n') });
    expect(kioskPinPreviousWarning(rotated.kioskPinKeys)).toMatch(/KIOSK_PIN_PRIVATE_KEY_PREVIOUS.*Retírala/);
  });
});
