import type { MediaInput } from "@/server/inbox/ingest";
import type { EvolutionStatus } from "./credentials";
import {
  jidToResolvedIdentity,
  normalizeEvolutionJid,
  type NormalizedEvolutionJid,
} from "./jid";
import type { ResolvedIdentity } from "@/server/inbox/identity";

/**
 * 076 — Normalizador puro de payloads de Evolution API v2.3.7.
 *
 * Contratos confirmados y provisionales:
 * - Envelope estándar: `{ event, instance, data }`.
 * - `messages.upsert`: soporta `data` objeto o arreglo, envolturas Baileys
 *   (`ephemeralMessage`, `viewOnceMessage*`, `documentWithCaptionMessage`),
 *   `@s.whatsapp.net` y `@lid` (`remoteJidAlt` / `senderPn` / `participantAlt`),
 *   `fromMe`, citas (`contextInfo.stanzaId`), reacciones y ediciones.
 * - `messages.update` / `messages.edited` / `connection.update` /
 *   `qrcode.updated` / `contacts.*`: soporta variantes objeto/arreglo y
 *   campos provisionales de Baileys 7 (`v2.3.7`).
 */

export function evolutionScopedMessageId(organizationId: string, keyId: string): string {
  return `evo:${organizationId}:${keyId}`;
}

export function evolutionCandidateMessageIds(
  organizationId: string,
  keyId: string
): string[] {
  const scoped = evolutionScopedMessageId(organizationId, keyId);
  return scoped === keyId ? [keyId] : [scoped, keyId];
}

export type NormalizedEvolutionMessageAction =
  | { kind: "ignore"; reason: string }
  | {
      kind: "message";
      fromMe: boolean;
      keyId: string;
      remoteJid: string;
      identity: ResolvedIdentity;
      type: string;
      text: string | null;
      timestamp: string;
      media: MediaInput | null;
      replyToKeyId: string | null;
      despertar: boolean;
    }
  | {
      kind: "sin_vista";
      fromMe: boolean;
      keyId: string;
      remoteJid: string;
      identity: ResolvedIdentity;
      type: string;
      timestamp: string;
      replyToKeyId: string | null;
    }
  | {
      kind: "reaction";
      fromMe: boolean;
      keyId: string;
      targetKeyId: string;
      emoji: string;
      identity: ResolvedIdentity;
    }
  | {
      kind: "edit";
      fromMe: boolean;
      keyId: string;
      targetKeyId: string;
      texto: string;
      esPie: boolean;
      fecha: Date;
      identity: ResolvedIdentity;
    };

export type NormalizedEvolutionStatusItem = {
  keyId: string;
  status: "pending" | "sent" | "delivered" | "read" | "failed";
  timestamp: string;
};

export type NormalizedEvolutionContactItem = {
  identity: ResolvedIdentity;
  rawJid: string;
};

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function nonEmpty(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

export function normalizeEvolutionTimestampSeconds(raw: unknown): string {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const secs = raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
    return String(secs);
  }
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 0) {
      const secs = num > 1e12 ? Math.floor(num / 1000) : Math.floor(num);
      return String(secs);
    }
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate) && parsedDate > 0) {
      return String(Math.floor(parsedDate / 1000));
    }
  }
  const rec = asRecord(raw);
  if (rec && typeof rec.low === "number" && Number.isFinite(rec.low) && rec.low > 0) {
    return String(Math.floor(rec.low));
  }
  return String(Math.floor(Date.now() / 1000));
}

function timestampToDate(secondsStr: string): Date {
  const n = Number(secondsStr);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000) : new Date();
}

function isViewOnceMessage(raw: unknown, depth = 0): boolean {
  const rec = asRecord(raw);
  if (!rec || depth > 5) return false;

  if (
    "viewOnceMessage" in rec ||
    "viewOnceMessageV2" in rec ||
    "viewOnceMessageV2Extension" in rec ||
    "viewOnceUnsupported" in rec
  ) {
    return true;
  }

  for (const mediaKey of [
    "imageMessage",
    "videoMessage",
    "audioMessage",
    "documentMessage",
    "stickerMessage",
  ]) {
    const media = asRecord(rec[mediaKey]);
    if (media?.viewOnce === true) {
      return true;
    }
  }

  for (const wrapperKey of [
    "ephemeralMessage",
    "documentWithCaptionMessage",
    "lottieStickerMessage",
    "associatedChildMessage",
  ]) {
    const inner = asRecord(rec[wrapperKey]);
    if (inner?.message && isViewOnceMessage(inner.message, depth + 1)) {
      return true;
    }
  }
  return false;
}

