# Contratos de API y Transporte: Proveedor Evolution API (`076`)

**Spec**: [spec.md](../spec.md) · **Plan**: [plan.md](../plan.md) · **Versión objetivo**: `evoapicloud/evolution-api:v2.3.7`

---

## 1. Contratos internos de configuración (`/api/settings/evolution/*`)

Todos los endpoints bajo `/api/settings/evolution/*`:
- Responden **`404` sin cuerpo** si `evolutionEnabled()` es `false` (`EVOLUTION` no es `"on"`) o si la configuración del servidor (`EVOLUTION_API_URL`, `EVOLUTION_API_KEY`) está incompleta o es inválida, sin emitir solicitudes remotas.
- Requieren sesión autenticada (`withAuth`). Las operaciones de escritura exigen `canConfigure(session.role)` (`403 forbidden` en caso contrario).
- Nunca devuelven `EVOLUTION_API_KEY`, `token` descifrado ni `webhookSecret` descifrado.

### `GET /api/settings/evolution`
Devuelve el estado actual de la conexión Evolution de la organización.
- **200 OK**:
```json
{
  "available": true,
  "connection": {
    "instanceName": "vocero_01abc...",
    "phoneNumber": "5215512345678",
    "profileName": "Ferretería El Martillo",
    "status": "connected",
    "createdAt": "2026-11-27T06:00:00.000Z"
  }
}
```
*(Si no hay conexión Evolution: `"connection": null`.)*

### `POST /api/settings/evolution/instance`
Crea la instancia en el servidor Evolution compartido, configura el webhook hacia Vocero, cifra secretos y guarda `evolution_credentials`.
- **Validaciones previas**:
  - Si ya existe `meta_credentials` para esta organización → `409 provider_already_connected` («Desconecta WhatsApp Cloud API de Meta antes de conectar Evolution»).
  - Si ya existe `evolution_credentials` para esta organización → `409 already_exists` (o devuelve la existente si está en `disconnected`/`connecting` según idempotencia).
- **Request body** (opcional):
```json
{
  "phoneNumber": "5215512345678"
}
```
- **201 Created**:
```json
{
  "ok": true,
  "instanceName": "vocero_01abc...",
  "status": "connecting",
  "qr": {
    "base64": "data:image/png;base64,...",
    "code": "2@...",
    "pairingCode": "ABCD1234"
  }
}
```
- **Errores**: `503 evolution_unavailable` si el servidor Evolution no responde.

### `GET /api/settings/evolution/qr`
Solicita un nuevo código QR (o `pairingCode` opcional con `?phone=...`) para la instancia existente de la organización.
- **Query opcional**: `?phone=5215512345678` (solo dígitos, 7–15).
- **200 OK**:
```json
{
  "status": "connecting",
  "base64": "data:image/png;base64,...",
  "code": "2@...",
  "pairingCode": null
}
```
- **Errores**: `404 not_connected`, `409 already_connected` (si `state === "open"`), `503 evolution_unavailable`.

### `GET /api/settings/evolution/status`
Consulta en vivo `GET /instance/connectionState/{instanceName}` en Evolution, sincroniza `evolution_credentials.status` en Postgres y devuelve el estado actual.
- **200 OK**:
```json
{
  "status": "connected",
  "rawState": "open",
  "phoneNumber": "5215512345678",
  "profileName": "Ferretería El Martillo"
}
```

### `DELETE /api/settings/evolution/instance`
Desconecta la sesión de WhatsApp en Evolution (`/instance/logout/{instanceName}` y limpieza en servidor Evolution si aplica) y elimina la fila `evolution_credentials` de la organización. Conserva todos los contactos, conversaciones y leads.
- **200 OK**: `{ "ok": true }` (idempotente si no existía).

---

## 2. Contrato de Sincronización de Contactos

### `POST /api/contacts/sync-evolution`
- **Auth**: `withAuth` + `canConfigure(session.role)`.
- **Precondición**: `evolutionEnabled()` activo y `evolution_credentials.status === "connected"` (`409` si no).
- **Comportamiento**:
  1. Llama a `POST /chat/findContacts/{instanceName}` con `{}`.
  2. Filtra únicamente contactos individuales (`@s.whatsapp.net`) con teléfono válido (7–15 dígitos).
  3. Normaliza teléfonos (`normalizeMx`) y delega en lógica de importación no destructiva (`importContacts` / upsert por `(organization_id, 'whatsapp', wa_identity)`):
     - No crea conversaciones ni leads.
     - No sobrescribe contactos con `name_source = 'manual'`.
     - Actualiza `name` si el contacto existente tiene `name_source = 'perfil'` o nombre igual al teléfono y Evolution trae un nombre distinto.
- **200 OK**:
```json
{
  "created": 12,
  "updated": 5,
  "skipped": 40
}
```

---

## 3. Contrato del Webhook Público

