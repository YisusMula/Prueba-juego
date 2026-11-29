/**
 * 2C: registros anotados sin conexión. Misma redacción en la app, el PDF y el CSV.
 * Solo depende de `zod` (se comparte con el frontend).
 */
import { z } from 'zod';

/** Ventana por defecto (la real la fija el propietario del servicio en la base de datos). */
export const OFFLINE_WINDOW_HOURS_DEFAULT = 24;
/** A partir de este desfase entre el reloj del dispositivo y el del servidor se avisa. */
export const CLOCK_SKEW_WARN_SECONDS = 300;
/** Máximo de registros en la cola de un dispositivo (se avisa antes de llegar). */
export const OFFLINE_QUEUE_MAX = 500;
export const OFFLINE_QUEUE_WARN = 400;

const instant = z.iso
  .datetime({ offset: true, message: 'Debe ser una fecha y hora ISO 8601' })
  .refine((s) => {
    const t = Date.parse(s);
    return Number.isFinite(t) && t > Date.UTC(2020, 0, 1) && t < Date.UTC(2100, 0, 1);
  }, 'Fecha y hora fuera de rango');

/**
 * Campos que añade la cola de un dispositivo al enviar un registro anotado sin conexión. Van en el
 * mismo cuerpo que el registro (`POST /records`, `POST /api/kiosk/records`) y NO forman parte de la
 * huella de idempotencia (la hora de envío cambia en cada reintento).
 */
export const offlineMetaBody = z
  .object({
    offline: z.boolean().optional(),
    clientRecordedAt: instant.optional(),
    clientSentAt: instant.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.offline !== true) return;
    if (!v.clientRecordedAt) ctx.addIssue({ code: 'custom', path: ['clientRecordedAt'], message: 'Falta la hora del dispositivo al anotarlo' });
    if (!v.clientSentAt) ctx.addIssue({ code: 'custom', path: ['clientSentAt'], message: 'Falta la hora del dispositivo al enviarlo' });
  });

export type OfflineStatus = 'ok' | 'late' | 'inconsistent';
export type UnverifiedSignatureReason = 'invalid_pin' | 'locked' | 'inactive' | 'pin_required';

export const UNVERIFIED_SIGNATURE_LABELS: Record<UnverifiedSignatureReason, string> = {
  invalid_pin: 'PIN incorrecto',
  locked: 'persona con el PIN bloqueado',
  inactive: 'persona desactivada',
  pin_required: 'sin PIN o PIN ilegible',
};

export const UNVERIFIED_SIGNATURE_TEXT = 'Firma no verificada al enviar';

export interface OfflineInfo {
  status: OfflineStatus;
  /** Hora observada (solo con status 'ok'). */
  observedAt: string | Date | null;
  /** Lo que decía el reloj del dispositivo al anotarlo. */
  deviceRecordedAt: string | Date;
  /** Hora del servidor al recibirlo (created_at). */
  receivedAt: string | Date;
  /** created_at − hora del dispositivo al enviarlo (s). Positivo: el reloj del dispositivo iba atrasado. */
  clockSkewSeconds: number;
}

const toDate = (d: string | Date) => (d instanceof Date ? d : new Date(d));

