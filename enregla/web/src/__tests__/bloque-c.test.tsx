/**
 * Fase 2, bloque C (frontend): sugerencia de huevo fresco, confirmación de descarga, portada (demo, quién
 * está detrás, preguntas nuevas), política de privacidad y la lista de primeros pasos.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { suggestsRawEgg } from '@/lib/foodHints';
import { CocinadoForm, type FormContext } from '@/features/RecordForms';
import { DownloadButton } from '@/features/DownloadButton';
import { FirstStepsCard } from '@/features/FirstSteps';
import { LandingPage } from '@/pages/public/Landing';
import { PrivacyPage } from '@/pages/legal/LegalPages';
import { configurePlatform, platform } from '@/lib/platform';

const ctx: FormContext = { equipment: [], cleaningPlans: [], suppliers: [], staff: [], timezone: 'Europe/Madrid' };

describe('2D.5 sugerencia de huevo fresco', () => {
  it('detecta huevo crudo o poco cocinado por el nombre (sin acentos ni mayúsculas) y no salta con otros platos', () => {
    for (const n of ['Tortilla de patatas', 'Mayonesa casera', 'Alioli', 'Allioli de ajo', 'TIRAMISÚ', 'Spaghetti carbonara', 'Mousse de chocolate', 'Salsa holandesa', 'Steak tartar']) {
      expect(suggestsRawEgg(n), n).toBe(true);
    }
    for (const n of ['Pollo asado', 'Lentejas', 'Huerta de verduras', 'Ensalada', 'Hueveras', '']) expect(suggestsRawEgg(n), n).toBe(false);
  });

  it('en el cocinado solo SUGIERE: no marca nada y el botón lo marca cuando la persona quiere', async () => {
    const user = userEvent.setup();
    render(<CocinadoForm ctx={ctx} onSubmit={() => {}} />);
    await user.type(screen.getByLabelText('Producto'), 'Tortilla de patatas');
    // Sin elegir proceso: sugerencia sin botón.
    expect(screen.getByText('¿Lleva huevo fresco o poco cocinado?')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Marcar «Lleva huevo fresco»/ })).toBeNull();
    await user.click(screen.getByRole('radio', { name: /Cocinado/ }));
    const checkbox = screen.getByRole('checkbox', { name: /Lleva huevo fresco/ });
    expect(checkbox).not.toBeChecked();
    await user.click(screen.getByRole('button', { name: /Marcar «Lleva huevo fresco»/ }));
    expect(checkbox).toBeChecked();
    expect(screen.queryByText('¿Lleva huevo fresco o poco cocinado?')).toBeNull();
  });

  it('con otro plato no aparece', async () => {
    const user = userEvent.setup();
    render(<CocinadoForm ctx={ctx} onSubmit={() => {}} />);
    await user.type(screen.getByLabelText('Producto'), 'Pollo asado');
    expect(screen.queryByText('¿Lleva huevo fresco o poco cocinado?')).toBeNull();
  });
});

describe('2D.4 descarga confirmada', () => {
  const original = { ...platform };
  afterEach(() => {
    configurePlatform(original);
    vi.restoreAllMocks();
  });
  it('tras descargar muestra «Informe descargado» con el nombre y «Abrir»', async () => {
    configurePlatform({ fetch: () => Promise.resolve(new Response('%PDF-1.4', { status: 200, headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="informe-2026-11.pdf"' } })) });
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    const user = userEvent.setup();
    render(<DownloadButton url="/api/x" fallbackName="informe.pdf">Descargar PDF</DownloadButton>);
    await user.click(screen.getByRole('button', { name: /Descargar PDF/ }));
    expect(await screen.findByText('Informe descargado')).toBeInTheDocument();
    expect(screen.getByText('informe-2026-11.pdf')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Abrir/ })).toBeInTheDocument();
    // Compartir solo si el navegador lo permite (jsdom no tiene navigator.share).
    expect(screen.queryByRole('button', { name: /Compartir/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Cerrar' }));
    expect(screen.queryByText('Informe descargado')).toBeNull();
  });
  it('con navigator.share de ficheros ofrece Compartir', async () => {
    configurePlatform({ fetch: () => Promise.resolve(new Response('%PDF', { status: 200 })) });
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    const share = vi.fn(() => Promise.resolve());
    Object.assign(navigator, { share, canShare: () => true });
    const user = userEvent.setup();
    render(<DownloadButton url="/api/x" fallbackName="informe.pdf">Descargar PDF</DownloadButton>);
    await user.click(screen.getByRole('button', { name: /Descargar PDF/ }));
    await user.click(await screen.findByRole('button', { name: /Compartir/ }));
    expect(share).toHaveBeenCalledTimes(1);
    delete (navigator as unknown as Record<string, unknown>).share;
    delete (navigator as unknown as Record<string, unknown>).canShare;
  });
});

describe('2F portada', () => {
  const renderLanding = () => render(<MemoryRouter><LandingPage /></MemoryRouter>);
  it('enlaza «Prueba la demo» (en lugar de «Ver cómo funciona») y el informe de ejemplo', () => {
    renderLanding();
    expect(screen.getByRole('link', { name: 'Prueba la demo' })).toHaveAttribute('href', '/demo/');
    expect(screen.queryByRole('link', { name: 'Ver cómo funciona' })).toBeNull();
    const pdf = screen.getByRole('link', { name: /Ver un informe de ejemplo/ });
    expect(pdf).toHaveAttribute('href', '/demo/informe-ejemplo.pdf');
    expect(pdf).toHaveAttribute('rel', expect.stringContaining('noopener'));
  });
  it('«Quién está detrás» con marcadores visibles si faltan los datos y sin testimonios', () => {
    renderLanding();
    const sec = screen.getByRole('region', { name: 'Quién está detrás' });
    expect(sec).toBeInTheDocument();
    expect(sec.querySelectorAll('[data-testid="owner-placeholder"]').length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(/testimonio|«.*» —|clientes que confían/i)).toBeNull();
  });
  it('preguntas nuevas: Sanidad (con prudencia), datos, sin wifi y alta asistida', async () => {
    const user = userEvent.setup();
    renderLanding();
    for (const q of ['¿Vale ante Sanidad?', '¿Dónde están mis datos y cuánto tiempo se guardan?', '¿Y si no hay wifi en la cocina?', '¿Me lo configuráis vosotros?']) {
      expect(screen.getByText(q)).toBeInTheDocument();
    }
    await user.click(screen.getByText('¿Vale ante Sanidad?'));
    const sanidad = screen.getByText(/no certifica nada ni garantiza/);
    expect(sanidad.textContent).toMatch(/Real Decreto 1086\/2020/);
    expect(sanidad.textContent).toMatch(/cada local adapta su plan/);
    expect(sanidad.textContent).not.toMatch(/cumple la ley|homologad|validado por/i);
    const wifi = screen.getByText(/Funciona sin conexión, con límites/);
    expect(wifi.textContent).toMatch(/anotados sin conexión/);
    expect(wifi.textContent).toMatch(/24 horas/);
    expect(wifi.textContent).toMatch(/si se borran los datos del navegador/);
    expect(screen.queryByText(/necesitan internet para guardarse/)).toBeNull();
  });
});

describe('2E privacidad', () => {
  it('la política describe los emails esenciales y no esenciales y la baja de un clic', () => {
    render(<MemoryRouter><PrivacyPage /></MemoryRouter>);
    expect(screen.getByRole('heading', { name: '4. Comunicaciones por email' })).toBeInTheDocument();
    expect(screen.getByText(/Esenciales/)).toBeInTheDocument();
    expect(screen.getByText(/No esenciales/)).toBeInTheDocument();
    expect(screen.getByText(/baja con un solo clic, sin iniciar sesión/)).toBeInTheDocument();
    expect(screen.getByText(/Ajustes → Cuenta/)).toBeInTheDocument();
  });
});

describe('2D.2 primeros pasos', () => {
  const wrap = (ui: React.ReactElement) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>);
  afterEach(() => vi.unstubAllGlobals());
  it('muestra el progreso, marca lo hecho, la tablet es opcional y se puede ocultar', async () => {
    const calls: string[] = [];
    let hidden = false;
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (init?.method === 'PATCH') {
        hidden = true;
        return Promise.resolve(new Response(JSON.stringify({ hidden: true }), { status: 200 }));
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            steps: [
              { key: 'temperature', done: true, optional: false },
              { key: 'tablet', done: false, optional: true },
              { key: 'allergens', done: false, optional: false },
              { key: 'pdf', done: false, optional: false },
            ],
            hidden,
            completed: false,
          }),
          { status: 200 },
        ),
      );
    });
    const user = userEvent.setup();
    wrap(<FirstStepsCard orgId="o1" path={(s) => `/locales/o1/${s}`} />);
    expect(await screen.findByText('Primeros pasos')).toBeInTheDocument();
    expect(screen.getByTestId('first-steps-progress')).toHaveTextContent('1 de 4 hechos');
    expect(screen.getByTestId('first-step-temperature')).toHaveAttribute('data-done', 'true');
    expect(screen.getByTestId('first-step-tablet')).toHaveTextContent('(opcional)');
    expect(screen.getByRole('link', { name: 'Ir a informes' })).toHaveAttribute('href', '/locales/o1/informes');
    await user.click(screen.getByRole('button', { name: 'Ocultar esta lista' }));
    await waitFor(() => expect(screen.queryByText('Primeros pasos')).toBeNull());
    expect(calls).toContain('PATCH /api/orgs/o1/first-steps');
  });
});
