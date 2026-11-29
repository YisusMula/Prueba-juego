import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import * as fontkit from 'fontkit';
import type { Organization } from '../../db/types.js';
import { RECORD_TYPE_LABELS, BUSINESS_TYPE_LABELS, type RecordType, timezoneLabel, fullAddress } from '../../schemas/index.js';
import { formatDateEs, formatDateTimeEs } from '../../lib/dates.js';
import { COLUMNS, formatRow, pdfText as sanitize, type ReportRecord } from './format.js';

/**
 * Fuente Unicode embebida (DejaVu Sans, licencia libre: assets/fonts/LICENSE-DejaVu.txt).
 * Cubre latín extendido (ș, ł, ő…), griego y cirílico; lo que no cubre (emojis…) se sustituye
 * por un marcador. La misma ruta sirve desde src/ (tsx) y desde dist/ (compilado).
 */
export const FONT_PATHS = {
  regular: fileURLToPath(new URL('../../../assets/fonts/DejaVuSans.ttf', import.meta.url)),
  bold: fileURLToPath(new URL('../../../assets/fonts/DejaVuSans-Bold.ttf', import.meta.url)),
};
const F = { regular: 'EnReglaSans', bold: 'EnReglaSans-Bold' } as const;
let glyphFont: fontkit.Font | null = null;
function hasGlyph(codePoint: number): boolean {
  glyphFont ??= fontkit.openSync(FONT_PATHS.regular);
  return glyphFont.hasGlyphForCodePoint(codePoint);
}
/** Texto listo para el PDF: sin recortes y con marcador para glifos no disponibles. */
export const pdfText = (value: string): string => sanitize(value, hasGlyph);

/**
 * Parte un texto en [lo que cabe en maxHeight con esa anchura, el resto]. Corta por palabras y,
 * si una sola palabra no cabe, por caracteres. Nunca descarta texto.
 */
export function splitToFit(doc: PDFKit.PDFDocument, text: string, width: number, maxHeight: number): [string, string] {
  if (doc.heightOfString(text, { width }) <= maxHeight) return [text, ''];
  const tokens = text.match(/\S+\s*|\s+/g) ?? [text];
  const fits = (n: number, src: string[]) => doc.heightOfString(src.slice(0, n).join(''), { width }) <= maxHeight;
  let lo = 0;
  let hi = tokens.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid, tokens)) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0) return [tokens.slice(0, lo).join('').trimEnd(), tokens.slice(lo).join('').trimStart()];
  // Ni la primera palabra cabe entera: se corta por caracteres.
  const chars = [...text];
  lo = 0;
  hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid, chars)) lo = mid;
    else hi = mid - 1;
  }
  if (lo === 0) return ['', text];
  return [chars.slice(0, lo).join(''), chars.slice(lo).join('')];
}

const COLOR = {
  text: '#1f2933',
  muted: '#616e7c',
  brand: '#0f766e',
  headerBg: '#e6f4f1',
  alertBg: '#fde8e8',
  alertText: '#9b1c1c',
  amendBg: '#fff8e1',
  partialBg: '#ffedd5',
  partialText: '#9a3412',
  border: '#cbd2d9',
};

/**
 * Nota sobre la conservación de los registros (1.8). Describe con exactitud lo que hace la
 * aplicación, sin prometer más: no hay forma de modificar ni borrar un registro desde ella, las
 * correcciones son registros nuevos con autor, fecha y motivo, y eliminar el local borra sus
 * registros pasado el plazo de conservación.
 */
export function pdfIntegrityNote(graceDays = 30): string {
  return (
    'Documento generado a partir de los registros introducidos por el establecimiento. ' +
    'La aplicación no permite modificar ni borrar registros: cada corrección se guarda como un registro nuevo, ' +
    'a continuación del original, con su autor, fecha y motivo. ' +
    `Si el establecimiento elimina el local en la aplicación, sus registros se conservan ${graceDays} días (durante los que puede restaurarlo) y después se borran definitivamente; ` +
    'su titular también puede pedir su eliminación inmediata tras marcarlo para eliminación, y entonces se eliminará en la próxima hora. ' +
    'Las filas destacadas en rojo indican valores fuera de los límites configurados por el local; en naranja, las limpiezas parciales; en amarillo, los registros corregidos y sus correcciones.'
  );
}
export const PDF_INTEGRITY_NOTE = pdfIntegrityNote(30);

/** Filas entre cesiones del event loop (cada fila cuesta ~1 ms de CPU). */
const YIELD_EVERY_ROWS = 20;
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Tope de líneas de «Tareas sin registrar» (un año con muchas tareas). */
export const MAX_MISSING_ROWS = 3000;

/** Cumplimiento de un día con tareas dadas por hechas gracias a correcciones hechas otro día (I-1). */
export interface DayNote {
  date: string;
  expected: number;
  done: number;
  /** Tareas del día cumplidas solo gracias a una corrección hecha en un día posterior. */
  correctedLater: number;
}

export interface PdfEstablishment {
  legalName: string | null;
  taxId: string | null;
  address: string | null;
  postalCode: string | null;
  city: string | null;
  province: string | null;
  sanitaryRegistry: string | null;
  sanitaryRegistryFormatOk?: boolean;
}

