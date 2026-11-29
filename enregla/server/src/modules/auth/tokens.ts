import { sql, type Transaction } from 'kysely';
import type { AppDeps } from '../../http/context.js';
import type { DB } from '../../db/index.js';
import type { Database } from '../../db/types.js';
import type { EmailTokenPurpose } from '../../db/types.js';
import { isWellFormedToken, randomToken, sha256 } from '../../lib/crypto.js';

export const TOKEN_TTL_MS: Record<EmailTokenPurpose, number> = {
  verify_email: 24 * 3600 * 1000,
  password_reset: 3600 * 1000,
  email_change: 24 * 3600 * 1000,
  // N1: lo emite una verificación no ligada al navegador del registro para crear la contraseña en ese paso.
  password_setup: 30 * 60 * 1000,
};

/**
 * N3: la vinculación con el navegador del registro (la cookie y su hash en el enlace) dura 2 horas desde
 * el registro. Pasado ese plazo el enlace (de 24 h) se comporta como abierto en otro navegador.
 */
export const BROWSER_BINDING_TTL_MS = 2 * 3600 * 1000;

type Executor = DB | Transaction<Database>;

/**
 * Crea un token de un solo uso (256 bits, guardado hasheado) e invalida los anteriores del mismo propósito.
 * `browserBindingHash` (solo `verify_email`, A1/A2): hash de la cookie del navegador en que se hizo el
 * registro; la vinculación caduca a las BROWSER_BINDING_TTL_MS (N3). Si no se indica, un nuevo enlace de
 * verificación (reenvío, registro repetido, login sin verificar) CONSERVA la del enlace pendiente anterior,
 * con su mismo plazo: sigue iniciando sesión solo en aquel navegador y no lo alarga.
 */
export async function createEmailToken(
  deps: AppDeps,
  userId: string,
  purpose: EmailTokenPurpose,
  newEmail: string | null = null,
  opts: { browserBindingHash?: string } = {},
): Promise<string> {
  return deps.db.transaction().execute((trx) => createEmailTokenIn(trx, userId, purpose, newEmail, opts));
}

/** Igual que createEmailToken, dentro de una transacción que ya está abierta. */
export async function createEmailTokenIn(
  trx: Executor,
  userId: string,
  purpose: EmailTokenPurpose,
  newEmail: string | null = null,
  opts: { browserBindingHash?: string } = {},
): Promise<string> {
  const token = randomToken();
  let binding: { browser_binding_hash: string | null; browser_binding_expires_at: Date | null } = { browser_binding_hash: null, browser_binding_expires_at: null };
  if (purpose === 'verify_email') {
    if (opts.browserBindingHash) {
      binding = { browser_binding_hash: opts.browserBindingHash, browser_binding_expires_at: new Date(Date.now() + BROWSER_BINDING_TTL_MS) };
    } else {
      binding =
        (await trx
          .selectFrom('email_tokens')
          .select(['browser_binding_hash', 'browser_binding_expires_at'])
          .where('user_id', '=', userId)
          .where('purpose', '=', purpose)
          .where('used_at', 'is', null)
          .where('browser_binding_hash', 'is not', null)
          .orderBy('created_at', 'desc')
          .limit(1)
          .executeTakeFirst()) ?? binding;
    }
  }
  await trx
    .updateTable('email_tokens')
    .set({ used_at: sql<Date>`now()` })
    .where('user_id', '=', userId)
    .where('purpose', '=', purpose)
    .where('used_at', 'is', null)
    .execute();
  await trx
    .insertInto('email_tokens')
    .values({
      user_id: userId,
      purpose,
      token_hash: sha256(token),
      new_email: newEmail,
      ...binding,
      expires_at: new Date(Date.now() + TOKEN_TTL_MS[purpose]),
    })
    .execute();
  return token;
}

export interface TokenRow {
  id: string;
  user_id: string;
  new_email: string | null;
  browser_binding_hash: string | null;
  /** La vinculación con el navegador del registro sigue en plazo (N3). */
  binding_live: boolean;
}

const bindingLive = sql<boolean>`coalesce(browser_binding_expires_at > now(), false)`.as('binding_live');

/** Busca un token válido sin consumirlo. */
export async function peekEmailToken(deps: AppDeps, token: string, purpose: EmailTokenPurpose): Promise<TokenRow | null> {
  if (!isWellFormedToken(token)) return null;
  const row = await deps.db
    .selectFrom('email_tokens')
    .select(['id', 'user_id', 'new_email', 'browser_binding_hash', bindingLive])
    .where('token_hash', '=', sha256(token))
    .where('purpose', '=', purpose)
    .where('used_at', 'is', null)
    .where('expires_at', '>', sql<Date>`now()`)
    .executeTakeFirst();
  return row ?? null;
}

/** Consume el token de forma atómica (un solo uso). Devuelve null si no es válido. */
export async function consumeEmailToken(deps: AppDeps, token: string, purpose: EmailTokenPurpose): Promise<TokenRow | null> {
  if (!isWellFormedToken(token)) return null;
  const row = await deps.db
    .updateTable('email_tokens')
    .set({ used_at: sql<Date>`now()` })
    .where('token_hash', '=', sha256(token))
    .where('purpose', '=', purpose)
    .where('used_at', 'is', null)
    .where('expires_at', '>', sql<Date>`now()`)
    .returning(['id', 'user_id', 'new_email', 'browser_binding_hash', bindingLive])
    .executeTakeFirst();
  return row ?? null;
}

/**
 * Anula TODOS los tokens pendientes del usuario (cambio de email, restablecimiento,
 * verificación). Se llama al restablecer o cambiar la contraseña: un tercero que conocía
 * la contraseña antigua no puede completar después un cambio de email que dejó pedido.
 */
export async function invalidateUserTokens(db: Executor, userId: string): Promise<number> {
  const r = await db
    .updateTable('email_tokens')
    .set({ used_at: sql<Date>`now()` })
    .where('user_id', '=', userId)
    .where('used_at', 'is', null)
    .executeTakeFirst();
  return Number(r.numUpdatedRows);
}
