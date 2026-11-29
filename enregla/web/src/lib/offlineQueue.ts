/**
 * Cola de registros anotados sin conexión (2C), en la tablet y en la web.
 *
 * - Cada registro se guarda en el dispositivo con su `Idempotency-Key` ya generada (es su `id`) y la
 *   hora del dispositivo al anotarlo. Se envía en orden (FIFO) al volver la conexión, con la hora del
 *   dispositivo en el momento del envío; el servidor corrige el desfase del reloj y nunca lo duplica.
 * - La cola pertenece a un DUEÑO: `kiosk:<local>` (la tablet) o `web:<usuario>:<local>`. Nunca se envía
 *   con la sesión de otro usuario ni a otro local.
 * - Nada se borra en silencio: lo que el servidor rechaza (validación, local en solo lectura…) queda
 *   en la lista con el motivo hasta que alguien lo reintente o lo descarte expresamente.
 * - El cierre de un enfriamiento iniciado sin conexión referencia la clave local del inicio
 *   (`data.startRecordId` = id del inicio en la cola); al enviarlo se sustituye por el id del servidor.
 */
import { OFFLINE_QUEUE_MAX, OFFLINE_QUEUE_WARN } from '@shared/schemas';
import { ApiError } from '@/api/client';
import type { AppRecord, RecordType } from '@/api/types';
import { newIdempotencyKey } from '@/lib/idempotency';
import { offlineDb, type KV } from '@/lib/offlineDb';
import { deviceName, lazyChannel } from '@/lib/platform';

export type QueueStatus = 'queued' | 'sending' | 'sent' | 'error' | 'discarded';

export interface QueueItem {
  /** Clave local y, a la vez, la Idempotency-Key del registro. */
  id: string;
  owner: string;
  /** Orden de anotación (FIFO). */
  seq: number;
  type: RecordType;
  data: Record<string, unknown>;
  /** Persona elegida (tablet) o «¿Quién lo ha hecho?» (web). */
  staffId: string | null;
  /** Solo para enseñarlo en la lista del dispositivo. */
  staffName: string | null;
  /**
   * Tablet: PIN tecleado sin conexión, CIFRADO con la clave pública del servidor y ligado a este registro
   * (H5): la tablet no puede leerlo y no sirve para firmar otro. Lo verifica el servidor al enviarlo; se
   * borra al enviarlo, al pasar a error definitivo, al descartarlo y al desvincular la tablet.
   */
  pinEncrypted?: string;
  /** La persona tecleó un PIN sin conexión (cifrado o, si el navegador no puede cifrar, no guardado). */
  pinTyped?: boolean;
  /** Hora del dispositivo al anotarlo (ISO). */
  recordedAt: string;
  /** Texto para la lista («Cámara 1: 3 °C»). */
  summary: string;
  /** Cierre de un enfriamiento cuyo inicio está en la cola (id local del inicio). */
  dependsOn?: string;
  status: QueueStatus;
  attempts: number;
  /**
   * N1: se intentó enviar con conexión y la respuesta se perdió (o la cola ya lo intentó): puede que el
   * servidor ya lo tenga. Solo se puede descartar lo que NUNCA salió de la tablet.
   */
  maybeDelivered?: boolean;
  error?: { code: string; message: string; status?: number };
  /** No reintentar antes de (ms epoch): límite de peticiones o error del servidor. */
  nextAttemptAt?: number;
  /** Respuesta del servidor al enviarlo. */
  record?: Pick<AppRecord, 'id' | 'effectiveAt' | 'createdAt' | 'alert' | 'signatureUnverified' | 'offline' | 'signature'>;
  sentAt?: string;
  /** I1: descartado sin haberse intentado enviar (no salió de la tablet). Queda una línea en la lista. */
  discardedBy?: string | null;
  discardedAt?: string;
}

export type EnqueueInput = Pick<QueueItem, 'type' | 'data' | 'staffId' | 'staffName' | 'summary'> & {
  pinEncrypted?: string;
  pinTyped?: boolean;
  /** Clave ya usada en un intento con conexión que falló por red (misma Idempotency-Key). */
  id?: string;
  recordedAt?: string;
  /** N1: el alta con conexión se intentó y falló por red (la respuesta pudo perderse). */
  maybeDelivered?: boolean;
};

/** N1: ¿pudo llegar ya al servidor? (hubo algún intento de envío). */
export const mayHaveReachedServer = (i: Pick<QueueItem, 'attempts' | 'maybeDelivered'>) => !!i.maybeDelivered || i.attempts > 0;

/** Envía un registro de la cola. Debe usar `item.id` como Idempotency-Key. */
export type Sender = (item: QueueItem, meta: { offline: true; clientRecordedAt: string; clientSentAt: string }) => Promise<AppRecord>;

