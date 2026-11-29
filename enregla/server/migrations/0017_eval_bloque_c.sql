-- EnRegla: correcciones de la evaluación del bloque C. Migración ADITIVA: una columna que admite NULL y una
-- tabla nueva; el código anterior sigue funcionando.
--
--  * email_tokens.browser_binding_hash   SHA-256 (hex) del valor aleatorio de la cookie de registro
--                          (`__Host-enregla_verify`, HttpOnly, SameSite=Strict) que se fijó en el navegador
--                          donde se hizo el registro (A1/A2). El enlace de verificación solo inicia sesión
--                          si se abre en ese navegador; en cualquier otro confirma el email y pide la
--                          contraseña. NULL: el enlace no inicia sesión en ningún navegador.
--  * email_link_unsubscribes  última baja hecha con el enlace de un email (persona y categoría). Con el
--                          token del enlace solo se puede volver a activar esa categoría durante 15 minutos
--                          después de esa baja (el «deshacer» de la página /baja, B3); después, en Ajustes.
--                          La tabla es normal para la app (leer, añadir, cambiar y borrar sus filas).

ALTER TABLE public.email_tokens ADD COLUMN IF NOT EXISTS browser_binding_hash text
  CHECK (browser_binding_hash IS NULL OR browser_binding_hash ~ '^[0-9a-f]{64}$');

CREATE TABLE IF NOT EXISTS public.email_link_unsubscribes (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  category text NOT NULL CHECK (category IN ('trial', 'alerts', 'summary', 'reminders')),
  unsubscribed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, category)
);
