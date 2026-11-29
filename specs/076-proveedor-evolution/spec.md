# Feature Specification: Proveedor alternativo de WhatsApp con Evolution API

**Feature Branch**: `evolution`  
**Spec ID**: `076-proveedor-evolution`  
**Created**: 2026-11-27  
**Status**: Draft (Pendiente de aprobación antes de implementar)  
**Carril**: Ciclo completo (Principio VI de `.specify/memory/constitution.md` — agrega tablas/columnas en PostgreSQL mediante migración aditiva e incorpora un nuevo conector externo tras bandera opcional).

---

## 1. Contexto y Decisiones del Proyecto

Hoy Vocero CRM solo admite **WhatsApp Cloud API (Meta)** como proveedor del canal `whatsapp`, almacenando sus credenciales en `meta_credentials` y enrutando todo envío y recepción a través de Meta Graph API (`src/lib/meta/client.ts`). Sin embargo, existen negocios y agencias que necesitan conectar su número mediante **Evolution API v2** (sesión WhatsApp Web vía Baileys alojada en infraestructura propia, p. ej. Coolify) escaneando un código QR, sin depender de aprobación de Meta Business ni plantillas pagadas.

### Decisiones fijadas
1. **Convivencia sin regresiones**: Meta Cloud API se mantiene íntegro como proveedor existente y por defecto.
2. **Proveedor alternativo**: Se incorpora Evolution API v2 como proveedor alternativo para el canal `whatsapp`.
3. **Topología inicial compartida**: Se utilizará inicialmente un servidor **Evolution API v2 compartido**, desplegado en Coolify, administrado por el operador de la instancia.
4. **Aislamiento por organización**: Cada organización de Vocero tendrá su propia **instancia independiente** dentro de Evolution API, con un identificador único derivado de la organización.
5. **Configuración de servidor por entorno**: La URL base y la API Key global de Evolution (`EVOLUTION_API_URL`, `EVOLUTION_API_KEY`) vivirán en variables de entorno del servidor, jamás expuestas al cliente.
6. **Cifrado en reposo**: Los secretos por instancia (token de instancia y secreto de verificación de webhook, si aplica) se almacenarán cifrados con AES-256-GCM usando `src/lib/crypto/index.ts` (`ENCRYPTION_KEY`).
7. **Módulo opcional tras bandera**: La integración irá detrás de una bandera de despliegue (apagada por defecto: `EVOLUTION=on`), con migración aditiva inerte cuando esté apagada y `404` en sus superficies cuando no esté activa, sin afectar instalaciones existentes de Vocero.
8. **Desarrollo aislado**: Se implementará sobre la rama `evolution` tras aprobar esta especificación.

---

## 2. Escenarios de Usuario y Criterios de Aceptación

### Historia 1 — Conectar una organización con Evolution API mediante QR (P1)
Como administrador de una organización en Vocero, quiero seleccionar Evolution API en **Ajustes → WhatsApp**, crear la instancia de mi organización, escanear el código QR con mi teléfono y ver el estado «Conectado».

**Prueba independiente**: Con `EVOLUTION=on` y credenciales de entorno válidas (o mock en desarrollo), crear instancia, renderizar QR, simular `CONNECTION_UPDATE` con `state: "open"` y verificar que el estado en Ajustes y en la Guía de inicio pase a conectado sin tocar `meta_credentials`.

1. **Given** `EVOLUTION=on` y una organización sin conexión activa, **When** el administrador elige «Evolution API (QR)» y pulsa «Crear instancia y generar QR», **Then** el backend crea la instancia en Evolution API, configura el webhook hacia Vocero, persiste `evolution_credentials` cifradas y muestra el código QR (y `pairingCode` si aplica).
2. **Given** el QR visible en pantalla, **When** el usuario lo escanea desde WhatsApp y Evolution envía el webhook `connection.update` (`state: "open"`), **Then** la UI actualiza en tiempo real vía SSE al estado `connected` mostrando el número conectado y bloqueando el formulario de Meta mientras Evolution esté activo.
3. **Given** el usuario pulsa «Desconectar», **When** confirma la acción, **Then** Vocero cierra la sesión en Evolution (`/instance/logout` o `/instance/delete`), marca/elimina `evolution_credentials`, conserva todas las conversaciones, contactos y leads existentes, y permite volver a conectar Meta o Evolution.

### Historia 2 — Recibir y responder mensajes de texto por Evolution (P1)
Como operador del CRM, quiero recibir los mensajes de clientes que escriben al número vinculado por Evolution y responderles desde la Bandeja (o mediante el cerebro externo `/api/bot/*`) sin duplicados y sin bloqueo por ventana de 24 horas.

