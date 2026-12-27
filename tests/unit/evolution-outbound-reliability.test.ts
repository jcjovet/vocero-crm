import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getTableName, type SQL, type Table } from "drizzle-orm";
import { PgDatabase, PgDialect } from "drizzle-orm/pg-core";
import * as schema from "@/lib/db/schema";
import { encryptSecret } from "@/lib/crypto";

/**
 * 076 (Fase 4.1) — Suite exhaustiva de confiabilidad saliente, idempotencia,
 * resultados inciertos, protección IA/humano y seguridad multimedia/storage.
 */

const h = vi.hoisted(() => ({
  publishedEvents: [] as Array<{ organizationId: string; event: { type: string; data: unknown } }>,
  metaCreds: new Map<string, Record<string, unknown>>(),
  evoCreds: new Map<string, Record<string, unknown>>(),
  contacts: new Map<string, Record<string, unknown>>(),
  conversations: new Map<string, Record<string, unknown>>(),
  messages: new Map<string, Record<string, unknown>>(),
  mediaAssets: new Map<string, Record<string, unknown>>(),
  reactions: new Map<string, Record<string, unknown>>(),
  attempts: new Map<string, Record<string, unknown>>(),
  storedFiles: new Map<string, Buffer>(),
  failBeforeAttemptCommit: false,
  failOnMarkAccepted: false,
  failNextMessageInsert: false,
  activeBotOrgId: "org_evo" as string | null,
  capturedOnConflictConfigs: [] as Array<{ tableName: string | undefined; config: unknown }>,
  capturedConversationSets: [] as Array<Record<string, unknown>>,
}));

