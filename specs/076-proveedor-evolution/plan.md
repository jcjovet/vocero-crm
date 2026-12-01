# Plan de Implementación Técnica: Proveedor Evolution API (`076`)

**Branch**: `evolution` | **Date**: 2026-11-27 | **Spec**: [spec.md](./spec.md)  
**Input**: Auditoría técnica del repositorio y especificación funcional de `076-proveedor-evolution`.

---

## Resumen Técnico

Integrar **Evolution API v2** como proveedor alternativo del canal `whatsapp` dentro de Vocero CRM, coexistiendo con **WhatsApp Cloud API (Meta)** mediante una capa de abstracción de proveedor (`WhatsAppProvider = "meta" | "evolution"`). Se desplegará inicialmente sobre un servidor Evolution API compartido en Coolify, creando una instancia aislada por organización, cifrando credenciales en reposo, reutilizando los subsistemas existentes de ingesta, despacho, SSE, almacenamiento de medios (`MEDIA_DIR`/bucket) y webhooks durables (`webhook_event`).

---

## A. Contrato de Proveedores (Meta vs Evolution)

### 1. Resolución del proveedor por organización
En `src/server/whatsapp/provider.ts` se define la resolución determinista del proveedor de WhatsApp de una organización:

```ts
export type WhatsAppProviderKind = "meta" | "evolution";

export type ResolvedWhatsAppConnection =
  | { kind: "meta"; credentials: Credentials }
  | { kind: "evolution"; credentials: EvolutionCredentials };
```

**Reglas de resolución**:
1. Si `evolutionEnabled()` es `false`, siempre intenta resolver `meta_credentials` (cero impacto en instancias estándar).
2. Si `evolutionEnabled()` es `true`:
   - Se consultan `meta_credentials` y `evolution_credentials` para la `organizationId`.
   - Una organización solo puede tener **un proveedor activo conectado** a la vez (validado al conectar en `PUT /api/settings/whatsapp` y `POST /api/settings/evolution/instance` devolviendo `409 provider_already_connected` si el otro proveedor sigue conectado).
   - Se añade además la columna opcional `whatsapp_provider` (`"meta" | "evolution"`, default `"meta"`) o se resuelve por la conexión existente; usar `organization` o la propia presencia de fila única con bloqueo mutuo al guardar garantiza consistencia en BD.

### 2. Interfaz de transporte unificada (`WhatsAppTransport`)
Todas las operaciones de plataforma específicas de WhatsApp se abstraen detrás de una frontera única en `src/server/whatsapp/provider.ts`:

| Operación del núcleo | Implementación Meta (`src/server/whatsapp/*`, `src/lib/meta/*`) | Implementación Evolution (`src/server/evolution/*`) |
|---|---|---|
| Enviar texto (+ cita opcional) | `POST /{phoneNumberId}/messages` (`type: "text"`) | `POST /message/sendText/{instanceName}` (`text`, `quoted`) |
| Enviar media (imagen/video/doc/audio/voz) | `uploadGraphMedia` + `POST /{phoneNumberId}/messages` | `POST /message/sendMedia/{instanceName}` o `POST /message/sendWhatsAppAudio/{instanceName}` |
| Enviar ubicación | `POST /{phoneNumberId}/messages` (`type: "location"`) | `POST /message/sendLocation/{instanceName}` |
| Enviar contactos | `POST /{phoneNumberId}/messages` (`type: "contacts"`) | `POST /message/sendContact/{instanceName}` |
| Enviar reacción / quitar reacción | `POST /{phoneNumberId}/messages` (`type: "reaction"`) | `POST /message/sendReaction/{instanceName}` |
| Descargar media entrante | `GET /{mediaId}` → URL efímera → `fetch` con Bearer | `POST /chat/getBase64FromMediaMessage/{instanceName}` |
| Marcar leído + escribiendo (`/api/bot/typing`) | `POST /{phoneNumberId}/messages` (`status: "read"`, `typing_indicator`) | `PUT /chat/markMessageAsRead/{instanceName}` + `POST /chat/sendPresence/{instanceName}` |
| Estado de conexión | `GET /{phoneNumberId}?fields=display_phone_number,verified_name` | `GET /instance/connectionState/{instanceName}` |
| Ventana de servicio | 24 h desde `lastInboundAt`, reapertura solo por plantilla | Sin ventana (`windowMs: null`), envío libre en todo momento |

### 3. Capacidades dinámicas (`effectiveCapabilities`)
Actualmente `src/server/channels/capabilities.ts` expone `CHANNEL_CAPABILITIES.whatsapp` con `windowMs: 24h`, `outsideWindow: "template"`. Para no duplicar lógica en `send.ts`, `queries.ts`, `red-de-seguridad.ts`, `bot/context` ni en la UI:
- Se mantiene `CHANNEL_CAPABILITIES` intacto para compatibilidad con tests existentes.
- Se introduce `capabilitiesForConnection(channel, providerKind)` (y `windowMsForConnection(channel, providerKind)`):
  - Cuando `channel === "whatsapp"` y `providerKind === "evolution"`:
    - `windowMs: null` (sin límite de 24 h).
    - `outsideWindow: "none"` (no exige plantilla).
    - `templatesSupported: false` (nuevo campo derivado en DTO de UI/conversación para ocultar plantillas cuando aplica).
    - `maxTextChars: 4096`, `outboundMedia: true`, `structuredMessages: true`, `deliveryReceipts: true`, `quoteReplies: true`.
- Consecuencia directa:
  - `isWindowOpen(..., windowMs)` en `src/server/inbox/window.ts` ya retorna `true` automáticamente cuando `windowMs` es `Infinity` (`windowMs ?? Infinity`).
  - `windowRemainingMs` ya retorna `Number.MAX_SAFE_INTEGER`.
  - `StartConversation` (`src/components/contacts/start-conversation.tsx`) y `POST /api/contacts/[id]/start-conversation` podrán iniciar chat con un mensaje de texto libre sin exigir plantilla aprobada cuando el proveedor sea Evolution.

