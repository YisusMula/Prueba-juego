# API de EnRegla — referencia para el frontend

Versión de la API: la del código en `enregla/server` (sin prefijo de versión). Todas las rutas de la API cuelgan de `/api`. Las respuestas son JSON (`application/json; charset=utf-8`) salvo las descargas (PDF, CSV y exportación JSON) indicadas.

> El nombre comercial visible (emails, PDF) sale de la variable `APP_NAME` del servidor. El frontend no debe escribir la marca a mano en varios sitios: centralízala también en una constante.
>
> Las plantillas, rangos y textos son **orientativos**: el frontend no debe afirmar que la herramienta garantiza el cumplimiento legal ni la validez ante una inspección. Cada local debe adaptar la configuración a su propio plan de autocontrol.

Los esquemas zod usados por el servidor están en `enregla/server/src/schemas/index.ts` (solo dependen de `zod` v4) y se pueden importar desde el frontend para validar formularios con las mismas reglas: constantes `ALLERGENS`, `ALLERGEN_LABELS`, `RECORD_TYPES`, `RECORD_TYPE_LABELS`, `EQUIPMENT_TYPES`, `EQUIPMENT_TYPE_LABELS`, `BUSINESS_TYPES`, `BUSINESS_TYPE_LABELS`, `POLAR_COMPOUNDS_LIMIT`, y esquemas como `registerBody`, `createRecordBody`, `dishBody`, etc.

---

## 1. Convenciones

### 1.1 Formato de error uniforme

Toda respuesta de error (4xx/5xx) de `/api` tiene esta forma:

```ts
type ErrorResponse = {
  error: {
    code: ErrorCode;          // estable, para lógica del frontend
    message: string;          // en español, apto para mostrar al usuario
    details?: { path: string; message: string }[]; // solo en VALIDATION_ERROR (y algunos 400)
  };
};
```

`path` usa notación con puntos relativa al cuerpo o query (p. ej. `email`, `data.correctiveAction`, `items.0.area`).

**Mensajes en español, con el campo.** Todos los mensajes de validación (también los de zod) salen de un mapa de errores en español compartido con el frontend (`schemas/es.ts`, se activa al importar `schemas/index.ts`): «Escribe el nombre», «La temperatura debe estar entre −60 y 300 °C», «El nombre es demasiado largo (máximo 100 caracteres)»… Nunca aparecen textos de zod en inglés ni códigos internos. En `VALIDATION_ERROR`, `error.message` es el mensaje del primer campo (que ya lo nombra) y, si hay más, «Hay N datos más por revisar.»; antes era el genérico «Los datos enviados no son válidos».

| HTTP | `code` | Cuándo |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Cuerpo/query no válidos (zod) o regla de negocio de validación (p. ej. falta acción correctora). Incluye `details`. |
| 400 | `BAD_REQUEST` | JSON malformado, rango de fechas excesivo, petición incoherente. |
| 400 | `INVALID_TOKEN` | Token de email/invitación inválido, caducado o ya usado. Mensaje: «Este enlace no es válido: puede que haya caducado o que ya se haya usado.» (muéstralo tal cual, sin añadir más texto). |
| 401 | `UNAUTHENTICATED` | Falta sesión (o token de kiosko) o ha caducado. |
| 401 | `INVALID_CREDENTIALS` | Email/contraseña incorrectos, o contraseña de reautenticación incorrecta. |
| 401 | `PIN_REQUIRED` | Kiosko: el miembro del personal tiene PIN y no se ha enviado. |
| 401 | `INVALID_PIN` | Kiosko: PIN incorrecto. |
| 402 | `READ_ONLY` | La suscripción del local no está activa: solo lectura. |
| 403 | `EMAIL_NOT_VERIFIED` | Login con email sin verificar (se reenvía el enlace automáticamente). |
| 403 | `FORBIDDEN` | Autenticado y miembro, pero sin el rol necesario (p. ej. manager en acción de owner). |
| 403 | `CSRF_FAILED` | Falta `X-Requested-With` u `Origin` no permitido. |
| 404 | `NOT_FOUND` | Recurso inexistente **o de otra organización** (nunca se revela si existe). También rutas desconocidas. |
| 409 | `CONFLICT` | Estado incompatible (último propietario, enmienda duplicada, ya miembro, ya suscrito, `Idempotency-Key` reutilizada con otro cuerpo, local ya pendiente de eliminación…). |
| 415 | `BAD_REQUEST` | `Content-Type` no admitido (usa `application/json`). No envíes `Content-Type: application/json` con cuerpo vacío (→ 400). |
| 413 | `PAYLOAD_TOO_LARGE` | Cuerpo > 256 KiB (1 MiB en el webhook). |
| 400 | `REPORT_TOO_LARGE` | Informe PDF con más de 5000 registros (acota fechas/tipos o usa el CSV) o CSV con más de 500 000 (acota y descárgalo en partes). |
| 429 | `RATE_LIMITED` | Límite de peticiones (o servidor ocupado generando PDF). Cabecera `Retry-After` (segundos). Muestra `error.message`, que explica el motivo. |
| 429 | `PIN_LOCKED` | Kiosko: PIN bloqueado tras 5 fallos (15 min). Cabecera `Retry-After`. |
| 403 | `CORRECTION_NOT_ALLOWED` | Kiosko (NUEVO, fase 1): la corrección desde la tablet no está permitida (otra persona, otro dispositivo, registro web o ya corregido, o fuera de los 2 minutos). `error.message` lo explica. |
| 502 | `BILLING_ERROR` | Fallo al hablar con Stripe (también al cancelar la suscripción cuando se elimina un local: el local NO se elimina). En el webhook, 503 `BILLING_ERROR` = «reintentar» (solo lo ve Stripe). |
| 503 | `BILLING_NOT_CONFIGURED` | Stripe no configurado en el servidor. |
| 500 | `INTERNAL_ERROR` | Error inesperado (sin detalles internos). |

### 1.2 Tipos comunes

- Ids: UUID (string). Un id con formato inválido en la ruta responde **404**, no 400.
- Fechas-hora: ISO 8601 en UTC (`"2026-11-09T17:03:00.000Z"`). Muéstralas en la zona horaria del local (`organization.timezone`).
- Fechas sin hora: `"AAAA-MM-DD"` (fecha local del local). Solo se admiten años **2000–2100** (fuera → 400 `VALIDATION_ERROR`).
- Zonas horarias: solo nombres IANA de `Intl.supportedValuesOf('timeZone')` más `"UTC"` (p. ej. `"Europe/Madrid"`). Desplazamientos como `"+01:00"` → 400.
- Ningún texto (cuerpo, query o ruta) puede contener el carácter NUL (`\u0000`) → 400 `VALIDATION_ERROR`. Las entradas raras (fechas imposibles, números gigantes, cursores corruptos) responden 400/404, nunca 500.
- Todas las horas de los registros son **del servidor**: el cliente no puede fijarlas.

### 1.3 Paginación

Los listados devuelven:

```ts
type Page<T> = { items: T[]; nextCursor: string | null };
```

Query: `limit` (1–200, por defecto 50) y `cursor` (el `nextCursor` de la página anterior; es el id del último elemento). Valores fuera de rango → 400. Orden: configuración por fecha de creación ascendente; registros por fecha descendente (más recientes primero); auditoría por id descendente.

Excepciones (sin cursor, tope fijo): `GET /members` y `GET /invitations` devuelven como máximo 200 elementos y `nextCursor: null`; `GET /api/orgs` devuelve `{ items }` (máx. 200).

### 1.4 Autenticación por cookie y CSRF (SPA)

- La sesión es una cookie `httpOnly` gestionada por el servidor: **el frontend nunca la lee ni guarda tokens**. Nombre: `__Host-enregla_session` (con `Secure`, producción) o `enregla_session` (desarrollo sobre http). `SameSite=Lax`, `Path=/`.
- Caducidad: absoluta 30 días, por inactividad 7 días (configurable). Una respuesta 401 `UNAUTHENTICATED` significa "vuelve a la pantalla de login".
- **Toda petición mutante** (`POST`, `PATCH`, `PUT`, `DELETE`) a `/api/*` (excepto `/api/kiosk/*` y `/api/billing/webhook`) debe:
  1. llevar la cabecera `X-Requested-With: XMLHttpRequest`, y
  2. venir de un origen permitido: el navegador envía `Origin` automáticamente; debe coincidir con `APP_URL` (o un `DEV_ORIGINS`). Si no hay `Origin`, se exige `Sec-Fetch-Site: same-origin`.
- Las peticiones `GET` no necesitan esas cabeceras (pero no hacen daño).
- Usa `credentials: 'same-origin'` (o `'include'` si en desarrollo la SPA está en otro origen listado en `DEV_ORIGINS`).

Cliente mínimo recomendado:

```ts
async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: {
      'X-Requested-With': 'XMLHttpRequest',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error.message), data.error, { status: res.status });
  return data as T;
}
```

En desarrollo, lo más sencillo es que Vite haga proxy de `/api` a `http://localhost:3000` (mismo origen). Para descargar PDF/CSV/exportación basta con un enlace `<a href="/api/orgs/{id}/reports/pdf?...">` (GET con cookie).

### 1.5 Enlaces de los emails (rutas del frontend)

Los emails apuntan a rutas de la SPA con el token **en el fragmento** (`#token=...`), que nunca llega al servidor ni a los logs. El frontend debe leer `location.hash`, extraer `token` y enviarlo por POST:

| Ruta de la SPA | Acción |
|---|---|
| `/verificar-email#token=…` | `POST /api/auth/verify-email`; fuera del navegador del registro, formulario «crea tu contraseña» → `POST /api/auth/password-setup` (§31.1) |
| `/restablecer-contrasena#token=…` | formulario de nueva contraseña → `POST /api/auth/password-reset/confirm` |
| `/confirmar-email#token=…` | `POST /api/auth/email-change/confirm` |
| `/invitacion#token=…` | `POST /api/invitations/preview`; tras login/registro, `POST /api/invitations/accept` |
| `/recuperar-contrasena` | formulario → `POST /api/auth/password-reset/request` |
| `/locales/{orgId}/facturacion?checkout=ok\|cancelado` | retorno de Stripe Checkout / portal |
| `/` | enlace del recordatorio diario |

Tras leer el token, haz `history.replaceState` para quitar el fragmento de la barra de direcciones.

### 1.6 Límites de peticiones (por defecto)

Todas las respuestas 429 llevan `Retry-After` (segundos) y un `error.message` en español apto para mostrar.

| Clave | Límite |
|---|---|
| Login por IP | 30 / 15 min |
| Login por cuenta **desde una misma IP** | 10 / 15 min (se reinicia tras un login correcto). Un tercero desde su IP no bloquea al titular en la suya |
| Login por cuenta (todas las IP) | 100 / hora (techo contra fuerza bruta distribuida) |
| Registro por IP | 10 / hora |
| Reenvío de verificación por IP | 10 / hora (clave propia, separada de la de recuperación) |
| Emails de verificación por cuenta (registro, reenvío, login sin verificar) | 3 / hora; el exceso se ignora en silencio (sigue respondiendo 202) |
| Recuperación de contraseña por IP | 10 / hora |
| Recuperación por cuenta | 3 / hora (el exceso se ignora en silencio: sigue respondiendo 202) |
| Verificación de tokens (verify, password-setup, reset confirm, email-change, invitaciones) por IP | 30 / 15 min |
| Reautenticación (cambiar contraseña/email, borrar cuenta/local) por usuario | 10 / 15 min |
| Carta pública por IP | 120 / min |
| Kiosko por dispositivo | 600 / min; **PIN erróneos 20 / 15 min** (todas las personas; solo cuentan los fallos y un PIN correcto siempre entra, §22) |
| Registros de la tablet que acaban SIN firma (PIN sin verificar desde la cola sin conexión) por dispositivo (NUEVO, 2C) | 20 / hora → 429 `UNVERIFIED_LIMIT` (§28.5) |
| Alta de registros y enmiendas (web) por usuario y local | 120 / min |
| Alta de registros (kiosko) por dispositivo | 120 / min |
| Correcciones desde la tablet por dispositivo (NUEVO) | 20 / 10 min (además del límite de altas y de los de PIN) |
| Salir / desvincular la tablet con contraseña de responsable (NUEVO) | 10 intentos / 15 min por dispositivo, más el techo de login por cuenta (100 / hora) |
| Informes PDF | 10 / 10 min por local **y** por usuario |
| Informes CSV | 20 / 10 min por local y por usuario |
| Exportación RGPD | 5 / hora por local y por usuario |
| PDF generándose a la vez en el servidor | 2 (`PDF_MAX_CONCURRENCY`). Si están ocupados, la petición **espera en una cola por orden de llegada** hasta 20 s (`PDF_QUEUE_MAX_WAIT_SECONDS`); si no hay hueco a tiempo (o hay 50 esperando) → 429 con `Retry-After` |
| PDF a la vez por local y por usuario (NUEVO, B-2) | 1 en generación o en cola: un segundo PDF del mismo local (aunque lo pida otro usuario) o del mismo usuario (aunque sea de otro local) → 429 con `Retry-After` y mensaje propio («Ya se está generando un informe PDF de este local…» / «Ya estás generando otro informe PDF…») |
| Tiempo de generación de PDF por local (NUEVO, B-2) | 180 s por hora (`PDF_BUDGET_SECONDS_PER_HOUR`); agotado → 429 con `Retry-After` hasta que se renueva la ventana («…ha agotado el tiempo de generación de informes PDF de esta hora…») |
| Invitaciones al mismo email por local | 3 / día |
| Invitaciones por local | 20 / día |
| Invitaciones por usuario (todos sus locales) | 30 / día |

### 1.7 Idempotencia al crear registros (`Idempotency-Key`)

`POST /api/orgs/{orgId}/records`, `POST /api/orgs/{orgId}/records/{recordId}/amendments`, `POST /api/kiosk/records` y `POST /api/kiosk/records/{recordId}/amendments` aceptan la cabecera opcional **`Idempotency-Key: <UUID>`**. Sirve para que un reintento (red móvil que se corta, doble toque en «Guardar», cola offline de la tablet) no duplique el registro.

Cómo usarla en el cliente:

1. Genera **una clave nueva por registro que el usuario quiere crear** (`crypto.randomUUID()`) en el momento en que pulsa «Guardar», y guárdala junto a los datos del formulario (en memoria o en la cola offline).
2. Envía esa misma clave en **todos los reintentos** de ese mismo registro, con el **mismo cuerpo**.
3. Respuestas:
   - `201 { record }` → creado ahora.
   - `200 { record }` + cabecera `Idempotent-Replayed: true` → ya existía (un intento anterior llegó al servidor): trátalo como éxito; es el **mismo** registro (mismo `id`). También ocurre con peticiones simultáneas con la misma clave: solo una crea el registro.
   - `409 CONFLICT` → esa clave ya se usó con **otro** cuerpo (bug del cliente: no reutilices claves entre registros distintos). Genera una nueva.
   - `400 VALIDATION_ERROR` (`path: "Idempotency-Key"`) → la clave no es un UUID.
   - Un error (400/402/404/429…) **no consume** la clave: corrige y reintenta con la misma o con otra.
4. Tras un éxito, descarta la clave. Nueva acción del usuario = nueva clave.

Las claves son únicas **por local** (en las altas desde la web, además, ligadas al usuario: §28.7) y se conservan **7 días**; en el kiosko el PIN no forma parte de la comparación del cuerpo, ni (2C) los campos de la cola sin conexión `offline`, `clientRecordedAt` y `clientSentAt` (§27). Sin cabecera, el comportamiento es el de siempre (cada petición crea un registro).

---

## 2. Salud

| Método | Ruta | Respuesta |
|---|---|---|
| GET | `/healthz` | `200 { "status": "ok" }` (proceso vivo) |
| GET | `/readyz` | `200 { "status": "ok" }` o `503 { "status": "unavailable", "reason"?: "shutting_down" }` (503 si la BD no responde en 3 s o si el proceso se está apagando) |

---

## 3. Autenticación — `/api/auth` (sin sesión previa)

Respuestas que no revelan si un email existe: registro, reenvío y recuperación responden siempre igual.

```ts
type User = { id: string; email: string; name: string; emailVerified: boolean; createdAt?: string };
```

### POST `/api/auth/register`
Cuerpo: `{ email: string; password: string; name: string }`
- `email`: se normaliza (trim + minúsculas), máx. 254.
- `password`: 10–128 caracteres; no puede ser un único carácter repetido ni **coincidir exactamente** (sin distinguir mayúsculas) con una contraseña de la lista de las más usadas. **Datos personales (CAMBIO, I-5):** comparando sin mayúsculas, tildes, espacios ni signos, se rechaza si es el email, si **contiene** la parte del email antes de la @ o el nombre (completo o cualquiera de sus palabras) cuando tienen **5 o más** caracteres («juanperez1» con juanperez@…), o si es uno de ellos con **como mucho 7** caracteres añadidos al principio o al final («ana2026xyz» con ana@…). Contener una palabra común está permitido («Contrasena-Larga-77x» es válida). La política está en `schemas/password-policy.ts` (`checkPasswordPolicy`, `passwordRules`) y el frontend usa la misma. El mensaje de error explica el motivo.
- `name`: 1–100.

`202 { "message": "Si los datos son correctos, recibirás un email en unos minutos." }`
Envía el email de verificación (24 h). Si el email ya tenía cuenta verificada, se envía un aviso al dueño (sin token) y la respuesta es idéntica. Si ya existía una cuenta **sin verificar** con ese email, **no** se cambian su contraseña ni su nombre: solo se reenvía el enlace (quien no recuerde la contraseña usa "recuperar contraseña"). **No inicia sesión.**
La cuenta y el email se crean justo después de responder (la respuesta no espera): el email puede tardar unos instantes más.
Errores: 400 `VALIDATION_ERROR`, 429.

### POST `/api/auth/verify-email`
Cuerpo: `{ token: string }` → en el navegador del registro (en sus 2 primeras horas), `200 { "message": "Email confirmado.", "user": User, "signedIn": true, "replacedSession": boolean }` **y inicia sesión** (cookie de sesión, §29.1). En cualquier otro caso confirma el email, **anula la contraseña** y devuelve un token para crearla (§30.1 y §31.1).
Errores: 400 `INVALID_TOKEN` (caducado, ya usado o inventado), 429.

### POST `/api/auth/password-setup` (NUEVO, §31.1)
Cuerpo: `{ token: string; password: string }` (el `passwordSetupToken` de `verify-email`) → `200 { "message": "Contraseña creada.", "user": User, "signedIn": true }` **y inicia sesión**.
Errores: 400 `INVALID_TOKEN`, 400 `VALIDATION_ERROR` (reglas de la contraseña, como el registro), 429.

### POST `/api/auth/resend-verification`
Cuerpo: `{ email: string }` → `202 { "message": … }` (siempre).

### POST `/api/auth/login`
Cuerpo: `{ email: string; password: string }` → `200 { "user": User }` + cookie de sesión (rota la sesión: cualquier sesión previa enviada en la petición se invalida).
Errores: 401 `INVALID_CREDENTIALS` (mismo mensaje para email inexistente, contraseña mala y cuenta **sin contraseña**, §31.1), 403 `EMAIL_NOT_VERIFIED` (se reenvía el enlace), 429 `RATE_LIMITED`.

### POST `/api/auth/logout`
Sin cuerpo. `204`. Borra la sesión actual (si la hay) y la cookie.

### POST `/api/auth/logout-all`
Requiere sesión. `204`. Cierra **todas** las sesiones del usuario (incluida la actual). 401 sin sesión.

