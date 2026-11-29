-- 0013 · Evaluación 2 del bloque A de la fase 2.
-- N2: con las credenciales de la app, un registro sin user_id podía llevar un «anotado por» de texto
-- libre. El trigger lo anula salvo para el propietario (demostración y restauraciones).
CREATE OR REPLACE FUNCTION public.records_set_effective_at() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE o_org uuid; o_type text; o_eff timestamptz; bad_key text; s_type text; s_phase text; s_amends uuid;
        o_related uuid; o_phase text; o_staff uuid; o_staff_name text; uname text;
BEGIN
  IF pg_catalog.jsonb_typeof(NEW.data) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Los datos del registro deben ser un objeto' USING ERRCODE = 'check_violation';
  END IF;
  SELECT k INTO bad_key FROM pg_catalog.jsonb_object_keys(NEW.data) AS k
   WHERE pg_catalog.lower(k) IN ('supplierid', 'equipmentid', 'cleaningplanid', 'templateid', 'startrecordid')
     AND k NOT IN ('supplierId', 'equipmentId', 'cleaningPlanId', 'templateId', 'startRecordId')
   LIMIT 1;
  IF bad_key IS NOT NULL THEN
    RAISE EXCEPTION 'Clave de referencia con otra capitalización en los datos del registro: %', bad_key USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.data ? 'equipmentId' AND (NEW.data->>'equipmentId') IS DISTINCT FROM NEW.equipment_id::text THEN
    RAISE EXCEPTION 'El equipo del registro no coincide' USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NEW.data ? 'cleaningPlanId' AND (NEW.data->>'cleaningPlanId') IS DISTINCT FROM NEW.cleaning_plan_id::text THEN
    RAISE EXCEPTION 'El plan de limpieza del registro no coincide' USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF (NEW.data ? 'templateId' OR NEW.custom_template_id IS NOT NULL) AND (NEW.data->>'templateId') IS DISTINCT FROM NEW.custom_template_id::text THEN
    RAISE EXCEPTION 'La plantilla del registro no coincide' USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NEW.data ? 'supplierId' AND pg_catalog.jsonb_typeof(NEW.data->'supplierId') <> 'null' THEN
    IF pg_catalog.jsonb_typeof(NEW.data->'supplierId') <> 'string'
       OR (NEW.data->>'supplierId') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR NOT EXISTS (SELECT 1 FROM public.suppliers s WHERE s.organization_id = NEW.organization_id AND s.id = (NEW.data->>'supplierId')::uuid) THEN
      RAISE EXCEPTION 'El proveedor del registro no es de este local' USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;
  IF (NEW.data ? 'startRecordId' OR NEW.related_record_id IS NOT NULL) THEN
    IF (NEW.data->>'startRecordId') IS DISTINCT FROM NEW.related_record_id::text OR NEW.type <> 'enfriamiento' OR (NEW.data->>'phase') IS DISTINCT FROM 'fin' THEN
      RAISE EXCEPTION 'El enfriamiento al que cierra el registro no coincide' USING ERRCODE = 'foreign_key_violation';
    END IF;
    SELECT r.type::text, r.data->>'phase', r.amends_record_id INTO s_type, s_phase, s_amends
      FROM public.records r WHERE r.id = NEW.related_record_id AND r.organization_id = NEW.organization_id;
    IF s_type IS DISTINCT FROM 'enfriamiento' OR s_phase IS DISTINCT FROM 'inicio' OR s_amends IS NOT NULL THEN
      RAISE EXCEPTION 'Un cierre solo puede enlazar con el inicio de un enfriamiento del mismo local' USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;
  IF NEW.amends_record_id IS NULL THEN
    NEW.effective_at := NEW.created_at;
  ELSE
    SELECT r.organization_id, r.type::text, coalesce(r.effective_at, r.created_at), r.related_record_id, r.data->>'phase', r.staff_id, r.staff_name
      INTO o_org, o_type, o_eff, o_related, o_phase, o_staff, o_staff_name
      FROM public.records r WHERE r.id = NEW.amends_record_id;
    IF o_org IS DISTINCT FROM NEW.organization_id OR o_type IS DISTINCT FROM NEW.type::text THEN
      RAISE EXCEPTION 'Una enmienda solo puede corregir un registro del mismo local y tipo' USING ERRCODE = 'foreign_key_violation';
    END IF;
    -- H-M4: la corrección de un enfriamiento sigue siendo el mismo enfriamiento.
    IF NEW.type = 'enfriamiento' AND ((NEW.data->>'phase') IS DISTINCT FROM o_phase OR NEW.related_record_id IS DISTINCT FROM o_related) THEN
      RAISE EXCEPTION 'Una corrección de un enfriamiento debe ser del mismo enfriamiento y la misma fase' USING ERRCODE = 'foreign_key_violation';
    END IF;
    NEW.effective_at := coalesce(o_eff, NEW.created_at);
  END IF;
  -- H-M5: los nombres que se imprimen salen de la base de datos (salvo para el propietario: datos de
  -- demostración, restauraciones).
  IF NOT public.enregla_caller_is_owner() THEN
    IF NEW.user_id IS NOT NULL THEN
      SELECT u.name INTO uname FROM public.users u
        JOIN public.memberships m ON m.user_id = u.id AND m.organization_id = NEW.organization_id
       WHERE u.id = NEW.user_id;
      IF uname IS NULL THEN
        RAISE EXCEPTION 'El usuario del registro no es miembro del local' USING ERRCODE = 'check_violation';
      END IF;
      NEW.user_name := uname;
    ELSE
      -- Sin usuario no hay «anotado por»: un nombre libre no se puede atribuir a nadie (N2).
      NEW.user_name := NULL;
    END IF;
    IF NEW.staff_id IS NOT NULL THEN
      IF NEW.amends_record_id IS NOT NULL AND NEW.staff_id = o_staff THEN
        NEW.staff_name := o_staff_name;
      ELSE
        SELECT s.name INTO NEW.staff_name FROM public.staff s WHERE s.id = NEW.staff_id AND s.organization_id = NEW.organization_id;
      END IF;
    ELSE
      NEW.staff_name := NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