function unwrapBaileysMessage(raw: unknown, depth = 0): Record<string, unknown> | null {
  const rec = asRecord(raw);
  if (!rec || depth > 5) return rec;

  for (const wrapperKey of [
    "ephemeralMessage",
    "documentWithCaptionMessage",
    "lottieStickerMessage",
    "associatedChildMessage",
  ]) {
    const inner = asRecord(rec[wrapperKey]);
    if (inner?.message) {
      return unwrapBaileysMessage(inner.message, depth + 1);
    }
  }
  return rec;
}

function extractReplyToKeyId(msg: Record<string, unknown>): string | null {
  for (const key of [
    "extendedTextMessage",
    "imageMessage",
    "videoMessage",
    "audioMessage",
    "documentMessage",
    "stickerMessage",
    "locationMessage",
    "contactMessage",
    "contactsArrayMessage",
    "buttonsResponseMessage",
    "listResponseMessage",
    "templateButtonReplyMessage",
  ]) {
    const block = asRecord(msg[key]);
    const ctx = asRecord(block?.contextInfo);
    const stanzaId = nonEmpty(ctx?.stanzaId);
    if (stanzaId) return stanzaId;
  }
  const topCtx = asRecord(msg.contextInfo);
  return nonEmpty(topCtx?.stanzaId);
}

/**
 * Parser mínimo y seguro de vCard para mostrar contactos compartidos sin
 * alterar el formato esperado por la bandeja (`[{ name, phones }]`).
 */
export type EvolutionSharedContact = {
  name: { formatted_name: string };
  phones: Array<{ phone: string }>;
};

export function parseVcardContact(
  vcard: string | null,
  displayName: string | null
): EvolutionSharedContact {
  const phones: string[] = [];
  let fnName = displayName;

  if (vcard) {
    const lines = vcard.split(/\r?\n/);
    for (const line of lines) {
      if (!fnName && /^FN(?:;[^:]*)?:/i.test(line)) {
        const val = line.slice(line.indexOf(":") + 1).trim();
        if (val) fnName = val;
      }
      if (/^TEL(?:;[^:]*)?:/i.test(line) || /^item\d+\.TEL(?:;[^:]*)?:/i.test(line)) {
        const val = line.slice(line.indexOf(":") + 1).trim();
        if (val) phones.push(val);
      }
    }
  }

  return {
    name: { formatted_name: fnName || "Contacto compartido" },
    phones: phones.map((phone) => ({ phone })),
  };
}

function buildEvolutionPendingMedia(params: {
  kind: "image" | "video" | "audio" | "document" | "sticker";
  keyId: string;
  remoteJid: string;
  fromMe: boolean;
  messageType: string;
  block: Record<string, unknown>;
  extraMeta?: Record<string, unknown>;
}): MediaInput {
  return {
    kind: params.kind,
    waMediaId: `evo:${params.keyId}`,
    mimeType: nonEmpty(params.block.mimetype),
    fileName: params.kind === "document" ? nonEmpty(params.block.fileName) : null,
    caption:
      params.kind === "image" || params.kind === "video" || params.kind === "document"
        ? nonEmpty(params.block.caption)
        : null,
    // Guardamos solo la llave Baileys para descarga futura por API autenticada
    // en Fase 4; jamás se almacena ni descarga una URL arbitraria del webhook.
    payload: {
      evolutionKey: {
        id: params.keyId,
        remoteJid: params.remoteJid,
        fromMe: params.fromMe,
      },
      evolutionMessageType: params.messageType,
      ...(params.extraMeta ?? {}),
    },
    fetchStatus: "pending",
  };
}

