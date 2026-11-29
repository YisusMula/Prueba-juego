import { useMemo } from 'react';
import { useAccount, orgApi } from '@/api/queries';
import { api, ApiError } from '@/api/client';
import type { Account } from '@/api/types';
import { getQueue, queueOwners, webOwner, type OfflineQueue, type Sender } from '@/lib/offlineQueue';

/** Cola de la web del usuario con sesión EN ESTE LOCAL (2C). null mientras no se sabe quién es. */
export function useWebQueue(orgId: string): OfflineQueue | null {
  const account = useAccount();
  const uid = account.data?.user.id;
  return useMemo(() => (uid && orgId ? getQueue(webOwner(uid, orgId)) : null), [uid, orgId]);
}

/**
 * Envío de un registro de la cola web: misma ruta, sesión y CSRF que cualquier otro alta. H1: antes de
 * cada envío se comprueba con el servidor de quién es la sesión (otra pestaña puede haber cerrado sesión y
 * entrado otra persona), y el envío lleva `X-Queue-Owner`: si la sesión no es del dueño, el servidor
 * responde 409 QUEUE_OWNER_MISMATCH y no guarda nada; el registro espera a su dueño.
 */
export const webSender =
  (orgId: string, ownerId: string): Sender =>
  async (item, meta) => {
    const acc = await api.get<Account>('/api/account', { silentAuth: true });
    if (acc.user.id !== ownerId) {
      throw new ApiError(409, 'QUEUE_OWNER_MISMATCH', 'Este registro lo anotó otra cuenta en este dispositivo: se enviará cuando vuelva a entrar esa persona.');
    }
    return orgApi(orgId).createRecord({ type: item.type, data: item.data, staffId: item.staffId, ...meta }, item.id, ownerId);
  };

/** Registros sin enviar de un usuario en este dispositivo (todos sus locales). */
export async function pendingForUser(userId: string): Promise<number> {
  let n = 0;
  for (const owner of await queueOwners(`web:${userId}:`)) {
    const q = getQueue(owner);
    await q.ready;
    n += q.pending().length;
  }
  return n;
}