export interface PdfMissingItem {
  kind: 'temperatura' | 'limpieza' | 'personalizado' | 'enfriamiento';
  name: string;
  expected: number;
  done: number;
  partial?: boolean;
  frequency: string;
  /** El periodo aún no ha terminado: «pendiente», nunca «no consta». */
  pending?: boolean;
  periodEnd?: string;
}

export interface PdfSummary {
  compliancePercent: number | null;
  expected: number;
  done: number;
  alerts: number;
  alertsWithAction: number;
  /** Enfriamientos del periodo sin cerrar pasado el tiempo máximo (incluidos en `alerts`, sin acción). */
  openCoolings?: number;
  openIncidents: number;
  daysWithGaps: number;
  daysEvaluated: number;
  missingDays: { date: string; items: PdfMissingItem[] }[];
  /** 2C: registros del periodo anotados sin conexión y sus marcas. */
  offline?: OfflineSummary;
  /** H2: tareas cumplidas con un registro que llegó otro día (corrección o anotado sin conexión). */
  correctedLater?: number;
}

export interface OfflineSummary {
  total: number;
  late: number;
  inconsistent: number;
  skewed: number;
  unverified: number;
}

/** «3 (1 fuera de plazo, 1 con el reloj del dispositivo desajustado)» / «Ninguno». */
export function offlineSummaryText(o: OfflineSummary | undefined): string {
  if (!o || o.total === 0) return 'Ninguno';
  const flags = [
    o.late ? `${o.late} anotado${o.late === 1 ? '' : 's'} hace más del plazo (cuenta${o.late === 1 ? '' : 'n'} en la fecha de recepción)` : null,
    o.inconsistent ? `${o.inconsistent} con la hora del dispositivo incoherente` : null,
    o.skewed ? `${o.skewed} con el reloj del dispositivo desajustado` : null,
    o.unverified ? `${o.unverified} con la firma sin verificar` : null,
  ].filter(Boolean);
  return `${o.total}${flags.length ? ` (${flags.join(', ')})` : ''}; cada uno lleva en Notas la hora a la que se anotó y la de recepción`;
}

export interface PdfVerification {
  from: string;
  to: string;
  kind: string;
  comment: string | null;
  userName: string;
  userRole: string;
  createdAt: string;
  /** Lo que había al verificar (H-M1). */
  snapshot?: { gapTasks: number; alertsWithoutAction: number; openCoolings: number } | null;
  /** Registros o correcciones del periodo añadidos después de la verificación. */
  addedAfter?: number;
}

export interface PdfInput {
  appName: string;
  org: Organization;
  from: string;
  to: string;
  types: RecordType[];
  /** Iterador de registros por tipo (en lotes, para no cargarlo todo en memoria). */
  records: (type: RecordType) => AsyncIterable<ReportRecord[]>;
  maxRows: number;
  /** Días del periodo con `correctedLater > 0` (nota por día). */
  dayNotes?: DayNote[];
  /** Días que se conserva un local pendiente de eliminación (ORG_DELETION_GRACE_DAYS). */
  deletionGraceDays?: number;
  /** Quién descargó el informe y cuándo (portada). */
  generatedBy?: string;
  generatedAt?: string;
  establishment?: PdfEstablishment;
  summary?: PdfSummary;
  verifications?: PdfVerification[];
  /** Fecha local de hoy (la del día de hoy en «Tareas sin registrar» aún no ha terminado). */
  today?: string;
  /** Tiempo máximo de enfriamiento del local: un inicio sin cerrar más allá de él se resalta como alerta. */
  coolingMaxMinutes?: number;
}

const ROLE_LABEL: Record<string, string> = { owner: 'propietario/a', manager: 'encargado/a' };

/** «Verificado por Laura Gil (encargado/a) el 03/11/2026 a las 10:15 · semana del 27/10/2026 al 02/11/2026». */
export function verificationLine(v: PdfVerification, tz: string, period?: { from: string; to: string }): string {
  const when = formatDateTimeEs(new Date(v.createdAt), tz);
  const what = v.kind === 'week' ? 'semana' : v.kind === 'month' ? 'mes' : 'periodo';
  const covers = period ? (v.from <= period.from && v.to >= period.to ? ' (cubre todo el periodo del informe)' : ' (cubre parte del periodo del informe)') : '';
  const comment = v.comment ? ` · Comentario: «${v.comment}»` : '';
  const pl = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const snap = v.snapshot
    ? ` · en ese momento: ${pl(v.snapshot.gapTasks, 'tarea sin registrar', 'tareas sin registrar')}, ${pl(v.snapshot.alertsWithoutAction, 'alerta sin acción', 'alertas sin acción')}, ${pl(v.snapshot.openCoolings, 'enfriamiento sin cerrar', 'enfriamientos sin cerrar')}`
    : '';
  const after = v.addedAfter ? ` · registros o correcciones añadidos después de la verificación: ${v.addedAfter}` : '';
  return `Verificado por ${v.userName} (${ROLE_LABEL[v.userRole] ?? v.userRole}) el ${when} · ${what} del ${formatDateEs(v.from)} al ${formatDateEs(v.to)}${covers}${snap}${comment}${after}`;
}

