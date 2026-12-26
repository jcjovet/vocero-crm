import { z } from "zod";
import { safeEqual } from "@/server/inbox/webhook";
import { INSTANCE_NAME_RE, type EvolutionWebhookConfig } from "./client";

/**
 * 076 — Validación de entrada HTTP, tamaño, sanitización estricta, metadatos
 * verificados de conexión y autenticación por instancia para
 * `POST /api/webhooks/evolution/[webhookToken]`.
 */

export const MAX_EVOLUTION_WEBHOOK_BYTES = 1024 * 1024; // 1 MiB (base64: false)
export const EVOLUTION_INTERNAL_AUTH_KEY = "_voceroAuth" as const;

export type VerifiedEvolutionAuthMeta = {
  credentialId: string;
  organizationId: string;
  instanceName: string;
  instanceId: string | null;
  receivedAt: string;
};

export const verifiedEvolutionAuthMetaSchema = z.object({
  credentialId: z.string().min(1),
  organizationId: z.string().min(1),
  instanceName: z.string().regex(INSTANCE_NAME_RE),
  instanceId: z.string().min(1).nullable(),
  receivedAt: z.string().min(1),
});

export const SUPPORTED_EVOLUTION_EVENTS = [
  "messages.upsert",
  "messages.update",
  "messages.edited",
  "connection.update",
  "qrcode.updated",
  "contacts.upsert",
  "contacts.update",
] as const;

export type SupportedEvolutionEvent = (typeof SUPPORTED_EVOLUTION_EVENTS)[number];

const CANONICAL_EVENT_MAP: Record<string, SupportedEvolutionEvent> = {
  "messages.upsert": "messages.upsert",
  messages_upsert: "messages.upsert",
  "messages.update": "messages.update",
  messages_update: "messages.update",
  "messages.edited": "messages.edited",
  messages_edited: "messages.edited",
  "connection.update": "connection.update",
  connection_update: "connection.update",
  "qrcode.updated": "qrcode.updated",
  qrcode_updated: "qrcode.updated",
  "contacts.upsert": "contacts.upsert",
  contacts_upsert: "contacts.upsert",
  "contacts.update": "contacts.update",
  contacts_update: "contacts.update",
};

/**
 * Normaliza nombres de evento confirmados (minúsculas con punto o mayúsculas
 * con guion bajo en configuración v2.3.7). Devuelve null si el evento es
 * desconocido para ignorarlo de forma segura sin reintentos.
 */
export function normalizeEvolutionEventName(raw: string): SupportedEvolutionEvent | null {
  const key = raw.trim().toLowerCase();
  return CANONICAL_EVENT_MAP[key] ?? null;
}

export const evolutionWebhookEnvelopeSchema = z
  .object({
    event: z.string().trim().min(1).max(120),
    instance: z.string().trim().regex(INSTANCE_NAME_RE, "Nombre de instancia inválido"),
    data: z.unknown().refine((v) => v !== undefined && v !== null, {
      message: "Falta data en el evento",
    }),
    destination: z.string().optional(),
    date_time: z.string().optional(),
    sender: z.string().optional(),
    server_url: z.string().optional(),
    instanceId: z.string().optional(),
  })
  .passthrough();

export type EvolutionWebhookEnvelope = z.infer<typeof evolutionWebhookEnvelopeSchema>;

/**
 * Extrae el secreto individual del webhook desde `x-vocero-webhook-secret` o
 * `Authorization: Bearer <secret>`. Jamás acepta secretos desde el JSON `body`
 * (`apikey`) ni reutiliza `EVOLUTION_API_KEY` ni secretos de Meta.
 */
export function extractEvolutionDeliverySecret(headers: Headers): string | null {
  const custom = headers.get("x-vocero-webhook-secret");
  if (custom && custom.trim()) {
    return custom.trim();
  }
  const auth = headers.get("authorization");
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }
  return null;
}

const DUMMY_SECRET_BASELINE = "0".repeat(64);