export interface FlushResult {
  sent: number;
  failed: number;
  /** Por qué se paró antes de terminar (sin conexión, sesión caducada, límite de peticiones). */
  stopped?: 'network' | 'auth' | 'rate' | 'server' | 'owner';
  remaining: number;
  /** I2: registros que llegaron SIN firma (persona que se eligió en la tablet). */
  unverified: string[];
}

export class QueueFullError extends Error {
  constructor() {
    super(`Hay ${OFFLINE_QUEUE_MAX} registros sin enviar en este dispositivo: no caben más. Conéctate a internet para enviarlos.`);
    this.name = 'QueueFullError';
  }
}

/** Los enviados se quedan un día en la lista («Enviado») y luego se quitan. */
export const SENT_RETENTION_MS = 24 * 3_600_000;
const BACKOFF_MAX_MS = 5 * 60_000;

/** A3: canal y bloqueos con el nombre del espacio del entorno (la demo no ve la cola real). */
const channel = lazyChannel('enregla-offline-queue');
let seqCounter = 0;
const nextSeq = () => Date.now() * 1000 + (seqCounter++ % 1000);

/** ¿Ese error significa que no hay conexión (o la petición no llegó a completarse)? */
export const isNetworkFailure = (e: unknown) => e instanceof ApiError && e.retryable;

export class OfflineQueue {
  private items = new Map<string, QueueItem>();
  private listeners = new Set<() => void>();
  private flushing: Promise<FlushResult> | null = null;
  private snapshot: QueueItem[] = [];
  readonly ready: Promise<void>;
  /** H4: false si este navegador no deja guardar en el dispositivo (la cola solo vive en esta página). */
  isPersistent = true;

  constructor(
    readonly owner: string,
    private readonly kv: Promise<KV> = offlineDb(),
  ) {
    this.ready = this.reload();
    channel()?.addEventListener('message', (ev: MessageEvent<{ owner?: string }>) => {
      if (ev.data?.owner === this.owner) void this.reload();
    });
  }

  /** Vuelve a leer la cola del almacén (otra pestaña puede haberla cambiado). */
  async reload(): Promise<void> {
    const kv = await this.kv;
    this.isPersistent = kv.persistent;
    const all = await kv.getAll<QueueItem>('queue');
    this.items = new Map(all.filter((i) => i && i.owner === this.owner).map((i) => [i.id, i]));
    // Un envío interrumpido (se cerró la página) vuelve a la cola: la idempotencia evita duplicados.
    for (const i of this.items.values()) if (i.status === 'sending') i.status = 'queued';
    this.emit(false);
  }

