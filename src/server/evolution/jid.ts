import { normalizeMx } from "@/lib/meta/client";
import type { ResolvedIdentity } from "@/server/inbox/identity";

/**
 * 076 — Normalización segura de JIDs de Evolution API / Baileys (`v2.3.7`).
 *
 * Reglas:
 * - Solo chats individuales (`@s.whatsapp.net` o `@lid`).
 * - Ignora grupos (`@g.us`), estados (`status@broadcast`), listas/broadcast
 *   (`@broadcast`), canales (`@newsletter`) y llamadas (`@call`).
 * - Nunca interpreta los dígitos de un `@lid` como número telefónico real.
 * - Si un `@lid` incluye alternativa resoluble (`remoteJidAlt`, `senderPn`,
 *   `participantAlt` con sufijo `@s.whatsapp.net` o teléfono válido), conserva
 *   tanto el teléfono normalizado como `waUserId = "lid:<id>"` para que
 *   `findWhatsappContact` reconcilie sin duplicados.
 */

export const EVOLUTION_LID_PREFIX = "lid:";

export type NormalizedEvolutionJid =
  | {
      kind: "individual";
      rawJid: string;
      isLid: boolean;
      lidId: string | null;
      phone: string | null;
      identity: string;
      waUserId: string | null;
    }
  | {
      kind: "ignored";
      rawJid: string;
      reason: "empty" | "group" | "status" | "newsletter" | "broadcast" | "unsupported_jid";
    };

function stripDeviceSuffix(userPart: string): string {
  const colonIdx = userPart.indexOf(":");
  return colonIdx >= 0 ? userPart.slice(0, colonIdx) : userPart;
}

function parsePhoneFromCandidate(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Nunca tomar un JID @lid / @g.us / @newsletter como teléfono.
  if (trimmed.includes("@")) {
    const atIdx = trimmed.indexOf("@");
    const domain = trimmed.slice(atIdx + 1).toLowerCase();
    if (domain !== "s.whatsapp.net" && domain !== "c.us") {
      return null;
    }
    const local = stripDeviceSuffix(trimmed.slice(0, atIdx));
    const digits = local.replace(/\D/g, "");
    if (digits.length < 7 || digits.length > 15) return null;
    return normalizeMx(digits);
  }

  const digits = stripDeviceSuffix(trimmed).replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) return null;
  return normalizeMx(digits);
}

function extractLidId(rawJid: string): string | null {
  const atIdx = rawJid.indexOf("@");
  if (atIdx <= 0) return null;
  const local = stripDeviceSuffix(rawJid.slice(0, atIdx)).trim();
  if (!local || !/^[a-zA-Z0-9._-]+$/.test(local)) return null;
  return local;
}

export function normalizeEvolutionJid(input: {
  remoteJid?: string | null;
  remoteJidAlt?: string | null;
  participantAlt?: string | null;
  senderPn?: string | null;
}): NormalizedEvolutionJid {
  const rawJid = typeof input.remoteJid === "string" ? input.remoteJid.trim() : "";
  if (!rawJid) {
    return { kind: "ignored", rawJid: "", reason: "empty" };
  }

  const lower = rawJid.toLowerCase();
  if (lower === "status@broadcast") {
    return { kind: "ignored", rawJid, reason: "status" };
  }
  if (lower.endsWith("@g.us")) {
    return { kind: "ignored", rawJid, reason: "group" };
  }
  if (lower.endsWith("@newsletter")) {
    return { kind: "ignored", rawJid, reason: "newsletter" };
  }
  if (lower.endsWith("@broadcast")) {
    return { kind: "ignored", rawJid, reason: "broadcast" };
  }

  const atIdx = rawJid.indexOf("@");
  if (atIdx <= 0) {
    return { kind: "ignored", rawJid, reason: "unsupported_jid" };
  }
  const domain = rawJid.slice(atIdx + 1).toLowerCase();

  if (domain === "s.whatsapp.net" || domain === "c.us") {
    const phone = parsePhoneFromCandidate(rawJid);
    if (!phone) {
      return { kind: "ignored", rawJid, reason: "unsupported_jid" };
    }
    const lidFallback =
      input.remoteJidAlt && input.remoteJidAlt.toLowerCase().includes("@lid")
        ? extractLidId(input.remoteJidAlt)
        : null;
    return {
      kind: "individual",
      rawJid,
      isLid: false,
      lidId: lidFallback,
      phone,
      identity: phone,
      waUserId: lidFallback ? `${EVOLUTION_LID_PREFIX}${lidFallback}` : null,
    };
  }

  if (domain === "lid") {
    const lidId = extractLidId(rawJid);
    if (!lidId) {
      return { kind: "ignored", rawJid, reason: "unsupported_jid" };
    }
    const waUserId = `${EVOLUTION_LID_PREFIX}${lidId}`;
    const resolvedPhone =
      parsePhoneFromCandidate(input.remoteJidAlt) ??
      parsePhoneFromCandidate(input.senderPn) ??
      parsePhoneFromCandidate(input.participantAlt);

    return {
      kind: "individual",
      rawJid,
      isLid: true,
      lidId,
      phone: resolvedPhone,
      identity: resolvedPhone ?? waUserId,
      waUserId,
    };
  }

  return { kind: "ignored", rawJid, reason: "unsupported_jid" };
}

export function jidToResolvedIdentity(
  jid: Extract<NormalizedEvolutionJid, { kind: "individual" }>,
  profileName: string | null = null
): ResolvedIdentity {
  return {
    identity: jid.identity,
    channel: "whatsapp",
    phone: jid.phone,
    waUserId: jid.waUserId,
    profileName,
  };
}

