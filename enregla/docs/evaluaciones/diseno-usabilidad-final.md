# Evaluación independiente de diseño, accesibilidad y usabilidad (final)

Fecha: 29 nov 2026. Método: demo compilada (`npm run build:demo`, servida con `python3 -m http.server`) recorrida con Playwright/Chromium. Locale es-ES, claro y oscuro, 320, 390, 768x1024, 1024x768 y 1440. axe-core (wcag2a/2aa/21a/21aa/22aa) en unas 11 pantallas por combinación de viewport y tema, que son las principales del panel, la carta pública y el modo cocina.
Capturas: `/tmp/claude-0/-home-user-Prueba-juego/577971a8-32b7-5d95-841f-db222bfa3352/scratchpad/eval-final/` (la ruta de cada hallazgo es relativa a esa carpeta).

## Veredicto

Sí: un dueño de bar no técnico lo usaría y lo pagaría. No he encontrado nada crítico ni alto que bloquee la venta.

- El flujo principal es claro y se hace rápido. Hoy muestra lo pendiente. Registrar un valor fuera de rango obliga a indicar una acción correctora, y la pantalla lo explica bien. Corregir un registro exige un motivo y no borra el original.
- Los botones del modo cocina son grandes y tienen buen contraste, con teclado propio.
- La carta pública se lee bien en 320 px.
- El estado de solo lectura se explica con claridad en el panel, en el formulario y en la tablet.
- axe no detecta nada relevante en panel, ajustes, onboarding, carta, historial ni informes, en 5 viewports y 2 temas. Solo aparecen los dos puntos menores 5 y 6 de más abajo.
- No hay scroll horizontal en ningún viewport ni tema.

Hallazgos: 0 críticos, 0 altos, 2 medios, 8 bajos.

## Hallazgos

Todos los marcados como "Reproducido" los vi yo en el navegador.

### 1. Media: en el modo cocina las pantallas se abren con el scroll de la pantalla anterior
- Pantalla y viewport: modo cocina, 1024x768 (probablemente también 768x1024).
- Pasos:
  1. Entrar como Luis, que no tiene PIN.
  2. En la lista de tareas de la tablet, abrir "Limpieza diaria de cocina", que está abajo.
  3. Marcar todo y guardar.
- Qué ocurre: tras abrir la tarea, `scrollY` = 493. El formulario aparece ya desplazado: no se ve el título, el selector de plan ni "Volver", solo la parte media de las zonas. La pantalla "Hecho" queda con `scrollY` = 133 y el icono de check tapado por la barra fija "Registrando como…".
- Qué debería ocurrir: cada pantalla del flujo empieza arriba. Con guantes y prisa, empezar a mitad de formulario desorienta y hace dudar de si se ha abierto la tarea correcta.
- Captura: `23a-klimpieza-1024.png`, `24b-limpieza-hecha-1024.png`.
- Reproducido: sí.

### 2. Media: el filtro de alérgenos de la carta pública esconde 12 de los 14 alérgenos y, ya filtrando, ocupa demasiada pantalla
- Pantalla y viewport: carta pública, 320 (y 390).
- Pasos: abrir la carta en un móvil de 320 px.
- Qué ocurre:
  - Los 14 alérgenos están en una única fila con scroll horizontal. En 320 solo se ven "Gluten" y "Crustáceos", sin ninguna pista visual de que hay más (en 390 asoma una tercera ficha).
  - Al elegir alérgenos, el bloque sticky ("Evitando…", fila, checkbox, "Quitar filtro") mide 263 px. En 320x640 eso es el 41 % de la pantalla, y el contenido queda por debajo.
- Qué debería ocurrir: el comensal alérgico (el usuario más crítico de todo el producto) debe ver todas las opciones, por ejemplo en rejilla con salto de línea o con un indicio claro de que se puede deslizar. El filtro sticky debería ser compacto.
- Atenuante: cada plato ya muestra sus alérgenos, y la medición incluye la barra de la demo.
- Captura: `15a-carta-320.png`, `16-carta-filtrada-320.png`.
- Reproducido: sí.

