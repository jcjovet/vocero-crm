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
- **Superficie apagada**: Si `!evolutionEnabled()` → `404` sin cuerpo.
- **Capa 1 (Token de ruta)**: `isValidWebhookToken(webhookToken, env.EVOLUTION_WEBHOOK_TOKEN)` (token dedicado; no reutilizar `META_WEBHOOK_VERIFY_TOKEN`). Si falta configurado o no coincide → `404`.
- **Capa 2 (Autenticación de entrega)**:
  1. Lee `rawBody` y parsea JSON. Si el JSON es inválido → `200 { "received": true }` (evita bucles de reintento infinitos).
  2. Extrae `instanceName` de `payload.instance`. Si falta → `200 { "received": true, "ignored": true }`.
  3. Busca `evolution_credentials` por `instanceName`. Si no existe instancia registrada en Vocero → `200 { "received": true, "ignored": true }` con log de advertencia (sin secretos).
  4. Compara la cabecera `x-vocero-webhook-secret` (o `authorization` Bearer) usando `safeEqual` contra el `webhookSecret` descifrado de esa instancia. Si no coincide → `401`.
- **Persistencia durable (047)**:
  - Llama a `recibirEvento("evolution", payload, rawBody, "evolution-webhook")`.
  - Si no puede guardar en Postgres → `503 { "received": false }`.
  - Si guarda (`webhook_event` con `fuente = "evolution"`) → `200 { "received": true }` y procesa asíncronamente en `after()`.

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
  - **Payloads reales en vivo de webhooks/mensajería**: confirmar exactamente eventos `messages.upsert`, `messages.update`, `connection.update`, `qrcode.updated` y descarga multimedia en Fase 3 antes de habilitar tráfico productivo.
