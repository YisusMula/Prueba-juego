import { announceSession } from '@/lib/sessionChannel';
import { forgetWebUser } from '@/lib/offlineCache';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { AUDIT_EVENT_LABELS, LIMITS, TIMEZONE_LABELS, changeEmailBody, createDeviceBody, inviteBody, timezoneLabel, updateAccountBody } from '@shared/schemas';
import { api, errorMessage, isApiError } from '@/api/client';
import { keys, useAccount, useEmailPrefs, useAudit, useBilling, useDevices, useInvitations, useMembers, useMembership } from '@/api/queries';
import type { Billing, Device, Organization, Role } from '@/api/types';
import { useOrgContext } from '@/hooks/useOrgContext';
import { useDocumentTitle } from '@/hooks/useDocumentTitle';
import { LogoutButton } from '@/layouts/OrgLayout';
import { Button, LinkButton } from '@/components/ui/Button';
import { Badge, Callout, EmptyState, ErrorState, LoadingBlock, Skeleton } from '@/components/ui/Feedback';
import { Card, PageHeader, SectionTitle } from '@/components/ui/Layout';
import { Field, Input, PasswordInput, Select, Switch, zodToFieldErrors } from '@/components/ui/Form';
import { ConfirmDialog, Dialog, useToast } from '@/components/ui/Overlay';
import { QrCode } from '@/components/ui/QrCode';
import { Icon, type IconName } from '@/components/icons/Icon';
import { CleaningManager, EquipmentManager, StaffManager, SupplierManager } from '@/features/ConfigLists';
import { PasswordMeter } from '@/features/PasswordMeter';
import { EstablishmentForm, ReferenceValuesForm } from '@/features/EstablishmentForm';
import { DownloadButton } from '@/features/DownloadButton';
import { STATUS_LABELS, WriteGuard, deletionDate } from '@/features/SubscriptionBanner';
import { SUPPORT_EMAIL } from '@/config/legal';
import { formatDateTime, formatEuros, formatLocalDate, plural, relativeDays } from '@/lib/format';
import { checkPasswordPolicy } from '@shared/schemas';
import { storage } from '@/lib/storage';
import { cn } from '@/lib/cn';
import { copyText } from '@/lib/clipboard';
import { hasPlatformNote, platform, PlatformNote } from '@/lib/platform';

function BackLink() {
  const { path } = useOrgContext();
  return (
    <Link to={path('ajustes')} className="mb-3 inline-flex min-h-11 items-center gap-1 font-semibold text-ink-muted hover:text-ink lg:hidden">
      <Icon name="chevronLeft" size={20} /> Ajustes
    </Link>
  );
}

function SettingsShell({ title, subtitle, children, actions }: { title: string; subtitle?: ReactNode; children: ReactNode; actions?: ReactNode }) {
  useDocumentTitle(title);
  return (
    <>
      <BackLink />
      <PageHeader title={title} subtitle={subtitle} actions={actions} />
      {children}
    </>
  );
}

function OwnerOnly({ children }: { children: ReactNode }) {
  const { isOwner } = useOrgContext();
  if (isOwner) return <>{children}</>;
  return (
    <Callout tone="info" icon="lock" title="Solo para propietarios">
      Esta sección solo la puede gestionar la persona propietaria del local.
    </Callout>
  );
}

// ===========================================================================
// HUB
// ===========================================================================
type HubItem = { to: string; icon: IconName; title: string; text: string; owner?: boolean; external?: boolean };

export function SettingsHubPage() {
  const { path, isOwner, org } = useOrgContext();
  useDocumentTitle('Ajustes');
  const groups: { title: string; items: HubItem[] }[] = [
    {
      title: 'Tu local',
      items: [
        { to: 'ajustes/local', icon: 'store', title: 'Datos y recordatorios', text: 'Nombre, datos para el PDF (NIF, RGSEAA), referencias y avisos' },
        { to: 'ajustes/equipos', icon: 'thermometer', title: 'Equipos', text: 'Cámaras, congeladores, vitrinas y freidoras' },
        { to: 'ajustes/limpieza', icon: 'sparkles', title: 'Planes de limpieza', text: 'Zonas y frecuencias' },
        { to: 'ajustes/proveedores', icon: 'truck', title: 'Proveedores', text: 'Para las recepciones de mercancía' },
        { to: 'ajustes/registros', icon: 'clipboard', title: 'Registros personalizados', text: 'Agua, termómetros, mantenimiento y tus propios controles' },
        { to: 'alergenos', icon: 'utensils', title: 'Carta de alérgenos', text: 'Platos, QR y versión imprimible' },
      ],
    },
    {
      title: 'Personas y dispositivos',
      items: [
        { to: 'ajustes/personal', icon: 'users', title: 'Personal y PIN', text: 'Quién firma en la cocina' },
        { to: 'ajustes/cocina', icon: 'tablet', title: 'Dispositivos de cocina', text: 'Vincular o desvincular tablets' },
        { to: 'ajustes/equipo', icon: 'user', title: 'Encargados e invitaciones', text: 'Quién gestiona el local' },
      ],
    },
    {
      title: 'Cuenta y suscripción',
      items: [
        { to: 'facturacion', icon: 'card', title: 'Facturación', text: STATUS_LABELS[org.subscription.status], owner: true },
        { to: 'informes', icon: 'report', title: 'Informes', text: 'PDF y CSV para la inspección' },
        { to: 'ajustes/auditoria', icon: 'shield', title: 'Registro de actividad', text: 'Quién hizo qué y cuándo', owner: true },
        { to: 'ajustes/datos', icon: 'download', title: 'Exportar o eliminar datos', text: 'Copia completa y baja del local', owner: true },
        { to: 'ajustes/cuenta', icon: 'key', title: 'Mi cuenta', text: 'Nombre, email, contraseña y sesiones' },
      ],
    },
  ];
  return (
    <>
      <PageHeader title="Ajustes" subtitle={org.name} />
      <div className="space-y-7">
        {groups.map((g) => (
          <section key={g.title} aria-labelledby={`g-${g.title}`}>
            <h2 id={`g-${g.title}`} className="mb-2 text-sm font-bold tracking-wide text-ink-muted uppercase">
              {g.title}
            </h2>
            <ul className="grid gap-2 sm:grid-cols-2">
              {g.items
                .filter((i) => !i.owner || isOwner)
                .map((i) => (
                  <li key={i.to}>
                    <Link to={path(i.to)} className="flex min-h-18 items-center gap-3 rounded-2xl border border-line bg-surface p-4 shadow-card hover:border-brand">
                      <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-brand-soft text-brand-strong dark:text-brand">
                        <Icon name={i.icon} size={22} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block font-bold">{i.title}</span>
                        <span className="block text-sm text-ink-muted">{i.text}</span>
                      </span>
                      <Icon name="chevronRight" className="shrink-0 text-ink-muted" />
                    </Link>
                  </li>
                ))}
            </ul>
          </section>
        ))}
        <div className="grid gap-2 sm:grid-cols-2 lg:hidden">
          <LinkButton to="/cocina" variant="secondary" size="lg" icon="chef">
            Abrir modo cocina
          </LinkButton>
          <LogoutButton size="lg" />
        </div>
      </div>
    </>
  );
}