### `POST /api/webhooks/evolution/[webhookToken]`
- **Superficie apagada**: Si `!evolutionEnabled()` → **`404` sin cuerpo**.
- **Capa 1 (Token de ruta)**: `isValidWebhookToken(webhookToken, env.EVOLUTION_WEBHOOK_TOKEN)` (token dedicado validado en tiempo constante; jamás reutiliza `META_WEBHOOK_VERIFY_TOKEN` ni `EVOLUTION_API_KEY`). Si falta configurado o no coincide → **`404` sin cuerpo**.
- **Capa 2 (Tamaño, formato y autenticación de entrega)**:
  1. Lee el cuerpo crudo con límite máximo de **1 MiB** (`1 048 576` bytes; excedido → **`413`**).
  2. Parsea JSON y valida envelope estricto (`event` no vacío, `instance` válido `[a-zA-Z0-9_-]{3,64}`, `data` presente; si falla → **`400`**).
  3. Busca `evolution_credentials` exclusivamente por `envelope.instance` (nunca confía en `organizationId` externo; si falla PostgreSQL → **`503`**).
  4. Verifica en tiempo constante (`safeEqual`) la cabecera `x-vocero-webhook-secret` o `Authorization: Bearer <webhookSecret>` contra el `webhookSecret` descifrado de esa instancia (jamás acepta `apikey` del body ni `EVOLUTION_API_KEY`). Si no existe instancia registrada o el secreto no coincide → **`401` uniforme** (sin enumeración de tenants ni secretos en logs).
  5. Si el payload incluye `instanceId` y difiere del `instanceId` registrado localmente → **`401`**.
- **Persistencia durable (047)**:
  - Llama a `recibirEvento("evolution", payload, rawBody, "evolution-webhook")` (si `resolverOrganizacion` no resuelve instancia → **`401`**).
  - Si no puede guardar en Postgres → **`503 { "received": false }`** sin procesar en `after()`.
  - Si guarda (`webhook_event` con `fuente = "evolution"`, sin migración extra ya que la columna PostgreSQL es `text NOT NULL`) → **`200 { "received": true }`** y procesa asíncronamente en `after()` (deduplicando entregas idénticas por `huella`).
- **Contrato de configuración remota (sin activación automática en Fase 3)**:
  - `buildEvolutionWebhookConfig` prepara `{ enabled: true, url: "${APP_BASE_URL}/api/webhooks/evolution/${EVOLUTION_WEBHOOK_TOKEN}", byEvents: false, base64: false, headers: { "x-vocero-webhook-secret": webhookSecret }, events: ["MESSAGES_UPSERT", "MESSAGES_UPDATE", "MESSAGES_EDITED", "CONNECTION_UPDATE", "QRCODE_UPDATED", "CONTACTS_UPSERT", "CONTACTS_UPDATE"] }` (nunca usa `jwt_key`). Su activación en instancias reales queda pendiente de entorno autorizado.

---

## 4. Contrato interno `WhatsAppTransport` (`src/server/whatsapp/provider.ts`)

```ts
export type WhatsAppProviderKind = "meta" | "evolution";

export type WhatsAppSendTextInput = {
  organizationId: string;
  recipientPhone: string | null;
  recipientWaUserId: string | null;
  text: string;
  replyToWaMessageId?: string | null;
};

export type WhatsAppSendMediaInput = {
  organizationId: string;
  recipientPhone: string | null;
  recipientWaUserId: string | null;
  kind: "image" | "video" | "audio" | "document" | "sticker";
  file: { data: Buffer; mimeType: string; fileName?: string };
  caption?: string;
  voice?: boolean;
  replyToWaMessageId?: string | null;
};

export interface WhatsAppTransport {
  readonly kind: WhatsAppProviderKind;
  sendText(input: WhatsAppSendTextInput): Promise<{ waMessageId: string }>;
  sendMedia(input: WhatsAppSendMediaInput): Promise<{ waMessageId: string }>;
  sendLocation(
    input: Omit<WhatsAppSendTextInput, "text"> & {
      location: { latitude: number; longitude: number; name?: string; address?: string };
    }
  ): Promise<{ waMessageId: string }>;
  sendContacts(
    input: Omit<WhatsAppSendTextInput, "text"> & {
      contacts: { name: string; phone: string }[];
    }
  ): Promise<{ waMessageId: string }>;
  sendReaction(input: {
    organizationId: string;
    recipientPhone: string | null;
    recipientWaUserId: string | null;
    targetWaMessageId: string;
    targetDirection: "in" | "out";
    emoji: string;
  }): Promise<void>;
  sendTyping(input: {
    organizationId: string;
    recipientPhone: string | null;
    recipientWaUserId: string | null;
    inboundWaMessageId: string;
  }): Promise<void>;
  downloadInboundMedia(
    organizationId: string,
    asset: typeof schema.mediaAsset.$inferSelect
  ): Promise<{ data: Buffer; mimeType: string | null; fileSize: number }>;
}
```