---

## B. Base de Datos y Migración Aditiva

### 1. Nueva tabla `evolution_credentials`
Definida en `src/lib/db/schema.ts` siguiendo las mismas convenciones de `meta_credentials`, `instagram_credentials` y `ai_credentials`:

```ts
export const evolutionCredentials = pgTable(
  "evolution_credentials",
  {
    id: text("id").primaryKey(), // prefijo "ecred_" en src/lib/db/ids.ts
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Nombre único de la instancia en Evolution API (ej. vocero_<orgId>). */
    instanceName: text("instance_name").notNull(),
    /** UUID/ID interno devuelto por Evolution API al crear la instancia (opcional). */
    instanceId: text("instance_id"),
    /** Número conectado una vez escaneado el QR (ej. 5215512345678). */
    phoneNumber: text("phone_number"),
    /** Nombre del perfil de WhatsApp reportado por Evolution. */
    profileName: text("profile_name"),
    /** JID del dueño de la sesión (ej. 5215512345678@s.whatsapp.net). */
    ownerJid: text("owner_jid"),
    /**
     * Token propio de la instancia devuelto por Evolution al crearla,
     * cifrado en reposo con AES-256-GCM (src/lib/crypto/index.ts).
     */
    tokenCipher: text("token_cipher").notNull(),
    tokenIv: text("token_iv").notNull(),
    tokenTag: text("token_tag").notNull(),
    /**
     * Secreto único por instancia inyectado en `webhook.headers` al configurar
     * Evolution, cifrado en reposo con AES-256-GCM.
     */
    webhookSecretCipher: text("webhook_secret_cipher").notNull(),
    webhookSecretIv: text("webhook_secret_iv").notNull(),
    webhookSecretTag: text("webhook_secret_tag").notNull(),
    status: text("status", {
      enum: ["disconnected", "connecting", "connected", "reconnect_required"],
    })
      .notNull()
      .default("disconnected"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("evolution_credentials_org_uq").on(t.organizationId),
    uniqueIndex("evolution_credentials_instance_uq").on(t.instanceName),
  ]
);
```

### 2. Cambios mínimos en tablas existentes (aditivos y compatibles)
1. **`webhook_event.fuente`**: La columna PostgreSQL `fuente` es `text NOT NULL`. La incorporación del valor `"evolution"` al tipo `FuenteWebhook` (y al enum en `schema.ts`, `organizacion.ts` y `procesar.ts`) se realiza en la **Fase 3 (Webhooks e Ingesta)**, no en la Fase 1; no altera datos existentes ni requiere migración destructiva.
2. **`media_asset.payload`**: No requiere cambio de esquema (`jsonb`). Para adjuntos entrantes de Evolution se puede almacenar `{ evolutionKey: { id, remoteJid, fromMe }, evolutionMessage }` en `payload` y `waMediaId = "evo:" + key.id` para recuperar el archivo con `POST /chat/getBase64FromMediaMessage/{instanceName}` en `ensureAssetAvailable` y `leerAdjunto`.
3. **`contact` / `conversation` / `message`**: **Cero cambios de esquema**.
   - `contact.channel` sigue siendo `"whatsapp"`.
   - `contact.waIdentity` sigue usando el teléfono normalizado (`52...`) o `lid:<id>` (análogo a `bsuid:<id>` cuando no venga teléfono).
   - `message.waMessageId` (UNIQUE) sigue almacenando el ID del mensaje en WhatsApp (`key.id` de Baileys/Evolution).
4. **Migración aditiva obligatoria (`0032`) y orden de arranque**: Se genera exclusivamente con `pnpm db:generate` (`drizzle/0032_chunky_jackal.sql` + snapshot + `_journal.json`), nunca editada a mano. **Esta migración debe aplicarse obligatoriamente (`pnpm db:migrate` / `scripts/migrate.mjs`) antes de iniciar la nueva versión de la aplicación, incluso si `EVOLUTION` está apagado (`off`)**, porque los flujos de Meta (`saveCredentials`, `PUT /api/settings/whatsapp`, `completarAltaEmbebida`) consultan `evolution_credentials` en modo fail-closed dentro de transacción para garantizar exclusividad bidireccional. Con la bandera desactivada, `evolution_credentials` permanece vacía sin afectar a Meta.

---

## C. Endpoints de API (Resumen — ver detalle completo en `contracts/evolution-api.md`)

1. **`GET /api/settings/whatsapp`** (extendido sin romper contrato Meta):
   - Mantiene `{ connection }` para Meta y añade opcionalmente cuando `EVOLUTION=on`: `provider: "meta" | "evolution" | null`, `evolutionAvailable: boolean`, `evolution: EvolutionConnectionDto | null`.
2. **`POST /api/settings/evolution/instance`** (`withAuth` + `canConfigure`):
   - Crea la instancia en Evolution API, configura el webhook con headers secretos, cifra token + secreto y guarda `evolution_credentials`. Devuelve estado + QR inicial si está disponible.
3. **`GET /api/settings/evolution/qr`** (`withAuth` + `canConfigure`):
   - Solicita `GET /instance/connect/{instanceName}` en Evolution API y devuelve `{ status, base64, code, pairingCode }`. (Opcionalmente acepta `?phone=...` para obtener `pairingCode`).
4. **`GET /api/settings/evolution/status`** (`withAuth`):
   - Consulta `GET /instance/connectionState/{instanceName}`, sincroniza `status` en `evolution_credentials` y devuelve `{ status, phoneNumber, profileName }`.
5. **`DELETE /api/settings/evolution/instance`** (`withAuth` + `canConfigure`):
   - Cierra sesión (`DELETE /instance/logout/{instanceName}`) y opcionalmente elimina la instancia (`DELETE /instance/delete/{instanceName}?deleteRemote=true|false`), borra `evolution_credentials` de la BD y conserva contactos/conversaciones/leads.