### POST `/api/auth/password-reset/request`
Cuerpo: `{ email: string }` → `202 { "message": … }` (siempre, y sin esperar a buscar la cuenta). Envía enlace de 1 hora, un solo uso.

### POST `/api/auth/password-reset/confirm`
Cuerpo: `{ token: string; password: string }` → `200 { "message": "Contraseña actualizada. Ya puedes iniciar sesión." }`
Cierra todas las sesiones del usuario, **anula todos sus enlaces pendientes** (cambio de email, otros resets, verificación) y marca el email como verificado. No inicia sesión.
Errores: 400 `INVALID_TOKEN`, 400 `VALIDATION_ERROR` (política de contraseña; el token **no** se consume en ese caso), 429.

### POST `/api/auth/email-change/confirm`
Cuerpo: `{ token: string }` → `200 { "message": "Email actualizado." }`. Se avisa al email anterior. **Además (I-7):** se anulan todos los enlaces pendientes del usuario (restablecer contraseña, otros cambios de email, verificación) y se **cierran las demás sesiones**; solo se conserva la sesión desde la que se confirma, si es la del propio titular (si se confirma sin sesión o con otra cuenta, se cierran todas: el frontend debe llevar al login).
Errores: 400 `INVALID_TOKEN`, 409 `CONFLICT` (el email ya lo usa otra cuenta).

---

## 4. Cuenta — `/api/account` (requiere sesión)

### GET `/api/account`
```ts
200 {
  user: User;
  organizations: { id: string; name: string; businessType: BusinessType; role: 'owner' | 'manager'; subscription: Subscription; deletionScheduledAt: string | null }[];
}
```

### PATCH `/api/account`
Cuerpo: `{ name: string }` → `200 { user: User }`.

### POST `/api/account/password`
Cuerpo: `{ currentPassword: string; newPassword: string }` → `204`. Cierra las **demás** sesiones (la actual sigue) y **anula todos los enlaces pendientes** (cambio de email, reset). Email de aviso.
Errores: 401 `INVALID_CREDENTIALS`, 400 `VALIDATION_ERROR`, 429.

### POST `/api/account/email`
Cuerpo: `{ password: string; newEmail: string }` → `202 { "message": "Te hemos enviado un enlace de confirmación al nuevo email." }`. El cambio se aplica al confirmar (`/api/auth/email-change/confirm`). Si el email ya está en uso no se envía nada al nuevo, pero la respuesta es la misma. Siempre se envía un **aviso al email actual** ("se ha solicitado cambiar el email…; si no has sido tú, cambia la contraseña"), y otro cuando el cambio se confirma.
Errores: 401 `INVALID_CREDENTIALS`, 400 (igual al actual), 429.

### DELETE `/api/account`
Cuerpo: `{ password: string }` → `204` (borra la cookie). Los registros firmados conservan el nombre del firmante. Se **revocan los dispositivos de cocina que creó** y sus eventos de auditoría se seudonimizan (sin email ni IP). Nunca elimina locales.
Errores: 401 `INVALID_CREDENTIALS`, 409 `CONFLICT` si es el único propietario de algún local (debe eliminar el local o nombrar otro propietario antes). Los locales ya **pendientes de eliminación** no bloquean el borrado de la cuenta.

---

## 5. Organizaciones (locales)

```ts
type BusinessType = 'bar' | 'restaurante' | 'cafeteria' | 'obrador' | 'catering' | 'tienda';
type Subscription = {
  status: 'trialing' | 'trial_expired' | 'active' | 'past_due' | 'unpaid' | 'canceled' | 'incomplete' | 'incomplete_expired' | 'paused';
  readOnly: boolean;          // true en trial_expired, unpaid, canceled, incomplete_expired, paused, past_due durante más de 21 días, o si el local está pendiente de eliminación
  paymentFailed: boolean;     // NUEVO: true en 'past_due' (cobro fallido, Stripe reintentando): se puede escribir, pero muestra un aviso
  pastDueSince: string | null; // NUEVO (I-3): desde cuándo está en 'past_due'. Pasados 21 días (PAST_DUE_READ_ONLY_DAYS) → readOnly: true aunque status siga siendo 'past_due'
  trialEndsAt: string;        // ISO
  plan: 'monthly' | 'annual' | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  hasBillingAccount: boolean; // existe cliente de Stripe (portal disponible)
};
type Organization = {
  id: string;
  name: string;
  businessType: BusinessType;
  timezone: string;           // IANA, p. ej. "Europe/Madrid"
  reminderEnabled: boolean;
  reminderHour: number;       // 0–23, hora local
  role: 'owner' | 'manager';  // rol del usuario actual
  publicMenu: { enabled: boolean; slug: string };
  subscription: Subscription;
  deletionScheduledAt: string | null; // NUEVO: si no es null, el local está pendiente de eliminación definitiva en esa fecha
  createdAt: string;
};
```

**Roles.** `owner`: todo. `manager`: todo lo operativo (registros, personal, equipos, limpieza, proveedores, platos/carta, dispositivos, informes, tareas) pero **no**: editar ajustes del local, gestionar miembros/invitaciones, facturación, exportación RGPD, auditoría ni borrar el local (→ 403 `FORBIDDEN`).

**Solo lectura.** Si `subscription.readOnly` es `true` (por la suscripción **o** porque el local está pendiente de eliminación: mira primero `deletionScheduledAt`), toda creación/edición responde 402 `READ_ONLY`. Siguen permitidos: todas las lecturas, informes PDF/CSV, exportación, facturación (checkout/portal), revocar dispositivos, quitar miembros/salir, preferencias personales, **desactivar la carta pública** y eliminar el local. Mientras está en solo lectura, la carta pública **no se sirve** (404) aunque esté activada; vuelve a servirse al reactivar la suscripción.

**Aislamiento.** Todas las rutas `/api/orgs/{orgId}/…` exigen sesión y pertenencia. Si el usuario no es miembro, o cualquier id de la ruta o del cuerpo pertenece a otro local → **404**.

### GET `/api/orgs`
`200 { items: Organization[] }`

### POST `/api/orgs`
Cuerpo: `{ name: string (1–120); businessType: BusinessType; timezone?: string (IANA, por defecto "Europe/Madrid") }`
`201 { organization: Organization }` (rol `owner`). **La prueba es una por cuenta de usuario:** el primer local que crea el usuario inicia 14 días sin tarjeta; los siguientes heredan la misma `trialEndsAt`, y si ya caducó el local nace en solo lectura (`subscription.status: 'trial_expired'`, `readOnly: true`) hasta contratar. En todos los casos precarga una plantilla orientativa de equipos y planes de limpieza según el tipo (todo editable):

- refrigeración (cámaras, vitrinas): `maxTemp: 4`, `minTemp: null`
- congelación: `maxTemp: -18`, `minTemp: null`
- mantenimiento en caliente: `minTemp: 63`, `maxTemp: null`
- freidoras: sin límites y `checksPerDay: 0` (se controlan con registros de aceite)
- planes: limpieza diaria, semanal (lunes) y mensual (día 1).

Errores: 400, 409 (máx. 50 locales por cuenta).

### GET `/api/orgs/{orgId}`
`200 { organization: Organization }`

### PATCH `/api/orgs/{orgId}` — owner, escritura
Cuerpo (al menos un campo): `{ name?: string; timezone?: string; reminderEnabled?: boolean; reminderHour?: 0..23 }` → `200 { organization }`.

### DELETE `/api/orgs/{orgId}` — owner (borrado DIFERIDO)
Cuerpo: `{ password: string }` → `204`. **Ya no borra al instante**: el local queda **pendiente de eliminación** durante 30 días (`organization.deletionScheduledAt` = fecha de la eliminación definitiva). Mientras tanto:
- es de **solo lectura** (402 `READ_ONLY` al escribir; `subscription.readOnly: true`), sin carta pública (404), con **todos los dispositivos de cocina revocados** (401 en `/api/kiosk/*`), sin recordatorios ni avisos de prueba, y sin Checkout (409);
- los miembros pueden seguir viendo, exportando y descargando informes;
- un owner puede **restaurarlo** (`POST /restore`) o pedir la **eliminación inmediata y definitiva** (`DELETE /permanent`);
- los owners reciben un email con la fecha de eliminación definitiva;
- al vencer el plazo, una tarea diaria lo elimina con todos sus datos.

Si el local tiene una suscripción viva en Stripe, **se cancela antes** (y queda `canceled`); si la cancelación falla → 502 `BILLING_ERROR` y el local **no** pasa a pendiente (si Stripe no está configurado en el servidor → 503 `BILLING_NOT_CONFIGURED`). **NUEVO (M-1, B-1):** si hay una sesión de Checkout abierta se **expira** en Stripe (si falla → 502 y no se marca nada), y se **revocan las invitaciones pendientes**. Si después llegara igualmente una suscripción viva para el local (pago completado en el último momento), el webhook la **cancela** en vez de activarla. Errores: 401 `INVALID_CREDENTIALS`, 403, 409 (ya pendiente), 429, 502, 503.

### POST `/api/orgs/{orgId}/restore` — owner (NUEVO)
Sin cuerpo → `200 { organization }` (con `deletionScheduledAt: null`). Cancela la eliminación pendiente. **No** reactiva la suscripción cancelada (el local queda en el estado que le corresponda: prueba vigente o solo lectura hasta contratar), ni ninguna suscripción cancelada por el webhook mientras estaba pendiente, ni el Checkout expirado, ni las invitaciones revocadas, ni los dispositivos de cocina (hay que volver a vincularlos). 409 si el local no está pendiente de eliminación; 403 para managers; **404 si el mantenimiento ya lo ha purgado** (plazo vencido o eliminación inmediata) (antes podía ser 500).

### DELETE `/api/orgs/{orgId}/permanent` — owner
Cuerpo: `{ password: string }` → **`202 { purgeRequestedAt: string (ISO); message: string }`** (CAMBIO, §22; antes 204). Pide la eliminación **inmediata y definitiva** (derecho de supresión) de un local que **ya** está pendiente de eliminación (si no → 409). La app **no** borra: registra `purge_requested_at` (auditado como `org.purge_requested` y, por la base de datos, `db.org_deletion_changed`) y el servicio de mantenimiento lo purga en su siguiente pasada, **como mucho en una hora**. `message`: «Eliminación confirmada: el local y todos sus registros se borrarán definitivamente en la próxima hora.». Hasta entonces el local sigue existiendo en solo lectura, con `organization.purgeRequestedAt` no nulo, y `POST /restore` aún lo cancela. Antes de marcarlo se consulta Stripe y, si la suscripción sigue viva, se **cancela** (y se expira cualquier Checkout abierto); si no se puede → 502 `BILLING_ERROR` o 503 `BILLING_NOT_CONFIGURED`, y **no se marca nada**. Errores: 401 `INVALID_CREDENTIALS`, 403, 404, 409, 429, 502, 503.

### GET `/api/orgs/{orgId}/membership`
`200 { role: 'owner' | 'manager'; dailyReminder: boolean }`

### PATCH `/api/orgs/{orgId}/membership`
Preferencia personal del recordatorio diario. Cuerpo: `{ dailyReminder: boolean }` → `200 { dailyReminder: boolean }`.

### GET `/api/orgs/{orgId}/export` — owner
Descarga JSON (`Content-Disposition: attachment; filename="exportacion-AAAA-MM-DD.json"`), generada en streaming:
```ts
{
  exportedAt: string;
  organization: {...};
  members: { id, name, email, role, created_at }[];
  staff: { id, name, active, created_at }[];
  devices: { id, name, created_at, last_used_at, revoked_at }[];
  equipment: object[]; cleaningPlans: object[]; suppliers: object[]; dishes: object[];  // filas con nombres de columna snake_case
  records: Record[];          // mismo formato que la API (ver §10)
  auditEvents: { id, event, user_id, ip, metadata, created_at }[];
}
```
No incluye hashes de contraseñas, PIN ni tokens. Queda auditado. Límite: 5 / hora por local y por usuario (429).

### Miembros e invitaciones

```ts
type Member = { userId: string; name: string; email: string; role: 'owner' | 'manager'; joinedAt: string };
type Invitation = { id: string; email: string; role: 'owner' | 'manager'; expiresAt: string; createdAt: string };
```

| Método | Ruta | Permiso | Cuerpo | Respuesta |
|---|---|---|---|---|
| GET | `/api/orgs/{orgId}/members` | miembro | – | `200 { items: Member[], nextCursor: null }` |
| PATCH | `/api/orgs/{orgId}/members/{userId}` | owner, escritura | `{ role }` | `200 { userId, role }` · 409 si deja el local sin propietario (también con cambios simultáneos) |
| DELETE | `/api/orgs/{orgId}/members/{userId}` | owner (o el propio usuario para salir) | – | `204` · 409 último propietario. **Revoca los dispositivos de cocina que creó ese miembro** (evento `device.revoked_with_member`) |
| GET | `/api/orgs/{orgId}/invitations` | owner | – | `200 { items: Invitation[], nextCursor: null }` (solo pendientes) |
| POST | `/api/orgs/{orgId}/invitations` | owner, escritura | `{ email: string; role?: 'manager' \| 'owner' (por defecto 'manager') }` | `201 { invitation: Invitation }` · 409 ya miembro · 429 límites diarios (3 al mismo email por local, 20 por local, 30 por usuario). Envía email (7 días; asunto fijo sin el nombre del local); revoca invitaciones pendientes previas al mismo email |
| DELETE | `/api/orgs/{orgId}/invitations/{invitationId}` | owner | – | `204` |

### Aceptar una invitación — `/api/invitations`

**POST `/api/invitations/preview`** (sin sesión) — Cuerpo `{ token }` →
`200 { invitation: { organizationName: string; email: string; role: 'owner'|'manager'; invitedBy: string | null; expiresAt: string } }` · 400 `INVALID_TOKEN`.

**POST `/api/invitations/accept`** (con sesión) — Cuerpo `{ token }` → `200 { organizationId: string; role: 'owner'|'manager' }`.
El email de la sesión debe coincidir con el invitado (403 si no). 400 `INVALID_TOKEN` si ya se usó/caducó/revocó **o si el local está pendiente de eliminación** (B-1: al pedir el borrado se revocan las invitaciones pendientes; `preview` también responde 400). Flujo para alguien sin cuenta: preview → registro con ese email → verificar → login → accept.

### GET `/api/orgs/{orgId}/audit` — owner
Query: `limit` (1–200), `cursor` (string numérica = `id` del último). Orden: más recientes primero.
```ts
200 { items: { id: string; event: string; user: { id: string; name: string | null } | null; ip: string | null; metadata: object; createdAt: string }[]; nextCursor: string | null }
```
Etiquetas legibles de TODOS los eventos que emite el servidor: `AUDIT_EVENT_LABELS` en `schemas/index.ts` (un test comprueba que no falta ninguno). Eventos (solo los asociados al local; los de cuenta como `auth.login` no aparecen aquí): `org.created`, `org.updated`, `org.deletion_scheduled`, `org.restored`, `org.exported`, `member.invited`, `member.role_changed`, `member.removed`, `member.joined`, `device.created`, `device.revoked`, `device.revoked_with_member`, `billing.subscription_canceled`, `device.kiosk_exit` (NUEVO: salida del modo cocina autorizada), `device.kiosk_auth_failed` (NUEVO: contraseña de responsable incorrecta en la tablet), `staff.pin_changed`, `staff.pin_failed`, `staff.pin_locked`, `report.generated`, `billing.checkout_started`, `billing.subscription_updated`, `public_menu.updated`, `member.invitation_revoked`.

---

## 6. Personal (staff) — `/api/orgs/{orgId}/staff`

Firman los registros en cocina; no tienen login.

```ts
type Staff = { id: string; name: string; hasPin: boolean; active: boolean; lockedUntil: string | null; createdAt: string };
```

| Método | Ruta | Cuerpo | Respuesta |
|---|---|---|---|
| GET | `/staff?active=true\|false&limit&cursor` | – | `200 Page<Staff>` |
| POST | `/staff` (escritura) | `{ name: string (1–100); pin?: string \| null }` — PIN de 4–6 dígitos | `201 { staff: Staff }` |
| PATCH | `/staff/{staffId}` (escritura) | `{ name?; pin?: string \| null; active?: boolean }` (≥1 campo). `pin: null` quita el PIN. Cambiar el PIN desbloquea | `200 { staff }` |
| POST | `/staff/{staffId}/unlock` (escritura) | – | `200 { staff }` (resetea intentos y bloqueo) |

No se borra personal (los registros lo referencian): se desactiva con `active: false`. El PIN se guarda con argon2id y nunca se devuelve.

---

## 7. Dispositivos de cocina — `/api/orgs/{orgId}/devices`

```ts
type Device = {
  id: string; name: string;
  createdByName: string | null;   // NUEVO: quien lo dio de alta (null si esa cuenta ya no existe)
  createdAt: string; lastUsedAt: string | null; revokedAt: string | null; active: boolean;
};
```

| Método | Ruta | Cuerpo | Respuesta |
|---|---|---|---|
| GET | `/devices?limit&cursor` | – | `200 Page<Device>` (incluye revocados) |
| POST | `/devices` (escritura) | `{ name: string (1–100) }` | `201 { device: Device; token: string }` — **el token (`kd_` + 43 caracteres) solo se muestra aquí**; guárdalo en la tablet. Máx. 20 activos (409) |
| DELETE | `/devices/{deviceId}` | – | `204` revoca (permitido también en solo lectura) |

Los dispositivos creados por un miembro se revocan automáticamente cuando sale o se le quita del local, o cuando borra su cuenta: muestra `createdByName` para que el owner sepa qué tablets dependen de quién.

---

## 8. Equipos — `/api/orgs/{orgId}/equipment`

```ts
type EquipmentType = 'camara' | 'congelador' | 'vitrina' | 'mesa_caliente' | 'abatidor' | 'freidora' | 'otro';
type Equipment = { id: string; name: string; type: EquipmentType; minTemp: number | null; maxTemp: number | null; checksPerDay: number; active: boolean; createdAt: string };
```

Los límites pueden ser solo máximo, solo mínimo, ambos o ninguno (°C, −60…300). `checksPerDay` 0–12 (0 = sin tareas de temperatura, p. ej. freidoras).

| Método | Ruta | Cuerpo | Respuesta |
|---|---|---|---|
| GET | `/equipment?active=&type=&limit&cursor` | – | `200 Page<Equipment>` |
| GET | `/equipment/{equipmentId}` | – | `200 { equipment }` |
| POST | `/equipment` (escritura) | `{ name; type; minTemp?: number\|null; maxTemp?: number\|null; checksPerDay?: number (def. 1); active?: boolean (def. true) }` | `201 { equipment }` |
| PATCH | `/equipment/{equipmentId}` (escritura) | cualquier subconjunto de los campos anteriores | `200 { equipment }` |

Validación: `minTemp ≤ maxTemp` (también al combinar con los valores actuales en PATCH) → 400 con `details[0].path = "minTemp"`. Sin borrado: desactivar con `active: false`. Cada cambio de `checksPerDay`/`active` queda en un historial interno: desactivar o cambiar la frecuencia **no** altera el cumplimiento de días pasados (§13).

---

## 9. Planes de limpieza — `/api/orgs/{orgId}/cleaning-plans`

```ts
type CleaningItem = { id: string; area: string; product: string | null; method: string | null };
type CleaningPlan = {
  id: string; name: string;
  frequency: 'daily' | 'weekly' | 'monthly';
  weekday: number | null;   // 1 = lunes … 7 = domingo (solo weekly)
  monthDay: number | null;  // 1–28 (solo monthly)
  items: CleaningItem[];    // 1–100
  active: boolean; createdAt: string;
};
```

