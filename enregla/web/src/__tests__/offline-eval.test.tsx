/**
 * Evaluación del bloque B de la fase 2 (sin conexión) en la interfaz: H1 la cola web no se envía con la
 * sesión de otra cuenta, H4 sin almacenamiento persistente no se promete el guardado, H5 PIN cifrado y
 * borrado, I1 descartar lo recién anotado, I2 aviso de los que llegaron sin firma, M1 «Hoy» cuenta lo de
 * la cola como hecho pendiente de enviar y M4 servidor caído distinto de «sin red».
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { ApiError } from '@/api/client';
import type { AppRecord, TodayTasks } from '@/api/types';
import { MemoryKV, setOfflineDbForTests } from '@/lib/offlineDb';
import { OfflineQueue, forgetQueueInstances, otherAccountsPending, wipeKioskPins } from '@/lib/offlineQueue';
import { PendingIndicator, PendingList, applyQueueToToday, canDiscardQueued, syncResultMessage } from '@/features/offline/OfflineQueue';
import { webSender } from '@/features/offline/webQueue';
import { encryptOfflinePin, offlinePinBinding } from '@shared/schemas';

class PersistentKV extends MemoryKV {
  override readonly persistent = true;
}
let kv: MemoryKV;
beforeEach(() => {
  kv = new PersistentKV();
  setOfflineDbForTests(kv);
  forgetQueueInstances();
});
afterEach(() => vi.unstubAllGlobals());

const rec = (id: string, extra: Partial<AppRecord> = {}) => ({ id, effectiveAt: 'x', createdAt: '2026-11-10T10:00:00Z', alert: false, signature: 'x', offline: null, signatureUnverified: null, ...extra }) as unknown as AppRecord;
const temp = (value: number, staffId = 's1') => ({ type: 'temperatura' as const, data: { equipmentId: 'e1', value }, staffId, staffName: 'Marta Gil', summary: `Cámara: ${value} °C` });

describe('H1 la cola web solo se envía con la sesión de su dueño', () => {
  it('si /api/account dice que la sesión es de otra persona, no se envía nada y el registro espera (sin error)', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        calls.push(`${init.method ?? 'GET'} ${url} ${new Headers(init.headers).get('X-Queue-Owner') ?? ''}`);
        if (url === '/api/account') return new Response(JSON.stringify({ user: { id: 'bea' }, organizations: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        return new Response(JSON.stringify({ record: rec('r1') }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }),
    );
    const q = new OfflineQueue('web:ana:o1', Promise.resolve(kv));
    await q.enqueue({ ...temp(3), staffId: null });
    const r = await q.flush(webSender('o1', 'ana'));
    expect(r).toMatchObject({ sent: 0, failed: 0, stopped: 'owner' });
    expect(calls.filter((c) => c.startsWith('POST'))).toEqual([]);
    expect(q.pending()[0]).toMatchObject({ status: 'queued', error: { code: 'QUEUE_OWNER_MISMATCH' } });
    // Con la sesión de su dueño, el envío lleva X-Queue-Owner (el servidor responde 409 si no coincide).
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        calls.push(`${init.method ?? 'GET'} ${url} ${new Headers(init.headers).get('X-Queue-Owner') ?? ''}`);
        if (url === '/api/account') return new Response(JSON.stringify({ user: { id: 'ana' }, organizations: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        return new Response(JSON.stringify({ record: rec('r1') }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }),
    );
    expect((await q.flush(webSender('o1', 'ana'))).sent).toBe(1);
    expect(calls.at(-1)).toBe('POST /api/orgs/o1/records ana');
  });

  it('a otra cuenta solo se le dice cuántos registros pendientes de otros hay, sin contenido', async () => {
    const q = new OfflineQueue('web:ana:o1', Promise.resolve(kv));
    await q.enqueue(temp(3));
    expect(await otherAccountsPending('bea')).toBe(1);
    expect(await otherAccountsPending('ana')).toBe(0);
    render(<PendingList items={[]} tz="Europe/Madrid" online onRetry={() => undefined} onDiscard={() => undefined} onClearSent={() => undefined} otherAccounts={1} />);
    expect(screen.getByTestId('offline-other-accounts')).toHaveTextContent('1 registro pendiente de otra cuenta');
    expect(screen.getByTestId('offline-other-accounts')).not.toHaveTextContent('Cámara');
  });
});

describe('H4 sin almacenamiento persistente', () => {
  it('la cola lo sabe y la lista y el indicador no prometen el guardado', async () => {
    const mem = new MemoryKV();
    const q = new OfflineQueue('kiosk:o9', Promise.resolve(mem));
    await q.enqueue(temp(3));
    expect(q.isPersistent).toBe(false);
    render(
      <MemoryRouter>
        <PendingIndicator items={q.list()} onClick={() => undefined} persistent={false} />
        <PendingList items={q.list()} tz="Europe/Madrid" online={false} onRetry={() => undefined} onDiscard={() => undefined} onClearSent={() => undefined} persistent={false} />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('offline-pending')).toHaveTextContent('1 sin enviar · solo en esta página');
    expect(screen.getByTestId('offline-not-persistent')).toHaveTextContent('no cierres ni recargues esta página');
  });
});

describe('H5 PIN cifrado en la cola', () => {
  it('se cifra con la clave pública (no se puede leer), va ligado al registro y se borra en error, al descartar y al desvincular', async () => {
    const kp = await crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']);
    const spki = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('spki', kp.publicKey))));
    const payload = { staffId: 's1', type: 'temperatura', data: { equipmentId: 'e1', value: 3 }, clientRecordedAt: '2026-11-10T09:00:00.000Z' };
    const enc = await encryptOfflinePin(spki, '1234', 'k-1', payload);
    expect(enc).not.toContain('1234');
    const plain = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, kp.privateKey, Uint8Array.from(atob(enc), (c) => c.charCodeAt(0)))));
    expect(plain).toEqual({ v: 1, pin: '1234', h: await offlinePinBinding('k-1', payload) });
    expect(await offlinePinBinding('k-1', { ...payload, data: { equipmentId: 'e1', value: 9 } })).not.toBe(plain.h);
    // N2: otra hora de anotación = otra huella; la misma hora en otro formato (ISO) = la misma.
    expect(await offlinePinBinding('k-1', { ...payload, clientRecordedAt: '2026-11-09T13:00:00.000Z' })).not.toBe(plain.h);
    expect(await offlinePinBinding('k-1', { ...payload, clientRecordedAt: '2026-11-10T10:00:00+01:00' })).toBe(plain.h);
    // En la cola, solo cifrado; fuera al pasar a error definitivo.
    const q = new OfflineQueue('kiosk:o1', Promise.resolve(kv));
    const a = await q.enqueue({ ...temp(3), pinEncrypted: enc, pinTyped: true });
    await q.flush(async () => {
      throw new ApiError(400, 'VALIDATION_ERROR', 'mal');
    });
    expect(q.list().find((i) => i.id === a.id)).toMatchObject({ status: 'error', pinTyped: true });
    expect(q.list().find((i) => i.id === a.id)?.pinEncrypted).toBeUndefined();
    // Al desvincular la tablet, fuera los que quedan.
    const b = await q.enqueue({ ...temp(4), pinEncrypted: enc, pinTyped: true });
    await wipeKioskPins();
    const stored = await kv.get<{ pinEncrypted?: string }>('queue', b.id);
    expect(stored?.pinEncrypted).toBeUndefined();
  });
});

describe('I1 descartar lo recién anotado (aún no enviado)', () => {
  it('solo la misma persona y en los 2 minutos siguientes', async () => {
    const q = new OfflineQueue('kiosk:o1', Promise.resolve(kv));
    const it1 = await q.enqueue(temp(33));
    expect(canDiscardQueued(it1, 's1')).toBe(true);
    expect(canDiscardQueued(it1, 's2')).toBe(false);
    expect(canDiscardQueued(it1, 's1', Date.now() + 3 * 60_000)).toBe(false);
    await q.discard(it1.id, 'Marta Gil');
    render(<PendingList items={q.list()} tz="Europe/Madrid" online={false} onRetry={() => undefined} onDiscard={() => undefined} onClearSent={() => undefined} />);
    expect(screen.getByTestId('offline-list')).toHaveTextContent(/Descartado por Marta Gil a las \d\d:\d\d: no se ha enviado/);
  });
});

describe('N1 no se descarta lo que ya se intentó enviar', () => {
  it('un alta con conexión cuya respuesta se perdió, o ya reintentada, no se puede descartar', async () => {
    const q = new OfflineQueue('kiosk:o1', Promise.resolve(kv));
    const lost = await q.enqueue({ ...temp(41), maybeDelivered: true });
    expect(canDiscardQueued(lost, 's1')).toBe(false);
    render(<PendingList items={q.list()} tz="Europe/Madrid" online={false} onRetry={() => undefined} onDiscard={() => undefined} onClearSent={() => undefined} canDiscard={(i) => canDiscardQueued(i, 's1')} />);
    expect(screen.getByTestId('queue-maybe-delivered')).toHaveTextContent('Puede que ya haya llegado: si está mal, pide a un encargado que lo corrija desde la web.');
    expect(screen.queryByRole('button', { name: 'Descartar' })).toBeNull();
    // Reintentada por la cola (red caída a mitad): tampoco.
    const q2 = new OfflineQueue('kiosk:o2', Promise.resolve(kv));
    const retried = await q2.enqueue(temp(42));
    await q2.flush(async () => {
      throw new ApiError(0, 'NETWORK_ERROR', 'sin red');
    });
    const after = q2.list().find((i) => i.id === retried.id)!;
    expect(after.status).toBe('queued');
    expect(canDiscardQueued(after, 's1')).toBe(false);
  });
});

describe('I2 / M4 aviso tras enviar', () => {
  it('dice cuántos llegaron sin firma y de quién decían ser; el servidor caído no es «sin red»', () => {
    expect(syncResultMessage({ sent: 2, failed: 0, remaining: 0, unverified: ['Marta Gil'] })).toEqual({
      text: 'Enviados 2 registros anotados sin conexión · 1 llegó SIN FIRMA porque el PIN no era correcto o no se pudo comprobar (decía ser Marta Gil): avisa a un encargado.',
      tone: 'bad',
    });
    expect(syncResultMessage({ sent: 0, failed: 0, remaining: 2, stopped: 'server', unverified: [] })?.text).toMatch(/El servidor no responde/);
    expect(syncResultMessage({ sent: 0, failed: 0, remaining: 2, stopped: 'network', unverified: [] })).toBeNull();
  });
});

describe('M1 Hoy en el dispositivo', () => {
  it('lo que está en la cola cuenta como «hecho, pendiente de enviar»', async () => {
    const q = new OfflineQueue('kiosk:o1', Promise.resolve(kv));
    await q.enqueue(temp(3));
    await q.enqueue({ type: 'limpieza', data: { cleaningPlanId: 'p1', items: [{ itemId: 'a', done: true }] }, staffId: 's1', staffName: 'A', summary: 'Limpieza' });
    const today = {
      date: '2026-11-10',
      timezone: 'Europe/Madrid',
      temperatures: [{ equipmentId: 'e1', name: 'Cámara', type: 'camara', minTemp: null, maxTemp: 4, required: 1, done: 0, status: 'pending', countsToday: true, lastReading: null }],
      cleaning: [{ cleaningPlanId: 'p1', name: 'Diaria', frequency: 'daily', weekday: null, monthDay: null, status: 'pending', countsToday: true, completedAt: null }],
      custom: [],
      summary: { total: 2, done: 0, pending: 2, percent: 0 },
      alerts: [],
    } as unknown as TodayTasks;
    const v = applyQueueToToday(today, q.list(), 'Europe/Madrid');
    expect(v.summary).toMatchObject({ done: 2, pending: 0, percent: 100 });
    expect(v.queuedDone).toBe(2);
    expect(v.temperatures[0]).toMatchObject({ status: 'done', queued: 1 });
    expect(v.cleaning[0]).toMatchObject({ status: 'done', queued: 1 });
  });
});
