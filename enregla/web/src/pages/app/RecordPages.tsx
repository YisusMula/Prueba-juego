import { useEffect, useState } from 'react';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { RECORD_TYPES, REFERENCE_DEFAULTS } from '@shared/schemas';
import { useCleaningPlans, useCustomTemplates, useEquipment, useStaff, useSuppliers, useToday, orgApi } from '@/api/queries';
import type { AppRecord } from '@/api/types';
import { ApiError } from '@/api/client';
import { useOrgContext } from '@/hooks/useOrgContext';
import { useDocumentTitle } from '@/hooks/useDocumentTitle';
import { Button, LinkButton } from '@/components/ui/Button';
import { ErrorState, LoadingBlock } from '@/components/ui/Feedback';
import { Card, PageHeader } from '@/components/ui/Layout';
import { Field, Select } from '@/components/ui/Form';
import { useIdempotencyKeys } from '@/lib/idempotency';
import { Icon } from '@/components/icons/Icon';
import { RecordForm, type FormContext } from '@/features/RecordForms';
import { RECORD_HELP, RECORD_ICON, RECORD_SHORT, RECORD_TINT, RECORD_TYPE_LABELS, isRecordType, recordSummary } from '@/features/recordMeta';
import { WriteGuard } from '@/features/SubscriptionBanner';
import { cn } from '@/lib/cn';
import { isOnline, useOnline } from '@/hooks/useOnline';
import { formatTime } from '@/lib/format';
import { QueueFullError, isNetworkFailure, otherAccountsPending, ownerUserId, type QueueItem } from '@/lib/offlineQueue';
import { NOT_PERSISTENT_TEXT, PendingList, coolingsWithQueue, pendingOf, queueSummary, syncResultMessage, useQueueItems } from '@/features/offline/OfflineQueue';
import { useWebQueue, webSender } from '@/features/offline/webQueue';
import { useToast } from '@/components/ui/Overlay';

export function RegisterHubPage() {
  const { path } = useOrgContext();
  useDocumentTitle('Registrar');
  return (
    <>
      <PageHeader title="¿Qué quieres registrar?" subtitle="La fecha y la hora las pone el sistema automáticamente." />
      <ul className="grid gap-3 sm:grid-cols-2">
        {RECORD_TYPES.map((t) => (
          <li key={t}>
            <Link
              to={path(`registrar/${t}`)}
              className="group flex min-h-24 items-center gap-4 rounded-2xl border border-line bg-surface p-4 shadow-card transition-[border-color,transform] hover:-translate-y-0.5 hover:border-brand"
            >
              <span className={cn('grid size-14 shrink-0 place-items-center rounded-2xl', RECORD_TINT[t])}>
                <Icon name={RECORD_ICON[t]} size={30} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-lg font-bold">{RECORD_TYPE_LABELS[t]}</span>
                <span className="block text-ink-muted">{RECORD_HELP[t]}</span>
              </span>
              <Icon name="chevronRight" className="shrink-0 text-ink-muted" />
            </Link>
          </li>
        ))}
      </ul>
      <p className="mt-6 text-ink-muted">
        ¿Hay que corregir un registro ya guardado? Ábrelo en el{' '}
        <Link to={path('historial')} className="font-semibold text-brand-strong underline underline-offset-4 dark:text-brand">
          historial
        </Link>{' '}
        y pulsa «Corregir».
      </p>
    </>
  );
}

/** Carga equipos, planes, proveedores y personal para los formularios. */
export function useFormContext(): { ctx: FormContext | null; error: unknown; retry: () => void } {
  const { orgId, tz, org } = useOrgContext();
  const eq = useEquipment(orgId);
  const plans = useCleaningPlans(orgId);
  const sup = useSuppliers(orgId);
  const staff = useStaff(orgId);
  const tpl = useCustomTemplates(orgId);
  // Enfriamientos en curso (para cerrarlos): salen de «Hoy» y, sin conexión, también de la cola (2C).
  const today = useToday(orgId);
  const queued = useQueueItems(useWebQueue(orgId));
  const all = [eq, plans, sup, staff, tpl];
  const error = all.find((q) => q.isError)?.error ?? null;
  const retry = () => all.forEach((q) => void q.refetch());
  if (!eq.data || !plans.data || !sup.data || !staff.data || !tpl.data) return { ctx: null, error, retry };
  return {
    ctx: {
      equipment: eq.data,
      cleaningPlans: plans.data,
      suppliers: sup.data,
      staff: staff.data,
      timezone: tz,
      customTemplates: tpl.data.items,
      referenceValues: org.referenceValues,
      coolings: coolingsWithQueue(today.data?.coolings ?? [], queued, org.referenceValues ?? REFERENCE_DEFAULTS),
    },
    error,
    retry,
  };
}