1. **Given** una organización conectada con proveedor `evolution`, **When** un cliente envía un mensaje de texto y Evolution dispara `messages.upsert` (`fromMe: false`), **Then** el webhook responde `200`, guarda el evento en `webhook_event`, crea/actualiza el contacto y conversación (`channel: "whatsapp"`), guarda el mensaje, publica SSE `message.new` y despacha al cerebro si está activo.
2. **Given** una conversación cuya última entrada fue hace más de 24 horas (o iniciada manualmente desde Contactos sin mensaje previo), **When** el operador o el bot envía un texto libre por Evolution, **Then** el envío se realiza vía `POST /message/sendText/{instance}` sin exigir plantilla aprobada ni fallar con `window_closed`.
3. **Given** el dueño responde manualmente desde su teléfono WhatsApp, **When** Evolution dispara `messages.upsert` con `fromMe: true` cuyo `key.id` no fue generado por Vocero, **Then** Vocero lo registra como mensaje saliente `origin: "manual"` y pausa la IA en esa conversación (`handoff_reason: "manual_reply"`), sin duplicar los mensajes que sí envió Vocero.

### Historia 3 — Multimedia, citas, reacciones y estados de entrega (P1)
Como operador, quiero enviar y recibir imágenes, audios/notas de voz, videos y documentos, responder citando mensajes, reaccionar con emojis y ver los checks de enviado/entregado/leído.

1. **Given** un mensaje entrante con imagen, audio, video o documento en Evolution, **When** llega `messages.upsert`, **Then** se crea `media_asset` y se descarga el binario bajo demanda vía `POST /chat/getBase64FromMediaMessage/{instance}`, almacenándose en `MEDIA_DIR`/bucket y sirviéndose igual por `/api/media/[assetId]` y `/api/bot/media/[mediaId]`.
2. **Given** un adjunto enviado desde la Bandeja (incluyendo nota de voz grabada en WebM), **When** se envía por Evolution, **Then** se persiste primero en almacenamiento local, se normaliza WebM→Ogg/Opus con `prepararAudioSaliente`, se envía por `sendMedia` o `sendWhatsAppAudio`, y se guarda el `key.id` en `message.wa_message_id`.
3. **Given** cambios de estado en WhatsApp (`SERVER_ACK`, `DELIVERY_ACK`, `READ`, `PLAYED`), **When** llega `messages.update`, **Then** `applyStatusUpdate` actualiza `message.status` respetando el orden monotónico y emite SSE `message.status`.

### Historia 4 — Sincronización de contactos y coexistencia con Meta (P2)
Como administrador, quiero poder sincronizar contactos de Evolution sin ensuciar la bandeja con hilos vacíos ni sobrescribir nombres editados manualmente, y que las instancias existentes de Vocero con Meta sigan funcionando sin cambios.

1. **Given** una instancia de Vocero con `EVOLUTION` apagado (default), **When** se despliega la versión con la migración aplicada, **Then** todas las rutas `/api/settings/evolution*` y `/api/webhooks/evolution/*` responden `404`, la UI de Ajustes → WhatsApp no muestra Evolution y el flujo de Meta funciona exactamente igual.
2. **Given** una organización conectada por Evolution, **When** se recibe `contacts.upsert` o se ejecuta `POST /api/contacts/sync-evolution`, **Then** se crean/actualizan contactos de WhatsApp respetando `nameSource === "manual"` y sin crear conversaciones vacías ni leads artificiales.

---

## 3. Casos Borde

- **Grupos, estados y canales**: Evolution emite eventos de grupos (`@g.us`), estados (`status@broadcast`) y canales (`@newsletter`). Vocero es un CRM 1-a-1: todo evento cuyo `remoteJid` no sea un chat individual (`@s.whatsapp.net` o `@lid`) se descarta limpiamente sin error ni reintento.
- **Identificadores `@lid` (Linked IDs)**: WhatsApp Multi-Device moderno envía ciertos remitentes con sufijo `@lid` y el número real en `remoteJidAlt` o `senderPn`. Si no se resuelve el número real, el contacto no debe guardar el LID como teléfono E.164.
- **Condición de carrera `fromMe` vs respuesta HTTP**: Si Evolution entrega el webhook `messages.upsert` (`fromMe: true`) de un envío propio antes de que termine el `INSERT` en `send.ts`, se evita clasificarlo como `manual` mediante registro de IDs en vuelo y deduplicación por `wa_message_id`.
- **Cambio de proveedor en la misma organización**: No se permite tener simultáneamente Meta y Evolution conectados como activos en la misma organización; para cambiar de proveedor primero se desconecta el actual. Los mensajes históricos de otro proveedor que no existan en la sesión actual degradan con error legible si se intenta citarlos o reaccionar a ellos.
- **Conversaciones de prueba (`is_test = true`)**: Ninguna acción de envío, typing o reacción del Laboratorio toca Evolution API (guardrail duro `sandbox_violation`, igual que Meta).
- **Atribución CAPI (`ATRIBUCION=on`)**: Sin `meta_credentials` (token y `wabaId`), los eventos de conversión degradan a `skipped` sin bloquear el movimiento de etapas del pipeline.
- **Evolution caído o no disponible**: Los errores de red o 5xx de Evolution no tumban el CRM; devuelven `503` tipado (`evolution_unavailable`) en configuración o persisten el mensaje saliente como `failed` en la Bandeja.

---

## 4. Requisitos Funcionales