### Reglas de compatibilidad con contratos públicos existentes
- **`/api/bot/*`**: No cambia rutas ni firmas.
  - `GET /api/bot/context` sigue devolviendo `contact.waIdentity` y `conversation.windowOpen` (`true` siempre para Evolution).
  - `POST /api/bot/messages` sigue llamando a `sendText`, que internamente despacha al transporte activo.
  - `POST /api/bot/typing` y `GET /api/bot/media/[mediaId]` resuelven el transporte activo por `organizationId` en lugar de exigir `meta_credentials`.
- **Despacho (`specs/021`)**: El evento enviado a `BRAIN_DISPATCH_URL` conserva exactamente su forma y firma HMAC (`armarEvento` en `src/server/brains/contract.ts`). Para media entrante de Evolution, `mediaId` viaja como `asset.id` (`ma_...`) o `evo:...`, descargable vía `GET /api/bot/media/{mediaId}` sin que el cerebro conozca si detrás hay Meta o Evolution.
- **SSE (`GET /api/events`)**: Mantiene todos los eventos existentes (`message.new`, `message.status`, `message.media`, `message.updated`, `reaction.updated`, `conversation.updated`) y añade eventos opcionales de configuración (`whatsapp.qr`, `whatsapp.connection`) consumidos por `EvolutionWizard`.

---

## 5. Contratos verificados contra Evolution API `v2.3.7`

Todos los endpoints de administración de instancias y configuración de webhooks usan el header `apikey: <EVOLUTION_API_KEY>` (Global API Key). El token individual de instancia (`hash`) se cifra en reposo para rutas operativas de mensajería/chat.

| Operación | Método y ruta `v2.3.7` | Request / Parámetros | Respuesta verificada `v2.3.7` |
|---|---|---|---|
| Crear instancia | `POST /instance/create` | `{ instanceName, qrcode: true, integration: "WHATSAPP-BAILEYS", number?, webhook? }` (`instanceName` sin espacios `[a-zA-Z0-9_-]{3,64}`) | `{ instance: { instanceName, instanceId, integration, webhookWaBusiness, accessTokenWaBusiness, status }, hash: "<token>", webhook?, settings?, qrcode?: { count, base64, code, pairingCode? } }` |
| Obtener QR / Pairing | `GET /instance/connect/{instanceName}` (`?number=` opcional) | Query `number` solo dígitos (`7–15`) | Desconectado: `{ pairingCode, code, base64, count }`. Ya conectado: `{ instance: { instanceName, state: "open" } }` |
| Consultar instancia | `GET /instance/fetchInstances?instanceName={instanceName}` | Query `instanceName` exacto | Arreglo de instancias (`id`/`instanceId`, `name`/`instanceName`, `connectionStatus`, `ownerJid`, `profileName`; `token` oculto salvo `AUTHENTICATION_EXPOSE_IN_FETCH_INSTANCES=true`) |
| Estado de conexión | `GET /instance/connectionState/{instanceName}` | — | `{ instance: { instanceName, state: "open" \| "connecting" \| "close" } }` |
| Configurar webhook | `POST /webhook/set/{instanceName}` | `{ webhook: { enabled, url, byEvents: false, base64: false, headers, events } }` (no usar `jwt_key` en `headers`) | `{ webhook: { instanceName, webhook: { ... } } }` |
| Cerrar sesión | `DELETE /instance/logout/{instanceName}` | — | `{ status: "SUCCESS", error: false, response: { message: "Instance logged out" } }` |
| Eliminar instancia | `DELETE /instance/delete/{instanceName}` | — | `{ status: "SUCCESS", error: false, response: { message: "Instance deleted" } }` |

### Garantías operativas, consistencia y límites conocidos (Fase 2.2)