function extractEditedPayload(raw: Record<string, unknown>): {
  texto: string;
  esPie: boolean;
} | null {
  const unwrapped = unwrapBaileysMessage(raw);
  if (!unwrapped) return null;

  const conv = nonEmpty(unwrapped.conversation);
  if (conv !== null) return { texto: conv, esPie: false };

  const ext = asRecord(unwrapped.extendedTextMessage);
  const extText = nonEmpty(ext?.text);
  if (extText !== null) return { texto: extText, esPie: false };

  for (const mediaKey of ["imageMessage", "videoMessage", "documentMessage"]) {
    const block = asRecord(unwrapped[mediaKey]);
    if (block && typeof block.caption === "string") {
      return { texto: block.caption, esPie: true };
    }
  }
  return null;
}

function resolvePayloadItems(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) {
    return data.map(asRecord).filter((x): x is Record<string, unknown> => x !== null);
  }
  const rec = asRecord(data);
  if (!rec) return [];
  if (Array.isArray(rec.messages)) {
    return rec.messages.map(asRecord).filter((x): x is Record<string, unknown> => x !== null);
  }
  return [rec];
}

export function normalizeEvolutionMessagesUpsert(
  data: unknown
): NormalizedEvolutionMessageAction[] {
  const items = resolvePayloadItems(data);
  const actions: NormalizedEvolutionMessageAction[] = [];

  for (const item of items) {
    const key = asRecord(item.key);
    const keyId = nonEmpty(key?.id);
    const fromMe = key?.fromMe === true;

    const jid: NormalizedEvolutionJid = normalizeEvolutionJid({
      remoteJid: nonEmpty(key?.remoteJid) ?? nonEmpty(item.remoteJid),
      remoteJidAlt: nonEmpty(key?.remoteJidAlt) ?? nonEmpty(item.remoteJidAlt),
      participantAlt: nonEmpty(key?.participantAlt) ?? nonEmpty(item.participantAlt),
      senderPn: nonEmpty(item.senderPn) ?? nonEmpty(key?.senderPn),
    });

    if (jid.kind === "ignored") {
      actions.push({ kind: "ignore", reason: `jid_${jid.reason}` });
      continue;
    }
    if (!keyId) {
      actions.push({ kind: "ignore", reason: "missing_key_id" });
      continue;
    }

    // Protección v2.3.7 (#2426): pushName vacío o de un fromMe jamás debe
    // sobrescribir el nombre del contacto.
    const pushName = !fromMe ? nonEmpty(item.pushName) : null;
    const identity = jidToResolvedIdentity(jid, pushName);
    const timestamp = normalizeEvolutionTimestampSeconds(
      item.messageTimestamp ?? item.timestamp
    );

    if (isViewOnceMessage(item.message)) {
      actions.push({
        kind: "sin_vista",
        fromMe,
        keyId,
        remoteJid: jid.rawJid,
        identity,
        type: "view_once",
        timestamp,
        replyToKeyId: null,
      });
      continue;
    }

    const unwrapped = unwrapBaileysMessage(item.message);
    if (!unwrapped) {
      actions.push({ kind: "ignore", reason: "empty_message" });
      continue;
    }

    // Preferir la referencia interna de Baileys; Evolution v2.3.7 también
    // expone contextInfo al nivel del registro. Sólo stanzaId identifica la cita.
    const replyToKeyId =
      extractReplyToKeyId(unwrapped) ?? nonEmpty(asRecord(item.contextInfo)?.stanzaId);

    // 1. Edición dentro de messages.upsert (editedMessage o protocolMessage type=14)
    const editedBlock = asRecord(unwrapped.editedMessage);
    const proto = asRecord(unwrapped.protocolMessage);
    if (editedBlock || proto?.type === 14) {
      const targetProto = editedBlock ? asRecord(asRecord(editedBlock.message)?.protocolMessage) ?? proto : proto;
      const targetKey = asRecord(targetProto?.key);
      const targetKeyId = nonEmpty(targetKey?.id);
      const contentSource =
        asRecord(targetProto?.editedMessage) ??
        asRecord(editedBlock?.message) ??
        editedBlock;
      const extracted = contentSource ? extractEditedPayload(contentSource) : null;
      if (!targetKeyId || !extracted) {
        actions.push({ kind: "ignore", reason: "incomplete_edit" });
        continue;
      }
      actions.push({
        kind: "edit",
        fromMe,
        keyId,
        targetKeyId,
        texto: extracted.texto,
        esPie: extracted.esPie,
        fecha: timestampToDate(timestamp),
        identity,
      });
      continue;
    }

    // 2. Otros mensajes de protocolo / sistema Baileys -> ignorar limpiamente
    if (proto || asRecord(unwrapped.senderKeyDistributionMessage)) {
      actions.push({ kind: "ignore", reason: "protocol_message" });
      continue;
    }

    // 3. Reacciones
    const reaction = asRecord(unwrapped.reactionMessage);
    if (reaction) {
      const rKey = asRecord(reaction.key);
      const targetKeyId = nonEmpty(rKey?.id);
      if (!targetKeyId) {
        actions.push({ kind: "ignore", reason: "reaction_without_target" });
        continue;
      }
      const emoji = typeof reaction.text === "string" ? reaction.text.trim() : "";
      actions.push({
        kind: "reaction",
        fromMe,
        keyId,
        targetKeyId,
        emoji,
        identity,
      });
      continue;
    }

    // 4. Texto plano / texto extendido / respuestas de botón o lista
    const conversationText = nonEmpty(unwrapped.conversation);
    if (conversationText !== null) {
      actions.push({
        kind: "message",
        fromMe,
        keyId,
        remoteJid: jid.rawJid,
        identity,
        type: "text",
        text: conversationText,
        timestamp,
        media: null,
        replyToKeyId,
        despertar: true,
      });
      continue;
    }

    const extText = asRecord(unwrapped.extendedTextMessage);
    if (extText && typeof extText.text === "string" && extText.text.trim().length > 0) {
      actions.push({
        kind: "message",
        fromMe,
        keyId,
        remoteJid: jid.rawJid,
        identity,
        type: "text",
        text: extText.text.trim(),
        timestamp,
        media: null,
        replyToKeyId,
        despertar: true,
      });
      continue;
    }

    const btnResp = asRecord(unwrapped.buttonsResponseMessage);
    if (btnResp) {
      const text = nonEmpty(btnResp.selectedDisplayText) ?? nonEmpty(btnResp.selectedButtonId);
      if (!text) {
        actions.push({ kind: "ignore", reason: "empty_button_reply" });
        continue;
      }
      actions.push({
        kind: "message",
        fromMe,
        keyId,
        remoteJid: jid.rawJid,
        identity,
        type: "text",
        text,
        timestamp,
        media: null,
        replyToKeyId,
        despertar: true,
      });
      continue;
    }

    const listResp = asRecord(unwrapped.listResponseMessage);
    if (listResp) {
      const single = asRecord(listResp.singleSelectReply);
      const text = nonEmpty(listResp.title) ?? nonEmpty(single?.selectedRowId);
      if (!text) {
        actions.push({ kind: "ignore", reason: "empty_list_reply" });
        continue;
      }
      actions.push({
        kind: "message",
        fromMe,
        keyId,
        remoteJid: jid.rawJid,
        identity,
        type: "text",
        text,
        timestamp,
        media: null,
        replyToKeyId,
        despertar: true,
      });
      continue;
    }

    const tplBtn = asRecord(unwrapped.templateButtonReplyMessage);
    if (tplBtn) {
      const text = nonEmpty(tplBtn.selectedDisplayText) ?? nonEmpty(tplBtn.selectedId);
      if (!text) {
        actions.push({ kind: "ignore", reason: "empty_template_reply" });
        continue;
      }
      actions.push({
        kind: "message",
        fromMe,
        keyId,
        remoteJid: jid.rawJid,
        identity,
        type: "text",
        text,
        timestamp,
        media: null,
        replyToKeyId,
        despertar: true,
      });
      continue;
    }

    // 5. Multimedia binaria (se persiste referencia segura como pending sin URL externa)
    const image = asRecord(unwrapped.imageMessage);
    if (image) {
      actions.push({
        kind: "message",
        fromMe,
        keyId,
        remoteJid: jid.rawJid,
        identity,
        type: "image",
        text: null,
        timestamp,
        media: buildEvolutionPendingMedia({
          kind: "image",
          keyId,
          remoteJid: jid.rawJid,
          fromMe,
          messageType: "imageMessage",
          block: image,
        }),
        replyToKeyId,
        despertar: true,
      });
      continue;
    }

    const video = asRecord(unwrapped.videoMessage);
    if (video) {
      actions.push({
        kind: "message",
        fromMe,
        keyId,
        remoteJid: jid.rawJid,
        identity,
        type: "video",
        text: null,
        timestamp,
        media: buildEvolutionPendingMedia({
          kind: "video",
          keyId,
          remoteJid: jid.rawJid,
          fromMe,
          messageType: "videoMessage",
          block: video,
        }),
        replyToKeyId,
        despertar: true,
      });
      continue;
    }

    const audio = asRecord(unwrapped.audioMessage);
    if (audio) {
      actions.push({
        kind: "message",
        fromMe,
        keyId,
        remoteJid: jid.rawJid,
        identity,
        type: "audio",
        text: null,
        timestamp,
        media: buildEvolutionPendingMedia({
          kind: "audio",
          keyId,
          remoteJid: jid.rawJid,
          fromMe,
          messageType: "audioMessage",
          block: audio,
          extraMeta: { ptt: audio.ptt === true },
        }),
        replyToKeyId,
        despertar: true,
      });
      continue;
    }

    const doc = asRecord(unwrapped.documentMessage);
    if (doc) {
      actions.push({
        kind: "message",
        fromMe,
        keyId,
        remoteJid: jid.rawJid,
        identity,
        type: "document",
        text: null,
        timestamp,
        media: buildEvolutionPendingMedia({
          kind: "document",
          keyId,
          remoteJid: jid.rawJid,
          fromMe,
          messageType: "documentMessage",
          block: doc,
        }),
        replyToKeyId,
        despertar: true,
      });
      continue;
    }

    const sticker = asRecord(unwrapped.stickerMessage);
    if (sticker) {
      actions.push({
        kind: "message",
        fromMe,
        keyId,
        remoteJid: jid.rawJid,
        identity,
        type: "sticker",
        text: null,
        timestamp,
        media: buildEvolutionPendingMedia({
          kind: "sticker",
          keyId,
          remoteJid: jid.rawJid,
          fromMe,
          messageType: "stickerMessage",
          block: sticker,
        }),
        replyToKeyId,
        despertar: true,
      });
      continue;
    }

    // 6. Ubicación
    const loc = asRecord(unwrapped.locationMessage);
    if (loc) {
      const lat = loc.degreesLatitude;
      const lng = loc.degreesLongitude;
      if (typeof lat === "number" && typeof lng === "number" && Number.isFinite(lat) && Number.isFinite(lng)) {
        actions.push({
          kind: "message",
          fromMe,
          keyId,
          remoteJid: jid.rawJid,
          identity,
          type: "location",
          text: null,
          timestamp,
          media: {
            kind: "location",
            waMediaId: null,
            mimeType: null,
            fileName: null,
            caption: null,
            payload: {
              latitude: lat,
              longitude: lng,
              ...(nonEmpty(loc.name) ? { name: nonEmpty(loc.name) } : {}),
              ...(nonEmpty(loc.address) ? { address: nonEmpty(loc.address) } : {}),
            },
            fetchStatus: "available",
          },
          replyToKeyId,
          despertar: true,
        });
        continue;
      }
    }

    // 7. Contactos compartidos
    const contactSingle = asRecord(unwrapped.contactMessage);
    if (contactSingle) {
      const parsed = parseVcardContact(
        nonEmpty(contactSingle.vcard),
        nonEmpty(contactSingle.displayName)
      );
      actions.push({
        kind: "message",
        fromMe,
        keyId,
        remoteJid: jid.rawJid,
        identity,
        type: "contacts",
        text: null,
        timestamp,
        media: {
          kind: "contacts",
          waMediaId: null,
          mimeType: null,
          fileName: null,
          caption: null,
          payload: [parsed],
          fetchStatus: "available",
        },
        replyToKeyId,
        despertar: true,
      });
      continue;
    }

    const contactsArray = asRecord(unwrapped.contactsArrayMessage);
    if (contactsArray && Array.isArray(contactsArray.contacts)) {
      const parsedList = contactsArray.contacts
        .map(asRecord)
        .filter((c): c is Record<string, unknown> => c !== null)
        .map((c) => parseVcardContact(nonEmpty(c.vcard), nonEmpty(c.displayName)));
      if (parsedList.length > 0) {
        actions.push({
          kind: "message",
          fromMe,
          keyId,
          remoteJid: jid.rawJid,
          identity,
          type: "contacts",
          text: null,
          timestamp,
          media: {
            kind: "contacts",
            waMediaId: null,
            mimeType: null,
            fileName: null,
            caption: null,
            payload: parsedList,
            fetchStatus: "available",
          },
          replyToKeyId,
          despertar: true,
        });
        continue;
      }
    }

    // 8. Cualquier otro contenido no soportado aún -> sin_vista (sin despertar IA)
    const fallbackType =
      Object.keys(unwrapped).find((k) => k !== "messageContextInfo") ?? "unsupported";
    actions.push({
      kind: "sin_vista",
      fromMe,
      keyId,
      remoteJid: jid.rawJid,
      identity,
      type: fallbackType,
      timestamp,
      replyToKeyId,
    });
  }

  return actions;
}

