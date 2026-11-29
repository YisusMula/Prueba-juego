-- EnRegla: segunda evaluación del bloque C (N1, N3). Migración ADITIVA: solo relaja restricciones y añade
-- una columna que admite NULL; el código anterior sigue funcionando (una contraseña NULL no coincide con
-- ninguna, y `password_setup` es un propósito que el código anterior nunca crea).
--
--  * users.password_hash   admite NULL = la cuenta NO tiene contraseña y nadie puede entrar con una (N1).
--                          Lo deja así una verificación del email que no viene del navegador del registro:
--                          la contraseña la eligió quien registró la cuenta, que puede no ser el dueño del
--                          buzón. El dueño del buzón fija una nueva con el token `password_setup`.
--  * email_tokens.purpose  nuevo valor `password_setup`: token de un solo uso (30 min, guardado con hash)
--                          que emite esa verificación para crear la contraseña en el mismo paso.
--  * email_tokens.browser_binding_expires_at   fin de la vinculación con el navegador del registro (N3):
--                          2 horas desde el registro, como la cookie. Pasado ese plazo el enlace se trata
--                          como no ligado aunque el navegador presente la cookie. Los enlaces reenviados
--                          heredan el plazo del registro (no lo alargan). NULL = vinculación no válida: los
--                          enlaces ligados creados antes de esta migración pasan a comportarse como no ligados.

ALTER TABLE public.users ALTER COLUMN password_hash DROP NOT NULL;

DO $$
DECLARE c text;
BEGIN
  FOR c IN
    SELECT con.conname FROM pg_constraint con
    WHERE con.conrelid = 'public.email_tokens'::regclass AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) LIKE '%purpose%'
  LOOP
    EXECUTE format('ALTER TABLE public.email_tokens DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
ALTER TABLE public.email_tokens ADD CONSTRAINT email_tokens_purpose_check
  CHECK (purpose IN ('verify_email', 'password_reset', 'email_change', 'password_setup'));

ALTER TABLE public.email_tokens ADD COLUMN IF NOT EXISTS browser_binding_expires_at timestamptz;
