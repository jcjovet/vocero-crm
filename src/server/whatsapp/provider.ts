import { graphRequest, normalizeRecipient } from "@/lib/meta/client";
import { destinatarioMeta } from "@/lib/meta/destinatario";
import type { Channel } from "@/lib/channels";
import {
  capabilitiesForConnection,
  type ConnectionCapabilities,
  type WhatsAppProviderKind,
} from "@/server/channels/capabilities";
import { isEvolutionConfigured } from "@/server/evolution/config";
import {
  getEvolutionCredentialsByOrg,
  type EvolutionCredentials,
} from "@/server/evolution/credentials";
import { evolutionEnabled } from "@/server/evolution/flag";
import { isOwnedEvolutionInstance } from "@/server/evolution/instances";
import {
  extractEvolutionRawKeyId,
  resolveEvolutionRecipient,
  resolveEvolutionRemoteJid,
} from "@/server/evolution/jid";
import {
  buildEvolutionQuoted,
  downloadEvolutionMediaBase64,
  markEvolutionMessageRead,
  sendEvolutionAudio,
  sendEvolutionContacts,
  sendEvolutionLocation,
  sendEvolutionMedia,
  sendEvolutionReaction,
  sendEvolutionSticker,
  sendEvolutionText,
  sendEvolutionTyping,
} from "@/server/evolution/messages";
import { evolutionScopedMessageId } from "@/server/evolution/normalizer";
import { conCita } from "@/server/inbox/quotes";
import { callGraphSend } from "@/server/inbox/send";
import {
  getCredentialsByOrg,
  markReconnectRequired,
  type Credentials,
} from "@/server/whatsapp/credentials";
import {
  downloadGraphMedia,
  MEDIA_LIMITS,
  MediaValidationError,
  uploadGraphMedia,
} from "@/server/whatsapp/media";

/**
 * 076 (Fase 4) — Abstracción única del transporte de WhatsApp (`meta` vs `evolution`).
 *
 * Responsabilidades:
 * - Unión discriminada estricta de conexiones verificadas por `organizationId`.
 * - Resolución fail-closed: bloquea credenciales contradictorias, rechaza
 *   `EVOLUTION=off` cuando existen credenciales Evolution y jamás hace fallback
 *   de Evolution hacia Meta ante desconexión o indisponibilidad.
 * - Implementación unificada de capacidades salientes y descarga multimedia.
 */

export type { WhatsAppProviderKind };

export type ResolvedWhatsAppConnection =
  | { kind: "meta"; credentials: Credentials }
  | { kind: "evolution"; credentials: EvolutionCredentials };

export type WhatsAppProviderErrorCode =
  | "not_connected"
  | "provider_disabled"
  | "provider_conflict"
  | "reconnect_required"
  | "unavailable"
  | "invalid_recipient"
  | "unsupported_capability";

export class WhatsAppProviderError extends Error {
  readonly code: WhatsAppProviderErrorCode;

  constructor(code: WhatsAppProviderErrorCode, message: string) {
    super(message);
    this.name = "WhatsAppProviderError";
    this.code = code;
  }
}

export type WhatsAppRecipientContact = {
  phone: string | null;
  waUserId: string | null;
  waIdentity: string;
};

export type WhatsAppQuotedTarget = {
  waMessageId: string;
  direction: "in" | "out";
  text?: string | null;
};

export type WhatsAppSendOutput = {
  /** Identificador a persistir en `message.wa_message_id` (Meta: wamid; Evolution: evo:orgId:keyId). */
  waMessageId: string;
  /** Identificador remoto original sin prefijo interno (`key.id`). */
  remoteKeyId: string;
};