const STRING_STATUS_MAP: Record<string, NormalizedEvolutionStatusItem["status"]> = {
  ERROR: "failed",
  FAILED: "failed",
  PENDING: "pending",
  SERVER_ACK: "sent",
  SENT: "sent",
  DELIVERY_ACK: "delivered",
  DELIVERED: "delivered",
  READ: "read",
  PLAYED: "read",
};

const NUMERIC_STATUS_MAP: Record<number, NormalizedEvolutionStatusItem["status"]> = {
  0: "failed",
  1: "pending",
  2: "sent",
  3: "delivered",
  4: "read",
  5: "read",
};

function mapRawStatusValue(
  raw: unknown
): NormalizedEvolutionStatusItem["status"] | null {
  if (typeof raw === "number" && Number.isInteger(raw)) {
    return NUMERIC_STATUS_MAP[raw] ?? null;
  }
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      return NUMERIC_STATUS_MAP[Number(trimmed)] ?? null;
    }
    return STRING_STATUS_MAP[trimmed.toUpperCase()] ?? null;
  }
  return null;
}

export function normalizeEvolutionMessagesUpdate(
  data: unknown
): NormalizedEvolutionStatusItem[] {
  const items = Array.isArray(data)
    ? data.map(asRecord).filter((x): x is Record<string, unknown> => x !== null)
    : asRecord(data)
      ? [asRecord(data)!]
      : [];

  const out: NormalizedEvolutionStatusItem[] = [];
  for (const item of items) {
    const key = asRecord(item.key);
    const update = asRecord(item.update);
    const remoteJid = nonEmpty(key?.remoteJid) ?? nonEmpty(item.remoteJid);
    if (remoteJid) {
      const checkedJid = normalizeEvolutionJid({ remoteJid });
      if (checkedJid.kind === "ignored") continue;
    }

    const keyId = nonEmpty(key?.id) ?? nonEmpty(item.keyId) ?? nonEmpty(item.id);
    const status = mapRawStatusValue(update?.status ?? item.status);
    if (!keyId || !status) continue;

    out.push({
      keyId,
      status,
      timestamp: normalizeEvolutionTimestampSeconds(item.messageTimestamp ?? item.timestamp),
    });
  }
  return out;
}