- **Verificación remota obligatoria (sin opt-out)**: Tanto `logoutEvolutionInstanceForOrg` como `deleteEvolutionInstanceForOrg` y `bestEffortRollbackRemote` exigen firma HMAC válida en `instanceName`, `instanceId` local no vacío, consulta exitosa a `GET /instance/fetchInstances?instanceName=...` y coincidencia exacta de `instanceId`. Solo una respuesta HTTP `404` o `200 []` sin coincidencia cuenta como ausencia remota confirmada; respuestas vacías/malformadas (`200 {}`), falta de `instanceId` o fallos de red bloquean cualquier mutación remota o borrado local (`409 remote_identity_unverified` / `409 instance_ownership_mismatch` / `503 evolution_unavailable`). El endpoint HTTP ignora cualquier intento del cliente por omitir esta verificación (`?verifyRemote=false`).
- **Riesgo residual TOCTOU en Evolution API `v2.3.7`**: La API de Evolution no ofrece una precondición atómica tipo `If-Match: <instanceId>` en `DELETE /instance/logout/{name}` ni en `DELETE /instance/delete/{name}`. Por ello existe una ventana temporal mínima entre `GET /instance/fetchInstances` y el `DELETE` posterior si otro sistema ajeno a Vocero recreara una instancia homónima en ese instante. La mitigación combina `instanceName` derivado por HMAC del `ENCRYPTION_KEY` de este despliegue y el requisito de operar una sola réplica sin acceso externo compartido al mismo `instanceName`.
- **Consistencia entre PostgreSQL y Evolution API (`COMMIT` incierto y desconexión)**:
  - En `createEvolutionInstanceForOrg`, los errores previos al `COMMIT` reconsultan PostgreSQL antes de intentar rollback remoto; si el error ocurre durante/después de `COMMIT` o PostgreSQL no responde al reconsultar, jamás se elimina la instancia remota (`503 persistence_uncertain`) y si el registro sí se confirmó se retorna éxito idempotente.
  - En `deleteEvolutionInstanceForOrg`, un fallo en `fetchInstances`, `logout` o `delete` conserva `evolution_credentials` y retorna error recuperable (`503`). Si `logout` ya cerró la sesión y falla `delete`, el estado local queda en `disconnected` para trazabilidad; si `delete` tuvo éxito pero falla el `DELETE` local (`503 disconnect_persistence_failed`), un reintento detecta ausencia confirmada en Evolution y limpia el registro local idempotentemente. Con `?deleteRemote=false`, `logout` sigue siendo obligatorio antes de borrar la fila local.
- **Concurrencia inter-proceso y pool `postgres-js`**:
  - Todas las escrituras críticas (`createEvolutionInstanceForOrg`, `getEvolutionQrForOrg`, `syncEvolutionStatusForOrg`, `logoutEvolutionInstanceForOrg`, `deleteEvolutionInstanceForOrg` y `saveCredentials` de Meta) serializan por organización dentro del proceso (`withOrgLock`) y en PostgreSQL mediante `acquireOrgLockInTx` (`pg_advisory_xact_lock` + `SELECT id FROM organization ... FOR UPDATE`) en transacciones cortas sin HTTP en vuelo.
  - Se evita `pg_advisory_lock` a nivel de sesión porque `postgres-js` devuelve la conexión en `sql.release()` al pool compartido sin emitir `pg_advisory_unlock_all()`, lo que podría filtrar locks entre peticiones.
  - Limitación asumida: en despliegue multi-réplica sin tabla de leases persistentes, dos instancias de Vocero podrían competir durante el HTTP externo previo a la transacción de cierre/persistencia; **se recomienda desplegar inicialmente una sola réplica de Vocero CRM**.
- **Migración `0032` obligatoria al arranque (incluso con `EVOLUTION=off`)**:
  - `saveCredentials`, `PUT /api/settings/whatsapp` y `completarAltaEmbebida` consultan `evolution_credentials` en modo fail-closed sin fallbacks alternativos. Por ello, `drizzle/0032_chunky_jackal.sql` debe haberse ejecutado (`scripts/migrate.mjs` / `pnpm db:migrate`) antes de servir tráfico Meta o Evolution en esta versión. En contenedor/producción, verificar en los logs de arranque que el migrador completó `0032` antes de levantar Next.js.

### Procedimiento administrativo de reconciliación manual y puntos pendientes en vivo (`v2.3.7`)
- **Instancias huérfanas o `503 persistence_uncertain` / `409 instance_conflict`**: (1) Consultar `GET /api/settings/evolution` y el estado de `evolution_credentials` en PostgreSQL; (2) consultar `GET /instance/fetchInstances?instanceName=<nombre>` en Evolution API con `apikey` global para inspeccionar `id` (`instanceId`), `connectionStatus` y `ownerJid`; (3) si existe fila local con `instanceId: null` (`409 remote_identity_unverified`), verificar propiedad antes de actualizar `instance_id` manualmente o limpiar ambos lados; (4) si no existe fila local tras `persistence_uncertain`/`timeout` y la instancia remota no pertenece a otro entorno, ejecutar `DELETE /instance/logout/<nombre>` y `DELETE /instance/delete/<nombre>` manualmente antes de reintentar.
- **Pendiente de validar en vivo contra `v2.3.7` (Fases 3–5)**:
  - **QR inicial en `/instance/create`**: si la sesión Baileys aún no emite el QR al responder HTTP, `qrcode` puede llegar con `count: 0` y strings vacíos (`""`), requiriendo consulta subsecuente a `GET /instance/connect/{instanceName}` o evento `QRCODE_UPDATED`.
  - **Whitespace en `instanceName`**: `v2.3.7` presenta un bug documentado si `instanceName` contiene espacios al inicio o al final (`404` en operaciones posteriores); el cliente rechaza cualquier nombre fuera de `[a-zA-Z0-9_-]{3,64}`.
  - **Comportamiento de `DELETE /instance/logout` repetido**: verificar si Evolution `v2.3.7` responde `200`, `400` o `404` cuando se invoca `logout` sobre una instancia que ya quedó en estado `close` tras un fallo parcial de `deleteInstance`.
  - **Estado de verificación real de fuentes `v2.3.7` (Fases 3 y 3.1)**:
    - *Sin acceso directo al código fuente raw de `evoapicloud/evolution-api:v2.3.7`*: en este entorno de desarrollo no se descargó ni leyó directamente ningún archivo fuente upstream de Evolution API.
    - *Resúmenes y referencias externas previas (`doc.evolution-api.com`, issues públicos)*: envelope `{ event, instance, data, destination?, server_url?, apikey? }`, configuración `headers` / `byEvents` / `base64: false`, nombres de eventos `messages.upsert`, `messages.update`, `connection.update`, `qrcode.updated`, `contacts.upsert`, `contacts.update` y comportamiento documentado de `@lid` / `pushName: ""` (`#2426`, Baileys v7).
    - *Hipótesis provisionales implementadas con tolerancia defensiva*: variantes objeto/arreglo de `messages.update`, estructuras `editedMessage` vs `protocolMessage` en `messages.edited`, campos alternativos `remoteJidAlt` / `senderPn` / `participantAlt` para `@lid`, y contratos salientes/multimedia pendientes de Fase 4.
    - *Pendiente de verificación en vivo*: captura e inspección de tráfico webhook real generado por `evoapicloud/evolution-api:v2.3.7` antes de habilitar producción.