6. **`POST /api/contacts/sync-evolution`** (`withAuth` + `canConfigure`):
   - Sincroniza contactos desde `POST /chat/findContacts/{instanceName}` usando la lógica segura de `importContacts` (sin crear hilos ni leads vacíos, respetando `nameSource === "manual"`).
7. **`POST /api/webhooks/evolution/[webhookToken]`** (público):
   - Capa 1: valida `[webhookToken]` contra `EVOLUTION_WEBHOOK_TOKEN` (token dedicado; no reutilizar `META_WEBHOOK_VERIFY_TOKEN`).
   - Capa 2: resuelve organización por `payload.instance` → `evolution_credentials.instanceName`, verifica el header secreto (`x-vocero-webhook-secret` / `authorization`) con `safeEqual` contra `webhookSecret` descifrado (o `apikey` si aplica).
   - Persiste en `webhook_event` vía `recibirEvento("evolution", ...)` antes de responder `200` (o `503` si falla BD).

---

## D. Mapeo de Mensajería y Eventos (Evolution API v2 → Vocero CRM)

### 1. Enrutamiento de webhooks (`src/server/evolution/ingest.ts`)
| Evento Evolution (`payload.event`) | Acción en Vocero |
|---|---|
| `messages.upsert` | Si `data.key.fromMe === false` → `ingestInboundMessage` / reacción / edición. Si `data.key.fromMe === true` → verificar si no es eco de envío propio reciente → `ingestManualEcho` (`origin: "manual"`, pausa IA). |
| `messages.update` | Normalizar status (`PENDING`, `SERVER_ACK`, `DELIVERY_ACK`, `READ`, `PLAYED`, `ERROR` y códigos 0–5) → `applyStatusUpdate(organizationId, { id, status, timestamp })`. |
| `messages.edited` (si se suscribe) | Actualizar texto/caption en `message`/`media_asset` y emitir SSE `message.updated` (reutilizando lógica de `ediciones.ts`). |
| `connection.update` | Mapear `data.state` (`open` → `connected`, `connecting` → `connecting`, `close` → `disconnected` o `reconnect_required` según `statusReason` 401/loggedOut) y publicar SSE `whatsapp.connection`. |
| `qrcode.updated` | Publicar evento SSE `whatsapp.qr` con `{ base64, code, pairingCode }` para refresco en vivo en la UI sin polling agresivo. |
| `contacts.upsert` / `contacts.update` | Actualizar `contact.name` únicamente en contactos existentes cuyo `nameSource === "perfil"`. |

### 2. Identidad de contacto y filtrado de JIDs
- **JIDs permitidos**: Únicamente chats individuales (`@s.whatsapp.net`) o multi-device LID (`@lid`).
- **JIDs ignorados**: `@g.us` (grupos), `status@broadcast` (estados), `@newsletter` (canales), JID propio si corresponde.
- **Extracción de teléfono**:
  - Si `remoteJid` termina en `@s.whatsapp.net`: extraer parte local, limpiar dígitos y normalizar con `normalizeMx()`.
  - Si `remoteJid` termina en `@lid`: revisar `key.remoteJidAlt` o `data.senderPn` / `participantAlt`. Si trae número real → usarlo como `phone` y `identity = normalizeMx(phone)` (guardando el LID en `waUserId`). Si no trae número → `identity = "lid:" + lidId`, `phone = null`, `waUserId = lidId` (reconciliación análoga a `bsuid:`).

### 3. Mapeo de tipos de mensaje entrantes (`data.message`)
| Estructura en `data.message` (Evolution v2) | `type` en Vocero | `text` / `media` / `payload` |
|---|---|---|
| `conversation` | `"text"` | `text = data.message.conversation` |
| `extendedTextMessage` | `"text"` | `text = extendedTextMessage.text`, cita de `contextInfo.stanzaId` |
| `buttonsResponseMessage` / `listResponseMessage` / `templateButtonReplyMessage` | `"text"` | Rótulo elegido (`selectedDisplayText` / `title`) |
| `imageMessage` | `"image"` | `mediaAsset` (`kind: "image"`, `caption`, `mimeType`, `fetchStatus: "pending"`) |
| `videoMessage` | `"video"` | `mediaAsset` (`kind: "video"`, `caption`, `mimeType`, `fetchStatus: "pending"`) |
| `audioMessage` | `"audio"` | `mediaAsset` (`kind: "audio"`, `mimeType`, `fetchStatus: "pending"`) |
| `documentMessage` / `documentWithCaptionMessage` | `"document"` | `mediaAsset` (`kind: "document"`, `fileName`, `caption`, `mimeType`) |
| `stickerMessage` | `"sticker"` | `mediaAsset` (`kind: "sticker"`, `mimeType`) |
| `locationMessage` | `"location"` | `mediaAsset` (`kind: "location"`, `payload: { latitude, longitude, name, address }`, `fetchStatus: "available"`) |
| `contactMessage` / `contactsArrayMessage` | `"contacts"` | `mediaAsset` (`kind: "contacts"`, `payload: parseVcard(...)`, `fetchStatus: "available"`) |
| `reactionMessage` | (no inserta mensaje) | Llama a `guardarReaccion` buscando por `reactionMessage.key.id` |
| `editedMessage` / `protocolMessage` (`type === 14`) | (no inserta mensaje) | Actualiza texto editado (`editedAt`, `originalText`) + SSE `message.updated` |
| `protocolMessage` (otros), `senderKeyDistributionMessage`, etc. | (ignorado) | Descartado sin error |
| Encuestas / pedidos / otros no renderizables | tipo original | Guardado como `sin_vista` (`text: null`, `despertar: false`) |

---

## E. Seguridad y Multi-Tenancy