/** «1 registro» / «3 registros». */
const pl = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Texto de una tarea sin registrar (sección «Tareas sin registrar»). */
export function missingText(m: PdfMissingItem): [string, string] {
  if (m.kind === 'enfriamiento') return [`Enfriamiento: ${m.name}`, 'Sin cerrar: no consta el final ni la temperatura alcanzada'];
  const kind = m.kind === 'temperatura' ? 'Temperatura' : m.kind === 'limpieza' ? 'Limpieza' : 'Registro';
  const periodic = m.frequency === 'weekly' || m.frequency === 'monthly';
  const units = m.kind === 'temperatura' ? 'controles' : 'veces';
  // H-A2: una semanal o mensual se cumple en cualquier día de su periodo; mientras no termina, «pendiente».
  if (periodic) {
    const word = m.frequency === 'weekly' ? 'esta semana' : 'este mes';
    const whole = m.frequency === 'weekly' ? 'en toda la semana' : 'en todo el mes';
    const until = m.periodEnd ? ` (hasta el ${formatDateEs(m.periodEnd)})` : '';
    if (m.pending) return [`${kind}: ${m.name}`, `Pendiente ${word}${m.partial ? ': solo hay una limpieza parcial' : ''}`];
    return [`${kind}: ${m.name}`, m.partial ? `Solo limpieza parcial ${whole}${until}` : `No consta ${whole}${until}`];
  }
  const what =
    m.kind === 'limpieza'
      ? m.partial
        ? 'Solo limpieza parcial: falta completarla'
        : 'Sin registrar'
      : m.expected > 1
        ? m.done > 0
          ? `${m.done} de ${m.expected} ${units}`
          : `Sin registrar (0 de ${m.expected} ${units})`
        : 'Sin registrar';
  // Una diaria pendiente solo puede ser de hoy: la columna del día ya dice «(hoy: el día aún no ha terminado)».
  return [`${kind}: ${m.name}`, what];
}

/** Clave de agrupación de un registro dentro de su tipo (equipo, plan o plantilla). */
function groupKeyOf(type: RecordType, r: ReportRecord): string | null {
  if (type === 'temperatura') return r.equipment_id ?? '—';
  if (type === 'limpieza') return r.cleaning_plan_id ?? '—';
  if (type === 'personalizado') return r.custom_template_id ?? '—';
  return null;
}

const num = (v: unknown) => (typeof v === 'number' ? String(v).replace('.', ',').replace('-', '−') : '');
function rangeText(min: unknown, max: unknown, unit = '°C'): string {
  const a = typeof min === 'number' ? num(min) : null;
  const b = typeof max === 'number' ? num(max) : null;
  if (a && b) return `de ${a} a ${b} ${unit}`;
  if (b) return `máx. ${b} ${unit}`;
  if (a) return `mín. ${a} ${unit}`;
  return 'sin límites configurados';
}

/** Título y subtítulo de un grupo (equipo y su rango, plan, registro personalizado). */
function groupTitle(type: RecordType, rows: ReportRecord[]): { title: string; subtitle: string } {
  const last = rows[rows.length - 1]!.data;
  if (type === 'temperatura') {
    const ranges = [...new Set(rows.map((r) => rangeText(r.data.minTemp, r.data.maxTemp)))];
    return { title: String(last.equipmentName ?? '—'), subtitle: `Rango configurado: ${ranges.join('; ')}${ranges.length > 1 ? ' (cambió durante el periodo)' : ''} · ${pl(rows.length, 'registro', 'registros')}` };
  }
  if (type === 'limpieza') {
    const items = (last.items as unknown[] | undefined)?.length ?? 0;
    const partial = rows.filter((r) => r.data.completed !== true && !r.amended_by).length;
    return { title: String(last.planName ?? '—'), subtitle: `${pl(items, 'zona', 'zonas')} · ${pl(rows.length, 'registro', 'registros')}${partial ? ` · ${pl(partial, 'parcial', 'parciales')}` : ''}` };
  }
  // Cada registro guarda el rango que tenía su plantilla: se listan todos los del periodo.
  const ranges = [...new Set(rows.map((r) => rangeText(r.data.min, r.data.max, String(r.data.unit ?? '')).trim()))];
  const kind = last.kind === 'checklist' ? 'Lista de comprobación' : last.kind === 'numeric' ? `Valor (${ranges.join('; ')}${ranges.length > 1 ? ', cambió durante el periodo' : ''})` : 'Sí / No';
  return { title: String(last.templateName ?? '—'), subtitle: `${kind} · ${pl(rows.length, 'registro', 'registros')}` };
}

/**
 * Genera el informe y lo escribe en el documento, que es un stream legible.
 * La función devuelve el documento inmediatamente; el contenido se va
 * escribiendo de forma asíncrona y `doc.end()` se llama al terminar.
 * Las páginas se guardan en memoria (`bufferPages`) para numerarlas «Página X de Y» al final; el tamaño
 * sigue acotado por el máximo de filas y el tope de bytes del llamador.
 */
