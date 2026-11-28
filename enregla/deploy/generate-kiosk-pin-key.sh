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
# Una sola línea, con \n (dos caracteres) en lugar de cada salto de línea.
KEY="$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 2>/dev/null | tr '\n' '|' | sed 's/|/\\n/g')"
{
  echo "# Generado por deploy/generate-kiosk-pin-key.sh. Solo para la app (PIN cifrado de la tablet sin conexión)."
  printf 'KIOSK_PIN_PRIVATE_KEY="%s"\n' "$KEY"
} > kiosk-pin.env
echo "Creado deploy/secrets/kiosk-pin.env (permisos 600). Guárdalo en tu gestor de contraseñas."
