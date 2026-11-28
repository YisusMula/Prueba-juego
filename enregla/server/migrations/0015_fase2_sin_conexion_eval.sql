-- EnRegla: correcciones de la evaluación del bloque B de la fase 2 (sin conexión).
-- Migración ADITIVA: dos columnas nulas, una FK compuesta por local, una restricción CHECK nueva y la
-- función del trigger records_offline_trg reescrita (CREATE OR REPLACE). El código anterior sigue
-- funcionando: no envía las columnas nuevas y el trigger las deja nulas.
--
--  H3  el cierre de un enfriamiento con una hora observada ANTERIOR al inicio (reloj atrasado o
--      atraso deliberado por la API) no puede contar 0 minutos: la base de datos lo marca
--      `inconsistent` y su fecha del hecho es la de recepción (la app calcula la duración hasta ahí).
--  I3  la persona que la tablet eligió para un registro cuya firma no se pudo verificar se guarda
--      APARTE (`unverified_claimed_staff_id` / `_name`), nunca como firmante; el nombre lo pone la base
--      de datos y solo existe en registros con la firma sin verificar.

ALTER TABLE public.records ADD COLUMN IF NOT EXISTS unverified_claimed_staff_id uuid;
ALTER TABLE public.records ADD COLUMN IF NOT EXISTS unverified_claimed_staff_name text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'records_org_claimed_staff_fk') THEN
    ALTER TABLE public.records ADD CONSTRAINT records_org_claimed_staff_fk FOREIGN KEY (organization_id, unverified_claimed_staff_id)
      REFERENCES public.staff (organization_id, id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'records_claimed_staff_check') THEN
    ALTER TABLE public.records ADD CONSTRAINT records_claimed_staff_check CHECK (
      (unverified_claimed_staff_id IS NULL AND unverified_claimed_staff_name IS NULL)
      OR (unverified_signature IS NOT NULL AND unverified_claimed_staff_id IS NOT NULL AND unverified_claimed_staff_name IS NOT NULL));
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.records_offline_rules() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE win int; obs timestamptz; skew double precision; start_at timestamptz;
BEGIN
  IF NEW.offline IS DISTINCT FROM true THEN
    NEW.offline := false;
    NEW.client_recorded_at := NULL;
    NEW.client_sent_at := NULL;
    NEW.observed_at := NULL;
    NEW.clock_skew_seconds := NULL;
    NEW.offline_status := NULL;
    NEW.unverified_signature := NULL;
    NEW.unverified_claimed_staff_id := NULL;
    NEW.unverified_claimed_staff_name := NULL;
    RETURN NEW;
  END IF;
  IF NEW.amends_record_id IS NOT NULL THEN
    RAISE EXCEPTION 'Una corrección no se puede anotar sin conexión' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.client_recorded_at IS NULL OR NEW.client_sent_at IS NULL THEN
    RAISE EXCEPTION 'Un registro anotado sin conexión necesita la hora del dispositivo al anotarlo y al enviarlo' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.unverified_signature IS NOT NULL AND (NEW.staff_id IS NOT NULL OR NEW.user_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Un registro con la firma sin verificar no puede figurar a nombre de nadie' USING ERRCODE = 'check_violation';
  END IF;
  -- I3: la persona indicada (sin verificar) solo en registros sin firma; su nombre, de la tabla staff.
  IF NEW.unverified_signature IS NULL THEN
    NEW.unverified_claimed_staff_id := NULL;
    NEW.unverified_claimed_staff_name := NULL;
  ELSIF NEW.unverified_claimed_staff_id IS NULL THEN
    NEW.unverified_claimed_staff_name := NULL;
  ELSIF NOT public.enregla_caller_is_owner() OR NEW.unverified_claimed_staff_name IS NULL THEN
    SELECT s.name INTO NEW.unverified_claimed_staff_name FROM public.staff s
     WHERE s.id = NEW.unverified_claimed_staff_id AND s.organization_id = NEW.organization_id;
  END IF;
  -- Propietario (restauración de una copia, datos de demostración): se conserva lo ya calculado.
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
  -- H3: el cierre de un enfriamiento no puede ser anterior a su inicio.
  IF NEW.related_record_id IS NOT NULL THEN
    SELECT r.effective_at INTO start_at FROM public.records r
     WHERE r.id = NEW.related_record_id AND r.organization_id = NEW.organization_id;
  END IF;
  IF obs > NEW.created_at + interval '2 minutes' OR (start_at IS NOT NULL AND obs < start_at) THEN
    NEW.offline_status := 'inconsistent';
    NEW.observed_at := NULL;
    NEW.effective_at := NEW.created_at;
  ELSIF obs < NEW.created_at - pg_catalog.make_interval(hours => win) THEN
    NEW.offline_status := 'late';
    NEW.observed_at := NULL;
    NEW.effective_at := NEW.created_at;
  ELSE
    NEW.offline_status := 'ok';
    NEW.observed_at := LEAST(obs, NEW.created_at);
    NEW.effective_at := NEW.observed_at;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
