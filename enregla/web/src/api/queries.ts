import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, qs } from './client';
import { setWebUser, webScope, withOfflineCopy } from '@/lib/offlineCache';
import type {
  Account,
  AppRecord,
  AuditEvent,
  Billing,
  CleaningPlan,
  Compliance,
  CustomTemplate,
  Device,
  Dish,
  Equipment,
  Invitation,
  Member,
  Organization,
  Page,
  PublicMenuSettings,
  RecordDetail,
  RecordType,
  Staff,
  Supplier,
  TemplateSuggestion,
  TodayTasks,
  Verification,
  VerificationSnapshot,
} from './types';

export const keys = {
  account: ['account'] as const,
  orgs: ['orgs'] as const,
  org: (orgId: string) => ['org', orgId] as const,
  orgScoped: (orgId: string, ...rest: unknown[]) => ['org', orgId, ...rest] as const,
};

const base = (orgId: string) => `/api/orgs/${orgId}`;

export function useAccount() {
  return useQuery({
    queryKey: keys.account,
    // 2C: sin conexión, la copia de la cuenta del usuario que tiene la sesión en este navegador.
    queryFn: withOfflineCopy(webScope, 'account', async () => {
      const a = await api.get<Account>('/api/account', { silentAuth: true });
      await setWebUser(a.user.id);
      return a;
    }),
    networkMode: 'offlineFirst',
    retry: false,
    staleTime: 60_000,
  });
}

export function useOrg(orgId: string, enabled = true) {
  return useQuery({
    enabled: enabled && !!orgId,
    queryKey: keys.org(orgId),
    queryFn: withOfflineCopy(webScope, `org:${orgId}`, () => api.get<{ organization: Organization }>(base(orgId)).then((r) => r.organization)),
    networkMode: 'offlineFirst',
    staleTime: 30_000,
  });
}

/**
 * «Hoy» siempre se refresca al volver a la pestaña o a la app (foco/visibilidad) y al recuperar la
 * conexión, aunque los datos sean recientes: otra persona puede haber hecho tareas mientras tanto.
 */
export const TODAY_REFRESH = { staleTime: 0, refetchOnWindowFocus: 'always', refetchOnReconnect: 'always' } as const;

export function useToday(orgId: string) {
  return useQuery({
    queryKey: keys.orgScoped(orgId, 'today'),
    queryFn: withOfflineCopy(webScope, `today:${orgId}`, () => api.get<TodayTasks>(`${base(orgId)}/tasks/today`)),
    networkMode: 'offlineFirst',
    refetchInterval: 60_000,
    ...TODAY_REFRESH,
  });
}

export function useCompliance(orgId: string, from: string, to: string, enabled = true) {
  return useQuery({
    queryKey: keys.orgScoped(orgId, 'compliance', from, to),
    queryFn: () => api.get<Compliance>(`${base(orgId)}/tasks/compliance${qs({ from, to })}`),
    enabled,
    placeholderData: keepPreviousData,
  });
}

/** Lista completa de un recurso de configuración (pagina internamente hasta el final; límite de seguridad 10 páginas). */
async function fetchAll<T>(url: string): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 10; i++) {
    const sep = url.includes('?') ? '&' : '?';
    const page: Page<T> = await api.get<Page<T>>(`${url}${sep}limit=200${cursor ? `&cursor=${cursor}` : ''}`);
    out.push(...page.items);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return out;
}