const dbMock = vi.hoisted(() => {
  function extractStrings(
    node: unknown,
    out: string[] = [],
    seen: WeakSet<object> = new WeakSet(),
    depth = 0
  ): string[] {
    if (!node || typeof node !== "object" || depth > 30) return out;
    if (seen.has(node)) return out;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) extractStrings(item, out, seen, depth + 1);
      return out;
    }
    const rec = node as Record<string, unknown>;
    if ("value" in rec) {
      if (typeof rec.value === "string") out.push(rec.value);
      else if (Array.isArray(rec.value)) {
        for (const v of rec.value) if (typeof v === "string") out.push(v);
      }
    }
    for (const [k, val] of Object.entries(rec)) {
      if (k === "table" || k === "column" || k === "encoder" || k === "decoder") continue;
      if (val && typeof val === "object") extractStrings(val, out, seen, depth + 1);
    }
    return out;
  }

  function tableNameOf(t: unknown): string | undefined {
    try {
      return t ? getTableName(t as Table) : undefined;
    } catch {
      return undefined;
    }
  }

  async function executeSelect(
    tableName: string | undefined,
    cond: unknown,
    cols?: Record<string, unknown>
  ): Promise<unknown[]> {
    const literals = extractStrings(cond);
    const query = cond ? new PgDialect().sqlToQuery(cond as SQL) : null;
    const sqlText = query?.sql ?? "";
    const params = query?.params ?? [];

    if (tableName === "organization") return [{ id: literals[0] ?? "org_evo" }];
    if (tableName === "meta_credentials") {
      return [...h.metaCreds.values()].filter((m) => literals.includes(String(m.organizationId)));
    }
    if (tableName === "evolution_credentials") {
      return [...h.evoCreds.values()].filter(
        (c) =>
          literals.includes(String(c.organizationId)) ||
          literals.includes(String(c.id)) ||
          literals.includes(String(c.instanceName))
      );
    }
    if (tableName === "contact") {
      return [...h.contacts.values()].filter(
        (c) =>
          literals.includes(String(c.id)) ||
          literals.includes(String(c.waIdentity)) ||
          (c.phone ? literals.includes(String(c.phone)) : false)
      );
    }
    if (tableName === "conversation") {
      const match = [...h.conversations.values()].filter(
        (cv) => literals.includes(String(cv.id)) || literals.includes(String(cv.contactId))
      );
      if (cols && "conversation" in cols && "contact" in cols && match[0]) {
        const cv = match[0];
        return [{ conversation: cv, contact: h.contacts.get(String(cv.contactId))! }];
      }
      return match;
    }
    if (tableName === "media_asset") {
      return [...h.mediaAssets.values()].filter((a) => literals.includes(String(a.id)));
    }
    if (tableName === "message") {
      const orgIdx = sqlText.match(/"message"\."organization_id" = \$(\d+)/)?.[1];
      const idEqIdx = sqlText.match(/"message"\."id" = \$(\d+)/)?.[1];
      const idNeIdx = sqlText.match(/"message"\."id" <> \$(\d+)/)?.[1];
      const convIdx = sqlText.match(/"message"\."conversation_id" = \$(\d+)/)?.[1];
      const waIdx = sqlText.match(/"message"\."wa_message_id" = \$(\d+)/)?.[1];
      const maIdx = sqlText.match(/"message"\."media_asset_id" = \$(\d+)/)?.[1];
      const dirIdx = sqlText.match(/"message"\."direction" = \$(\d+)/)?.[1];
      const match = [...h.messages.values()].filter((m) => {
        if (orgIdx && m.organizationId !== params[Number(orgIdx) - 1]) return false;
        if (idEqIdx && m.id !== params[Number(idEqIdx) - 1]) return false;
        if (idNeIdx && m.id === params[Number(idNeIdx) - 1]) return false;
        if (convIdx && m.conversationId !== params[Number(convIdx) - 1]) return false;
        if (waIdx && m.waMessageId !== params[Number(waIdx) - 1]) return false;
        if (maIdx && m.mediaAssetId !== params[Number(maIdx) - 1]) return false;
        if (dirIdx && m.direction !== params[Number(dirIdx) - 1]) return false;
        if (
          sqlText.includes('"message"."origin" in (') &&
          !literals.includes(String(m.origin))
        ) {
          return false;
        }
        return true;
      });
      if (cols && "message" in cols && match[0]) {
        const m = match[0];
        const cv = h.conversations.get(String(m.conversationId))!;
        const ct = h.contacts.get(String(cv.contactId))!;
        const media = m.mediaAssetId ? (h.mediaAssets.get(String(m.mediaAssetId)) ?? null) : null;
        return [{ message: m, conversation: cv, contact: ct, media, asset: media }];
      }
      return match;
    }
    if (tableName === "message_reaction") {
      return [...h.reactions.values()]
        .filter((r) => literals.includes(String(r.messageId)))
        .map((r) => ({ r, usuario: "Operador", contacto: "Cliente" }));
    }
    if (tableName === "whatsapp_outbound_attempts") {
      const orgIdx = sqlText.match(/"whatsapp_outbound_attempts"\."organization_id" = \$(\d+)/)?.[1];
      const idIdx = sqlText.match(/"whatsapp_outbound_attempts"\."id" = \$(\d+)/)?.[1];
      const convIdx = sqlText.match(/"whatsapp_outbound_attempts"\."conversation_id" = \$(\d+)/)?.[1];
      const idempIdx = sqlText.match(/"whatsapp_outbound_attempts"\."client_idempotency_key" = \$(\d+)/)?.[1];
      const hashIdx = sqlText.match(/"whatsapp_outbound_attempts"\."payload_hash" = \$(\d+)/)?.[1];
      const waIdx = sqlText.match(/"whatsapp_outbound_attempts"\."wa_message_id" = \$(\d+)/)?.[1];
      const genIdx = sqlText.match(/"whatsapp_outbound_attempts"\."evolution_generation_id" = \$(\d+)/)?.[1];
      const statusIdx = sqlText.match(/"whatsapp_outbound_attempts"\."status" = \$(\d+)/)?.[1];
      const statusInMatch = sqlText.includes('"whatsapp_outbound_attempts"."status" in (');

      return [...h.attempts.values()].filter((a) => {
        if (orgIdx && a.organizationId !== params[Number(orgIdx) - 1]) return false;
        if (idIdx && a.id !== params[Number(idIdx) - 1]) return false;
        if (convIdx && a.conversationId !== params[Number(convIdx) - 1]) return false;
        if (idempIdx && a.clientIdempotencyKey !== params[Number(idempIdx) - 1]) return false;
        if (hashIdx && a.payloadHash !== params[Number(hashIdx) - 1]) return false;
        if (waIdx && a.waMessageId !== params[Number(waIdx) - 1]) return false;
        if (genIdx && a.evolutionGenerationId !== params[Number(genIdx) - 1]) return false;
        if (statusIdx && a.status !== params[Number(statusIdx) - 1]) return false;
        if (statusInMatch && !literals.includes(String(a.status))) return false;
        if (
          sqlText.includes('"whatsapp_outbound_attempts"."resolved_at" is null') &&
          a.resolvedAt !== null
        ) {
          return false;
        }
        return true;
      });
    }
    return [];
  }

  function makeSelectBuilder(tableName?: string, cols?: Record<string, unknown>) {
    let whereCond: unknown = null;
    const chain = {
      from: (t: unknown) => makeSelectBuilder(tableNameOf(t), cols),
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: (cond: unknown) => {
        whereCond = cond;
        return chain;
      },
      orderBy: () => chain,
      for: () => chain,
      limit: async () => executeSelect(tableName, whereCond, cols),
      then: (resolve: (rows: unknown[]) => unknown) =>
        executeSelect(tableName, whereCond, cols).then(resolve),
    };
    return chain;
  }

  function makeExecutor() {
    return {
      execute: async () => [],
      select: (cols?: Record<string, unknown>) => ({
        from: (t: unknown) => makeSelectBuilder(tableNameOf(t), cols),
      }),
      insert: (table: unknown) => ({
        values: (val: Record<string, unknown>) => {
          const tableName = tableNameOf(table);
          let ignoreConflict = false;
          let upsertReaction = false;
          const run = async () => {
            if (tableName === "whatsapp_outbound_attempts") {
              if (h.failBeforeAttemptCommit) {
                h.failBeforeAttemptCommit = false;
                throw new Error("DB unreachable before commit");
              }
              const row: Record<string, unknown> = {
                ...val,
                mediaAssetId: val.mediaAssetId ?? null,
                messageId: val.messageId ?? null,
                waMessageId: val.waMessageId ?? null,
                dispatchId: val.dispatchId ?? null,
                errorCode: val.errorCode ?? null,
                errorMessage: val.errorMessage ?? null,
                httpStatus: val.httpStatus ?? null,
                createdAt: new Date(),
                updatedAt: new Date(),
                resolvedAt: val.resolvedAt ?? null,
              };
              const dup = row.clientIdempotencyKey
                ? [...h.attempts.values()].find(
                    (a) =>
                      a.organizationId === row.organizationId &&
                      a.conversationId === row.conversationId &&
                      a.clientIdempotencyKey === row.clientIdempotencyKey
                  )
                : undefined;
              if (dup) return ignoreConflict ? [] : [];
              h.attempts.set(String(row.id), row);
              return [row];
            }
            if (tableName === "message") {
              if (h.failNextMessageInsert) {
                h.failNextMessageInsert = false;
                throw new Error("DB error inserting message");
              }
              const row: Record<string, unknown> = {
                ...val,
                editedAt: null,
                originalText: null,
                waTimestamp: val.waTimestamp ?? null,
                createdAt: new Date(),
              };
              const dup = row.waMessageId
                ? [...h.messages.values()].find((m) => m.waMessageId === row.waMessageId)
                : undefined;
              if (dup) {
                if (ignoreConflict) return [];
                throw Object.assign(new Error("duplicate wa_message_id"), { code: "23505" });
              }
              h.messages.set(String(row.id), row);
              return [row];
            }
            if (tableName === "media_asset") {
              const row: Record<string, unknown> = {
                ...val,
                createdAt: new Date(),
                updatedAt: new Date(),
              };
              h.mediaAssets.set(String(row.id), row);
              return [row];
            }
            if (tableName === "contact") {
              const row: Record<string, unknown> = {
                ...val,
                nameSource: "perfil",
                createdAt: new Date(),
                updatedAt: new Date(),
              };
              const dup = [...h.contacts.values()].find(
                (c) =>
                  c.organizationId === row.organizationId &&
                  c.channel === row.channel &&
                  c.waIdentity === row.waIdentity
              );
              if (dup) return ignoreConflict ? [] : [dup];
              h.contacts.set(String(row.id), row);
              return [row];
            }
            if (tableName === "conversation") {
              const row: Record<string, unknown> = {
                ...val,
                aiEnabled: true,
                handoffAt: null,
                handoffReason: null,
                isTest: false,
                unreadCount: 0,
                createdAt: new Date(),
                updatedAt: new Date(),
              };
              const dup = [...h.conversations.values()].find(
                (cv) => cv.organizationId === row.organizationId && cv.contactId === row.contactId && !cv.isTest
              );
              if (dup) return ignoreConflict ? [] : [];
              h.conversations.set(String(row.id), row);
              return [row];
            }
            if (tableName === "message_reaction" && upsertReaction) {
              const key = `${val.messageId}:${val.actor}`;
              const row = { ...val, createdAt: new Date(), updatedAt: new Date() };
              h.reactions.set(key, row);
              return [row];
            }
            return [];
          };
          const chain = {
            onConflictDoNothing: (config?: unknown) => {
              ignoreConflict = true;
              h.capturedOnConflictConfigs.push({ tableName, config });
              return chain;
            },
            onConflictDoUpdate: () => {
              upsertReaction = true;
              return chain;
            },
            returning: () => run(),
            then: (resolve: (r: unknown[]) => unknown, reject?: (e: unknown) => unknown) =>
              run().then(resolve, reject),
          };
          return chain;
        },
      }),
      update: (table: unknown) => ({
        set: (patch: Record<string, unknown>) => {
          const tableName = tableNameOf(table);
          let whereCond: unknown = null;
          const runUpdate = async (): Promise<unknown[]> => {
            const literals = extractStrings(whereCond);
            const query = whereCond ? new PgDialect().sqlToQuery(whereCond as SQL) : null;
            const sqlText = query?.sql ?? "";
            const params = query?.params ?? [];

            if (tableName === "whatsapp_outbound_attempts") {
              if (h.failOnMarkAccepted && patch.status === "accepted") {
                h.failOnMarkAccepted = false;
                throw new Error("DB unavailable on markAttemptAccepted");
              }
              const idIdx = sqlText.match(/"whatsapp_outbound_attempts"\."id" = \$(\d+)/)?.[1];
              const statusIdx = sqlText.match(/"whatsapp_outbound_attempts"\."status" = \$(\d+)/)?.[1];
              const statusInMatch = sqlText.includes('"whatsapp_outbound_attempts"."status" in (');
              const row = [...h.attempts.values()].find((a) => {
                if (idIdx && a.id !== params[Number(idIdx) - 1]) return false;
                if (statusIdx && a.status !== params[Number(statusIdx) - 1]) return false;
                if (statusInMatch && !literals.includes(String(a.status))) return false;
                return idIdx ? true : literals.includes(String(a.id));
              });
              if (!row) return [];
              Object.assign(row, patch);
              return [row];
            }
            if (tableName === "conversation") {
              h.capturedConversationSets.push(patch);
              const row = [...h.conversations.values()].find((c) => literals.includes(String(c.id)));
              if (!row) return [];
              if (
                patch.handoffReason === "manual_reply" &&
                (row.handoffAt !== null || !row.aiEnabled)
              ) {
                return [];
              }
              if (literals.includes("manual_reply") && row.handoffReason !== "manual_reply") {
                return [];
              }
              if (typeof patch.handoffReason === "object" && patch.handoffReason !== null) {
                // CASE WHEN de updateConversation({ aiEnabled: false })
                if (!row.handoffAt) row.handoffAt = new Date();
                if (!row.handoffReason || row.handoffReason === "manual_reply") {
                  row.handoffReason = "cliente";
                }
                row.aiEnabled = false;
                row.updatedAt = patch.updatedAt ?? new Date();
                return [row];
              }
              Object.assign(row, patch);
              return [row];
            }
            if (tableName === "message") {
              const row = [...h.messages.values()].find((m) => literals.includes(String(m.id)));
              if (row) Object.assign(row, patch);
              return row ? [row] : [];
            }
            if (tableName === "media_asset") {
              const row = [...h.mediaAssets.values()].find((a) => literals.includes(String(a.id)));
              if (row) Object.assign(row, patch);
              return row ? [row] : [];
            }
            return [];
          };
          const chain = {
            where: (cond: unknown) => {
              whereCond = cond;
              return chain;
            },
            returning: () => runUpdate(),
            then: (resolve: (r: unknown[]) => unknown, reject?: (e: unknown) => unknown) =>
              runUpdate().then(resolve, reject),
          };
          return chain;
        },
      }),
    };
  }

  return {
    getDb: () => {
      const exec = makeExecutor();
      return {
        ...exec,
        transaction: async <T>(fn: (tx: ReturnType<typeof makeExecutor>) => Promise<T>) =>
          fn(makeExecutor()),
      };
    },
  };
});