export interface WhatsAppTransport {
  readonly kind: WhatsAppProviderKind;
  readonly organizationId: string;
  readonly capabilities: ConnectionCapabilities;
  sendText(input: {
    contact: WhatsAppRecipientContact;
    text: string;
    quoted?: WhatsAppQuotedTarget | null;
  }): Promise<WhatsAppSendOutput>;
  sendMedia(input: {
    contact: WhatsAppRecipientContact;
    kind: "image" | "video" | "document" | "audio";
    file: { data: Buffer; mimeType: string; fileName?: string };
    caption?: string;
    quoted?: WhatsAppQuotedTarget | null;
    onMediaUploaded?: (waMediaId: string) => Promise<void>;
  }): Promise<WhatsAppSendOutput>;
  sendAudio(input: {
    contact: WhatsAppRecipientContact;
    file: { data: Buffer; mimeType: string; fileName?: string };
    voice: boolean;
    quoted?: WhatsAppQuotedTarget | null;
    onMediaUploaded?: (waMediaId: string) => Promise<void>;
  }): Promise<WhatsAppSendOutput>;
  sendSticker(input: {
    contact: WhatsAppRecipientContact;
    file: { data: Buffer; mimeType: string; fileName?: string };
    quoted?: WhatsAppQuotedTarget | null;
    onMediaUploaded?: (waMediaId: string) => Promise<void>;
  }): Promise<WhatsAppSendOutput>;
  sendLocation(input: {
    contact: WhatsAppRecipientContact;
    location: { latitude: number; longitude: number; name?: string; address?: string };
    quoted?: WhatsAppQuotedTarget | null;
  }): Promise<WhatsAppSendOutput>;
  sendContacts(input: {
    contact: WhatsAppRecipientContact;
    contacts: Array<{ name: string; phone: string }>;
    quoted?: WhatsAppQuotedTarget | null;
  }): Promise<WhatsAppSendOutput>;
  sendReaction(input: {
    contact: WhatsAppRecipientContact;
    targetWaMessageId: string;
    targetDirection: "in" | "out";
    emoji: string;
  }): Promise<void>;
  sendTyping(input: {
    contact: WhatsAppRecipientContact;
    inboundWaMessageId: string;
  }): Promise<void>;
  markRead(input: {
    contact: WhatsAppRecipientContact;
    inboundWaMessageId: string;
  }): Promise<void>;
  downloadMedia(input: {
    waMediaId: string;
    remoteJid?: string;
    fromMe?: boolean;
    maxBytes: number;
  }): Promise<{ data: Buffer; mimeType: string | null; fileName?: string | null; fileSize: number }>;
}

/**
 * Consulta segura de solo lectura para saber qué proveedor activo tiene la
 * organización sin lanzar si no está conectada. Devuelve `null` si no hay
 * conexión o si hay conflicto/desactivación.
 */
export async function getActiveWhatsAppProviderKind(
  organizationId: string
): Promise<WhatsAppProviderKind | null> {
  const [meta, evo] = await Promise.all([
    getCredentialsByOrg(organizationId),
    getEvolutionCredentialsByOrg(organizationId),
  ]);
  if (meta && evo) return null;
  if (evo) {
    return evolutionEnabled() && evo.status === "connected" ? "evolution" : null;
  }
  return meta ? "meta" : null;
}

/**
 * Capacidades del canal resolviendo el proveedor real conectado en la
 * organización (sin permitir que Evolution desconectado se disfraze de Meta).
 */
export async function resolveCapabilitiesForOrgChannel(
  organizationId: string,
  channel: Channel
): Promise<ConnectionCapabilities> {
  if (channel !== "whatsapp") {
    return capabilitiesForConnection(channel, "meta");
  }
  const evo = await getEvolutionCredentialsByOrg(organizationId);
  if (evo) {
    return capabilitiesForConnection("whatsapp", "evolution");
  }
  return capabilitiesForConnection("whatsapp", "meta");
}

/**
 * Resolución fail-closed de la conexión WhatsApp activa en servidor a partir
 * únicamente de las credenciales persistidas en Postgres para `organizationId`.
 */