1. **Variables de entorno del servidor**:
   - `EVOLUTION`: bandera opcional (solo `"on"` tras `trim()` y `toLowerCase()` activa Evolution; ausente o cualquier otro valor como `true`, `1`, `yes`, `si` = apagado).
   - `EVOLUTION_API_URL`: URL base del servidor Evolution en Coolify (ej. `https://evo.tudominio.com`). Validada con `z.string().url().optional()` en `env.ts` (solo exigida en runtime cuando `EVOLUTION=on`).
   - `EVOLUTION_API_KEY`: Global API Key de Evolution. Añadida a `SECRET_KEYS` en `src/server/doctor/checks.ts` para jamás imprimirse en `pnpm doctor`.
   - `EVOLUTION_WEBHOOK_TOKEN`: Token dedicado para el segmento secreto de `/api/webhooks/evolution/<token>` (no reutilizar `META_WEBHOOK_VERIFY_TOKEN`). Añadido también a `SECRET_KEYS` en `src/server/doctor/checks.ts`.
2. **Cifrado de secretos por instancia**:
   - Cada instancia recibe un `token` propio al crearse y un `webhookSecret` generado con `randomBytes(32).toString("hex")` en Vocero.
   - Ambos se cifran con `encryptSecret()` (AES-256-GCM) y se leen solo en servidor con `decryptSecret()`.
3. **Autenticación de Webhooks**:
   - URL con segmento secreto: `/api/webhooks/evolution/${EVOLUTION_WEBHOOK_TOKEN}`.
   - Header secreto configurado por instancia en `webhook.headers`: `x-vocero-webhook-secret: <webhookSecret>`.
   - Al recibir el `POST`, primero se resuelve la organización por `payload.instance` → `evolution_credentials.instanceName`, se descifra su `webhookSecretCipher` y se valida con `safeEqual()` (`timingSafeEqual`) antes de guardar en `webhook_event`. Si falla la cabecera → `401`.
4. **Aislamiento de instancias, verificación obligatoria y consistencia (Fases 2.1 y 2.2)**:
   - El `instanceName` se genera exclusivamente en el servidor mediante HMAC ligado a `(ENCRYPTION_KEY, organizationId)` (`vocero_<slug>_<hmac12>`).
   - Toda mutación remota destructiva o de cierre (`bestEffortRollbackRemote`, `logoutEvolutionInstanceForOrg`, `deleteEvolutionInstanceForOrg`) ejecuta **verificación remota obligatoria** (`GET /instance/fetchInstances` + coincidencia de `instanceName` e `instanceId` local y remoto). No existe modo opt-out ni parámetro del navegador para omitirla; cualquier falta de `instanceId`, mismatch o respuesta incompleta/inaccesible falla cerrado conservando el registro local.
   - **Rollback ante `COMMIT` incierto**: En `createEvolutionInstanceForOrg`, si un error ocurre *antes* de emitir `COMMIT`, se reconsulta PostgreSQL en una conexión válida del pool y solo si confirma ausencia (`null`) se ejecuta `bestEffortRollbackRemote`. Si el error ocurre durante o después de `COMMIT` (p. ej. pérdida de ACK), nunca se borra remotamente: se reconsulta PostgreSQL para retornar el registro si efectivamente persistió o responder `503 persistence_uncertain` para reconciliación segura.
   - **Desconexión consistente (`deleteEvolutionInstanceForOrg`)**: Nunca elimina el registro local ni retorna éxito si falla `fetchInstances`, `logout` o `delete` remoto (incluyendo `deleteRemote=false`, que también exige `logout` exitoso). Si `logout` tuvo éxito y falló `delete`, actualiza el estado local a `disconnected` y retorna `503` conservando la fila para reintento seguro; si falló solo el `DELETE` local posterior, retorna `503 disconnect_persistence_failed` y el siguiente reintento confirma ausencia remota (`404`/`[]`) para limpiar localmente en forma idempotente.
   - **Concurrencia intra e inter-proceso y límites reales**: Se combina serialización in-process (`withOrgLock`) con locks transaccionales de PostgreSQL (`acquireOrgLockInTx`: `pg_advisory_xact_lock` derivado del `organizationId` + `SELECT ... FROM organization ... FOR UPDATE`) aplicados en transacciones cortas tanto en Evolution como en `saveCredentials` de Meta. Se evitan locks de nivel sesión (`pg_advisory_lock`) sobre el pool de `postgres-js` porque `sql.reserve()/release()` devuelve el socket al pool sin resetear locks de sesión, y jamás se mantiene abierta una transacción durante llamadas HTTP a Evolution. **Límite multi-réplica**: sin una tabla dedicada de leases persistentes (que requeriría migración adicional fuera de alcance actual), dos réplicas simultáneas no mantienen exclusión mutua durante la ventana HTTP externa; se recomienda operar inicialmente con **una sola réplica** de Vocero CRM.
5. **Prevención de duplicados y ecos propios**:
   - Deduplicación nivel HTTP/webhook: `webhook_event.huella` (`sha256(rawBody)`) `UNIQUE`.
   - Deduplicación nivel mensaje: `message.wa_message_id` `UNIQUE` con `ON CONFLICT DO NOTHING`.
   - Protección de carrera `fromMe` en envíos propios: un `Set`/`Map` acotado en memoria con TTL (p. ej. 60 s) o marca temporal por `(organizationId, key.id)` bloquea que un webhook `messages.upsert` con `fromMe: true` del propio envío se procese antes de que `persistOutbound` concluya, o bien `ingestManualEcho` espera/omite IDs emitidos por Vocero.

---

## F. Interfaz (Ajustes → WhatsApp y Bandeja)

1. **Ajustes → WhatsApp (`whatsapp-wizard.tsx` + `evolution-wizard.tsx`)**:
   - Si `evolutionAvailable === false`: se renderiza exactamente el `WhatsappWizard` actual de Meta, sin cambios visuales ni funcionales.
   - Si `evolutionAvailable === true`:
     - Si ya hay conexión Meta activa → muestra Meta conectado + aviso de desconectar primero para usar Evolution.
     - Si ya hay conexión Evolution activa → muestra `EvolutionWizard` (estado, número conectado, botón «Refrescar estado», botón «Desconectar», visor de QR cuando `status !== "connected"`, y `EntregasCard` para webhooks fallidos).
     - Si no hay conexión → muestra un selector de proveedor con dos tarjetas/pestañas: **«WhatsApp Cloud API (Meta)»** y **«Evolution API (Código QR)»**.