| Método | Ruta | Cuerpo | Respuesta |
|---|---|---|---|
| GET | `/cleaning-plans?active=&limit&cursor` | – | `200 Page<CleaningPlan>` |
| GET | `/cleaning-plans/{planId}` | – | `200 { cleaningPlan }` |
| POST | `/cleaning-plans` (escritura) | `{ name; frequency; weekday?; monthDay?; items: { area: string; product?: string\|null; method?: string\|null }[]; active? }` | `201 { cleaningPlan }` |
| PATCH | `/cleaning-plans/{planId}` (escritura) | subconjunto. En `items`, incluye `id` en los ítems existentes para conservarlos; los ítems sin `id` (o con id desconocido) reciben uno nuevo | `200 { cleaningPlan }` |

`weekday` es obligatorio si `frequency = weekly`; `monthDay` si `monthly`. Los registros guardan una copia de los nombres de los ítems, así que editar un plan no altera registros pasados. Los cambios de frecuencia/día/`active` quedan en un historial interno y no alteran el cumplimiento de días pasados (§13).

---

## 10. Registros — `/api/orgs/{orgId}/records`

Registros **inmutables** (append-only, reforzado con un trigger en la BD). **Fecha del hecho:** tareas, cumplimiento, alertas, historial e informes usan `effectiveAt`; una enmienda hecha hoy de un registro de ayer cuenta ayer (no cambia el cumplimiento de ningún día). Muestra `effectiveAt` como fecha del registro y, en las enmiendas, «enmendado el `createdAt` por `user`/`staff`». No hay `PATCH`/`DELETE` (→ 404). Una corrección es una **enmienda**: un nuevo registro del mismo tipo que referencia al original, con motivo obligatorio. Solo una enmienda por registro; para volver a corregir, se enmienda la enmienda. En tareas, alertas y cumplimiento cuenta la versión vigente (la última de la cadena); los informes muestran ambas.

```ts
type RecordType = 'temperatura' | 'limpieza' | 'recepcion' | 'aceite' | 'plagas' | 'incidencia' | 'formacion';
type Record = {
  id: string;
  type: RecordType;
  data: RecordData;                                // según el tipo (abajo), ya enriquecido por el servidor
  staff: { id: string; name: string } | null;      // quién firma (personal)
  user: { id: string; name: string } | null;       // usuario que lo creó (null desde kiosko)
  deviceId: string | null;                          // dispositivo de cocina, si aplica
  signature: string;                                // NUEVO (fase 1): firma legible, la misma del PDF y el CSV (ver abajo)
  correctedBy: string | null;                       // NUEVO (fase 1): en una enmienda, quién la hizo (usuario en la web; empleado en la tablet). null si no es enmienda
  alert: boolean;                                   // fuera de rango / rechazo / indicios / incidencia abierta
  amendsRecordId: string | null;                    // si es una enmienda: id del original
  amendmentReason: string | null;
  amendedByRecordId: string | null;                 // si fue corregido: id de la enmienda
  effectiveAt: string;                              // NUEVO: fecha del HECHO. Registro normal = createdAt; enmienda = la del registro original (raíz de la cadena)
  createdAt: string;                                // hora real de inserción (en una enmienda: cuándo se enmendó)
};
```

**Firma (NUEVO, fase 1).** En la web el autor de un registro es **siempre** el usuario con sesión (`user`). Si indica un empleado (`staffId`), el registro es de ese empleado **anotado por** el usuario: `signature = "Ana Martín (anotado por Laura Gil)"`; sin empleado, el usuario (`"Laura Gil"`); desde la tablet, el empleado (`"Ana Martín"`, con su PIN si lo tiene). En una enmienda, `signature` es quien figura como autor del hecho y `correctedBy` quien corrigió (nunca el firmante del original). `recordSignature` y `recordCorrector` (`schemas`) generan el mismo texto que el servidor.

**Orden (NUEVO, fase 1).** Una enmienda comparte `effectiveAt` con su original; a igual `effectiveAt` el orden es el de inserción (columna `seq`, migración `0006`): original → corrección → corrección…, también con la misma hora exacta. Lo usan el historial, el PDF, el CSV y «Hoy».

### Datos por tipo (entrada → almacenado)

**temperatura** — entrada `{ equipmentId: uuid; value: number (−60…300); correctiveAction?: string (≤1000) }`.
Si el valor queda fuera de `[minTemp, maxTemp]` del equipo, `correctiveAction` es obligatoria (400, `path: "data.correctiveAction"`). El equipo debe estar activo.
Almacenado: `{ equipmentId, equipmentName, value, minTemp, maxTemp, outOfRange: boolean, correctiveAction: string | null }`. `alert = outOfRange`.

**limpieza** — entrada `{ cleaningPlanId: uuid; items: { itemId: string; done: boolean }[]; observations?: string }`.
Los `itemId` deben pertenecer al plan, sin duplicados; los ítems no enviados cuentan como no hechos. **Al menos una zona debe estar hecha** (si no → 400 `data.items`: «Marca al menos una zona hecha»).
Almacenado: `{ cleaningPlanId, planName, items: { itemId, area, done }[], completed: boolean, observations }`. `alert = false`. Una limpieza con `completed: false` es **parcial**: se guarda, pero **no cuenta como tarea hecha** en Hoy ni en el cumplimiento (muéstrala como «Parcial (2 de 5)»).

**recepcion** — entrada `{ supplierId?: uuid; supplierName?: string; product: string; lot?: string; temperature?: number (−60…100); category: 'refrigerado' | 'congelado' | 'ambiente' | 'caliente' (OBLIGATORIO, §22); categoryReason?: string (≤ 300); maxTemperature?: number (obsoleto, se ignora); minTemperature?: number (obsoleto, se ignora); expiryDate?: "AAAA-MM-DD"; accepted: boolean; rejectionReason?: string; correctiveAction?: string }`.
Hace falta `supplierId` o `supplierName`; si `accepted = false`, `rejectionReason` es obligatorio. Con `supplierId`, el nombre se toma del proveedor.
**Tipo de producto**: `category` es **obligatoria** (sin ella → 400 `data.category`; el producto aún no tiene clientes ni versiones antiguas que mantener, ver §22). Fija el límite: el de referencia (`RECEPTION_CATEGORY_LIMITS`: refrigerado máx. 4 °C, congelado máx. −18 °C, ambiente sin límite, caliente mín. 63 °C) o el propio del proveedor (`receptionLimit`). `maxTemperature`/`minTemperature` de la petición se **ignoran** (el antiguo atajo «máx. 4 °C» ya no puede dar una falsa alarma con comida caliente).
- Al **aceptar** refrigerado, congelado o caliente, `temperature` es obligatoria (400 `data.temperature`). Ambiente puede ir sin temperatura (el PDF muestra «Sin medir (Ambiente, sin límite)»).
- Si el proveedor (`supplierId`) tiene como categoría habitual refrigerado, congelado o caliente y se registra como **ambiente**, `categoryReason` es obligatorio (400 `data.categoryReason`, «Este proveedor suele traer producto refrigerado: explica por qué lo registras como ambiente»). Se guarda `categoryDiffersFromSupplier: true` y `categoryReason`, y el PDF lo señala («el proveedor suele ser otro tipo; motivo: …»).
Si se **acepta** mercancía fuera del límite (`temperature > max` o `< min`) con la categoría indicada (o con límites explícitos), o con `expiryDate` anterior a hoy (fecha local del local), `correctiveAction` (motivo / acción) es obligatoria (400 `data.correctiveAction`) y el registro queda con alerta. Lo valida el servidor (también desde el kiosko).
Almacenado: `{ supplierId, supplierName, product, lot, temperature, category, categoryAssumed, limitSource, limitDiffersFromReference, categoryDiffersFromSupplier, categoryReason, maxTemperature, minTemperature, temperatureOutOfRange, expiryDate, expired, accepted, rejectionReason, correctiveAction }` (`maxTemperature`/`minTemperature`: el límite aplicado). Los registros anteriores no tienen `category`/`minTemperature`/`categoryAssumed`. `alert = !accepted || expired || temperatureOutOfRange`.

**aceite** — entrada `{ equipmentId: uuid (de tipo 'freidora'); action: 'revisado' | 'cambiado'; polarCompounds?: number (0–100, %); correctiveAction?: string }`.
Si `polarCompounds > 25` (umbral de referencia `POLAR_COMPOUNDS_LIMIT`), `correctiveAction` es obligatoria.
Almacenado: `{ equipmentId, fryerName, action, polarCompounds, overLimit, correctiveAction }`. `alert = overLimit`.

**plagas** — entrada `{ result: 'sin_indicios' | 'con_indicios'; description?: string; action?: string }` (con indicios: `description` y `action` obligatorias).
Almacenado igual. `alert = result === 'con_indicios'`.

**incidencia** — entrada `{ description: string (1–2000); correctiveAction?: string; closed: boolean }`.
Almacenado igual. `alert = !closed`. Para **cerrar** una incidencia: crea una enmienda con `closed: true`.

**formacion** (formación de manipuladores) — entrada `{ traineeStaffId: uuid; course: string (1–300); trainingDate: "AAAA-MM-DD" (no futura, según la fecha local del local); trainer?: string; hours?: number (0–1000) }`.
Almacenado: `{ traineeStaffId, traineeName, course, trainingDate, trainer, hours }`. `alert = false`.

En la entrada, los textos opcionales vacíos se guardan como `null`.

### GET `/records`
Query: `type?`, `from?` y `to?` (`AAAA-MM-DD`, fechas locales del local, inclusive; se comparan con `effectiveAt`), `equipmentId?`, `staffId?`, `alert?` (`true`/`false`), `limit`, `cursor`. → `200 Page<Record>` ordenado por `effectiveAt` descendente (más recientes primero) y, a igual `effectiveAt`, por orden de inserción (una enmienda aparece **justo después** de su original).

### GET `/records/{recordId}`
`200 { record: Record; amends: Record | null; amendedBy: Record | null }`

### POST `/records` — escritura
Cuerpo: `{ type: RecordType; data: <entrada del tipo>; staffId?: uuid | null }` → `201 { record: Record }` (o `200` si es una repetición con la misma `Idempotency-Key`, §1.7).
`staffId` (opcional desde la web) indica qué miembro del personal hizo el registro; debe ser del local y estar activo. **No se pide su PIN**: por eso el usuario autenticado queda siempre como autor (`user`) y la firma es «Empleado (anotado por Usuario)» en la app, el PDF y el CSV. El PIN solo se exige en el kiosko.
Errores: 400 `VALIDATION_ERROR` (paths con prefijo `data.`), 404 si `equipmentId`/`cleaningPlanId`/`supplierId`/`traineeStaffId`/`staffId` no son del local, 402 `READ_ONLY`, 409 (clave de idempotencia con otro cuerpo), 429 (más de 120 altas por minuto del mismo usuario en el local).

### POST `/records/{recordId}/amendments` — escritura
Cuerpo: `{ reason: string (1–1000); data: <entrada COMPLETA del tipo del original>; staffId?: uuid | null }` → `201 { record: Record }` (con `amendsRecordId`, `amendmentReason` y `effectiveAt` = el del original; `200` en una repetición con la misma `Idempotency-Key`).
**Firmante (CAMBIO, fase 1):** sin `staffId` se **conserva** el empleado del original (aunque esté desactivado): corregir un dato no cambia quién hizo el hecho. Con otro `staffId` (activo) se cambia el firmante; `null` lo quita (firma el usuario). El motivo sigue siendo obligatorio. El autor de la corrección (`correctedBy`) es siempre el usuario con sesión. Antes, omitir `staffId` dejaba la enmienda sin empleado.
Errores: 400, 404, 409 `CONFLICT` si el registro ya tiene enmienda (o clave de idempotencia con otro cuerpo), 429 (comparte el límite de 120/min con las altas).

---

## 11. Proveedores — `/api/orgs/{orgId}/suppliers`

```ts
type Supplier = { id: string; name: string; contactName: string | null; phone: string | null; email: string | null; products: string[]; notes: string | null;
  defaultCategory: 'refrigerado' | 'congelado' | 'ambiente' | 'caliente' | null; // NUEVO (fase 1): se preselecciona en la recepción
  createdAt: string };
```

| Método | Ruta | Cuerpo | Respuesta |
|---|---|---|---|
| GET | `/suppliers?q=&limit&cursor` | – (`q` busca en el nombre) | `200 Page<Supplier>` |
| GET | `/suppliers/{supplierId}` | – | `200 { supplier }` |
| POST | `/suppliers` (escritura) | `{ name (1–150); contactName?; phone?; email? (válido o ""); products?: string[] (≤200); notes?; defaultCategory?: categoría \| null }` | `201 { supplier }` |
| PATCH | `/suppliers/{supplierId}` (escritura) | subconjunto | `200 { supplier }` |
| DELETE | `/suppliers/{supplierId}` (escritura) | – | `204` (los registros conservan el nombre) |

---

## 12. Alérgenos y carta pública

Los 14 alérgenos del Anexo II del Reglamento (UE) 1169/2011, en este orden (identificador → etiqueta):

| id | etiqueta |
|---|---|
| `gluten` | Cereales que contienen gluten |
| `crustaceans` | Crustáceos |
| `eggs` | Huevos |
| `fish` | Pescado |
| `peanuts` | Cacahuetes |
| `soybeans` | Soja |
| `milk` | Leche |
| `nuts` | Frutos de cáscara |
| `celery` | Apio |
| `mustard` | Mostaza |
| `sesame` | Granos de sésamo |
| `sulphites` | Dióxido de azufre y sulfitos |
| `lupin` | Altramuces |
| `molluscs` | Moluscos |

Estado por alérgeno: `'contains'` (Contiene) · `'traces'` (Puede contener trazas) · `'no'` (No contiene).

```ts
type AllergenMap = Record<'gluten' | 'crustaceans' | … | 'molluscs', 'contains' | 'traces' | 'no'>; // los 14, obligatorios
type Dish = {
  id: string; name: string; category: string | null; description: string | null; allergens: AllergenMap;
  allergensReviewed: boolean;        // NUEVO: revisión explícita de los 14 alérgenos
  allergensReviewedAt: string | null; // NUEVO
  visible: boolean; createdAt: string; updatedAt: string;
};
```

**Revisión de alérgenos (NUEVO, migración 0004).** Un plato nace **sin revisar** (`allergensReviewed: false`, valor por defecto en `POST`) y **no aparece en la carta pública** hasta que alguien envía `allergensReviewed: true` (en `POST` o `PATCH`), es decir, hasta que confirma que ha decidido los 14 alérgenos (o que no contiene ninguno). En la migración, los platos existentes quedan revisados solo si tienen algún alérgeno marcado («contiene» o «trazas»); los que tenían los 14 en «no» pasan a pendientes. Nombres cortos de los alérgenos, iguales en todas las vistas: `ALLERGEN_NAMES` (p. ej. «Gluten», «Sulfitos»); `ALLERGEN_LABELS` sigue siendo la denominación completa del Reglamento.

```ts
```

| Método | Ruta | Cuerpo | Respuesta |
|---|---|---|---|
| GET | `/api/orgs/{orgId}/dishes?category=&limit&cursor` | – | `200 Page<Dish>` |
| GET | `/api/orgs/{orgId}/dishes/{dishId}` | – | `200 { dish }` |
| POST | `/api/orgs/{orgId}/dishes` (escritura) | `{ name (1–150); category?; description?; allergens: AllergenMap (los 14 exactos); visible?: boolean (def. true) }` | `201 { dish }` |
| PATCH | `/api/orgs/{orgId}/dishes/{dishId}` (escritura) | subconjunto (si se envía `allergens`, los 14) | `200 { dish }` |
| DELETE | `/api/orgs/{orgId}/dishes/{dishId}` (escritura) | – | `204` |
| GET | `/api/orgs/{orgId}/public-menu` | – | `200 { publicMenu: { enabled: boolean; slug: string; apiPath: string } }` |
| PATCH | `/api/orgs/{orgId}/public-menu` | `{ enabled: boolean }` | `200 { publicMenu }` — `enabled: true` exige escritura (402 en solo lectura); **`enabled: false` se permite siempre** |
| POST | `/api/orgs/{orgId}/public-menu/regenerate` (escritura) | – | `200 { publicMenu }` — slug nuevo; el QR anterior deja de funcionar |

### GET `/api/public/menu/{slug}` (público, sin autenticación)
El slug son 22 caracteres aleatorios (128 bits). Para el QR, la SPA debe tener una ruta pública (p. ej. `/carta/{slug}`) que llame a este endpoint.
```ts
200 {
  organization: { name: string; timezone: string };           // `timezone` (IANA): «Actualizado» se muestra en la hora del local, no en la del comensal
  allergens: { id: AllergenId; label: string; name: string }[]; // leyenda, en el orden oficial (name = nombre corto, NUEVO)
  statuses: { contains: 'Contiene'; traces: 'Puede contener trazas'; no: 'No contiene' };
  dishes: { name: string; category: string | null; description: string | null; allergens: AllergenMap }[]; // solo visibles Y revisados, en orden de carta (entrantes → principales → otras → postres → bebidas → sin categoría; `compareMenuCategories`) y nombre
  updatedAt: string | null;
  notice: string;                                             // aviso para mostrar al cliente
}
```
`notice` advierte siempre de consultar al personal y de posibles trazas por contaminación cruzada: muéstralo siempre visible y no digas nunca «Sin alérgenos» de forma tajante (usa «No se han declarado alérgenos en este plato»).
404 si el slug no existe, la carta está desactivada **o el local está en solo lectura** (prueba caducada, impago definitivo, cancelada, pendiente de eliminación). Sin ids ni datos internos. Cabecera `X-Robots-Tag: noindex, nofollow`. Límite 120/min por IP.

---

## 13. Tareas de hoy y cumplimiento — `/api/orgs/{orgId}/tasks`

