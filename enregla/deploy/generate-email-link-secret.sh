#!/bin/sh
# =============================================================================
# EnRegla — clave de los enlaces de baja de los emails (B2): genera deploy/secrets/email-link.env con
# EMAIL_LINK_SECRET, la clave (48 caracteres aleatorios) con la que el servidor firma los enlaces de baja
# de un clic de los emails no esenciales. Es independiente de la del PIN de la tablet. Solo la lee la app.
# Uso (desde enregla/):  sh deploy/generate-email-link-secret.sh
# No sobrescribe un fichero existente. Rotación (invalida los enlaces de baja ya enviados salvo que se
# conserve la anterior en EMAIL_LINK_SECRET_PREVIOUS): docs/OPERACIONES.md, apartado 7.
# =============================================================================
set -eu
cd "$(dirname "$0")/secrets"
umask 077
if [ -e email-link.env ]; then
  echo "deploy/secrets/email-link.env ya existe: no se toca nada." >&2
  exit 1
fi
command -v openssl >/dev/null 2>&1 || { echo "Error: openssl no está instalado; no se ha creado nada." >&2; exit 1; }
trap 'rm -f email-link.env.tmp' EXIT
SECRET="$(openssl rand -base64 48 | tr -d '\n/+=' | cut -c1-48)"
if [ "${#SECRET}" -lt 32 ]; then
  echo "Error: openssl no ha devuelto una clave válida; no se ha creado nada." >&2
  exit 1
fi
{
  echo "# Generado por deploy/generate-email-link-secret.sh. Solo para la app (firma de los enlaces de baja)."
  echo "EMAIL_LINK_SECRET=$SECRET"
  echo "# Solo durante una rotación: la clave anterior (los enlaces de baja ya enviados siguen valiendo)."
  echo "# EMAIL_LINK_SECRET_PREVIOUS="
} > email-link.env.tmp
mv email-link.env.tmp email-link.env
echo "Creado deploy/secrets/email-link.env (permisos 600). Guárdalo en tu gestor de contraseñas."
