-- EnRegla: fase 2, bloque B (2C) — registros anotados sin conexión.
-- Migración ADITIVA: columnas nulas o con valor por defecto, un ajuste del propietario, una
-- restricción CHECK y un trigger nuevo. El código anterior sigue funcionando (no envía `offline` y el
-- trigger deja esos registros exactamente como antes: effective_at = created_at).
--
-- Qué garantiza la base de datos (también frente a quien tenga las credenciales de la app):
--  * `created_at` sigue siendo la hora del RELOJ del servidor al recibir el registro (0010).
--  * Solo un registro marcado `offline` puede tener una hora observada (`observed_at`) distinta, y
--    la CALCULA este trigger a partir de lo que dice el dispositivo: la hora a la que se anotó
--    (`client_recorded_at`) corregida con el desfase de su reloj en el momento del envío
--    (`created_at − client_sent_at`). Lo que envíe quien inserta en `observed_at`,
--    `clock_skew_seconds`, `offline_status` o `effective_at` se ignora.
--  * La hora observada nunca es anterior a `created_at − ventana` (ajuste del propietario
--    `offline_window_hours`, 24 h por defecto, entre 1 y 168) ni posterior a `created_at + 2 min`
--    (y se guarda como mucho igual a `created_at`). Si el dispositivo dice que se anotó antes de la
--    ventana (`late`) o después de enviarlo (`inconsistent`), el registro se GUARDA igual pero con
--    `effective_at = created_at` (cuenta el día en que llegó) y queda marcado.
--  * Una corrección (enmienda) no puede ir marcada como sin conexión, y un registro ya guardado no
--    se puede cambiar (trigger de inmutabilidad y permisos: la app no tiene UPDATE en records).
--  * `unverified_signature`: la tablet anotó el registro sin conexión con un PIN que el servidor no
--    pudo verificar al sincronizar (incorrecto, bloqueado, persona desactivada o sin PIN enviado). El
--    registro queda SIN firmante (staff_id y user_id nulos), nunca a nombre de la persona elegida.
-- Riesgo residual: con las credenciales de la app (o manipulando el reloj del dispositivo) se puede
-- atrasar una anotación hasta la ventana (24 h), pero siempre queda marcada como sin conexión, con
-- la hora del dispositivo y la de recepción.

-- 1. Ventana máxima de una anotación sin conexión (horas), la fija el propietario del servicio -------
INSERT INTO public.enregla_owner_settings (key, value) VALUES ('offline_window_hours', '24')
ON CONFLICT (key) DO NOTHING;

-- 2. Columnas ----------------------------------------------------------------------------------------
ALTER TABLE public.records ADD COLUMN IF NOT EXISTS offline boolean NOT NULL DEFAULT false;
-- Lo que dice el dispositivo (su reloj): cuándo se anotó y cuándo lo envió.
ALTER TABLE public.records ADD COLUMN IF NOT EXISTS client_recorded_at timestamptz;
ALTER TABLE public.records ADD COLUMN IF NOT EXISTS client_sent_at timestamptz;
-- Lo que calcula la base de datos.
ALTER TABLE public.records ADD COLUMN IF NOT EXISTS observed_at timestamptz;
ALTER TABLE public.records ADD COLUMN IF NOT EXISTS clock_skew_seconds integer;
ALTER TABLE public.records ADD COLUMN IF NOT EXISTS offline_status text;
ALTER TABLE public.records ADD COLUMN IF NOT EXISTS unverified_signature text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'records_offline_shape') THEN
    ALTER TABLE public.records ADD CONSTRAINT records_offline_shape CHECK (
      (offline_status IS NULL OR offline_status IN ('ok', 'late', 'inconsistent'))
      AND (unverified_signature IS NULL OR unverified_signature IN ('invalid_pin', 'locked', 'inactive', 'pin_required'))
      AND (
        (NOT offline AND client_recorded_at IS NULL AND client_sent_at IS NULL AND observed_at IS NULL
          AND clock_skew_seconds IS NULL AND offline_status IS NULL AND unverified_signature IS NULL)
        OR
        (offline AND amends_record_id IS NULL
          AND client_recorded_at IS NOT NULL AND client_sent_at IS NOT NULL
          AND clock_skew_seconds IS NOT NULL AND offline_status IS NOT NULL
          AND ((offline_status = 'ok') = (observed_at IS NOT NULL))
          AND (observed_at IS NULL OR (observed_at <= created_at AND observed_at >= created_at - interval '168 hours' AND effective_at = observed_at))
          AND (offline_status = 'ok' OR effective_at = created_at)
          AND (unverified_signature IS NULL OR (staff_id IS NULL AND user_id IS NULL AND device_id IS NOT NULL)))
      ));
  END IF;
