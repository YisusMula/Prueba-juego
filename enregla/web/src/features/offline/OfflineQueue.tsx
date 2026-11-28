/**
 * Interfaz de la cola sin conexión (2C), común a la tablet y a la web: indicador persistente con los
 * pendientes, lista con su estado (en cola, enviando, enviado, error con motivo) y envío automático al
 * volver la conexión. Nunca dice «Guardado» para algo que está en la cola.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { offlineBadge, offlineNote, OFFLINE_QUEUE_MAX, RECORD_TYPE_LABELS, UNVERIFIED_SIGNATURE_LABELS } from '@shared/schemas';
import type { OpenCooling, RecordType, TodayTasks } from '@/api/types';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/Overlay';
import { Icon } from '@/components/icons/Icon';
import type { FormContext } from '@/features/RecordForms';
import { RECORD_ICON, RECORD_TINT } from '@/features/recordMeta';
import { isOnline } from '@/hooks/useOnline';
import { cn } from '@/lib/cn';
import { formatDateTime, formatTemp, formatTime, localDateIn, plural } from '@/lib/format';
import { platform } from '@/lib/platform';
import { QUEUE_STATUS_LABELS, type FlushResult, type OfflineQueue, type QueueItem, type Sender } from '@/lib/offlineQueue';

const EMPTY: QueueItem[] = [];

/** Registros de la cola (se actualiza solo). */
export function useQueueItems(queue: OfflineQueue | null): QueueItem[] {
  return useSyncExternalStore(
    useCallback((cb) => (queue ? queue.subscribe(cb) : () => undefined), [queue]),
    () => (queue ? queue.list() : EMPTY),
    () => EMPTY,
  );
}

export const pendingOf = (items: QueueItem[]) => items.filter((i) => i.status !== 'sent');

/** Texto del aviso tras enviar la cola. null si no hay nada que contar. */
export function syncResultMessage(r: FlushResult): { text: string; tone: 'ok' | 'bad' | 'info' } | null {
  if (r.sent === 0 && r.failed === 0) return null;
  const sent = r.sent > 0 ? `${r.sent === 1 ? 'Enviado 1 registro anotado' : `Enviados ${r.sent} registros anotados`} sin conexión` : '';
  const failed = r.failed > 0 ? `${r.failed === 1 ? '1 no se ha podido enviar' : `${r.failed} no se han podido enviar`}: revisa la lista de pendientes` : '';
  const left = r.remaining - r.failed > 0 && r.stopped ? ` Quedan ${r.remaining - r.failed} por enviar.` : '';
  return { text: [sent, failed].filter(Boolean).join(' · ') + (sent || failed ? '.' : '') + left, tone: r.failed > 0 ? 'bad' : 'ok' };
}

/**
 * Envía la cola cuando hay conexión: al montar, al volver la conexión, cada 30 s si queda algo y cuando
 * se pide (`flushNow`). `enabled` false (p. ej. sesión caducada o tablet de otro local) no envía nada.
 */
export function useQueueSync(queue: OfflineQueue | null, send: Sender | null, onResult?: (r: FlushResult) => void) {
  const sendRef = useRef(send);
  const resultRef = useRef(onResult);
  useEffect(() => {
    sendRef.current = send;
    resultRef.current = onResult;
  });
  const [syncing, setSyncing] = useState(false);
  const flushNow = useCallback(async () => {
    const s = sendRef.current;
    if (!queue || !s || !isOnline()) return null;
    await queue.ready;
    if (queue.pending().every((i) => i.status !== 'queued')) return null;
    setSyncing(true);
    try {
      const r = await queue.flush(s);
      resultRef.current?.(r);
      return r;
    } finally {
      setSyncing(false);
    }
  }, [queue]);
  const enabled = !!send;
  useEffect(() => {
    if (!queue || !enabled) return;
    const first = window.setTimeout(() => void flushNow(), 0);
    const off = platform.online.subscribe(() => {
      if (isOnline()) void flushNow();
    });
    const id = window.setInterval(() => {
      if (isOnline() && queue.pending().some((i) => i.status === 'queued')) void flushNow();
    }, 30_000);
    return () => {
      window.clearTimeout(first);
      off();
      window.clearInterval(id);
    };
  }, [queue, enabled, flushNow]);
  return { flushNow, syncing };
}

