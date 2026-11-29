/**
 * Fase 2, bloque G (restos de diseño y accesibilidad): contraste de los bordes de los campos, gráfico de
 * cumplimiento que no depende solo del color, textos de tareas diarias, carta pública (resumen del filtro y
 * zona horaria del local) y campo «tiempo a esa temperatura» del cocinado.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { REFERENCE_DEFAULTS } from '@shared/schemas';
import { ComplianceChart, levelOf } from '@/pages/app/AppPages';
import { PublicMenuPage } from '@/pages/public/PublicMenu';
import { CocinadoForm, type FormContext } from '@/features/RecordForms';
import { Badge } from '@/components/ui/Feedback';
import { dailyProgress } from '@/lib/format';
import type { Compliance, PublicMenu } from '@/api/types';

afterEach(() => vi.unstubAllGlobals());

// --- Contraste (WCAG 1.4.11: 3:1 en bordes de controles) ----------------------------------------
const css = readFileSync(path.resolve(process.cwd(), 'src/styles/index.css'), 'utf8');
function lum(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
const ratio = (a: string, b: string) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};
/** Valor de un token dentro de un bloque (`:root {`, el media oscuro o `:root[data-theme="dark"]`). */
const token = (block: string, name: string) => new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`).exec(block)?.[1] ?? '';
const lightBlock = css.slice(css.indexOf(':root {'), css.indexOf('@media (prefers-color-scheme: dark)'));
const darkBlock = css.slice(css.indexOf(':root[data-theme="dark"]'), css.indexOf(':root[data-theme="light"]'));
const darkMedia = css.slice(css.indexOf('@media (prefers-color-scheme: dark)'), css.indexOf(':root[data-theme="dark"]'));

describe('contraste de los bordes de los campos ≥ 3:1', () => {
  it.each([
    ['claro', lightBlock, ['surface', 'paper']],
    ['oscuro (forzado)', darkBlock, ['surface', 'paper']],
    ['oscuro (sistema)', darkMedia, ['surface', 'paper']],
  ])('tema %s', (_n, block, against) => {
    const border = token(block, 'line-strong');
    expect(border).toMatch(/^#/);
    for (const bg of against) expect(ratio(border, token(block, bg!)), `${border} sobre ${bg}`).toBeGreaterThanOrEqual(3);
  });
});

// --- Gráfico de cumplimiento ---------------------------------------------------------------------
describe('gráfico de cumplimiento', () => {
  const data: Compliance = {
    from: '2026-11-01',
    to: '2026-11-05',
    days: [
      { date: '2026-11-01', expected: 4, done: 4, percent: 100 },
      { date: '2026-11-02', expected: 4, done: 3, percent: 75 },
      { date: '2026-11-03', expected: 4, done: 2, percent: 50 },
      { date: '2026-11-04', expected: 4, done: 1, percent: 25 },
      { date: '2026-11-05', expected: 4, done: 0, percent: 0 },
    ],
    overall: { expected: 20, done: 10, percent: 50 },
  };
  it('cada nivel lleva su trama (no solo color) y la leyenda usa las mismas', () => {
    const { container } = render(<ComplianceChart data={data} today="2026-11-05" />);
    // Tres tramas distintas (puntos, rayas, cuadrícula) más la del día en curso.
    expect(container.querySelectorAll('pattern')).toHaveLength(4);
    const plot = container.querySelector('figure > div svg')!;
    const fills = [...plot.querySelectorAll('rect[fill]')].map((r) => r.getAttribute('fill'));
    expect(new Set(fills.filter((f) => f?.startsWith('url('))).size).toBeGreaterThanOrEqual(3);
    const legend = container.querySelector('figcaption')!.textContent!.replace(/\u202F/g, ' ');
    for (const t of ['100 %', '75–99 %', '50–74 %', 'menos del 50 %', 'hoy (en curso)']) expect(legend).toContain(t);
    // La leyenda dibuja cada nivel con la misma trama que las barras.
    expect(container.querySelectorAll('figcaption svg rect')).toHaveLength(5);
  });
  it('el día en curso va en gris con rayas, nunca en rojo, aunque aún no llegue al 50 %', () => {
    const { container } = render(<ComplianceChart data={data} today="2026-11-05" />);
    const bars = [...container.querySelectorAll('figure > div svg rect[fill^="url"]')];
    const last = bars[bars.length - 1]!;
    expect(last.getAttribute('fill')).toMatch(/-today\)$/);
    expect(last.getAttribute('fill')).not.toMatch(/bad/);
    expect(last.querySelector('title')?.textContent).toMatch(/aún está en curso/);
    // Un día pasado con 0 % sí es «menos del 50 %» (trama de cuadrícula, rojo).
    expect(levelOf(0).id).toBe('low');
    expect(levelOf(100).pattern).toBeNull();
  });
  it('las etiquetas de los ejes miden al menos 12 px', () => {
    const { container } = render(<ComplianceChart data={data} />);
    const sizes = [...container.querySelectorAll('figure svg text')].map((t) => Number(t.getAttribute('font-size')));
    expect(sizes.length).toBeGreaterThan(3);
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(12);
  });
  it('sin tareas previstas muestra un mensaje de estado vacío, no un gráfico vacío', () => {
    render(<ComplianceChart data={{ from: '2026-11-01', to: '2026-11-02', days: [{ date: '2026-11-01', expected: 0, done: 0, percent: null }, { date: '2026-11-02', expected: 0, done: 0, percent: null }], overall: { expected: 0, done: 0, percent: null } }} />);
    expect(screen.getByTestId('compliance-empty')).toHaveTextContent('Aún no hay tareas previstas en este periodo');
    expect(document.querySelector('svg')).toBeNull();
  });
});

// --- Textos de tareas diarias ------------------------------------------------------------------
describe('avance de tareas diarias', () => {
  it('una sola vez: «Pendiente hoy» / «Hecho hoy», nunca «0 de 1 vez hoy»', () => {
    expect(dailyProgress(0, 1, 'veces', ' hoy')).toBe('Pendiente hoy');
    expect(dailyProgress(1, 1, 'veces', ' hoy')).toBe('Hecho hoy');
    expect(dailyProgress(0, 1, 'controles')).toBe('Pendiente hoy');
  });
  it('varias veces: «1 de 3 controles», «0 de 2 veces hoy»', () => {
    expect(dailyProgress(1, 3, 'controles')).toBe('1 de 3 controles');
    expect(dailyProgress(0, 2, 'veces', ' hoy')).toBe('0 de 2 veces hoy');
  });
});

describe('Badge', () => {
  it('por defecto no parte el texto; con `wrap` sí puede ocupar varias líneas', () => {
    const { rerender } = render(<Badge>Pendiente de revisar · no se muestra en la carta</Badge>);
    expect(screen.getByText(/Pendiente de revisar/).className).toMatch(/whitespace-nowrap/);
    rerender(<Badge wrap>Pendiente de revisar · no se muestra en la carta</Badge>);
    expect(screen.getByText(/Pendiente de revisar/).className).not.toMatch(/whitespace-nowrap/);
    expect(screen.getByText(/Pendiente de revisar/).className).toMatch(/max-w-full/);
  });
});

// --- Carta pública -------------------------------------------------------------------------------
describe('carta pública: filtro y hora', () => {
  const allNo = Object.fromEntries(['gluten', 'crustaceans', 'eggs', 'fish', 'peanuts', 'soybeans', 'milk', 'nuts', 'celery', 'mustard', 'sesame', 'sulphites', 'lupin', 'molluscs'].map((a) => [a, 'no'])) as PublicMenu['dishes'][number]['allergens'];
  const menu = (timezone?: string): PublicMenu => ({
    organization: { name: 'Bar', ...(timezone ? { timezone } : {}) },
    allergens: [],
    statuses: { contains: 'Contiene', traces: 'Puede contener trazas', no: 'No contiene' },
    dishes: [{ name: 'Agua mineral', category: 'Bebidas', description: null, allergens: allNo }],
    updatedAt: '2026-11-29T10:30:00Z',
    notice: 'Consulta al personal.',
  });
  const show = async (m: PublicMenu) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(m), { status: 200, headers: { 'Content-Type': 'application/json' } })));
    render(
      <MemoryRouter initialEntries={['/carta/abc']}>
        <Routes>
          <Route path="/carta/:slug" element={<PublicMenuPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText('Agua mineral');
  };
  it('«Actualizado» sale en la zona horaria del local, no en la del navegador', async () => {
    await show(menu('Atlantic/Canary')); // 10:30 UTC = 10:30 en Canarias en noviembre
    expect(screen.getByText(/Actualizado el/)).toHaveTextContent('10:30');
  });
  it('con la zona de Madrid la misma hora sale una hora más tarde', async () => {
    await show(menu('Europe/Madrid'));
    expect(screen.getByText(/Actualizado el/)).toHaveTextContent('11:30');
  });
  it('los alérgenos elegidos quedan resumidos en la cabecera fija', async () => {
    await show(menu('Europe/Madrid'));
    expect(screen.queryByTestId('filter-summary')).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /^Sulfitos/ }));
    await user.click(screen.getByRole('button', { name: /^Gluten/ }));
    expect(screen.getByTestId('filter-summary')).toHaveTextContent('Evitando: Gluten, Sulfitos');
    expect(screen.getByTestId('filter-summary').closest('section')!.className).toMatch(/sticky/);
  });
});

// --- Cocinado: tiempo a esa temperatura ----------------------------------------------------------
describe('cocinado: tiempo a esa temperatura', () => {
  const ctx: FormContext = { equipment: [], cleaningPlans: [], suppliers: [], staff: [], timezone: 'Europe/Madrid', referenceValues: REFERENCE_DEFAULTS, customTemplates: [], coolings: [] };
  it('es opcional (con la indicación orientativa de la AESAN) y se envía si se rellena', async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<CocinadoForm ctx={ctx} onSubmit={onSubmit} submitting={false} serverError={null} />);
    expect(screen.getByText(/70 °C en el centro durante al menos 2 minutos/)).toBeInTheDocument();
    const field = screen.getByLabelText(/Tiempo a esa temperatura/);
    // Sin rellenar: se guarda igual (null) y no pide nada.
    await user.type(screen.getByLabelText('Producto'), 'Pollo asado');
    await user.click(screen.getByRole('radio', { name: /^Cocinado/ }));
    await user.type(screen.getByLabelText(/Temperatura en el centro/), '72');
    await user.click(screen.getByRole('button', { name: 'Guardar' }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]![0]).toMatchObject({ coreTemp: 72, minutesAtTemp: null });
    await user.type(field, '2');
    await user.click(screen.getByRole('button', { name: 'Guardar' }));
    expect(onSubmit.mock.calls[1]![0]).toMatchObject({ coreTemp: 72, minutesAtTemp: 2 });
  });
  it('rechaza decimales y no ofrece acción correctora por un tiempo corto', async () => {
    const user = userEvent.setup();
    render(<CocinadoForm ctx={ctx} onSubmit={vi.fn()} submitting={false} serverError={null} />);
    await user.type(screen.getByLabelText(/Tiempo a esa temperatura/), '1,5');
    expect(screen.getByText('Escribe los minutos sin decimales')).toBeInTheDocument();
    expect(screen.queryByText(/acción correctora/i)).toBeNull();
  });
});
