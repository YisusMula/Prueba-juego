/**
 * Demo (2C, H5): par de claves RSA-OAEP de la «API» simulada, como el del servidor. La tablet cifra el
 * PIN de la cola sin conexión con la pública; demoFetch lo descifra antes de pasar la petición a la API
 * simulada (que es síncrona) y comprueba que esté ligado a ese registro, como el servidor.
 */
import { offlinePinBinding } from '@shared/schemas';

let publicB64: string | null = null;
let privateKey: CryptoKey | null = null;
const b64 = (b: ArrayBuffer) => {
  let s = '';
  for (const x of new Uint8Array(b)) s += String.fromCharCode(x);
  return btoa(s);
};

export const demoPinKeyReady: Promise<void> = (async () => {
  try {
    const kp = await crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, false, ['encrypt', 'decrypt']);
    privateKey = kp.privateKey;
    publicB64 = b64(await crypto.subtle.exportKey('spki', kp.publicKey));
  } catch {
    // sin WebCrypto (contexto no seguro): la tablet de la demo no guarda el PIN y el registro llega sin firma
  }
})();

export const demoPinPublicKey = () => publicB64;

/** Descifra el PIN: `null` si no se puede (llegará sin firma); 'mismatch' si no corresponde a este registro. */
export async function demoDecryptPin(enc: string, key: string, payload: { staffId: string; type: string; data: unknown }): Promise<string | null | 'mismatch'> {
  if (!privateKey) return null;
  try {
    const plain = new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, Uint8Array.from(atob(enc), (c) => c.charCodeAt(0))));
    const p = JSON.parse(plain) as { pin?: unknown; h?: unknown };
    if (typeof p.pin !== 'string' || p.h !== (await offlinePinBinding(key, payload))) return 'mismatch';
    return p.pin;
  } catch {
    return null;
  }
}