### 3. Baja: el PIN del modo cocina exige un toque extra a "Entrar" y, en 1024x768 con la barra de la demo, la última fila del teclado queda bajo el botón
- Pantalla y viewport: PIN, 1024x768.
- Pasos: elegir a Ana (PIN 1234) y teclearlo.
- Qué ocurre:
  - Tras 4 cifras no entra solo, hace falta pulsar "Entrar". Un login con PIN son 6 toques (nombre + 4 + Entrar).
  - En 1024x768 la fila "0 / borrar" queda parcialmente tapada por el pie fijo "Entrar".
- Matiz: la demo añade una barra de unos 90 px. Sin ella probablemente cabe, pero en una tablet real con barra del navegador podría repetirse. No lo comprobé sin barra.
- Captura: `18a-pin-1024.png`.
- Reproducido: sí, en la demo.

### 4. Baja: el historial abre con los filtros desplegados y ocupan la primera pantalla en 390
- Pantalla y viewport: Historial, 390.
- Qué ocurre: tras la cabecera, el filtro (tipo, fechas, "Solo alertas") ocupa casi toda la primera pantalla y el primer registro queda en el borde inferior. Además, en un móvil real las fechas se ven como mm/dd/aaaa si el navegador no está en español.
- Qué debería ocurrir: filtros plegados por defecto, o más compactos, para ver registros al entrar.
- Captura: `10-historial-390.png`.
- Reproducido: sí.

### 5. Baja: la navegación inferior en 320 px junta las etiquetas "Alérgenos" e "Informes"
- Pantalla y viewport: panel, 320.
- Qué ocurre: los textos miden 159-214 y 215-265 px dentro de celdas de 53 px. Se leen casi como una sola palabra, "AlérgenosInformes".
- Qué debería ocurrir: etiquetas abreviadas o con margen en 320.
- Captura: `33-nav-320.png`.
- Reproducido: sí.

### 6. Baja: los puntos del PIN llevan `aria-label` en un `div` sin rol
- Pantalla y viewport: PIN del modo cocina, cualquiera.
- Qué ocurre: axe marca `aria-prohibited-attr` (grave) en `.my-5` (`Kiosk.tsx` ~l.1371). El lector de pantalla no anuncia cuántas cifras se llevan.
- Qué debería ocurrir: `role="status"`, `role="img"` o texto visualmente oculto.
- Captura: `18a-pin-1024.png`. La salida de axe está en la consola del script, no en una captura.
- Reproducido: sí.

### 7. Baja: el placeholder "— °C" del teclado de temperatura no llega a 3:1
- Pantalla y viewport: modo cocina, temperatura, todos los viewports.
- Qué ocurre: el contraste es 2,29:1 en claro y 2,96:1 en oscuro (texto de 60 px, `text-ink-muted/50`). axe lo marca como grave (WCAG 1.4.3). Es un marcador de vacío, no un dato.
- Qué debería ocurrir: aclarar el marcador o subir su opacidad.
- Captura: `20a-ktemp-1024.png`, `29-cocina-temp-1024-dark.png`.
- Reproducido: sí.

### 8. Baja: formulario de temperatura del dueño en móvil, el aviso "fuera de rango" aparece bajo el pliegue
- Pantalla y viewport: Registrar > Temperaturas, 390.
- Pasos: elegir Congelador y teclear -12.
- Qué ocurre: el aviso y las acciones correctoras salen más abajo, fuera de pantalla, y no se desplaza hasta ellos. Quien pulse "Guardar" sí es llevado al error, que es claro ("indica qué has hecho"), pero el aviso no se ve al teclear.
- Qué debería ocurrir: desplazar al aviso o mostrar un mensaje junto al campo.
- Captura: `07-temp-fuera-390.png`, `08b-tras-guardar-sin-accion-390.png`.
- Reproducido: sí.