vi.mock("@/lib/db", async (orig) => {
  const real = await orig<typeof import("@/lib/db")>();
  return { ...real, getDb: dbMock.getDb };
});
vi.mock("@/lib/storage/medios", async (orig) => {
  const real = await orig<typeof import("@/lib/storage/medios")>();
  return {
    ...real,
    guardarMedia: async (orgId: string, assetId: string, data: Buffer | Uint8Array) => {
      const key = `${orgId}/${assetId}`;
      h.storedFiles.set(key, Buffer.from(data));
      return key;
    },
    leerMedia: async (orgId: string, assetId: string) => {
      const buf = h.storedFiles.get(`${orgId}/${assetId}`);
      if (!buf) throw new Error("ENOENT");
      return buf;
    },
  };
});
vi.mock("@/server/events/bus", () => ({
  publish: (organizationId: string, event: { type: string; data: unknown }) => {
    h.publishedEvents.push({ organizationId, event });
  },
}));
vi.mock("@/server/inbox/lead-activity", () => ({ onLeadActivity: async () => {} }));
vi.mock("@/server/dispatch/outbox", () => ({
  despachoDe: async () => null,
  despachoSuperado: async () => false,
}));
vi.mock("@/server/bot/auth", () => ({
  requireBotKey: () => null,
  resolveInstanceOrg: async () => h.activeBotOrgId,
}));

import { buildEvolutionInstanceName } from "@/server/evolution/instances";
import { evolutionRequest } from "@/server/evolution/client";
import { processEvolutionWebhookPayload } from "@/server/evolution/ingest";
import { evolutionScopedMessageId } from "@/server/evolution/normalizer";
import {
  ENVIO_INCIERTO_AVISO,
  recoverAcceptedEvolutionAttempt,
  SendError,
  sendMediaMessage,
  sendStructured,
  sendText,
} from "@/server/inbox/send";
import {
  assertValidAttemptTransition,
  canTransitionAttemptStatus,
  setProcessBootAtForTests,
} from "@/server/inbox/outbound-attempts";
import { sendErrorResponse } from "@/server/http/send-error";
import { updateConversation } from "@/server/inbox/queries";
import { reaccionar } from "@/server/inbox/reacciones";
import { ensureAssetAvailable } from "@/server/whatsapp/media";
import { POST as botMessagesPost } from "@/app/api/bot/messages/route";
import { POST as botTypingPost } from "@/app/api/bot/typing/route";
import { GET as botMediaGet } from "@/app/api/bot/media/[mediaId]/route";
import { crearPostMensajes } from "@/server/http/conversation-messages";
import { z } from "zod";

const ENV_ORIG = { ...process.env };