- **FR-001 (Opcionalidad y bandera)**: Toda la superficie de Evolution (API settings, webhook y UI) DEBE activarse exclusivamente cuando `EVOLUTION` esté encendido (`"on"` tras `trim().toLowerCase()`; no se aceptan `true`, `1`, `yes` ni `si`), y las operaciones contra el servidor Evolution requieren `EVOLUTION_API_URL`, `EVOLUTION_API_KEY` y `EVOLUTION_WEBHOOK_TOKEN` configurados en runtime; apagada la bandera, sus endpoints responden `404` y la UI oculta el selector.
- **FR-002 (Contrato único de proveedor)**: Todo el núcleo del CRM (`ingest`, `send`, `status`, `reacciones`, `media`, `bot/typing`, `bot/media`, `onboarding`) DEBE operar mediante una interfaz de proveedor (`meta` | `evolution`) sin duplicar tablas de `contact`, `conversation`, `message` ni lógica de pipeline/despacho.
- **FR-003 (Aislamiento de credenciales y secretos)**: `EVOLUTION_API_KEY`, `EVOLUTION_WEBHOOK_TOKEN` y los tokens/secretos por instancia nunca salen al navegador, a respuestas de API públicas ni a logs. Los tokens y secretos por instancia se cifran con AES-256-GCM (`ENCRYPTION_KEY`).
- **FR-004 (Aislamiento multi-tenant)**: Cada organización mapea 1-a-1 con una instancia de Evolution (`organization_id` UNIQUE e `instance_name` UNIQUE). El nombre de instancia en el servidor Evolution compartido se genera/valida bajo ámbito de organización para impedir colisiones o acceso cruzado entre tenants.
- **FR-005 (Webhook durable e idempotente)**: Todo webhook de Evolution se autentica, resuelve `organizationId` antes de acusar recibo, se persiste en `webhook_event` con `huella` SHA-256 y se procesa de forma asíncrona con reintentos (mismo patrón 047).
- **FR-006 (Capacidades dinámicas)**: Cuando WhatsApp opera por Evolution, la ventana de servicio se considera abierta (`windowMs: null`) y no se exigen plantillas de Meta para responder ni para iniciar conversaciones desde Contactos.
- **FR-007 (Multimedia bidireccional)**: Descarga de media entrante vía `getBase64FromMediaMessage` persistida en `MEDIA_DIR`/bucket, y envío de imágenes, videos, audios (con soporte PTT / nota de voz Ogg/Opus) y documentos.
- **FR-008 (Preservación de Meta)**: Ningún flujo, endpoint, migración o test existente de Meta Cloud API puede degradarse o eliminarse.

---

## 5. Criterios de Éxito

- **SC-001**: Con `EVOLUTION` apagado, el 100% de los tests unitarios y gates de CI actuales (`typecheck`, `lint`, `test`, `build`) pasan sin cambios en el comportamiento de Meta.
- **SC-002**: Con `EVOLUTION=on`, una organización completa el flujo crear instancia → escanear QR → recibir mensaje → descargar media → responder desde Bandeja y desde `/api/bot/messages` → recibir `DELIVERY_ACK`/`READ` → desconectar.
- **SC-003**: Ningún secreto (`EVOLUTION_API_KEY`, `token` de instancia, `webhookSecret`) aparece en respuestas HTTP al cliente ni en logs de consola.
- **SC-004**: El envío de mensajes duplicados por reintentos de webhook de Evolution es 0% (idempotencia por `huella` y `wa_message_id` UNIQUE).
- **SC-005**: Las pruebas automatizadas cubren tanto el entorno mockeado (`evolution-mock`) como pruebas unitarias de normalización de payloads v2.

---

## 6. Constitución Check

- **Principio I (Seguridad de datos)**: Cifrado AES-256-GCM en reposo para secretos de instancia; `organization_id NOT NULL` y `scoped()` en toda consulta; validación de webhook en dos capas (token en ruta + header secreto).
- **Principio II (Soberanía / Conectores opcionales)**: Cumple las 5 condiciones del Principio II.3: (1) apagado por defecto tras bandera `EVOLUTION`; (2) aislado tras adaptador dedicado (`src/lib/evolution/` + `src/server/evolution/` + `src/server/whatsapp/provider.ts`); (3) la instancia opera completa sin él usando Meta; (4) credenciales propias del operador en entorno/BD cifradas; (5) verificable encendido y apagado en CI con mock dedicado.
- **Principio III (Multi-Tenancy Real)**: `evolution_credentials` lleva `organization_id NOT NULL` con índice único e impide que dos organizaciones compartan `instance_name`.
- **Principio IV (Idempotencia)**: Reutiliza `webhook_event` (`huella` UNIQUE) y `message.wa_message_id` UNIQUE + `applyStatusUpdate` monotónico.
- **Principio V y IX (Calidad y Verificación en vivo)**: Gates obligatorios + mock `/api/dev/evolution-mock` + verificación en vivo con guardarraíles anti-ban (allowlist y sin ráfagas).
- **Principio VI (Specs antes de código)**: Este documento + `plan.md` + `contracts/evolution-api.md` preceden cualquier cambio de código.