2. **Visualización de QR**:
   - Muestra el QR decodificado (`<img src={qrBase64} />`), contador visual de expiración (~45-60 s), botón «Actualizar QR», alternativa opcional de `pairingCode` por teléfono, y actualización automática vía eventos SSE (`whatsapp.qr` / `whatsapp.connection`) con fallback de polling cada 3 s mientras `status === "connecting"`.
3. **Bandeja, Contactos y Plantillas**:
   - En `Composer`: si el proveedor de WhatsApp es `evolution`, la caja de texto libre permanece siempre habilitada (no aparece el candado de «ventana de 24 h cerrada» ni el selector de plantillas Meta).
   - En `StartConversation` (pantalla Contactos): si el proveedor es `evolution`, en lugar de exigir una plantilla aprobada, muestra un campo de mensaje de texto directo para iniciar la conversación.
   - En `settings/templates`: si el proveedor activo es Evolution, muestra un aviso informativo indicando que las plantillas aprobadas solo aplican a WhatsApp Cloud API de Meta.
4. **Onboarding y Estado de Canales**:
   - `onboardingStatus` (`src/server/onboarding/status.ts`) marca el paso `"whatsapp"` como `"ready"` cuando cualquiera de los dos (`meta_credentials` o `evolution_credentials`) tenga `status === "connected"`.
   - `channelsStatus` (`src/server/channels/status.ts`) reporta `source: "evolution"` y el `phoneNumber` conectado para el canal `whatsapp` cuando aplique.

---

## G. Estrategia de Pruebas

1. **Pruebas unitarias (`tests/unit/`)**:
   - `evolution-webhook.test.ts`: Parseo y normalización de todos los eventos v2 (`messages.upsert` texto/media/cita/reacción/edición/`fromMe`, `@lid` vs `@s.whatsapp.net`, descarte de `@g.us`/`status@broadcast`, `messages.update` como objeto y como array, `connection.update`, `qrcode.updated`).
   - `evolution-client.test.ts`: Construcción de URLs, headers `apikey`, manejo de errores HTTP y timeouts, limpieza de prefijo `data:...;base64,`.
   - `whatsapp-provider.test.ts`: Resolución `"meta" | "evolution"`, exclusión mutua al conectar, `capabilitiesForConnection` (ventana abierta para Evolution, 24 h para Meta).
   - `evolution-flag.test.ts`: `EVOLUTION` apagado → `404` en rutas y oculto en estado; `EVOLUTION=on` → habilitado.
   - Verificar que todos los guardarraíles existentes (`conflict-targets.test.ts`, `tenant.test.ts`, `stage-history-guard.test.ts`, `health.test.ts`, `openapi.test.ts`) sigan en verde.
2. **Mocks locales (`WA_MOCK_ENABLED=true`, bloqueados en producción por `dev-guard.ts`)**:
   - `src/server/dev/evolution-mock-state.ts` y `src/app/api/dev/evolution-mock/[...path]/route.ts`: Simulan `/instance/create`, `/instance/connect/{instance}`, `/instance/connectionState/{instance}`, `/instance/logout/{instance}`, `/message/sendText/{instance}`, `/message/sendMedia/{instance}`, `/message/sendWhatsAppAudio/{instance}`, `/chat/getBase64FromMediaMessage/{instance}`, `/chat/findContacts/{instance}`.
   - Endpoints auxiliares de test: simular QR escaneado (`connection.update`), inbound de texto/media y `messages.update` (`DELIVERY_ACK` / `READ`).
3. **Pruebas E2E (`tests/e2e/us-evolution.md` + `scripts/e2e-evolution.mjs`)**:
   - Flujo completo contra la app viva con `EVOLUTION=on` y `EVOLUTION_API_URL=http://localhost:3000/api/dev/evolution-mock`: crear instancia, obtener QR, conectar, recibir mensaje entrante, descargar media por `/api/media/[id]` y `/api/bot/media/[id]`, responder desde UI y `/api/bot/messages`, recibir estado `READ`, desconectar y comprobar que con `EVOLUTION` apagado responde `404`.
4. **Verificación en vivo (Principio IX)**:
   - Pruebas controladas contra la instancia real de Evolution API v2 en Coolify usando **únicamente números en allowlist de prueba**, sin ráfagas (delay mínimo entre envíos) y verificando recepción de webhooks por HTTPS público.

---

## H. Matriz de Verificación de Compatibilidad con Evolution API v2

Verificación contrastada contra la documentación oficial de **Evolution API v2** (`doc.evolution-api.com`):