export function RegisterTypePage() {
  const { type } = useParams();
  const [params] = useSearchParams();
  const { orgId, path } = useOrgContext();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const keys = useIdempotencyKeys();
  const [lastData, setLastData] = useState<unknown>(undefined);
  const { ctx, error, retry } = useFormContext();
  const [staffId, setStaffId] = useState('');
  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState<unknown>(null);
  const [saved, setSaved] = useState<AppRecord | null>(null);
  const [queuedItem, setQueuedItem] = useState<QueueItem | null>(null);
  const [formKey, setFormKey] = useState(0);
  const queue = useWebQueue(orgId);
  const online = useOnline();
  useDocumentTitle(isRecordType(type) ? `Registrar ${RECORD_SHORT[type].toLowerCase()}` : 'Registrar');

  if (!isRecordType(type)) return <Navigate to={path('registrar')} replace />;

  const preset: Record<string, string> = {};
  const eqParam = params.get('equipo');
  const planParam = params.get('plan');
  const tplParam = params.get('registro');
  const coolParam = params.get('enfriamiento');
  if (eqParam) preset.equipmentId = eqParam;
  if (planParam) preset.cleaningPlanId = planParam;
  if (tplParam) preset.templateId = tplParam;
  if (coolParam) preset.startRecordId = coolParam;

  const submit = async (data: unknown) => {
    setSaving(true);
    setServerError(null);
    setLastData(data);
    const body = { type, data, staffId: staffId || null };
    const key = keys.keyFor(body);
    const recordedAt = new Date().toISOString();
    // 2C: sin conexión (o si falla por red), a la cola del dispositivo con la misma clave y la hora de ahora.
    const toQueue = async (maybeDelivered = false) => {
      if (!queue) throw new Error('Sin sesión');
      try {
        const item = await queue.enqueue({
          id: key,
          recordedAt,
          type,
          data: data as Record<string, unknown>,
          staffId: staffId || null,
          staffName: ctx?.staff.find((x) => x.id === staffId)?.name ?? null,
          ...(maybeDelivered ? { maybeDelivered: true } : {}),
          summary: queueSummary(type, data as Record<string, unknown>, ctx),
        });
        keys.reset();
        setQueuedItem(item);
        window.scrollTo({ top: 0 });
      } catch (e) {
        setServerError(new ApiError(0, 'BAD_REQUEST', e instanceof QueueFullError ? e.message : 'No se ha podido guardar en este dispositivo. Anótalo en papel y regístralo cuando vuelva la conexión.'));
      }
    };
    try {
      if (!isOnline() && queue) {
        await toQueue();
        return;
      }
      // Misma clave en los reintentos de este mismo registro: el servidor no lo duplica (200 = ya guardado).
      const record = await orgApi(orgId).createRecord(body, key);
      keys.reset();
      await qc.invalidateQueries({ queryKey: ['org', orgId] });
      // La confirmación es el propio panel (sin aviso flotante que se quede en la pantalla siguiente).
      setSaved(record);
      window.scrollTo({ top: 0 });
    } catch (err) {
      if (isNetworkFailure(err) && queue) await toQueue(true);
      else setServerError(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Link to={path('registrar')} className="mb-3 inline-flex min-h-11 items-center gap-1 font-semibold text-ink-muted hover:text-ink">
        <Icon name="chevronLeft" size={20} /> Tipos de registro
      </Link>
      <PageHeader
        title={
          <span className="inline-flex items-center gap-3">
            <span className={cn('grid size-12 place-items-center rounded-2xl', RECORD_TINT[type])}>
              <Icon name={RECORD_ICON[type]} size={26} />
            </span>
            {RECORD_TYPE_LABELS[type]}
          </span>
        }
      />
      {queuedItem ? (
        <QueuedPanel
          item={queuedItem}
          online={online}
          persistent={queue?.isPersistent ?? true}
          onAnother={() => {
            setQueuedItem(null);
            setFormKey((k) => k + 1);
            if (eqParam || planParam || tplParam || coolParam) navigate(path(`registrar/${type}`), { replace: true });
          }}
        />
      ) : saved ? (
        <SavedPanel
          record={saved}
          onAnother={() => {
            setSaved(null);
            setFormKey((k) => k + 1);
            if (eqParam || planParam || tplParam || coolParam) navigate(path(`registrar/${type}`), { replace: true });
          }}
        />
      ) : error ? (
        <ErrorState error={error} onRetry={retry} />
      ) : !ctx ? (
        <LoadingBlock rows={4} />
      ) : (
        <Card className="max-w-3xl">
          <WriteGuard what="añadir registros">
            <RecordForm
              key={`${type}-${formKey}`}
              type={type}
              ctx={ctx}
              preset={preset}
              onSubmit={(d) => void submit(d)}
              onRetry={lastData !== undefined ? () => void submit(lastData) : undefined}
              submitting={saving}
              serverError={serverError}
              footer={
                ctx.staff.filter((s) => s.active !== false).length > 0 ? (
                  <Field
                    label="¿Quién lo ha hecho?"
                    optional
                    hint={staffId ? 'Constará como «persona (anotado por ti)»: tú quedas siempre como autor de la anotación.' : 'Si lo hizo otra persona del personal, elígela. Tú quedas siempre como autor de la anotación.'}
                  >
                    <Select value={staffId} onChange={(e) => setStaffId(e.target.value)}>
                      <option value="">Solo yo</option>
                      {ctx.staff
                        .filter((s) => s.active !== false)
                        .map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                    </Select>
                  </Field>
                ) : null
              }
            />
          </WriteGuard>
        </Card>
      )}
    </>
  );
}

/**
 * 2C: guardado en ESTE dispositivo, no en el servidor. Nunca dice «Guardado» a secas: se enviará al
 * volver la conexión y llegará marcado como anotado sin conexión, con su hora.
 */
function QueuedPanel({ item, online, persistent, onAnother }: { item: QueueItem; online: boolean; persistent: boolean; onAnother: () => void }) {
  const { path, tz } = useOrgContext();
  return (
    <div role="status" className="max-w-3xl animate-fade-up rounded-3xl border-2 border-warn/60 bg-warn-soft p-6 text-center sm:p-10" data-testid="record-queued">
      <span className="mx-auto grid size-20 animate-pop place-items-center rounded-3xl bg-warn-solid text-white shadow-pop">
        <Icon name="upload" size={44} strokeWidth={2.5} />
      </span>
      <h2 className="mt-5 text-3xl font-extrabold">{persistent ? 'Guardado en este dispositivo' : 'Pendiente de enviar'}</h2>
      <p className="mt-1 text-lg font-semibold">{online ? 'Se está enviando…' : 'Se enviará al volver la conexión'}</p>
      {!persistent ? (
        <p role="alert" className="mx-auto mt-3 max-w-xl rounded-2xl border-2 border-bad/50 bg-bad-soft p-3 font-semibold text-bad" data-testid="record-not-persistent">
          {NOT_PERSISTENT_TEXT}
        </p>
      ) : null}
      <p className="mt-3 text-lg font-semibold">{item.summary}</p>
      <p className="text-ink-muted">Anotado a las {formatTime(item.recordedAt, tz)}. Llegará marcado como «anotado sin conexión», con esta hora y la de recepción.</p>
      <div className="mx-auto mt-7 grid max-w-md gap-3 sm:grid-cols-2">
        <Button size="lg" icon="plus" onClick={onAnother}>
          Registrar otro
        </Button>
        <LinkButton to={path('pendientes')} size="lg" variant="secondary" icon="list">
          Ver pendientes
        </LinkButton>
      </div>
    </div>
  );
}

/** 2C: registros anotados sin conexión en este dispositivo, con su estado. */
export function PendingPage() {
  const { orgId, tz } = useOrgContext();
  useDocumentTitle('Pendientes de enviar');
  const queue = useWebQueue(orgId);
  const items = useQueueItems(queue);
  const online = useOnline();
  const toast = useToast();
  // H1: pendientes de OTRAS cuentas en este dispositivo: solo el número (nunca su contenido).
  const [others, setOthers] = useState(0);
  const uid = queue ? ownerUserId(queue.owner) : null;
  useEffect(() => {
    let alive = true;
    void otherAccountsPending(uid).then((n) => alive && setOthers(n));
    return () => {
      alive = false;
    };
  }, [uid, items.length]);
  const [syncing, setSyncing] = useState(false);
  const sendNow = async () => {
    if (!queue || !isOnline()) return;
    setSyncing(true);
    try {
      const owner = ownerUserId(queue.owner);
      if (!owner) return;
      const r = await queue.flush(webSender(orgId, owner));
      const m = syncResultMessage(r);
      if (m) toast.show(m.text, m.tone);
    } finally {
      setSyncing(false);
    }
  };
  return (
    <>
      <PageHeader title="Pendientes de enviar" subtitle={pendingOf(items).length === 0 ? undefined : 'Registros anotados sin conexión en este dispositivo.'} />
      <Card className="max-w-3xl">
        <PendingList
          items={items}
          tz={tz}
          online={online}
          syncing={syncing}
          onSendNow={() => void sendNow()}
          onRetry={(id) => void queue?.retry(id).then(sendNow)}
          onDiscard={(id) => void queue?.discard(id)}
          onClearSent={() => void queue?.clearSent()}
          persistent={queue?.isPersistent ?? true}
          otherAccounts={others}
        />
      </Card>
    </>
  );
}

function SavedPanel({ record, onAnother }: { record: AppRecord; onAnother: () => void }) {
  const { path } = useOrgContext();
  const s = recordSummary(record);
  const partial = record.type === 'limpieza' && !record.data.completed;
  return (
    <div
      role="status"
      className={cn(
        'max-w-3xl animate-fade-up rounded-3xl border-2 p-6 text-center sm:p-10',
        record.alert ? 'border-bad/50 bg-bad-soft' : partial ? 'border-warn/50 bg-warn-soft' : 'border-ok/40 bg-ok-soft',
      )}
      data-testid="record-saved"
    >
      <span className={cn('mx-auto grid size-20 animate-pop place-items-center rounded-3xl text-white shadow-pop', record.alert ? 'bg-bad-solid' : partial ? 'bg-warn-solid' : 'bg-ok-solid')}>
        <Icon name={record.alert ? 'alert' : partial ? 'clock' : 'check'} size={44} strokeWidth={3} />
      </span>
      <h2 className="mt-5 text-3xl font-extrabold">
        {record.alert
          ? 'Guardado, con alerta'
          : record.type === 'limpieza' && !record.data.completed
            ? 'Guardado como parcial'
            : record.type === 'enfriamiento' && record.data.phase === 'inicio'
              ? 'Enfriamiento empezado'
              : 'Hecho'}
      </h2>
      <p className="mt-2 text-lg font-semibold">{s.title}</p>
      <p className="text-ink-muted">{s.detail}</p>
      {record.type === 'enfriamiento' && record.data.phase === 'inicio' ? (
        <p className="mt-2 font-semibold" data-testid="cooling-started">
          Queda «en curso» en Hoy y en la tablet: ciérralo cuando termine con la temperatura final.
        </p>
      ) : null}
      <div className="mx-auto mt-7 grid max-w-md gap-3 sm:grid-cols-2">
        <Button size="lg" icon="plus" onClick={onAnother}>
          Registrar otro
        </Button>
        <LinkButton to={path('hoy')} size="lg" variant="secondary" icon="today">
          Volver a Hoy
        </LinkButton>
      </div>
      <Link to={path(`historial/${record.id}`)} className="mt-4 inline-flex min-h-11 items-center font-semibold underline underline-offset-4">
        Ver el registro
      </Link>
    </div>
  );
}
