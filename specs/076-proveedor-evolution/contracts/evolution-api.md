# Contratos de API y Transporte: Proveedor Evolution API (`076`)

**Spec**: [spec.md](../spec.md) · **Plan**: [plan.md](../plan.md)

---

## 1. Contratos internos de configuración (`/api/settings/evolution/*`)

Todos los endpoints bajo `/api/settings/evolution/*`:
- Responden **`404` sin cuerpo** si `evolutionEnabled()` es `false` (`EVOLUTION` no es `"on"`). Si `EVOLUTION=on` pero faltan `EVOLUTION_API_URL` o `EVOLUTION_API_KEY` al operar contra Evolution, responden error de configuración/disponibilidad (`503 evolution_unavailable`).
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