/**
 * Verificación en tiempo constante del secreto por instancia. Ejecuta la misma
 * operación aunque no exista instancia local para evitar enumeración por tiempo.
 */
export function verifyEvolutionDeliverySecret(
  headers: Headers,
  expectedWebhookSecret: string | null
): boolean {
  const provided = extractEvolutionDeliverySecret(headers);
  if (!expectedWebhookSecret) {
    safeEqual(provided ?? "", DUMMY_SECRET_BASELINE);
    return false;
  }
  if (!provided) {
    safeEqual("", expectedWebhookSecret);
    return false;
  }
  return safeEqual(provided, expectedWebhookSecret);
}

/** Extrae un `instanceId` opcional enviado por Evolution en el envelope o `data`. */
export function extractPayloadInstanceId(envelope: EvolutionWebhookEnvelope): string | null {
  if (typeof envelope.instanceId === "string" && envelope.instanceId.trim()) {
    return envelope.instanceId.trim();
  }
  if (envelope.data && typeof envelope.data === "object" && !Array.isArray(envelope.data)) {
    const nested = (envelope.data as Record<string, unknown>).instanceId;
    if (typeof nested === "string" && nested.trim()) {
      return nested.trim();
    }
  }
  return null;
}

export class PayloadTooLargeError extends Error {
  constructor() {
    super("El cuerpo del webhook excede el límite permitido");
    this.name = "PayloadTooLargeError";
  }
}

/** Lee el cuerpo crudo respetando un tope estricto en bytes antes de parsear JSON. */
export async function readBoundedRawBody(
  req: Request,
  maxBytes: number = MAX_EVOLUTION_WEBHOOK_BYTES
): Promise<string> {
  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new PayloadTooLargeError();
    }
  }

  if (!req.body) {
    const text = await req.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new PayloadTooLargeError();
    }
    return text;
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new PayloadTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

export const EVOLUTION_WEBHOOK_EVENTS_V2 = [
  "MESSAGES_UPSERT",
  "MESSAGES_UPDATE",
  "MESSAGES_EDITED",
  "CONNECTION_UPDATE",
  "QRCODE_UPDATED",
  "CONTACTS_UPSERT",
  "CONTACTS_UPDATE",
] as const;

/**
 * Construye el contrato esperado para `POST /webhook/set/{instanceName}` en
 * Evolution API v2.3.7 sin efectuar llamadas HTTP remotas automáticas.
 */
export function buildEvolutionWebhookConfig(params: {
  appBaseUrl: string;
  webhookToken: string;
  webhookSecret: string;
}): EvolutionWebhookConfig {
  const base = params.appBaseUrl.trim().replace(/\/+$/, "");
  const token = params.webhookToken.trim();
  const secret = params.webhookSecret.trim();
  if (!base || !token || !secret) {
    throw new Error("Falta configuración válida para construir el webhook de Evolution");
  }
  const url = new URL(`${base}/api/webhooks/evolution/${encodeURIComponent(token)}`);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("APP_BASE_URL inválido para webhook de Evolution");
  }

  return {
    enabled: true,
    url: url.toString(),
    byEvents: false,
    base64: false,
    headers: {
      "x-vocero-webhook-secret": secret,
    },
    events: [...EVOLUTION_WEBHOOK_EVENTS_V2],
  };
}

