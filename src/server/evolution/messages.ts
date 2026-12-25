import { z } from "zod";
import { isForbiddenUploadMime } from "@/server/whatsapp/media-headers";
import {
  assertSafeMediaBinary,
  MediaBinaryValidationError,
} from "@/server/whatsapp/media-magic";
import {
  assertValidInstanceName,
  EvolutionApiError,
  evolutionRequest,
  MAX_EVOLUTION_MEDIA_RESPONSE_BYTES_CAP,
  type EvolutionClientOptions,
} from "./client";

/**
 * 076 (Fase 4) — Cliente HTTP de mensajería y media de Evolution API v2.3.7.
 *
 * Contratos salientes contrastados por documentación pública / colecciones v2
 * (sin acceso directo al árbol fuente raw del tag v2.3.7 en este entorno):
 * - Confirmados en docs v2 y compatibles con la arquitectura de Vocero:
 *   `POST /message/sendText/{instance}`, `POST /message/sendMedia/{instance}`,
 *   `POST /message/sendWhatsAppAudio/{instance}`,
 *   `POST /chat/getBase64FromMediaMessage/{instance}`,
 *   `POST /chat/sendPresence/{instance}`, `PUT /chat/markMessageAsRead/{instance}`.
 * - Provisionales (sujetos a validación en vivo v2.3.7): detalles finos de
 *   `POST /message/sendSticker/{instance}`, `POST /message/sendLocation/{instance}`,
 *   `POST /message/sendContact/{instance}` y `POST /message/sendReaction/{instance}`.
 *
 * Invariantes de seguridad e idempotencia:
 * - Usa exclusivamente `evolutionRequest` (API key en servidor, `redirect: "manual"`,
 *   timeout y AbortSignal; cero reintentos automáticos en mutaciones).
 * - Nunca asume éxito solo por HTTP 200 si viene `error: true` o falta `key.id`.
 * - Señaliza resultado incierto (`uncertainOutcome = true`) ante timeout, fallo
 *   de red tras envío o respuesta 2xx ilegible para que el caller NO reintente.
 * - Jamás registra tokens, `apikey` ni contenido Base64 en logs ni mensajes.
 */

export class EvolutionUncertainOutcomeError extends EvolutionApiError {
  readonly uncertainOutcome = true;

  constructor(message: string, opts: { status: number; code: EvolutionApiError["code"] }) {
    super(message, { status: opts.status, code: opts.code, retryable: false });
    this.name = "EvolutionUncertainOutcomeError";
  }
}

export type EvolutionQuotedPayload = {
  key: {
    id: string;
    remoteJid?: string;
    fromMe?: boolean;
  };
  message?: {
    conversation: string;
  };
};

export type EvolutionSendMessageResult = {
  keyId: string;
  remoteJid: string | null;
  status: string | null;
};

const nonEmpty = (v: string | null | undefined): string | null => {
  const trimmed = v?.trim();
  return trimmed ? trimmed : null;
};

const sendKeySchema = z
  .object({
    id: z.string().trim().min(1),
    remoteJid: z.string().nullish(),
    fromMe: z.boolean().nullish(),
  })
  .passthrough();