### 9. Baja: en solo lectura el mensaje se repite tres veces y el botón central "+" sigue activo
- Pantalla y viewport: Hoy, 390, con prueba caducada.
- Qué ocurre:
  - El mensaje aparece en el banner rojo, en el texto bajo los botones y en la tarjeta "Solo lectura".
  - El botón central de la navegación sigue llevando al formulario, que luego avisa. El aviso es correcto.
  - Los botones "Temperatura" y "Otro registro" sí aparecen atenuados.
- Captura: `28-exp-hoy-390.png`, `28-exp-registrar-390.png`.
- Reproducido: sí. Caducar la prueba lo hice editando el estado de la demo en `localStorage`.

### 10. Baja (solo demo): el orden de equipos y personal cambia entre cargas
- Qué ocurre: en la demo, "Congelador / Mesa caliente / Cámaras" y "Ana / Luis / Marta" salen en distinto orden en cada carga, porque el semillado deja empates en la fecha de creación.
- Qué debería ocurrir: un orden estable, por ejemplo por nombre. En una tablet real, un orden que cambia confunde la memoria muscular.
- No sé si ocurre en el servidor real.
- Captura: `06-reg-temperatura-390.png` frente a `07-temp-fuera-390.png`.
- Reproducido: sí, en la demo.

## Recuentos de toques (modo cocina, Luis sin PIN, tablet 1024x768)

| Acción | Toques |
|---|---|
| Entrar (persona sin PIN) | 1 |
| Entrar (persona con PIN) | 6 |
| Primera temperatura (tarea, 3 teclas para 2,5, Guardar) | 5 más el de persona |
| Siguientes temperaturas (Siguiente equipo, equipo, teclas, Guardar) | 4-5 |
| Limpieza diaria de 5 zonas (tarea, Marcar todo, Guardar) | 3 |
| Fuera de rango tras identificarse (tarea, 1 tecla, Siguiente, acción, Guardar) | 5 |
| Cambiar de persona (sin PIN) | 2 |
| Cambiar de persona (con PIN) | 7 |

Cinco tareas seguidas (3 temperaturas, 1 limpieza, 1 temperatura fuera de rango): unos 25-30 toques. Cuando la lectura es de un dígito, bastan 4-5 por tarea.
Otras comprobaciones:
- "Guardar con esta acción" queda desactivado hasta elegir una acción.
- Un PIN erróneo muestra "PIN incorrecto".
- Los botones del teclado miden 139x64 px; las acciones principales, 72 px.
- Lo mismo se comportó bien en vertical (768x1024): las acciones correctoras caben sin cortes.

## Lo que está bien
- Lenguaje claro y en español, sin jerga de APPCC. Los avisos y estados llevan icono y texto, no solo color.
- Prevención de errores: confirmación al eliminar un plato, motivo obligatorio al corregir, acción correctora obligatoria al salir de rango.
- Onboarding de 5 pasos con plantilla según el tipo de local, y "Saltar" donde procede.
- Solo lectura por suscripción caducada, explicado y con salida (plan, descargar, consultar).
- Tema oscuro consistente. En 320 y 390 no hay scroll horizontal ni textos cortados.
- Objetivos táctiles amplios en el panel y en la tablet. Accesibilidad por teclado con foco visible.

## Lo que no pude comprobar
- Pago real con Stripe: la demo lo sustituye por un aviso.
- Registro real de cuenta: la demo no crea cuentas.
- Correos (verificación, recordatorios, invitaciones).
- Descarga real del PDF y del CSV. Solo vi el PDF de ejemplo precompilado, que siempre muestra "últimos 30 días" aunque se elija otro periodo (esto es de la demo).
- Impresión de la tabla de alérgenos y el QR de la carta, que requieren la app real.
- Modo sin conexión y sincronización: no lo probé.
- Una tablet real con guantes, brillo solar o el navegador con su barra de herramientas. Todas las medidas son de Chromium emulado.
- El cuerpo del `<html lang>`: en la demo falta el atributo `lang` (lo ignoré en axe), pero `web/index.html` sí lo trae.