### GET `/tasks/today`
"Hoy" es la fecha local en la zona horaria del local.
```ts
200 {
  date: string;              // AAAA-MM-DD local
  timezone: string;
  temperatures: {
    equipmentId: string; name: string; type: EquipmentType; minTemp: number | null; maxTemp: number | null;
    required: number;        // checksPerDay
    done: number;            // lecturas vigentes de hoy (máx. required)
    status: 'done' | 'pending';
    countsToday: boolean;    // NUEVO: false si el equipo se dio de alta o se reactivó HOY: se muestra (y lo registrado figura como hecho) pero no es exigible ni cuenta en `summary`
    correctedLater: number;  // NUEVO (I-1): lecturas de `done` que solo cuentan por correcciones de un día posterior
    withAlert: boolean;      // NUEVO (fase 1): alguna lectura vigente de hoy está fuera de rango → «Hecho con alerta» si status = 'done'
    remeasure: boolean;      // NUEVO (fase 1): la ÚLTIMA lectura vigente de hoy está fuera de rango → tarea «Volver a medir»; desaparece con una lectura posterior dentro de rango (o al corregir la lectura)
    lastReading: { value: number; outOfRange: boolean; at: string } | null;   // `at` = effectiveAt
  }[];                       // equipos activos con checksPerDay > 0
  cleaning: {
    cleaningPlanId: string; name: string; frequency: 'daily' | 'weekly' | 'monthly';
    status: 'done' | 'pending';
    countsToday: boolean;    // NUEVO: igual que en temperatures
    completedAt: string | null;   // effectiveAt del registro COMPLETO (las parciales no cuentan)
    correctedLater: boolean;      // NUEVO (I-1): hecha solo gracias a una corrección registrada en un día posterior al del hecho
    partial: { done: number; total: number; at: string; recordId: string } | null; // NUEVO: última limpieza parcial del periodo si aún no hay una completa
  }[];                       // planes activos que tocan hoy
  summary: { total: number; done: number; pending: number; percent: number;   // solo elementos con countsToday
             correctedLater: number;     // NUEVO (I-1): de `done`, cuántas tareas cuentan solo gracias a una CORRECCIÓN registrada en un día posterior al del hecho (informativo; no cambia el cálculo)
             doneWithAlert: number;      // NUEVO (fase 1): equipos hechos con alguna lectura fuera de rango (cuentan en `done`)
             remeasure: number };        // NUEVO (fase 1): equipos con «Volver a medir» pendiente (informativo; no cambia `pending` ni `percent`)
  alerts: {
    kind: 'temperatura_fuera_de_rango' | 'aceite_fuera_de_limite' | 'recepcion_rechazada' | 'recepcion_con_incidencia' /* NUEVO: aceptada caducada o por encima de la máxima */ | 'plagas_con_indicios' | 'incidencia_abierta';
    recordId: string; message: string; createdAt: string;
  }[];                       // alertas de hoy + incidencias abiertas de cualquier fecha (máx. 50 + 50)
}
```
**«Hecho con alerta» (fase 1).** Una lectura fuera de rango **cuenta como registro hecho** en `done`, `percent` y en el cumplimiento: el control se hizo y quedó documentado con su acción correctora; quitarlo del porcentaje castigaría precisamente al local que mide y anota la incidencia. La alerta y la remedición se informan aparte (`withAlert`, `remeasure`, `summary.doneWithAlert`, `summary.remeasure` y la lista `alerts`) para que no se confundan con «todo correcto». `remeasure` se deriva de los registros (no hay estado nuevo).

Los mensajes de las alertas usan formato es-ES («3,5 °C», «−18 °C», «al 27 %»). Reglas: un plan semanal toca el `weekday` indicado; uno mensual, el `monthDay`. Se considera hecho si hay un registro de limpieza **completo** del plan (por `effectiveAt`) desde el inicio de su periodo (lunes de la semana / día 1 del mes / hoy) hasta hoy. Las lecturas sustituidas por una enmienda no cuentan; la enmienda cuenta en el día del original. Las alertas «de hoy» son las de registros cuyo hecho es de hoy; `createdAt` de cada alerta = `effectiveAt`.

### GET `/tasks/compliance?from=AAAA-MM-DD&to=AAAA-MM-DD`
Rango máximo 92 días; los días futuros se omiten.
```ts
200 {
  from: string; to: string;
  days: { date: string; expected: number; done: number; percent: number | null; correctedLater: number }[]; // percent null si no había nada previsto
  overall: { expected: number; done: number; percent: number | null; correctedLater: number };
}
```
Lo esperado de cada día sale de la **configuración vigente ese día** (historial de equipos y planes): un equipo/plan se exige un día si estaba activo al empezar el día y sigue activo al terminarlo (o ahora, si es hoy), con la frecuencia vigente al final del día. Así, desactivarlo, reactivarlo o cambiar su frecuencia no reescribe el pasado, y el día de alta (o de reactivación/desactivación) no es exigible. Los registros cuentan por `effectiveAt`.
**`correctedLater` (NUEVO, I-1):** cuántas de las tareas `done` de ese día solo se cumplen gracias a una enmienda cuya fecha real de registro (`createdAt`, en la zona del local) es de un día **posterior** al del hecho. No cambia `done` ni `percent`; sirve para mostrar, p. ej., «2 cumplidas con corrección posterior» junto al porcentaje del día.

---

## 14. Informes — `/api/orgs/{orgId}/reports`

Query común: `from`, `to` (`AAAA-MM-DD`, inclusive, máx. 366 días) y `types` opcional (lista separada por comas de `RecordType`; vacío = todos). Disponibles para owner y manager, también en solo lectura. Quedan auditados.

### GET `/reports/pdf`
**Fase 1:** columna «Firma» con `signature` («Ana Martín (anotado por Laura Gil)»); en las enmiendas, «CORRECCIÓN de un registro anterior. Firmó: X · Corrigió: Y el … · Motivo: …» (y «Firmante anterior: Z» si cambió el firmante); en el original, «Corregido el … por Y (ver la corrección a continuación)» con Y = quien corrigió; orden original → corrección; recepción con «6 °C (Refrigerado, máx. 4 °C)» y «Aceptada con alerta: supera el límite de temperatura». La nota de la cabecera dice con exactitud: «La aplicación no permite modificar ni borrar registros: cada corrección se guarda como un registro nuevo, a continuación del original, con su autor, fecha y motivo. Si el establecimiento elimina el local en la aplicación, sus registros se conservan 30 días (durante los que puede restaurarlo) y después se borran definitivamente; su titular también puede pedir la eliminación inmediata.»

`200 application/pdf` con `Content-Disposition: attachment; filename="registros-{local}-{from}-a-{to}.pdf"`. A4 apaisado: cabecera con local, tipo, zona horaria con nombre legible («Hora peninsular y de Baleares», `timezoneLabel`), periodo y tipos; formatos es-ES (coma decimal, signo «−», «máx./mín.» en vez de «<=/>=»); limpiezas como «Completa (5 de 5)» o «Parcial (2 de 5)»; en el original corregido, «Corregido el … por …» (sin ids internos); una tabla por tipo (ordenada por fecha del hecho); «Fecha y hora» = fecha del **hecho** (`effectiveAt`); filas fuera de rango en rojo; enmiendas destacadas con su motivo, referencia cruzada y **cuándo y por quién** se enmendó; pie con fecha de generación y número de página. Fuente Unicode embebida: los textos salen completos (sin «…»; las celdas largas continúan en la página siguiente) y con cualquier letra latina, griega o cirílica; los caracteres sin glifo (muchos emojis, CJK) salen como `□`. Respuesta con `Content-Length` (el PDF se genera entero antes de enviarse). **Máximo 5000 registros**: si el periodo/tipos superan esa cifra → 400 `REPORT_TOO_LARGE` (mensaje: acota fechas o tipos, o usa el CSV), antes de empezar a generar. **NUEVO (I-1):** si en el periodo hay días con tareas cumplidas mediante una corrección hecha en un día posterior, el PDF incluye tras la cabecera el apartado «Cumplimiento completado con correcciones posteriores», con una nota por día («3 de noviembre de 2026: 1 tarea(s) cumplida(s) mediante una corrección hecha en un día posterior (cumplimiento del día: X de Y)»). Se genera en un `worker_thread` y se envía completo. Límites (B-2, ver 1.6): 10 / 10 min por local y por usuario; **1 PDF a la vez por local y por usuario** (429 propio); 180 s de generación por local y hora (429); y como mucho 2 PDF a la vez en el servidor, con **cola de espera de hasta 20 s** por orden de llegada antes del 429. La petición puede tardar, por tanto, hasta ~20 s más de lo habitual en responder: el frontend debe mostrar «Generando…» sin un timeout corto.

### GET `/reports/csv`
`200 text/csv; charset=utf-8` (con BOM UTF-8, separador `;`, decimales con coma, todas las celdas entre comillas; pensado para Excel en español). Columnas: `id, tipo, fecha_hora (fecha del HECHO), firmado_por_personal, firmado_por_usuario, dispositivo_cocina, alerta, enmienda_de, motivo_enmienda, corregido_por, equipo, valor_c, minimo_c, maximo_c, accion_correctora, plan_limpieza, items_realizados, items_no_realizados, observaciones, proveedor, producto, lote, temperatura_c, caducidad, resultado, motivo_rechazo, accion_aceite, compuestos_polares_pct, descripcion, accion, estado, persona_formada, curso, fecha_formacion, formador, horas, fecha_registro, enmendado_por, estado_limpieza, temperatura_maxima_c, caducada, firma, corregido_por_nombre, firmante_anterior, categoria_producto, temperatura_minima_c` (NUEVAS en la fase 1, al final: `firma` = `signature`; `corregido_por_nombre` = en el original, quién lo corrigió; `firmante_anterior` = en una enmienda que cambia el firmante, el anterior; `categoria_producto` y `temperatura_minima_c` de la recepción. **Corregido:** `enmendado_por` es ahora quien hizo la enmienda —el usuario en la web, el empleado en la tablet—; antes salía el firmante. Las cinco anteriores a estas, añadidas al final, por compatibilidad: hora real de inserción; en enmiendas, quién enmendó; «completa» o «parcial (2 de 5)»; temperatura máxima admisible de la recepción; «sí/no» si la mercancía estaba caducada). En el CSV los números negativos usan el guion ASCII («-18,5») para que Excel los reconozca como números. Orden por fecha del hecho. Las celdas que empiezan por `= + - @` (salvo números) llevan el prefijo `'` para evitar inyección de fórmulas.

Límite CSV: 20 / 10 min por local y por usuario. Máximo 500 000 filas: si se superarían → 400 `REPORT_TOO_LARGE` **antes** de empezar (antes se cortaba en silencio).

Errores (ambos): 400 si faltan fechas, `from > to`, rango > 1 año, años fuera de 2000–2100 o tipo desconocido; 429 por los límites anteriores.

---

## 15. Facturación (Stripe)

Precios: 12 €/mes o 120 €/año por local. Prueba de 14 días sin tarjeta al crear el local.

### GET `/api/orgs/{orgId}/billing` (miembro)
```ts
200 {
  billingEnabled: boolean;   // false si el servidor no tiene Stripe configurado
  prices: { monthly: { amount: 12; currency: 'EUR'; interval: 'month' }; annual: { amount: 120; currency: 'EUR'; interval: 'year' } };
  subscription: Subscription;
}
```

### POST `/api/orgs/{orgId}/billing/checkout` (owner; permitido en solo lectura)
Cuerpo: `{ plan: 'monthly' | 'annual' }` → `200 { url: string }`. Redirige el navegador a `url` (`window.location.href = url`). Si quedan ≥ 48 h de prueba, la suscripción empieza a cobrar al terminar la prueba.
Retorno: `{APP_URL}/locales/{orgId}/facturacion?checkout=ok` o `?checkout=cancelado`. El estado se actualiza por webhook (puede tardar unos segundos): vuelve a pedir `GET /billing` o `GET /api/orgs/{orgId}`.
**NUEVO (M-2):** si el local tiene una suscripción `incomplete` (primer pago a medias), se **anula** en Stripe antes de abrir el nuevo Checkout (si Stripe dice que ya se pagó → 409 «espera unos segundos y recarga»; si no se puede anular → 502 «No se ha podido anular el intento de pago anterior…»). Solo hay una sesión de Checkout abierta por local: la anterior se expira al pedir otra.
Errores: 403 (manager), 409 si ya existe una suscripción (usar el portal) o el local está pendiente de eliminación, 502 `BILLING_ERROR`, 503 `BILLING_NOT_CONFIGURED`.

### POST `/api/orgs/{orgId}/billing/portal` (owner)
Sin cuerpo → `200 { url: string }` (portal de cliente de Stripe: cambiar tarjeta, plan, cancelar, facturas). Vuelve a `{APP_URL}/locales/{orgId}/facturacion`.
Errores: 409 si no hay cliente de Stripe todavía, 502, 503.

### POST `/api/billing/webhook` (solo Stripe)
Firma `Stripe-Signature` verificada sobre el cuerpo crudo; idempotente por id de evento. Eventos usados: `checkout.session.completed`, `customer.subscription.created|updated|deleted`, `invoice.*` (p. ej. `invoice.paid`, `invoice.payment_failed`). En cada uno se **recupera la suscripción actual de Stripe** y se aplica su estado. Respuesta `200 { received: true, duplicate: boolean }`; 400 si la firma no es válida; **503 sin marcar el evento** (Stripe reintenta) si Stripe falla o el local aún no se puede identificar; 503 `BILLING_NOT_CONFIGURED` sin Stripe. Eventos de un local ya eliminado o de una suscripción que no es la actual del local → 200 sin efecto. **NUEVO (M-1, M-2, B-6):** (1) una suscripción **viva** de un local ya eliminado o pendiente de eliminación se **cancela** en Stripe (sin reembolso automático; queda en el log y en la auditoría como `billing.subscription_canceled` con `refund: 'manual_review'`); (2) una suscripción viva (`active`/`trialing`/`past_due`) **sustituye** a la actual si esta no está viva (p. ej. `incomplete` o `unpaid`), y la anterior se cancela; (3) nunca dos suscripciones vivas por local: se conserva la más reciente y se cancela la otra (log + auditoría, `reason: 'duplicate_subscription'`); si una cancelación falla → 503 y Stripe reintenta; (4) si el cliente de Stripe ya pertenece a otro local → 200, evento marcado como procesado y aviso en el log (antes 500).

**Estados y solo lectura**: `active`, `trialing`, **`past_due`** (periodo de gracia mientras Stripe reintenta el cobro, **como mucho 21 días**: pasado ese plazo, `readOnly: true` aunque Stripe no la haya cancelado — ver `pastDueSince`; `paymentFailed: true` → muestra un aviso «No hemos podido cobrar tu suscripción: actualiza el método de pago» con botón al portal) e `incomplete` (primer pago en curso) permiten escribir. `trial_expired` (prueba local caducada), `unpaid`, `canceled`, `incomplete_expired` y `paused` → solo lectura (402 `READ_ONLY` al escribir). Muestra un banner con un botón a Checkout (o al portal si `hasBillingAccount`). Checkout responde 409 si el local está pendiente de eliminación.

---

## 16. Modo cocina (kiosko) — `/api/kiosk`

Pensado para una tablet fija en cocina, **sin sesión de usuario**. Autenticación: cabecera `Authorization: Bearer <token del dispositivo>` (el `token` devuelto al crear el dispositivo). Sin cookies ni cabeceras CSRF. Mínimo privilegio: solo estas tres rutas; no puede ver ajustes, facturación, usuarios, registros existentes ni borrar nada. Un token revocado responde 401 `UNAUTHENTICATED` → la tablet debe pedir que un encargado la vuelva a vincular.

Flujo recomendado:
1. Un owner/manager crea el dispositivo desde la web (`POST /api/orgs/{orgId}/devices`) y la SPA muestra el token **una vez** (o lo guarda directamente en el `localStorage` de esa tablet si se configura desde la propia tablet).
2. La tablet llama a `GET /api/kiosk/context` y `GET /api/kiosk/tasks/today`.
3. El cocinero elige su nombre; si `hasPin`, teclea su PIN; se envía `POST /api/kiosk/records`.

### GET `/api/kiosk/context`
```ts
200 {
  device: { id: string; name: string };
  organization: { id: string; name: string; timezone: string; readOnly: boolean };
  staff: { id: string; name: string; hasPin: boolean }[];                     // solo activos
  equipment: { id; name; type; minTemp; maxTemp; checksPerDay }[];            // solo activos
  cleaningPlans: { id; name; frequency; weekday; monthDay; items: CleaningItem[] }[]; // solo activos
  suppliers: { id: string; name: string; products: string[]; defaultCategory: 'refrigerado' | 'congelado' | 'ambiente' | 'caliente' | null }[]; // defaultCategory: NUEVO
}
```
La tablet vuelve a pedir el contexto al mostrar «¿Quién eres?» (y al recuperar el foco o la conexión), así que una persona recién dada de alta aparece sin esperar.

### GET `/api/kiosk/tasks/today`
Misma respuesta que `GET /api/orgs/{orgId}/tasks/today`.

### POST `/api/kiosk/verify-pin` (NUEVO)
Cuerpo: `{ staffId: uuid; pin: string }` → `200 { staff: { id, name, hasPin } }`. Comprueba el PIN **al identificarse** en la tablet, antes de registrar nada, con los **mismos contadores atómicos** de fallos y bloqueo que el alta (5 fallos → 429 `PIN_LOCKED` 15 min; nunca se comprueban más de 5 PIN erróneos por ventana aunque lleguen en ráfaga) y los mismos límites por dispositivo (30 intentos / 15 min; 20 erróneos / 15 min). Errores: 401 `PIN_REQUIRED` (pin vacío), 401 `INVALID_PIN`, 429 `PIN_LOCKED`/`RATE_LIMITED`, 404, 400 (personal desactivado), 401 `UNAUTHENTICATED` (dispositivo revocado). Para personal sin PIN responde 200 directamente. El alta (`POST /records`) **sigue exigiendo y verificando** el PIN.

### POST `/api/kiosk/records`
Cuerpo: `{ staffId: uuid; pin?: string; type: RecordType; data: <entrada del tipo>; offline?; clientRecordedAt?; clientSentAt? }` (los tres últimos: cola sin conexión, §27) → `201 { record: Record }` (`user: null`, `deviceId` del dispositivo). Admite `Idempotency-Key` (§1.7; muy recomendable en la tablet, que reintenta con mala cobertura): una repetición devuelve `200` con el mismo registro.
- Si el miembro tiene PIN: sin `pin` → 401 `PIN_REQUIRED`; incorrecto → 401 `INVALID_PIN`; al 5.º fallo consecutivo → 429 `PIN_LOCKED` durante 15 min (`Retry-After`). El límite es estricto incluso con peticiones simultáneas (nunca se comprueban más de 5 PIN erróneos por ventana). Un encargado puede desbloquear con `POST /staff/{id}/unlock` o cambiando el PIN.
- Por dispositivo: más de 20 PIN erróneos en 15 min (sumando todas las personas) → 429 `RATE_LIMITED` también para PIN correctos hasta que pase la ventana; más de 120 registros/min → 429 `RATE_LIMITED`.
- 404 si `staffId` (u otros ids del `data`) no son del local; 400 si está desactivado o los datos no son válidos; 402 `READ_ONLY` si la suscripción no está activa.
- Las enmiendas generales se hacen desde la web; desde la tablet solo se puede corregir el registro recién hecho (abajo).

### POST `/api/kiosk/records/{recordId}/amendments` (NUEVO, fase 1)
Corrige desde la tablet el registro **recién hecho**: crea una **enmienda** (nunca borra) con la misma persona o la persona correcta.
Cuerpo: `{ staffId: uuid; pin?: string; reason: 'wrong_value' | 'wrong_person' | 'other'; reasonText?: string (≤500); data?: <entrada completa del tipo>; newStaffId?: uuid; newStaffPin?: string }` → `201 { record }` (o `200` con la misma `Idempotency-Key`; el PIN no cuenta para la comparación).
- `staffId`/`pin`: la persona que hizo el registro, con su PIN si lo tiene (mismos contadores y bloqueos que el alta).
- `wrong_value`: `data` obligatoria. `other`: `reasonText` obligatorio (y `data`). `wrong_person`: `newStaffId` obligatorio (distinto de `staffId`, activo) y su PIN en `newStaffPin` si lo tiene; `data` opcional (sin ella se reutilizan los datos del original).
- Motivo guardado: «Me equivoqué de número», «Me equivoqué de persona (figuraba Luis Pérez)» o el texto de «otro» (`kioskAmendmentReason`). La enmienda queda con `user: null`, el `deviceId` de la tablet y, como firmante, la persona (o la nueva persona); `correctedBy` es esa persona.
- Comprobaciones del servidor: registro del mismo local (si no, 404); hecho **por este dispositivo**, por **esta persona**, que no sea una enmienda ni un registro web y creado hace como mucho **2 minutos** (`KIOSK_CORRECTION_MINUTES`) más 30 s de margen → si no, 403 `CORRECTION_NOT_ALLOWED`; ya corregido → 409. Errores de PIN como en el alta (401 `PIN_REQUIRED`/`INVALID_PIN`, 429 `PIN_LOCKED`); si el que falla es el de la persona correcta, `details[0].path = "newStaffPin"`. 402 en solo lectura. Límite: 20 correcciones / 10 min por dispositivo.

