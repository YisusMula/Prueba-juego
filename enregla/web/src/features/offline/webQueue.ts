import { useMemo } from 'react';
import { useAccount, orgApi } from '@/api/queries';
import { getQueue, queueOwners, webOwner, type OfflineQueue, type Sender } from '@/lib/offlineQueue';

/** Cola de la web del usuario con sesión EN ESTE LOCAL (2C). null mientras no se sabe quién es. */
export function useWebQueue(orgId: string): OfflineQueue | null {
  const account = useAccount();
  const uid = account.data?.user.id;
  return useMemo(() => (uid && orgId ? getQueue(webOwner(uid, orgId)) : null), [uid, orgId]);
}

/** Envío de un registro de la cola web: misma ruta, sesión y CSRF que cualquier otro alta. */
export const webSender =
  (orgId: string): Sender =>
  (item, meta) =>
    orgApi(orgId).createRecord({ type: item.type, data: item.data, staffId: item.staffId, ...meta }, item.id);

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
