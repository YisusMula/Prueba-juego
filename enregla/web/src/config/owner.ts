/**
 * «Quién está detrás» (portada): nombre, ciudad y foto opcional del titular, de variables de compilación
 * (VITE_OWNER_NAME, VITE_OWNER_CITY, VITE_OWNER_PHOTO_URL). El contacto es VITE_SUPPORT_EMAIL (config/legal).
 * Si falta un dato obligatorio se muestra un marcador resaltado; el build de producción falla sin ellos
 * (salvo VITE_ALLOW_PLACEHOLDER_LEGAL=true, solo para pruebas). Nunca se inventan testimonios ni cifras.
 */
const env = import.meta.env as Record<string, string | undefined>;
const read = (key: string): string | null => {
  const v = env[key]?.trim();
  return v ? v : null;
};

export type OwnerKey = 'name' | 'city';

export const OWNER: Record<OwnerKey, { value: string | null; placeholder: string }> = {
  name: { value: read('VITE_OWNER_NAME'), placeholder: 'Tu nombre' },
  city: { value: read('VITE_OWNER_CITY'), placeholder: 'Tu ciudad' },
};

/** Foto opcional: ruta del MISMO origen (p. ej. /fundador.jpg en web/public); la CSP no admite imágenes externas. */
export const OWNER_PHOTO_URL: string | null = (() => {
  const v = read('VITE_OWNER_PHOTO_URL');
  return v && /^\/(?!\/)/.test(v) ? v : null;
})();