/** Texto breve de lo que se ha anotado (para la lista y el aviso), con los datos que hay en el dispositivo. */
export function queueSummary(type: RecordType, data: Record<string, unknown>, ctx: FormContext | null): string {
  const eq = ctx?.equipment.find((e) => e.id === data.equipmentId);
  switch (type) {
    case 'temperatura':
      return `${eq?.name ?? 'Equipo'}: ${typeof data.value === 'number' ? formatTemp(data.value) : '—'}`;
    case 'limpieza':
      return ctx?.cleaningPlans.find((p) => p.id === data.cleaningPlanId)?.name ?? 'Limpieza';
    case 'recepcion':
      return `${String(data.product ?? 'Recepción')} · ${ctx?.suppliers.find((s) => s.id === data.supplierId)?.name ?? String(data.supplierName ?? '')}`;
    case 'aceite':
      return `${eq?.name ?? 'Freidora'}: ${data.action === 'cambiado' ? 'aceite cambiado' : 'aceite revisado'}`;
    case 'enfriamiento':
      return data.phase === 'fin'
        ? `Fin del enfriamiento${ctx?.coolings?.find((c) => c.recordId === data.startRecordId)?.product ? ` de ${ctx.coolings.find((c) => c.recordId === data.startRecordId)!.product}` : ''}: ${typeof data.endTemp === 'number' ? formatTemp(data.endTemp) : 'desechado'}`
        : `Inicio del enfriamiento de ${String(data.product ?? '')}: ${typeof data.startTemp === 'number' ? formatTemp(data.startTemp) : '—'}`;
    case 'cocinado':
      return `${String(data.product ?? 'Cocinado')}: ${typeof data.coreTemp === 'number' ? formatTemp(data.coreTemp) : '—'}`;
    case 'personalizado':
      return ctx?.customTemplates?.find((t) => t.id === data.templateId)?.name ?? 'Registro personalizado';
    case 'formacion':
      return `${String(data.course ?? 'Formación')}`;
    case 'incidencia':
      return `Incidencia: ${String(data.description ?? '').slice(0, 60)}`;
    case 'plagas':
      return data.result === 'con_indicios' ? 'Plagas: con indicios' : 'Plagas: sin indicios';
  }
}

/** Lo que ya está en la cola (sin enviar) de hoy, por equipo, plan o registro personalizado. */
export function pendingToday(items: QueueItem[], tz: string) {
  const today = localDateIn(tz);
  const list = pendingOf(items).filter((i) => localDateIn(tz, new Date(i.recordedAt)) === today);
  const count = (pred: (i: QueueItem) => boolean) => list.filter(pred).length;
  return {
    total: list.length,
    equipment: (id: string) => count((i) => i.type === 'temperatura' && i.data.equipmentId === id),
    plan: (id: string) => count((i) => i.type === 'limpieza' && i.data.cleaningPlanId === id),
    template: (id: string) => count((i) => i.type === 'personalizado' && i.data.templateId === id),
  };
}

/**
 * Enfriamientos en curso tal como los ve este dispositivo: los del servidor (o de la copia) que no se
 * han cerrado en la cola, más los iniciados en la cola y aún sin cerrar («pendiente de enviar»).
 */
export function coolingsWithQueue(server: OpenCooling[], items: QueueItem[], refs: { coolingTargetTemp: number; coolingMaxMinutes: number }): (OpenCooling & { queued?: boolean })[] {
  const pending = pendingOf(items);
  const closedIds = new Set(pending.filter((i) => i.type === 'enfriamiento' && i.data.phase === 'fin').map((i) => String(i.data.startRecordId)));
  // Un inicio enviado ya figura en el servidor con su id real.
  const sentStart = new Map(items.filter((i) => i.status === 'sent' && i.record).map((i) => [i.record!.id, i.id]));
  const out: (OpenCooling & { queued?: boolean })[] = server.filter((c) => !closedIds.has(c.recordId) && !closedIds.has(sentStart.get(c.recordId) ?? ''));
  for (const i of pending) {
    if (i.type !== 'enfriamiento' || i.data.phase !== 'inicio' || closedIds.has(i.id)) continue;
    const startedAt = i.recordedAt;
    const deadline = new Date(Date.parse(startedAt) + refs.coolingMaxMinutes * 60_000).toISOString();
    out.push({
      recordId: i.id,
      product: String(i.data.product ?? ''),
      startTemp: Number(i.data.startTemp),
      startedAt,
      deadline,
      targetTemp: refs.coolingTargetTemp,
      maxMinutes: refs.coolingMaxMinutes,
      minutesElapsed: Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 60_000)),
      overdue: Date.now() >= Date.parse(deadline),
      queued: true,
    });
  }
  return out;
}