### POST `/api/kiosk/exit` y POST `/api/kiosk/unpair` (NUEVO, fase 1)
Salir del modo cocina y desvincular la tablet exigen el **email y la contraseña de un propietario o encargado de ese local**, comprobados en el servidor (nunca un secreto guardado en la tablet).
Cuerpo: `{ email: string; password: string }` → `200 { ok: true, by: { name: string } }`. `unpair` además **revoca el dispositivo** (el token deja de valer: 401 en adelante). Errores: 401 `INVALID_CREDENTIALS` (mismo mensaje si el email no existe, la contraseña no coincide o la cuenta no es propietaria ni encargada del local; mismo coste de cálculo), 429 `RATE_LIMITED` (10 intentos / 15 min por dispositivo y techo de login por cuenta), 400 si faltan datos. Auditoría: `device.kiosk_exit`, `device.revoked` (`fromKiosk: true`) y `device.kiosk_auth_failed`. Se permiten en solo lectura. «Salir» no desvincula: la tablet muestra una pantalla neutra («Volver al modo cocina» / «Entrar como encargado»), nunca la portada comercial.

---

## 17. Resumen de rutas

| Método | Ruta | Auth |
|---|---|---|
| GET | `/healthz`, `/readyz` | – |
| POST | `/api/auth/register` · `/verify-email` · `/password-setup` · `/resend-verification` · `/login` · `/logout` · `/password-reset/request` · `/password-reset/confirm` · `/email-change/confirm` | – |
| POST | `/api/auth/logout-all` | sesión |
| GET/PATCH | `/api/account/email-preferences` · `/api/orgs/{orgId}/first-steps` | sesión |
| GET/POST | `/api/email/unsubscribe` · POST `/api/email/resubscribe` | token firmado (sin sesión ni CSRF) |
| GET | `/demo/`, `/demo/*` | – (si la demo está compilada) |
| GET/PATCH/DELETE | `/api/account` | sesión |
| POST | `/api/account/password` · `/api/account/email` | sesión |
| POST | `/api/invitations/preview` | – |
| POST | `/api/invitations/accept` | sesión |
| GET/POST | `/api/orgs` | sesión |
| GET/PATCH/DELETE | `/api/orgs/{orgId}` | miembro (PATCH/DELETE owner) |
| POST · DELETE | `/api/orgs/{orgId}/restore` · `/api/orgs/{orgId}/permanent` | owner |
| GET/PATCH | `/api/orgs/{orgId}/membership` | miembro |
| GET | `/api/orgs/{orgId}/export` · `/audit` | owner |
| GET · PATCH/DELETE | `/api/orgs/{orgId}/members` · `/members/{userId}` | miembro · owner |
| GET/POST · DELETE | `/api/orgs/{orgId}/invitations` · `/invitations/{id}` | owner |
| GET/POST · PATCH · POST | `/api/orgs/{orgId}/staff` · `/staff/{id}` · `/staff/{id}/unlock` | miembro |
| GET/POST · DELETE | `/api/orgs/{orgId}/devices` · `/devices/{id}` | miembro |
| GET/POST · GET/PATCH | `/api/orgs/{orgId}/equipment` · `/equipment/{id}` | miembro |
| GET/POST · GET/PATCH | `/api/orgs/{orgId}/cleaning-plans` · `/cleaning-plans/{id}` | miembro |
| GET/POST · GET/PATCH/DELETE | `/api/orgs/{orgId}/suppliers` · `/suppliers/{id}` | miembro |
| GET/POST · GET · POST | `/api/orgs/{orgId}/records` · `/records/{id}` · `/records/{id}/amendments` | miembro |
| GET/POST · GET/PATCH/DELETE | `/api/orgs/{orgId}/dishes` · `/dishes/{id}` | miembro |
| GET/PATCH · POST | `/api/orgs/{orgId}/public-menu` · `/public-menu/regenerate` | miembro |
| GET | `/api/orgs/{orgId}/tasks/today` · `/tasks/compliance` | miembro |
| GET | `/api/orgs/{orgId}/reports/pdf` · `/reports/csv` | miembro |
| GET/POST · POST · PATCH | `/api/orgs/{orgId}/custom-templates` · `/custom-templates/suggestions` · `/custom-templates/{id}` (fase 2) | miembro |
| GET/POST | `/api/orgs/{orgId}/verifications` (fase 2) | miembro |
| GET · POST | `/api/orgs/{orgId}/billing` · `/billing/checkout`, `/billing/portal` | miembro · owner |
| POST | `/api/billing/webhook` | firma Stripe |
| GET · POST | `/api/kiosk/context`, `/api/kiosk/tasks/today` · `/api/kiosk/records`, `/api/kiosk/verify-pin`, `/api/kiosk/records/{id}/amendments`, `/api/kiosk/exit`, `/api/kiosk/unpair` | Bearer de dispositivo (exit/unpair: además contraseña de propietario o encargado) |
| GET | `/api/public/menu/{slug}` | – |

"miembro" = owner o manager. Las rutas que crean o modifican datos exigen además que la suscripción permita escritura (§5).

---

## 18. Cambios de esta versión que afectan al frontend

Todos son **aditivos** salvo el cambio de comportamiento de `DELETE /api/orgs/{orgId}` y de `past_due`.

1. **Borrado diferido de locales.** Tras `DELETE /api/orgs/{orgId}` (204) el local **sigue existiendo**: no lo quites de la lista ni redirijas como si se hubiera borrado; recárgalo. Si `organization.deletionScheduledAt` no es `null`, muestra un banner «Este local se eliminará definitivamente el {fecha}» con botones «Restaurar» (`POST /restore`, solo owner) y «Eliminar ya definitivamente» (`DELETE /permanent` con contraseña, solo owner, confirmación fuerte). En ese estado: formularios deshabilitados (solo lectura), Checkout oculto, informes/exportación disponibles. `GET /api/account` también trae `deletionScheduledAt` por local (para marcarlo en el selector). Los textos de confirmación del borrado deben decir que hay 30 días para restaurar.
2. **`past_due` ya no es solo lectura.** Usa `subscription.paymentFailed` para mostrar un aviso de pago fallido (con enlace al portal) sin deshabilitar nada. `incomplete` también es escribible.
3. **Fecha del hecho.** `Record.effectiveAt` es la fecha que debe mostrarse como fecha del registro (historial, detalle); en enmiendas, muestra aparte «enmendado el `createdAt` por …». El historial ya viene ordenado y filtrado por `effectiveAt`.
4. **Tareas de hoy.** Nuevo `countsToday` en `temperatures[]` y `cleaning[]`: si es `false` (alta o reactivación hoy) muéstralo como «opcional hoy / empieza a contar mañana»; `summary` ya lo excluye.
5. **Idempotencia.** Envía `Idempotency-Key: crypto.randomUUID()` (una por registro, reutilizada en reintentos) en `POST /records`, en las enmiendas y, sobre todo, en `POST /api/kiosk/records`. Trata `200` como éxito igual que `201`.
6. **CSV**: puede responder `400 REPORT_TOO_LARGE` (muestra `error.message`). Tiene dos columnas nuevas al final.
7. **Auditoría**: nuevos eventos `org.deletion_scheduled` y `org.restored` (añade sus etiquetas).
8. **Rutas de la SPA**: `GET /` y cualquier ruta de la SPA devuelven `index.html` con cualquier `Accept`; `X-Robots-Tag: noindex, nofollow` se aplica por **lista blanca** (I-4): solo `/`, `/aviso-legal`, `/privacidad`, `/terminos` y `/cookies` (ruta exacta, con o sin query) son indexables; cualquier otra ruta, incluidas variantes como `/Locales/x`, `//locales/x` o `/locales%2Fx`, lleva `noindex`. Si se añade una página pública nueva que deba indexarse, hay que añadirla a `INDEXABLE_PATHS` (`server/src/app.ts`).

---

## 19. Cambios de la ronda previa al lanzamiento

Todos aditivos salvo donde se indica (reglas de validación más estrictas).

1. **Mensajes de validación en español** en todos los 400 (zod incluido), con el nombre del campo; `error.message` resume el primer error (§1.1).
2. **Contraseñas**: solo se rechaza la coincidencia exacta con comunes / email / nombre; mensajes que explican el motivo (§3).
3. **Limpieza** (más estricta): al menos una zona hecha; una limpieza parcial no cuenta como hecha (`tasks/today` → `partial`; cumplimiento) (§10, §13).
4. **Recepción**: `maxTemperature`, `expired`, `temperatureOutOfRange`, `correctiveAction` obligatoria al aceptar mercancía caducada o demasiado caliente; nueva alerta `recepcion_con_incidencia` (§10, §13).
5. **Formación** (más estricta): sin fechas futuras; horas no negativas.
6. **Alérgenos**: `allergensReviewed`/`allergensReviewedAt`; la carta pública solo muestra platos revisados, en orden de carta, con aviso de trazas; `ALLERGEN_NAMES` (§12). Migración `0004_allergen_review.sql`.
7. **Kiosko**: `POST /api/kiosk/verify-pin` (§16).
8. **Emails**: si se configura `SUPPORT_EMAIL` en el servidor (opcional), todos los emails terminan con «¿Necesitas ayuda? Escríbenos a …».
9. **PDF/CSV**: textos sin ids internos, zona horaria legible, formatos es-ES, columnas CSV nuevas al final (§14).
10. **`INVALID_TOKEN`**: un único mensaje completo y bien puntuado (§1.1).
11. **Auditoría**: `AUDIT_EVENT_LABELS` con la etiqueta de todos los eventos (§5).

---

## 20. Cambios de la fase 1 (integridad de registros y seguridad alimentaria)

Todos aditivos salvo donde se indica.

1. **Firma legible** `Record.signature` («Ana Martín (anotado por Laura Gil)») y `Record.correctedBy` en las enmiendas (§10). El PDF y el CSV usan el mismo texto (`firma`, nueva columna CSV).
2. **Autor de la corrección** = quien la hizo, nunca el firmante del original, en la app, el PDF («Firmó: X · Corrigió: Y el … · Motivo: …») y el CSV (`enmendado_por` corregido; `corregido_por_nombre` y `firmante_anterior` nuevas) (§10, §14).
3. **Orden estable** original → corrección (también con la misma hora y en cadenas) en historial, PDF, CSV y «Hoy» (columna `records.seq`, migración `0006_record_integrity.sql`, aditiva) (§10).
4. **Enmiendas web (cambio de comportamiento):** sin `staffId` se conserva el firmante del original; con otro `staffId` se cambia (motivo obligatorio) (§10).
5. **Recepción:** `category` (refrigerado/congelado/ambiente/caliente) con límite por defecto coherente con las plantillas, `minTemperature`, `categoryAssumed`; validación en el servidor de la acción correctora fuera de límite; regla segura para clientes antiguos (§10). `Supplier.defaultCategory` (columna `suppliers.default_category`, migración `0006`) (§11), también en el contexto del kiosko (§16).
6. **Hoy:** `withAlert`, `remeasure`, `summary.doneWithAlert`, `summary.remeasure` (§13). El cumplimiento no cambia: «Hecho con alerta» cuenta como hecho.
7. **Kiosko:** `POST /api/kiosk/records/{id}/amendments` (corregir en 2 minutos), `POST /api/kiosk/exit` y `POST /api/kiosk/unpair` (contraseña de responsable); error `CORRECTION_NOT_ALLOWED`; eventos de auditoría `device.kiosk_exit` y `device.kiosk_auth_failed` (§1.1, §1.6, §16).
8. **PDF:** la nota de conservación describe con exactitud lo que hace la aplicación (§14).
9. **Base de datos:** los despliegues de ejemplo separan por defecto el rol propietario (migraciones) del rol de ejecución de la app, que no puede modificar ni borrar registros (docs/OPERACIONES.md, apartado 13).

---

## 21. Cambios tras la evaluación de la fase 1

1. **Recepción (más estricta):** sin `category` y con temperatura por encima de 4 °C (refrigerado presupuesto) se exige `correctiveAction` (400 `data.correctiveAction`) y queda con alerta. Con `category`, `maxTemperature`/`minTemperature` de la petición **se ignoran**: el límite es el de referencia o el propio del proveedor. Sin `category`, una máxima explícita nunca pasa de 4 °C. Al **aceptar** refrigerado, congelado o caliente, `temperature` es obligatoria (400 `data.temperature`). Nuevos campos almacenados: `limitSource` (`referencia` | `proveedor` | `peticion` | `presupuesta`) y `limitDiffersFromReference`. Nueva columna CSV al final: `limite_del_proveedor`. El PDF marca «límite del proveedor».
2. **Proveedores:** `receptionLimit: number | null` (máx. en refrigerado/congelado, mín. en caliente), solo dentro de `SUPPLIER_LIMIT_RANGES` (refrigerado 0–8 °C, congelado −25 a −15 °C, caliente 63–90 °C); fuera → 400 `receptionLimit`. Al cambiar la categoría sin indicar límite, el propio anterior se borra. También en el contexto del kiosko.
3. **Firma:** en una corrección **web** con empleado, `signature` es «Marta Gil (anotado por Laura Gil)» (antes «Marta Gil»). Desde la tablet sigue sin «anotado por».
4. **Kiosko:** `POST /api/kiosk/records/{id}/amendments` comprueba el plazo y «ya corregido» **dentro** de la idempotencia: un reintento con la misma `Idempotency-Key` devuelve 200 con la misma corrección. `POST /api/kiosk/exit` y `/unpair`: los límites cuentan solo fallos, por cuenta y tablet (10 / 15 min) y por tablet (30 / 15 min); un acierto no cuenta.
5. **Hoy:** `temperatures[].remeasureFrom` (ISO o null): si la acción incluye «Repetiré la medición en 30 min» (`REMEASURE_ACTION`), desde cuándo toca volver a medir.
6. **PDF:** las lecturas fuera de rango vigentes llevan «Hecho con alerta» en Notas; la nota de conservación dice que el titular puede eliminar el local de forma inmediata desde la aplicación tras marcarlo para eliminación.
7. **Base de datos (migraciones 0007 y 0008, aditivas):** `created_at` y `seq` de los registros los pone PostgreSQL cuando inserta un rol que no es el propietario; `organizations.purge_requested_at`; funciones `enregla_purge_organization`, `enregla_purge_audit_events` y `enregla_pseudonymize_audit` (SECURITY DEFINER, `search_path` fijo); `suppliers.reception_limit`. La eliminación inmediata (`DELETE /orgs/{id}/permanent`) registra `purge_requested_at` y purga con la función; restaurar o volver a programar la eliminación lo borra.
8. **Producción:** la app no arranca si ve `POSTGRES_PASSWORD`, `DB_OWNER_PASSWORD` o `DB_APP_PASSWORD` en su entorno, ni si su rol es superusuario o propietario de `records` (salvo `ALLOW_PRIVILEGED_DB_ROLE=true`).

## 22. Cambios tras la segunda evaluación de la fase 1

El producto aún no tiene clientes ni versiones antiguas instaladas, así que estos cambios hacen **obligatorios** campos que antes eran opcionales (no hay que mantener compatibilidad con clientes antiguos).

