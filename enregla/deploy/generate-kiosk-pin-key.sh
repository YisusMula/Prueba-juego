#!/bin/sh
# =============================================================================
# EnRegla — clave de la tablet sin conexión (2C, H5): genera deploy/secrets/kiosk-pin.env con
# KIOSK_PIN_PRIVATE_KEY, la clave PRIVADA RSA (3072 bits) con la que el servidor descifra el PIN que la
# tablet guarda cifrado en su cola sin conexión (la tablet solo tiene la clave pública: no puede leerlo).
# Solo la lee la app. Uso (desde enregla/):  sh deploy/generate-kiosk-pin-key.sh
# No sobrescribe un fichero existente. Rotación: docs/OPERACIONES.md, apartado 14.
# =============================================================================
set -eu
cd "$(dirname "$0")/secrets"
umask 077
if [ -e kiosk-pin.env ]; then
  echo "deploy/secrets/kiosk-pin.env ya existe: no se toca nada." >&2
  exit 1
fi
command -v openssl >/dev/null 2>&1 || { echo "Error: openssl no está instalado; no se ha creado nada." >&2; exit 1; }
# N5: sin ocultar los errores de openssl y sin escribir una clave vacía si falla.
ERR="$(mktemp)"
trap 'rm -f "$ERR" kiosk-pin.env.tmp' EXIT
PEM="$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 2>"$ERR")" || { cat "$ERR" >&2; echo "Error: openssl no ha podido generar la clave; no se ha creado nada." >&2; exit 1; }
case "$PEM" in
  *"BEGIN PRIVATE KEY"*) ;;
  *) echo "Error: openssl no ha devuelto una clave privada; no se ha creado nada." >&2; exit 1 ;;
esac
# Una sola línea, con \n (dos caracteres) en lugar de cada salto de línea.
KEY="$(printf '%s\n' "$PEM" | tr '\n' '|' | sed 's/|/\\n/g')"
{
  echo "# Generado por deploy/generate-kiosk-pin-key.sh. Solo para la app (PIN cifrado de la tablet sin conexión)."
  printf 'KIOSK_PIN_PRIVATE_KEY="%s"\n' "$KEY"
} > kiosk-pin.env.tmp
mv kiosk-pin.env.tmp kiosk-pin.env
echo "Creado deploy/secrets/kiosk-pin.env (permisos 600). Guárdalo en tu gestor de contraseñas."
