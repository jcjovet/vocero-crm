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
