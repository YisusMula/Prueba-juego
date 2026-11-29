import { useState } from 'react';
import { Link } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '@/api/client';
import { keys, useFirstSteps, type FirstStepKey } from '@/api/queries';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Layout';
import { Callout } from '@/components/ui/Feedback';
import { Icon, type IconName } from '@/components/icons/Icon';
import { cn } from '@/lib/cn';

const STEP_INFO: Record<FirstStepKey, { title: string; text: string; icon: IconName; to: string; cta: string }> = {
  temperature: { title: 'Anota tu primera temperatura', text: 'Elige un equipo y escribe lo que marca el termómetro.', icon: 'thermometer', to: 'registrar/temperatura', cta: 'Anotar temperatura' },
  tablet: { title: 'Vincula la tablet de cocina', text: 'Opcional: tu equipo apunta desde la tablet, sin usuarios ni contraseñas.', icon: 'tablet', to: 'ajustes/cocina', cta: 'Vincular tablet' },
  allergens: { title: 'Revisa los alérgenos de un plato', text: 'Crea un plato y marca sus 14 alérgenos.', icon: 'leaf', to: 'alergenos', cta: 'Ir a alérgenos' },
  pdf: { title: 'Descarga tu primer informe en PDF', text: 'El que enseñas en una inspección. Sirve aunque aún tenga pocos registros.', icon: 'report', to: 'informes', cta: 'Ir a informes' },
};

/** ¿Hay que enseñar los primeros pasos? (sin ocultar y con algún paso obligatorio pendiente). */
export function useShowFirstSteps(orgId: string, enabled: boolean) {
  const q = useFirstSteps(orgId, enabled);
  return { q, show: enabled && !!q.data && !q.data.hidden && !q.data.completed };
}

/**
 * 2D.2: lista de primeros pasos con progreso. Se marca sola según lo que el usuario hace de verdad (lo
 * calcula el servidor) y cada persona puede ocultarla.
 */
export function FirstStepsCard({ orgId, path, className }: { orgId: string; path: (sub?: string) => string; className?: string }) {
  const q = useFirstSteps(orgId);
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!q.data || q.data.hidden || q.data.completed) return null;
  const { steps } = q.data;
  const done = steps.filter((s) => s.done).length;
  const hide = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.patch(`/api/orgs/${orgId}/first-steps`, { hidden: true });
      await qc.invalidateQueries({ queryKey: keys.orgScoped(orgId, 'first-steps') });
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };
  return (
    <Card className={className} aria-labelledby="primeros-pasos" data-testid="first-steps">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 id="primeros-pasos" className="text-2xl font-extrabold">
            Primeros pasos
          </h2>
          <p className="mt-1 text-ink-muted" data-testid="first-steps-progress">
            {done} de {steps.length} hechos. Se marcan solos según lo que vas haciendo.
          </p>
        </div>
        <div className="mt-2 hidden h-2.5 w-28 shrink-0 overflow-hidden rounded-full bg-surface-3 sm:block" role="progressbar" aria-label="Progreso de los primeros pasos" aria-valuemin={0} aria-valuemax={steps.length} aria-valuenow={done}>
          <div className="h-full rounded-full bg-ok-solid transition-all" style={{ width: `${(done / steps.length) * 100}%` }} />
        </div>
      </div>
      <ol className="mt-4 space-y-2.5">
        {steps.map((s) => {
          const info = STEP_INFO[s.key];
          return (
            <li key={s.key} data-testid={`first-step-${s.key}`} data-done={s.done} className={cn('flex flex-col gap-3 rounded-2xl border p-3 sm:flex-row sm:items-center', s.done ? 'border-ok/30 bg-ok-soft' : 'border-line bg-paper')}>
              <div className="flex min-w-0 flex-1 items-start gap-3 sm:items-center">
                <span className={cn('grid size-10 shrink-0 place-items-center rounded-xl', s.done ? 'bg-ok-solid text-white' : 'bg-surface text-brand shadow-card')}>
                  <Icon name={s.done ? 'check' : info.icon} size={22} strokeWidth={s.done ? 3 : 2} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="font-bold">
                    {info.title}
                    {s.optional ? <span className="ml-2 text-sm font-semibold text-ink-muted">(opcional)</span> : null}
                  </p>
                  <p className="text-sm text-ink-muted">{s.done ? 'Hecho' : info.text}</p>
                </div>
              </div>
              {s.done ? null : (
                <Link to={path(info.to)} className="inline-flex min-h-12 shrink-0 items-center justify-center rounded-xl border border-line-strong bg-surface px-4 font-semibold hover:bg-surface-2 max-sm:w-full">
                  {info.cta}
                </Link>
              )}
            </li>
          );
        })}
      </ol>
      {error ? (
        <Callout tone="bad" className="mt-3" live="assertive">
          {error}
        </Callout>
      ) : null}
      <div className="mt-3 flex justify-end">
        <Button variant="ghost" loading={busy} onClick={() => void hide()}>
          Ocultar esta lista
        </Button>
      </div>
    </Card>
  );
}