export function useStaff(orgId: string) {
  return useQuery({ queryKey: keys.orgScoped(orgId, 'staff'), queryFn: withOfflineCopy(webScope, `staff:${orgId}`, () => fetchAll<Staff>(`${base(orgId)}/staff`)), networkMode: 'offlineFirst' });
}
export function useEquipment(orgId: string) {
  return useQuery({ queryKey: keys.orgScoped(orgId, 'equipment'), queryFn: withOfflineCopy(webScope, `equipment:${orgId}`, () => fetchAll<Equipment>(`${base(orgId)}/equipment`)), networkMode: 'offlineFirst' });
}
export function useCleaningPlans(orgId: string) {
  return useQuery({ queryKey: keys.orgScoped(orgId, 'cleaning-plans'), queryFn: withOfflineCopy(webScope, `cleaning-plans:${orgId}`, () => fetchAll<CleaningPlan>(`${base(orgId)}/cleaning-plans`)), networkMode: 'offlineFirst' });
}
export function useSuppliers(orgId: string) {
  return useQuery({ queryKey: keys.orgScoped(orgId, 'suppliers'), queryFn: withOfflineCopy(webScope, `suppliers:${orgId}`, () => fetchAll<Supplier>(`${base(orgId)}/suppliers`)), networkMode: 'offlineFirst' });
}
export function useDevices(orgId: string) {
  return useQuery({ queryKey: keys.orgScoped(orgId, 'devices'), queryFn: () => fetchAll<Device>(`${base(orgId)}/devices`) });
}
export function useDishes(orgId: string) {
  return useQuery({ queryKey: keys.orgScoped(orgId, 'dishes'), queryFn: () => fetchAll<Dish>(`${base(orgId)}/dishes`) });
}
export function useMembers(orgId: string) {
  return useQuery({ queryKey: keys.orgScoped(orgId, 'members'), queryFn: () => api.get<Page<Member>>(`${base(orgId)}/members`).then((p) => p.items) });
}
export function useInvitations(orgId: string, enabled: boolean) {
  return useQuery({
    queryKey: keys.orgScoped(orgId, 'invitations'),
    queryFn: () => api.get<Page<Invitation>>(`${base(orgId)}/invitations`).then((p) => p.items),
    enabled,
  });
}
export function usePublicMenuSettings(orgId: string) {
  return useQuery({
    queryKey: keys.orgScoped(orgId, 'public-menu'),
    queryFn: () => api.get<{ publicMenu: PublicMenuSettings }>(`${base(orgId)}/public-menu`).then((r) => r.publicMenu),
  });
}
export function useBilling(orgId: string) {
  return useQuery({ queryKey: keys.orgScoped(orgId, 'billing'), queryFn: () => api.get<Billing>(`${base(orgId)}/billing`) });
}
export function useMembership(orgId: string) {
  return useQuery({
    queryKey: keys.orgScoped(orgId, 'membership'),
    queryFn: () => api.get<{ role: string; dailyReminder: boolean; weeklyReviewReminder?: boolean }>(`${base(orgId)}/membership`),
  });
}
export type EmailPrefs = { trial: boolean; alerts: boolean; summary: boolean; reminders: boolean };
/** 2E: preferencias de emails no esenciales de la persona (Ajustes → Cuenta). */
export function useEmailPrefs() {
  return useQuery({ queryKey: ['email-prefs'] as const, queryFn: () => api.get<{ preferences: EmailPrefs }>('/api/account/email-preferences').then((r) => r.preferences) });
}

export type FirstStepKey = 'temperature' | 'tablet' | 'allergens' | 'pdf';
export type FirstSteps = { steps: { key: FirstStepKey; done: boolean; optional: boolean }[]; hidden: boolean; completed: boolean };
/** 2D.2: primeros pasos del local (se marcan solos según lo que se ha hecho). */
export function useFirstSteps(orgId: string, enabled = true) {
  return useQuery({
    enabled,
    queryKey: keys.orgScoped(orgId, 'first-steps'),
    queryFn: () => api.get<FirstSteps>(`${base(orgId)}/first-steps`),
    staleTime: 0,
    refetchOnWindowFocus: 'always',
  });
}