function seedEvo(orgId: string, instanceId = `uuid_${orgId}`, credId = `ecred_${orgId}`) {
  const tok = encryptSecret(`tok_${orgId}`);
  const sec = encryptSecret(`sec_${orgId}`);
  h.evoCreds.set(orgId, {
    id: credId,
    organizationId: orgId,
    instanceName: buildEvolutionInstanceName(orgId),
    instanceId,
    phoneNumber: "525500000001",
    profileName: "Tienda",
    ownerJid: "525500000001@s.whatsapp.net",
    tokenCipher: tok.cipher,
    tokenIv: tok.iv,
    tokenTag: tok.tag,
    webhookSecretCipher: sec.cipher,
    webhookSecretIv: sec.iv,
    webhookSecretTag: sec.tag,
    status: "connected",
    createdAt: new Date("2026-11-30T08:00:00Z"),
    updatedAt: new Date("2026-11-30T08:00:00Z"),
  });
}

function seedConv(orgId: string, convId: string, contactId = `ct_${convId}`, aiEnabled = true) {
  h.contacts.set(contactId, {
    id: contactId,
    organizationId: orgId,
    channel: "whatsapp",
    waIdentity: "525511112222",
    phone: "525511112222",
    waUserId: null,
    name: "Cliente",
    nameSource: "perfil",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  h.conversations.set(convId, {
    id: convId,
    organizationId: orgId,
    contactId,
    channel: "whatsapp",
    channelThreadRef: null,
    aiEnabled,
    handoffAt: null,
    handoffReason: null,
    isTest: false,
    unreadCount: 0,
    lastInboundAt: new Date(),
    lastMessageAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

beforeAll(() => {
  process.env.APP_BASE_URL = "https://crm.ejemplo.test";
  process.env.DATABASE_URL = "postgresql://t:t@localhost:5432/t";
  process.env.BETTER_AUTH_SECRET = "secret-test-suficiente-123456";
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 33).toString("base64");
  process.env.META_WEBHOOK_VERIFY_TOKEN = "meta-verify-secret";
  process.env.EVOLUTION = "on";
  process.env.EVOLUTION_API_URL = "https://evo.ejemplo.test";
  process.env.EVOLUTION_API_KEY = "EVO_GLOBAL_KEY_TEST";
  process.env.EVOLUTION_WEBHOOK_TOKEN = "evo-webhook-secret";
});

beforeEach(() => {
  process.env.EVOLUTION = "on";
  process.env.EVOLUTION_AI_ENABLED = "off";
  setProcessBootAtForTests(new Date(Date.now() - 60_000));
  h.publishedEvents.length = 0;
  h.metaCreds.clear();
  h.evoCreds.clear();
  h.contacts.clear();
  h.conversations.clear();
  h.messages.clear();
  h.mediaAssets.clear();
  h.reactions.clear();
  h.attempts.clear();
  h.storedFiles.clear();
  h.failBeforeAttemptCommit = false;
  h.failOnMarkAccepted = false;
  h.failNextMessageInsert = false;
  h.activeBotOrgId = "org_evo";
  h.capturedOnConflictConfigs.length = 0;
  h.capturedConversationSets.length = 0;
  vi.restoreAllMocks();
});

afterEach(() => {
  process.env = { ...ENV_ORIG };
  process.env.APP_BASE_URL = "https://crm.ejemplo.test";
  process.env.DATABASE_URL = "postgresql://t:t@localhost:5432/t";
  process.env.BETTER_AUTH_SECRET = "secret-test-suficiente-123456";
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 33).toString("base64");
  process.env.META_WEBHOOK_VERIFY_TOKEN = "meta-verify-secret";
  process.env.EVOLUTION = "on";
  process.env.EVOLUTION_API_URL = "https://evo.ejemplo.test";
  process.env.EVOLUTION_API_KEY = "EVO_GLOBAL_KEY_TEST";
});

describe("A. Fase 4.1 — Idempotencia y máquina de estados", () => {
  it("impide transiciones regresivas hacia estados de envío", () => {
    expect(canTransitionAttemptStatus("pending_send", "sending")).toBe(true);
    expect(canTransitionAttemptStatus("persisted", "pending_send")).toBe(false);
    expect(canTransitionAttemptStatus("uncertain", "sending")).toBe(false);
    expect(() => assertValidAttemptTransition("accepted", "pending_send")).toThrow();
  });

  it("misma Idempotency-Key + mismo contenido no repite HTTP; distinto contenido da 409 conflicto; orgs distintas no colisionan", async () => {
    seedEvo("org_a");
    seedEvo("org_b");
    seedConv("org_a", "cv_a");
    seedConv("org_b", "cv_b");

    const fetchMock = vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify({ key: { id: `K_${fetchMock.mock.calls.length}` } }), {
        status: 201,
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const first = await sendText({
      organizationId: "org_a",
      conversationId: "cv_a",
      text: "Hola idempotente",
      idempotencyKey: "req-1",
      idempotencyContext: "ui:usr_1",
    });
    const replay = await sendText({
      organizationId: "org_a",
      conversationId: "cv_a",
      text: "Hola idempotente",
      idempotencyKey: "req-1",
      idempotencyContext: "ui:usr_1",
    });
    expect(replay.messageId).toBe(first.messageId);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Misma clave con contenido diferente -> 409 idempotency_conflict
    const conflictErr = await sendText({
      organizationId: "org_a",
      conversationId: "cv_a",
      text: "Contenido distinto",
      idempotencyKey: "req-1",
      idempotencyContext: "ui:usr_1",
    }).catch((e) => e);
    expect(conflictErr).toBeInstanceOf(SendError);
    expect(conflictErr.code).toBe("idempotency_conflict");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Mismo valor de clave en otra org sí ejecuta
    const otherOrg = await sendText({
      organizationId: "org_b",
      conversationId: "cv_b",
      text: "Hola idempotente",
      idempotencyKey: "req-1",
      idempotencyContext: "ui:usr_1",
    });
    expect(otherOrg.messageId).not.toBe(first.messageId);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("permite dos mensajes legítimos idénticos sin clave tras éxito, pero bloquea si hubo intento incierto", async () => {
    seedEvo("org_a");
    seedConv("org_a", "cv_dup");

    const fetchOk = vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify({ key: { id: `OK_${fetchOk.mock.calls.length}` } }), { status: 201 })
    );
    vi.stubGlobal("fetch", fetchOk);

    const m1 = await sendText({ organizationId: "org_a", conversationId: "cv_dup", text: "Gracias" });
    const m2 = await sendText({ organizationId: "org_a", conversationId: "cv_dup", text: "Gracias" });
    expect(m1.messageId).not.toBe(m2.messageId);
    expect(fetchOk).toHaveBeenCalledTimes(2);

    // Ahora un envío distinto cae en timeout -> queda incierto -> repetirlo sin clave se bloquea
    const failFetch = vi.fn().mockRejectedValueOnce(new Error("ECONNRESET"));
    vi.stubGlobal("fetch", failFetch);
    await expect(
      sendText({ organizationId: "org_a", conversationId: "cv_dup", text: "Cotización urgente" })
    ).rejects.toMatchObject({ code: "uncertain_outcome", uncertain: true });

    await expect(
      sendText({ organizationId: "org_a", conversationId: "cv_dup", text: "Cotización urgente" })
    ).rejects.toMatchObject({ code: "uncertain_outcome", retryable: false });
    expect(failFetch).toHaveBeenCalledTimes(1);
  });

  it("solicitudes simultáneas con Idempotency-Key resuelven un solo HTTP y HTTP v1 vs UI aíslan contextos", async () => {
    seedEvo("org_a");
    seedConv("org_a", "cv_conc");

    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 15));
        return new Response(JSON.stringify({ key: { id: `CONC_${calls}` } }), { status: 201 });
      })
    );

    const p1 = sendText({
      organizationId: "org_a",
      conversationId: "cv_conc",
      text: "Simultáneo",
      idempotencyKey: "k-conc",
      idempotencyContext: "ui:u1",
    });
    const p2 = sendText({
      organizationId: "org_a",
      conversationId: "cv_conc",
      text: "Simultáneo",
      idempotencyKey: "k-conc",
      idempotencyContext: "ui:u1",
    });
    const settled = await Promise.allSettled([p1, p2]);
    expect(calls).toBe(1);
    const fulfilled = settled.filter((s) => s.status === "fulfilled");
    expect(fulfilled).toHaveLength(1);
    const rejected = settled.find((s) => s.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: "attempt_in_progress", retryable: false });

    // API v1 vs UI handler con el mismo header Idempotency-Key usan contextos aislados
    const postUi = crearPostMensajes("ui");
    const postV1 = crearPostMensajes("v1");
    const makeReq = () =>
      new Request("https://crm.ejemplo.test/api/conversations/cv_conc/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "shared-k" },
        body: JSON.stringify({ text: "Desde handler" }),
      });
    const rUi = await postUi(
      { userId: "usr_1", organizationId: "org_a", role: "owner" },
      makeReq(),
      { params: Promise.resolve({ id: "cv_conc" }) }
    );
    const rV1 = await postV1(
      { userId: "usr_1", organizationId: "org_a", role: "owner" },
      makeReq(),
      { params: Promise.resolve({ id: "cv_conc" }) }
    );
    expect(rUi.status).toBe(200);
    expect(rV1.status).toBe(200);
    expect(calls).toBe(3);
  });
});