export function createReportPdf(input: PdfInput, onError: (err: unknown) => void): PDFKit.PDFDocument {
  const doc = new PDFDocument({
    size: 'A4',
    layout: 'landscape',
    margins: { top: 40, bottom: 50, left: 36, right: 36 },
    info: {
      Title: pdfText(`Registros de autocontrol - ${input.org.name}`),
      Author: pdfText(input.appName),
      Creator: pdfText(input.appName),
    },
    bufferPages: true,
  });
  doc.registerFont(F.regular, FONT_PATHS.regular);
  doc.registerFont(F.bold, FONT_PATHS.bold);
  const tz = input.org.timezone;
  const genTime = input.generatedAt ? new Date(input.generatedAt).getTime() : Date.now();
  const generatedAt = formatDateTimeEs(new Date(genTime), tz);

  /** Pie de cada página: se dibuja al final, cuando ya se sabe cuántas páginas hay. */
  const footer = (page: number, total: number) => {
    const bottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    const y = doc.page.height - 32;
    // El texto nunca se recorta: con un nombre muy largo el pie ocupa dos líneas (sube lo necesario).
    const text = pdfText(`${input.org.name} · Generado el ${generatedAt}${input.generatedBy ? ` por ${input.generatedBy}` : ''} con ${input.appName}`);
    const w = doc.page.width - doc.page.margins.left - doc.page.margins.right - 110;
    doc.font(F.regular).fontSize(7.5).fillColor(COLOR.muted);
    const h = doc.heightOfString(text, { width: w });
    doc
      .text(text, doc.page.margins.left, Math.min(y, doc.page.height - 22 - h), { width: w })
      .text(`Página ${page} de ${total}`, doc.page.width - doc.page.margins.right - 110, y, { width: 110, align: 'right', lineBreak: false });
    doc.page.margins.bottom = bottom;
  };
  doc.on('pageAdded', () => {
    doc.x = doc.page.margins.left;
    doc.y = doc.page.margins.top;
  });

  const left = doc.page.margins.left;
  const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const bottomLimit = () => doc.page.height - doc.page.margins.bottom;
  const ensure = (h: number) => {
    if (doc.y + h > bottomLimit()) doc.addPage();
  };
  /** `room`: alto mínimo que debe quedar en la página (título, cabecera de tabla y una fila): que el título no quede solo. */
  const sectionTitle = (t: string, size = 12, room = 95) => {
    ensure(room);
    doc.font(F.bold).fontSize(size).fillColor(COLOR.brand).text(pdfText(t), left, doc.y, { width });
    doc.moveDown(0.3);
  };

  /** Alto que ocupa un texto con esa fuente y ancho (para reservar sitio ANTES de escribir un título). */
  const heightOf = (text: string, font: string, size: number, w = width) => {
    doc.font(font).fontSize(size);
    return doc.heightOfString(pdfText(text), { width: w });
  };
  /** Alto máximo útil de una página (para saber si un bloque cabe entero en una página nueva). */
  const pageContentHeight = () => doc.page.height - doc.page.margins.top - doc.page.margins.bottom;

  /** Pares «etiqueta: valor» en dos columnas (portada). */
  const keyValues = (rows: [string, string | null, string?][]) => {
    const labelW = 230;
    for (const [label, value, hint] of rows) {
      const v = value ?? 'No indicado';
      doc.font(F.regular).fontSize(9.5);
      const h = Math.max(doc.heightOfString(pdfText(label), { width: labelW - 8 }), doc.heightOfString(pdfText(v), { width: width - labelW })) + (hint ? 11 : 0) + 4;
      ensure(h);
      const y = doc.y;
      doc.fillColor(COLOR.muted).text(pdfText(label), left, y, { width: labelW - 8 });
      doc.font(value ? F.bold : F.regular).fillColor(value ? COLOR.text : COLOR.muted).text(pdfText(v), left + labelW, y, { width: width - labelW });
      if (hint) doc.font(F.regular).fontSize(7.5).fillColor(COLOR.muted).text(pdfText(hint), left + labelW, doc.y, { width: width - labelW });
      doc.y = Math.max(doc.y, y + h - 2);
    }
    doc.x = left;
  };

  async function render(): Promise<void> {
    doc.y = doc.page.margins.top;
    // --- Portada ---------------------------------------------------------------------------------
    doc.font(F.bold).fontSize(18).fillColor(COLOR.brand).text(pdfText('Registros de autocontrol de higiene alimentaria'), left, doc.y, { width });
    doc.moveDown(0.3);
    doc.font(F.bold).fontSize(15).fillColor(COLOR.text).text(pdfText(input.org.name), { width });
    doc
      .font(F.regular)
      .fontSize(10)
      .fillColor(COLOR.muted)
      .text(pdfText(`${BUSINESS_TYPE_LABELS[input.org.business_type as keyof typeof BUSINESS_TYPE_LABELS] ?? input.org.business_type} · ${timezoneLabel(tz)}`), { width });
    doc.moveDown(0.6);
    const e = input.establishment;
    const address = e ? fullAddress(e) : '';
    keyValues([
      ['Nombre comercial', input.org.name],
      ['Razón social', e?.legalName ?? null],
      ['NIF / CIF', e?.taxId ?? null],
      ['Dirección', address || null],
      [
        'Nº de Registro Sanitario (RGSEAA) o autorización sanitaria',
        e?.sanitaryRegistry ?? null,
        e?.sanitaryRegistry && e.sanitaryRegistryFormatOk === false ? 'No sigue el formato habitual del RGSEAA (NN.NNNNN/XX): puede ser una autorización autonómica.' : undefined,
      ],
      ['Periodo', `Del ${formatDateEs(input.from)} al ${formatDateEs(input.to)}`],
      ['Tipos incluidos', input.types.map((t) => RECORD_TYPE_LABELS[t]).join(', ')],
      ['Generado', `El ${generatedAt}${input.generatedBy ? ` por ${input.generatedBy}` : ''}, con ${input.appName}`],
    ]);
    doc.moveDown(0.6);

    // --- Resumen del periodo -----------------------------------------------------------------------
    const sm = input.summary;
    if (sm) {
      sectionTitle('Resumen del periodo');
      doc.font(F.regular).fontSize(8).fillColor(COLOR.muted).text(pdfText('Sobre todos los registros del periodo (aunque el informe incluya solo algunos tipos). El cumplimiento se calcula igual que en la aplicación, con la configuración vigente cada día.'), left, doc.y, { width });
      doc.moveDown(0.3);
      const pct = sm.compliancePercent == null ? 'Sin tareas previstas en el periodo' : `${sm.compliancePercent} % (${sm.done} de ${pl(sm.expected, 'tarea prevista', 'tareas previstas')})`;
      const withoutAction = sm.alerts - sm.alertsWithAction;
      keyValues([
        ['Cumplimiento de las tareas previstas', pct],
        [
          'Alertas (fuera de límite, rechazos o indicios)',
          sm.alerts === 0
            ? 'Ninguna'
            : withoutAction === 0
              ? `${sm.alerts}, ${sm.alerts === 1 ? 'con acción correctora' : 'todas con acción correctora'}`
              : `${sm.alerts}: ${sm.alertsWithAction} con acción correctora y ${withoutAction} sin acción indicada`,
        ],
        ['Enfriamientos sin cerrar (pasado el tiempo máximo)', String(sm.openCoolings ?? 0)],
        ['Incidencias del periodo que siguen abiertas', String(sm.openIncidents)],
        ['Registros anotados sin conexión (enviados después desde el dispositivo)', offlineSummaryText(sm.offline)],
        [
          'Días con tareas sin registrar',
          sm.daysWithGaps === 0 ? `Ninguno (de ${pl(sm.daysEvaluated, 'día evaluado', 'días evaluados')})` : `${sm.daysWithGaps} de ${pl(sm.daysEvaluated, 'día evaluado', 'días evaluados')} (detalle en «Tareas sin registrar», al final)`,
        ],
        [
          'Tareas cumplidas con un registro que llegó otro día (corrección o anotado sin conexión)',
          sm.correctedLater ? `${sm.correctedLater} (detalle por día en «Cumplimiento completado con registros posteriores»)` : 'Ninguna',
        ],
      ]);
      doc.moveDown(0.4);
    }
    // --- Verificación del responsable --------------------------------------------------------------
    if (input.verifications) {
      // El título no queda solo: se reserva sitio para él y para la primera línea (que con datos largos ocupa varias).
      const firstLine = input.verifications.length === 0 ? 'Ningún responsable ha marcado como revisado este periodo en la aplicación. Puede firmarse a mano en el espacio del final.' : `• ${verificationLine(input.verifications[0]!, tz, { from: input.from, to: input.to })}`;
      sectionTitle('Verificación del responsable', 11, 24 + Math.min(heightOf(firstLine, F.regular, 9), pageContentHeight() - 60));
      if (input.verifications.length === 0) {
        doc.font(F.regular).fontSize(9).fillColor(COLOR.muted).text(pdfText('Ningún responsable ha marcado como revisado este periodo en la aplicación. Puede firmarse a mano en el espacio del final.'), left, doc.y, { width });
      } else {
        for (const v of input.verifications) {
          ensure(14);
          doc.font(F.regular).fontSize(9).fillColor(COLOR.text).text(pdfText(`• ${verificationLine(v, tz, { from: input.from, to: input.to })}`), left, doc.y, { width });
        }
      }
      doc.moveDown(0.6);
    }
    ensure(40);
    doc.font(F.regular).fontSize(8).fillColor(COLOR.muted).text(pdfText(pdfIntegrityNote(input.deletionGraceDays ?? 30)), left, doc.y, { width });
    doc.moveDown(0.8);

    // I-1: días cuyo cumplimiento mejoró por correcciones hechas en un día posterior.
    const notesWithLate = (input.dayNotes ?? []).filter((d) => d.correctedLater > 0);
    if (notesWithLate.length > 0) {
      const lateIntro =
        'En estos días, alguna tarea prevista figura como cumplida gracias a un registro que llegó en un día POSTERIOR al del hecho: una corrección (enmienda) o un registro anotado sin conexión y recibido después. Cada uno figura en las tablas con su fecha real de registro o de recepción (en las correcciones, también autor y motivo).';
      sectionTitle('Cumplimiento completado con registros posteriores', 11, 24 + heightOf(lateIntro, F.regular, 8) + 26);
      doc.font(F.regular).fontSize(8).fillColor(COLOR.muted).text(pdfText(lateIntro), left, doc.y, { width });
      doc.moveDown(0.2);
      for (const d of notesWithLate) {
        ensure(14);
        const pct = d.expected > 0 ? ` (cumplimiento del día: ${d.done} de ${d.expected})` : '';
        doc
          .font(F.regular)
          .fontSize(8.5)
          .fillColor(COLOR.text)
          .text(pdfText(`${formatDateEs(d.date)}: ${d.correctedLater === 1 ? '1 tarea cumplida con una corrección o un registro anotado sin conexión recibido' : `${d.correctedLater} tareas cumplidas con una corrección o un registro anotado sin conexión recibido`} en un día posterior${pct}.`), left, doc.y, { width });
      }
      doc.moveDown(0.8);
    }

    // La portada (datos, resumen y verificación) va sola en la primera página; las tablas, después.
    if (input.summary && input.types.length > 0) doc.addPage();

    // --- Tablas ---------------------------------------------------------------------------------------
    const PAD = 3;
    type RowStyle = { alert: boolean; amendment: boolean; partial: boolean };
    let totalRows = 0;
    let truncated = false;

    /** Tabla con cabecera repetida en cada página y filas que nunca se recortan. */
    function table(cols: { header: string; weight: number }[], continuation: () => string | null) {
      const totalWeight = cols.reduce((a, c) => a + c.weight, 0);
      const widths = cols.map((c) => (c.weight / totalWeight) * width);
      const drawHeader = () => {
        const cont = continuation();
        if (cont) doc.font(F.bold).fontSize(8.5).fillColor(COLOR.muted).text(pdfText(cont), left, doc.y, { width });
        doc.font(F.bold).fontSize(8);
        const h = Math.max(...cols.map((c, i) => doc.heightOfString(pdfText(c.header), { width: widths[i]! - 6 }))) + 6;
        const y = doc.y;
        doc.rect(left, y, width, h).fill(COLOR.headerBg);
        let x = left;
        cols.forEach((c, i) => {
          doc.fillColor(COLOR.text).text(pdfText(c.header), x + 3, y + 3, { width: widths[i]! - 6 });
          x += widths[i]!;
        });
        doc.y = y + h;
      };
      const fontFor = (i: number, n: number, o: RowStyle) => (o.amendment && i === n - 1 ? F.regular : (o.alert && i < 3) || (o.partial && i === 2) ? F.bold : F.regular);
      const cellHeight = (c: string, i: number, n: number, o: RowStyle) => {
        doc.font(fontFor(i, n, o)).fontSize(8);
        return doc.heightOfString(c, { width: widths[i]! - 2 * PAD });
      };
      /**
       * Dibuja una fila completa. Si no cabe en lo que queda de página, las celdas se parten y
       * continúan en la siguiente (tras repetir la cabecera): ningún texto se recorta ni se solapa.
       */
      const drawRow = (cells: string[], o: RowStyle) => {
        let remaining = cells;
        let fresh = false;
        for (let guard = 0; guard < 10_000; guard++) {
          const n = remaining.length;
          const needed = Math.max(...remaining.map((c, i) => cellHeight(c, i, n, o))) + 2 * PAD;
          const space = bottomLimit() - doc.y;
          let parts: string[];
          let rest: string[] | null = null;
          let h: number;
          if (needed <= space) {
            parts = remaining;
            h = needed;
          } else if (!fresh && (space < 40 || needed <= doc.page.height - doc.page.margins.top - doc.page.margins.bottom - 60)) {
            // Cabe entera en una página nueva: se pasa de página en vez de partirla.
            doc.addPage();
            drawHeader();
            fresh = true;
            continue;
          } else {
            const split = remaining.map((c, i) => {
              doc.font(fontFor(i, n, o)).fontSize(8);
              return splitToFit(doc, c, widths[i]! - 2 * PAD, space - 2 * PAD);
            });
            parts = split.map((x) => x[0]);
            rest = split.map((x) => x[1]);
            h = space;
          }
          const y = doc.y;
          if (o.alert) doc.rect(left, y, width, h).fill(COLOR.alertBg);
          else if (o.partial) doc.rect(left, y, width, h).fill(COLOR.partialBg);
          else if (o.amendment) doc.rect(left, y, width, h).fill(COLOR.amendBg);
          let x = left;
          parts.forEach((c, i) => {
            doc
              .font(fontFor(i, n, o))
              .fontSize(8)
              .fillColor(o.alert ? COLOR.alertText : o.partial && i === 2 ? COLOR.partialText : o.amendment && i === n - 1 ? COLOR.muted : COLOR.text)
              .text(c, x + PAD, y + PAD, { width: widths[i]! - 2 * PAD });
            x += widths[i]!;
          });
          doc
            .moveTo(left, y + h)
            .lineTo(left + width, y + h)
            .lineWidth(0.4)
            .strokeColor(COLOR.border)
            .stroke();
          doc.y = y + h;
          if (!rest || rest.every((c) => c === '')) return;
          remaining = rest;
          doc.addPage();
          drawHeader();
          fresh = true;
        }
      };
      /** Alto de la cabecera (sin la línea de «continuación»). */
      const headerHeight = () => {
        doc.font(F.bold).fontSize(8);
        return Math.max(...cols.map((c, i) => doc.heightOfString(pdfText(c.header), { width: widths[i]! - 6 }))) + 6;
      };
      /**
       * Lo que hay que reservar para que una cabecera NO quede sola al pie de página: la cabecera más la primera
       * fila entera (si cabe en una página) o, si es tan alta que se partiría, un trozo mínimo de ella.
       */
      const headerPlusFirstRow = (cells: string[], o: RowStyle) => {
        const n = cells.length;
        const rowH = Math.max(...cells.map((c, i) => cellHeight(c, i, n, o))) + 2 * PAD;
        return headerHeight() + (rowH <= pageContentHeight() - 60 ? rowH : 60);
      };
      return { drawHeader, drawRow, headerPlusFirstRow };
    }

    /** Estilo de la fila de un registro (alerta, corrección, limpieza parcial, enfriamiento sin cerrar). */
    const styleOf = (type: RecordType, r: ReportRecord): RowStyle => {
      // H-A3: un enfriamiento sin cerrar pasado su tiempo máximo se resalta como una alerta.
      const unclosed =
        type === 'enfriamiento' &&
        r.data.phase === 'inicio' &&
        r.amends_record_id == null &&
        !r.closed_by &&
        input.coolingMaxMinutes != null &&
        genTime - r.effective_at.getTime() >= input.coolingMaxMinutes * 60_000;
      return { alert: r.alert || unclosed, amendment: r.amends_record_id != null || r.amended_by != null, partial: type === 'limpieza' && r.data.completed !== true };
    };

    for (const type of input.types) {
      if (truncated) break;
      const cols = COLUMNS[type];

      // Registros del tipo (ya acotados a maxRows por el llamador) y, si procede, agrupados por
      // equipo, plan o registro personalizado; cada corrección va en el grupo de su original.
      const all: ReportRecord[] = [];
      for await (const batch of input.records(type)) all.push(...batch);
      const groups = new Map<string, ReportRecord[]>();
      const groupOfId = new Map<string, string>();
      for (const r of all) {
        const own = groupKeyOf(type, r);
        const key = own === null ? '' : (r.amends_record_id && groupOfId.get(r.amends_record_id)) || own;
        groupOfId.set(r.id, key);
        const list = groups.get(key);
        if (list) list.push(r);
        else groups.set(key, [r]);
      }
      const ordered = [...groups.entries()].map(([key, rows]) => ({ key, rows, ...(key === '' ? { title: '', subtitle: '' } : groupTitle(type, rows)) }));
      ordered.sort((a, b) => a.title.localeCompare(b.title, 'es'));

      /**
       * Lo que hay que reservar para abrir un grupo: su título y subtítulo (que con nombres largos ocupan varias
       * líneas), la cabecera de la tabla y la primera fila. Así ni el título del grupo, ni el de la sección, ni la
       * cabecera quedan solos al pie de página (el alto real se mide, no se supone).
       */
      const openingHeight = (g: (typeof ordered)[number]) => {
        const head = g.key !== '' ? heightOf(g.title, F.bold, 10) + heightOf(g.subtitle, F.regular, 8) + 4 : 0;
        const first = g.rows[0]!;
        const cells = formatRow(type, first, tz).map((c) => pdfText(c || '—'));
        return head + table(cols, () => null).headerPlusFirstRow(cells, styleOf(type, first));
      };
      // El título de la sección va junto al primer grupo (no se queda solo al pie de página).
      sectionTitle(RECORD_TYPE_LABELS[type], 12, 24 + (ordered[0] ? Math.min(openingHeight(ordered[0]), pageContentHeight() - 40) : 30));

      let count = 0;
      for (const g of ordered) {
        if (truncated) break;
        ensure(Math.min(openingHeight(g), pageContentHeight() - 10));
        if (g.key !== '') {
          doc.font(F.bold).fontSize(10).fillColor(COLOR.text).text(pdfText(g.title), left, doc.y, { width });
          doc.font(F.regular).fontSize(8).fillColor(COLOR.muted).text(pdfText(g.subtitle), left, doc.y, { width });
          doc.moveDown(0.2);
        }
        const t = table(cols, () => (g.key !== '' ? `${RECORD_TYPE_LABELS[type]} · ${g.title} (continuación)` : `${RECORD_TYPE_LABELS[type]} (continuación)`));
        // La primera cabecera va sin la línea de «continuación» (que sí llevan las de páginas siguientes).
        table(cols, () => null).drawHeader();
        for (const r of g.rows) {
          if (totalRows >= input.maxRows) {
            truncated = true;
            break;
          }
          // Cede el event loop cada pocas filas: el resto de peticiones (y /healthz) siguen respondiendo.
          if (totalRows % YIELD_EVERY_ROWS === 0) {
            await yieldToEventLoop();
            if (doc.destroyed) return; // descarga cancelada: se deja de trabajar
          }
          const cells = formatRow(type, r, tz).map((c) => pdfText(c || '—'));
          t.drawRow(cells, styleOf(type, r));
          count += 1;
          totalRows += 1;
        }
        doc.moveDown(0.6);
      }
      doc.x = left;
      if (count === 0) {
        doc.font(F.regular).fontSize(9).fillColor(COLOR.muted).text('Sin registros en el periodo.', left, doc.y + 4, { width });
      } else {
        doc.font(F.regular).fontSize(8).fillColor(COLOR.muted).text(`${pl(count, 'registro', 'registros')}.`, left, doc.y, { width });
      }
      doc.moveDown(1.2);
      if (truncated) {
        doc
          .font(F.bold)
          .fontSize(9)
          .fillColor(COLOR.alertText)
          .text(pdfText(`Informe truncado: se ha alcanzado el máximo de ${input.maxRows} filas. Reduce el periodo o los tipos seleccionados.`), left, doc.y, { width });
      }
    }

    // --- Tareas sin registrar ----------------------------------------------------------------------
    if (sm) {
      const gapsIntro =
        'Días y tareas exigibles según la configuración vigente ese día (equipos con controles diarios, planes de limpieza y registros personalizados con frecuencia) de los que no consta el registro, o consta incompleto. Una limpieza parcial no cuenta como hecha. El día de alta, reactivación o desactivación de un equipo, plan o registro no es exigible.';
      const gapCols = [
        { header: 'Día', weight: 1 },
        { header: 'Tarea', weight: 2.6 },
        { header: 'Qué falta', weight: 2.4 },
      ];
      // Título + explicación + cabecera + primera fila juntos (mismas reglas que las tablas de registros).
      let gapsRoom = 24 + heightOf(gapsIntro, F.regular, 8) + 20;
      const firstGap = sm.missingDays[0]?.items[0];
      if (firstGap) {
        const [task, what] = missingText(firstGap);
        gapsRoom += table(gapCols, () => null).headerPlusFirstRow([pdfText(formatDateEs(sm.missingDays[0]!.date)), pdfText(task), pdfText(what)], { alert: false, amendment: false, partial: firstGap.partial === true });
      } else gapsRoom += 24;
      sectionTitle('Tareas sin registrar', 12, Math.min(gapsRoom, pageContentHeight() - 10));
      doc.font(F.regular).fontSize(8).fillColor(COLOR.muted).text(pdfText(gapsIntro), left, doc.y, { width });
      doc.moveDown(0.3);
      if (sm.missingDays.length === 0) {
        doc.font(F.regular).fontSize(9).fillColor(COLOR.text).text('No falta ninguna tarea exigible en el periodo.', left, doc.y, { width });
      } else {
        const t = table(gapCols, () => 'Tareas sin registrar (continuación)');
        table(gapCols, () => null).drawHeader();
        let n = 0;
        const totalItems = sm.missingDays.reduce((a, d) => a + d.items.length, 0);
        outer: for (const d of sm.missingDays) {
          for (const m of d.items) {
            if (n >= MAX_MISSING_ROWS) break outer;
            if (n % YIELD_EVERY_ROWS === 0) {
              await yieldToEventLoop();
              if (doc.destroyed) return;
            }
            const [task, what] = missingText(m);
            const day = `${formatDateEs(d.date)}${d.date === input.today ? ' (hoy: el día aún no ha terminado)' : ''}`;
            t.drawRow([pdfText(day), pdfText(task), pdfText(what)], { alert: false, amendment: false, partial: m.partial === true });
            n += 1;
          }
        }
        if (totalItems > n) {
          doc.font(F.bold).fontSize(9).fillColor(COLOR.alertText).text(pdfText(`${totalItems - n === 1 ? 'Y 1 tarea más sin registrar: consúltala' : `Y ${totalItems - n} tareas más sin registrar: consúltalas`} en Informes, en la aplicación, o acota el periodo.`), left, doc.y + 4, { width });
        }
      }
      doc.moveDown(1.2);
    }

    // --- Firma del responsable -----------------------------------------------------------------------
    if (sm) {
      if (doc.y + 150 > bottomLimit()) doc.addPage();
      sectionTitle('Revisión y firma del responsable');
      doc.font(F.regular).fontSize(8.5).fillColor(COLOR.muted).text(pdfText('Espacio para que el responsable del autocontrol firme a mano la revisión de estos registros.'), left, doc.y, { width });
      doc.moveDown(0.6);
      const y0 = doc.y;
      const boxH = 110;
      doc.rect(left, y0, width, boxH).lineWidth(0.8).strokeColor(COLOR.border).stroke();
      const col = width / 2;
      const line = (label: string, x: number, y: number, w: number) => {
        doc.font(F.regular).fontSize(9).fillColor(COLOR.text).text(pdfText(label), x, y, { width: 90, lineBreak: false });
        doc
          .moveTo(x + 90, y + 11)
          .lineTo(x + w - 16, y + 11)
          .lineWidth(0.5)
          .strokeColor(COLOR.muted)
          .stroke();
      };
      line('Nombre:', left + 12, y0 + 14, col);
      line('Cargo:', left + 12, y0 + 44, col);
      line('Fecha:', left + 12, y0 + 74, col);
      doc.font(F.regular).fontSize(9).fillColor(COLOR.text).text('Firma:', left + col + 12, y0 + 14, { width: 90, lineBreak: false });
      doc.y = y0 + boxH + 10;
      doc.x = left;
    }

    // --- «Página X de Y» en todas las páginas ----------------------------------------------------------
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      footer(i - range.start + 1, range.count);
    }
    doc.end();
  }

  render().catch((err: unknown) => {
    onError(err);
    doc.destroy(err instanceof Error ? err : new Error('Error generando el PDF'));
  });
  return doc;
}