### Reglas operativas de webhooks, sanitización, atomicidad y fuera de orden (Fase 3.1)

- **Sanitización previa a PostgreSQL (`webhook-auth.ts` + `route.ts`)**: antes de invocar `recibirEvento("evolution", ...)`, el sobre pasa por una lista blanca por tipo de evento que elimina incondicionalmente `apikey`, `destination`, `server_url`, cabeceras de autenticación, `base64`, `code`, `pairingCode`, `mediaKey`, `url`, `directPath`, `jpegThumbnail` y cualquier metadato externo. `rawBody` solo vive en memoria para calcular `huella = sha256(rawBody)`. En proxy inverso (Nginx/Caddy/Traefik), ocultar o redactar el segmento `/api/webhooks/evolution/[webhookToken]` de access logs.
- **Identidad verificada en servidor (`_voceroAuth`) y conexiones reemplazadas**: tras validar token de ruta y secreto individual contra PostgreSQL, el servidor adjunta `_voceroAuth: { credentialId, organizationId, instanceName, instanceId, receivedAt }`. El procesador exige coincidencia vigente antes de escribir mensajes/contactos y dentro del lock transaccional de `connection.update`. Eventos pendientes de una instancia eliminada o recreada (nuevo `credentialId` o `instanceId` ausente/distinto) se descartan limpiamente. Las filas heredadas pre-3.1 sin `_voceroAuth` nunca se rellenan retroactivamente y se rechazan si `creds.createdAt > row.createdAt` o cambia `organizationId`.
- **Mensajes de visualización única (`viewOnce`)**: todo mensaje `viewOnceMessage`, `viewOnceMessageV2`, `viewOnceMessageV2Extension` o con `viewOnce: true` a cualquier profundidad se colapsa antes de persistir y entra como `sin_vista` (`type: "view_once"`, `text: null`, `media: null`, `despertar: false`) sin `media_asset` ni `evolutionKey`.
- **Atomicidad de ingesta compartida (`src/server/inbox/ingest.ts`)**: `INSERT message ... ON CONFLICT DO NOTHING`, inserción/enlace de `media_asset`, `UPDATE conversation` (`unreadCount`, timestamps) y `onLeadActivity` / `pausarIaPorRespuestaManual` ejecutan dentro de una transacción corta de Postgres. `ensureAssetAvailable`, `publish()` SSE y `despacharAlCerebro()` corren post-commit (los efectos externos post-commit no son exactly-once ante caída posterior al commit).
- **Desactivación (`EVOLUTION=off`)**: ruta devuelve `404`; `tomarPendientes` y `tomarEvento` excluyen filas `"evolution"` sin incrementar `attempts` ni bloquear canales activos (conservando purga máxima a 30 días), y al volver a `EVOLUTION=on` reanudan bajo verificación vigente.
- **Eventos fuera de orden**:
  - `messages.update`, reacciones y ediciones en Evolution lanzan `MissingTargetMessageError` solo durante `attempts <= 2` y antigüedad `<= 10 min`, permitiendo diferimiento acotado vía `webhook_event` y expirando graciosamente después sin bloquear en `agotado`. En `messages.upsert` con múltiples ítems se procesan primero mensajes y después reacciones/ediciones.
  - Limitación asumida en `connection.update` (sin migración de columna `connection_event_at`): se rechazan eventos con `date_time < creds.createdAt` o menor al watermark en memoria por `credentialId`, el cual se reinicia si se reinicia el proceso Node.js.
  - Identidad JID/LID: prioridad `remoteJidAlt` > `senderPn` > `participantAlt` y unificación por `waUserId = lid:<id>`; sin tabla de alias persistente, un contacto que escriba primero por teléfono puro y luego por `@lid` sin alternativo generará hilos separados.
  - **Integración de IA y bots (Fase 4)**:
    - Por defecto (`EVOLUTION_AI_ENABLED` distinto de `"on"`), las respuestas automáticas por despacho (`despacharAlCerebro`, `red-de-seguridad`, `despertar` en `ingest.ts`) quedan bloqueadas para organizaciones Evolution aunque el agente esté encendido. También se bloquean siempre cuando `EVOLUTION=off` o la conexión no está en `"connected"`.
    - `/api/bot/context`, `/api/bot/typing`, `/api/bot/messages` y `/api/bot/media/[mediaId]` ya resuelven dinámicamente `WhatsAppTransport` (sin fallback hacia Meta). El recorrido completo está probado únicamente mediante mocks/HTTP simulado.