export async function resolveWhatsAppConnection(
  organizationId: string
): Promise<ResolvedWhatsAppConnection> {
  const [meta, evo] = await Promise.all([
    getCredentialsByOrg(organizationId),
    getEvolutionCredentialsByOrg(organizationId),
  ]);

  if (meta && evo) {
    throw new WhatsAppProviderError(
      "provider_conflict",
      "Existen credenciales contradictorias de Meta y Evolution para esta organización; desconecta una antes de continuar"
    );
  }

  if (evo) {
    if (!evolutionEnabled()) {
      throw new WhatsAppProviderError(
        "provider_disabled",
        "Evolution API está desactivado en la configuración del servidor"
      );
    }
    if (!isOwnedEvolutionInstance(evo.instanceName, organizationId)) {
      throw new WhatsAppProviderError(
        "provider_conflict",
        "La instancia Evolution registrada no pertenece al identificador seguro de esta organización"
      );
    }
    if (!isEvolutionConfigured()) {
      throw new WhatsAppProviderError(
        "unavailable",
        "Evolution API no está configurado correctamente en el servidor"
      );
    }
    if (evo.status === "reconnect_required") {
      throw new WhatsAppProviderError(
        "reconnect_required",
        "La sesión de WhatsApp Evolution requiere reconexión en Configuración"
      );
    }
    if (evo.status !== "connected") {
      throw new WhatsAppProviderError(
        "not_connected",
        "La instancia de WhatsApp Evolution aún no está conectada"
      );
    }
    return { kind: "evolution", credentials: evo };
  }

  if (meta) {
    if (meta.status === "reconnect_required") {
      throw new WhatsAppProviderError(
        "reconnect_required",
        "El token de WhatsApp expiró: reconecta el número en Configuración"
      );
    }
    return { kind: "meta", credentials: meta };
  }

  throw new WhatsAppProviderError(
    "not_connected",
    "No hay número de WhatsApp conectado"
  );
}

/**
 * Revalidación de generación justo antes de ejecutar una operación saliente o
 * descarga en Evolution para estrechar la ventana contra desconexiones/recreaciones.
 * Nota: entre esta verificación y la petición HTTP externa existe una ventana
 * residual inevitable al no bloquear la BD durante I/O remoto.
 */
async function assertEvolutionGenerationStillActive(
  organizationId: string,
  expected: EvolutionCredentials
): Promise<void> {
  if (!evolutionEnabled()) {
    throw new WhatsAppProviderError(
      "provider_disabled",
      "Evolution API está desactivado en la configuración del servidor"
    );
  }
  const current = await getEvolutionCredentialsByOrg(organizationId);
  if (!current) {
    throw new WhatsAppProviderError(
      "not_connected",
      "La conexión de WhatsApp Evolution fue eliminada antes de ejecutar la operación"
    );
  }
  if (
    current.id !== expected.id ||
    current.instanceName !== expected.instanceName ||
    (expected.instanceId && current.instanceId !== expected.instanceId)
  ) {
    throw new WhatsAppProviderError(
      "provider_conflict",
      "La conexión de WhatsApp Evolution cambió o fue reemplazada antes de enviar"
    );
  }
  if (current.status === "reconnect_required") {
    throw new WhatsAppProviderError(
      "reconnect_required",
      "La sesión de WhatsApp Evolution requiere reconexión en Configuración"
    );
  }
  if (current.status !== "connected") {
    throw new WhatsAppProviderError(
      "not_connected",
      "La instancia de WhatsApp Evolution ya no está conectada"
    );
  }
}

function validateStickerBuffer(file: { data: Buffer; mimeType: string }): void {
  const mime = file.mimeType.split(";")[0]!.trim().toLowerCase();
  if (!MEDIA_LIMITS.sticker.mimes.test(mime)) {
    throw new MediaValidationError(
      "unsupported_type",
      "Un sticker de WhatsApp debe ser WebP válido (image/webp)"
    );
  }
  if (file.data.byteLength > MEDIA_LIMITS.sticker.maxBytes) {
    throw new MediaValidationError(
      "too_large",
      `El archivo excede el límite de ${MEDIA_LIMITS.sticker.label}`
    );
  }
}

