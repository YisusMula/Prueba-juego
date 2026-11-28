/**
 * 2C: cola sin conexión (orden, idempotencia, errores visibles, enfriamientos enlazados, dueño), copia
 * de datos para trabajar sin conexión, la tablet sin conexión (con y sin PIN) y la «API» de la demo, que
 * calcula la hora observada como el servidor.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import { ApiError } from '@/api/client';
import type { AppRecord, OpenCooling } from '@/api/types';
import { MemoryKV, setOfflineDbForTests } from '@/lib/offlineDb';
import { OfflineQueue, QueueFullError, forgetQueueInstances, type Sender } from '@/lib/offlineQueue';
import { forgetWebUser, loadSnapshot, resetOfflineCacheForTests, setWebUser, webScope, withOfflineCopy } from '@/lib/offlineCache';
import { coolingsWithQueue, pendingToday, syncResultMessage } from '@/features/offline/OfflineQueue';
import { configurePlatform, platform } from '@/lib/platform';
import { storage } from '@/lib/storage';
import { KioskPage } from '@/pages/kiosk/Kiosk';
import { demoFetch, handle } from '@/demo/server';
import { getDb, resetDb } from '@/demo/server/store';
import type { Account, TodayTasks } from '@/api/types';

/** Almacén en memoria que se comporta como IndexedDB (persistente) para las pruebas de la tablet. */
class PersistentKV extends MemoryKV {
  override readonly persistent = true;
}
let kv: MemoryKV;
beforeEach(() => {
  kv = new PersistentKV();
  setOfflineDbForTests(kv);
  forgetQueueInstances();
  resetOfflineCacheForTests();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const rec = (id: string, extra: Partial<AppRecord> = {}) => ({ id, effectiveAt: '2026-11-10T22:50:00.000Z', createdAt: '2026-11-10T23:10:00.000Z', alert: false, signature: 'Ana', offline: null, signatureUnverified: null, ...extra }) as unknown as AppRecord;
const temp = (value: number) => ({ type: 'temperatura' as const, data: { equipmentId: 'e1', value }, staffId: 's1', staffName: 'Ana', summary: `Cámara: ${value} °C` });

describe('OfflineQueue', () => {
  it('envía en orden (FIFO) con su clave, la hora de anotación y la de envío; borra el PIN al enviarlo', async () => {
    const q = new OfflineQueue('kiosk:o1', Promise.resolve(kv));
    const a = await q.enqueue({ ...temp(1), pinEncrypted: 'CIFRADO', pinTyped: true, recordedAt: '2026-11-10T22:50:00.000Z' });
    const b = await q.enqueue(temp(2));
    const c = await q.enqueue(temp(3));
    expect(q.pending().map((i) => i.id)).toEqual([a.id, b.id, c.id]);
    const calls: { id: string; meta: object; pin?: string }[] = [];
    const send: Sender = async (item, meta) => {
      calls.push({ id: item.id, meta, pin: item.pinEncrypted });
      return rec(`srv-${item.id}`);
    };
    const r = await q.flush(send);
    expect(r).toMatchObject({ sent: 3, failed: 0, remaining: 0 });
    expect(calls.map((x) => x.id)).toEqual([a.id, b.id, c.id]);
    expect(calls[0]!.pin).toBe('CIFRADO');
    expect(calls[0]!.meta).toMatchObject({ offline: true, clientRecordedAt: '2026-11-10T22:50:00.000Z' });
    expect(Date.parse((calls[0]!.meta as { clientSentAt: string }).clientSentAt)).toBeGreaterThan(Date.now() - 5_000);
    const stored = await kv.getAll<{ id: string; pinEncrypted?: string; status: string }>('queue');
    expect(stored.every((i) => i.status === 'sent' && i.pinEncrypted === undefined)).toBe(true);
    // Otra vuelta no reenvía nada (sin duplicados).
    expect((await q.flush(send)).sent).toBe(0);
    expect(calls).toHaveLength(3);
  });

  it('sin conexión se para y conserva el orden; un error del servidor queda visible con su motivo y el resto se envía', async () => {
    const q = new OfflineQueue('web:u1:o1', Promise.resolve(kv));
    const a = await q.enqueue(temp(1));
    const b = await q.enqueue(temp(99));
    const c = await q.enqueue(temp(3));
    const offline: Sender = async () => {
      throw new ApiError(0, 'NETWORK_ERROR', 'sin red');
    };
    expect(await q.flush(offline)).toMatchObject({ sent: 0, stopped: 'network', remaining: 3 });
    expect(q.pending().map((i) => i.status)).toEqual(['queued', 'queued', 'queued']);
    const sent: string[] = [];
    const server: Sender = async (item) => {
      if (item.data.value === 99) throw new ApiError(400, 'VALIDATION_ERROR', 'La temperatura está fuera de rango: indica la acción correctora');
      sent.push(item.id);
      return rec(`srv-${item.id}`);
    };
    const r = await q.flush(server);
    expect(r).toMatchObject({ sent: 2, failed: 1 });
    expect(sent).toEqual([a.id, c.id]);
    const bad = q.list().find((i) => i.id === b.id)!;
    expect(bad).toMatchObject({ status: 'error', error: { code: 'VALIDATION_ERROR', message: expect.stringMatching(/acción correctora/) } });
    expect(syncResultMessage(r)).toEqual({ text: 'Enviados 2 registros anotados sin conexión · 1 no se ha podido enviar: revisa la lista de pendientes.', tone: 'bad' });
    // No se reintenta solo ni se borra: hasta que alguien lo reintente o lo descarte.
    expect((await q.flush(server)).failed).toBe(0);
    expect(q.list().find((i) => i.id === b.id)?.status).toBe('error');
    await q.retry(b.id);
    expect(q.list().find((i) => i.id === b.id)?.status).toBe('queued');
    await q.discard(b.id, 'Ana');
    // I1: queda una línea «Descartado por Ana» (sin datos), fuera de los pendientes.
    expect(q.list().find((i) => i.id === b.id)).toMatchObject({ status: 'discarded', discardedBy: 'Ana', data: {} });
    expect(q.pending().some((i) => i.id === b.id)).toBe(false);
    await q.clearSent();
    expect(q.list().find((i) => i.id === b.id)).toBeUndefined();
  });

  it('sesión caducada (401) y límite de peticiones (429): se para y espera, sin perder nada', async () => {
    const q = new OfflineQueue('web:u1:o1', Promise.resolve(kv));
    await q.enqueue(temp(1));
    await q.enqueue(temp(2));
    const r = await q.flush(async () => {
      throw new ApiError(401, 'UNAUTHENTICATED', 'Sesión caducada');
    });
    expect(r.stopped).toBe('auth');
    expect(q.pending().map((i) => [i.status, i.error?.code])).toEqual([
      ['queued', 'UNAUTHENTICATED'],
      ['queued', undefined],
    ]);
    const r2 = await q.flush(async () => {
      throw new ApiError(429, 'RATE_LIMITED', 'Espera', [], 30);
    });
    expect(r2.stopped).toBe('rate');
    expect(q.pending()[0]!.nextAttemptAt).toBeGreaterThan(Date.now() + 25_000);
  });

  it('el cierre de un enfriamiento iniciado sin conexión se envía con el id del inicio en el servidor', async () => {
    const q = new OfflineQueue('kiosk:o1', Promise.resolve(kv));
    const start = await q.enqueue({ type: 'enfriamiento', data: { phase: 'inicio', product: 'Caldo', startTemp: 65 }, staffId: 's1', staffName: 'Ana', summary: 'Inicio' });
    const close = await q.enqueue({ type: 'enfriamiento', data: { phase: 'fin', startRecordId: start.id, endTemp: 8 }, staffId: 's1', staffName: 'Ana', summary: 'Fin' });
    expect(close.dependsOn).toBe(start.id);
    // En el dispositivo, el inicio aparece «en curso» hasta que se cierra en la cola.
    const refs = { coolingTargetTemp: 10, coolingMaxMinutes: 120 };
    expect(coolingsWithQueue([], [start], refs).map((c) => c.recordId)).toEqual([start.id]);
    expect(coolingsWithQueue([], q.list(), refs)).toEqual([]);
    const seen: Record<string, unknown>[] = [];
    await q.flush(async (item) => {
      seen.push(item.data);
      return rec(item.data.phase === 'inicio' ? '11111111-1111-4111-8111-111111111111' : 'x');
    });
    expect(seen[1]).toMatchObject({ phase: 'fin', startRecordId: '11111111-1111-4111-8111-111111111111' });
    // Si el inicio no se puede enviar, el cierre lo dice (no se manda con una referencia local).
    const q2 = new OfflineQueue('kiosk:o2', Promise.resolve(kv));
    const s2 = await q2.enqueue({ type: 'enfriamiento', data: { phase: 'inicio', product: 'Arroz', startTemp: 70 }, staffId: 's1', staffName: 'Ana', summary: 'Inicio' });
    await q2.enqueue({ type: 'enfriamiento', data: { phase: 'fin', startRecordId: s2.id, endTemp: 8 }, staffId: 's1', staffName: 'Ana', summary: 'Fin' });
    await q2.flush(async (item) => {
      if (item.data.phase === 'inicio') throw new ApiError(402, 'READ_ONLY', 'Solo lectura');
      return rec('x');
    });
    expect(q2.list().map((i) => i.error?.code)).toEqual(['READ_ONLY', 'DEPENDENCY']);
  });

  it('cada dueño tiene su cola: la de otro usuario o de otro local no se ve ni se envía', async () => {
    const a = new OfflineQueue('web:ana:o1', Promise.resolve(kv));
    await a.enqueue(temp(1));
    const b = new OfflineQueue('web:luis:o1', Promise.resolve(kv));
    await b.ready;
    expect(b.list()).toHaveLength(0);
    const sent = vi.fn(async () => rec('x'));
    await b.flush(sent);
    expect(sent).not.toHaveBeenCalled();
    // Persistente: otra instancia (recarga) del mismo dueño ve lo guardado; un envío interrumpido vuelve a la cola.
    const all = await kv.getAll<{ id: string }>('queue');
    await kv.put('queue', all[0]!.id, { ...all[0], status: 'sending' });
    const again = new OfflineQueue('web:ana:o1', Promise.resolve(kv));
    await again.ready;
    expect(again.list().map((i) => i.status)).toEqual(['queued']);
  });

  it('tamaño máximo de la cola', async () => {
    const q = new OfflineQueue('kiosk:full', Promise.resolve(kv));
    for (let i = 0; i < 500; i++) await q.enqueue(temp(i % 5));
    expect(q.nearlyFull()).toBe(true);
    await expect(q.enqueue(temp(1))).rejects.toBeInstanceOf(QueueFullError);
  });

  it('lo de la cola de hoy cuenta como «pendiente de enviar» por equipo', async () => {
    const q = new OfflineQueue('kiosk:o3', Promise.resolve(kv));
    await q.enqueue(temp(1));
    await q.enqueue({ ...temp(2), recordedAt: '2020-01-01T10:00:00.000Z' });
    const p = pendingToday(q.list(), 'Europe/Madrid');
    expect(p.total).toBe(1);
    expect(p.equipment('e1')).toBe(1);
  });
});

describe('copia para trabajar sin conexión', () => {
  it('guarda al responder; sin red devuelve la copia del mismo usuario; los demás errores no se tapan; al cerrar sesión se borra', async () => {
    await setWebUser('u1');
    let fail: unknown = null;
    const fn = withOfflineCopy(webScope, 'equipment:o1', async () => {
      if (fail) throw fail;
      return [{ id: 'e1' }];
    });
    expect(await fn()).toEqual([{ id: 'e1' }]);
    await vi.waitFor(async () => expect(await loadSnapshot('web:u1', 'equipment:o1')).not.toBeNull());
    fail = new ApiError(0, 'NETWORK_ERROR', 'sin red');
    expect(await fn()).toEqual([{ id: 'e1' }]);
    fail = new ApiError(403, 'FORBIDDEN', 'no');
    await expect(fn()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // Otro usuario en el mismo navegador: la copia del anterior desaparece.
    await setWebUser('u2');
    expect(await loadSnapshot('web:u1', 'equipment:o1')).toBeNull();
    fail = new ApiError(0, 'NETWORK_ERROR', 'sin red');
    await expect(fn()).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    await forgetWebUser();
    expect(await webScope()).toBeNull();
  });
});

describe('«API» de la demo sin conexión (como el servidor, migración 0014)', () => {
  const get = <T,>(url: string, headers?: HeadersInit) => handle('GET', url, { headers }) as { status: number; json: T };
  const send = <T,>(method: string, url: string, body?: unknown, headers?: HeadersInit) => handle(method, url, { body: body === undefined ? undefined : JSON.stringify(body), headers }) as { status: number; json: T };
  it('hora observada, fuera de plazo, reloj desajustado y firma sin verificar', () => {
    resetDb();
    const orgId = get<Account>('/api/account').json.organizations[0]!.id;
    const db = getDb();
    const eq = db.equipment.find((e) => e.orgId === orgId && e.type === 'camara')!;
    const now = Date.now();
    const iso = (t: number) => new Date(t).toISOString();
    const post = (extra: object) => send<{ record: AppRecord }>('POST', `/api/orgs/${orgId}/records`, { type: 'temperatura', data: { equipmentId: eq.id, value: 3 }, offline: true, ...extra }).json.record;
    const ok = post({ clientRecordedAt: iso(now - 20 * 60_000), clientSentAt: iso(now) });
    expect(ok.offline).toMatchObject({ status: 'ok', clockSkewed: false });
    expect(Date.parse(ok.effectiveAt)).toBeLessThan(Date.parse(ok.createdAt) - 19 * 60_000);
    const late = post({ clientRecordedAt: iso(now - 26 * 3_600_000), clientSentAt: iso(now) });
    expect(late.offline?.status).toBe('late');
    expect(late.effectiveAt).toBe(late.createdAt);
    const skew = post({ clientRecordedAt: iso(now - 40 * 60_000), clientSentAt: iso(now - 30 * 60_000) });
    expect(skew.offline).toMatchObject({ status: 'ok', clockSkewed: true });
    // Tablet: PIN incorrecto al sincronizar → sin firmante y alerta en Hoy.
    const token = 'kd_' + 'Z'.repeat(43);
    db.devices.push({ id: crypto.randomUUID(), orgId, name: 'T', token, createdBy: db.users[0]!.id, createdAt: Date.now(), lastUsedAt: null, revokedAt: null });
    const auth = { Authorization: `Bearer ${token}` };
    const ana = db.staff.find((s) => s.orgId === orgId && s.name === 'Ana Martín')!;
    const r = send<{ record: AppRecord }>('POST', '/api/kiosk/records', { staffId: ana.id, pin: '0000', type: 'temperatura', data: { equipmentId: eq.id, value: 3 }, offline: true, clientRecordedAt: iso(now - 60_000), clientSentAt: iso(now) }, auth);
    expect(r.status).toBe(201);
    expect(r.json.record).toMatchObject({ staff: null, signatureUnverified: 'invalid_pin', signature: 'Firma no verificada al enviar', claimedStaff: { name: 'Ana Martín' } });
    expect(get<TodayTasks>(`/api/orgs/${orgId}/tasks/today`).json.alerts.some((a) => a.kind === 'firma_no_verificada')).toBe(true);
    // Con conexión, el PIN incorrecto sigue sin guardar nada.
    expect(send('POST', '/api/kiosk/records', { staffId: ana.id, pin: '0000', type: 'temperatura', data: { equipmentId: eq.id, value: 3 } }, auth).status).toBe(401);
  });
});

describe('tablet sin conexión', () => {
  let online = true;
  const listeners = new Set<() => void>();
  const original = platform.online;
  beforeEach(() => {
    online = true;
    configurePlatform({
      online: {
        get: () => online,
        subscribe: (cb) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
      },
    });
  });
  afterEach(() => configurePlatform({ online: original }));
  const setOnline = (v: boolean) =>
    act(() => {
      online = v;
      for (const l of listeners) l();
    });

  it('sin conexión guarda en la tablet («se enviará al volver la conexión», nunca «Hecho»), con PIN sin comprobar; al volver la conexión llega una vez, sin firma si el PIN era incorrecto', async () => {
    resetDb();
    const db = getDb();
    const org = db.orgs[0]!;
    const token = 'kd_' + 'Y'.repeat(43);
    db.devices.push({ id: crypto.randomUUID(), orgId: org.id, name: 'Tablet', token, createdBy: db.users[0]!.id, createdAt: Date.now(), lastUsedAt: null, revokedAt: null });
    storage.setKioskToken(token);
    // demoFetch: como el servidor, descifra el PIN cifrado de la cola (H5) antes de la API simulada.
    const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (!online) throw new TypeError('Failed to fetch');
      return demoFetch(url, init);
    });
    vi.stubGlobal('fetch', fetchMock);
    const before = db.records.length;
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={['/cocina']}>
          <Routes>
            <Route path="/cocina" element={<KioskPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await screen.findByRole('button', { name: 'Temperatura' });
    setOnline(false);
    expect(await screen.findByTestId('kiosk-offline')).toHaveTextContent('se guarda en esta tablet');
    await user.click(screen.getByRole('button', { name: 'Temperatura' }));
    await user.click(await screen.findByRole('button', { name: /Ana Martín/ }));
    for (const d of '9999') await user.click(screen.getByRole('button', { name: d }));
    await user.click(screen.getByRole('button', { name: 'Entrar' }));
    const eq = db.equipment.find((e) => e.orgId === org.id && e.type === 'camara')!;
    await user.click(await screen.findByRole('button', { name: new RegExp(eq.name) }));
    for (const d of '3') await user.click(screen.getByRole('button', { name: d }));
    await user.click(screen.getByRole('button', { name: /Guardar/ }));
    const queued = await screen.findByTestId('kiosk-queued');
    expect(queued).toHaveTextContent('Guardado en esta tablet');
    expect(queued).toHaveTextContent('Se enviará al volver la conexión');
    expect(queued).toHaveTextContent('lo comprobará el servidor');
    expect(queued).not.toHaveTextContent(/Hecho|Guardado por/);
    expect(db.records.length).toBe(before);
    expect(screen.getByTestId('offline-pending')).toHaveTextContent('1 sin enviar');
    // Vuelve la conexión: se envía sola, una vez, sin firma (PIN incorrecto) y marcada como sin conexión.
    setOnline(true);
    await waitFor(() => expect(db.records.length).toBe(before + 1));
    const created = db.records.at(-1)!;
    expect(created).toMatchObject({ staffId: null, unverifiedSignature: 'invalid_pin' });
    expect(created.offline?.status).toBe('ok');
    await waitFor(() => expect(screen.queryByTestId('offline-pending')).toBeNull());
    const stored = await kv.getAll<{ pinEncrypted?: string; status: string }>('queue');
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ status: 'sent' });
    expect(stored[0]!.pinEncrypted).toBeUndefined();
  }, 20_000);
});

describe('enfriamientos de la cola en la lista de abiertos', () => {
  it('un enfriamiento del servidor cerrado en la cola deja de aparecer', () => {
    const server = [{ recordId: 'srv1', product: 'Caldo', startTemp: 65, startedAt: '2026-11-10T08:00:00Z', deadline: '2026-11-10T10:00:00Z', minutesElapsed: 10, overdue: false, targetTemp: 10, maxMinutes: 120 }] as OpenCooling[];
    const close = { id: 'q1', owner: 'k', seq: 1, type: 'enfriamiento' as const, data: { phase: 'fin', startRecordId: 'srv1' }, staffId: 's', staffName: 'A', recordedAt: '2026-11-10T09:00:00Z', summary: 'x', status: 'queued' as const, attempts: 0 };
    expect(coolingsWithQueue(server, [close], { coolingTargetTemp: 10, coolingMaxMinutes: 120 })).toEqual([]);
  });
});