/** Registros personalizados del local (activos y desactivados) y plantillas sugeridas. */
export function useCustomTemplates(orgId: string) {
  return useQuery({
    queryKey: keys.orgScoped(orgId, 'custom-templates'),
    queryFn: withOfflineCopy(webScope, `custom-templates:${orgId}`, () => api.get<{ items: CustomTemplate[]; suggestions: TemplateSuggestion[] }>(`${base(orgId)}/custom-templates`)),
    networkMode: 'offlineFirst',
  });
}
/** Verificaciones del responsable que se solapan con [from, to]. */
export function useVerifications(orgId: string, from: string, to: string, enabled = true) {
  return useQuery({
    queryKey: keys.orgScoped(orgId, 'verifications', from, to),
    queryFn: () => api.get<{ items: Verification[] }>(`${base(orgId)}/verifications${qs({ from, to })}`).then((r) => r.items),
    enabled,
  });
}

/** Foto del periodo antes de verificarlo (H-M1): huecos, alertas sin acción, enfriamientos sin cerrar. */
export function useVerificationPreview(orgId: string, from: string, to: string, enabled = true) {
  return useQuery({
    queryKey: keys.orgScoped(orgId, 'verifications', 'preview', from, to),
    queryFn: () => api.get<VerificationSnapshot>(`${base(orgId)}/verifications/preview${qs({ from, to })}`),
    enabled,
  });
}

export type RecordFilters = { type?: RecordType | ''; from?: string; to?: string; alert?: 'true' | 'false' | ''; equipmentId?: string; staffId?: string };

export function useRecords(orgId: string, filters: RecordFilters, pageSize = 25, enabled = true) {
  return useInfiniteQuery({
    enabled,
    queryKey: keys.orgScoped(orgId, 'records', filters),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => api.get<Page<AppRecord>>(`${base(orgId)}/records${qs({ ...filters, limit: pageSize, cursor: pageParam })}`),
    getNextPageParam: (last) => last.nextCursor,
  });
}

export function useRecord(orgId: string, recordId: string) {
  return useQuery({ queryKey: keys.orgScoped(orgId, 'record', recordId), queryFn: () => api.get<RecordDetail>(`${base(orgId)}/records/${recordId}`) });
}

export function useAudit(orgId: string) {
  return useInfiniteQuery({
    queryKey: keys.orgScoped(orgId, 'audit'),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => api.get<Page<AuditEvent>>(`${base(orgId)}/audit${qs({ limit: 30, cursor: pageParam })}`),
    getNextPageParam: (last) => last.nextCursor,
  });
}

/** Mutación genérica dentro de un local que invalida las consultas del local al terminar. */
export function useOrgMutation<TVars, TResult = unknown>(orgId: string, fn: (vars: TVars) => Promise<TResult>, invalidate: unknown[][] = [[]]) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: async () => {
      await Promise.all(invalidate.map((k) => qc.invalidateQueries({ queryKey: ['org', orgId, ...k] })));
    },
  });
}

export const orgApi = (orgId: string) => ({
  base: base(orgId),
  /** `idempotencyKey`: la misma en los reintentos del mismo registro (API §1.7). 200 y 201 son éxito. */
  /** 2C: desde la cola sin conexión, con `offline`, `clientRecordedAt` y `clientSentAt` (hora del dispositivo). */
  createRecord: (body: { type: RecordType; data: unknown; staffId?: string | null; offline?: true; clientRecordedAt?: string; clientSentAt?: string }, idempotencyKey?: string, queueOwner?: string) =>
    api
      .post<{ record: AppRecord }>(`${base(orgId)}/records`, body, { idempotencyKey, ...(queueOwner ? { headers: { 'X-Queue-Owner': queueOwner } } : {}) })
      .then((r) => r.record),
  amend: (recordId: string, body: { reason: string; data: unknown; staffId?: string | null }, idempotencyKey?: string) =>
    api.post<{ record: AppRecord }>(`${base(orgId)}/records/${recordId}/amendments`, body, { idempotencyKey }).then((r) => r.record),
});