function extractPrefixedLid(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase().startsWith(EVOLUTION_LID_PREFIX)) {
    const id = trimmed.slice(EVOLUTION_LID_PREFIX.length).trim();
    return id && /^[a-zA-Z0-9._-]+$/.test(id) ? id : null;
  }
  return null;
}

export type EvolutionRecipientResolution =
  | {
      ok: true;
      /** Número normalizado aceptado en `number` por Evolution API v2.3.7. */
      number: string;
      /** JID individual completo para `key.remoteJid`. */
      remoteJid: string;
    }
  | {
      ok: false;
      reason: "missing" | "lid_unresolvable" | "ambiguous" | "unsupported";
      message: string;
    };

/**
 * 076 (Fase 4) — Resuelve el destinatario saliente para Evolution API v2.3.7.
 *
 * Reglas de seguridad:
 * - Jamás convierte automáticamente los dígitos de un `@lid` en teléfono.
 * - En `v2.3.7`, un contacto `@lid` puro sin `phone` resoluble falla cerrado
 *   (`lid_unresolvable`) porque `sendText`/lookup requieren número salvo parches posteriores.
 * - Rechaza contactos con identificadores contradictorios (`ambiguous`).
 */
export function resolveEvolutionRecipient(contact: {
  phone: string | null;
  waUserId: string | null;
  waIdentity: string;
}): EvolutionRecipientResolution {
  const lidUser = extractPrefixedLid(contact.waUserId);
  const lidIdentity = extractPrefixedLid(contact.waIdentity);

  if (lidUser && lidIdentity && lidUser !== lidIdentity) {
    return {
      ok: false,
      reason: "ambiguous",
      message: "El contacto tiene identificadores @lid contradictorios",
    };
  }

  const rawIdentity = contact.waIdentity.trim();
  if (
    rawIdentity.startsWith("bsuid:") ||
    rawIdentity.startsWith("ig:") ||
    rawIdentity.startsWith("fb:") ||
    rawIdentity.startsWith("tt:")
  ) {
    if (!contact.phone) {
      return {
        ok: false,
        reason: "unsupported",
        message: "La identidad del contacto no es compatible con Evolution API",
      };
    }
  }

  const phone = contact.phone ? parsePhoneFromCandidate(contact.phone) : null;
  if (contact.phone && !phone) {
    return {
      ok: false,
      reason: "unsupported",
      message: "El teléfono del contacto no tiene formato válido para Evolution API",
    };
  }

  if (phone) {
    const identityPhone = !lidIdentity ? parsePhoneFromCandidate(contact.waIdentity) : null;
    if (identityPhone && identityPhone !== phone) {
      return {
        ok: false,
        reason: "ambiguous",
        message: "El contacto tiene dos teléfonos contradictorios",
      };
    }
    return {
      ok: true,
      number: phone,
      remoteJid: `${phone}@s.whatsapp.net`,
    };
  }

  if (lidUser || lidIdentity) {
    return {
      ok: false,
      reason: "lid_unresolvable",
      message:
        "El contacto solo cuenta con identificador @lid sin número telefónico resoluble en Evolution API v2.3.7",
    };
  }

  return {
    ok: false,
    reason: "missing",
    message: "El contacto no tiene número telefónico válido para enviar por Evolution API",
  };
}

/**
 * Obtiene el `remoteJid` conocido de un contacto incluso para acciones de key
 * sobre mensajes existentes (p. ej. lectura/reacción), sin fabricar teléfonos a
 * partir de un LID.
 */
export function resolveEvolutionRemoteJid(contact: {
  phone: string | null;
  waUserId: string | null;
  waIdentity: string;
}): string | null {
  const rec = resolveEvolutionRecipient(contact);
  if (rec.ok) return rec.remoteJid;
  const lid = extractPrefixedLid(contact.waUserId) ?? extractPrefixedLid(contact.waIdentity);
  return lid ? `${lid}@lid` : null;
}

export type EvolutionExtractedKeyId =
  | { ok: true; keyId: string }
  | { ok: false; reason: "empty" | "cross_tenant" | "incompatible_provider" };

/**
 * Convierte un `wa_message_id` almacenado en Vocero (`evo:<orgId>:<keyId>`)
 * al `key.id` remoto limpio exigido por WhatsApp/Evolution. Jamás permite filtrar
 * el prefijo `evo:<orgId>:` ni referencias de otra organización o de Meta (`wamid.`).
 */
export function extractEvolutionRawKeyId(
  organizationId: string,
  waMessageId: string | null | undefined
): EvolutionExtractedKeyId {
  const trimmed = waMessageId?.trim();
  if (!trimmed) return { ok: false, reason: "empty" };

  if (trimmed.startsWith("wamid.")) {
    return { ok: false, reason: "incompatible_provider" };
  }

  if (trimmed.startsWith("evo:")) {
    const expectedPrefix = `evo:${organizationId}:`;
    if (!trimmed.startsWith(expectedPrefix)) {
      return { ok: false, reason: "cross_tenant" };
    }
    const rest = trimmed.slice(expectedPrefix.length);
    const sep = rest.indexOf(":");
    const rawKeyId = (sep >= 0 ? rest.slice(sep + 1) : rest).trim();
    if (!rawKeyId) return { ok: false, reason: "empty" };
    return { ok: true, keyId: rawKeyId };
  }

  return { ok: true, keyId: trimmed };
}