  get persistent(): Promise<boolean> {
    return this.kv.then((k) => k.persistent);
  }

  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  };

  /** Lista estable (misma referencia hasta el siguiente cambio), en orden de anotación. */
  list = (): QueueItem[] => this.snapshot;

  /** Pendientes de enviar (en cola, enviando o con error). */
  pending(): QueueItem[] {
    return this.snapshot.filter((i) => i.status !== 'sent' && i.status !== 'discarded');
  }

  private emit(broadcast = true) {
    this.snapshot = [...this.items.values()].sort((a, b) => a.seq - b.seq);
    for (const l of this.listeners) l();
    if (broadcast) channel()?.postMessage({ owner: this.owner });
  }

  private async save(item: QueueItem) {
    this.items.set(item.id, item);
    await (await this.kv).put('queue', item.id, item);
    this.emit();
  }

  private async remove(id: string) {
    this.items.delete(id);
    await (await this.kv).del('queue', id);
    this.emit();
  }

  /** ¿Avisar de que la cola se está llenando? */
  nearlyFull(): boolean {
    return this.pending().length >= OFFLINE_QUEUE_WARN;
  }

  /** Guarda un registro en el dispositivo. Lanza QueueFullError si ya no cabe. */
  async enqueue(input: EnqueueInput): Promise<QueueItem> {
    await this.ready;
    if (this.pending().length >= OFFLINE_QUEUE_MAX) throw new QueueFullError();
    const start = typeof input.data.startRecordId === 'string' ? this.items.get(input.data.startRecordId) : undefined;
    const item: QueueItem = {
      id: input.id ?? newIdempotencyKey(),
      owner: this.owner,
      seq: nextSeq(),
      type: input.type,
      data: input.data,
      staffId: input.staffId,
      staffName: input.staffName,
      ...(input.pinEncrypted ? { pinEncrypted: input.pinEncrypted } : {}),
      ...(input.pinTyped ? { pinTyped: true } : {}),
      ...(input.maybeDelivered ? { maybeDelivered: true } : {}),
      recordedAt: input.recordedAt ?? new Date().toISOString(),
      summary: input.summary,
      ...(start ? { dependsOn: start.id } : {}),
      status: 'queued',
      attempts: 0,
    };
    await this.save(item);
    return item;
  }

  /** Vuelve a poner en cola un registro con error (lo pide una persona). */
  async retry(id: string): Promise<void> {
    const i = this.items.get(id);
    if (!i || i.status === 'sent') return;
    await this.save({ ...i, status: 'queued', error: undefined, nextAttemptAt: undefined });
  }

  /**
   * Descarta EXPRESAMENTE un registro que no ha salido de la tablet (nunca se hace solo; la pantalla no ofrece descartar lo que ya se intentó enviar: N1): queda una línea
   * «Descartado por … a las …» en la lista (sin datos ni PIN) hasta que se quiten los enviados.
   */
  async discard(id: string, by: string | null = null): Promise<void> {
    const i = this.items.get(id);
    if (!i || i.status === 'sending' || i.status === 'sent' || i.status === 'discarded') return;
    const { pinEncrypted: _p, ...rest } = i;
    await this.save({ ...rest, data: {}, status: 'discarded', discardedBy: by, discardedAt: new Date().toISOString(), error: undefined });
  }

  /** H5: borra todos los PIN cifrados de esta cola (al desvincular o revocar la tablet). */
  async wipePins(): Promise<void> {
    await this.ready;
    for (const i of [...this.items.values()]) {
      if (!i.pinEncrypted) continue;
      const { pinEncrypted: _p, ...rest } = i;
      await this.save(rest);
    }
  }

  /** Quita de la lista los ya enviados y los descartados (los de hace más de `olderThanMs`). */
  async clearSent(olderThanMs = 0): Promise<void> {
    const limit = Date.now() - olderThanMs;
    for (const i of [...this.items.values()]) {
      const at = i.status === 'sent' ? i.sentAt : i.status === 'discarded' ? i.discardedAt : null;
      if ((i.status === 'sent' || i.status === 'discarded') && (!at || Date.parse(at) <= limit)) await this.remove(i.id);
    }
  }

  /**
   * Envía lo pendiente en orden. Un solo envío a la vez (también entre pestañas, con Web Locks si el
   * navegador los tiene). Se para al primer fallo de red, sesión caducada o límite de peticiones; lo
   * que el servidor rechaza por otro motivo queda con su error y se sigue con el resto.
   */
  flush(send: Sender): Promise<FlushResult> {
    if (this.flushing) return this.flushing;
    const run = async () => {
      await this.reload();
      return this.flushLocked(send);
    };
    const locks = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined;
    this.flushing = (locks?.request ? locks.request(`${deviceName('enregla-queue')}:${this.owner}`, run) : run()).finally(() => {
      this.flushing = null;
    }) as Promise<FlushResult>;
    return this.flushing;
  }

  private async flushLocked(send: Sender): Promise<FlushResult> {
    const result: FlushResult = { sent: 0, failed: 0, remaining: 0, unverified: [] };
    await this.clearSent(SENT_RETENTION_MS);
    const todo = this.pending().filter((i) => i.status === 'queued');
    for (const original of todo) {
      const item = this.items.get(original.id);
      if (!item || item.status !== 'queued') continue;
      if (item.nextAttemptAt && item.nextAttemptAt > Date.now()) {
        result.stopped = 'rate';
        break;
      }
      // Cierre de un enfriamiento iniciado sin conexión: hace falta el id del inicio en el servidor.
      let data = item.data;
      if (item.dependsOn) {
        const start = this.items.get(item.dependsOn);
        const serverId = start?.record?.id;
        if (!serverId) {
          if (start && start.status !== 'error') continue; // se enviará después del inicio
          await this.save({ ...item, status: 'error', error: { code: 'DEPENDENCY', message: 'No se ha podido enviar el inicio de este enfriamiento: resuélvelo primero y vuelve a intentarlo.' } });
          result.failed++;
          continue;
        }
        data = { ...data, startRecordId: serverId };
      }
      await this.save({ ...item, status: 'sending', attempts: item.attempts + 1 });
      try {
        const rec = await send({ ...item, data }, { offline: true, clientRecordedAt: item.recordedAt, clientSentAt: new Date().toISOString() });
        const { pinEncrypted: _pin, ...rest } = item;
        if (rec.signatureUnverified) result.unverified.push(item.staffName ?? '—');
        await this.save({
          ...rest,
          data,
          status: 'sent',
          attempts: item.attempts + 1,
          error: undefined,
          sentAt: new Date().toISOString(),
          record: { id: rec.id, effectiveAt: rec.effectiveAt, createdAt: rec.createdAt, alert: rec.alert, signatureUnverified: rec.signatureUnverified ?? null, offline: rec.offline ?? null, signature: rec.signature },
        });
        result.sent++;
      } catch (err) {
        const back = { ...item, attempts: item.attempts + 1 };
        if (isNetworkFailure(err)) {
          await this.save({ ...back, status: 'queued' });
          result.stopped = 'network';
          break;
        }
        // H1: la sesión es de otra cuenta: espera (sin error ni reintentos) a que vuelva a entrar su dueño.
        if (err instanceof ApiError && err.code === 'QUEUE_OWNER_MISMATCH') {
          await this.save({ ...item, status: 'queued', error: { code: err.code, message: err.message } });
          result.stopped = 'owner';
          break;
        }
        if (err instanceof ApiError && err.code === 'UNAUTHENTICATED') {
          await this.save({ ...back, status: 'queued', error: { code: err.code, message: err.message } });
          result.stopped = 'auth';
          break;
        }
        if (err instanceof ApiError && (err.status === 429 || err.code === 'RATE_LIMITED') && err.code !== 'PIN_LOCKED' && err.code !== 'UNVERIFIED_LIMIT') {
          await this.save({ ...back, status: 'queued', nextAttemptAt: Date.now() + (err.retryAfter ?? 30) * 1000 });
          result.stopped = 'rate';
          break;
        }
        if (err instanceof ApiError && err.status >= 500) {
          const wait = Math.min(BACKOFF_MAX_MS, 5_000 * 2 ** Math.min(back.attempts, 6));
          await this.save({ ...back, status: 'queued', nextAttemptAt: Date.now() + wait, error: { code: err.code, message: err.message, status: err.status } });
          result.stopped = 'server';
          break;
        }
        const code = err instanceof ApiError ? err.code : 'ERROR';
        const message = err instanceof ApiError ? err.message : 'Error inesperado al enviarlo.';
        // Error definitivo: queda con su motivo; el PIN cifrado se borra (al reintentar llegará sin firma).
        const { pinEncrypted: _p, ...noPin } = back;
        await this.save({ ...noPin, status: 'error', error: { code, message, status: err instanceof ApiError ? err.status : undefined } });
        result.failed++;
      }
    }
    result.remaining = this.pending().length;
    return result;
  }
}