END $$;

-- Quién firma: el empleado o el usuario (0001), salvo un registro de la tablet sin conexión cuya firma
-- no se pudo verificar (queda sin firmante, nunca a nombre de la persona elegida). Se sustituye la
-- restricción original (sin nombre propio en 0001) por una con nombre.
DO $$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_catalog.pg_constraint
            WHERE conrelid = 'public.records'::pg_catalog.regclass AND contype = 'c'
              AND pg_catalog.pg_get_constraintdef(oid) = 'CHECK (((staff_id IS NOT NULL) OR (user_id IS NOT NULL)))'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.records DROP CONSTRAINT %I', c);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'records_signer_check') THEN
    ALTER TABLE public.records ADD CONSTRAINT records_signer_check
      CHECK (staff_id IS NOT NULL OR user_id IS NOT NULL OR (unverified_signature IS NOT NULL AND offline AND device_id IS NOT NULL));
  END IF;
END $$;

-- Alertas «firma no verificada» en Hoy.
CREATE INDEX IF NOT EXISTS records_org_unverified_idx ON public.records (organization_id, effective_at DESC)
  WHERE unverified_signature IS NOT NULL;

-- 3. Trigger: hora observada calculada por la base de datos ---------------------------------------
-- Se llama records_offline_trg para ejecutarse DESPUÉS de records_clock_trg (hora del reloj) y de
-- records_effective_at_trg (fecha del hecho = created_at o la del original): los BEFORE se disparan
-- por orden de nombre.
CREATE OR REPLACE FUNCTION public.records_offline_rules() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE win int; obs timestamptz; skew double precision;
BEGIN
  IF NEW.offline IS DISTINCT FROM true THEN
    NEW.offline := false;
    NEW.client_recorded_at := NULL;
    NEW.client_sent_at := NULL;
    NEW.observed_at := NULL;
    NEW.clock_skew_seconds := NULL;
    NEW.offline_status := NULL;
    NEW.unverified_signature := NULL;
    RETURN NEW;
  END IF;
  IF NEW.amends_record_id IS NOT NULL THEN
    RAISE EXCEPTION 'Una corrección no se puede anotar sin conexión' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.client_recorded_at IS NULL OR NEW.client_sent_at IS NULL THEN
    RAISE EXCEPTION 'Un registro anotado sin conexión necesita la hora del dispositivo al anotarlo y al enviarlo' USING ERRCODE = 'check_violation';
  END IF;
  -- Propietario (restauración de una copia, datos de demostración): se conserva lo que ya se calculó
  -- al insertarlo la primera vez; la restricción records_offline_shape sigue comprobando la forma.
  IF public.enregla_caller_is_owner() AND NEW.offline_status IS NOT NULL AND NEW.clock_skew_seconds IS NOT NULL THEN
    IF NEW.offline_status = 'ok' THEN
      NEW.effective_at := NEW.observed_at;
    ELSE
      NEW.observed_at := NULL;
      NEW.effective_at := NEW.created_at;
    END IF;
    RETURN NEW;
  END IF;
  skew := pg_catalog.date_part('epoch', NEW.created_at - NEW.client_sent_at);
  NEW.clock_skew_seconds := pg_catalog.round(GREATEST(-2000000000, LEAST(2000000000, skew)))::int;
  obs := NEW.client_recorded_at + (NEW.created_at - NEW.client_sent_at);
  win := GREATEST(1, LEAST(168, public.enregla_setting_int('offline_window_hours', 24)));
  IF obs > NEW.created_at + interval '2 minutes' THEN
    -- El dispositivo dice que lo anotó después de enviarlo: no se puede fiar su hora.
    NEW.offline_status := 'inconsistent';
    NEW.observed_at := NULL;
    NEW.effective_at := NEW.created_at;
  ELSIF obs < NEW.created_at - pg_catalog.make_interval(hours => win) THEN
    -- Anotado hace más de la ventana: cuenta el día en que llegó, con nota.
    NEW.offline_status := 'late';
    NEW.observed_at := NULL;
    NEW.effective_at := NEW.created_at;
  ELSE
    NEW.offline_status := 'ok';
    NEW.observed_at := LEAST(obs, NEW.created_at);
    NEW.effective_at := NEW.observed_at;
  END IF;
  IF NEW.unverified_signature IS NOT NULL AND (NEW.staff_id IS NOT NULL OR NEW.user_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Un registro con la firma sin verificar no puede figurar a nombre de nadie' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS records_offline_trg ON public.records;
CREATE TRIGGER records_offline_trg BEFORE INSERT ON public.records
  FOR EACH ROW EXECUTE FUNCTION public.records_offline_rules();

REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
