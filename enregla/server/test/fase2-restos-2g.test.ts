import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql } from 'kysely';
import { closeTestApp, createStaff, createTestApp, firstEquipment, json, resetDb, setupOwner, testConfig, FIXED_NOW, FIXED_TODAY, type TestCtx } from './helpers.js';
import { addMonths, monthsOverdueText } from '../src/lib/dates.js';
import { computeToday, computeCompliance } from '../src/modules/tasks/service.js';

let ctx: TestCtx;
beforeAll(async () => {
  ctx = await createTestApp({ now: () => FIXED_NOW });
});
afterAll(async () => closeTestApp(ctx));
beforeEach(async () => resetDb(ctx));

const hasPdftotext = (() => {
  try {
    execFileSync('pdftotext', ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/** Texto de cada página del PDF (con la maquetación), sin el pie. */
function pdfPages(buf: Buffer): string[][] {
  const dir = mkdtempSync(path.join(tmpdir(), 'enregla-pdf-'));
  try {
    writeFileSync(path.join(dir, 'r.pdf'), buf);
    const text = execFileSync('pdftotext', ['-layout', path.join(dir, 'r.pdf'), '-'], { encoding: 'utf8' });
    return text
      .split('\f')
      .filter((p) => p.trim())
      .map((p) =>
        p
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !/Generado el .* con |Página \d+ de \d+/.test(l)),
      );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('addMonths: meses civiles sin desbordar a fin de mes', () => {
  it('31 de enero + 1 mes = 28 de febrero (29 en bisiesto), no el 3 de marzo', () => {
    expect(addMonths(new Date('2026-01-31T10:00:00Z'), 1).toISOString()).toBe('2026-02-28T10:00:00.000Z');
    expect(addMonths(new Date('2028-01-31T10:00:00Z'), 1).toISOString()).toBe('2028-02-29T10:00:00.000Z');
    expect(addMonths(new Date('2026-03-31T23:30:00Z'), -1).toISOString()).toBe('2026-02-28T23:30:00.000Z');
    expect(addMonths(new Date('2026-05-31T00:00:00Z'), -3).toISOString()).toBe('2026-02-28T00:00:00.000Z');
  });
  it('cruza el año en los dos sentidos y conserva el día cuando existe', () => {
    expect(addMonths(new Date('2026-11-30T08:00:00Z'), 3).toISOString()).toBe('2027-02-28T08:00:00.000Z');
    expect(addMonths(new Date('2026-01-15T08:00:00Z'), -2).toISOString()).toBe('2025-11-15T08:00:00.000Z');
    expect(addMonths(new Date('2026-12-31T08:00:00Z'), 12).toISOString()).toBe('2027-12-31T08:00:00.000Z');
    expect(addMonths(new Date('2026-07-10T08:00:00Z'), 0).toISOString()).toBe('2026-07-10T08:00:00.000Z');
  });
  it('los avisos «cada N meses» usan singular y plural correctos', () => {
    expect(monthsOverdueText('Termómetros', 1, false)).toBe('Termómetros: no consta ningún registro desde hace más de 1 mes');
    expect(monthsOverdueText('Termómetros', 3, true)).toBe('Termómetros: han pasado más de 3 meses desde el último registro');
  });
});

describe('aviso «cada N meses» de un registro personalizado, a fin de mes', () => {
  it('con «cada 1 mes» y hoy 31 de marzo, un registro del 2 de marzo (29 días) NO ha vencido y uno del 27 de febrero sí', async () => {
    const { org } = await setupOwner(ctx);
    const now = new Date('2026-03-31T10:00:00Z');
    const tpl = await sql<{ id: string }>`
      INSERT INTO custom_record_templates (organization_id, name, kind, frequency, times_per_day, reminder_months, created_at)
      VALUES (${org.id}, 'Verificación de termómetros', 'yesno', 'on_demand', 1, 1, '2026-01-01T00:00:00Z') RETURNING id`.execute(ctx.deps.db).catch(() => null);
    // Si el esquema de plantillas cambia, esta prueba debe fallar a la vista, no pasar en silencio.
    expect(tpl, 'insert de la plantilla').not.toBeNull();
    const st = await createStaff(ctx, org.id, 'Ana');
    const put = async (iso: string) => {
      await sql`
        INSERT INTO records (organization_id, type, data, staff_id, staff_name, custom_template_id, alert, created_at, effective_at)
        VALUES (${org.id}, 'personalizado', ${JSON.stringify({ templateId: tpl!.rows[0]!.id, templateName: 'Verificación de termómetros', kind: 'yesno', answer: true })}::jsonb, ${st.id}, 'Ana', ${tpl!.rows[0]!.id}, false, ${iso}::timestamptz, ${iso}::timestamptz)`.execute(ctx.deps.db);
    };
    const fresh = await ctx.deps.db.selectFrom('organizations').selectAll().where('id', '=', org.id).executeTakeFirstOrThrow();
    await put('2026-03-02T09:00:00Z');
    expect((await computeToday(ctx.deps.db, fresh, now)).alerts.some((a) => a.kind === 'registro_personalizado_vencido')).toBe(false);
    // (el último registro vigente es el más reciente: se comprueba con una plantilla nueva y solo el del 27)
    await sql`UPDATE custom_record_templates SET reminder_months = NULL WHERE id = ${tpl!.rows[0]!.id}`.execute(ctx.deps.db);
    const tpl2 = await sql<{ id: string }>`
      INSERT INTO custom_record_templates (organization_id, name, kind, frequency, times_per_day, reminder_months, created_at)
      VALUES (${org.id}, 'Verificación de termómetros', 'yesno', 'on_demand', 1, 1, '2026-01-01T00:00:00Z') RETURNING id`.execute(ctx.deps.db);
    tpl!.rows[0]!.id = tpl2.rows[0]!.id;
    await put('2026-02-27T09:00:00Z');
    const alerts = (await computeToday(ctx.deps.db, fresh, now)).alerts.filter((a) => a.kind === 'registro_personalizado_vencido');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.message).toBe('Verificación de termómetros: han pasado más de 1 mes desde el último registro');
  });
});

describe('PDF: nada de títulos ni cabeceras solos al pie de página', () => {
  it.skipIf(!hasPdftotext)('con nombres largos y distinto número de filas, ninguna página termina en un título o una cabecera', async () => {
    const pdfApp = await createTestApp({ now: () => FIXED_NOW, config: { rateLimits: { ...testConfig().rateLimits, reportPdf: { limit: 1000, windowSeconds: 600 } } } });
    await resetDb(pdfApp);
    const { client, base, org } = await setupOwner(pdfApp);
    const st = await createStaff(pdfApp, org.id, 'Ana');
    const cam = await firstEquipment(pdfApp, org.id, 'camara');
    const other = await pdfApp.deps.db.selectFrom('equipment').selectAll().where('organization_id', '=', org.id).where('id', '<>', cam.id).orderBy('created_at').executeTakeFirstOrThrow();
    const longA = 'Cámara frigorífica de carnes, pescados y mariscos del obrador central con un nombre muy largo '.repeat(2).trim();
    const longB = 'Mesa caliente del pase de la cocina de banquetes y eventos especiales de fin de semana '.repeat(2).trim();
    const seed = async (eqId: string, name: string, n: number, offset: number) =>
      sql`
        INSERT INTO records (organization_id, type, data, staff_id, staff_name, equipment_id, alert, created_at, effective_at)
        SELECT ${org.id}, 'temperatura',
          jsonb_build_object('equipmentId', ${eqId}::text, 'equipmentName', ${name}::text, 'value', (g % 9)::float, 'minTemp', null, 'maxTemp', 4, 'outOfRange', g % 9 > 4,
            'correctiveAction', CASE WHEN g % 9 > 4 THEN 'Se revisa la puerta, se traslada el género a otra cámara y se avisa al servicio técnico para que lo repare' END),
          ${st.id}, 'Ana', ${eqId}, g % 9 > 4, ${FIXED_NOW.toISOString()}::timestamptz - ((g + ${offset}) || ' minutes')::interval, ${FIXED_NOW.toISOString()}::timestamptz - ((g + ${offset}) || ' minutes')::interval
        FROM generate_series(1, ${n}) g`.execute(pdfApp.deps.db);
    const orphan = (lines: string[]) => {
      const last = lines[lines.length - 1] ?? '';
      return /Fecha y hora/.test(last) || /Rango configurado/.test(last) || /^(Temperaturas|Resumen del periodo|Tareas sin registrar|Verificación del responsable)\b/.test(last) || last === longA || last === longB || /continuación\)$/.test(last);
    };
    let pagesChecked = 0;
    // Distinto número de filas del primer grupo: el salto de página cae en sitios distintos.
    await seed(other.id, longB, 9, 600);
    await seed(cam.id, longA, 13, 0);
    for (let n = 14; n <= 40; n += 1) {
      // Los registros no se pueden borrar: cada vuelta añade una fila más al primer grupo.
      await sql`
        INSERT INTO records (organization_id, type, data, staff_id, staff_name, equipment_id, alert, created_at, effective_at)
        VALUES (${org.id}, 'temperatura', ${JSON.stringify({ equipmentId: cam.id, equipmentName: longA, value: 3, minTemp: null, maxTemp: 4, outOfRange: false })}::jsonb, ${st.id}, 'Ana', ${cam.id}, false,
          ${FIXED_NOW.toISOString()}::timestamptz - (${n * 7} || ' minutes')::interval, ${FIXED_NOW.toISOString()}::timestamptz - (${n * 7} || ' minutes')::interval)`.execute(pdfApp.deps.db);
      const res = await client.get(`${base}/reports/pdf?from=2026-11-09&to=${FIXED_TODAY}&types=temperatura`);
      expect(res.statusCode).toBe(200);
      const pages = pdfPages(res.rawPayload);
      pages.forEach((lines, i) => {
        pagesChecked += 1;
        expect(orphan(lines), `n=${n}, página ${i + 1} termina en «${lines[lines.length - 1]}»`).toBe(false);
      });
    }
    expect(pagesChecked).toBeGreaterThan(60);
    await closeTestApp(pdfApp);
  }, 120_000);
});

describe('una corrección hecha a tiempo no es «cumplida mediante corrección posterior»', () => {
  async function amend(orgId: string, recordId: string, createdIso: string, patch: Record<string, unknown>) {
    const orig = await ctx.deps.db.selectFrom('records').selectAll().where('id', '=', recordId).executeTakeFirstOrThrow();
    await sql`
      INSERT INTO records (organization_id, type, data, staff_id, staff_name, equipment_id, cleaning_plan_id, alert, created_at, effective_at, amends_record_id, amendment_reason, user_id, user_name)
      VALUES (${orgId}, ${orig.type}, ${JSON.stringify({ ...(orig.data as object), ...patch })}::jsonb, ${orig.staff_id}, ${orig.staff_name}, ${orig.equipment_id}, ${orig.cleaning_plan_id}, ${orig.alert}, ${createdIso}::timestamptz, ${orig.effective_at.toISOString()}::timestamptz, ${orig.id}, 'Corrección de prueba', null, null)`.execute(ctx.deps.db).catch(async () => {
      // Sin usuario: se usa el firmante del personal (el esquema exige firmante).
      await sql`
        INSERT INTO records (organization_id, type, data, staff_id, staff_name, equipment_id, cleaning_plan_id, alert, created_at, effective_at, amends_record_id, amendment_reason)
        VALUES (${orgId}, ${orig.type}, ${JSON.stringify({ ...(orig.data as object), ...patch })}::jsonb, ${orig.staff_id}, ${orig.staff_name}, ${orig.equipment_id}, ${orig.cleaning_plan_id}, ${orig.alert}, ${createdIso}::timestamptz, ${orig.effective_at.toISOString()}::timestamptz, ${orig.id}, 'Corrección de prueba')`.execute(ctx.deps.db);
    });
  }

  it('temperatura: corregir al día siguiente una lectura que ya cumplía NO cuenta como cumplida con un registro posterior', async () => {
    const { org } = await setupOwner(ctx);
    const st = await createStaff(ctx, org.id, 'Ana');
    const cam = await firstEquipment(ctx, org.id, 'camara');
    await sql`UPDATE equipment SET checks_per_day = 1 WHERE organization_id = ${org.id}`.execute(ctx.deps.db);
    await sql`UPDATE equipment SET active = (id = ${cam.id}) WHERE organization_id = ${org.id}`.execute(ctx.deps.db);
    await sql`UPDATE organizations SET created_at = '2026-10-01T00:00:00Z' WHERE id = ${org.id}`.execute(ctx.deps.db);
    await sql`UPDATE equipment SET created_at = '2026-10-01T00:00:00Z' WHERE organization_id = ${org.id}`.execute(ctx.deps.db);
    await sql`UPDATE equipment_config_history SET valid_from = '2026-10-01T00:00:00Z' WHERE equipment_id IN (SELECT id FROM equipment WHERE organization_id = ${org.id})`.execute(ctx.deps.db).catch(() => undefined);
    const d = '2026-11-03';
    const orig = await sql<{ id: string }>`
      INSERT INTO records (organization_id, type, data, staff_id, staff_name, equipment_id, alert, created_at, effective_at)
      VALUES (${org.id}, 'temperatura', ${JSON.stringify({ equipmentId: cam.id, equipmentName: cam.name, value: 3, minTemp: null, maxTemp: 4, outOfRange: false })}::jsonb, ${st.id}, 'Ana', ${cam.id}, false, ${d + 'T09:00:00Z'}::timestamptz, ${d + 'T09:00:00Z'}::timestamptz)
      RETURNING id`.execute(ctx.deps.db);
    await amend(org.id, orig.rows[0]!.id, '2026-11-04T09:00:00Z', { value: 3.5 });
    const fresh = await ctx.deps.db.selectFrom('organizations').selectAll().where('id', '=', org.id).executeTakeFirstOrThrow();
    const c = await computeCompliance(ctx.deps.db, fresh, d, d, FIXED_NOW);
    expect(c.days[0]).toMatchObject({ date: d, done: 1, correctedLater: 0 });
    expect(c.overall.correctedLater ?? 0).toBe(0);
  });

  it('limpieza: una parcial completada al día siguiente SÍ cuenta; una completa corregida al día siguiente NO', async () => {
    const { org } = await setupOwner(ctx);
    const st = await createStaff(ctx, org.id, 'Ana');
    const plan = await ctx.deps.db.selectFrom('cleaning_plans').selectAll().where('organization_id', '=', org.id).where('frequency', '=', 'daily').orderBy('created_at').executeTakeFirstOrThrow();
    await sql`UPDATE cleaning_plans SET active = (id = ${plan.id}) WHERE organization_id = ${org.id}`.execute(ctx.deps.db);
    await sql`UPDATE equipment SET active = false WHERE organization_id = ${org.id}`.execute(ctx.deps.db);
    await sql`UPDATE organizations SET created_at = '2026-10-01T00:00:00Z' WHERE id = ${org.id}`.execute(ctx.deps.db);
    await sql`UPDATE cleaning_plans SET created_at = '2026-10-01T00:00:00Z' WHERE organization_id = ${org.id}`.execute(ctx.deps.db);
    await sql`UPDATE cleaning_plan_config_history SET valid_from = '2026-10-01T00:00:00Z' WHERE cleaning_plan_id = ${plan.id}`.execute(ctx.deps.db).catch(() => undefined);
    const insertClean = async (day: string, completed: boolean) =>
      (
        await sql<{ id: string }>`
          INSERT INTO records (organization_id, type, data, staff_id, staff_name, cleaning_plan_id, alert, created_at, effective_at)
          VALUES (${org.id}, 'limpieza', ${JSON.stringify({ planId: plan.id, planName: plan.name, completed, items: [{ name: 'Suelos', done: completed }] })}::jsonb, ${st.id}, 'Ana', ${plan.id}, false, ${day + 'T20:00:00Z'}::timestamptz, ${day + 'T20:00:00Z'}::timestamptz)
          RETURNING id`.execute(ctx.deps.db)
      ).rows[0]!.id;
    const partialId = await insertClean('2026-11-03', false);
    await amend(org.id, partialId, '2026-11-04T08:00:00Z', { completed: true, items: [{ name: 'Suelos', done: true }] });
    const doneId = await insertClean('2026-11-05', true);
    await amend(org.id, doneId, '2026-11-06T08:00:00Z', { items: [{ name: 'Suelos', done: true }], notes: 'matiz' });
    const fresh = await ctx.deps.db.selectFrom('organizations').selectAll().where('id', '=', org.id).executeTakeFirstOrThrow();
    const c = await computeCompliance(ctx.deps.db, fresh, '2026-11-03', '2026-11-05', FIXED_NOW);
    const byDay = Object.fromEntries(c.days.map((x) => [x.date, x]));
    expect(byDay['2026-11-03']).toMatchObject({ done: 1, correctedLater: 1 });
    expect(byDay['2026-11-05']).toMatchObject({ done: 1, correctedLater: 0 });
  });
});

describe('cocinado: tiempo a esa temperatura (opcional, orientativo)', () => {
  it('es opcional, no genera alerta, se guarda, sale en el PDF y el CSV, y valida minutos enteros', async () => {
    const { client, base } = await setupOwner(ctx);
    // Sin el campo: igual que antes.
    const plain = await client.post(`${base}/records`, { type: 'cocinado', data: { product: 'Pollo asado', process: 'cocinado', coreTemp: 72 } });
    expect(plain.statusCode).toBe(201);
    expect(json(plain).record.data.minutesAtTemp).toBeNull();
    // Con 1 minuto a 72 °C (por debajo de los 2 min orientativos): se guarda igual, sin alerta ni acción correctora exigida.
    const short = await client.post(`${base}/records`, { type: 'cocinado', data: { product: 'Lomo', process: 'cocinado', coreTemp: 72, minutesAtTemp: 1 } });
    expect(short.statusCode).toBe(201);
    expect(json(short).record.alert).toBe(false);
    expect(json(short).record.data.minutesAtTemp).toBe(1);
    const ok = json(await client.post(`${base}/records`, { type: 'cocinado', data: { product: 'Albóndigas', process: 'cocinado', coreTemp: 71, minutesAtTemp: 2, minutes: 40 } })).record;
    expect(ok.alert).toBe(false);
    // Valida: entero, no negativo.
    expect((await client.post(`${base}/records`, { type: 'cocinado', data: { product: 'X', process: 'cocinado', coreTemp: 72, minutesAtTemp: 1.5 } })).statusCode).toBe(400);
    expect((await client.post(`${base}/records`, { type: 'cocinado', data: { product: 'X', process: 'cocinado', coreTemp: 72, minutesAtTemp: -1 } })).statusCode).toBe(400);
    // Por debajo de la referencia sigue pidiendo acción correctora, con o sin el tiempo.
    const low = await client.post(`${base}/records`, { type: 'cocinado', data: { product: 'Y', process: 'cocinado', coreTemp: 60, minutesAtTemp: 5 } });
    expect(low.statusCode).toBe(400);
    const today = json(await client.get(`${base}/tasks/today`));
    expect(today.alerts.filter((a: { kind: string }) => a.kind === 'cocinado_por_debajo')).toHaveLength(0);
    // CSV: columna nueva.
    const csv = (await client.get(`${base}/reports/csv?from=${FIXED_TODAY}&to=${FIXED_TODAY}&types=cocinado`)).body;
    const [head, ...rows] = csv.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
    const split = (r: string) => r.split(';').map((c) => c.replace(/^"|"$/g, ''));
    const cols = split(head!);
    const idx = cols.indexOf('minutos_a_esa_temperatura');
    expect(idx).toBeGreaterThan(-1);
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => split(r)[idx]).sort()).toEqual(['', '1', '2']);
    // PDF: «durante N min» solo si existe.
    if (hasPdftotext) {
      const res = await client.get(`${base}/reports/pdf?from=${FIXED_TODAY}&to=${FIXED_TODAY}&types=cocinado`);
      const text = pdfPages(res.rawPayload).flat().join(' ').replace(/\s+/g, ' ');
      expect(text).toContain('durante 2 min');
      expect(text).toContain('durante 1 min');
      expect(text.match(/durante \d+ min/g)).toHaveLength(2);
    }
  });
});

describe('carta pública: zona horaria del local', () => {
  it('devuelve la zona del local para que «Actualizado» no dependa del móvil del comensal', async () => {
    const { client, base } = await setupOwner(ctx);
    await client.post(`${base}/dishes`, { name: 'Ensalada', category: 'Entrantes', allergens: { gluten: 'no', crustaceans: 'no', eggs: 'no', fish: 'no', peanuts: 'no', soybeans: 'no', milk: 'no', nuts: 'no', celery: 'no', mustard: 'no', sesame: 'no', sulphites: 'no', lupin: 'no', molluscs: 'no' }, allergensReviewed: true });
    const settings = json(await client.get(`${base}/public-menu`)).publicMenu;
    await client.patch(`${base}/public-menu`, { enabled: true });
    const menu = json(await ctx.app.inject({ method: 'GET', url: `/api/public/menu/${settings.slug}` }));
    expect(menu.organization).toEqual({ name: expect.any(String), timezone: 'Europe/Madrid' });
  });
});