// ===========================================================================
// DATOS DEL LOCAL
// ===========================================================================
// Nombres legibles, sin jerga técnica («Europe/Madrid» → «Hora peninsular y de Baleares»).
const COMMON_TIMEZONES = (['Europe/Madrid', 'Atlantic/Canary', 'Africa/Ceuta', 'Europe/Lisbon', 'Europe/Andorra'] as const).map(
  (tz) => [tz, TIMEZONE_LABELS[tz] ?? timezoneLabel(tz)] as const,
);

export function OrgSettingsPage() {
  const { org, orgId, isOwner, readOnly } = useOrgContext();
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState(org.name);
  const [timezone, setTimezone] = useState(org.timezone);
  const [reminderEnabled, setReminderEnabled] = useState(org.reminderEnabled);
  const [reminderHour, setReminderHour] = useState(org.reminderHour);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const membership = useMembership(orgId);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return setError('Escribe el nombre del local');
    setError(null);
    setSaving(true);
    try {
      const r = await api.patch<{ organization: Organization }>(`/api/orgs/${orgId}`, { name: name.trim(), timezone, reminderEnabled, reminderHour });
      qc.setQueryData(keys.org(orgId), r.organization);
      await qc.invalidateQueries({ queryKey: keys.account });
      toast.show('Datos del local guardados');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const setPersonal = async (v: boolean) => {
    try {
      await api.patch(`/api/orgs/${orgId}/membership`, { dailyReminder: v });
      await qc.invalidateQueries({ queryKey: keys.orgScoped(orgId, 'membership') });
      toast.show(v ? 'Recibirás el recordatorio diario' : 'Ya no recibirás el recordatorio diario');
    } catch (err) {
      toast.show(errorMessage(err), 'bad');
    }
  };
  const setWeekly = async (v: boolean) => {
    try {
      await api.patch(`/api/orgs/${orgId}/membership`, { weeklyReviewReminder: v });
      await qc.invalidateQueries({ queryKey: keys.orgScoped(orgId, 'membership') });
      toast.show(v ? 'Recibirás el aviso semanal de revisión' : 'Ya no recibirás el aviso semanal de revisión');
    } catch (err) {
      toast.show(errorMessage(err), 'bad');
    }
  };

  const tzOptions: (readonly [string, string])[] = COMMON_TIMEZONES.some(([v]) => v === org.timezone)
    ? COMMON_TIMEZONES
    : [...COMMON_TIMEZONES, [org.timezone, timezoneLabel(org.timezone)] as const];

  return (
    <SettingsShell title="Datos y recordatorios">
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <SectionTitle>Datos del local</SectionTitle>
          {!isOwner ? (
            <OwnerOnly>{null}</OwnerOnly>
          ) : (
            <WriteGuard>
              <form onSubmit={save} noValidate className="space-y-4">
                <Field label="Nombre">
                  <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={LIMITS.orgName} />
                </Field>
                <Field label="Zona horaria" hint="Decide qué es «hoy» para las tareas y cómo se muestran las horas.">
                  <Select value={timezone} onChange={(e) => setTimezone(e.target.value)}>
                    {tzOptions.map(([v, l]) => (
                      <option key={v} value={v}>
                        {l}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Switch
                  checked={reminderEnabled}
                  onChange={setReminderEnabled}
                  label="Recordatorio diario por email"
                  description="Si a la hora indicada quedan tareas pendientes, se avisa a los encargados que lo tengan activado."
                />
                {reminderEnabled ? (
                  <Field label="Hora del recordatorio">
                    <Select value={reminderHour} onChange={(e) => setReminderHour(Number(e.target.value))}>
                      {Array.from({ length: 24 }, (_, h) => (
                        <option key={h} value={h}>
                          {String(h).padStart(2, '0')}:00
                        </option>
                      ))}
                    </Select>
                  </Field>
                ) : null}
                {error ? <Callout tone="bad" live="assertive">{error}</Callout> : null}
                <Button type="submit" loading={saving}>
                  Guardar cambios
                </Button>
              </form>
            </WriteGuard>
          )}
        </Card>
        <Card>
          <SectionTitle>Mis avisos</SectionTitle>
          {membership.isPending ? (
            <Skeleton className="h-14" />
          ) : membership.isError ? (
            <ErrorState error={membership.error} onRetry={() => void membership.refetch()} />
          ) : (
            <div className="space-y-4">
              <Switch
                checked={membership.data.dailyReminder}
                onChange={(v) => void setPersonal(v)}
                label="Quiero recibir el recordatorio diario"
                description={org.reminderEnabled ? 'Preferencia personal: solo te afecta a ti.' : 'El recordatorio del local está desactivado ahora mismo.'}
              />
              <Switch
                checked={membership.data.weeklyReviewReminder !== false}
                onChange={(v) => void setWeekly(v)}
                label="Avisarme los lunes si la semana pasada está sin revisar"
                description="En el mismo email del recordatorio, para marcarla como revisada en Informes."
              />
            </div>
          )}
          {readOnly ? <p className="mt-3 text-sm text-ink-muted">Esta preferencia se puede cambiar también en solo lectura.</p> : null}
        </Card>
        <Card id="establecimiento">
          <SectionTitle>Datos del establecimiento (PDF)</SectionTitle>
          {!isOwner ? (
            <OwnerOnly>{null}</OwnerOnly>
          ) : (
            <WriteGuard>
              <EstablishmentForm org={org} />
            </WriteGuard>
          )}
        </Card>
        <Card id="referencias">
          <SectionTitle>Valores de referencia</SectionTitle>
          {!isOwner ? (
            <OwnerOnly>{null}</OwnerOnly>
          ) : (
            <WriteGuard>
              <ReferenceValuesForm org={org} />
            </WriteGuard>
          )}
        </Card>
      </div>
    </SettingsShell>
  );
}

// ===========================================================================
// LISTAS DE CONFIGURACIÓN
// ===========================================================================
export function EquipmentSettingsPage() {
  const { orgId, readOnly } = useOrgContext();
  return (
    <SettingsShell title="Equipos" subtitle="Los límites y controles diarios son orientativos: ajústalos a tu plan de autocontrol.">
      {readOnly ? <WriteGuard what="añadir ni cambiar equipos">{null}</WriteGuard> : null}
      <EquipmentManager orgId={orgId} readOnly={readOnly} />
    </SettingsShell>
  );
}
export function CleaningSettingsPage() {
  const { orgId, readOnly } = useOrgContext();
  return (
    <SettingsShell title="Planes de limpieza" subtitle="Cambiar un plan no altera los registros ya guardados.">
      {readOnly ? <WriteGuard what="añadir ni cambiar planes">{null}</WriteGuard> : null}
      <CleaningManager orgId={orgId} readOnly={readOnly} />
    </SettingsShell>
  );
}
export function SuppliersSettingsPage() {
  const { orgId, readOnly } = useOrgContext();
  return (
    <SettingsShell title="Proveedores">
      {readOnly ? <WriteGuard what="añadir ni cambiar proveedores">{null}</WriteGuard> : null}
      <SupplierManager orgId={orgId} readOnly={readOnly} />
    </SettingsShell>
  );
}
export function StaffSettingsPage() {
  const { orgId, readOnly, tz } = useOrgContext();
  return (
    <SettingsShell title="Personal y PIN" subtitle="Quienes firman los registros en la tablet de cocina. Tras 5 PIN fallidos se bloquea 1 minuto (5 y 15 si se repite); un responsable puede desbloquearlo aquí o en la propia tablet.">
      {readOnly ? <WriteGuard what="añadir ni cambiar personal">{null}</WriteGuard> : null}
      <StaffManager orgId={orgId} readOnly={readOnly} tz={tz} />
    </SettingsShell>
  );
}

// ===========================================================================
// DISPOSITIVOS DE COCINA
// ===========================================================================
export const kioskPairUrl = (token: string) => `${platform.appOrigin()}/cocina/vincular#token=${token}`;

export function DevicesSettingsPage() {
  const { orgId, readOnly, tz } = useOrgContext();
  const q = useDevices(orgId);
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('Tablet de cocina');
  const [nameError, setNameError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<{ device: Device; token: string } | null>(null);
  const [revoking, setRevoking] = useState<Device | null>(null);
  const [showToken, setShowToken] = useState(false);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    const parsed = createDeviceBody.safeParse({ name });
    if (!parsed.success) return setNameError('Ponle un nombre (máx. 100 caracteres)');
    setNameError(null);
    setBusy(true);
    try {
      const r = await api.post<{ device: Device; token: string }>(`/api/orgs/${orgId}/devices`, parsed.data);
      setCreating(false);
      setCreated(r);
      setShowToken(false);
      await qc.invalidateQueries({ queryKey: keys.orgScoped(orgId, 'devices') });
    } catch (err) {
      setNameError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async () => {
    if (!revoking) return;
    setBusy(true);
    try {
      await api.del(`/api/orgs/${orgId}/devices/${revoking.id}`);
      toast.show(`«${revoking.name}» desvinculado`);
      setRevoking(null);
      await qc.invalidateQueries({ queryKey: keys.orgScoped(orgId, 'devices') });
    } catch (err) {
      toast.show(errorMessage(err), 'bad');
    } finally {
      setBusy(false);
    }
  };

  const useHere = () => {
    if (!created) return;
    storage.setKioskToken(created.token);
    setCreated(null);
    navigate('/cocina');
  };

  const tokenRef = useRef<HTMLParagraphElement>(null);
  const copy = async (text: string) => {
    if (await copyText(text, tokenRef.current)) toast.show('Copiado');
    else toast.show('No se pudo copiar automáticamente: te hemos seleccionado el código.', 'info');
  };

  const active = q.data?.filter((d) => d.active) ?? [];
  const revoked = q.data?.filter((d) => !d.active) ?? [];

  return (
    <SettingsShell
      title="Dispositivos de cocina"
      subtitle="Vincula una tablet o móvil compartido para registrar en modo cocina sin iniciar sesión. Si quien la vinculó deja el local, la tablet se desvincula sola."
      actions={
        readOnly ? null : (
          <Button icon="plus" onClick={() => setCreating(true)}>
            Vincular dispositivo
          </Button>
        )
      }
    >
      {readOnly ? <WriteGuard what="vincular dispositivos nuevos (sí puedes desvincular)">{null}</WriteGuard> : null}
      {q.isPending ? (
        <LoadingBlock />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : active.length === 0 && revoked.length === 0 ? (
        <EmptyState icon="tablet" title="Aún no hay dispositivos" action={readOnly ? null : <Button icon="plus" onClick={() => setCreating(true)}>Vincular la primera tablet</Button>}>
          Genera un código, escanéalo con la tablet de la cocina y quedará lista para registrar.
        </EmptyState>
      ) : (
        <div className="space-y-6">
          <ul className="space-y-3" aria-label="Dispositivos activos">
            {active.map((d) => (
              <li key={d.id} className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-4 shadow-card sm:flex-row sm:items-center">
                <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-brand-soft text-brand-strong dark:text-brand">
                  <Icon name="tablet" size={22} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="font-bold">{d.name}</p>
                  <p className="text-sm text-ink-muted">
                    Vinculado el {formatDateTime(d.createdAt, tz)}
                    {d.createdByName ? ` por ${d.createdByName}` : ''} · {d.lastUsedAt ? `último uso ${formatDateTime(d.lastUsedAt, tz)}` : 'sin usar todavía'}
                  </p>
                </div>
                <Badge tone="ok" icon="check">Activo</Badge>
                <Button variant="secondary" icon="x" onClick={() => setRevoking(d)} aria-label={`Desvincular ${d.name}`}>
                  Desvincular
                </Button>
              </li>
            ))}
          </ul>
          {revoked.length ? (
            <details className="rounded-2xl border border-line bg-surface p-4">
              <summary className="min-h-10 cursor-pointer font-semibold">Desvinculados ({revoked.length})</summary>
              <ul className="mt-2 divide-y divide-line">
                {revoked.map((d) => (
                  <li key={d.id} className="py-2 text-sm">
                    <span className="font-semibold">{d.name}</span> · desvinculado el {d.revokedAt ? formatDateTime(d.revokedAt, tz) : '—'}
                    {d.createdByName ? ` · creado por ${d.createdByName}` : ''}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      )}

      <Dialog open={creating} onClose={() => setCreating(false)} title="Vincular un dispositivo de cocina" size="sm">
        <form onSubmit={create} noValidate className="space-y-4">
          <Field label="Nombre del dispositivo" error={nameError} hint="Para reconocerlo luego, p. ej. «Tablet de la cocina caliente».">
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={LIMITS.deviceName} />
          </Field>
          <Button type="submit" block loading={busy}>
            Generar código de vinculación
          </Button>
        </form>
      </Dialog>

      <Dialog open={!!created} onClose={() => setCreated(null)} title="Escanea este código con la tablet" dismissible>
        {created ? (
          <div className="space-y-4">
            <PlatformNote id="device-token" />
            <Callout tone="warn" title="Solo se muestra esta vez">
              Quien tenga este código puede registrar en tu local desde la cocina. No lo compartas; si se pierde la tablet, desvincúlala aquí.
            </Callout>
            <div className="flex justify-center rounded-2xl border border-line bg-white p-3">
              <QrCode value={kioskPairUrl(created.token)} size={240} label="Código QR para vincular la tablet de cocina" />
            </div>
            <ol className="list-decimal space-y-1 pl-5 text-ink">
              <li>En la tablet, abre la cámara y escanea el código.</li>
              <li>Se abrirá el modo cocina ya vinculado a «{created.device.name}».</li>
            </ol>
            <details open={showToken} onToggle={(e) => setShowToken((e.target as HTMLDetailsElement).open)}>
              <summary className="min-h-10 cursor-pointer font-semibold">¿No puedes escanear? Copia el código</summary>
              <p ref={tokenRef} className="mt-2 rounded-xl bg-surface-2 px-3 py-2 font-mono text-sm break-all" data-testid="device-token">
                {created.token}
              </p>
              <Button variant="secondary" size="sm" icon="copy" className="mt-2" onClick={() => void copy(created.token)}>
                Copiar código
              </Button>
              <p className="mt-2 text-sm text-ink-muted">En la tablet, abre {platform.appOrigin().replace(/^https?:\/\//, '')}/cocina y pégalo.</p>
            </details>
            <div className="grid gap-2 sm:grid-cols-2">
              <Button variant="secondary" icon="tablet" onClick={useHere}>
                Usar este dispositivo
              </Button>
              <Button onClick={() => setCreated(null)}>Hecho</Button>
            </div>
          </div>
        ) : null}
      </Dialog>

      <ConfirmDialog open={!!revoking} onClose={() => setRevoking(null)} onConfirm={() => void revoke()} loading={busy} title={`¿Desvincular «${revoking?.name ?? ''}»?`} confirmLabel="Desvincular">
        La tablet dejará de poder registrar inmediatamente. Los registros que ya hizo se conservan.
      </ConfirmDialog>
    </SettingsShell>
  );
}

// ===========================================================================
// EQUIPO (miembros e invitaciones)
// ===========================================================================
const roleLabel = (r: Role) => (r === 'owner' ? 'Propietario/a' : 'Encargado/a');

export function TeamSettingsPage() {
  const { orgId, isOwner, readOnly, tz } = useOrgContext();
  const account = useAccount();
  const members = useMembers(orgId);
  const invitations = useInvitations(orgId, isOwner);
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('manager');
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [removing, setRemoving] = useState<{ userId: string; name: string; self: boolean } | null>(null);
  const me = account.data?.user.id;

  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: keys.orgScoped(orgId, 'members') }), qc.invalidateQueries({ queryKey: keys.orgScoped(orgId, 'invitations') })]);

  const invite = async (e: FormEvent) => {
    e.preventDefault();
    const parsed = inviteBody.safeParse({ email, role });
    if (!parsed.success) return setInviteError('Escribe un email válido');
    setInviteError(null);
    setBusy('invite');
    try {
      await api.post(`/api/orgs/${orgId}/invitations`, parsed.data);
      toast.show(`Invitación enviada a ${parsed.data.email}`);
      setEmail('');
      await refresh();
    } catch (err) {
      setInviteError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const changeRole = async (userId: string, r: Role) => {
    setBusy(userId);
    try {
      await api.patch(`/api/orgs/${orgId}/members/${userId}`, { role: r });
      toast.show('Rol actualizado');
      await refresh();
    } catch (err) {
      toast.show(errorMessage(err), 'bad');
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!removing) return;
    setBusy(removing.userId);
    try {
      await api.del(`/api/orgs/${orgId}/members/${removing.userId}`);
      if (removing.self) {
        await qc.invalidateQueries({ queryKey: keys.account });
        navigate('/app', { replace: true });
        return;
      }
      toast.show(`${removing.name} ya no tiene acceso`);
      setRemoving(null);
      await refresh();
    } catch (err) {
      toast.show(errorMessage(err), 'bad');
    } finally {
      setBusy(null);
    }
  };

  const revokeInvitation = async (id: string) => {
    setBusy(id);
    try {
      await api.del(`/api/orgs/${orgId}/invitations/${id}`);
      toast.show('Invitación anulada');
      await refresh();
    } catch (err) {
      toast.show(errorMessage(err), 'bad');
    } finally {
      setBusy(null);
    }
  };

  return (
    <SettingsShell title="Encargados e invitaciones" subtitle="Los encargados llevan el día a día; solo los propietarios gestionan facturación, miembros y datos del local.">
      <PlatformNote id="invitations" />
      <div className="grid gap-6 lg:grid-cols-[1.3fr_1fr]">
        <Card>
          <SectionTitle>Personas con acceso</SectionTitle>
          {members.isPending ? (
            <LoadingBlock />
          ) : members.isError ? (
            <ErrorState error={members.error} onRetry={() => void members.refetch()} />
          ) : (
            <ul className="divide-y divide-line">
              {members.data.map((m) => (
                <li key={m.userId} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center">
                  <div className="min-w-0 flex-1">
                    <p className="font-bold [overflow-wrap:anywhere]">
                      {m.name} {m.userId === me ? <span className="font-normal text-ink-muted">(tú)</span> : null}
                    </p>
                    <p className="text-sm break-all text-ink-muted">{m.email}</p>
                  </div>
                  {isOwner && m.userId !== me && !readOnly ? (
                    <Select aria-label={`Rol de ${m.name}`} value={m.role} disabled={busy === m.userId} onChange={(e) => void changeRole(m.userId, e.target.value as Role)} className="sm:w-48">
                      <option value="manager">Encargado/a</option>
                      <option value="owner">Propietario/a</option>
                    </Select>
                  ) : (
                    <Badge tone={m.role === 'owner' ? 'info' : 'neutral'}>{roleLabel(m.role)}</Badge>
                  )}
                  {m.userId === me ? (
                    <Button variant="ghost" size="md" onClick={() => setRemoving({ userId: m.userId, name: m.name, self: true })}>
                      Salir del local
                    </Button>
                  ) : isOwner ? (
                    <Button variant="ghost" size="md" icon="trash" onClick={() => setRemoving({ userId: m.userId, name: m.name, self: false })} aria-label={`Quitar a ${m.name}`}>
                      Quitar
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card>
          <SectionTitle>Invitar</SectionTitle>
          {!isOwner ? (
            <OwnerOnly>{null}</OwnerOnly>
          ) : (
            <>
              <WriteGuard what="enviar invitaciones">
                <form onSubmit={invite} noValidate className="space-y-3">
                  <Field label="Email" error={inviteError}>
                    <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" />
                  </Field>
                  <Field label="Rol">
                    <Select value={role} onChange={(e) => setRole(e.target.value as Role)}>
                      <option value="manager">Encargado/a</option>
                      <option value="owner">Propietario/a</option>
                    </Select>
                  </Field>
                  <Button type="submit" icon="mail" loading={busy === 'invite'} block>
                    Enviar invitación
                  </Button>
                </form>
              </WriteGuard>
              <h3 className="mt-6 mb-2 font-bold">Pendientes</h3>
              {invitations.isPending ? (
                <Skeleton className="h-12" />
              ) : invitations.isError ? (
                <ErrorState error={invitations.error} onRetry={() => void invitations.refetch()} />
              ) : invitations.data.length === 0 ? (
                <p className="text-ink-muted">No hay invitaciones pendientes.</p>
              ) : (
                <ul className="divide-y divide-line">
                  {invitations.data.map((i) => (
                    <li key={i.id} className="flex items-center gap-2 py-2">
                      <div className="min-w-0 flex-1">
                        <p className="font-semibold break-all">{i.email}</p>
                        <p className="text-sm text-ink-muted">
                          {roleLabel(i.role)} · caduca el {formatDateTime(i.expiresAt, tz)}
                        </p>
                      </div>
                      <Button variant="ghost" size="sm" loading={busy === i.id} onClick={() => void revokeInvitation(i.id)} aria-label={`Anular invitación a ${i.email}`}>
                        Anular
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </Card>
      </div>
      <ConfirmDialog
        open={!!removing}
        onClose={() => setRemoving(null)}
        onConfirm={() => void remove()}
        loading={!!busy}
        title={removing?.self ? '¿Salir de este local?' : `¿Quitar el acceso a ${removing?.name ?? ''}?`}
        confirmLabel={removing?.self ? 'Salir' : 'Quitar acceso'}
      >
        {removing?.self
          ? 'Dejarás de ver este local y se desvincularán las tablets de cocina que diste de alta. Para volver, alguien tendrá que invitarte de nuevo.'
          : 'Sus registros se conservan con su nombre. Las tablets de cocina que vinculó esa persona se desvincularán.'}
      </ConfirmDialog>
    </SettingsShell>
  );
}

// ===========================================================================
// AUDITORÍA
// ===========================================================================
/** Etiqueta legible de cada evento (compartida con el servidor). Nunca se muestra un código interno. */
const auditLabel = (event: string) => AUDIT_EVENT_LABELS[event] ?? 'Otra acción';

/** Detalle breve para algunos eventos (a quién se invitó, nuevo rol…). */
const ORG_FIELD_LABELS: Record<string, string> = {
  legal_name: 'razón social',
  tax_id: 'NIF/CIF',
  address: 'dirección',
  postal_code: 'código postal',
  city: 'municipio',
  province: 'provincia',
  sanitary_registry: 'Registro Sanitario',
  reference_values: 'valores de referencia',
};

function auditDetail(ev: { event: string; metadata: Record<string, unknown> }): string | null {
  const m = ev.metadata;
  if (ev.event === 'member.invited' && typeof m.email === 'string') return m.email;
  if (ev.event === 'member.role_changed' && typeof m.role === 'string') return `nuevo rol: ${m.role === 'owner' ? 'propietario/a' : 'encargado/a'}`;
  if (ev.event === 'public_menu.updated') return m.regenerated ? 'enlace cambiado' : m.enabled === true ? 'activada' : m.enabled === false ? 'desactivada' : null;
  if (ev.event === 'report.generated' && typeof m.format === 'string') return m.format.toUpperCase();
  if (ev.event === 'report.verified' && typeof m.from === 'string' && typeof m.to === 'string') return `del ${formatLocalDate(m.from)} al ${formatLocalDate(m.to)}`;
  if ((ev.event === 'custom_template.created' || ev.event === 'custom_template.updated') && typeof m.name === 'string') return m.name;
  if (ev.event === 'db.membership_changed' && typeof m.new_role === 'string') return `${m.op === 'INSERT' ? 'alta' : 'cambio'}: ${m.new_role === 'owner' ? 'propietario/a' : 'encargado/a'}`;
  if (ev.event === 'org.updated' && m.changes && typeof m.changes === 'object') return `cambiado: ${Object.keys(m.changes).map((k) => ORG_FIELD_LABELS[k] ?? k).join(', ')}`;
  return null;
}

export function AuditPage() {
  const { orgId, tz } = useOrgContext();
  const q = useAudit(orgId);
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <SettingsShell
      title="Registro de actividad"
      subtitle="Acciones importantes en el local: datos del local, encargados e invitaciones, dispositivos de cocina, PIN del personal, carta pública, informes, exportaciones, facturación y eliminación. Los inicios de sesión son de cada cuenta y no aparecen aquí; los registros APPCC y sus correcciones están en el historial."
    >
      <PlatformNote id="audit" />
      <OwnerOnly>
        {q.isPending ? (
          <LoadingBlock rows={6} />
        ) : q.isError ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : items.length === 0 ? (
          <EmptyState icon="shield" title="Sin actividad registrada" />
        ) : (
          <>
            <ul className="divide-y divide-line rounded-2xl border border-line bg-surface shadow-card">
              {items.map((ev) => (
                <li key={ev.id} className="flex flex-col gap-0.5 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
                  <span className="w-44 shrink-0 text-sm text-ink-muted tabular">{formatDateTime(ev.createdAt, tz)}</span>
                  <span className="min-w-0 flex-1">
                    <span className="font-semibold">{auditLabel(ev.event)}</span>
                    {auditDetail(ev) ? <span className="text-ink-muted"> ({auditDetail(ev)})</span> : null}
                    <span className="text-ink-muted"> · {ev.user?.name ?? (ev.event.startsWith('staff.') ? 'Tablet de cocina' : 'Sistema')}</span>
                  </span>
                  {ev.ip ? <span className="font-mono text-xs text-ink-muted">{ev.ip}</span> : null}
                </li>
              ))}
            </ul>
            {q.hasNextPage ? (
              <div className="mt-4 text-center">
                <Button variant="secondary" onClick={() => void q.fetchNextPage()} loading={q.isFetchingNextPage}>
                  Cargar más
                </Button>
              </div>
            ) : null}
          </>
        )}
      </OwnerOnly>
    </SettingsShell>
  );
}

// ===========================================================================
// EXPORTAR Y ELIMINAR
// ===========================================================================
export function DataSettingsPage() {
  const { orgId, org, tz } = useOrgContext();
  const qc = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [confirmName, setConfirmName] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = !!org.deletionScheduledAt;

  const del = async (e: FormEvent) => {
    e.preventDefault();
    if (confirmName.trim() !== org.name) return setError('Escribe el nombre del local exactamente como aparece');
    if (!password) return setError('Escribe tu contraseña');
    setBusy(true);
    setError(null);
    try {
      // Borrado DIFERIDO: el local sigue existiendo 30 días (solo lectura) y se puede restaurar.
      await api.del(`/api/orgs/${orgId}`, { password });
      setOpen(false);
      setPassword('');
      setConfirmName('');
      await qc.invalidateQueries({ queryKey: keys.org(orgId) });
      await qc.invalidateQueries({ queryKey: keys.account });
      toast.show('Eliminación programada: tienes 30 días para restaurarlo');
    } catch (err) {
      const billing = isApiError(err) && (err.code === 'BILLING_ERROR' || err.code === 'BILLING_NOT_CONFIGURED');
      setError(billing ? `${errorMessage(err)} El local NO se ha eliminado: hay que cancelar antes su suscripción. Inténtalo más tarde${SUPPORT_EMAIL ? ` o escríbenos a ${SUPPORT_EMAIL}` : ''}.` : errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsShell title="Exportar o eliminar datos">
      <OwnerOnly>
        <div className="grid gap-6 lg:grid-cols-2">
          <Card>
            <SectionTitle>Exportar todo</SectionTitle>
            <p className="text-ink-muted">
              Descarga una copia completa del local en formato JSON: configuración, personal, platos y todos los registros. No incluye contraseñas ni PIN.
              Disponible también en solo lectura y mientras el local esté pendiente de eliminación.
            </p>
            <div className="mt-4">
              <PlatformNote id="export" />
            </div>
            <DownloadButton url={`/api/orgs/${orgId}/export`} fallbackName="exportacion.json" className="mt-4">
              Descargar exportación
            </DownloadButton>
          </Card>
          <Card className="border-bad/40">
            <SectionTitle>Eliminar el local</SectionTitle>
            {pending ? (
              <p className="text-ink-muted">
                {org.purgeRequestedAt
                  ? 'Eliminación confirmada: se borrará definitivamente en la próxima hora. Hasta entonces aún puedes restaurarlo desde el aviso de la parte superior.'
                  : `Ya está pendiente de eliminación: se borrará definitivamente el ${deletionDate(org.deletionScheduledAt!, tz)}. Puedes restaurarlo o eliminarlo ya desde el aviso de la parte superior.`}
              </p>
            ) : (
              <>
                <p className="text-ink-muted">
                  El local pasará a <strong>pendiente de eliminación durante 30 días</strong>: en ese tiempo queda en solo lectura (se pueden consultar,
                  descargar informes y exportar los datos) y puedes restaurarlo. Pasado el plazo se borra definitivamente con todos sus registros. Si
                  tiene una suscripción activa, se cancela al momento.
                </p>
                <Button variant="danger" icon="trash" className="mt-4" onClick={() => setOpen(true)}>
                  Eliminar «{org.name}»
                </Button>
              </>
            )}
          </Card>
        </div>
      </OwnerOnly>
      <Dialog open={open} onClose={() => setOpen(false)} title="Eliminar el local" size="sm">
        <form onSubmit={del} noValidate className="space-y-4">
          <Callout tone="warn" title="Tendrás 30 días para arrepentirte">
            «{org.name}» quedará pendiente de eliminación: en solo lectura, sin carta pública y con las tablets de cocina desvinculadas. Puedes
            restaurarlo en cualquier momento durante 30 días; después se borrará definitivamente con todos sus registros. Si tiene suscripción, se
            cancela ahora.
          </Callout>
          <Field label={`Escribe «${org.name}» para confirmar`}>
            <Input value={confirmName} onChange={(e) => setConfirmName(e.target.value)} autoComplete="off" />
          </Field>
          <Field label="Tu contraseña">
            <PasswordInput value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
          </Field>
          {error ? <Callout tone="bad" live="assertive">{error}</Callout> : null}
          <Button type="submit" variant="danger" block loading={busy}>
            Programar la eliminación
          </Button>
        </form>
      </Dialog>
    </SettingsShell>
  );
}

// ===========================================================================
// CUENTA
// ===========================================================================
const EMAIL_PREF_OPTIONS: { key: 'trial' | 'alerts' | 'summary' | 'reminders'; label: string; description: string }[] = [
  { key: 'trial', label: 'Ciclo de la prueba gratuita', description: 'Bienvenida, cómo empezar, resumen de tu primera semana y aviso de fin de prueba.' },
  { key: 'alerts', label: 'Alertas de registros', description: 'Un registro fuera de rango sin acción correctora, una incidencia abierta más de 24 horas o una firma sin verificar. Como mucho un email por local y hora.' },
  { key: 'summary', label: 'Resumen mensual', description: 'Cumplimiento, alertas y enlace al informe del mes de tus locales de pago.' },
  { key: 'reminders', label: 'Recordatorios', description: 'Registros pendientes de hoy y revisión semanal pendiente (para todos tus locales).' },
];

/** 2E.4: emails no esenciales por persona. Los de cuenta y seguridad no se pueden desactivar. */
function EmailPreferencesCard() {
  const q = useEmailPrefs();
  const qc = useQueryClient();
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const set = async (key: string, value: boolean) => {
    setBusy(key);
    setError(null);
    try {
      const r = await api.patch<{ preferences: unknown }>('/api/account/email-preferences', { [key]: value });
      qc.setQueryData(['email-prefs'], r.preferences);
      toast.show(value ? 'Activado' : 'Desactivado');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };
  return (
    <Card data-testid="email-prefs">
      <SectionTitle>Emails que recibes</SectionTitle>
      <p className="mb-2 text-sm text-ink-muted">Elige qué avisos quieres recibir. Los emails de cuenta y seguridad (confirmación, contraseña, cambio de email, invitaciones) no se pueden desactivar.</p>
      {q.isPending ? (
        <Skeleton className="h-40" />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <div className="divide-y divide-line">
          {EMAIL_PREF_OPTIONS.map((o) => (
            <Switch key={o.key} label={o.label} description={o.description} checked={q.data[o.key]} disabled={busy === o.key} onChange={(v) => void set(o.key, v)} />
          ))}
        </div>
      )}
      {error ? (
        <Callout tone="bad" className="mt-3" live="assertive">
          {error}
        </Callout>
      ) : null}
    </Card>
  );
}

export function AccountSettingsPage() {
  const account = useAccount();
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const user = account.data?.user;
  const [name, setName] = useState(user?.name ?? '');
  const [nameErr, setNameErr] = useState<string | null>(null);
  const [pw, setPw] = useState({ current: '', next: '' });
  const [pwErr, setPwErr] = useState<string | null>(null);
  const [em, setEm] = useState({ password: '', email: '' });
  const [emErr, setEmErr] = useState<string | null>(null);
  const [emailErr, setEmailErr] = useState<string | null>(null);
  const [emDone, setEmDone] = useState<string | null>(null);
  const [delOpen, setDelOpen] = useState(false);
  const [delPw, setDelPw] = useState('');
  const [delErr, setDelErr] = useState<string | null>(null);
  const [logoutAllOpen, setLogoutAllOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  if (!user) return <LoadingBlock />;

  const run = async (key: string, fn: () => Promise<void>, onError: (m: string) => void) => {
    setBusy(key);
    try {
      await fn();
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const goodbye = (path: string) => {
    storage.setSessionHint(false);
    announceSession('logout');
    void forgetWebUser();
    qc.clear();
    navigate(path, { replace: true });
  };

  return (
    <SettingsShell title="Mi cuenta" subtitle={user.email}>
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <SectionTitle>Nombre</SectionTitle>
          <form
            noValidate
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              const p = updateAccountBody.safeParse({ name });
              if (!p.success) return setNameErr('Escribe tu nombre');
              setNameErr(null);
              void run(
                'name',
                async () => {
                  await api.patch('/api/account', p.data);
                  await qc.invalidateQueries({ queryKey: keys.account });
                  toast.show('Nombre actualizado');
                },
                setNameErr,
              );
            }}
          >
            <Field label="Tu nombre" error={nameErr}>
              <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={LIMITS.userName} autoComplete="name" />
            </Field>
            <Button type="submit" loading={busy === 'name'}>
              Guardar
            </Button>
          </form>
        </Card>

        <EmailPreferencesCard />

        <Card>
          <SectionTitle>Cambiar email</SectionTitle>
          {emDone ? (
            <Callout tone="ok" live="polite">
              {emDone}
            </Callout>
          ) : (
            <form
              noValidate
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                const p = changeEmailBody.safeParse({ password: em.password, newEmail: em.email });
                if (!p.success) {
                  // Cada error junto a su campo: un email inválido se señala en el email, no en la contraseña.
                  const errs = zodToFieldErrors(p.error.issues);
                  setEmailErr(errs.newEmail ?? null);
                  setEmErr(errs.password ? 'Escribe tu contraseña actual' : null);
                  return;
                }
                setEmailErr(null);
                setEmErr(null);
                void run(
                  'email',
                  async () => {
                    const r = await api.post<{ message: string }>('/api/account/email', p.data);
                    setEmDone(r.message);
                  },
                  setEmErr,
                );
              }}
            >
              <PlatformNote id="account-email" />
              <Field label="Nuevo email" error={emailErr}>
                <Input type="email" value={em.email} onChange={(e) => setEm((s) => ({ ...s, email: e.target.value }))} autoComplete="email" />
              </Field>
              <Field label="Contraseña actual" error={emErr}>
                <PasswordInput value={em.password} onChange={(e) => setEm((s) => ({ ...s, password: e.target.value }))} autoComplete="current-password" />
              </Field>
              <Button type="submit" loading={busy === 'email'}>
                Enviar enlace de confirmación
              </Button>
            </form>
          )}
        </Card>

        <Card>
          <SectionTitle>Cambiar contraseña</SectionTitle>
          <form
            noValidate
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (!pw.current) return setPwErr('Escribe tu contraseña actual');
              const policy = checkPasswordPolicy(pw.next, { email: user.email, name: user.name });
              if (policy) return setPwErr(policy);
              setPwErr(null);
              void run(
                'pw',
                async () => {
                  await api.post('/api/account/password', { currentPassword: pw.current, newPassword: pw.next });
                  setPw({ current: '', next: '' });
                  toast.show('Contraseña cambiada. Hemos cerrado tus otras sesiones.');
                },
                setPwErr,
              );
            }}
          >
            <Field label="Contraseña actual">
              <PasswordInput value={pw.current} onChange={(e) => setPw((s) => ({ ...s, current: e.target.value }))} autoComplete="current-password" />
            </Field>
            <Field label="Nueva contraseña" error={pwErr}>
              <PasswordInput value={pw.next} onChange={(e) => setPw((s) => ({ ...s, next: e.target.value }))} autoComplete="new-password" maxLength={128} />
            </Field>
            <PasswordMeter password={pw.next} email={user.email} name={user.name} />
            <Button type="submit" loading={busy === 'pw'}>
              Cambiar contraseña
            </Button>
          </form>
        </Card>

        <Card>
          <SectionTitle>Sesiones</SectionTitle>
          <p className="text-ink-muted">¿Has entrado desde un ordenador ajeno o has perdido el móvil? Cierra la sesión en todos los dispositivos, incluido este.</p>
          <Button variant="secondary" icon="logout" className="mt-4" onClick={() => setLogoutAllOpen(true)}>
            Cerrar todas las sesiones
          </Button>
          <hr className="my-6 border-line" />
          <SectionTitle>Eliminar mi cuenta</SectionTitle>
          <p className="text-ink-muted">Si eres el único propietario de algún local, antes debes eliminarlo o nombrar a otra persona propietaria.</p>
          <Button variant="danger" icon="trash" className="mt-4" onClick={() => setDelOpen(true)}>
            Eliminar mi cuenta
          </Button>
        </Card>
      </div>

      <ConfirmDialog
        open={logoutAllOpen}
        onClose={() => setLogoutAllOpen(false)}
        onConfirm={() =>
          void run(
            'all',
            async () => {
              await api.post('/api/auth/logout-all');
              goodbye('/entrar?salida=1');
            },
            (m) => toast.show(m, 'bad'),
          )
        }
        loading={busy === 'all'}
        tone="primary"
        title="¿Cerrar todas las sesiones?"
        confirmLabel="Cerrar todas"
      >
        Tendrás que volver a entrar en todos tus dispositivos. Las tablets de cocina vinculadas no se ven afectadas.
      </ConfirmDialog>

      <Dialog open={delOpen} onClose={() => setDelOpen(false)} title="Eliminar mi cuenta" size="sm">
        <form
          noValidate
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!delPw) return setDelErr('Escribe tu contraseña');
            void run(
              'del',
              async () => {
                await api.del('/api/account', { password: delPw });
                goodbye('/');
              },
              setDelErr,
            );
          }}
        >
          <Callout tone="bad">Se borrará tu cuenta y se desvincularán las tablets de cocina que diste de alta. Los registros que firmaste conservan tu nombre.</Callout>
          <Field label="Tu contraseña" error={delErr}>
            <PasswordInput value={delPw} onChange={(e) => setDelPw(e.target.value)} autoComplete="current-password" />
          </Field>
          <Button type="submit" variant="danger" block loading={busy === 'del'}>
            Eliminar mi cuenta
          </Button>
        </form>
      </Dialog>
    </SettingsShell>
  );
}

// ===========================================================================
// FACTURACIÓN
// ===========================================================================
function isSafeExternal(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function BillingPage() {
  const { orgId, isOwner, tz, org } = useOrgContext();
  useDocumentTitle('Facturación');
  const [params, setParams] = useSearchParams();
  const q = useBilling(orgId);
  const qc = useQueryClient();
  const [plan, setPlan] = useState<'monthly' | 'annual'>('annual');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; notConfigured: boolean } | null>(null);
  const checkout = params.get('checkout');

  // Tras volver de Stripe, el estado llega por webhook: se refresca unas cuantas veces.
  useEffect(() => {
    if (checkout !== 'ok') return;
    let n = 0;
    const id = window.setInterval(() => {
      n++;
      void qc.invalidateQueries({ queryKey: keys.orgScoped(orgId, 'billing') });
      void qc.invalidateQueries({ queryKey: keys.org(orgId), exact: true });
      if (n >= 5) window.clearInterval(id);
    }, 3000);
    return () => window.clearInterval(id);
  }, [checkout, orgId, qc]);

  const go = async (kind: 'checkout' | 'portal') => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ url: string }>(`/api/orgs/${orgId}/billing/${kind}`, kind === 'checkout' ? { plan } : undefined);
      if (!isSafeExternal(r.url)) throw new Error('URL de pago no válida');
      window.location.assign(r.url);
    } catch (err) {
      // 409: ya hay un pago en curso o ya está pagado; se recarga el estado para que la pantalla refleje la realidad.
      if (isApiError(err) && err.status === 409) {
        void qc.invalidateQueries({ queryKey: keys.orgScoped(orgId, 'billing') });
        void qc.invalidateQueries({ queryKey: keys.org(orgId), exact: true });
        void qc.invalidateQueries({ queryKey: keys.account });
      }
      setError({ message: errorMessage(err), notConfigured: isApiError(err) && err.code === 'BILLING_NOT_CONFIGURED' });
      setBusy(false);
    }
  };

  return (
    <>
      <BackLink />
      <PageHeader title="Facturación" subtitle="12 € al mes o 120 € al año por local, IVA no incluido. Sin permanencia." />
      {checkout === 'ok' ? (
        <Callout tone="ok" className="mb-5" title="¡Gracias! Estamos confirmando el pago" live="polite" action={<Button variant="ghost" size="sm" onClick={() => setParams({}, { replace: true })}>Cerrar</Button>}>
          El estado de la suscripción puede tardar unos segundos en actualizarse.
        </Callout>
      ) : checkout === 'cancelado' ? (
        <Callout tone="info" className="mb-5" title="No se ha completado el pago" action={<Button variant="ghost" size="sm" onClick={() => setParams({}, { replace: true })}>Cerrar</Button>}>
          No se ha cobrado nada. Puedes intentarlo de nuevo cuando quieras.
        </Callout>
      ) : null}
      {!isOwner ? (
        <OwnerOnly>{null}</OwnerOnly>
      ) : q.isPending ? (
        <LoadingBlock />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <BillingContent pendingDeletion={!!org.deletionScheduledAt} billing={q.data} plan={plan} setPlan={setPlan} go={go} busy={busy} error={error} tz={tz} />
      )}
    </>
  );
}

function BillingContent({
  pendingDeletion,
  billing,
  plan,
  setPlan,
  go,
  busy,
  error,
  tz,
}: {
  pendingDeletion: boolean;
  billing: Billing;
  plan: 'monthly' | 'annual';
  setPlan: (p: 'monthly' | 'annual') => void;
  go: (k: 'checkout' | 'portal') => Promise<void>;
  busy: boolean;
  error: { message: string; notConfigured: boolean } | null;
  tz: string;
}) {
  const sub = billing.subscription;
  const hasSubscription = ['active', 'past_due', 'unpaid', 'paused', 'incomplete'].includes(sub.status) || (sub.status === 'trialing' && sub.hasBillingAccount && sub.plan != null);
  const days = relativeDays(sub.trialEndsAt);
  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_1.2fr]">
      <Card>
        <SectionTitle>Estado</SectionTitle>
        <Badge tone={sub.readOnly ? 'bad' : sub.status === 'active' ? 'ok' : 'info'} icon={sub.readOnly ? 'lock' : 'check'}>
          {STATUS_LABELS[sub.status]}
        </Badge>
        <dl className="mt-4 space-y-2">
          {sub.status === 'trialing' ? (
            <div>
              <dt className="text-sm text-ink-muted">Fin de la prueba</dt>
              <dd className="font-semibold">
                {formatLocalDate(sub.trialEndsAt.slice(0, 10))} ({days > 0 ? plural(days, 'día', 'días') : 'hoy'})
              </dd>
            </div>
          ) : null}
          {sub.plan ? (
            <div>
              <dt className="text-sm text-ink-muted">Plan</dt>
              <dd className="font-semibold">{sub.plan === 'annual' ? `Anual · ${formatEuros(billing.prices.annual.amount)}/año` : `Mensual · ${formatEuros(billing.prices.monthly.amount)}/mes`}</dd>
            </div>
          ) : null}
          {sub.currentPeriodEnd ? (
            <div>
              <dt className="text-sm text-ink-muted">{sub.cancelAtPeriodEnd ? 'Se cancela el' : 'Próxima renovación'}</dt>
              <dd className="font-semibold">{formatDateTime(sub.currentPeriodEnd, tz)}</dd>
            </div>
          ) : null}
        </dl>
        {sub.readOnly ? (
          <Callout tone="bad" className="mt-4">
            El local está en solo lectura. Al activar la suscripción podrás volver a registrar enseguida. Tus datos siguen ahí.
          </Callout>
        ) : null}
        {sub.hasBillingAccount ? (
          <Button variant="secondary" icon="external" className="mt-5" loading={busy} disabled={!billing.billingEnabled} onClick={() => void go('portal')}>
            Gestionar pago, facturas o cancelar
          </Button>
        ) : null}
      </Card>
      <Card>
        <SectionTitle>{hasSubscription ? 'Tu plan' : 'Elige tu plan'}</SectionTitle>
        {pendingDeletion ? (
          <Callout tone="warn" icon="lock" title="Local pendiente de eliminación">
            Mientras el local esté pendiente de eliminación no se puede contratar. Si quieres seguir usándolo, restáuralo primero desde el aviso de
            la parte superior.
          </Callout>
        ) : !billing.billingEnabled && hasPlatformNote('billing') ? (
          <PlatformNote id="billing" />
        ) : !billing.billingEnabled ? (
          <Callout tone="info" icon="card" title="Los pagos online aún no están disponibles">
            Este servidor todavía no tiene configurada la pasarela de pago. Tus datos y la prueba siguen funcionando con normalidad;
            {SUPPORT_EMAIL ? ` escríbenos a ${SUPPORT_EMAIL} para activar tu suscripción.` : ' contacta con soporte para activar tu suscripción.'}
          </Callout>
        ) : hasSubscription ? (
          <p className="text-ink-muted">Para cambiar de plan, actualizar la tarjeta, descargar facturas o cancelar, usa «Gestionar pago».</p>
        ) : (
          <>
            <div className="grid gap-3 sm:grid-cols-2" role="radiogroup" aria-label="Plan">
              {(['monthly', 'annual'] as const).map((p) => (
                <button
                  key={p}
                  type="button"
                  role="radio"
                  aria-checked={plan === p}
                  onClick={() => setPlan(p)}
                  className={cn('rounded-2xl border-2 p-4 text-left transition-colors', plan === p ? 'border-brand bg-brand-soft' : 'border-line bg-surface hover:border-line-strong')}
                >
                  <span className="block font-bold">{p === 'annual' ? 'Anual' : 'Mensual'}</span>
                  <span className="block font-display text-3xl font-extrabold">
                    {formatEuros(p === 'annual' ? billing.prices.annual.amount : billing.prices.monthly.amount)}
                  </span>
                  <span className="block text-sm text-ink-muted">{p === 'annual' ? 'al año · 2 meses gratis' : 'al mes'} · IVA no incluido</span>
                </button>
              ))}
            </div>
            {sub.status === 'trialing' && days >= 2 ? (
              <p className="mt-3 text-sm text-ink-muted">No se cobra nada hasta que termine tu prueba.</p>
            ) : null}
            <Button size="lg" block className="mt-5" icon="card" loading={busy} onClick={() => void go('checkout')}>
              Continuar al pago seguro
            </Button>
            <p className="mt-2 text-center text-sm text-ink-muted">El pago lo gestiona Stripe. No guardamos los datos de tu tarjeta.</p>
          </>
        )}
        {error ? (
          <Callout tone={error.notConfigured ? 'info' : 'bad'} className="mt-4" live="assertive" title={error.notConfigured ? 'Pagos no disponibles todavía' : undefined}>
            {error.notConfigured ? 'La pasarela de pago no está configurada en este servidor. Inténtalo más tarde o contacta con soporte.' : error.message}
          </Callout>
        ) : null}
        {sub.paymentFailed ? (
          <Callout tone="warn" icon="card" className="mt-4" title="No hemos podido cobrar la suscripción">
            Actualiza el método de pago con «Gestionar pago». Mientras tanto puedes seguir registrando.
          </Callout>
        ) : null}
        {SUPPORT_EMAIL ? (
          <p className="mt-4 text-sm text-ink-muted">
            ¿Dudas con la factura o el pago? Escríbenos a{' '}
            <a href={`mailto:${SUPPORT_EMAIL}`} className="font-semibold underline underline-offset-4">
              {SUPPORT_EMAIL}
            </a>
            .
          </p>
        ) : null}
      </Card>
    </div>
  );
}