| Capacidad | Endpoint / Evento verificado en Evolution v2 | Hallazgo de compatibilidad y regla de implementación |
|---|---|---|
| Crear instancia | `POST /instance/create` (`apikey` global) | Acepta `{ instanceName, qrcode: true, integration: "WHATSAPP-BAILEYS", webhook: { enabled, url, byEvents: false, base64: false, headers, events } }`. Devuelve datos de instancia y `hash`/`token` + opcionalmente `qrcode`. **No usar** formato plano v1. |
| Obtener QR / Pairing | `GET /instance/connect/{instanceName}` | Devuelve `{ code, base64, pairingCode, count }` (algunas versiones anidan bajo `qrcode: { base64, code }`). El cliente debe soportar **ambas formas**: `res.base64 ?? res.qrcode?.base64`. |
| Estado de conexión | `GET /instance/connectionState/{instanceName}` | Devuelve `{ instance: { instanceName, state: "open" \| "connecting" \| "close" } }`. Soportar lectura tolerante de `res.instance?.state ?? res.state`. |
| Configurar Webhook | `POST /webhook/set/{instanceName}` | En v2 el cuerpo se envuelve en `{ webhook: { enabled: true, url, byEvents: false, base64: false, headers: { ... }, events: [...] } }`. Usar `base64: false` para no saturar PostgreSQL (`webhook_event`) con binarios. |
| Logout / Delete | `DELETE /instance/logout/{instanceName}` y `DELETE /instance/delete/{instanceName}` | `logout` desconecta la sesión de WhatsApp manteniendo la instancia; `delete` la borra del servidor. Al desconectar en Vocero haremos `logout` (y `delete` best-effort o configurable) para no dejar instancias huérfanas en el servidor compartido. |
| Enviar texto (+ cita) | `POST /message/sendText/{instanceName}` | En v2 los parámetros son **planos** en la raíz: `{ number, text, delay?, linkPreview?, quoted?: { key: { remoteJid, fromMe, id }, message? } }` (no `{ textMessage: { text } }` de v1). Devuelve `{ key: { remoteJid, fromMe, id }, messageTimestamp, status }`. |
| Enviar imagen/video/doc | `POST /message/sendMedia/{instanceName}` | En v2 es **plano**: `{ number, mediatype: "image" \| "video" \| "document", mimetype, caption?, media, fileName, quoted? }` (en v1 iba dentro de `mediaMessage`). **CRÍTICO**: si `media` va en Base64, debe ser **Base64 puro SIN el prefijo `data:<mime>;base64,`** (enviar el prefijo causa HTTP 400 en Evolution v2). |
| Enviar nota de voz (PTT) | `POST /message/sendWhatsAppAudio/{instanceName}` | Cuerpo v2: `{ number, audio, delay?, encoding? }` (también acepta `quoted`). El campo `audio` en Base64 también debe ir **sin prefijo `data:...`**. |
| Enviar ubicación / contacto | `POST /message/sendLocation/{instanceName}` · `POST /message/sendContact/{instanceName}` | `sendLocation` plano `{ number, name, address, latitude, longitude }`. `sendContact` usa `{ number, contact: [{ fullName, wuid, phoneNumber }] }`. |
| Enviar reacción | `POST /message/sendReaction/{instanceName}` | Cuerpo: `{ key: { remoteJid, fromMe, id }, reaction: emoji }` (`""` quita la reacción). Requiere conocer `fromMe` y `remoteJid` del mensaje objetivo, que Vocero ya conoce en `message.direction` y `contact.waIdentity`. |
| Typing y marcar leído | `POST /chat/sendPresence/{instanceName}` y `PUT /chat/markMessageAsRead/{instanceName}` | **Atención**: `markMessageAsRead` en v2 usa método **`PUT`** (no `POST`) y body `{ readMessages: [{ remoteJid, fromMe: false, id }] }`. `sendPresence` usa `POST` con `{ number, delay, presence: "composing" }`. |
| Descargar media entrante | `POST /chat/getBase64FromMediaMessage/{instanceName}` | Body: `{ message: { key: { id, remoteJid?, fromMe? } }, convertToMp4: false }`. Devuelve `{ mimetype, fileName, base64, size }`. Limpiar prefijo `data:...` si alguna versión lo incluyera antes de `Buffer.from(b64, "base64")`. |
| Sincronizar contactos | `POST /chat/findContacts/{instanceName}` | Body `{}` o `{ where: {} }`. Devuelve arreglo de contactos `{ id, remoteJid, name, pushName, profilePicUrl }`. |
| Webhook `messages.update` | `event: "messages.update"` | Según subversión de Evolution v2, `data` puede llegar como **array** `[{ key: { id, remoteJid, fromMe }, update: { status } }]` o como **objeto plano** `{ keyId, remoteJid, fromMe, status }`. El parser debe aceptar ambas variantes y mapear tanto strings (`PENDING`, `SERVER_ACK`, `DELIVERY_ACK`, `READ`, `PLAYED`) como códigos numéricos Baileys (`0..4`). |
| Webhook `messages.upsert` | `event: "messages.upsert"` | `data` puede llegar como objeto único o array; puede traer `@lid` en `key.remoteJid` con el número real en `key.remoteJidAlt` o `senderPn`. El parser debe normalizar ambos. |

