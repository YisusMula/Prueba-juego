import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import { parse } from '../../http/validation.js';
import { orgCtx } from '../../http/guards.js';

export type FirstStepKey = 'temperature' | 'tablet' | 'allergens' | 'pdf';

/**
 * «Primeros pasos» de un local (2D.2). Se marcan solos según lo que se ha hecho de verdad: una
 * temperatura registrada, una tablet vinculada (opcional), un plato con sus alérgenos revisados y un
 * PDF de informe generado. Cada persona puede ocultar la lista (`memberships.first_steps_hidden_at`).
 */
export async function firstStepsRoutes(app: FastifyInstance): Promise<void> {
  const { db } = app.deps;

  app.get('/', async (req) => {
    const ctx = orgCtx(req);
    const r = await sql<{ temperature: boolean; tablet: boolean; allergens: boolean; pdf: boolean; hidden_at: Date | null }>`
      SELECT
        EXISTS (SELECT 1 FROM records r WHERE r.organization_id = ${ctx.org.id} AND r.type = 'temperatura') AS temperature,
        EXISTS (SELECT 1 FROM devices d WHERE d.organization_id = ${ctx.org.id} AND d.revoked_at IS NULL) AS tablet,
        EXISTS (SELECT 1 FROM dishes d WHERE d.organization_id = ${ctx.org.id} AND d.allergens_reviewed) AS allergens,
        EXISTS (SELECT 1 FROM audit_events a WHERE a.organization_id = ${ctx.org.id} AND a.event = 'report.generated' AND a.metadata->>'format' = 'pdf') AS pdf,
        (SELECT m.first_steps_hidden_at FROM memberships m WHERE m.organization_id = ${ctx.org.id} AND m.user_id = ${ctx.userId}) AS hidden_at`.execute(db);
    const x = r.rows[0]!;
    const steps: { key: FirstStepKey; done: boolean; optional: boolean }[] = [
      { key: 'temperature', done: x.temperature, optional: false },
      { key: 'tablet', done: x.tablet, optional: true },
      { key: 'allergens', done: x.allergens, optional: false },
      { key: 'pdf', done: x.pdf, optional: false },
    ];
    return { steps, hidden: x.hidden_at != null, completed: steps.every((s) => s.done || s.optional) };
  });

  app.patch('/', async (req) => {
    const ctx = orgCtx(req);
    const { hidden } = parse(z.object({ hidden: z.boolean() }).strict(), req.body);
    await db
      .updateTable('memberships')
      .set({ first_steps_hidden_at: hidden ? sql<Date>`now()` : null })
      .where('organization_id', '=', ctx.org.id)
      .where('user_id', '=', ctx.userId)
      .execute();
    return { hidden };
  });
}