describe("B. Fase 4.1 — Clasificación conservadora de resultados inciertos, fallos DB y reinicio", () => {
  it("clasifica 500/502/503/504, 429 ambiguo, HTTP 200 error:true, JSON malformado y sin key.id como uncertain_outcome (HTTP 409)", async () => {
    seedEvo("org_a");
    seedConv("org_a", "cv_unc");

    const cases: Array<{ label: string; res: Response }> = [
      { label: "500", res: new Response("err", { status: 500 }) },
      { label: "502", res: new Response("bad gw", { status: 502 }) },
      { label: "503", res: new Response("unavail", { status: 503 }) },
      { label: "504", res: new Response("gw timeout", { status: 504 }) },
      { label: "429", res: new Response("too many", { status: 429 }) },
      { label: "200-error-true", res: new Response(JSON.stringify({ error: true }), { status: 200 }) },
      { label: "200-no-key", res: new Response(JSON.stringify({ status: "OK" }), { status: 200 }) },
      { label: "bad-json", res: new Response("{invalid", { status: 200 }) },
    ];

    for (const c of cases) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(c.res));
      const err = await sendText({
        organizationId: "org_a",
        conversationId: "cv_unc",
        text: `Caso ${c.label}`,
      }).catch((e) => e);
      expect(err, c.label).toBeInstanceOf(SendError);
      expect(err.code, c.label).toBe("uncertain_outcome");
      expect(err.uncertain, c.label).toBe(true);
      expect(err.retryable, c.label).toBe(false);
      expect(err.attemptId, c.label).toBeTruthy();

      const httpRes = sendErrorResponse(err);
      expect(httpRes.status).toBe(409);
      const json = await httpRes.json();
      expect(json.error).toMatchObject({
        code: "uncertain_outcome",
        message: ENVIO_INCIERTO_AVISO,
        uncertain: true,
        retryable: false,
      });
    }
  });

  it("no llama a Evolution si falla PostgreSQL antes del envío y recupera localmente si falló tras aceptar", async () => {
    seedEvo("org_a");
    seedConv("org_a", "cv_pg");

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ key: { id: "ACC_LOCAL_1" } }), { status: 201 })
    );
    vi.stubGlobal("fetch", fetchMock);

    // 1. Fallo pre-commit -> 0 llamadas HTTP
    h.failBeforeAttemptCommit = true;
    await expect(
      sendText({ organizationId: "org_a", conversationId: "cv_pg", text: "Pre fail" })
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. HTTP acepta -> markAttemptAccepted guarda `accepted`, luego falla INSERT en `message`
    h.failNextMessageInsert = true;
    const postErr = await sendText({
      organizationId: "org_a",
      conversationId: "cv_pg",
      text: "Aceptado luego falla msg",
      idempotencyKey: "rec-local-1",
      idempotencyContext: "ui:u1",
    }).catch((e) => e);
    expect(postErr).toBeInstanceOf(SendError);
    expect(postErr.attemptId).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Reintento con misma Idempotency-Key o recuperación directa completa localmente SIN otro HTTP
    const recovered = await recoverAcceptedEvolutionAttempt("org_a", postErr.attemptId, {
      text: "Aceptado luego falla msg",
    });
    expect(recovered.messageId).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 3. Reinicio simulado sobre intento `sending` abandonado -> bloquea como `uncertain` sin reenviar
    h.attempts.set("woa_abandoned", {
      id: "woa_abandoned",
      organizationId: "org_a",
      conversationId: "cv_pg",
      providerKind: "evolution",
      evolutionCredentialId: "ecred_org_a",
      evolutionGenerationId: "ecred_org_a",
      evolutionInstanceId: "uuid_org_a",
      clientIdempotencyKey: "ui:u1:abandoned-key",
      origin: "operator",
      operationKind: "text",
      payloadHash: createHash("sha256")
        .update(
          JSON.stringify({
            organizationId: "org_a",
            conversationId: "cv_pg",
            recipient: "525511112222",
            operationKind: "text",
            origin: "operator",
            text: "Abandonado en vuelo",
            replyToWaMessageId: null,
            mediaBytesDigest: null,
            mimeType: null,
            fileName: null,
            caption: null,
            voice: false,
            sticker: false,
            location: null,
            contacts: null,
          })
        )
        .digest("hex"),
      mediaAssetId: null,
      messageId: null,
      waMessageId: null,
      dispatchId: null,
      status: "sending",
      errorCode: null,
      errorMessage: null,
      httpStatus: null,
      createdAt: new Date(Date.now() - 5_000),
      updatedAt: new Date(Date.now() - 5_000),
      resolvedAt: null,
    });
    setProcessBootAtForTests(new Date());
    await expect(
      sendText({
        organizationId: "org_a",
        conversationId: "cv_pg",
        text: "Abandonado en vuelo",
        idempotencyKey: "abandoned-key",
        idempotencyContext: "ui:u1",
      })
    ).rejects.toMatchObject({ code: "uncertain_outcome", retryable: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("C. Fase 4.1 — IA centralizada y protección estricta de pausas humanas", () => {
  it("preserva pausa humana previa o concurrente y jamás reactiva aiEnabled:true indebidamente", async () => {
    process.env.EVOLUTION_AI_ENABLED = "on";
    seedEvo("org_evo");
    seedConv("org_evo", "cv_hp");

    // 1. Operador ya deshabilitó IA antes de la carrera del eco fromMe
    await updateConversation("org_evo", "cv_hp", { aiEnabled: false });
    const conv = h.conversations.get("cv_hp")!;
    expect(conv.aiEnabled).toBe(false);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => {
        await processEvolutionWebhookPayload({
          event: "messages.upsert",
          instance: buildEvolutionInstanceName("org_evo"),
          instanceId: "uuid_org_evo",
          data: {
            key: { id: "RACE_HUMAN_1", remoteJid: "525511112222@s.whatsapp.net", fromMe: true },
            message: { conversation: "Eco IA con pausa previa" },
          },
        });
        return new Response(JSON.stringify({ key: { id: "RACE_HUMAN_1" } }), { status: 201 });
      })
    );

    await expect(sendText({
      organizationId: "org_evo",
      conversationId: "cv_hp",
      text: "Eco IA con pausa previa",
      aiGenerated: true,
    })).rejects.toMatchObject({code:"evolution_ai_disabled"});
    expect(conv.aiEnabled).toBe(false);
    expect(conv.handoffReason).toBe("cliente");

    // 2. Otro mensaje manual real desde teléfono > 120s antes mantiene la pausa (sin ventana 60s)
    seedConv("org_evo", "cv_old_manual");
    const conv2 = h.conversations.get("cv_old_manual")!;
    const oldTime = new Date(Date.now() - 300_000);
    h.messages.set("msg_human_old", {
      id: "msg_human_old",
      organizationId: "org_evo",
      conversationId: "cv_old_manual",
      waMessageId: evolutionScopedMessageId("org_evo", "HUMAN_OLD"),
      direction: "out",
      type: "text",
      text: "Atiendo yo",
      status: "sent",
      aiGenerated: false,
      origin: "manual",
      createdAt: oldTime,
    });
    conv2.aiEnabled = false;
    conv2.handoffAt = oldTime;
    conv2.handoffReason = "manual_reply";

    await expect(sendText({
      organizationId: "org_evo",
      conversationId: "cv_old_manual",
      text: "Eco IA con pausa previa",
      aiGenerated: true,
    })).rejects.toMatchObject({code:"evolution_ai_disabled"});
    expect(conv2.aiEnabled).toBe(false);
    expect(conv2.handoffReason).toBe("manual_reply");
  });

  it("bloquea /api/bot/messages, /api/bot/typing, sendMediaMessage(ai) y sendStructured(ai) cuando EVOLUTION_AI_ENABLED=off", async () => {
    process.env.EVOLUTION_AI_ENABLED = "off";
    seedEvo("org_evo");
    seedConv("org_evo", "cv_ai_block");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const botRes = await botMessagesPost(
      new Request("https://crm.ejemplo.test/api/bot/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: "cv_ai_block", text: "Hola bot" }),
      })
    );
    expect(botRes.status).toBe(409);

    const typRes = await botTypingPost(
      new Request("https://crm.ejemplo.test/api/bot/typing", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: "cv_ai_block" }),
      })
    );
    expect(await typRes.json()).toEqual({ ok: false, reason: "evolution_ai_disabled" });

    await expect(
      sendMediaMessage({
        organizationId: "org_evo",
        conversationId: "cv_ai_block",
        file: {
          data: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("JPG")]),
          mimeType: "image/jpeg",
        },
        aiGenerated: true,
      })
    ).rejects.toMatchObject({ code: "evolution_ai_disabled" });

    await expect(
      sendStructured({
        organizationId: "org_evo",
        conversationId: "cv_ai_block",
        kind: "location",
        location: { latitude: 19.4, longitude: -99.1 },
        aiGenerated: true,
      })
    ).rejects.toMatchObject({ code: "evolution_ai_disabled" });

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("D. Fase 4.1 — Streaming acotado, magic bytes, generación multimedia y symlinks", () => {
  it("corta respuestas HTTP excesivas en streaming, Content-Length falso/ausente y timeouts mid-stream", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(null, {
          status: 200,
          headers: { "content-length": String(5 * 1024 * 1024) },
        })
      )
    );
    await expect(
      evolutionRequest("/instance/fetchInstances", {
        method: "GET",
        schema: z.unknown(),
        maxResponseBytes: 4096,
      })
    ).rejects.toMatchObject({ code: "response_too_large", status: 413 });

    // Stream real excede maxResponseBytes sin Content-Length
    const bigStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(3000));
        controller.enqueue(new Uint8Array(3000));
        controller.close();
      },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(bigStream, { status: 200 })));
    await expect(
      evolutionRequest("/instance/fetchInstances", {
        method: "GET",
        schema: z.unknown(),
        maxResponseBytes: 4096,
      })
    ).rejects.toMatchObject({ code: "response_too_large" });

    // Timeout durante lectura del stream
    const slowStream = new ReadableStream<Uint8Array>({
      start() {
        // Nunca emite ni cierra antes del timeout
      },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(slowStream, { status: 200 })));
    await expect(
      evolutionRequest("/instance/fetchInstances", {
        method: "GET",
        schema: z.unknown(),
        timeoutMs: 30,
      })
    ).rejects.toMatchObject({ code: "timeout" });
  });

  it("rechaza adjuntos heredados sin generación, instancias reemplazadas, MIME falsificado y Base64 inválido; agrega cabeceras en /api/bot/media", async () => {
    seedEvo("org_evo", "uuid_v2", "ecred_v2");

    h.messages.set("m_legacy", {
      id: "m_legacy",
      organizationId: "org_evo",
      conversationId: "cv_m",
      waMessageId: "evo:org_evo:LEG_1",
      direction: "in",
      type: "image",
      mediaAssetId: "ma_legacy",
      createdAt: new Date(),
    });
    h.mediaAssets.set("ma_legacy", {
      id: "ma_legacy",
      organizationId: "org_evo",
      kind: "image",
      waMediaId: "evo:LEG_1",
      mimeType: "image/jpeg",
      payload: { evolutionKey: { id: "LEG_1" } }, // Sin evolutionAuth
      fetchStatus: "pending",
      fetchError: null,
    });

    h.messages.set("m_oldgen", {
      id: "m_oldgen",
      organizationId: "org_evo",
      conversationId: "cv_m",
      waMessageId: "evo:org_evo:OLD_1",
      direction: "in",
      type: "image",
      mediaAssetId: "ma_oldgen",
      createdAt: new Date(),
    });
    h.mediaAssets.set("ma_oldgen", {
      id: "ma_oldgen",
      organizationId: "org_evo",
      kind: "image",
      waMediaId: "evo:OLD_1",
      mimeType: "image/jpeg",
      payload: {
        evolutionKey: { id: "OLD_1" },
        evolutionAuth: {
          credentialId: "ecred_v1",
          generationId: "ecred_v1",
          instanceId: "uuid_v1",
          instanceName: buildEvolutionInstanceName("org_evo"),
        },
      },
      fetchStatus: "pending",
      fetchError: null,
    });

    const spy = vi.fn();
    vi.stubGlobal("fetch", spy);
    expect(await ensureAssetAvailable("org_evo", "ma_legacy")).toBeNull();
    expect(await ensureAssetAvailable("org_evo", "ma_oldgen")).toBeNull();
    expect(spy).not.toHaveBeenCalled();

    // Base64 inválido y MIME falsificado (HTML dentro de JPEG)
    seedConv("org_evo", "cv_spoof");
    await expect(
      sendMediaMessage({
        organizationId: "org_evo",
        conversationId: "cv_spoof",
        file: { data: Buffer.from("<html><script>1</script></html>"), mimeType: "image/jpeg" },
      })
    ).rejects.toBeInstanceOf(SendError);

    // /api/bot/media/[mediaId] incluye nosniff y CSP sandbox
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("OK")]);
    h.mediaAssets.set("ma_bot", {
      id: "ma_bot",
      organizationId: "org_evo",
      kind: "image",
      waMediaId: "evo:BOT_1",
      mimeType: "image/png",
      fileName: "a.png",
      fileSize: png.byteLength,
      storagePath: "org_evo/ma_bot",
      fetchStatus: "available",
      fetchError: null,
    });
    h.storedFiles.set("org_evo/ma_bot", png);
    const botRes = await botMediaGet(
      new Request("https://crm.ejemplo.test/api/bot/media/ma_bot"),
      { params: Promise.resolve({ mediaId: "ma_bot" }) }
    );
    expect(botRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(botRes.headers.get("content-security-policy")).toContain("sandbox");
  });

  it("medios.ts real bloquea segmentos peligrosos y symlinks dentro de MEDIA_DIR", async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "vocero-sec-medios-"));
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), "vocero-sec-out-"));
    vi.stubEnv("MEDIA_DIR", tmpRoot);
    vi.resetModules();

    const { guardarMedia, llaveDeMedia, leerMedia, rutaEnDisco } = await vi.importActual<
      typeof import("@/lib/storage/medios")
    >("@/lib/storage/medios");

    try {
      expect(() => llaveDeMedia(".", "asset")).toThrow();
      expect(() => llaveDeMedia("org", "..")).toThrow();
      expect(() => rutaEnDisco("org\\sub", "asset")).toThrow();

      const expectedDiskPath = path.resolve(tmpRoot, "org_clean", "asset_1");
      expect(path.resolve(rutaEnDisco("org_clean", "asset_1")).toLowerCase()).toBe(
        expectedDiskPath.toLowerCase()
      );

      writeFileSync(path.join(outsideDir, "secret.txt"), "topsecret");
      mkdirSync(path.join(tmpRoot, "org_sym"), { recursive: true });

      const symFilePath = path.join(tmpRoot, "org_sym", "asset_sym");
      let fileSymlinkCreated = false;
      try {
        symlinkSync(path.join(outsideDir, "secret.txt"), symFilePath, "file");
        fileSymlinkCreated = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (process.platform !== "win32" || code !== "EPERM") {
          throw err;
        }
      }

      if (fileSymlinkCreated) {
        await expect(leerMedia("org_sym", "asset_sym")).rejects.toThrow(/simbólico/i);
      }

      let junctionCreated = false;
      if (process.platform === "win32") {
        // Junction de directorio NTFS: valida enlaces simbólicos/reparse points cuando está permitido.
        try {
          symlinkSync(outsideDir, path.join(tmpRoot, "org_junc"), "junction");
          junctionCreated = true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "EPERM") {
            throw err;
          }
        }
      }

      if (junctionCreated) {
        await expect(leerMedia("org_junc", "secret.txt")).rejects.toThrow(/simbólico/i);
      }

      if (!fileSymlinkCreated && !junctionCreated) {
        // Caso explícito en Windows sin privilegio para crear symlinks/junctions (EPERM del SO):
        // verificamos con lstat/realpath reales del módulo que el rechazo sigue activo sin usar ENOENT.
        vi.resetModules();
        vi.doMock("node:fs/promises", async (orig) => {
          const actual = await orig<typeof import("node:fs/promises")>();
          return {
            ...actual,
            lstat: async (target: Parameters<typeof actual.lstat>[0]) => {
              if (String(target).endsWith(`${path.sep}asset_sym_mock`)) {
                return { isSymbolicLink: () => true } as Awaited<
                  ReturnType<typeof actual.lstat>
                >;
              }
              return actual.lstat(target);
            },
          };
        });
        try {
          const mockedMedios = await vi.importActual<typeof import("@/lib/storage/medios")>(
            "@/lib/storage/medios"
          );
          await expect(mockedMedios.leerMedia("org_sym", "asset_sym_mock")).rejects.toThrow(
            /simbólico/i
          );
        } finally {
          vi.doUnmock("node:fs/promises");
        }
      }

      await guardarMedia("org_clean", "asset_1", Buffer.from("ok"), "text/plain");
      expect(existsSync(expectedDiskPath)).toBe(true);
      expect(readFileSync(expectedDiskPath)).toEqual(Buffer.from("ok"));
      expect(await leerMedia("org_clean", "asset_1")).toEqual(Buffer.from("ok"));
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
      rmSync(tmpRoot, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe("E. Fase 4.1 — Regresión de reacciones y Meta", () => {
  it("reaccionar muta sin crear whatsapp_outbound_attempts y no persiste si Evolution falla", async () => {
    seedEvo("org_evo");
    seedConv("org_evo", "cv_rx");
    h.messages.set("msg_rx", {
      id: "msg_rx",
      organizationId: "org_evo",
      conversationId: "cv_rx",
      waMessageId: evolutionScopedMessageId("org_evo", "RX_KEY"),
      direction: "in",
      type: "text",
      text: "hola",
      status: "delivered",
      origin: "manual",
      createdAt: new Date(),
    });

    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("err", { status: 502 })));
    await expect(
      reaccionar({
        organizationId: "org_evo",
        conversationId: "cv_rx",
        messageId: "msg_rx",
        emoji: "👍",
        userId: "usr_1",
      })
    ).rejects.toBeDefined();
    expect(h.attempts.size).toBe(0);
    expect(h.reactions.size).toBe(0);
  });
});