export function normalizeEvolutionMessagesEdited(data: unknown): Array<{
  keyId: string;
  targetKeyId: string;
  fromMe: boolean;
  texto: string;
  esPie: boolean;
  fecha: Date;
  identity: ResolvedIdentity;
}> {
  const items = resolvePayloadItems(data);
  const out: Array<{
    keyId: string;
    targetKeyId: string;
    fromMe: boolean;
    texto: string;
    esPie: boolean;
    fecha: Date;
    identity: ResolvedIdentity;
  }> = [];

  for (const item of items) {
    const key = asRecord(item.key);
    const fromMe = key?.fromMe === true;
    const keyId = nonEmpty(key?.id) ?? nonEmpty(item.id);

    const jid = normalizeEvolutionJid({
      remoteJid: nonEmpty(key?.remoteJid) ?? nonEmpty(item.remoteJid),
      remoteJidAlt: nonEmpty(key?.remoteJidAlt) ?? nonEmpty(item.remoteJidAlt),
      participantAlt: nonEmpty(key?.participantAlt) ?? nonEmpty(item.participantAlt),
      senderPn: nonEmpty(item.senderPn) ?? nonEmpty(key?.senderPn),
    });
    if (jid.kind === "ignored") continue;

    const msg = unwrapBaileysMessage(item.message ?? item);
    const editedBlock = asRecord(msg?.editedMessage);
    const directProto = asRecord(msg?.protocolMessage);
    const proto = editedBlock
      ? (asRecord(asRecord(editedBlock.message)?.protocolMessage) ?? directProto)
      : directProto;
    const targetKey = asRecord(proto?.key) ?? asRecord(editedBlock?.key) ?? key;
    const targetKeyId = nonEmpty(targetKey?.id) ?? keyId;

    const candidateContent =
      asRecord(proto?.editedMessage) ??
      asRecord(editedBlock?.message) ??
      editedBlock ??
      asRecord(item.editedMessage) ??
      msg;

    const extracted = candidateContent ? extractEditedPayload(candidateContent) : null;
    if (!keyId || !targetKeyId || !extracted) continue;

    const seconds = normalizeEvolutionTimestampSeconds(
      item.messageTimestamp ?? item.timestamp
    );

    out.push({
      keyId,
      targetKeyId,
      fromMe,
      texto: extracted.texto,
      esPie: extracted.esPie,
      fecha: timestampToDate(seconds),
      identity: jidToResolvedIdentity(jid, null),
    });
  }

  return out;
}