export function createMetaTransport(credentials: Credentials): WhatsAppTransport {
  const resolveMetaTarget = (contact: WhatsAppRecipientContact) => {
    const destinatario = destinatarioMeta(
      contact.phone ? normalizeRecipient(contact.phone) : null,
      contact.waUserId
    );
    if (!destinatario) {
      throw new WhatsAppProviderError(
        "invalid_recipient",
        "El contacto no tiene teléfono ni identidad de WhatsApp utilizable"
      );
    }
    return destinatario;
  };

  return {
    kind: "meta",
    organizationId: credentials.organizationId,
    capabilities: capabilitiesForConnection("whatsapp", "meta"),

    async sendText(input) {
      const destinatario = resolveMetaTarget(input.contact);
      const waMessageId = await callGraphSend(
        credentials,
        conCita(
          {
            messaging_product: "whatsapp",
            ...destinatario,
            type: "text",
            text: { body: input.text },
          },
          input.quoted?.waMessageId
        )
      );
      return { waMessageId, remoteKeyId: waMessageId };
    },

    async sendMedia(input) {
      const destinatario = resolveMetaTarget(input.contact);
      const waMediaId = await uploadGraphMedia(credentials, input.file);
      if (input.onMediaUploaded) await input.onMediaUploaded(waMediaId);
      const mediaPayload: Record<string, unknown> = { id: waMediaId };
      if (input.caption && input.kind !== "audio") mediaPayload.caption = input.caption;
      if (input.kind === "document" && input.file.fileName) {
        mediaPayload.filename = input.file.fileName;
      }
      const waMessageId = await callGraphSend(
        credentials,
        conCita(
          {
            messaging_product: "whatsapp",
            ...destinatario,
            type: input.kind,
            [input.kind]: mediaPayload,
          },
          input.quoted?.waMessageId
        )
      );
      return { waMessageId, remoteKeyId: waMessageId };
    },

    async sendAudio(input) {
      const destinatario = resolveMetaTarget(input.contact);
      const waMediaId = await uploadGraphMedia(credentials, input.file);
      if (input.onMediaUploaded) await input.onMediaUploaded(waMediaId);
      const mediaPayload: Record<string, unknown> = { id: waMediaId };
      if (input.voice) mediaPayload.voice = true;
      const waMessageId = await callGraphSend(
        credentials,
        conCita(
          {
            messaging_product: "whatsapp",
            ...destinatario,
            type: "audio",
            audio: mediaPayload,
          },
          input.quoted?.waMessageId
        )
      );
      return { waMessageId, remoteKeyId: waMessageId };
    },

    async sendSticker(input) {
      validateStickerBuffer(input.file);
      const destinatario = resolveMetaTarget(input.contact);
      const waMediaId = await uploadGraphMedia(credentials, input.file);
      if (input.onMediaUploaded) await input.onMediaUploaded(waMediaId);
      const waMessageId = await callGraphSend(
        credentials,
        conCita(
          {
            messaging_product: "whatsapp",
            ...destinatario,
            type: "sticker",
            sticker: { id: waMediaId },
          },
          input.quoted?.waMessageId
        )
      );
      return { waMessageId, remoteKeyId: waMessageId };
    },

    async sendLocation(input) {
      const destinatario = resolveMetaTarget(input.contact);
      const waMessageId = await callGraphSend(
        credentials,
        conCita(
          {
            messaging_product: "whatsapp",
            ...destinatario,
            type: "location",
            location: input.location,
          },
          input.quoted?.waMessageId
        )
      );
      return { waMessageId, remoteKeyId: waMessageId };
    },

    async sendContacts(input) {
      const destinatario = resolveMetaTarget(input.contact);
      const waMessageId = await callGraphSend(
        credentials,
        conCita(
          {
            messaging_product: "whatsapp",
            ...destinatario,
            type: "contacts",
            contacts: input.contacts.map((c) => ({
              name: { formatted_name: c.name, first_name: c.name },
              phones: [{ phone: c.phone, type: "CELL" }],
            })),
          },
          input.quoted?.waMessageId
        )
      );
      return { waMessageId, remoteKeyId: waMessageId };
    },

    async sendReaction(input) {
      const destinatario = resolveMetaTarget(input.contact);
      await callGraphSend(credentials, {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        ...destinatario,
        type: "reaction",
        reaction: { message_id: input.targetWaMessageId, emoji: input.emoji },
      });
    },

    async sendTyping(input) {
      await graphRequest(`${credentials.phoneNumberId}/messages`, {
        method: "POST",
        token: credentials.token,
        body: {
          messaging_product: "whatsapp",
          status: "read",
          message_id: input.inboundWaMessageId,
          typing_indicator: { type: "text" },
        },
      });
    },

    async markRead(input) {
      await graphRequest(`${credentials.phoneNumberId}/messages`, {
        method: "POST",
        token: credentials.token,
        body: {
          messaging_product: "whatsapp",
          status: "read",
          message_id: input.inboundWaMessageId,
        },
      });
    },

    async downloadMedia(input) {
      const res = await downloadGraphMedia(credentials.token, input.waMediaId, input.maxBytes);
      return { ...res, fileName: null };
    },
  };
}

