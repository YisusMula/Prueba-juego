-- EnRegla: fase 2, bloque C (activación y seguimiento por email). Migración ADITIVA: columnas nuevas con
-- valor por defecto y dos tablas nuevas; el código anterior sigue funcionando.
--
--  * users.mail_*          preferencias de emails NO esenciales por persona (ciclo de prueba, alertas,
--                          resúmenes y recordatorios). Los emails de cuenta y seguridad no tienen interruptor.
--  * memberships.first_steps_hidden_at   «Primeros pasos» ocultados por esa persona en ese local.
--  * organizations.last_alert_email_at   último email de alertas del local (como mucho uno por hora).
--  * email_outbox.list_unsubscribe       URL de baja de un clic (cabeceras List-Unsubscribe); se vacía al enviar.
--  * lifecycle_emails      «ya enviado» por persona y evento (clave única: una sola vez aunque haya varias instancias).
--  * alert_marks           registros ya avisados por email (por local, tipo y registro raíz).

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS mail_trial boolean NOT NULL DEFAULT true;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS mail_alerts boolean NOT NULL DEFAULT true;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS mail_summary boolean NOT NULL DEFAULT true;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS mail_reminders boolean NOT NULL DEFAULT true;

ALTER TABLE public.memberships ADD COLUMN IF NOT EXISTS first_steps_hidden_at timestamptz;
ALTER TABLE public.organizations ADD COLUMN IF NOT EXISTS last_alert_email_at timestamptz;
ALTER TABLE public.email_outbox ADD COLUMN IF NOT EXISTS list_unsubscribe text;

CREATE TABLE IF NOT EXISTS public.lifecycle_emails (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  dedupe_key text NOT NULL CHECK (pg_catalog.char_length(dedupe_key) BETWEEN 1 AND 120),
  organization_id uuid REFERENCES public.organizations(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS lifecycle_emails_org_idx ON public.lifecycle_emails (organization_id) WHERE organization_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.alert_marks (
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('out_of_range', 'incident_open', 'unverified')),
  record_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, kind, record_id)
);