---

## 6. Contratos HTTP salientes y multimedia en Evolution API `v2.3.7` (Fase 4)

Todos los endpoints del cliente saliente (`src/server/evolution/messages.ts`) utilizan `apikey: <EVOLUTION_API_KEY>`, `redirect: "manual"`, timeout explícito (`AbortSignal`), validación Zod de respuesta, rechazo de HTTP 200 sin `key.id` o con `error: true`, y **cero reintentos automáticos en mutaciones de envío**. Ninguno ha sido ejecutado aún en vivo contra el servidor real.

| Capacidad | Método y ruta objetivo `v2.3.7` | Estado de contraste documental | Estado en Vocero CRM |
|---|---|---|---|
| Enviar texto (+ `quoted`) | `POST /message/sendText/{instance}` | Documentado en v2 / `sendMessage.dto.ts` (búsqueda web) | Implementado en `sendEvolutionText`, probado con mocks |
| Enviar media (`image`, `video`, `document`, `audio`) | `POST /message/sendMedia/{instance}` (`media` base64 puro) | Documentado en v2 / `SendMediaDto` | Implementado en `sendEvolutionMedia`, probado con mocks |
| Enviar nota de voz PTT | `POST /message/sendWhatsAppAudio/{instance}` (`audio` base64 puro) | Documentado en v2 (`quoted` en `2.3.x`) | Implementado en `sendEvolutionAudio` (Ogg/Opus WebM→Ogg sin FFmpeg) |
| Descargar media entrante | `POST /chat/getBase64FromMediaMessage/{instance}` | Documentado en v2 / Postman | Implementado en `downloadEvolutionMediaBase64` (`maxBytes`, anti-SVG/HTML, anti-`viewOnce`, reintentos `<= 3`) |
| Presencia escribiendo | `POST /chat/sendPresence/{instance}` (`presence: "composing"`) | Documentado en v2 (`chat.controller`) | Implementado en `/api/bot/typing` (best-effort) |
| Marcar leído | `PUT /chat/markMessageAsRead/{instance}` (`readMessages[]`) | Documentado en v2 (`chat.controller`) | Implementado en `/api/bot/typing` (best-effort) |
| Enviar sticker | `POST /message/sendSticker/{instance}` | **Provisional** (requiere validar formato/peso exacto en v2.3.7) | Implementado en `sendEvolutionSticker` (`image/webp <= 100 KB`) |
| Enviar ubicación | `POST /message/sendLocation/{instance}` | **Provisional** | Implementado en `sendEvolutionLocation` |
| Enviar contactos | `POST /message/sendContact/{instance}` (`contact: [{ fullName, wuid?, phoneNumber }]`) | **Provisional** | Implementado en `sendEvolutionContacts` |
| Enviar/quitar reacción | `POST /message/sendReaction/{instance}` (`{ key, reaction }`) | **Provisional** (confirmar si v2.3.7 exige campo adicional) | Implementado en `sendEvolutionReaction` / `reaccionar` |
| Plantillas aprobadas Meta | N/A en Evolution (solo Meta Cloud API) | Confirmado exclusivo de Meta | Bloqueado explícitamente (`TemplateError`) para orgs Evolution |

### Reglas de destinatarios, resultados inciertos, `fromMe` y límites asumidos