> **Versión objetivo configurada**: `evoapicloud/evolution-api:v2.3.7` (junto con `redis:7-alpine` y `postgres:16-alpine`).
> - **Fase 3 y Fase 3.1 implementadas (webhooks, sanitización, identidad verificada, atomicidad e ingesta segura)**:
>   - `POST /api/webhooks/evolution/[webhookToken]` (`src/app/api/webhooks/evolution/[webhookToken]/route.ts`) + `src/server/evolution/webhook-auth.ts`: exige `EVOLUTION=on`, valida `EVOLUTION_WEBHOOK_TOKEN` en tiempo constante (404 si falla o está apagada), limita el cuerpo a `1 MiB` (413), valida JSON/envelope (400), resuelve organización únicamente por `instanceName` + secreto individual (`x-vocero-webhook-secret` o `Bearer`, 401 si falla, 503 si falla Postgres), **sanitiza el sobre con lista blanca por evento antes de persistir** (jamás almacena `apikey`, `destination`, `server_url`, cabeceras, `base64`, `pairingCode`, códigos QR ni `mediaKey`/`url`/`directPath`/`jpegThumbnail`), inyecta metadatos verificados en servidor `_voceroAuth` (`{ credentialId, organizationId, instanceName, instanceId, receivedAt }`) e invoca `recibirEvento("evolution", ...)` usando `rawBody` únicamente en memoria para el SHA-256 de `huella` (sin persistir cuerpos ni cabeceras en claro).
>   - **Seguridad de logs en proxy inverso (sin cambios en infraestructura Coolify)**: debido a que `EVOLUTION_WEBHOOK_TOKEN` viaja como segmento de ruta `/api/webhooks/evolution/[webhookToken]`, el proxy inverso (Nginx, Caddy o Traefik) debe redactar o enmascarar el token en los access logs para no filtrar el secreto compartido.
>   - **Validación de conexión vigente y manejo de filas heredadas (`src/server/evolution/ingest.ts`)**: antes de escribir mensajes, estados o contactos —y bajo `acquireOrgLockInTx` para mutaciones críticas y `connection.update`— se verifica `_voceroAuth` contra la fila activa en `evolution_credentials`. Eventos pendientes de conexiones eliminadas o recreadas con el mismo `instanceName` (distinto `credentialId` o cambio/ausencia de `instanceId`) se descartan limpiamente sin mutar la nueva instancia. Las filas heredadas anteriores a 3.1 sin `_voceroAuth` jamás se modifican retroactivamente y se rechazan si `creds.createdAt > fila.createdAt` u `organizationId` no coincide.
>   - **Atomicidad SQL e idempotencia (`src/server/inbox/ingest.ts`, `pausa-manual.ts`, `lead-activity.ts`, `stage-history.ts`)**: la inserción idempotente de `message` (`ON CONFLICT DO NOTHING`), el registro y enlace de `media_asset`, el incremento de `unreadCount` / marcas temporales de `conversation`, y `onLeadActivity` / `pausarIaPorRespuestaManual` se ejecutan en una única transacción corta de PostgreSQL. La descarga HTTP externa (`ensureAssetAvailable`), la publicación SSE (`publish()`) y `despacharAlCerebro()` ocurren exclusivamente post-commit (sin reclamar garantías exactly-once para efectos externos post-commit).
>   - **Protección de visualización única (`viewOnce`) y normalización (`jid.ts`, `normalizer.ts`)**: todo mensaje `viewOnceMessage`, `viewOnceMessageV2`, `viewOnceMessageV2Extension` o `viewOnce: true` se colapsa a `{ viewOnceUnsupported: {} }` en la sanitización y se ingiere como `sin_vista` (`type: "view_once"`, `text: null`, `media: null`, `despertar: false`) sin crear `media_asset`, sin guardar `evolutionKey` y sin descargas. En `@lid` vs `@s.whatsapp.net` se prioriza `remoteJidAlt` > `senderPn` > `participantAlt` y `identity.ts` unifica por `waUserId = lid:<id>`; queda asumida como limitación sin tabla de alias dedicada que un hilo abierto primero por teléfono sin `@lid` y continuado luego con `@lid` puro sin alternativo creará una ficha independiente mientras no exista tabla de alias persistente.
>   - **`EVOLUTION=off` y eventos fuera de orden (`webhooks/eventos.ts`, `status.ts`, `reacciones.ts`, `ediciones.ts`, `ingest.ts`)**: con `EVOLUTION=off`, el endpoint devuelve `404` y `tomarPendientes`/`tomarEvento` omiten filas `"evolution"` manteniendo `status = "pendiente"` sin gastar `attempts` ni bloquear otros canales (sujetos al tope máximo de purga de 30 días), reanudando al volver a `EVOLUTION=on`. `messages.update`, reacciones y ediciones sin mensaje padre lanzan `MissingTargetMessageError` solo durante intentos acotados (`MAX_DEFERRED_DEPENDENCY_ATTEMPTS = 2` y antigüedad <= 10 min) en Evolution y expiran graciosamente después para no bloquear en `agotado`; además, dentro de un mismo `messages.upsert`, los mensajes se procesan antes que reacciones/ediciones. En `connection.update`, al no haberse agregado columnas SQL en esta fase, la monotonía de `date_time` combina `creds.createdAt` con watermark en memoria por `credentialId` (no persiste ante reinicios del proceso).
>   - **Contratos y evidencia `v2.3.7` y preparación de transporte saliente (Fase 4)**:
>     - **Abstracción y selección segura (`src/server/whatsapp/provider.ts`, `src/server/channels/capabilities.ts`)**: `WhatsAppTransport` con unión discriminada `ResolvedWhatsAppConnection` (`"meta" | "evolution"`). `resolveWhatsAppConnection` falla cerrado ante credenciales contradictorias (`provider_conflict`), bloquea `EVOLUTION=off` cuando existen credenciales Evolution (`provider_disabled`), exige instancia conectada y firma HMAC (`isOwnedEvolutionInstance`) y jamás degrada a Meta. `capabilitiesForConnection` expone sesión abierta (`windowMs: null`, `templatesSupported: false`) exclusivamente para Evolution sin alterar la ventana de 24 h ni las plantillas de Meta (`sendTemplate` bloquea explícitamente organizaciones Evolution).
>     - **Transporte HTTP saliente y multimedia (`src/server/evolution/messages.ts`, `src/server/inbox/send.ts`, `src/server/inbox/reacciones.ts`, `src/server/whatsapp/media.ts`)**: implementa texto (`sendText`), media (`sendMedia` para imagen, video, documento, audio ordinario), notas de voz PTT (`sendWhatsAppAudio`, WebM→Ogg sin FFmpeg vía `prepararAudioSaliente`), sticker (`sendSticker` WebP <= 100 KB), ubicación (`sendLocation`), contactos (`sendContact`), reacciones (`sendReaction`), presencia/lectura (`/api/bot/typing` con `sendPresence` + `markMessageAsRead`) y descarga entrante (`getBase64FromMediaMessage`, reintentos acotados `<= 3`, límites de MIME/tamaño antes y después de decodificar, sin URLs arbitrarias ni `viewOnce`).
>     - **Destinatarios e identificadores externos (`src/server/evolution/jid.ts`)**: `resolveEvolutionRecipient` utiliza únicamente teléfonos normalizados válidos y falla cerrado (`lid_unresolvable` / `ambiguous`) ante `@lid` puros sin teléfono o identidades contradictorias (nunca fabrica teléfonos desde un LID). Los mensajes persistidos guardan `evo:<orgId>:<keyId>`, mientras citas y reacciones extraen únicamente `rawKeyId` válido de la misma organización/conexión (`extractEvolutionRawKeyId`).
>     - **Idempotencia, `fromMe`, resultados inciertos y persistencia durable (Fase 4 + Fase 4.1)**:
>       - Se incorpora la tabla `whatsapp_outbound_attempts` (`drizzle/0033_round_hiroim.sql`, prefijo `woa_`) con máquina de estados explícita (`pending_send` → `sending` → `accepted` → `persisted` | `failed_definitive` | `uncertain` | `reconciled_by_webhook`), restricciones PostgreSQL de consistencia e índices únicos parciales por `(organization_id, conversation_id, client_idempotency_key)` y `(organization_id, wa_message_id)`.
>       - Soporte de `Idempotency-Key` en Bandeja, API v1, API del cerebro, media y reenvíos con aislamiento por contexto autorizado y `payloadHash` SHA-256 canónico; sin clave, se bloquean de forma conservadora repeticiones idénticas sobre intentos no resueltos o inciertos sin impedir mensajes legítimos repetidos tras éxito previo.
>       - Se clasifican como `uncertain_outcome` (`409`, `uncertain: true`, `retryable: false`, `attemptId`) timeout, fallo de red, HTTP `500/502/503/504`, HTTP `429` ambiguo, HTTP `200` con `error: true` o sin `key.id`, JSON inválido y fallo de PostgreSQL post-aceptación. Al recibir `key.id` se registra primero `accepted` en transacción corta independiente antes de materializar `message`, habilitando recuperación local (`recoverAcceptedEvolutionAttempt`) sin reenviar HTTP (reconociendo que ante caída total de PostgreSQL justo tras aceptación remota el `key.id` podría perderse mientras el intento sigue bloqueando reenvíos).
>       - `ingestManualEcho` correlaciona exactamente por `(organizationId, evolutionGenerationId, waMessageId)` sin heurísticas y `persistOutbound` elimina la ventana de 60 s protegiendo toda pausa manual, desactivación explícita de IA (`updateConversation` fijando motivo `"cliente"`) y decisiones concurrentes.
>     - **Integración IA, streaming acotado, validación binaria y almacenamiento seguro (Fase 4 + 4.1)**:
>       - Guarda centralizada `assertEvolutionAiAllowed` / `inspectEvolutionAiGate` en `prepareSend`, `POST /api/bot/messages`, `POST /api/bot/typing`, `despacharAlCerebro` y `red-de-seguridad`: con `EVOLUTION_AI_ENABLED=off` (default) ninguna llamada con `BOT_API_KEY` envía respuestas por Evolution ni hace fallback a Meta.
>       - `evolutionRequest` utiliza lectura por streaming acotada con límite por endpoint, verificación de `Content-Length`, contador efectivo de bytes, cancelación inmediata y timeout durante la lectura del cuerpo.
>       - `media_asset.payload.evolutionAuth` guarda la generación verificada (`credentialId`, `generationId`, `instanceId`, `instanceName`); `ensureAssetAvailable` rechaza adjuntos heredados sin generación o de instancias reemplazadas y valida firmas binarias (`media-magic.ts`) junto con bloqueos anti-HTML/SVG/ejecutables y cabeceras `nosniff` + `CSP sandbox` en `/api/bot/media/[mediaId]`. `src/lib/storage/medios.ts` añade `lstat` + `realpath` anti-symlink (manteniendo el requisito operativo de `MEDIA_DIR` privado ante límites TOCTOU).
>       - **Pendientes de Fase 3.1**: confirmados en vigencia sin ampliar `0033` con `connection_event_at`; `capabilitiesFor` síncrono en `queries.ts` / UI permanece identificado como contrato provisional para Fase 5. Todos los envíos siguen validados únicamente contra mocks HTTP y PostgreSQL local desechable (pendiente verificación controlada contra `evoapicloud/evolution-api:v2.3.7`).