/** Hoy con lo de la cola: los pendientes de enviar cuentan como «pendiente de enviar», no como hechos. */
export function withQueuedCoolings(today: TodayTasks | undefined, items: QueueItem[], refs: { coolingTargetTemp: number; coolingMaxMinutes: number }): TodayTasks | undefined {
  if (!today) return today;
  return { ...today, coolings: coolingsWithQueue(today.coolings ?? [], items, refs) };
}

/** Indicador persistente «3 sin enviar» (y «1 con error»). */
export function PendingIndicator({ items, onClick, large, syncing, compact }: { items: QueueItem[]; onClick: () => void; large?: boolean; syncing?: boolean; compact?: boolean }) {
  const pending = pendingOf(items);
  if (pending.length === 0) return null;
  const errors = pending.filter((i) => i.status === 'error').length;
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid="offline-pending"
      className={cn(
        'inline-flex shrink-0 items-center gap-2 rounded-2xl border-2 font-bold whitespace-nowrap',
        errors > 0 ? 'border-bad bg-bad-soft text-bad' : 'border-warn bg-warn-soft text-ink',
        large ? 'min-h-16 px-4 text-lg' : 'min-h-11 px-3',
      )}
    >
      <Icon name={errors > 0 ? 'alert' : syncing ? 'refresh' : 'upload'} size={large ? 24 : 20} className={cn(syncing && 'animate-spin')} />
      {compact ? (
        <span>
          {pending.length}
          <span className="sr-only"> sin enviar{errors > 0 ? ` · ${plural(errors, 'con error', 'con error')}` : ''}</span>
        </span>
      ) : (
        <span>
          {pending.length} sin enviar
          {errors > 0 ? <span className="font-semibold"> · {plural(errors, 'con error', 'con error')}</span> : null}
        </span>
      )}
    </button>
  );
}

function StatusChip({ item }: { item: QueueItem }) {
  const waitingSession = item.status === 'queued' && item.error?.code === 'UNAUTHENTICATED';
  const tone =
    item.status === 'error' ? 'bg-bad-soft text-bad border-bad/50' : item.status === 'sent' ? 'bg-ok-soft text-ok border-ok/40' : 'bg-warn-soft text-ink border-warn/60';
  return (
    <span className={cn('inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-sm font-bold', tone)} data-status={item.status}>
      <Icon name={item.status === 'sent' ? 'check' : item.status === 'error' ? 'alert' : item.status === 'sending' ? 'refresh' : 'clock'} size={16} />
      {waitingSession ? 'En cola · inicia sesión para enviarlo' : QUEUE_STATUS_LABELS[item.status]}
    </span>
  );
}