- **Destinatarios (`resolveEvolutionRecipient`)**: en `v2.3.7` (tracking `#1872`), `sendText` falla si se envía un `@lid` sin número resuelto; por ello Vocero nunca convierte dígitos `@lid` a teléfono, exige `phone` normalizado válido (`<phone>` / `<phone>@s.whatsapp.net`) para envíos nuevos, y rechaza contactos `@lid` puros (`lid_unresolvable`) o con identidades contradictorias (`ambiguous`).
- **Identificadores externos y citas**: todo mensaje Evolution persiste `evo:<organizationId>:<keyId>` en `message.wa_message_id`. Citas (`replyToMessageId`) y reacciones extraen únicamente `<keyId>` con `extractEvolutionRawKeyId(organizationId, waMessageId)` y bloquean referencias cruzadas (`evo:<otraOrg>`) o incompatibles (`wamid.`).
- **Operaciones mutantes no creadoras de mensaje (`sendReaction`, `sendPresence`, `markMessageAsRead`)**: mutan estado sobre un `waMessageId` existente, no crean filas en `whatsapp_outbound_attempts`, no se reintentan automáticamente ante error y `reaccionar` solo escribe `message_reaction` si la plataforma confirma éxito.

---

## 7. Persistencia durable de intentos, idempotencia y seguridad multimedia (Fase 4.1)

### 7.1 Tabla `whatsapp_outbound_attempts` (migración `0033_round_hiroim.sql`)
- Bitácora write-ahead con clave `woa_...` e identidad histórica inmutable (`evolution_generation_id`, `evolution_instance_id`) conservada incluso si `evolution_credential_id` pasa a `NULL` al desconectar una instancia.
- Restricciones PostgreSQL (`CHECK`): coherencia estricta de `resolved_at` (nulo en `pending_send`, `sending`, `accepted`, `uncertain`; no nulo en `persisted`, `failed_definitive`, `reconciled_by_webhook`), `wa_message_id` obligatorio en `accepted`/`persisted`/`reconciled_by_webhook` y `evolution_generation_id` obligatorio cuando `provider_kind = 'evolution'`.
- Índices únicos parciales: `(organization_id, conversation_id, client_idempotency_key)` y `(organization_id, wa_message_id)`.
- Despliegue obligatorio: aplicar la migración `0033` en PowerShell/migrador **antes** de iniciar la aplicación actualizada.

### 7.2 Máquina de estados del intento saliente
- `pending_send` → `sending` | `failed_definitive` | `uncertain`
- `sending` → `accepted` | `persisted` | `failed_definitive` | `uncertain` | `reconciled_by_webhook`
- `accepted` → `persisted` | `reconciled_by_webhook`
- `uncertain` → `persisted` | `reconciled_by_webhook` | `failed_definitive` (jamás regresa a `pending_send` ni `sending`)
- `persisted`, `failed_definitive`, `reconciled_by_webhook`: terminales (sin regreso).
- Cualquier `pending_send` o `sending` abandonado tras un reinicio de proceso (`updated_at < processBootAt`) o TTL (`120 s`) se promueve conservadoramente a `uncertain` sin reenvío automático.

### 7.3 Idempotencia de solicitudes y límites remotos
- Soporta cabecera `Idempotency-Key` (`[A-Za-z0-9_.:-]{1,128}`) en Bandeja (`/api/conversations/[id]/messages`, `/media`, `/forward`, `/forward-image`), API v1 (`/api/v1/conversations/[id]/messages`) y API del cerebro (`POST /api/bot/messages`, además de campo opcional `idempotencyKey` por acción saliente, sin usar `dispatchId` como clave única).
- Las claves se aíslan por `(organization_id, conversation_id, authorizedContext:key)` y validan `payloadHash` SHA-256 canónico (destinatario, operación, origen, texto, cita, digest del archivo y parámetros). Misma clave + payload distinto → `409 idempotency_conflict`.
- Sin `Idempotency-Key`, dos mensajes idénticos consecutivos tras éxito se permiten como mensajes legítimos distintos, pero se bloquea conservadoramente cualquier reintento idéntico mientras exista un intento `pending_send`, `sending`, `accepted` o `uncertain`.
- **Límite remoto asumido**: Evolution API `v2.3.7` no expone una clave idempotente de cliente garantizada por request. Por ello `Idempotency-Key` evita reenvíos duplicados dentro de Vocero, pero si Evolution aceptó el mensaje y PostgreSQL estuviera completamente inaccesible antes de completar la escritura `accepted`, `key.id` podría perderse (el intento previo sigue en `sending`/`uncertain` para impedir reenvío automático).

### 7.4 Resultados inciertos, recuperación local y respuesta HTTP
- **Clasificación conservadora en `postMutableEvolutionSend` / `parseSendResultOrThrowUncertain`**: se promueven a `EvolutionUncertainOutcomeError` `timeout`, `network_error`, `invalid_json`, `invalid_response`, `response_too_large`, `HTTP 500/502/503/504` (todo `5xx`), `HTTP 429` ambiguo sin contrato verificable previo a ejecución, `HTTP 200` con `error: true` ambiguo o ausencia de `key.id`.
- **Respuesta estructurada**: HTTP `409` con `{ error: { code: "uncertain_outcome", message: "Envío sin confirmación. Verifica en WhatsApp antes de reenviar", uncertain: true, retryable: false, attemptId, messageId? } }`. En `MessageDto` se preparan `deliveryUncertainty`, `attemptId` y `deliveryHint` (sin modificar componentes gráficos hasta Fase 5).
- **Recuperación sin reenvío**: tras recibir `key.id`, `markAttemptAccepted` guarda primero `accepted` + `wa_message_id` en una transacción corta independiente antes de materializar `message`. Si la segunda transacción falla, una repetición con `Idempotency-Key` o `recoverAcceptedEvolutionAttempt` completa la persistencia local sin volver a invocar Evolution HTTP.