/** «23:50 del 28/11/2026» en la zona horaria del local. */
export function offlineTime(d: string | Date, tz: string): string {
  const parts = new Intl.DateTimeFormat('es-ES', {
    timeZone: tz,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(toDate(d));
  const p = (t: string) => parts.find((x) => x.type === t)?.value ?? '';
  return `${p('hour')}:${p('minute')} del ${p('day')}/${p('month')}/${p('year')}`;
}

export const clockSkewed = (o: Pick<OfflineInfo, 'clockSkewSeconds'>) => Math.abs(o.clockSkewSeconds) > CLOCK_SKEW_WARN_SECONDS;

/** «reloj del dispositivo desajustado (12 min atrasado)». */
export function clockSkewText(o: Pick<OfflineInfo, 'clockSkewSeconds'>): string | null {
  if (!clockSkewed(o)) return null;
  const s = Math.abs(o.clockSkewSeconds);
  const amount = s >= 5400 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 60)} min`;
  return `reloj del dispositivo desajustado (${amount} ${o.clockSkewSeconds > 0 ? 'atrasado' : 'adelantado'})`;
}

/**
 * Nota de un registro anotado sin conexión: «Anotado sin conexión a las 23:50 del 28/11/2026 ·
 * recibido a las 00:10 del 29/11/2026», o la versión fuera de plazo / incoherente, y la marca de reloj
 * desajustado.
 */
export function offlineNote(o: OfflineInfo, tz: string): string {
  const received = `recibido a las ${offlineTime(o.receivedAt, tz)}`;
  const device = offlineTime(o.deviceRecordedAt, tz);
  let main: string;
  if (o.status === 'ok' && o.observedAt) {
    main = `Anotado sin conexión a las ${offlineTime(o.observedAt, tz)} · ${received}`;
  } else if (o.status === 'late') {
    const corrected = toDate(o.deviceRecordedAt).getTime() + o.clockSkewSeconds * 1000;
    const hours = Math.max(1, Math.floor((toDate(o.receivedAt).getTime() - corrected) / 3_600_000));
    main = `Anotado sin conexión hace más de ${hours} h (fuera de plazo); el dispositivo indicaba las ${device} · ${received} · cuenta en la fecha de recepción`;
  } else {
    main = `Anotado sin conexión con una hora del dispositivo incoherente (indicaba las ${device}, después de enviarlo) · ${received} · cuenta en la fecha de recepción`;
  }
  const skew = clockSkewText(o);
  return skew ? `${main} · ${skew}` : main;
}

/** Etiqueta corta para listas: «Sin conexión», «Sin conexión · fuera de plazo»… */
export function offlineBadge(o: Pick<OfflineInfo, 'status' | 'clockSkewSeconds'> & Partial<Pick<OfflineInfo, 'deviceRecordedAt' | 'receivedAt'>>): string {
  let late = 'fuera de plazo';
  if (o.status === 'late' && o.deviceRecordedAt && o.receivedAt) {
    const corrected = toDate(o.deviceRecordedAt).getTime() + o.clockSkewSeconds * 1000;
    late = `fuera de plazo (anotado hace más de ${Math.max(1, Math.floor((toDate(o.receivedAt).getTime() - corrected) / 3_600_000))} h)`;
  }
  const flags = [o.status === 'late' ? late : o.status === 'inconsistent' ? 'hora incoherente' : null, clockSkewed(o) ? 'reloj desajustado' : null].filter(Boolean);
  return ['Anotado sin conexión', ...flags].join(' · ');
}

export function unverifiedSignatureNote(reason: UnverifiedSignatureReason, claimedName?: string | null): string {
  const claimed = claimedName ? `; persona indicada en la tablet, sin verificar: ${claimedName}` : '';
  return `${UNVERIFIED_SIGNATURE_TEXT} (${UNVERIFIED_SIGNATURE_LABELS[reason] ?? reason})${claimed}: no consta quién lo hizo; un responsable debe corregir el registro indicando quién lo hizo`;
}

// ---------------------------------------------------------------------------
// H5: PIN cifrado en la cola de la tablet (RSA-OAEP con SHA-256, WebCrypto en el navegador y en Node)
// ---------------------------------------------------------------------------

/** JSON con claves ordenadas y sin `undefined`: el mismo objeto da siempre el mismo texto. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const b64 = (b: ArrayBuffer) => {
  let s = '';
  for (const x of new Uint8Array(b)) s += String.fromCharCode(x);
  return btoa(s);
};
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** Lo que liga el PIN cifrado a UN registro (N2: incluida la hora del dispositivo al anotarlo). */
export interface OfflinePinPayload {
  staffId: string;
  type: string;
  data: unknown;
  /** Hora del dispositivo al anotarlo (`clientRecordedAt`); se normaliza a ISO UTC. */
  clientRecordedAt: string;
}

/** Lo que liga el PIN cifrado a UN registro: su clave de idempotencia, su contenido (persona, tipo y datos) y su hora de anotación. */
export async function offlinePinBinding(idempotencyKey: string, payload: OfflinePinPayload): Promise<string> {
  const at = new Date(payload.clientRecordedAt).getTime();
  const recordedAt = Number.isNaN(at) ? payload.clientRecordedAt : new Date(at).toISOString();
  const text = `${idempotencyKey.toLowerCase()}\n${canonicalJson({ staffId: payload.staffId, type: payload.type, data: payload.data, clientRecordedAt: recordedAt })}`;
  return hex(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

/**
 * Cifra el PIN tecleado sin conexión con la clave pública del servidor (la tablet no puede leerlo
 * después) y lo liga a ESE registro: el servidor solo lo acepta con la misma clave de idempotencia y
 * los mismos datos y la misma hora de anotación.
 */
export async function encryptOfflinePin(publicSpkiB64: string, pin: string, idempotencyKey: string, payload: OfflinePinPayload): Promise<string> {
  const key = await globalThis.crypto.subtle.importKey('spki', unb64(publicSpkiB64), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
  const plain = JSON.stringify({ v: 1, pin, h: await offlinePinBinding(idempotencyKey, payload) });
  return b64(await globalThis.crypto.subtle.encrypt({ name: 'RSA-OAEP' }, key, new TextEncoder().encode(plain)));
}


/** «Registro de temperaturas» / «Registro personalizado»: para la alerta de firma sin verificar. */
export function unverifiedRecordLabel(type: string): string {
  const labels: Record<string, string> = {
    temperatura: 'temperaturas',
    limpieza: 'limpieza',
    recepcion: 'recepción de mercancía',
    aceite: 'aceite de fritura',
    plagas: 'control de plagas',
    incidencia: 'incidencia',
    formacion: 'formación',
    cocinado: 'cocinado',
    enfriamiento: 'enfriamiento',
  };
  return type === 'personalizado' ? 'Registro personalizado' : `Registro de ${labels[type] ?? 'tipo desconocido'}`;
}

/** Qué es un registro con la firma sin verificar, en una línea («Cámara 1: 3 °C»), para la alerta de Hoy. */
export function unverifiedRecordSummary(type: string, d: Record<string, unknown>): string {
  const n = (v: unknown) => (typeof v === 'number' ? String(v).replace('.', ',') : '—');
  switch (type) {
    case 'temperatura':
      return `${String(d.equipmentName ?? 'Equipo')}: ${n(d.value)} °C`;
    case 'limpieza':
      return `Limpieza: ${String(d.planName ?? '')}`;
    case 'recepcion':
      return `Recepción: ${String(d.product ?? '')} (${String(d.supplierName ?? '')})`;
    case 'aceite':
      return `${String(d.fryerName ?? 'Freidora')}: aceite ${d.action === 'cambiado' ? 'cambiado' : 'revisado'}`;
    case 'cocinado':
      return `${String(d.product ?? 'Cocinado')}: ${n(d.coreTemp)} °C`;
    case 'enfriamiento':
      return d.phase === 'fin' ? `Fin del enfriamiento de ${String(d.product ?? '')}` : `Inicio del enfriamiento de ${String(d.product ?? '')}`;
    case 'personalizado':
      return String(d.templateName ?? 'Registro personalizado');
    default:
      return unverifiedRecordLabel(type);
  }
}