export function normalizeEvolutionConnectionUpdate(data: unknown): {
  status: EvolutionStatus;
  phoneNumber?: string;
  ownerJid?: string;
} | null {
  const rec = asRecord(data);
  if (!rec) return null;

  const rawState = nonEmpty(rec.state)?.toLowerCase();
  if (!rawState) return null;

  const reason = rec.statusReason;
  const isLoggedOutReason =
    reason === 401 ||
    reason === 403 ||
    (typeof reason === "string" && /logged_?out|401|403/i.test(reason));

  let status: EvolutionStatus;
  if (rawState === "open") {
    status = "connected";
  } else if (rawState === "connecting") {
    status = "connecting";
  } else if (rawState === "close" || rawState === "closed") {
    status = isLoggedOutReason ? "reconnect_required" : "disconnected";
  } else {
    return null;
  }

  const wuid = nonEmpty(rec.wuid) ?? nonEmpty(rec.ownerJid);
  let phoneNumber: string | undefined;
  let ownerJid: string | undefined;
  if (wuid) {
    ownerJid = wuid;
    const parsed = normalizeEvolutionJid({ remoteJid: wuid });
    if (parsed.kind === "individual" && parsed.phone) {
      phoneNumber = parsed.phone;
    }
  }

  return {
    status,
    ...(phoneNumber ? { phoneNumber } : {}),
    ...(ownerJid ? { ownerJid } : {}),
  };
}