### 7.5 Correlación `fromMe`, protección de pausas humanas y guarda de IA
- `ingestManualEcho` consulta `whatsapp_outbound_attempts` por `(organizationId, evolutionGenerationId, waMessageId)` exacto (sin heurísticas por texto, destinatario ni tiempo). Si coincide con un intento `ai`, persiste directo como `origin: "ai"` sin activar `manual_reply`.
- `pausarIaPorRespuestaManual` exige `aiEnabled = true AND handoffAt IS NULL` y fija `handoffAt` igual a `message.createdAt`. `persistOutbound` elimina la ventana de 60 s y **jamás** reactiva `aiEnabled: true` salvo prueba causal exacta (`handoffReason === "manual_reply"`, `handoffAt === existing.createdAt`, sin intervención humana en `updateConversation` ni otro mensaje humano posterior).
- Guarda centralizada `assertEvolutionAiAllowed` / `inspectEvolutionAiGate`: aplicada en `prepareSend` (cubriendo `sendText`, `sendMediaMessage`, `sendStructured`), `POST /api/bot/messages`, `POST /api/bot/typing`, `despacharAlCerebro` y `red-de-seguridad`. Con `EVOLUTION_AI_ENABLED=off` (default) ninguna llamada directa con `BOT_API_KEY` envía respuestas automáticas ni cae a Meta.

### 7.6 Multimedia segura, identidad histórica y almacenamiento local
- **Identidad histórica (`media_asset.payload.evolutionAuth`)**: inyectada exclusivamente en servidor desde `creds` verificado (`credentialId`, `generationId`, `instanceId`, `instanceName`). `ensureAssetAvailable` verifica organización, mensaje propietario distinto de `view_once`, generación vigente exacta y rechaza conservadoramente adjuntos heredados sin `evolutionAuth` o de instancias eliminadas/reemplazadas (sin rellenar retroactivamente).
- **Streaming acotado (`evolutionRequest`)**: reemplaza `res.text()` sin límite por lectura en streaming con `Content-Length`, contador efectivo de bytes, cancelación inmediata (`413 response_too_large`), límite de `1 MiB` para JSON ordinario y tope proporcional para Base64, bajo `AbortSignal` unificado durante toda la lectura.
- **Validación binaria (`media-magic.ts`) y cabeceras**: verifica firmas reales para JPEG, PNG, WebP, GIF, PDF, MP4/3GPP, Ogg, WebM, AMR, MP3 y AAC; bloquea contenido HTML/SVG/PE/ELF/shebang disfrazado; conserva límites de Meta sin declarar inspección completa sobre contenedores genéricos. `/api/bot/media/[mediaId]` emite `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox` y `Cache-Control: no-store`.
- **Almacenamiento local (`src/lib/storage/medios.ts`)**: valida segmentos (rechazando `.`, `..`, separadores y `\0`), `lstat` anti-symlink y contención con `realpath(MEDIA_DIR)`. Debido a que `realpath`+`lstat` no elimina por sí solo todas las carreras TOCTOU de sistema de archivos, `MEDIA_DIR` debe mantenerse privado y no escribible por actores no confiables.

### 7.7 Política de retención y limpieza de `whatsapp_outbound_attempts`
- Purgar únicamente estados terminales resueltos (`persisted`, `failed_definitive`, `reconciled_by_webhook`) después de un periodo de retención operativo (p. ej. `>= 30 días`).
- **Nunca** purgar automáticamente registros `uncertain`, `accepted`, `pending_send` o `sending`, ya que protegen contra duplicación ante reintentos tardíos o reconciliación manual.
- **Pruebas reales requeridas antes de producción**: ejecutar una batería controlada con números en allowlist y demora anti-ban contra `evoapicloud/evolution-api:v2.3.7` para verificar respuesta de `sendSticker`, `sendContact`, `sendReaction`, formato `quoted`, `getBase64FromMediaMessage` (con adjuntos reales), tiempos de llegada de `fromMe` y casos `@lid`.
- **Pendientes confirmados de Fase 3.1**: se mantienen activos el rechazo conservador de eventos heredados sin `_voceroAuth`, deduplicación entre generaciones, unificación progresiva `@lid` (`remoteJidAlt` > `senderPn` > `participantAlt`) y preservación de `name_source = 'manual'`; `connection.update` conserva watermark en memoria + `creds.createdAt` (no se añade columna `connection_event_at` en la migración `0033` para mantener el alcance mínimo autorizado).