describe("F. Fase 4.1.1 — Regresión SQL Drizzle (ON CONFLICT parcial, Date en SQL y concurrencia media)", () => {
  function compilePgDb() {
    const dialect = new PgDialect();
    return new PgDatabase(dialect, {} as never, undefined);
  }

  it("emite ON CONFLICT ... WHERE client_idempotency_key IS NOT NULL coincidente con woa_org_conv_idemp_uq", async () => {
    seedEvo("org_evo");
    seedConv("org_evo", "cv_sql_pg");

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ key: { id: "SQL_CONFLICT_1" } }), { status: 201 })
      )
    );

    await sendText({
      organizationId: "org_evo",
      conversationId: "cv_sql_pg",
      text: "Compilación parcial",
      idempotencyKey: "k-parcial-1",
      idempotencyContext: "ui:u1",
    });

    const woaConflict = h.capturedOnConflictConfigs.find(
      (c) => c.tableName === "whatsapp_outbound_attempts"
    )?.config as { target?: unknown; where?: SQL } | undefined;

    expect(woaConflict).toBeDefined();
    expect(woaConflict?.where).toBeDefined();

    const compiled = compilePgDb()
      .insert(schema.whatsappOutboundAttempt)
      .values({
        id: "woa_compile_1",
        organizationId: "org_evo",
        conversationId: "cv_sql_pg",
        providerKind: "evolution",
        evolutionCredentialId: "ecred_org_evo",
        evolutionGenerationId: "ecred_org_evo",
        evolutionInstanceId: "uuid_org_evo",
        clientIdempotencyKey: "ui:u1:k-parcial-1",
        origin: "operator",
        operationKind: "text",
        payloadHash: "hash_sql",
        status: "pending_send",
        resolvedAt: null,
      })
      .onConflictDoNothing(woaConflict as { target: typeof schema.whatsappOutboundAttempt.id[]; where: SQL })
      .toSQL();

    expect(compiled.sql).toContain(
      'on conflict ("organization_id","conversation_id","client_idempotency_key") where "whatsapp_outbound_attempts"."client_idempotency_key" is not null do nothing'
    );
  });

  it("serializa handoffAt con encoder PgTimestamp en updateConversation sin entregar Date crudo al driver SQL", async () => {
    seedEvo("org_evo");
    seedConv("org_evo", "cv_date_pg");

    await updateConversation("org_evo", "cv_date_pg", { aiEnabled: false });

    const lastPatch = h.capturedConversationSets[h.capturedConversationSets.length - 1];
    expect(lastPatch).toBeDefined();
    expect(lastPatch?.handoffAt).toBeDefined();
    expect(lastPatch?.handoffReason).toBeDefined();

    const compiled = compilePgDb()
      .update(schema.conversation)
      .set(lastPatch as Partial<typeof schema.conversation.$inferInsert>)
      .toSQL();

    expect(compiled.sql).toContain('COALESCE("conversation"."handoff_at"');
    expect(compiled.params.length).toBeGreaterThanOrEqual(2);
    for (const param of compiled.params) {
      expect(param).not.toBeInstanceOf(Date);
    }
    const timestampParams = compiled.params.filter((p) => typeof p === "string");
    expect(timestampParams.length).toBeGreaterThanOrEqual(2);
    expect(
      timestampParams.every((iso) => !Number.isNaN(Date.parse(iso)) && iso.endsWith("Z"))
    ).toBe(true);
  });

  it("deduplica descargas concurrentes in-flight en ensureAssetAvailable sin consumir reintentos extra", async () => {
    seedEvo("org_evo");
    seedConv("org_evo", "cv_dl_conc");
    h.messages.set("msg_dl_conc", {
      id: "msg_dl_conc",
      organizationId: "org_evo",
      conversationId: "cv_dl_conc",
      waMessageId: evolutionScopedMessageId("org_evo", "DL_CONC_1"),
      direction: "in",
      type: "image",
      mediaAssetId: "ma_dl_conc",
      createdAt: new Date(),
    });
    h.mediaAssets.set("ma_dl_conc", {
      id: "ma_dl_conc",
      organizationId: "org_evo",
      kind: "image",
      waMediaId: "evo:DL_CONC_1",
      mimeType: "image/jpeg",
      payload: {
        evolutionKey: { id: "DL_CONC_1", remoteJid: "525511112222@s.whatsapp.net", fromMe: false },
        evolutionAuth: {
          credentialId: "ecred_org_evo",
          generationId: "ecred_org_evo",
          instanceId: "uuid_org_evo",
          instanceName: buildEvolutionInstanceName("org_evo"),
        },
      },
      fetchStatus: "pending",
      fetchError: null,
    });

    const slow503 = vi.fn().mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return new Response(JSON.stringify({ message: "busy" }), { status: 503 });
    });
    vi.stubGlobal("fetch", slow503);

    const [r1, r2] = await Promise.all([
      ensureAssetAvailable("org_evo", "ma_dl_conc"),
      ensureAssetAvailable("org_evo", "ma_dl_conc", { forzar: true }),
    ]);

    expect(r1).toBeNull();
    expect(r2).toBeNull();
    expect(slow503).toHaveBeenCalledTimes(1);
    const assetAfter = h.mediaAssets.get("ma_dl_conc");
    expect(assetAfter?.fetchStatus).toBe("failed");
    expect(String(assetAfter?.fetchError)).toMatch(/^\[intento 1\/3\]/);
  });
});