export function normalizeEvolutionQrUpdate(data: unknown): {
  hasQr: boolean;
} | null {
  const rec = asRecord(data);
  if (!rec) return null;
  const qrBlock = asRecord(rec.qrcode) ?? rec;
  const hasQr = Boolean(
    nonEmpty(qrBlock.base64) || nonEmpty(qrBlock.code) || nonEmpty(qrBlock.pairingCode)
  );
  return { hasQr };
}

export function normalizeEvolutionContacts(
  data: unknown
): NormalizedEvolutionContactItem[] {
  const items = Array.isArray(data)
    ? data.map(asRecord).filter((x): x is Record<string, unknown> => x !== null)
    : asRecord(data)
      ? [asRecord(data)!]
      : [];

  const out: NormalizedEvolutionContactItem[] = [];
  for (const item of items) {
    const rawJid = nonEmpty(item.remoteJid) ?? nonEmpty(item.id) ?? nonEmpty(item.jid);
    const jid = normalizeEvolutionJid({
      remoteJid: rawJid,
      remoteJidAlt: nonEmpty(item.remoteJidAlt),
      participantAlt: nonEmpty(item.participantAlt),
      senderPn: nonEmpty(item.senderPn),
    });
    if (jid.kind === "ignored") continue;

    // Protección v2.3.7 (#2426): ignorar strings vacíos para no borrar nombres.
    const profileName =
      nonEmpty(item.pushName) ??
      nonEmpty(item.name) ??
      nonEmpty(item.notify) ??
      nonEmpty(item.verifiedName);

    out.push({
      identity: jidToResolvedIdentity(jid, profileName),
      rawJid: jid.rawJid,
    });
  }
  return out;
}