const sendResponseSchema = z
  .object({
    error: z.boolean().nullish(),
    // 076 QA real: Evolution devuelve "message" como objeto (p. ej.
    // { conversation: "..." }) o texto. No interviene en la confirmación:
    // passthrough lo admite sin interpretar ni registrar su contenido.
    status: z.union([z.string(), z.number()]).nullish(),
    key: sendKeySchema.nullish(),
    data: z
      .object({
        key: sendKeySchema.nullish(),
        status: z.union([z.string(), z.number()]).nullish(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

const presenceOrReadResponseSchema = z
  .object({
    error: z.boolean().nullish(),
  })
  .passthrough();

const base64MediaResponseSchema = z
  .object({
    error: z.boolean().nullish(),
    base64: z.string().min(1),
    mimetype: z.string().nullish(),
    fileName: z.string().nullish(),
    // QA 6.5: v2.3.7 devuelve también metadatos { fileLength, height, width }.
    // El objeto es informativo: el límite se comprueba por longitud del base64
    // y por bytes reales decodificados, nunca por metadatos remotos no fiables.
    // Conservamos el rechazo anticipado cuando size es un número excesivo.
    size: z.union([z.number().nonnegative(), z.object({}).passthrough()]).nullish(),
  })
  .passthrough();

export function stripBase64DataUrlPrefix(raw: string): {
  base64: string;
  detectedMime: string | null;
} {
  const trimmed = raw.trim();
  const match = /^data:([^;,\s]+);base64,([\s\S]+)$/i.exec(trimmed);
  if (match) {
    return {
      base64: match[2]!.replace(/\s+/g, ""),
      detectedMime: match[1]!.trim().toLowerCase(),
    };
  }
  return {
    base64: trimmed.replace(/\s+/g, ""),
    detectedMime: null,
  };
}

export function buildEvolutionQuoted(input: {
  keyId: string;
  remoteJid?: string | null;
  fromMe?: boolean;
  text?: string | null;
}): EvolutionQuotedPayload {
  return {
    key: {
      id: input.keyId,
      ...(input.remoteJid ? { remoteJid: input.remoteJid } : {}),
      ...(typeof input.fromMe === "boolean" ? { fromMe: input.fromMe } : {}),
    },
    ...(input.text?.trim() ? { message: { conversation: input.text.trim() } } : {}),
  };
}

function parseSendResultOrThrowUncertain(
  data: z.infer<typeof sendResponseSchema>
): EvolutionSendMessageResult {
  if (data.error === true) {
    throw new EvolutionUncertainOutcomeError(
      "Evolution API reportó un fallo ambiguo en el cuerpo de respuesta al enviar; resultado incierto (sin reintento automático)",
      { status: 502, code: "invalid_response" }
    );
  }
  const key = data.key ?? data.data?.key;
  const keyId = nonEmpty(key?.id);
  if (!keyId) {
    // HTTP 200 sin `key.id` impide saber si WhatsApp recibió el mensaje.
    throw new EvolutionUncertainOutcomeError(
      "Evolution API respondió sin identificador de mensaje confirmado; resultado incierto",
      { status: 502, code: "invalid_response" }
    );
  }
  const rawStatus = data.status ?? data.data?.status;
  return {
    keyId,
    remoteJid: nonEmpty(key?.remoteJid),
    status: rawStatus !== undefined && rawStatus !== null ? String(rawStatus) : null,
  };
}

function isAmbiguousSendFailure(err: EvolutionApiError): boolean {
  if (
    err.code === "timeout" ||
    err.code === "network_error" ||
    err.code === "invalid_json" ||
    err.code === "invalid_response" ||
    err.code === "response_too_large" ||
    err.code === "rate_limited"
  ) {
    return true;
  }
  // 500, 502, 503, 504 y cualquier otro 5xx tras posible despacho remoto son inciertos.
  return err.status >= 500 || err.status === 429;
}

async function postMutableEvolutionSend(
  path: string,
  body: unknown,
  opts: EvolutionClientOptions = {}
): Promise<EvolutionSendMessageResult> {
  try {
    const res = await evolutionRequest(path, {
      ...opts,
      method: "POST",
      body,
      schema: sendResponseSchema,
    });
    return parseSendResultOrThrowUncertain(res);
  } catch (err) {
    if (err instanceof EvolutionUncertainOutcomeError) {
      throw err;
    }
    if (err instanceof EvolutionApiError && isAmbiguousSendFailure(err)) {
      throw new EvolutionUncertainOutcomeError(
        "No se recibió confirmación definitiva del envío por Evolution API; resultado incierto (sin reintento automático)",
        { status: err.status, code: err.code }
      );
    }
    throw err;
  }
}

export async function sendEvolutionText(
  input: {
    instanceName: string;
    number: string;
    text: string;
    quoted?: EvolutionQuotedPayload;
  },
  opts: EvolutionClientOptions = {}
): Promise<EvolutionSendMessageResult> {
  const safeName = assertValidInstanceName(input.instanceName);
  if (!input.text.trim()) {
    throw new EvolutionApiError("El texto del mensaje no puede estar vacío", {
      status: 422,
      code: "invalid_response",
      retryable: false,
    });
  }
  return postMutableEvolutionSend(
    `/message/sendText/${encodeURIComponent(safeName)}`,
    {
      number: input.number,
      text: input.text,
      ...(input.quoted ? { quoted: input.quoted } : {}),
    },
    opts
  );
}

export async function sendEvolutionMedia(
  input: {
    instanceName: string;
    number: string;
    mediatype: "image" | "video" | "document" | "audio";
    mimetype: string;
    base64Data: string;
    caption?: string;
    fileName?: string;
    quoted?: EvolutionQuotedPayload;
  },
  opts: EvolutionClientOptions = {}
): Promise<EvolutionSendMessageResult> {
  const safeName = assertValidInstanceName(input.instanceName);
  const { base64 } = stripBase64DataUrlPrefix(input.base64Data);
  if (!base64) {
    throw new EvolutionApiError("El contenido multimedia codificado está vacío", {
      status: 422,
      code: "invalid_response",
      retryable: false,
    });
  }
  return postMutableEvolutionSend(
    `/message/sendMedia/${encodeURIComponent(safeName)}`,
    {
      number: input.number,
      mediatype: input.mediatype,
      mimetype: input.mimetype.split(";")[0]!.trim(),
      media: base64,
      ...(input.caption ? { caption: input.caption } : {}),
      ...(input.fileName ? { fileName: input.fileName } : {}),
      ...(input.quoted ? { quoted: input.quoted } : {}),
    },
    opts
  );
}

export async function sendEvolutionAudio(
  input: {
    instanceName: string;
    number: string;
    base64Audio: string;
    quoted?: EvolutionQuotedPayload;
  },
  opts: EvolutionClientOptions = {}
): Promise<EvolutionSendMessageResult> {
  const safeName = assertValidInstanceName(input.instanceName);
  const { base64 } = stripBase64DataUrlPrefix(input.base64Audio);
  if (!base64) {
    throw new EvolutionApiError("El audio codificado está vacío", {
      status: 422,
      code: "invalid_response",
      retryable: false,
    });
  }
  return postMutableEvolutionSend(
    `/message/sendWhatsAppAudio/${encodeURIComponent(safeName)}`,
    {
      number: input.number,
      audio: base64,
      ...(input.quoted ? { quoted: input.quoted } : {}),
    },
    opts
  );
}

/** Contrato provisional `v2.3.7`: POST /message/sendSticker/{instance}. */
export async function sendEvolutionSticker(
  input: {
    instanceName: string;
    number: string;
    base64Sticker: string;
    quoted?: EvolutionQuotedPayload;
  },
  opts: EvolutionClientOptions = {}
): Promise<EvolutionSendMessageResult> {
  const safeName = assertValidInstanceName(input.instanceName);
  const { base64 } = stripBase64DataUrlPrefix(input.base64Sticker);
  if (!base64) {
    throw new EvolutionApiError("El sticker codificado está vacío", {
      status: 422,
      code: "invalid_response",
      retryable: false,
    });
  }
  return postMutableEvolutionSend(
    `/message/sendSticker/${encodeURIComponent(safeName)}`,
    {
      number: input.number,
      sticker: base64,
      ...(input.quoted ? { quoted: input.quoted } : {}),
    },
    opts
  );
}

/** Contrato provisional `v2.3.7`: POST /message/sendLocation/{instance}. */
export async function sendEvolutionLocation(
  input: {
    instanceName: string;
    number: string;
    latitude: number;
    longitude: number;
    name?: string;
    address?: string;
    quoted?: EvolutionQuotedPayload;
  },
  opts: EvolutionClientOptions = {}
): Promise<EvolutionSendMessageResult> {
  const safeName = assertValidInstanceName(input.instanceName);
  return postMutableEvolutionSend(
    `/message/sendLocation/${encodeURIComponent(safeName)}`,
    {
      number: input.number,
      latitude: input.latitude,
      longitude: input.longitude,
      ...(input.name ? { name: input.name } : {}),
      ...(input.address ? { address: input.address } : {}),
      ...(input.quoted ? { quoted: input.quoted } : {}),
    },
    opts
  );
}

/** Contrato provisional `v2.3.7`: POST /message/sendContact/{instance}. */
export async function sendEvolutionContacts(
  input: {
    instanceName: string;
    number: string;
    contacts: Array<{ name: string; phone: string }>;
    quoted?: EvolutionQuotedPayload;
  },
  opts: EvolutionClientOptions = {}
): Promise<EvolutionSendMessageResult> {
  const safeName = assertValidInstanceName(input.instanceName);
  return postMutableEvolutionSend(
    `/message/sendContact/${encodeURIComponent(safeName)}`,
    {
      number: input.number,
      contact: input.contacts.map((c) => {
        const digits = c.phone.replace(/\D/g, "");
        return {
          fullName: c.name,
          ...(digits ? { wuid: digits } : {}),
          phoneNumber: c.phone,
        };
      }),
      ...(input.quoted ? { quoted: input.quoted } : {}),
    },
    opts
  );
}

/** Contrato provisional `v2.3.7`: POST /message/sendReaction/{instance}. */
export async function sendEvolutionReaction(
  input: {
    instanceName: string;
    key: { remoteJid: string; fromMe: boolean; id: string };
    reaction: string;
  },
  opts: EvolutionClientOptions = {}
): Promise<void> {
  const safeName = assertValidInstanceName(input.instanceName);
  const res = await evolutionRequest(
    `/message/sendReaction/${encodeURIComponent(safeName)}`,
    {
      ...opts,
      method: "POST",
      body: {
        key: input.key,
        reaction: input.reaction,
      },
      schema: sendResponseSchema,
    }
  );
  if (res.error === true) {
    throw new EvolutionApiError("Evolution API rechazó la reacción", {
      status: 502,
      code: "http_error",
      retryable: false,
    });
  }
}

export async function sendEvolutionTyping(
  input: {
    instanceName: string;
    number: string;
    delayMs?: number;
  },
  opts: EvolutionClientOptions = {}
): Promise<void> {
  const safeName = assertValidInstanceName(input.instanceName);
  const res = await evolutionRequest(
    `/chat/sendPresence/${encodeURIComponent(safeName)}`,
    {
      ...opts,
      method: "POST",
      body: {
        number: input.number,
        presence: "composing",
        delay: input.delayMs ?? 3000,
      },
      schema: presenceOrReadResponseSchema,
    }
  );
  if (res.error === true) {
    throw new EvolutionApiError("Evolution API rechazó el indicador de escritura", {
      status: 502,
      code: "http_error",
      retryable: false,
    });
  }
}

export async function markEvolutionMessageRead(
  input: {
    instanceName: string;
    remoteJid: string;
    fromMe: boolean;
    id: string;
  },
  opts: EvolutionClientOptions = {}
): Promise<void> {
  const safeName = assertValidInstanceName(input.instanceName);
  const res = await evolutionRequest(
    `/chat/markMessageAsRead/${encodeURIComponent(safeName)}`,
    {
      ...opts,
      method: "PUT",
      body: {
        readMessages: [
          {
            remoteJid: input.remoteJid,
            fromMe: input.fromMe,
            id: input.id,
          },
        ],
      },
      schema: presenceOrReadResponseSchema,
    }
  );
  if (res.error === true) {
    throw new EvolutionApiError("Evolution API rechazó marcar el mensaje como leído", {
      status: 502,
      code: "http_error",
      retryable: false,
    });
  }
}

/**
 * Descarga segura de adjuntos entrantes en Evolution API v2.3.7 mediante
 * `POST /chat/getBase64FromMediaMessage/{instance}`.
 *
 * Protecciones:
 * - Solo usa la llave mínima de Baileys (`key.id`, `remoteJid?`, `fromMe?`); nunca
 *   descarga URLs arbitrarias.
 * - Comprueba límite máximo antes (longitud Base64) y después de decodificar.
 * - Bloquea HTML/SVG (`isForbiddenUploadMime`) igual que subida saliente.
 */
export async function downloadEvolutionMediaBase64(
  input: {
    instanceName: string;
    key: { id: string; remoteJid?: string; fromMe?: boolean };
    maxBytes: number;
  },
  opts: EvolutionClientOptions = {}
): Promise<{
  data: Buffer;
  mimeType: string | null;
  fileName: string | null;
  fileSize: number;
}> {
  const safeName = assertValidInstanceName(input.instanceName);
  const maxResponseBytes = Math.min(
    Math.ceil((input.maxBytes * 4) / 3) + 64 * 1024,
    MAX_EVOLUTION_MEDIA_RESPONSE_BYTES_CAP
  );
  const res = await evolutionRequest(
    `/chat/getBase64FromMediaMessage/${encodeURIComponent(safeName)}`,
    {
      ...opts,
      maxResponseBytes,
      method: "POST",
      body: {
        message: {
          key: {
            id: input.key.id,
            ...(input.key.remoteJid ? { remoteJid: input.key.remoteJid } : {}),
            ...(typeof input.key.fromMe === "boolean"
              ? { fromMe: input.key.fromMe }
              : {}),
          },
        },
        convertToMp4: false,
      },
      schema: base64MediaResponseSchema,
    }
  );

  if (res.error === true) {
    throw new EvolutionApiError("Evolution API reportó error al recuperar adjunto", {
      status: 502,
      code: "http_error",
      retryable: false,
    });
  }

  if (typeof res.size === "number" && res.size > input.maxBytes) {
    throw new EvolutionApiError("El adjunto excede el tamaño máximo permitido", {
      status: 413,
      code: "invalid_response",
      retryable: false,
    });
  }

  const { base64, detectedMime } = stripBase64DataUrlPrefix(res.base64);
  const maxBase64Chars = Math.ceil((input.maxBytes * 4) / 3) + 16;
  if (!base64 || base64.length > maxBase64Chars) {
    throw new EvolutionApiError("El adjunto codificado excede el tamaño máximo permitido", {
      status: 413,
      code: "invalid_response",
      retryable: false,
    });
  }
  if (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new EvolutionApiError("Contenido base64 inválido recibido de Evolution API", {
      status: 502,
      code: "invalid_response",
      retryable: false,
    });
  }

  const data = Buffer.from(base64, "base64");
  if (data.byteLength === 0 || data.byteLength > input.maxBytes) {
    throw new EvolutionApiError("El adjunto decodificado no es válido o excede el límite", {
      status: 413,
      code: "invalid_response",
      retryable: false,
    });
  }

  const rawMime = nonEmpty(res.mimetype)?.split(";")[0]?.trim().toLowerCase() ?? detectedMime;
  if (rawMime && isForbiddenUploadMime(rawMime)) {
    throw new EvolutionApiError("Tipo de archivo prohibido recibido del proveedor", {
      status: 415,
      code: "invalid_response",
      retryable: false,
    });
  }

  try {
    assertSafeMediaBinary(data, rawMime, { requireMagic: true });
  } catch (err) {
    if (err instanceof MediaBinaryValidationError) {
      throw new EvolutionApiError(err.message, {
        status: 415,
        code: "invalid_response",
        retryable: false,
      });
    }
    throw err;
  }

  return {
    data,
    mimeType: rawMime ?? null,
    fileName: nonEmpty(res.fileName),
    fileSize: data.byteLength,
  };
}