---

## Orden Recomendado de Implementación (cuando se autorice)

1. **Base de datos y entorno (Fase 1)**: Añadir `evolutionCredentials` en `schema.ts`, prefijo `ecred` en `ids.ts`, generar migración con `pnpm db:generate`, agregar variables opcionales (`EVOLUTION`, `EVOLUTION_API_URL`, `EVOLUTION_API_KEY`, `EVOLUTION_WEBHOOK_TOKEN`) en `env.ts` / `.env.example`, registrar los secretos en `SECRET_KEYS` de `doctor/checks.ts`, e implementar `evolution/flag.ts` (solo `"on"`).
2. **Cliente HTTP y Gestión de Instancias (Fase 2)**: `src/server/evolution/config.ts`, `src/server/evolution/client.ts`, `src/server/evolution/credentials.ts`, `src/server/evolution/instances.ts` y rutas `/api/settings/evolution/*` (objetivo `evoapicloud/evolution-api:v2.3.7`).
3. **Webhooks e Ingesta (Fase 3)**: `src/app/api/webhooks/evolution/[webhookToken]/route.ts`, ampliación de `FuenteWebhook` (`"evolution"`) en `schema.ts`, `webhooks/organizacion.ts`, `webhooks/procesar.ts`, y `src/server/evolution/ingest.ts` (mensajes, ecos `fromMe`, estados, reacciones, ediciones, QR y estado de conexión).
4. **Abstracción de Proveedor y Salida**: `src/server/whatsapp/provider.ts`, `src/server/evolution/send.ts`, adaptación de `inbox/send.ts`, `whatsapp/media.ts`, `inbox/reacciones.ts`, `inbox/queries.ts`, `/api/bot/typing`, `/api/bot/media/[mediaId]`, `/api/bot/context`, y `StartConversation`.
5. **UI, Onboarding y Contactos**: `evolution-wizard.tsx`, actualización de `whatsapp-wizard.tsx`, `composer.tsx`, `start-conversation.tsx`, `onboarding/status.ts`, `channels/status.ts`, `doctor/checks.ts`, y `POST /api/contacts/sync-evolution`.
6. **Mocks, Unit Tests y E2E**: `evolution-mock`, unit tests de parser/contratos, guión E2E, gates (`typecheck`, `lint`, `test`, `build`) con `EVOLUTION` apagado y encendido, y prueba controlada contra Coolify.