/** Lista de pendientes con su estado. Lo que no se pudo enviar se queda con el motivo. */
export function PendingList({
  items,
  tz,
  large,
  onRetry,
  onDiscard,
  onClearSent,
  onSendNow,
  syncing,
  online,
  device = 'este dispositivo',
}: {
  items: QueueItem[];
  tz: string;
  large?: boolean;
  onRetry: (id: string) => void;
  onDiscard: (id: string) => void;
  onClearSent: () => void;
  onSendNow?: () => void;
  syncing?: boolean;
  online: boolean;
  device?: string;
}) {
  const [discarding, setDiscarding] = useState<QueueItem | null>(null);
  const pending = pendingOf(items);
  const sent = items.filter((i) => i.status === 'sent');
  return (
    <div className="space-y-4" data-testid="offline-list">
      <p className={cn('text-ink-muted', large && 'text-lg')}>
        {pending.length === 0
          ? `No queda nada por enviar desde ${device}.`
          : online
            ? `${plural(pending.length, 'registro guardado', 'registros guardados')} en ${device}, pendiente${pending.length === 1 ? '' : 's'} de enviar. Se envían solos en el orden en que se anotaron.`
            : `${plural(pending.length, 'registro guardado', 'registros guardados')} en ${device}. Se enviarán solos al volver la conexión, en el orden en que se anotaron.`}{' '}
        Cada registro llegará con la hora a la que se anotó y la hora de recepción, marcado como «anotado sin conexión».
      </p>
      {pending.length >= OFFLINE_QUEUE_MAX * 0.8 ? (
        <p className="rounded-2xl border-2 border-bad/50 bg-bad-soft p-3 font-semibold text-bad" role="alert">
          La cola está casi llena ({pending.length} de {OFFLINE_QUEUE_MAX}). Conéctate a internet cuanto antes para enviarlos.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {onSendNow && online && pending.some((i) => i.status === 'queued') ? (
          <Button size={large ? 'lg' : 'md'} icon="upload" onClick={onSendNow} loading={syncing}>
            Enviar ahora
          </Button>
        ) : null}
        {sent.length > 0 ? (
          <Button size={large ? 'lg' : 'md'} variant="ghost" onClick={onClearSent}>
            Quitar los enviados de la lista
          </Button>
        ) : null}
      </div>
      <ul className="space-y-2">
        {items.map((i) => (
          <li key={i.id} className={cn('flex flex-wrap items-start gap-3 rounded-2xl border bg-surface p-3', i.status === 'error' ? 'border-bad/50' : 'border-line')} data-testid="offline-item">
            <span className={cn('grid shrink-0 place-items-center rounded-xl', RECORD_TINT[i.type], large ? 'size-12' : 'size-10')}>
              <Icon name={RECORD_ICON[i.type]} size={large ? 26 : 22} />
            </span>
            <div className="min-w-0 flex-1">
              <p className={cn('font-semibold [overflow-wrap:anywhere]', large && 'text-lg')}>
                {i.summary}
                <span className="font-normal text-ink-muted"> · {RECORD_TYPE_LABELS[i.type]}</span>
              </p>
              <p className="text-sm text-ink-muted">
                Anotado {formatDateTime(i.recordedAt, tz)} (hora de {device}){i.staffName ? ` · ${i.staffName}` : ''}
                {i.pin ? ' · PIN pendiente de comprobar por el servidor' : ''}
              </p>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <StatusChip item={i} />
                {i.status === 'sent' && i.record ? (
                  <span className="text-sm text-ink-muted">
                    Recibido a las {formatTime(i.record.createdAt, tz)}
                    {i.record.offline ? ` · ${offlineBadge(i.record.offline)}` : ''}
                    {i.record.signatureUnverified ? ` · firma no verificada (${UNVERIFIED_SIGNATURE_LABELS[i.record.signatureUnverified]}): un responsable debe corregirlo` : ''}
                  </span>
                ) : null}
              </div>
              {i.status === 'sent' && i.record?.offline ? <p className="sr-only">{offlineNote(i.record.offline, tz)}</p> : null}
              {i.status === 'error' && i.error ? (
                <p className="mt-1 font-semibold text-bad" role="alert">
                  Motivo: {i.error.message}
                </p>
              ) : null}
            </div>
            {i.status === 'error' ? (
              <div className="flex flex-wrap gap-2">
                <Button size={large ? 'lg' : 'sm'} variant="secondary" icon="refresh" onClick={() => onRetry(i.id)} disabled={!online}>
                  Reintentar
                </Button>
                <Button size={large ? 'lg' : 'sm'} variant="ghost" icon="trash" onClick={() => setDiscarding(i)}>
                  Descartar
                </Button>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      <ConfirmDialog
        open={!!discarding}
        onClose={() => setDiscarding(null)}
        onConfirm={() => {
          if (discarding) onDiscard(discarding.id);
          setDiscarding(null);
        }}
        title="¿Descartar este registro?"
        confirmLabel="Descartar"
      >
        <p>
          «{discarding?.summary}», anotado {discarding ? formatDateTime(discarding.recordedAt, tz) : ''}, se borrará de {device} y <strong>no llegará nunca</strong> al servidor. Hazlo solo
          si ya lo has registrado de otra forma o el dato no sirve.
        </p>
      </ConfirmDialog>
    </div>
  );
}