function asRec(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function pickStr(rec: Record<string, unknown> | null, key: string): string | undefined {
  const val = rec?.[key];
  return typeof val === "string" ? val : undefined;
}

function pickNum(rec: Record<string, unknown> | null, key: string): number | undefined {
  const val = rec?.[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function pickBool(rec: Record<string, unknown> | null, key: string): boolean | undefined {
  const val = rec?.[key];
  return typeof val === "boolean" ? val : undefined;
}

function sanitizeKey(raw: unknown): Record<string, unknown> | undefined {
  const rec = asRec(raw);
  if (!rec) return undefined;
  const out: Record<string, unknown> = {};
  for (const k of ["id", "remoteJid", "remoteJidAlt", "participant", "participantAlt", "senderPn"]) {
    const s = pickStr(rec, k);
    if (s !== undefined) out[k] = s;
  }
  const fromMe = pickBool(rec, "fromMe");
  if (fromMe !== undefined) out.fromMe = fromMe;
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeContextInfo(raw: unknown): Record<string, unknown> | undefined {
  const rec = asRec(raw);
  const stanzaId = pickStr(rec, "stanzaId");
  return stanzaId ? { stanzaId } : undefined;
}

function sanitizeMessageTree(raw: unknown, depth = 0): Record<string, unknown> | undefined {
  const rec = asRec(raw);
  if (!rec || depth > 5) return undefined;

  if (
    "viewOnceMessage" in rec ||
    "viewOnceMessageV2" in rec ||
    "viewOnceMessageV2Extension" in rec ||
    "viewOnceUnsupported" in rec
  ) {
    return { viewOnceUnsupported: {} };
  }

  for (const wrapperKey of [
    "ephemeralMessage",
    "documentWithCaptionMessage",
    "lottieStickerMessage",
    "associatedChildMessage",
  ]) {
    const inner = asRec(rec[wrapperKey]);
    if (inner?.message) {
      const sanitizedInner = sanitizeMessageTree(inner.message, depth + 1);
      if (sanitizedInner) {
        return { [wrapperKey]: { message: sanitizedInner } };
      }
    }
  }

  const out: Record<string, unknown> = {};

  if (typeof rec.conversation === "string") {
    out.conversation = rec.conversation;
  }

  const ext = asRec(rec.extendedTextMessage);
  if (ext) {
    const extOut: Record<string, unknown> = {};
    if (typeof ext.text === "string") extOut.text = ext.text;
    const ctx = sanitizeContextInfo(ext.contextInfo);
    if (ctx) extOut.contextInfo = ctx;
    out.extendedTextMessage = extOut;
  }

  const btn = asRec(rec.buttonsResponseMessage);
  if (btn) {
    const btnOut: Record<string, unknown> = {};
    if (typeof btn.selectedDisplayText === "string") {
      btnOut.selectedDisplayText = btn.selectedDisplayText;
    }
    if (typeof btn.selectedButtonId === "string") {
      btnOut.selectedButtonId = btn.selectedButtonId;
    }
    const ctx = sanitizeContextInfo(btn.contextInfo);
    if (ctx) btnOut.contextInfo = ctx;
    out.buttonsResponseMessage = btnOut;
  }

  const list = asRec(rec.listResponseMessage);
  if (list) {
    const listOut: Record<string, unknown> = {};
    if (typeof list.title === "string") listOut.title = list.title;
    const single = asRec(list.singleSelectReply);
    if (single && typeof single.selectedRowId === "string") {
      listOut.singleSelectReply = { selectedRowId: single.selectedRowId };
    }
    const ctx = sanitizeContextInfo(list.contextInfo);
    if (ctx) listOut.contextInfo = ctx;
    out.listResponseMessage = listOut;
  }

  const tpl = asRec(rec.templateButtonReplyMessage);
  if (tpl) {
    const tplOut: Record<string, unknown> = {};
    if (typeof tpl.selectedDisplayText === "string") {
      tplOut.selectedDisplayText = tpl.selectedDisplayText;
    }
    if (typeof tpl.selectedId === "string") tplOut.selectedId = tpl.selectedId;
    const ctx = sanitizeContextInfo(tpl.contextInfo);
    if (ctx) tplOut.contextInfo = ctx;
    out.templateButtonReplyMessage = tplOut;
  }

  for (const mediaKey of [
    "imageMessage",
    "videoMessage",
    "audioMessage",
    "documentMessage",
    "stickerMessage",
  ]) {
    const media = asRec(rec[mediaKey]);
    if (!media) continue;
    if (media.viewOnce === true) {
      return { viewOnceUnsupported: {} };
    }
    const mediaOut: Record<string, unknown> = {};
    for (const field of ["mimetype", "fileName", "title", "caption"]) {
      const s = pickStr(media, field);
      if (s !== undefined) mediaOut[field] = s;
    }
    for (const field of ["ptt", "isAnimated"]) {
      const b = pickBool(media, field);
      if (b !== undefined) mediaOut[field] = b;
    }
    for (const field of ["seconds", "fileLength"]) {
      const n = pickNum(media, field);
      if (n !== undefined) mediaOut[field] = n;
    }
    const ctx = sanitizeContextInfo(media.contextInfo);
    if (ctx) mediaOut.contextInfo = ctx;
    out[mediaKey] = mediaOut;
  }

  const loc = asRec(rec.locationMessage);
  if (loc) {
    const locOut: Record<string, unknown> = {};
    const lat = pickNum(loc, "degreesLatitude");
    const lng = pickNum(loc, "degreesLongitude");
    if (lat !== undefined) locOut.degreesLatitude = lat;
    if (lng !== undefined) locOut.degreesLongitude = lng;
    for (const field of ["name", "address"]) {
      const s = pickStr(loc, field);
      if (s !== undefined) locOut[field] = s;
    }
    const ctx = sanitizeContextInfo(loc.contextInfo);
    if (ctx) locOut.contextInfo = ctx;
    out.locationMessage = locOut;
  }

  const contactSingle = asRec(rec.contactMessage);
  if (contactSingle) {
    const cOut: Record<string, unknown> = {};
    for (const field of ["displayName", "vcard"]) {
      const s = pickStr(contactSingle, field);
      if (s !== undefined) cOut[field] = s;
    }
    const ctx = sanitizeContextInfo(contactSingle.contextInfo);
    if (ctx) cOut.contextInfo = ctx;
    out.contactMessage = cOut;
  }

  const contactsArr = asRec(rec.contactsArrayMessage);
  if (contactsArr && Array.isArray(contactsArr.contacts)) {
    const items = contactsArr.contacts
      .map(asRec)
      .filter((c): c is Record<string, unknown> => c !== null)
      .map((c) => {
        const itemOut: Record<string, unknown> = {};
        for (const field of ["displayName", "vcard"]) {
          const s = pickStr(c, field);
          if (s !== undefined) itemOut[field] = s;
        }
        return itemOut;
      });
    const arrOut: Record<string, unknown> = { contacts: items };
    const ctx = sanitizeContextInfo(contactsArr.contextInfo);
    if (ctx) arrOut.contextInfo = ctx;
    out.contactsArrayMessage = arrOut;
  }

  const reaction = asRec(rec.reactionMessage);
  if (reaction) {
    const rOut: Record<string, unknown> = {};
    const rKey = sanitizeKey(reaction.key);
    if (rKey) rOut.key = rKey;
    if (typeof reaction.text === "string") rOut.text = reaction.text;
    out.reactionMessage = rOut;
  }

  const edited = asRec(rec.editedMessage);
  if (edited) {
    const innerMsg = sanitizeMessageTree(edited.message, depth + 1);
    out.editedMessage = innerMsg ? { message: innerMsg } : {};
  }

  const proto = asRec(rec.protocolMessage);
  if (proto) {
    const protoOut: Record<string, unknown> = {};
    const pType = pickNum(proto, "type");
    if (pType !== undefined) protoOut.type = pType;
    const pKey = sanitizeKey(proto.key);
    if (pKey) protoOut.key = pKey;
    const pEdited = sanitizeMessageTree(proto.editedMessage, depth + 1);
    if (pEdited) protoOut.editedMessage = pEdited;
    out.protocolMessage = protoOut;
  }

  if (asRec(rec.senderKeyDistributionMessage)) {
    out.senderKeyDistributionMessage = {};
  }

  const topCtx = sanitizeContextInfo(rec.contextInfo);
  if (topCtx) out.contextInfo = topCtx;

  if (Object.keys(out).length === 0) {
    const fallbackType = Object.keys(rec).find((k) => k !== "messageContextInfo");
    if (fallbackType) out[fallbackType] = {};
  }

  return out;
}

function sanitizeTimestampValue(raw: unknown): unknown {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") return raw;
  const rec = asRec(raw);
  if (rec && typeof rec.low === "number" && Number.isFinite(rec.low)) {
    return { low: rec.low };
  }
  return undefined;
}

function sanitizeMessageItem(raw: unknown): Record<string, unknown> | null {
  const rec = asRec(raw);
  if (!rec) return null;
  const out: Record<string, unknown> = {};

  const key = sanitizeKey(rec.key);
  if (key) out.key = key;

  for (const field of [
    "id",
    "remoteJid",
    "remoteJidAlt",
    "participantAlt",
    "senderPn",
    "pushName",
    "status",
    "instanceId",
  ]) {
    const s = pickStr(rec, field);
    if (s !== undefined) out[field] = s;
  }

  const ts = sanitizeTimestampValue(rec.messageTimestamp);
  if (ts !== undefined) out.messageTimestamp = ts;
  const tsAlt = sanitizeTimestampValue(rec.timestamp);
  if (tsAlt !== undefined) out.timestamp = tsAlt;

  // QA 6.5.2: Evolution v2.3.7 también presenta contextInfo en el registro,
  // fuera de message. Conservar exclusivamente stanzaId, nunca el citado crudo.
  const context = sanitizeContextInfo(rec.contextInfo);
  if (context) out.contextInfo = context;

  if (rec.message !== undefined) {
    const sanitizedMsg = sanitizeMessageTree(rec.message);
    if (sanitizedMsg) out.message = sanitizedMsg;
  }

  if (rec.editedMessage !== undefined) {
    const sanitizedEdited = sanitizeMessageTree(rec.editedMessage);
    if (sanitizedEdited) out.editedMessage = sanitizedEdited;
  }

  return out;
}

function sanitizeStatusItem(raw: unknown): Record<string, unknown> | null {
  const rec = asRec(raw);
  if (!rec) return null;
  const out: Record<string, unknown> = {};
  const key = sanitizeKey(rec.key);
  if (key) out.key = key;

  for (const field of ["keyId", "id", "remoteJid"]) {
    const s = pickStr(rec, field);
    if (s !== undefined) out[field] = s;
  }

  const update = asRec(rec.update);
  if (update && (typeof update.status === "string" || typeof update.status === "number")) {
    out.update = { status: update.status };
  }
  if (typeof rec.status === "string" || typeof rec.status === "number") {
    out.status = rec.status;
  }
  const ts = sanitizeTimestampValue(rec.messageTimestamp);
  if (ts !== undefined) out.messageTimestamp = ts;
  const tsAlt = sanitizeTimestampValue(rec.timestamp);
  if (tsAlt !== undefined) out.timestamp = tsAlt;
  return out;
}

function sanitizeContactItem(raw: unknown): Record<string, unknown> | null {
  const rec = asRec(raw);
  if (!rec) return null;
  const out: Record<string, unknown> = {};
  for (const field of [
    "id",
    "jid",
    "remoteJid",
    "remoteJidAlt",
    "participantAlt",
    "senderPn",
    "pushName",
    "name",
    "notify",
    "verifiedName",
  ]) {
    const s = pickStr(rec, field);
    if (s !== undefined) out[field] = s;
  }
  return out;
}

/**
 * Sanitiza un payload de Evolution mediante allowlist explícita por tipo de evento
 * antes de persistirlo en `webhook_event.payload`:
 * - Jamás persiste `apikey`, tokens, `destination`, `server_url`, headers,
 *   códigos QR/pairingCode/base64, `mediaKey`/`url` ni metadatos reservados externos.
 */
export function sanitizeEvolutionWebhookPayload(
  envelope: EvolutionWebhookEnvelope
): Record<string, unknown> {
  const canonicalEvent = normalizeEvolutionEventName(envelope.event);
  let sanitizedData: unknown = {};

  if (canonicalEvent === "messages.upsert" || canonicalEvent === "messages.edited") {
    if (Array.isArray(envelope.data)) {
      sanitizedData = envelope.data
        .map(sanitizeMessageItem)
        .filter((x): x is Record<string, unknown> => x !== null);
    } else {
      const rec = asRec(envelope.data);
      if (rec && Array.isArray(rec.messages)) {
        sanitizedData = {
          messages: rec.messages
            .map(sanitizeMessageItem)
            .filter((x): x is Record<string, unknown> => x !== null),
        };
      } else {
        sanitizedData = sanitizeMessageItem(envelope.data) ?? {};
      }
    }
  } else if (canonicalEvent === "messages.update") {
    if (Array.isArray(envelope.data)) {
      sanitizedData = envelope.data
        .map(sanitizeStatusItem)
        .filter((x): x is Record<string, unknown> => x !== null);
    } else {
      sanitizedData = sanitizeStatusItem(envelope.data) ?? {};
    }
  } else if (canonicalEvent === "connection.update") {
    const rec = asRec(envelope.data);
    const out: Record<string, unknown> = {};
    for (const field of ["state", "wuid", "ownerJid", "instanceId"]) {
      const s = pickStr(rec, field);
      if (s !== undefined) out[field] = s;
    }
    if (rec && (typeof rec.statusReason === "number" || typeof rec.statusReason === "string")) {
      out.statusReason = rec.statusReason;
    }
    sanitizedData = out;
  } else if (canonicalEvent === "qrcode.updated") {
    const rec = asRec(envelope.data);
    const qrBlock = asRec(rec?.qrcode) ?? rec;
    const hasQr = Boolean(
      pickStr(qrBlock, "base64")?.trim() ||
        pickStr(qrBlock, "code")?.trim() ||
        pickStr(qrBlock, "pairingCode")?.trim() ||
        pickBool(rec, "hasQr")
    );
    const count = pickNum(qrBlock, "count");
    sanitizedData = {
      hasQr,
      ...(count !== undefined ? { count } : {}),
    };
  } else if (canonicalEvent === "contacts.upsert" || canonicalEvent === "contacts.update") {
    if (Array.isArray(envelope.data)) {
      sanitizedData = envelope.data
        .map(sanitizeContactItem)
        .filter((x): x is Record<string, unknown> => x !== null);
    } else {
      sanitizedData = sanitizeContactItem(envelope.data) ?? {};
    }
  }

  const out: Record<string, unknown> = {
    event: envelope.event,
    instance: envelope.instance,
    data: sanitizedData,
  };
  if (typeof envelope.date_time === "string" && envelope.date_time.trim()) {
    out.date_time = envelope.date_time.trim();
  }
  if (typeof envelope.sender === "string" && envelope.sender.trim()) {
    out.sender = envelope.sender.trim();
  }
  if (typeof envelope.instanceId === "string" && envelope.instanceId.trim()) {
    out.instanceId = envelope.instanceId.trim();
  }
  return out;
}

export function attachVerifiedEvolutionAuthMeta(
  sanitizedPayload: Record<string, unknown>,
  meta: VerifiedEvolutionAuthMeta
): Record<string, unknown> {
  return {
    ...sanitizedPayload,
    [EVOLUTION_INTERNAL_AUTH_KEY]: meta,
  };
}

export function extractVerifiedEvolutionAuthMeta(
  payload: unknown
): VerifiedEvolutionAuthMeta | null {
  const rec = asRec(payload);
  if (!rec || !(EVOLUTION_INTERNAL_AUTH_KEY in rec)) return null;
  const parsed = verifiedEvolutionAuthMetaSchema.safeParse(
    rec[EVOLUTION_INTERNAL_AUTH_KEY]
  );
  return parsed.success ? parsed.data : null;
}