export function createEvolutionTransport(credentials: EvolutionCredentials): WhatsAppTransport {
  const orgId = credentials.organizationId;

  const resolveQuotedForSend = (
    quoted: WhatsAppQuotedTarget | null | undefined,
    remoteJid: string
  ) => {
    if (!quoted) return undefined;
    const raw = extractEvolutionRawKeyId(orgId, quoted.waMessageId);
    if (!raw.ok) {
      throw new WhatsAppProviderError(
        "unsupported_capability",
        raw.reason === "cross_tenant"
          ? "El mensaje citado pertenece a otra organización"
          : "El mensaje citado pertenece a una conexión incompatible o no tiene identificador remoto válido"
      );
    }
    return buildEvolutionQuoted({
      keyId: raw.keyId,
      remoteJid,
      fromMe: quoted.direction === "out",
      text: quoted.text,
    });
  };

  const resolveRecipientStrict = (contact: WhatsAppRecipientContact) => {
    const resolved = resolveEvolutionRecipient(contact);
    if (!resolved.ok) {
      throw new WhatsAppProviderError("invalid_recipient", resolved.message);
    }
    return resolved;
  };

  return {
    kind: "evolution",
    organizationId: orgId,
    capabilities: capabilitiesForConnection("whatsapp", "evolution"),

    async sendText(input) {
      const recipient = resolveRecipientStrict(input.contact);
      await assertEvolutionGenerationStillActive(orgId, credentials);
      const quoted = resolveQuotedForSend(input.quoted, recipient.remoteJid);
      const res = await sendEvolutionText({
        instanceName: credentials.instanceName,
        number: recipient.number,
        text: input.text,
        quoted,
      });
      return {
        waMessageId: evolutionScopedMessageId(orgId, res.keyId),
        remoteKeyId: res.keyId,
      };
    },

    async sendMedia(input) {
      const recipient = resolveRecipientStrict(input.contact);
      await assertEvolutionGenerationStillActive(orgId, credentials);
      const quoted = resolveQuotedForSend(input.quoted, recipient.remoteJid);
      const res = await sendEvolutionMedia({
        instanceName: credentials.instanceName,
        number: recipient.number,
        mediatype: input.kind,
        mimetype: input.file.mimeType,
        base64Data: input.file.data.toString("base64"),
        caption: input.caption,
        fileName: input.file.fileName,
        quoted,
      });
      return {
        waMessageId: evolutionScopedMessageId(orgId, res.keyId),
        remoteKeyId: res.keyId,
      };
    },

    async sendAudio(input) {
      const recipient = resolveRecipientStrict(input.contact);
      await assertEvolutionGenerationStillActive(orgId, credentials);
      const quoted = resolveQuotedForSend(input.quoted, recipient.remoteJid);
      const res = input.voice
        ? await sendEvolutionAudio({
            instanceName: credentials.instanceName,
            number: recipient.number,
            base64Audio: input.file.data.toString("base64"),
            quoted,
          })
        : await sendEvolutionMedia({
            instanceName: credentials.instanceName,
            number: recipient.number,
            mediatype: "audio",
            mimetype: input.file.mimeType,
            base64Data: input.file.data.toString("base64"),
            fileName: input.file.fileName,
            quoted,
          });
      return {
        waMessageId: evolutionScopedMessageId(orgId, res.keyId),
        remoteKeyId: res.keyId,
      };
    },

    async sendSticker(input) {
      validateStickerBuffer(input.file);
      const recipient = resolveRecipientStrict(input.contact);
      await assertEvolutionGenerationStillActive(orgId, credentials);
      const quoted = resolveQuotedForSend(input.quoted, recipient.remoteJid);
      const res = await sendEvolutionSticker({
        instanceName: credentials.instanceName,
        number: recipient.number,
        base64Sticker: input.file.data.toString("base64"),
        quoted,
      });
      return {
        waMessageId: evolutionScopedMessageId(orgId, res.keyId),
        remoteKeyId: res.keyId,
      };
    },

    async sendLocation(input) {
      const recipient = resolveRecipientStrict(input.contact);
      await assertEvolutionGenerationStillActive(orgId, credentials);
      const quoted = resolveQuotedForSend(input.quoted, recipient.remoteJid);
      const res = await sendEvolutionLocation({
        instanceName: credentials.instanceName,
        number: recipient.number,
        ...input.location,
        quoted,
      });
      return {
        waMessageId: evolutionScopedMessageId(orgId, res.keyId),
        remoteKeyId: res.keyId,
      };
    },

    async sendContacts(input) {
      const recipient = resolveRecipientStrict(input.contact);
      await assertEvolutionGenerationStillActive(orgId, credentials);
      const quoted = resolveQuotedForSend(input.quoted, recipient.remoteJid);
      const res = await sendEvolutionContacts({
        instanceName: credentials.instanceName,
        number: recipient.number,
        contacts: input.contacts,
        quoted,
      });
      return {
        waMessageId: evolutionScopedMessageId(orgId, res.keyId),
        remoteKeyId: res.keyId,
      };
    },

    async sendReaction(input) {
      const raw = extractEvolutionRawKeyId(orgId, input.targetWaMessageId);
      if (!raw.ok) {
        throw new WhatsAppProviderError(
          "unsupported_capability",
          "Este mensaje no tiene un identificador compatible con Evolution para reaccionar"
        );
      }
      const remoteJid = resolveEvolutionRemoteJid(input.contact);
      if (!remoteJid) {
        throw new WhatsAppProviderError(
          "invalid_recipient",
          "El contacto no tiene JID válido para enviar la reacción"
        );
      }
      await assertEvolutionGenerationStillActive(orgId, credentials);
      await sendEvolutionReaction({
        instanceName: credentials.instanceName,
        key: {
          remoteJid,
          fromMe: input.targetDirection === "out",
          id: raw.keyId,
        },
        reaction: input.emoji,
      });
    },

    async sendTyping(input) {
      const remoteJid = resolveEvolutionRemoteJid(input.contact);
      if (!remoteJid) {
        throw new WhatsAppProviderError(
          "invalid_recipient",
          "El contacto no tiene identidad válida para indicar escritura"
        );
      }
      await assertEvolutionGenerationStillActive(orgId, credentials);
      await sendEvolutionTyping({
        instanceName: credentials.instanceName,
        number: remoteJid,
      });
    },

    async markRead(input) {
      const raw = extractEvolutionRawKeyId(orgId, input.inboundWaMessageId);
      const remoteJid = resolveEvolutionRemoteJid(input.contact);
      if (!raw.ok || !remoteJid) return;
      await assertEvolutionGenerationStillActive(orgId, credentials);
      await markEvolutionMessageRead({
        instanceName: credentials.instanceName,
        remoteJid,
        fromMe: false,
        id: raw.keyId,
      });
    },

    async downloadMedia(input) {
      const candidate = input.waMediaId.trim();
      let rawId: string;
      if (candidate.startsWith(`evo:${orgId}:`)) {
        rawId = candidate.slice(`evo:${orgId}:`.length).trim();
      } else if (candidate.startsWith("evo:")) {
        rawId = candidate.slice("evo:".length).trim();
      } else {
        rawId = candidate;
      }
      if (!rawId || rawId === "view_once") {
        throw new WhatsAppProviderError(
          "unsupported_capability",
          "Identificador de media Evolution inválido o no descargable"
        );
      }
      await assertEvolutionGenerationStillActive(orgId, credentials);
      return downloadEvolutionMediaBase64({
        instanceName: credentials.instanceName,
        key: {
          id: rawId,
          remoteJid: input.remoteJid,
          fromMe: input.fromMe,
        },
        maxBytes: input.maxBytes,
      });
    },
  };
}

export function createWhatsAppTransport(
  connection: ResolvedWhatsAppConnection
): WhatsAppTransport {
  return connection.kind === "evolution"
    ? createEvolutionTransport(connection.credentials)
    : createMetaTransport(connection.credentials);
}

/** Atajo útil para callers que no necesitan distinguir credenciales antes. */
export async function resolveWhatsAppTransport(
  organizationId: string
): Promise<{ connection: ResolvedWhatsAppConnection; transport: WhatsAppTransport }> {
  const connection = await resolveWhatsAppConnection(organizationId);
  return { connection, transport: createWhatsAppTransport(connection) };
}

/** Traduce errores de auth Meta cuando ocurren en llamadas directas del transporte Meta. */
export async function handleMetaAuthReconnect(organizationId: string): Promise<void> {
  await markReconnectRequired(organizationId);
}