1. **Recepción (§10):** `category` **obligatoria** (400 `data.category`); `maxTemperature`/`minTemperature` se ignoran; temperatura obligatoria al aceptar refrigerado, congelado o caliente; `categoryReason` obligatorio al registrar «ambiente» con un proveedor habitualmente refrigerado/congelado/caliente. Nuevos campos almacenados: `categoryDiffersFromSupplier`, `categoryReason`. Desaparecen `limitSource: 'peticion' | 'presupuesta'` y `categoryAssumed: true` en registros nuevos.
2. **Eliminación inmediata:** `DELETE /api/orgs/{orgId}/permanent` responde **`202 { purgeRequestedAt, message }`** (antes 204) y el local se borra en la siguiente pasada del mantenimiento (cada hora). `Organization.purgeRequestedAt: string | null` (NUEVO). La interfaz debe decir «se eliminará en la próxima hora» y no tratar el local como borrado. Un local pendiente que se queda sin miembros ya **no** se purga al momento: espera a su fecha.
3. **Purgas fuera de la app:** los locales y la auditoría antigua los purga el servicio `maintenance` con el rol propietario (`node dist/scripts/maintenance.js --loop 3600`). La tarea diaria de la app ya no purga auditoría ni locales; solo cancela la facturación de los locales que van a purgarse (`RetentionResult.organizations` cuenta esos locales; `auditEvents` es 0).
4. **Auditoría nueva:** `org.purge_requested` (petición del titular), `org.purged` (purga del mantenimiento; `metadata.reason`: `plazo_vencido` | `eliminacion_inmediata_solicitada` (§23), `metadata.records`), `db.org_deletion_changed` y `db.membership_deleted` (los escribe la base de datos, con `session_user` e IP del cliente de PostgreSQL), `maintenance.purge_blocked` (salvaguarda: más de `max_purges_per_day` purgas en 24 h). `created_at` de la auditoría lo pone siempre la base de datos para el rol de la app. Retención mínima de 12 meses fijada en la base de datos.
5. **Kiosko, límite de PIN por tablet:** solo cuentan los **fallos** (20 / 15 min por defecto). Superado el tope, un PIN **correcto** sigue entrando; uno erróneo responde 429 `RATE_LIMITED` y cuenta igualmente para el bloqueo de esa persona (5 fallos). Ya no hay límite por número de identificaciones o registros con PIN (antes 30 / 15 min, que bloqueaba en horas punta).
6. **Kiosko, «Corregir»:** la interfaz llama a `POST /api/kiosk/verify-pin` con el PIN de quien registró **antes** de abrir el formulario de corrección (y lo vuelve a enviar en la corrección, que el servidor comprueba de nuevo).
7. **Hoy (#14):** sin cambios en la API; la interfaz resalta «Ya toca volver a medir» cuando `remeasureFrom` ≤ ahora (sin notificación).
8. **Producción:** la app no arranca si detecta **cualquier** problema en los permisos de su rol (también si es miembro del propietario o de un superusuario, con `pg_has_role`; si puede ejecutar la purga o crear tablas temporales). Tampoco si ve `DB_BACKUP_PASSWORD`. (Desde §23, sin excepciones: `ALLOW_PRIVILEGED_DB_ROLE` ya no existe.)
9. **Base de datos (migración 0009, aditiva):** `organizations.purge_blocked_reason`; tabla `enregla_owner_settings` (`org_deletion_grace_days`, `max_purges_per_day`, `audit_min_months`); funciones de trigger y SECURITY DEFINER con `search_path = pg_catalog, public, pg_temp` y nombres cualificados; `REVOKE TEMPORARY ON DATABASE … FROM PUBLIC`; `UPDATE` por columnas en `equipment` y `cleaning_plans` (sin `created_at`) para el rol de la app.

## 23. Cambios tras la tercera evaluación de la fase 1

1. **`DELETE /api/orgs/{orgId}/permanent`:** guarda también quién la pidió (`purge_requested_by`; la base de datos exige que sea propietario del local). `org.purged` lleva `reason: 'plazo_vencido' | 'eliminacion_inmediata_solicitada'` (antes `…_del_titular`), `deletion_requested_by` y `purge_requested_by`.
2. **Purga y facturación:** la purga (servicio `maintenance`) no borra un local mientras alguna suscripción que haya tenido no esté comprobada en Stripe como terminada; nuevo evento `db.org_billing_changed` (cambios de `stripe_subscription_id` y `subscription_status`, escrito por la base de datos).
3. **Auditoría:** los eventos `db.*`, `org.purged` y `maintenance.*` solo los escribe la base de datos (la app recibe un error si lo intenta). La hora de registros y auditoría es la del reloj en el INSERT (`clock_timestamp()`), también en transacciones largas.
4. **Registros:** una enmienda solo puede corregir un registro del mismo local y tipo; equipo, plan, persona, tablet y proveedor (`data.supplierId`) deben ser del mismo local, y `data.equipmentId`/`data.cleaningPlanId` deben coincidir con las columnas (si no, error de la base de datos → 500; la API ya lo validaba antes con 404/400).
5. **Recepción (§10):** si `supplierName` (sin `supplierId`) coincide, sin distinguir mayúsculas ni espacios, con un proveedor del local, se trata como ese proveedor (se guarda su `supplierId` y su nombre; su categoría habitual y su límite cuentan). En una **corrección** que pasa de refrigerado, congelado o caliente a ambiente, `categoryReason` es obligatorio (400 `data.categoryReason`); se guarda `categoryChangedFrom` y el PDF lo indica («antes refrigerado; motivo: …»).
6. **PIN (kiosko):** bloqueo **progresivo**: 1 min, luego 5 y luego 15 (`PIN_LOCKED` con `Retry-After` del bloqueo real) mientras nadie acierte; un acierto o un desbloqueo lo reinicia. NUEVO `POST /api/kiosk/staff/{staffId}/unlock` (dispositivo) con `{ email, password }` de un propietario o encargado (mismos límites que `/exit`) → `200 { ok: true, by: { name }, staff: { id, name } }`; 401 `INVALID_CREDENTIALS`, 404, 429. Auditoría `staff.pin_unlocked`.
7. **Producción:** la comprobación de arranque detecta además `pg_execute_server_program`, `pg_read_server_files`, `pg_write_server_files`, `pg_write_all_data` y los atributos `CREATEROLE`, `CREATEDB`, `BYPASSRLS` y `REPLICATION` (también por pertenencia). El mensaje distingue «rol equivocado» (conecta con `enregla_app`) de «permisos» (ejecuta `migrate`). `ALLOW_PRIVILEGED_DB_ROLE` **ya no existe**.
8. **Base de datos (migración 0010, aditiva):** `organizations.purge_requested_by`, `staff.pin_lock_level`, tabla `enregla_org_subscriptions` (solo propietario), índices únicos `(organization_id, id)` y FK compuestas; `migrate` (`applyAppRolePrivileges`) revoca EXECUTE de PUBLIC en todas las funciones (y por defecto en las futuras), TEMPORARY y CREATE en la base, concede al rol de la app solo sus funciones y al de copias (`BACKUP_DB_ROLE`) solo `SELECT`, con políticas RLS que le ocultan las tablas que no se copian.

## 24. Fase 2 (A1 y A2): PDF de inspección y registros de las guías oficiales

Todos los cambios son **aditivos** (migración `0011_fase2_inspeccion_y_registros.sql`): ningún campo existente cambia de forma ni de significado.

### 24.1 Datos del establecimiento y valores de referencia — `PATCH /api/orgs/{orgId}` (owner, escritura)

Campos nuevos, todos opcionales; `null` o `''` los vacía:

| Campo | Validación |
|---|---|
| `legalName` (razón social) | ≤ 200 |
| `taxId` (NIF / NIE / CIF) | se normaliza (sin espacios, puntos ni guiones, en mayúsculas) y se comprueba la letra o el carácter de control → 400 `taxId` |
| `address` | ≤ 300 |
| `postalCode` | 5 cifras de 01 a 52 → 400 `postalCode` |
| `city`, `province` | ≤ 100 |
| `sanitaryRegistry` (RGSEAA o autorización) | texto libre ≤ 60; **no** se rechaza si no sigue `NN.NNNNN/XX` (se devuelve `sanitaryRegistryFormatOk: false` para avisar) |
| `referenceValues` | objeto parcial `{ cookingMinTemp, cookingEggMinTemp, reheatMinTemp, coolingTargetTemp, coolingMaxMinutes, coolingStartTemp }` (márgenes vigentes en §25: cocinado 65–100 °C, con huevo fresco 70–100 °C y nunca menor que el de cocinado, regeneración 70–100 °C, 0–15 °C, 30–360 min enteros y partida 50–75 °C); se combina con lo guardado; `null` en una clave vuelve al valor por defecto |

`orgView` añade `establishment: { legalName, taxId, address, postalCode, city, province, sanitaryRegistry, sanitaryRegistryFormatOk }`, `referenceValues` (los vigentes: los del local o los orientativos `{ cookingMinTemp: 70, cookingEggMinTemp: 75, reheatMinTemp: 74, coolingTargetTemp: 10, coolingMaxMinutes: 120, coolingStartTemp: 60 }`, ver §25) y `referenceValuesCustom` (solo los cambiados). Fuentes en `docs/VALORES-DE-REFERENCIA.md`. La auditoría `org.updated` lleva `metadata.changes` con el valor anterior y el nuevo de cada dato del establecimiento y de `reference_values`. `GET /export` incluye `establishment`, `referenceValues`, `customTemplates` y `verifications`.

`GET/PATCH /membership`: nuevo `weeklyReviewReminder` (por defecto `true`); el PATCH acepta `dailyReminder` y/o `weeklyReviewReminder` y devuelve ambos. El lunes, si la semana anterior no está revisada, el email del recordatorio diario lo dice (o se envía solo ese aviso, «Revisión semanal pendiente», si no hay tareas pendientes).

### 24.2 Tipos de registro nuevos (`POST /records`, `POST /api/kiosk/records`, enmiendas)

`RECORD_TYPES` añade `cocinado`, `enfriamiento` y `personalizado` (también en `?types=` de los informes y en `?type=` del historial).

| Tipo | Entrada `data` | Almacenado | Alerta |
|---|---|---|---|
| `cocinado` | `{ product, process: 'cocinado' \| 'regeneracion', coreTemp, minutes?, minutesAtTemp?, correctiveAction? }` | + `referenceTemp` (la del local en ese momento), `outOfRange`. `minutesAtTemp` (entero 0–1440, opcional): minutos que se mantuvo esa temperatura en el centro (orientativo AESAN: 70 °C ≥ 2 min); **no** es obligatorio ni genera alerta; el PDF («durante N min») y el CSV (`minutos_a_esa_temperatura`) lo muestran si existe | `coreTemp < referenceTemp` → `correctiveAction` obligatoria (400 `data.correctiveAction`) |
| `enfriamiento` (inicio) | `{ phase: 'inicio', product, startTemp, notes? }` | igual | nunca |
| `enfriamiento` (cierre) | `{ phase: 'fin', startRecordId, endTemp?, discarded?, correctiveAction? }` | `{ phase, startRecordId (raíz), product, startTemp, startedAt, endedAt, endTemp, minutes, targetTemp, maxMinutes, overTemp, overTime, discarded, outOfRange, correctiveAction }`; columna `related_record_id` = inicio | `endTemp > targetTemp`, `minutes > maxMinutes` o `discarded` → acción obligatoria. Sin `endTemp` y sin `discarded` → 400 `data.endTemp`. Segundo cierre del mismo inicio → **409**. Inicio inexistente o que no es un inicio → 404 |
| `personalizado` | `{ templateId, items?: [{ itemId, ok }], reading?, answer?, notes?, correctiveAction? }` según el tipo de la plantilla | `{ templateId, templateName, kind, notes, items: [{ itemId, label, ok }], failed }` (lista), `{ reading, unit, min, max, outOfRange }` (valor) o `{ answer }` (sí/no); columna `custom_template_id` | algún punto «no», valor fuera de `[min, max]` o respuesta «No» → acción obligatoria. Lista: hay que contestar todos los puntos (400 `data.items`). Plantilla desactivada → 400 `data.templateId` (sus correcciones sí se admiten) |

El cierre de un enfriamiento **no modifica** el inicio: es un registro nuevo enlazado. Los minutos se calculan con la hora del servidor (inicio = `effectiveAt` del inicio). Una corrección del cierre conserva los minutos y el criterio aplicados al cerrar; no puede cambiar de enfriamiento ni de fase (400 `data.phase`).

### 24.3 Registros personalizados — `/api/orgs/{orgId}/custom-templates` (miembro)

- `GET /` → `{ items: CustomTemplate[], suggestions: [{ key, name, kind, items?, unit?, min?, max?, frequency, timesPerDay?, weekday?, monthDay?, instructions, when, source, activated }] }`. `CustomTemplate = { id, name, kind: 'checklist'|'numeric'|'yesno', items: [{ id, label }], unit, min, max, frequency: 'daily'|'weekly'|'monthly'|'on_demand', timesPerDay, weekday, monthDay, instructions, suggestionKey, source, active, createdAt }`.
- `POST /` (escritura) → 201 `{ template }`. Cuerpo: `{ name, kind, items?, unit?, min?, max?, frequency, timesPerDay?, weekday? (semanal), monthDay? (mensual, 1–28), instructions?, active? }`. Máximo 100 por local (409).
- `POST /suggestions` `{ key }` (escritura) → 201 la crea o 200 si ya existía (la reactiva). Claves: `agua_cloro`, `termometros`, `mantenimiento`, `buenas_practicas`.
- `PATCH /{id}` (escritura): todos los campos salvo `kind` (no se cambia: los registros lo usan). Los puntos conservan su `id` si se envía.
- **No hay DELETE**: desactivar (`active: false`) deja de pedirla y conserva sus registros. Auditoría `custom_template.created` / `custom_template.updated`.

Cuentan en Hoy y en el cumplimiento con **vigencia histórica** (tabla `custom_template_config_history`, como equipos y planes): diaria N veces → N tareas al día; semanal y mensual → 1 tarea el día que toca, hecha si hay algún registro en la semana o el mes; `on_demand` no cuenta. El día de alta o reactivación no es exigible.

### 24.4 Verificación del responsable — `/api/orgs/{orgId}/verifications` (miembro)

- `GET /?from=AAAA-MM-DD&to=AAAA-MM-DD` → `{ items: [{ id, from, to, kind: 'week'|'month'|'custom', comment, user: { id, name, role }, createdAt }] }` (las que se solapan con el periodo, la más reciente primero).
- `POST /` (escritura) `{ from, to, kind?, comment? }` → 201 `{ verification }`. 400 si `to` es posterior a hoy (fecha local), si el periodo pasa de 366 días, si `kind: 'week'` no va de lunes a domingo o si `kind: 'month'` no va del día 1 al último. Auditoría `report.verified`.
- Es un **hecho inmutable**: no hay PATCH ni DELETE, la base de datos rechaza `UPDATE`/`DELETE` (y el rol de la app no tiene esos permisos), la hora la pone el reloj de PostgreSQL y quien verifica debe ser propietario o encargado del local con ese rol. Una verificación posterior del mismo periodo **se añade**.

### 24.5 Hoy y cumplimiento

`GET /tasks/today` (y `/api/kiosk/tasks/today`) añade:
- `custom: [{ templateId, name, kind, frequency, required, done, status, countsToday, withAlert, lastAt }]` (los que tocan hoy; cuentan en `summary`).
- `coolings: [{ recordId, product, startTemp, startedAt, deadline, minutesElapsed, overdue, targetTemp, maxMinutes }]`: enfriamientos sin cerrar.
- `review: { from, to, due, verified }`: semana anterior (lunes–domingo); `due` si el local ya existía al terminarla.
- `alerts[].kind` nuevos: `cocinado_por_debajo`, `enfriamiento_fuera_de_criterio`, `enfriamiento_sin_cerrar` (en curso más allá del tiempo máximo; `recordId` = inicio) y `registro_personalizado_no_conforme`.

`GET /tasks/compliance`: cada día añade `missing: [{ kind: 'temperatura'|'limpieza'|'personalizado', id, name, expected, done, partial?, frequency }]` (qué tarea faltó, con la misma vigencia histórica que el cálculo; `partial: true` si solo hubo una limpieza parcial) y `overall.daysWithGaps`.

`GET /api/kiosk/context` añade `customTemplates` (activos) y `referenceValues`.

### 24.6 Informes

- **PDF**: portada (nombre comercial, razón social, NIF/CIF, dirección, nº de Registro Sanitario o «No indicado», periodo, tipos, fecha de generación y quién lo generó), resumen del periodo (cumplimiento con el mismo cálculo que la app, alertas y cuántas tienen acción correctora, incidencias del periodo abiertas, días con huecos), verificaciones que se solapan con el periodo («Verificado por … el …», indicando si cubren todo el periodo), tablas agrupadas por equipo (con su rango), por plan y por registro personalizado, limpiezas parciales en naranja, sección «Tareas sin registrar» por día (máx. 3000 líneas, con aviso si hay más), espacio «Revisión y firma del responsable» y «Página X de Y» en todas las páginas. Mismos límites que antes (5000 filas, 64 MiB, worker).
- **CSV**: columnas nuevas al final: `proceso`, `temperatura_centro_c`, `referencia_c`, `minutos`, `fase_enfriamiento`, `inicio_enfriamiento_de`, `temperatura_inicio_c`, `temperatura_fin_c`, `criterio_temperatura_c`, `criterio_minutos`, `desechado`, `registro_personalizado`, `resultado_personalizado`, `detalle_personalizado` (`producto`, `accion_correctora`, `observaciones` y `alerta` se reutilizan).

### 24.7 Restos de la fase 1

- Los eventos reservados (`db.*`, `org.purged`, `maintenance.*`) se rechazan para el rol de la app sin distinguir mayúsculas, espacios (también duros) ni formas Unicode equivalentes (NFKC).
- Recepción: un proveedor escrito a mano se reconoce también sin tildes, con espacios dobles o duros y con puntuación al principio o al final.
- Nuevo evento `db.membership_changed` (escrito por la base de datos) en cada alta en `memberships` y en cada cambio de rol (`metadata: { op, old_role, new_role, session_user, client_addr }`).
- La base de datos rechaza en `records.data` un `supplierId` que no sea `null` o un UUID en texto de un proveedor del local, y las claves de referencia con otra capitalización (`SupplierId`, `equipmentID`…).

## 25. Fase 2, bloque A: correcciones tras la evaluación (migración 0012)

Lo de esta sección **sustituye** lo que diga el §24 cuando no coincidan.

### 25.1 Valores de referencia

`referenceValues` gana dos claves: `cookingEggMinTemp` (cocinado con huevo fresco, por defecto **75 °C**, 70–100) y `coolingStartTemp` (partida del enfriamiento, por defecto **60 °C**, 50–75). Los por defecto pasan a `{ cookingMinTemp: 70, cookingEggMinTemp: 75, reheatMinTemp: 74, coolingTargetTemp: 10, coolingMaxMinutes: 120, coolingStartTemp: 60 }` y los márgenes a cocinado 65–100 °C y regeneración 70–100 °C (fuentes: guía de la Junta de Andalucía y AESAN; detalle en `docs/VALORES-DE-REFERENCIA.md`). El `PATCH` de la organización se hace en una transacción con `SELECT … FOR UPDATE`: dos cambios a la vez de claves distintas de `referenceValues` se conservan los dos.

### 25.2 Registros

| Tipo | Cambio |
|---|---|
| `cocinado` | entrada `freshEgg?: boolean` (por defecto `false`; solo cuenta en `process: 'cocinado'`): la referencia aplicada es `cookingEggMinTemp`. Se guarda `freshEgg` y `referenceTemp` (la aplicada ese día). |
| `enfriamiento` (inicio) | entrada `startReason?` (≤ 300). Si `startTemp < coolingStartTemp` sin `startReason` → 400 `data.startReason`. Se guarda `startReferenceTemp`, `belowStartReference` y `startReason` (`null` si no está por debajo). Una corrección conserva la referencia del original. |
| `enfriamiento` (cierre) | `overTime` si han pasado **`maxMinutes` o más** (antes, más de): «en menos de dos horas». |

La base de datos (trigger de `records`, 0012) además exige:
- una corrección de un enfriamiento tiene la misma fase y el mismo `related_record_id` que el original (un cierre no pasa a otro inicio, un inicio no pasa a cierre);
- con el rol de la app, `user_id` debe ser miembro del local; `user_name` se toma de `users` y `staff_name` de `staff` (lo que envíe quien inserta se ignora).

### 25.3 Registros personalizados

`CustomTemplate` y su cuerpo de alta y `PATCH` ganan `reminderMonths` (1–36 o `null`). La sugerencia `termometros` trae `reminderMonths: 6`. Si pasan esos meses sin un registro (o desde el alta si no hay ninguno), `GET /tasks/today` añade la alerta `registro_personalizado_vencido` (`recordId` = id de la plantilla, `message` «Verificación de termómetros: han pasado más de 6 meses desde el último registro») y el email del recordatorio la incluye.

### 25.4 Hoy y cumplimiento (semanales y mensuales)

- Una tarea semanal o mensual se cumple con un registro en **cualquier día de su semana o su mes**, también posterior al día que toca.
- `GET /tasks/today`: las limpiezas y registros semanales o mensuales salen **todos los días de su periodo**, con `dueToday` (si hoy es el día que toca) y `dueDate` (día que toca en el periodo actual). En `summary` solo cuentan el día que tocan.
- `GET /tasks/compliance`: cada `missing` añade `pending` (el periodo aún no ha terminado: «pendiente esta semana/este mes» o, en las diarias, el día en curso) y `periodEnd`. `kind` admite `'enfriamiento'`: un enfriamiento empezado ese día, sin cerrar y con el tiempo máximo pasado (`frequency: 'once'`, `id` = inicio). `overall.daysWithGaps` cuenta solo días con algo no pendiente; nuevo `overall.daysEvaluated` (días desde el alta del local).
- Los nombres de equipos, planes y registros personalizados (y el rango de los equipos y de los registros con valor) se guardan en su historial de configuración: los huecos y los subtítulos del PDF usan el **vigente ese día**, no el actual.

### 25.5 Verificación del responsable

- `GET /verifications/preview?from&to` → `{ gapTasks, gapDays, pendingTasks, alerts, alertsWithoutAction, openCoolings, records }`: lo que hay en el periodo, para enseñarlo antes de confirmar.
- `POST /verifications`: 400 si `to` es **hoy o posterior** (fecha local): se verifica un periodo terminado, como muy tarde hasta ayer. La base de datos también lo rechaza con el rol de la app. Guarda la foto anterior en `snapshot` (inmutable, como el resto de la fila) y la devuelve en `verification.snapshot`; `user_name` lo pone la base de datos desde `users`.
- PDF: «Verificado por X el … · en ese momento: N tareas sin registrar, M alertas sin acción, K enfriamientos sin cerrar» y, si los hay, «registros o correcciones añadidos después de la verificación: N».

### 25.6 Informes

- Resumen: los enfriamientos sin cerrar pasado el tiempo máximo cuentan como alerta sin acción correctora y en su propia fila; su fila de inicio sale resaltada («SIN CERRAR») y aparece en «Tareas sin registrar».
- «Días con tareas sin registrar N de M días evaluados»: M cuenta desde el alta del local.
- Cocinado: columna «Referencia orientativa del local» (`≥ 70 °C` o `≥ 75 °C (huevo fresco)`); enfriamiento: el inicio por debajo de la referencia lleva «por debajo de 60 °C (referencia orientativa); motivo: …».
- CSV: columnas nuevas al final `huevo_fresco` y `motivo_inicio_enfriamiento` (63 en total).

## 26. Segunda evaluación del bloque A de la fase 2

- Las tareas semanales cuya semana termina en el mes siguiente se cumplen con un registro de cualquier día de esa semana también en el informe del mes en que tocaban (antes podían salir como «No consta»).
- `PATCH /api/orgs/{id}` rechaza con 400 `VALIDATION_ERROR` (`path: referenceValues.cookingEggMinTemp`) una referencia de cocinado con huevo fresco menor que la de cocinado.
- Base de datos (migración `0013`): un registro sin `user_id` insertado con el rol de la app guarda `user_name = NULL` (sin «anotado por» de texto libre).

## 27. Fase 2, bloque B (2C): funcionar sin conexión (migración `0014`)

La tablet y la web guardan en el dispositivo lo que se anota sin conexión y lo envían al volver la conexión. Todo lo que llega de la cola se valida en el servidor como cualquier otra petición (sesión y CSRF en la web, token en la tablet, local, PIN, solo lectura, límites). La API no cambia para quien no envía `offline`.

### 27.1 Alta desde la cola: `POST /api/orgs/{orgId}/records` y `POST /api/kiosk/records`

Campos nuevos en el mismo cuerpo (opcionales):

```ts
{
  offline?: boolean;          // true = enviado desde la cola sin conexión del dispositivo
  clientRecordedAt?: string;  // ISO 8601 con zona: hora del DISPOSITIVO al anotarlo (obligatoria con offline: true)
  clientSentAt?: string;      // ISO 8601 con zona: hora del DISPOSITIVO al enviarlo, en CADA intento (obligatoria con offline: true)
}
```

- Fechas fuera de 2020–2100 o mal formadas → 400 `VALIDATION_ERROR` (`path: clientRecordedAt` / `clientSentAt`). Sin `offline: true`, las horas del dispositivo se **ignoran**.
- `createdAt` sigue siendo la hora del servidor al recibirlo (la pone la base de datos). La base de datos calcula el desfase del reloj del dispositivo (`skew = createdAt − clientSentAt`) y la hora observada `clientRecordedAt + skew`, y fija `effectiveAt` con estas reglas (trigger `records_offline_trg`):
  - entre `createdAt − ventana` y `createdAt + 2 min` → `status: 'ok'`, `effectiveAt` = hora observada (como mucho `createdAt`): una lectura de las 23:50 enviada a las 00:10 cuenta en su día;
  - anterior a la ventana → `status: 'late'`: el registro **se guarda** con `effectiveAt = createdAt` (cuenta el día en que llegó) y la nota «anotado sin conexión hace más de N h (fuera de plazo); el dispositivo indicaba …»;
  - posterior a `createdAt + 2 min` (el dispositivo dice que lo anotó después de enviarlo) → `status: 'inconsistent'`, `effectiveAt = createdAt`.
  - La ventana es de **24 h** por defecto; la fija el propietario del servicio (`enregla_owner_settings.offline_window_hours`, 1–168), no la app ni la petición.
  - Con más de 5 min de desfase (`|clockSkewSeconds| > 300`) se marca «reloj del dispositivo desajustado».
- Las **correcciones no se envían sin conexión**: `offline: true` en `/amendments` → 400 (`path: offline`).
- Lo que dependía de «ahora» al preparar el registro usa la hora observada: el fin de un enfriamiento (`endedAt`, `minutes`, `overTime`) y la fecha de hoy para la caducidad.
- **Cierre de un enfriamiento iniciado sin conexión**: la cola espera a que el inicio llegue y envía el cierre con el `startRecordId` que devolvió el servidor (en orden FIFO). El servidor no admite referencias locales.

**Orden `(effectiveAt, seq)`** (§10). Un registro anotado sin conexión se ordena por su fecha del hecho (la hora observada) y, a igual hora, por orden de llegada (`seq`): en el historial, el PDF y el CSV aparece en su sitio del día aunque llegara después. Una **corrección** comparte `effectiveAt` con su original y siempre tiene un `seq` mayor, así que sigue saliendo justo después del original, también si el original vino de la cola (las correcciones necesitan conexión, nunca van en la cola). En un **enfriamiento**, el inicio y el cierre llevan cada uno su hora observada; la cola envía siempre el inicio antes que el cierre (FIFO) y los minutos se cuentan entre las dos horas observadas (si por relojes de dispositivos distintos el cierre quedara antes que el inicio, cuenta 0 min y no «fuera de tiempo»: el desfase de cada reloj se ve en las notas). Lo que llega después de que un responsable verificara el periodo figura en el PDF como «añadido después de la verificación» (se compara con `createdAt`).

### 27.2 Idempotencia (§1.7)

`offline`, `clientRecordedAt` y `clientSentAt` **no forman parte** de la huella del cuerpo (la hora de envío cambia en cada reintento): un reintento de la cola con la misma `Idempotency-Key` responde `200` con el mismo registro, también si el primer intento se hizo «con conexión» y su respuesta se perdió (en ese caso el registro se queda como estaba: sin marca de sin conexión).

### 27.3 Firma en la tablet sin conexión (`POST /api/kiosk/records` con `offline: true`)

La tablet no guarda PIN ni verificadores de PIN. Sin conexión, la persona se elige de la lista guardada y teclea su PIN; el PIN viaja en la cola (solo hasta el envío) y el **servidor** lo verifica al sincronizar, contando los fallos para el bloqueo como siempre. Si no se puede verificar, el registro **no se descarta**: se guarda **sin firmante** (`staff: null`, `user: null`), nunca a nombre de la persona elegida, con `signatureUnverified`:

| `signatureUnverified` | Cuándo |
|---|---|
| `invalid_pin` | PIN incorrecto (también el que provoca el bloqueo o supera el tope de PIN erróneos de la tablet) |
| `locked` | la persona tenía el PIN bloqueado (no se comprueba) |
| `inactive` | la persona está desactivada |
| `pin_required` | la persona tiene PIN y no se envió |

`signature` es «Firma no verificada al sincronizar», Hoy muestra la alerta `firma_no_verificada` (sea del día que sea) hasta que un responsable lo **corrija** desde la web indicando quién lo hizo (`POST /records/{id}/amendments` con `staffId`), y la auditoría guarda `record.signature_unverified` (con la persona elegida en `claimedStaffId`, solo en la auditoría). Sin `offline: true`, el comportamiento es el de siempre (401 `INVALID_PIN`, 429 `PIN_LOCKED`, 400 desactivado). Personal sin PIN: se firma con su nombre como siempre. Una persona de otro local → 404.

### 27.4 `Record` (todas las respuestas de registros)

```ts
offline: null | {
  status: 'ok' | 'late' | 'inconsistent';
  observedAt: string | null;      // hora observada (con 'ok'); = effectiveAt
  deviceRecordedAt: string;       // lo que decía el dispositivo al anotarlo
  deviceSentAt: string;           // lo que decía al enviarlo
  receivedAt: string;             // = createdAt
  clockSkewSeconds: number;       // createdAt − deviceSentAt (positivo: reloj del dispositivo atrasado)
  clockSkewed: boolean;           // |clockSkewSeconds| > 300
};
signatureUnverified: null | 'invalid_pin' | 'locked' | 'inactive' | 'pin_required';
```

`offlineNote`, `offlineBadge`, `unverifiedSignatureNote` y `recordSignature` (`schemas`) generan el mismo texto en la app, el PDF y el CSV: «Anotado sin conexión a las 23:50 del 28/11/2026 · recibido a las 00:10 del 29/11/2026», con «· reloj del dispositivo desajustado (12 min atrasado)» si procede.

### 27.5 Hoy, informes y límites

- `GET /tasks/today` (web y tablet): alerta nueva `firma_no_verificada`. En el servidor solo cuenta lo que ha llegado; los dispositivos enseñan aparte lo que tienen en su cola como «pendiente de enviar».
- PDF: «Notas» de cada registro con la nota de sin conexión y de firma no verificada; en el resumen, «Registros anotados sin conexión (enviados después desde el dispositivo)» con cuántos fuera de plazo, con la hora incoherente, con el reloj desajustado y con la firma sin verificar.
- CSV: nueve columnas nuevas al final: `anotado_sin_conexion`, `hora_anotada_dispositivo`, `hora_envio_dispositivo`, `hora_observada`, `estado_sin_conexion` (`en plazo` / `fuera de plazo` / `hora incoherente`), `desfase_reloj_s`, `reloj_desajustado`, `firma_no_verificada`, `nota_sin_conexion` (72 en total).
- Límites (§1.6), sin cambios: 120 altas/min por usuario y local (web) o por dispositivo (tablet) y 600 peticiones/min por tablet. Una sincronización de 100 registros seguidos tras horas sin conexión pasa; lo que exceda espera el `Retry-After` (la cola lo respeta) y los abusos se siguen frenando. Un PIN correcto no consume el tope de PIN erróneos de la tablet. La cola de cada dispositivo admite **500** registros pendientes (aviso desde 400).

### 27.6 Cliente (SPA y tablet)

- La cola es del dispositivo (IndexedDB; en memoria si no está disponible) y tiene dueño: `kiosk:<local>` o `web:<usuario>:<local>`. En la web nunca se envía con la sesión de otro usuario; si la sesión caduca, espera al siguiente inicio de sesión del **mismo** usuario. Al cerrar sesión con registros pendientes se avisa (se quedan en el dispositivo, ligados a esa cuenta).
- Sin conexión funcionan Hoy, Registrar (todos los tipos) y la lista de pendientes. Correcciones (tablet y web), verificación del responsable, salir o desvincular la tablet, desbloquear un PIN, ajustes, informes y facturación necesitan conexión y se muestran deshabilitados con la explicación.
- El service worker solo guarda la app (nunca respuestas de `/api`); la app guarda aparte, con lista blanca, lo que necesitan Hoy y los formularios (ver `web/src/lib/offlineCache.ts`).

## 28. Evaluación del bloque B (sin conexión, migración `0015`)

### 28.1 La cola web solo se envía con la sesión de su dueño (H1)
- `POST /api/orgs/{orgId}/records` acepta la cabecera **`X-Queue-Owner: <id del usuario que anotó>`** (la manda la cola de la web). Si no coincide con el usuario de la sesión → **409 `QUEUE_OWNER_MISMATCH`** y no se guarda nada (la `Idempotency-Key` no se consume). Mal formada → 400 (`path: X-Queue-Owner`). Sin cabecera, nada cambia.
- El cliente, además, pregunta `GET /api/account` antes de cada envío de la cola y no envía si la sesión es de otra cuenta; las pestañas se avisan de inicio y cierre de sesión (BroadcastChannel y evento `storage`). A otra cuenta solo se le dice cuántos registros pendientes de otros hay en el dispositivo, nunca su contenido.

### 28.2 Registros sin conexión recibidos otro día (H2)
Un registro `offline` cuya recepción (`createdAt`) cae en un día local posterior al del hecho (`effectiveAt`) cuenta en su día, pero se señala igual que una corrección tardía: `correctedLater` (Hoy, `GET /tasks/compliance` por día y en total) significa ahora «completada con un registro que llegó otro día (corrección o anotado sin conexión)». En el PDF: sección «Cumplimiento completado con registros posteriores», fila nueva en el resumen («Tareas cumplidas con un registro que llegó otro día») y, en Notas del registro, «Cuenta en el día del hecho aunque se recibió el DD/MM/AAAA».

### 28.3 Cierre de enfriamiento anterior a su inicio (H3)
Si la hora observada del cierre es anterior al inicio, la base de datos lo marca `offline.status = 'inconsistent'` (fecha del hecho = recepción) y la API mide la duración **hasta la recepción**: `data.observedBeforeStart: true`, `endedAt = createdAt`, `minutes`, `overTime` y la acción correctora obligatoria si pasa del tiempo máximo. El PDF lo dice en Notas.

### 28.4 PIN cifrado en la cola de la tablet (H5)
- `GET /api/kiosk/context` devuelve **`pinPublicKey`** (SPKI DER en base64, RSA). La tablet cifra el PIN tecleado sin conexión con RSA-OAEP (SHA-256) junto con una huella que lo liga al registro: `encryptOfflinePin(pinPublicKey, pin, idempotencyKey, { staffId, type, data, clientRecordedAt })` (`schemas`). La huella incluye la hora de anotación (`clientRecordedAt`, normalizada a ISO UTC): el PIN cifrado solo firma ESE registro con ESA hora (N2); un cifrado hecho antes de este cambio no coincide y se rechaza con 400. En la cola solo se guarda cifrado.
- `POST /api/kiosk/records` acepta **`pinEncrypted`** (solo con `offline: true` e `Idempotency-Key`; si no → 400). El servidor lo descifra (clave vigente o la anterior); si no corresponde a esa clave y esos datos → **400** (`path: pinEncrypted`); si no se puede descifrar → el registro llega sin firma (`signatureUnverified: 'pin_required'`, «sin PIN o PIN ilegible»). `pinEncrypted` no entra en la huella de idempotencia.
- La tablet borra el PIN cifrado al enviar, al pasar a error definitivo, al descartar y al desvincular o revocar la tablet.

### 28.5 Registros sin firma (H6, I3)
- Límite propio: **20 registros por hora y tablet** que acaben sin firma → **429 `UNVERIFIED_LIMIT`** (con `Retry-After`). En la cola queda como error visible con el motivo (no bloquea al resto).
- **N3.** El límite solo cuenta registros **nuevos**: el reenvío (misma clave y mismo cuerpo) de un registro sin firma que YA se creó no se cuenta ni se rechaza: responde **200** con `Idempotent-Replayed: true`, también con el límite agotado. Un PIN erróneo sigue contando como intento fallido de PIN aunque el límite rechace el registro: no se devuelve el intento, porque con el límite agotado un PIN correcto sí entra y devolverlo permitiría probar PIN sin freno.
- La tablet guarda aparte a quién eligió: `Record.claimedStaff: { id, name } | null` (columnas `unverified_claimed_staff_id/_name`, el nombre lo pone la base de datos; solo en registros sin firma; **nunca** es el firmante: `staff` y `user` siguen a `null` y `signature` es «Firma no verificada al enviar»). En el PDF: «persona indicada en la tablet, sin verificar: …».
- Hoy agrupa las alertas `firma_no_verificada` en **una** con `count` y `records: { recordId, createdAt, message }[]` (máx. 50), p. ej. «Cámara 1: 3 °C a las 19:14 del 28/11/2026 · decía ser Marta Gil (PIN incorrecto)».

### 28.6 Textos
`signature` de un registro sin firma: «Firma no verificada al enviar» (antes «al sincronizar»). Etiqueta del motivo `pin_required`: «sin PIN o PIN ilegible». `offlineBadge` dice «fuera de plazo (anotado hace más de N h)».

### 28.7 Idempotencia de las altas desde la web ligada al usuario (N4)
`POST /api/orgs/{orgId}/records` incluye el **usuario de la sesión** en la huella de idempotencia: la misma `Idempotency-Key` con otro usuario del mismo local responde **409 `CONFLICT`** (igual que con otro cuerpo) y no devuelve el registro ajeno. Para el mismo usuario nada cambia (200 repetido). Sin migración: la huella no se guarda con el usuario, solo cambia lo que se calcula; una clave de un alta anterior a este cambio que se reenvíe después recibe 409 (la cola web lo deja en error y la persona vuelve a anotarlo). Las correcciones (`/amendments`) no cambian.

---

## 29. Fase 2, bloque C: activación, seguimiento por email y demo (migración `0016`)

### 29.1 Sesión al verificar el email (2D.1)
> **Cambiado en §30.1 (migración `0017`) y §31.1 (migración `0018`):** la sesión solo se crea si el enlace se abre en el navegador en que se hizo el registro, en sus 2 primeras horas; en otro caso `signedIn: false`, se anula la contraseña y se crea una nueva en ese paso. Lo que sigue describe el caso «mismo navegador».

`POST /api/auth/verify-email` consume el token (un solo uso, 24 h) y **crea la sesión** con la misma rotación y la misma cookie que `/login`:

```ts
200 { message: 'Email confirmado.', user: User, signedIn: true, replacedSession: boolean }
```

- Si la petición traía una sesión **de otra cuenta**, se cierra (nunca se mezclan) y `replacedSession` es `true`; la web lo avisa antes de continuar. Si traía una sesión de la misma cuenta, se rota (cookie nueva).
- Auditoría: `auth.email_verified` con `metadata: { signedIn: true, replacedSessionOf?: userId }`. Una cuenta que ya estaba verificada no puede usar el enlace otra vez (token consumido).
- La **bienvenida** (§29.4) se encola una sola vez por persona al verificar.
- ~~Seguridad residual: quien registre el email de otra persona…~~ Corregido en §30.1: el enlace ya no inicia sesión fuera del navegador del registro.

### 29.2 Primeros pasos: `GET|PATCH /api/orgs/{orgId}/first-steps`
```ts
GET   → { steps: { key: 'temperature'|'tablet'|'allergens'|'pdf'; done: boolean; optional: boolean }[]; hidden: boolean; completed: boolean }
PATCH { hidden: boolean } → { hidden }
```
`done` lo calcula el servidor de lo que ha ocurrido de verdad: algún registro de temperatura; alguna tablet vinculada y no revocada (`optional: true`); algún plato con los alérgenos revisados; algún `report.generated` con `format: 'pdf'` en la auditoría del local. `completed` = todos los no opcionales hechos. `hidden` es **por persona y local** (`memberships.first_steps_hidden_at`). Cualquier miembro; `PATCH` funciona también en solo lectura (es una preferencia personal).

### 29.3 Alta guiada y plantillas (2D.3)
Las plantillas de equipos usan el vocabulario del tipo de negocio: bar y cafetería llevan **«Nevera»** (tipo `camara`), el resto «Cámara…». «Quitar» en el alta es `PATCH /equipment/{id}` con `active: false` (los equipos no se borran: sus registros los referencian).

### 29.4 Emails de seguimiento (2E)
Todos van por la bandeja de salida (`email_outbox`), con asunto fijo + `· {APP_NAME}` (nunca texto de usuario; los nombres de local van entre «» en el cuerpo, acotados). «Una sola vez» lo garantiza una marca única en la misma transacción que el encolado (`lifecycle_emails (user_id, dedupe_key)`) y un advisory lock: con varias instancias no hay duplicados. La hora es la **local del local**: ciclo de la prueba y resumen mensual entre las 9:00 y las 20:00; alertas entre las 7:00 y las 23:00.

| Email | Cuándo | A quién | Categoría de baja |
|---|---|---|---|
| Bienvenida | al verificar el email | la persona | `trial` |
| Día 1 «Cómo anotar tu primera temperatura» | día 1 de la prueba (tolera un día de retraso) | propietario | `trial` |
| Día 3 «Todavía no has anotado ningún registro» | día 3, **solo si no hay ningún registro** en sus locales | propietario | `trial` |
| Día 7 «Tu primera semana» | día 7: registros, % de tareas y alertas de los 7 días, con enlace a Informes | propietario | `trial` |
| Día 11 / fin de prueba | el aviso existente («3 días antes» y «hoy»; con la prueba de 14 días, el «3 días antes» es el día 11): **no se duplica** | propietario | `trial` |
| +7 y +30 días tras acabar la prueba | solo a quien **no ha contratado** (ningún local suyo con suscripción) | propietario | `trial` |
| Alerta «Alerta en tus registros» | un registro fuera de rango **sin acción correctora**, una incidencia abierta **más de 24 h** o un registro con la **firma sin verificar**; agrupadas, **como mucho un email por local y hora** (`organizations.last_alert_email_at`) con todo lo pendiente (máx. 10 por lista) | propietarios y encargados | `alerts` |
| Resumen mensual | los días 1–3 del mes (hora local), del mes anterior: cumplimiento, días con huecos, alertas (y cuántas sin acción), incidencias abiertas, enlace a `/informes?desde=…&hasta=…` | propietarios y encargados de locales **de pago** (suscripción activa o en cobro fallido) | `summary` |
| Recordatorio diario/semanal | el existente | miembros con el aviso activo | `reminders` |

Origen de los datos: «sin acción correctora» usa el mismo criterio que el PDF (`correctiveAction`, motivo de rechazo en recepción, acción en plagas). Cada alerta se avisa una sola vez por registro **raíz** (`alert_marks`), así que una corrección que sigue sin acción no repite el aviso. Solo registros recientes (fuera de rango y firma sin verificar: 48 h / 7 días; incidencias: entre 24 h y 7 días) para no inundar tras un despliegue. No se avisa de locales en solo lectura ni pendientes de eliminación. Nunca a cuentas sin verificar.

### 29.5 Baja y preferencias (2E.4)
- Preferencias por persona (columnas `users.mail_trial|alerts|summary|reminders`, por defecto activas): `GET /api/account/email-preferences` → `{ preferences: { trial, alerts, summary, reminders } }`; `PATCH` con cualquier subconjunto (`strict`: otras claves → 400). Cada cambio queda en la auditoría (`account.email_preferences`, `via: 'settings'|'link'`). Los emails de cuenta y seguridad (verificación, restablecimiento y cambio de contraseña o email, invitaciones, avisos de eliminación de local o cuenta) **no tienen categoría ni interruptor**.
- Cada email no esencial lleva el enlace `{APP_URL}/baja#token=…` y las cabeceras **`List-Unsubscribe: <{APP_URL}/api/email/unsubscribe?token=…>`** y **`List-Unsubscribe-Post: List-Unsubscribe=One-Click`** (RFC 8058).
- Token: `<userId>.<categoría>.<HMAC-SHA256 base64url>` firmado con `EMAIL_LINK_SECRET` (obligatoria en producción desde §30.4; ya no se deriva de `KIOSK_PIN_PRIVATE_KEY`). Solo sirve para dar de baja o reactivar **esa categoría de esa persona**; no caduca. Cambiar la clave invalida los enlaces ya enviados.
- `POST /api/email/unsubscribe` y `POST /api/email/resubscribe`: token en la query (`?token=`, como lo envía el cliente de correo, con cuerpo `application/x-www-form-urlencoded` ignorado) o en JSON `{ token }` (la página `/baja`). **Sin sesión y exentas de CSRF** (la credencial es el token). `200 { category, label, enabled }`; token inválido → 400 `INVALID_TOKEN`; 429 por IP (`tokenIp`). Repetir no cambia nada ni audita otra vez.
- `GET /api/email/unsubscribe?token=…`: `303` a `{APP_URL}/baja#token=…` (para quien abre el enlace de la cabecera en un navegador). La baja la hace la página `/baja` al cargar (JavaScript) y ofrece «volver a recibirlos»: los escáneres de enlaces del correo no ejecutan JavaScript, así que un simple `GET` nunca da de baja.

### 29.6 La demo en la propia web (2F)
Si existe `web/dist-demo/index.html` (o `DEMO_DIST_DIR`), el servidor sirve la demo compilada (`npm run build:demo`) bajo **`/demo/`** con la misma CSP estricta que el resto: `GET /demo` → 301 a `/demo/`; `GET /demo/` devuelve el `index.html` del Artifact envuelto en un documento completo (`<!doctype html>`, `viewport`, `<meta name="robots" content="noindex, nofollow">`); `GET /demo/assets/*` (caché inmutable), `/demo/informe-ejemplo.pdf` e imágenes. Solo tipos conocidos (js, css, fuentes, png, svg, pdf, json); cualquier otra ruta o salida de la carpeta → 404. Todo lleva `X-Robots-Tag: noindex, nofollow` y `robots.txt` añade `Disallow: /demo/`. Sin demo compilada, `/demo/` es 404 (no cae en la SPA). La demo no usa `/api`: es todo navegador. El service worker de la web no intercepta `/demo/`.

## 30. Evaluación del bloque C (migración `0017`)

### 30.1 La verificación del email solo inicia sesión en el navegador del registro (A1, A2)
Antes, abrir el enlace de verificación iniciaba sesión en cualquier navegador: quien registrara el email de otra persona (con una contraseña suya) se quedaba con la cuenta en cuanto la víctima abría el enlace y configuraba su local (apropiación previa), y un enlace ajeno abierto en un navegador con sesión la cambiaba por la de otra cuenta (CSRF de inicio de sesión).

**Cookie de registro.** `POST /api/auth/register` responde (siempre, con el mismo `202` y el mismo cuerpo) con:

```
Set-Cookie: __Host-enregla_verify=<43 caracteres aleatorios>; Max-Age=7200; Path=/; HttpOnly; Secure; SameSite=Strict
```

(`enregla_verify` sin `Secure` ni prefijo cuando `COOKIE_SECURE=false`, en desarrollo sobre http, con el mismo criterio que la cookie de sesión). **Desde §31.3 dura 2 horas** (antes, 24 h como el enlace). En la base de datos solo se guarda su SHA-256, ligado al enlace de verificación (`email_tokens.browser_binding_hash`). La cookie se fija aunque el email ya tenga cuenta (la respuesta no revela si existía), pero **solo se liga** cuando ese registro crea la cuenta: en un registro repetido sobre una cuenta pendiente (la contraseña la eligió el primero) no se liga nada, y el enlace nuevo que se envía conserva la vinculación del primer registro (lo mismo con `resend-verification` y con el reenvío al intentar entrar sin verificar).

**`POST /api/auth/verify-email`** (sin cambios en la petición). Siempre consume el token y confirma el email. Después:

| Caso | Sesión | Respuesta `200` |
|---|---|---|
| La petición trae la cookie de registro y su hash es el ligado a este enlace (**mismo navegador**) | Se crea como hasta ahora (rotación; la de otra cuenta se cierra) y se **borra** la cookie de registro (un solo uso) | `{ message: 'Email confirmado.', user: User, signedIn: true, replacedSession: boolean }` |
| Sin cookie, con otra cookie o con un enlace no ligado (**otro navegador u otro dispositivo**, enlace reenviado por otra persona, registro repetido, vinculación de más de 2 h) | **No** se crea **ni se cierra** ninguna sesión en el navegador: la que hubiera sigue igual. **Desde §31.1:** se anula la contraseña de la cuenta y se cierran sus sesiones | `{ message: 'Email confirmado. Por seguridad, crea tu contraseña para entrar.', signedIn: false, replacedSession: false, passwordSetupRequired: true, passwordSetupToken: string, email: string }` (sin `user` y sin `Set-Cookie`; §31.1) |

- La respuesta con `signedIn: false` tiene la misma forma y el mismo mensaje en todos esos casos (no dice si había cookie ni si el enlace estaba ligado; solo cambian el token de un solo uso y el email de la cuenta), y la comparación del hash es en tiempo constante.
- Token inválido, caducado o usado → `400 INVALID_TOKEN` (sin cambios). CSRF y límites, como antes.
- ~~La web, con `signedIn: false`, muestra «Entra con la contraseña que elegiste al registrarte»… si la cuenta la registró otra persona, se queda fuera.~~ **No era cierto** (segunda evaluación, N1): con el email ya confirmado, quien hizo el registro entraba con su contraseña, creaba un local, invitaba a otra cuenta suya y vinculaba una tablet, y seguía dentro por esas vías aunque la víctima restableciera después la contraseña. **Corregido en §31.1:** la verificación no ligada anula la contraseña en la misma operación; la web muestra «Email confirmado. Por seguridad, crea tu contraseña para entrar.» con el formulario para crearla, y quien registró la cuenta **se queda fuera** desde ese momento (nunca llega a tener sesión en ella).
- **Auditoría.** `auth.email_verified` lleva `metadata: { signedIn: boolean, browser: 'same' | 'other', passwordCleared?: true, bindingExpired?: true, replacedSessionOf?: userId }` (los dos campos opcionales nuevos, §31.1 y §31.3). Cuando se cierra la sesión de otra cuenta (solo puede pasar en el mismo navegador del registro), además se registra **`auth.session_replaced`** en la cuenta cuya sesión se cerró, con `metadata: { reason: 'email_verified_other_account', byUser: userId }` (etiqueta: «Sesión cerrada al confirmar otra cuenta en el mismo navegador»).

### 30.2 Baja de emails: deshacer solo durante 15 minutos (B3)
`POST /api/email/resubscribe` con el token del enlace solo funciona **durante 15 minutos después de una baja hecha con ese mismo enlace** (persona y categoría; la registra `email_link_unsubscribes`), y una vez por baja. Fuera de ese plazo, sin baja previa con el enlace o tras una baja hecha en Ajustes:

```ts
403 { error: { code: 'RESUBSCRIBE_REQUIRES_LOGIN', message: 'Este enlace ya no sirve para volver a activar <categoría>. Entra en tu cuenta y actívalos en Ajustes → Cuenta.' } }
```

y no cambia nada. Con sesión, `PATCH /api/account/email-preferences` reactiva cualquier categoría como siempre. `POST /api/email/unsubscribe` no cambia (sigue funcionando siempre, sin caducidad); cada baja con el enlace **que desactiva la categoría** renueva el plazo de 15 minutos (desde §31.2, una baja sobre una categoría ya desactivada no abre ni renueva ninguna ventana). La página `/baja` lo explica («Este botón sirve durante 15 minutos…») y, con este error, ofrece **Entrar**.

### 30.3 Tokens fuera de los logs (B1)
El registro de peticiones del servidor («incoming request») escribe la URL con el valor de `token` y de cualquier otro parámetro de la query con credenciales (`*token*`, `key`, `signature`, `sig`, `secret`, `apikey`, `password`, `pin`, `code`; sin distinguir mayúsculas, también codificados) sustituido por `[REDACTED]`, p. ej. `/api/email/unsubscribe?token=[REDACTED]`. El proxy no debe registrar la query (OPERACIONES §15).

### 30.4 Clave de los enlaces de baja (B2)
`EMAIL_LINK_SECRET` (≥ 32 caracteres) es **obligatoria en producción** (la app no arranca sin ella) y ya no se deriva de `KIOSK_PIN_PRIVATE_KEY`; en desarrollo y pruebas se genera al arrancar. Nueva **`EMAIL_LINK_SECRET_PREVIOUS`** (opcional, ≥ 32, distinta de la vigente): durante una rotación, los enlaces firmados con la anterior siguen valiendo para dar de baja; los nuevos se firman con la vigente. Ver OPERACIONES §7.

### 30.5 Demo en el mismo origen (A3, solo cliente)
La demo de `/demo/` usa su propio almacenamiento del navegador (IndexedDB `enregla-demo-offline`, canales `enregla-demo-session` y `enregla-demo-offline-queue`, bloqueos `enregla-demo-queue:*`, `localStorage` con prefijo `enregla.demo.`). «Reiniciar demo» y su entrada o salida simuladas no tocan la cola sin conexión, las copias ni la sesión de la app real, y la app real no oye los avisos de la demo. Sin cambios en la API.

### 30.6 Base de datos (`0017_eval_bloque_c.sql`, aditiva)
- `email_tokens.browser_binding_hash text NULL` (SHA-256 hex de la cookie de registro; `CHECK` de formato). `email_tokens` sigue fuera de las copias.
- `email_link_unsubscribes (user_id → users ON DELETE CASCADE, category, unsubscribed_at, PK (user_id, category))`: tabla normal de la app (leer, añadir, renovar y borrar), sí entra en las copias (no contiene secretos).

## 31. Segunda evaluación del bloque C (migración `0018`)

### 31.1 Verificación fuera del navegador del registro: se anula la contraseña y se crea en ese paso (N1)
**Problema.** Con §30.1, un enlace abierto fuera del navegador del registro confirmaba el email y dejaba válida la contraseña del registro. Si el registro lo hizo un atacante con el email de la víctima, tras la verificación de la víctima entraba con su contraseña, creaba un local, invitaba a otra cuenta suya y vinculaba una tablet; aunque la víctima restableciera la contraseña después, si adoptaba ese local el atacante seguía dentro por esas vías.

**`POST /api/auth/verify-email`, caso no ligado** (sin la cookie de registro válida: otro navegador u otro dispositivo, enlace reenviado, registro repetido, cookie de otra persona o vinculación caducada, §31.3). En **una sola transacción**:
- confirma el email (`email_verified_at`);
- **anula la contraseña** (`users.password_hash = NULL`): nadie puede entrar con ninguna hasta que se cree una;
- cierra todas las sesiones de la cuenta y anula todos sus enlaces pendientes (verificación, restablecimiento, cambio de email);
- emite un token **`password_setup`** de un solo uso, 30 minutos, ligado a la cuenta y guardado con hash (SHA-256, como los demás).

No inicia sesión ni toca la sesión que hubiera en el navegador. Respuesta:

```ts
200 {
  message: 'Email confirmado. Por seguridad, crea tu contraseña para entrar.',
  signedIn: false, replacedSession: false,
  passwordSetupRequired: true,
  passwordSetupToken: string,   // 43 caracteres; solo en esta respuesta, nunca por email
  email: string                 // la cuenta que se acaba de confirmar (la web la enseña)
}
```

La verificación **en el navegador del registro** (cookie válida, en sus 2 primeras horas) no cambia: inicia sesión y conserva la contraseña del registro.

**`POST /api/auth/password-setup`** (NUEVO, sin sesión; CSRF y límite `token:ip` como los demás tokens). Cuerpo `{ token, password }`. Mismas reglas de contraseña que el registro (con el email y el nombre de la cuenta); un intento rechazado por las reglas no gasta el token. Solo funciona si la cuenta sigue sin contraseña. Fija la contraseña, anula los demás enlaces y sesiones de la cuenta e **inicia sesión** (misma rotación que `/login`: la sesión que trajera la petición se descarta). `200 { message: 'Contraseña creada.', user: User, signedIn: true }`. Errores: `400 INVALID_TOKEN` (caducado, usado, de otro propósito, o la cuenta ya tiene contraseña: p. ej. se restableció antes), `400 VALIDATION_ERROR`, 429. Auditoría: **`auth.password_set`** (`metadata: { via: 'verify_email', replacedSessionOf?: userId }`, etiqueta «Contraseña creada tras confirmar el email en otro navegador»).

**Login de una cuenta sin contraseña.** Responde exactamente igual que unas credenciales incorrectas (`401 INVALID_CREDENTIALS`, mismo cuerpo; también se calcula el hash ficticio, así que el tiempo es el mismo) y no revela el estado. En la auditoría, `auth.login_failed` con `reason: 'no_password'`. La pantalla de entrar, con ese error, ofrece **«¿No recuerdas la contraseña o no tienes una? Restablécela»** (`/recuperar-contrasena`): restablecer la contraseña también la crea. La reautenticación (cambiar contraseña o email, borrar cuenta o local, salir de la tablet) tampoco acepta ninguna.

**Web.** `/verificar-email`, en el caso no ligado, muestra «Email confirmado» / «Por seguridad, crea tu contraseña para entrar.», la cuenta («Cuenta: …», para que nadie cree sin darse cuenta la contraseña de una cuenta ajena) y el formulario **«Crea tu contraseña»** con el medidor y las mismas reglas que el registro; **«Crear contraseña y entrar»** llama a `password-setup` y entra en `/app`. El token solo vive en memoria. Si caduca (30 min), ofrece «Crear contraseña con un enlace» (`/recuperar-contrasena`).

**Efecto en el escenario del informe.** El atacante que registró antes el email de la víctima no tiene sesión en ningún momento después de la verificación: su contraseña ya no vale, no hay sesiones que conservar y los enlaces que pidió están anulados, así que no puede crear un local, invitar ni vincular tablets. **Riesgo residual (N3):** si la víctima abre el enlace en el **mismo navegador** en que el atacante hizo el registro (un ordenador compartido) en las 2 horas siguientes, entra con la contraseña del atacante; ver §31.3.

**Auditoría de la corrección (riesgos que quedan).** (1) Quien abra el enlace de verificación de OTRA cuenta (p. ej. uno que le reenvía su dueño, el caso A2) y cree ahí una contraseña entra en esa cuenta: la pantalla enseña siempre el email de la cuenta («Cuenta: …») y exige escribir una contraseña, pero no lo impide; su dueño la recupera restableciendo la contraseña desde su buzón. (2) La respuesta de la verificación no ligada lleva el email de la cuenta: solo la obtiene quien tiene el enlace, que llegó a ese buzón. (3) Una cuenta sin contraseña queda así hasta que alguien con acceso al buzón la cree (o la restablezca); no caduca ni se borra sola. (4) Comprobado en la corrección: con una cuenta sin contraseña no vale ninguna contraseña en el login, en la reautenticación ni al salir o desvincular la tablet (`verifyAccountPassword`, que calcula igualmente el hash ficticio), un intento rechazado por las reglas no gasta el token, el token de creación no sirve en `password-reset/confirm` ni el de verificación en `password-setup`, y un restablecimiento posterior anula el de creación.

**Email.** El enlace reenviado por un registro repetido sobre una cuenta pendiente ya no dice «se mantiene la contraseña elegida en ese primer registro», sino que al confirmarlo se pedirá crear una contraseña nueva.

### 31.2 Baja de emails: la ventana de `/resubscribe` solo la abre una baja real (N2)
`POST /api/email/unsubscribe` solo abre (o renueva) la ventana de 15 minutos de `POST /api/email/resubscribe` sin sesión si **esa** baja cambió de verdad la preferencia de activa a inactiva. Si la categoría ya estaba desactivada (en Ajustes o con una baja anterior), responde igual (`200 { category, label, enabled: false }`) pero no abre ninguna ventana: `resubscribe` sigue respondiendo `403 RESUBSCRIBE_REQUIRES_LOGIN`. Antes, «baja + alta» con el token reactivaba una categoría desactivada en Ajustes.

### 31.3 La cookie de registro dura 2 horas (N3)
`__Host-enregla_verify` tiene `Max-Age=7200` (antes 86 400). El servidor no se fía solo de la caducidad de la cookie: `email_tokens.browser_binding_expires_at` guarda el fin de la vinculación (registro + 2 h) y los enlaces reenviados lo heredan sin alargarlo. Pasado ese plazo, el enlace (que sigue durando 24 h) se comporta como abierto en otro navegador (§31.1), aunque se abra en el del registro: confirma, anula la contraseña y pide crearla. Auditoría: `bindingExpired: true` cuando la cookie coincidía pero la vinculación había caducado. Reduce, sin eliminarla, la ventana del ataque en un navegador compartido.

### 31.4 Base de datos (`0018_eval_bloque_c_2.sql`, aditiva)
- `users.password_hash` admite `NULL` (cuenta sin contraseña; no coincide con ninguna).
- `email_tokens.purpose` admite `'password_setup'`.
- `email_tokens.browser_binding_expires_at timestamptz NULL` (NULL = vinculación no válida: los enlaces ligados creados antes de la migración se comportan como no ligados).
- Sin cambios de permisos: `email_tokens` sigue fuera de las copias y el rol de la app ya podía leer y escribir ambas tablas.