const queues = new Map<string, OfflineQueue>();
/** Cola de un dueño (una sola instancia por pestaña). */
export function getQueue(owner: string): OfflineQueue {
  let q = queues.get(owner);
  if (!q) {
    q = new OfflineQueue(owner);
    queues.set(owner, q);
  }
  return q;
}

/** Dueños con registros guardados en este dispositivo (p. ej. todos los locales de un usuario). */
export async function queueOwners(prefix: string): Promise<string[]> {
  const kv = await offlineDb();
  const all = await kv.getAll<QueueItem>('queue');
  return [...new Set(all.filter((i) => i?.owner?.startsWith(prefix) && i.status !== 'sent' && i.status !== 'discarded').map((i) => i.owner))];
}

/** H5: al desvincular o revocar la tablet, fuera TODOS los PIN cifrados de sus colas (los registros se quedan). */
export async function wipeKioskPins(): Promise<void> {
  const kv = await offlineDb();
  for (const i of await kv.getAll<QueueItem>('queue')) {
    if (!i?.owner?.startsWith('kiosk:') || !i.pinEncrypted) continue;
    const { pinEncrypted: _p, ...rest } = i;
    await kv.put('queue', i.id, rest);
  }
  for (const q of queues.values()) if (q.owner.startsWith('kiosk:')) await q.reload();
  channel()?.postMessage({ owner: '*' });
}

/**
 * H1: ¿hay registros de la web pendientes de OTRAS cuentas en este dispositivo? Solo el número (nunca su
 * contenido): se avisa de forma neutra en la pantalla de entrar y en la lista de pendientes.
 */
export async function otherAccountsPending(userId: string | null): Promise<number> {
  const kv = await offlineDb();
  const all = await kv.getAll<QueueItem>('queue');
  return all.filter((i) => i?.owner?.startsWith('web:') && (!userId || !i.owner.startsWith(`web:${userId}:`)) && i.status !== 'sent' && i.status !== 'discarded').length;
}

/** Olvida las colas abiertas en esta pestaña (pruebas y «Reiniciar demo»; no borra nada del almacén). */
export function forgetQueueInstances(): void {
  queues.clear();
}

export const kioskOwner = (orgId: string) => `kiosk:${orgId}`;
export const webOwner = (userId: string, orgId: string) => `web:${userId}:${orgId}`;
/** Usuario dueño de una cola web (`web:<usuario>:<local>`). */
export const ownerUserId = (owner: string) => (owner.startsWith('web:') ? (owner.split(':')[1] ?? null) : null);

export const QUEUE_STATUS_LABELS: Record<QueueStatus, string> = {
  queued: 'En cola',
  sending: 'Enviando…',
  sent: 'Enviado',
  error: 'No se ha podido enviar',
  discarded: 'Descartado',
};
