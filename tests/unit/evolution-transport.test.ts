import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getTableName, type SQL, type Table } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { encryptSecret } from "@/lib/crypto";

/**
 * 076 (Fase 4) — Pruebas unitarias completas de transporte saliente,
 * abstracción WhatsAppTransport, multimedia, correlación fromMe, agentes IA
 * y compatibilidad con Meta / Vocero.
 */

type MetaCredRow = {
  id: string;
  organizationId: string;
  wabaId: string;
  messagingAccountId: string | null;
  phoneNumberId: string;
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  status: "connected" | "reconnect_required";
  tokenCipher: string;
  tokenIv: string;
  tokenTag: string;
  createdAt: Date;
  updatedAt: Date;
};

type EvoCredRow = {
  id: string;
  organizationId: string;
  instanceName: string;
  instanceId: string | null;
  phoneNumber: string | null;
  profileName: string | null;
  ownerJid: string | null;
  tokenCipher: string;
  tokenIv: string;
  tokenTag: string;
  webhookSecretCipher: string;
  webhookSecretIv: string;
  webhookSecretTag: string;
  status: string;
  createdAt: Date;
  updatedAt: Date;
};

type ContactRow = {
  id: string;
  organizationId: string;
  channel: "whatsapp" | "instagram" | "messenger" | "tiktok";
  waIdentity: string;
  phone: string | null;
  waUserId: string | null;
  name: string;
  nameSource: "perfil" | "manual";
  notes: string | null;
  ficha: Record<string, unknown> | null;
  source: string | null;
  aiPaused: boolean;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type ConversationRow = {
  id: string;
  organizationId: string;
  contactId: string;
  channel: "whatsapp" | "instagram" | "messenger" | "tiktok";
  channelThreadRef: string | null;
  aiEnabled: boolean;
  handoffAt: Date | null;
  handoffReason: string | null;
  isTest: boolean;
  unreadCount: number;
  lastInboundAt: Date | null;
  lastMessageAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type MessageRow = {
  id: string;
  organizationId: string;
  conversationId: string;
  waMessageId: string | null;
  direction: "in" | "out";
  type: string;
  text: string | null;
  status: string;
  error: string | null;
  aiGenerated: boolean;
  origin: "ai" | "operator" | "manual" | "template";
  mediaAssetId: string | null;
  replyToWaMessageId: string | null;
  editedAt: Date | null;
  originalText: string | null;
  waTimestamp: Date | null;
  createdAt: Date;
};

type MediaAssetRow = {
  id: string;
  organizationId: string;
  kind: string;
  waMediaId: string | null;
  mimeType: string | null;
  fileName: string | null;
  fileSize: number | null;
  caption: string | null;
  payload: unknown;
  storagePath: string | null;
  fetchStatus: "available" | "pending" | "failed";
  fetchError: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type ReactionRow = {
  id: string;
  organizationId: string;
  conversationId: string;
  messageId: string;
  actor: "cliente" | "equipo";
  userId: string | null;
  emoji: string;
  createdAt: Date;
  updatedAt: Date;
};

type AttemptRow = {
  id: string;
  organizationId: string;
  conversationId: string;
  providerKind: "meta" | "evolution";
  evolutionCredentialId: string | null;
  evolutionGenerationId: string | null;
  evolutionInstanceId: string | null;
  clientIdempotencyKey: string | null;
  origin: "ai" | "operator" | "manual" | "template";
  operationKind:
    | "text"
    | "image"
    | "video"
    | "audio"
    | "document"
    | "sticker"
    | "location"
    | "contacts";
  payloadHash: string;
  mediaAssetId: string | null;
  messageId: string | null;
  waMessageId: string | null;
  dispatchId: string | null;
  status:
    | "pending_send"
    | "sending"
    | "accepted"
    | "persisted"
    | "failed_definitive"
    | "uncertain"
    | "reconciled_by_webhook";
  errorCode: string | null;
  errorMessage: string | null;
  httpStatus: number | null;
  createdAt: Date;
  updatedAt: Date;
  resolvedAt: Date | null;
};

const h = vi.hoisted(() => ({
  publishedEvents: [] as Array<{ organizationId: string; event: { type: string; data: unknown } }>,
  metaCreds: new Map<string, MetaCredRow>(),
  evoCreds: new Map<string, EvoCredRow>(),
  contacts: new Map<string, ContactRow>(),
  conversations: new Map<string, ConversationRow>(),
  messages: new Map<string, MessageRow>(),
  mediaAssets: new Map<string, MediaAssetRow>(),
  reactions: new Map<string, ReactionRow>(),
  attempts: new Map<string, AttemptRow>(),
  templates: new Map<string, { id: string; organizationId: string; name: string; language: string; status: string; body: string }>(),
  agentProfiles: new Map<string, { organizationId: string; enabled: boolean }>(),
  storedFiles: new Map<string, Buffer>(),
  dispatches: [] as Array<{ organizationId: string; conversationId: string; messageIds: string[] }>,
  failNextMessageInsert: false,
  activeBotOrgId: "org_evo" as string | null,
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

  async function executeSelect(
    tableName: string | undefined,
    cond: unknown,
    cols?: Record<string, unknown>
  ): Promise<unknown[]> {
    const literals = extractStrings(cond);
    if (tableName === "organization") {
      return [{ id: literals[0] ?? "org_evo" }];
    }
    if (tableName === "meta_credentials") {
      return [...h.metaCreds.values()].filter((m) => literals.includes(m.organizationId));
    }
    if (tableName === "evolution_credentials") {
      return [...h.evoCreds.values()].filter(
        (c) => literals.includes(c.organizationId) || literals.includes(c.instanceName)
      );
    }
    if (tableName === "template") {
      return [...h.templates.values()].filter(
        (t) => literals.includes(t.id) || literals.includes(t.organizationId)
      );
    }
    if (tableName === "contact") {
      const org = literals.find((x) => x.startsWith("org_"));
      return [...h.contacts.values()].filter((c) => {
        if (org && c.organizationId !== org) return false;
        return (
          literals.includes(c.id) ||
          literals.includes(c.waIdentity) ||
          (c.phone ? literals.includes(c.phone) : false) ||
          (c.waUserId ? literals.includes(c.waUserId) : false)
        );
      });
    }
    if (tableName === "conversation") {
      const org = literals.find((x) => x.startsWith("org_"));
      const match = [...h.conversations.values()].filter((cv) => {
        if (org && cv.organizationId !== org) return false;
        return literals.includes(cv.id) || literals.includes(cv.contactId);
      });
      if (cols && "conversation" in cols && "contact" in cols && match[0]) {
        const cv = match[0];
        return [{ conversation: cv, contact: h.contacts.get(cv.contactId)! }];
      }
      return match;
    }
    if (tableName === "message") {
      const query = cond ? new PgDialect().sqlToQuery(cond as SQL) : null;
      const sqlText = query?.sql ?? "";
      const params = query?.params ?? [];
      const orgIdx = sqlText.match(/"message"\."organization_id" = \$(\d+)/)?.[1];
      const idEqIdx = sqlText.match(/"message"\."id" = \$(\d+)/)?.[1];
      const convEqIdx = sqlText.match(/"message"\."conversation_id" = \$(\d+)/)?.[1];
      const waEqIdx = sqlText.match(/"message"\."wa_message_id" = \$(\d+)/)?.[1];
      const maEqIdx = sqlText.match(/"message"\."media_asset_id" = \$(\d+)/)?.[1];
      const dirEqIdx = sqlText.match(/"message"\."direction" = \$(\d+)/)?.[1];
      const origEqIdx = sqlText.match(/"message"\."origin" = \$(\d+)/)?.[1];
      const idNeIdx = sqlText.match(/"message"\."id" <> \$(\d+)/)?.[1];

      const match = [...h.messages.values()].filter((m) => {
        if (orgIdx && m.organizationId !== params[Number(orgIdx) - 1]) return false;
        if (idEqIdx && m.id !== params[Number(idEqIdx) - 1]) return false;
        if (idNeIdx && m.id === params[Number(idNeIdx) - 1]) return false;
        if (convEqIdx && m.conversationId !== params[Number(convEqIdx) - 1]) return false;
        if (waEqIdx && m.waMessageId !== params[Number(waEqIdx) - 1]) return false;
        if (maEqIdx && m.mediaAssetId !== params[Number(maEqIdx) - 1]) return false;
        if (dirEqIdx && m.direction !== params[Number(dirEqIdx) - 1]) return false;
        if (origEqIdx && m.origin !== params[Number(origEqIdx) - 1]) return false;
        if (
          sqlText.includes('"message"."origin" in (') &&
          !literals.includes(m.origin)
        ) {
          return false;
        }
        if (
          sqlText.includes('"message"."wa_message_id" in (') &&
          !literals.includes(m.waMessageId ?? "")
        ) {
          return false;
        }
        if (sqlText.includes('"message"."wa_message_id" is not null') && !m.waMessageId) {
          return false;
        }
        return true;
      });
      if (cols && "message" in cols && match[0]) {
        const m = match[0];
        const cv = h.conversations.get(m.conversationId)!;
        const ct = h.contacts.get(cv.contactId)!;
        const media = m.mediaAssetId ? (h.mediaAssets.get(m.mediaAssetId) ?? null) : null;
        return [{ message: m, conversation: cv, contact: ct, media, asset: media }];
      }
      return match;
    }
    if (tableName === "media_asset") {
      return [...h.mediaAssets.values()].filter((a) => literals.includes(a.id));
    }
    if (tableName === "message_reaction") {
      return [...h.reactions.values()]
        .filter((r) => literals.includes(r.messageId))
        .map((r) => ({
          r,
          usuario: "Operador",
          contacto: "Cliente",
        }));
    }
    if (tableName === "agent_profile") {
      return [...h.agentProfiles.values()].filter((p) => literals.includes(p.organizationId));
    }
    if (tableName === "whatsapp_outbound_attempts") {
      const query = cond ? new PgDialect().sqlToQuery(cond as SQL) : null;
      const sqlText = query?.sql ?? "";
      const params = query?.params ?? [];
      const orgIdx = sqlText.match(/"whatsapp_outbound_attempts"\."organization_id" = \$(\d+)/)?.[1];
      const idIdx = sqlText.match(/"whatsapp_outbound_attempts"\."id" = \$(\d+)/)?.[1];
      const convIdx = sqlText.match(/"whatsapp_outbound_attempts"\."conversation_id" = \$(\d+)/)?.[1];
      const idempIdx = sqlText.match(/"whatsapp_outbound_attempts"\."client_idempotency_key" = \$(\d+)/)?.[1];
      const hashIdx = sqlText.match(/"whatsapp_outbound_attempts"\."payload_hash" = \$(\d+)/)?.[1];
      const waIdx = sqlText.match(/"whatsapp_outbound_attempts"\."wa_message_id" = \$(\d+)/)?.[1];
      const genIdx = sqlText.match(/"whatsapp_outbound_attempts"\."evolution_generation_id" = \$(\d+)/)?.[1];
      const statusInMatch = sqlText.includes('"whatsapp_outbound_attempts"."status" in (');
      const statusEqIdx = sqlText.match(/"whatsapp_outbound_attempts"\."status" = \$(\d+)/)?.[1];
      return [...h.attempts.values()].filter((a) => {
        if (orgIdx && a.organizationId !== params[Number(orgIdx) - 1]) return false;
        if (idIdx && a.id !== params[Number(idIdx) - 1]) return false;
        if (convIdx && a.conversationId !== params[Number(convIdx) - 1]) return false;
        if (idempIdx && a.clientIdempotencyKey !== params[Number(idempIdx) - 1]) return false;
        if (hashIdx && a.payloadHash !== params[Number(hashIdx) - 1]) return false;
        if (waIdx && a.waMessageId !== params[Number(waIdx) - 1]) return false;
        if (genIdx && a.evolutionGenerationId !== params[Number(genIdx) - 1]) return false;
        if (statusEqIdx && a.status !== params[Number(statusEqIdx) - 1]) return false;
        if (statusInMatch && !literals.includes(a.status)) return false;
        if (sqlText.includes('"whatsapp_outbound_attempts"."resolved_at" is null') && a.resolvedAt !== null) {
          return false;
        }
        return true;
      });
    }
    return [];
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

          const run = async (): Promise<unknown[]> => {
            if (tableName === "message") {
              if (h.failNextMessageInsert) {
                h.failNextMessageInsert = false;
                throw new Error("DB failure inserting message after HTTP send");
              }
              const row: MessageRow = {
                id: String(val.id),
                organizationId: String(val.organizationId),
                conversationId: String(val.conversationId),
                waMessageId: (val.waMessageId as string | null) ?? null,
                direction: val.direction as "in" | "out",
                type: String(val.type ?? "text"),
                text: (val.text as string | null) ?? null,
                status: String(val.status ?? "pending"),
                error: (val.error as string | null) ?? null,
                aiGenerated: Boolean(val.aiGenerated),
                origin: (val.origin as MessageRow["origin"]) ?? "operator",
                mediaAssetId: (val.mediaAssetId as string | null) ?? null,
                replyToWaMessageId: (val.replyToWaMessageId as string | null) ?? null,
                editedAt: null,
                originalText: null,
                waTimestamp: (val.waTimestamp as Date | null) ?? null,
                createdAt: new Date(),
              };
              const dup = row.waMessageId
                ? [...h.messages.values()].find((m) => m.waMessageId === row.waMessageId)
                : undefined;
              if (dup) {
                if (ignoreConflict) return [];
                throw Object.assign(new Error("duplicate wa_message_id"), { code: "23505" });
              }
              h.messages.set(row.id, row);
              return [row];
            }
            if (tableName === "media_asset") {
              const row: MediaAssetRow = {
                id: String(val.id),
                organizationId: String(val.organizationId),
                kind: String(val.kind),
                waMediaId: (val.waMediaId as string | null) ?? null,
                mimeType: (val.mimeType as string | null) ?? null,
                fileName: (val.fileName as string | null) ?? null,
                fileSize: (val.fileSize as number | null) ?? null,
                caption: (val.caption as string | null) ?? null,
                payload: val.payload ?? null,
                storagePath: (val.storagePath as string | null) ?? null,
                fetchStatus: (val.fetchStatus as MediaAssetRow["fetchStatus"]) ?? "pending",
                fetchError: null,
                createdAt: new Date(),
                updatedAt: new Date(),
              };
              h.mediaAssets.set(row.id, row);
              return [row];
            }
            if (tableName === "contact") {
              const row: ContactRow = {
                id: String(val.id),
                organizationId: String(val.organizationId),
                channel: (val.channel as ContactRow["channel"]) ?? "whatsapp",
                waIdentity: String(val.waIdentity),
                phone: (val.phone as string | null) ?? null,
                waUserId: (val.waUserId as string | null) ?? null,
                name: String(val.name),
                nameSource: "perfil",
                notes: null,
                ficha: null,
                source: null,
                aiPaused: false,
                archivedAt: null,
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
              h.contacts.set(row.id, row);
              return [row];
            }
            if (tableName === "conversation") {
              const row: ConversationRow = {
                id: String(val.id),
                organizationId: String(val.organizationId),
                contactId: String(val.contactId),
                channel: "whatsapp",
                channelThreadRef: null,
                aiEnabled: true,
                handoffAt: null,
                handoffReason: null,
                isTest: false,
                unreadCount: 0,
                lastInboundAt: null,
                lastMessageAt: null,
                createdAt: new Date(),
                updatedAt: new Date(),
              };
              const dup = [...h.conversations.values()].find(
                (cv) =>
                  cv.organizationId === row.organizationId &&
                  cv.contactId === row.contactId &&
                  !cv.isTest
              );
              if (dup) return ignoreConflict ? [] : [];
              h.conversations.set(row.id, row);
              return [row];
            }
            if (tableName === "whatsapp_outbound_attempts") {
              const row: AttemptRow = {
                id: String(val.id),
                organizationId: String(val.organizationId),
                conversationId: String(val.conversationId),
                providerKind: (val.providerKind as AttemptRow["providerKind"]) ?? "evolution",
                evolutionCredentialId: (val.evolutionCredentialId as string | null) ?? null,
                evolutionGenerationId: (val.evolutionGenerationId as string | null) ?? null,
                evolutionInstanceId: (val.evolutionInstanceId as string | null) ?? null,
                clientIdempotencyKey: (val.clientIdempotencyKey as string | null) ?? null,
                origin: (val.origin as AttemptRow["origin"]) ?? "operator",
                operationKind: (val.operationKind as AttemptRow["operationKind"]) ?? "text",
                payloadHash: String(val.payloadHash),
                mediaAssetId: (val.mediaAssetId as string | null) ?? null,
                messageId: (val.messageId as string | null) ?? null,
                waMessageId: (val.waMessageId as string | null) ?? null,
                dispatchId: (val.dispatchId as string | null) ?? null,
                status: (val.status as AttemptRow["status"]) ?? "pending_send",
                errorCode: (val.errorCode as string | null) ?? null,
                errorMessage: (val.errorMessage as string | null) ?? null,
                httpStatus: (val.httpStatus as number | null) ?? null,
                createdAt: new Date(),
                updatedAt: new Date(),
                resolvedAt: (val.resolvedAt as Date | null) ?? null,
              };
              const dupIdemp = row.clientIdempotencyKey
                ? [...h.attempts.values()].find(
                    (a) =>
                      a.organizationId === row.organizationId &&
                      a.conversationId === row.conversationId &&
                      a.clientIdempotencyKey === row.clientIdempotencyKey
                  )
                : undefined;
              if (dupIdemp) {
                if (ignoreConflict) return [];
                throw Object.assign(new Error("duplicate idempotency_key"), { code: "23505" });
              }
              h.attempts.set(row.id, row);
              return [row];
            }
            if (tableName === "message_reaction" && upsertReaction) {
              const key = `${val.messageId}:${val.actor}`;
              const row: ReactionRow = {
                id: String(val.id),
                organizationId: String(val.organizationId),
                conversationId: String(val.conversationId),
                messageId: String(val.messageId),
                actor: val.actor as "cliente" | "equipo",
                userId: (val.userId as string | null) ?? null,
                emoji: String(val.emoji),
                createdAt: new Date(),
                updatedAt: new Date(),
              };
              h.reactions.set(key, row);
              return [row];
            }
            return [];
          };

          const chain = {
            onConflictDoNothing: () => {
              ignoreConflict = true;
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
          let withReturning = false;
          const runUpdate = async (): Promise<unknown[]> => {
            const literals = extractStrings(whereCond);
            if (tableName === "message") {
              const row = [...h.messages.values()].find((m) => literals.includes(m.id));
              if (row) Object.assign(row, patch);
              return row ? [row] : [];
            }
            if (tableName === "media_asset") {
              const row = [...h.mediaAssets.values()].find((a) => literals.includes(a.id));
              if (row) Object.assign(row, patch);
              return row ? [row] : [];
            }
            if (tableName === "conversation") {
              const row = [...h.conversations.values()].find(
                (c) => literals.includes(c.id) || literals.includes(c.organizationId)
              );
              if (row) {
                if (
                  patch.handoffReason === "manual_reply" &&
                  (row.handoffAt !== null || !row.aiEnabled)
                ) {
                  return [];
                }
                if (literals.includes("manual_reply") && row.handoffReason !== "manual_reply") {
                  return [];
                }
                if (patch.unreadCount && typeof patch.unreadCount === "object") {
                  row.unreadCount += 1;
                }
                const nextPatch = { ...patch };
                if (typeof nextPatch.unreadCount === "object") {
                  delete nextPatch.unreadCount;
                }
                Object.assign(row, nextPatch);
                return withReturning ? [row] : [row];
              }
              return [];
            }
            if (tableName === "whatsapp_outbound_attempts") {
              const query = whereCond ? new PgDialect().sqlToQuery(whereCond as SQL) : null;
              const sqlText = query?.sql ?? "";
              const params = query?.params ?? [];
              const idIdx = sqlText.match(/"whatsapp_outbound_attempts"\."id" = \$(\d+)/)?.[1];
              const statusEqIdx = sqlText.match(/"whatsapp_outbound_attempts"\."status" = \$(\d+)/)?.[1];
              const statusInMatch = sqlText.includes('"whatsapp_outbound_attempts"."status" in (');
              const row = [...h.attempts.values()].find((a) => {
                if (idIdx && a.id !== params[Number(idIdx) - 1]) return false;
                if (statusEqIdx && a.status !== params[Number(statusEqIdx) - 1]) return false;
                if (statusInMatch && !literals.includes(a.status)) return false;
                return idIdx ? true : literals.includes(a.id);
              });
              if (row) {
                Object.assign(row, patch);
                return [row];
              }
              return [];
            }
            if (tableName === "evolution_credentials") {
              const row = [...h.evoCreds.values()].find((c) =>
                literals.includes(c.organizationId)
              );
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
            returning: () => {
              withReturning = true;
              return runUpdate();
            },
            then: (resolve: (r: unknown[]) => unknown, reject?: (e: unknown) => unknown) =>
              runUpdate().then(resolve, reject),
          };
          return chain;
        },
      }),
      delete: (table: unknown) => ({
        where: async (cond: unknown) => {
          const tableName = tableNameOf(table);
          const literals = extractStrings(cond);
          if (tableName === "message_reaction") {
            for (const [k, r] of h.reactions.entries()) {
              if (literals.includes(r.messageId) && literals.includes(r.actor)) {
                h.reactions.delete(k);
              }
            }
          }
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
  return {
    ...real,
    getDb: dbMock.getDb,
  };
});

vi.mock("@/lib/storage/medios", () => ({
  rutaEnDisco: (orgId: string, assetId: string) => `/safe-storage/${orgId}/${assetId}`,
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
  borrarMedia: async (orgId: string, assetId: string) => {
    h.storedFiles.delete(`${orgId}/${assetId}`);
  },
}));

vi.mock("@/server/events/bus", () => ({
  publish: (organizationId: string, event: { type: string; data: unknown }) => {
    h.publishedEvents.push({ organizationId, event });
  },
}));

vi.mock("@/server/inbox/lead-activity", () => ({
  onLeadActivity: async () => {},
}));

vi.mock("@/server/dispatch/outbox", () => ({
  encolarDespacho: async (input: {
    organizationId: string;
    conversationId: string;
    messageIds: string[];
  }) => {
    h.dispatches.push(input);
    return { notBefore: new Date() };
  },
  despachoDe: async () => null,
  despachoSuperado: async () => false,
}));

vi.mock("@/server/dispatch/worker", () => ({
  iniciarWorker: () => {},
  programarTanda: () => {},
}));

vi.mock("@/server/bot/auth", () => ({
  requireBotKey: () => null,
  resolveInstanceOrg: async () => h.activeBotOrgId,
}));

import { buildEvolutionInstanceName } from "@/server/evolution/instances";
import { processEvolutionWebhookPayload } from "@/server/evolution/ingest";
import { downloadEvolutionMediaBase64 } from "@/server/evolution/messages";
import {
  extractEvolutionRawKeyId,
  resolveEvolutionRecipient,
} from "@/server/evolution/jid";
import { evolutionScopedMessageId } from "@/server/evolution/normalizer";
import { forwardMessage } from "@/server/inbox/forward-message";
import { reaccionar, ReaccionError } from "@/server/inbox/reacciones";
import { SendError, sendMediaMessage, sendStructured, sendText } from "@/server/inbox/send";
import { despacharAlCerebro } from "@/server/dispatch/encolar";
import {
  createWhatsAppTransport,
  resolveWhatsAppConnection,
} from "@/server/whatsapp/provider";
import {
  ensureAssetAvailable,
  MEDIA_LIMITS,
  MediaValidationError,
} from "@/server/whatsapp/media";
import { sendTemplate, TemplateError } from "@/server/whatsapp/templates";
import { GET as botContextGet } from "@/app/api/bot/context/route";
import { GET as botMediaGet } from "@/app/api/bot/media/[mediaId]/route";
import { POST as botMessagesPost } from "@/app/api/bot/messages/route";
import { POST as botTypingPost } from "@/app/api/bot/typing/route";

const ENV_ORIG = { ...process.env };

function seedEvoOrg(orgId: string, status = "connected", instanceId = `uuid_${orgId}`) {
  const encTok = encryptSecret(`tok_${orgId}_secret_instance`);
  const encSec = encryptSecret(`wh_${orgId}_secret`);
  h.evoCreds.set(orgId, {
    id: `ecred_${orgId}`,
    organizationId: orgId,
    instanceName: buildEvolutionInstanceName(orgId),
    instanceId,
    phoneNumber: "525500000001",
    profileName: "Tienda Evo",
    ownerJid: "525500000001@s.whatsapp.net",
    tokenCipher: encTok.cipher,
    tokenIv: encTok.iv,
    tokenTag: encTok.tag,
    webhookSecretCipher: encSec.cipher,
    webhookSecretIv: encSec.iv,
    webhookSecretTag: encSec.tag,
    status,
    createdAt: new Date("2026-11-30T10:00:00Z"),
    updatedAt: new Date("2026-11-30T10:00:00Z"),
  });
}

function seedMetaOrg(orgId: string, status: "connected" | "reconnect_required" = "connected") {
  const encTok = encryptSecret(`EAAB_META_${orgId}_SECRET`);
  h.metaCreds.set(orgId, {
    id: `cred_${orgId}`,
    organizationId: orgId,
    wabaId: `waba_${orgId}`,
    messagingAccountId: null,
    phoneNumberId: `pn_${orgId}`,
    displayPhoneNumber: "+52 55 1234 5678",
    verifiedName: "Tienda Meta",
    status,
    tokenCipher: encTok.cipher,
    tokenIv: encTok.iv,
    tokenTag: encTok.tag,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

function seedContactAndConv(params: {
  orgId: string;
  contactId: string;
  convId: string;
  phone?: string | null;
  waUserId?: string | null;
  waIdentity?: string;
  lastInboundAt?: Date | null;
  aiEnabled?: boolean;
  handoffAt?: Date | null;
  handoffReason?: string | null;
  isTest?: boolean;
}) {
  const ct: ContactRow = {
    id: params.contactId,
    organizationId: params.orgId,
    channel: "whatsapp",
    waIdentity: params.waIdentity ?? params.phone ?? "lid:998877",
    phone: params.phone === undefined ? "525511112222" : params.phone,
    waUserId: params.waUserId ?? null,
    name: "Cliente Prueba",
    nameSource: "perfil",
    notes: null,
    ficha: null,
    source: null,
    aiPaused: false,
    archivedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  h.contacts.set(ct.id, ct);

  const cv: ConversationRow = {
    id: params.convId,
    organizationId: params.orgId,
    contactId: ct.id,
    channel: "whatsapp",
    channelThreadRef: null,
    aiEnabled: params.aiEnabled ?? true,
    handoffAt: params.handoffAt ?? null,
    handoffReason: params.handoffReason ?? null,
    isTest: params.isTest ?? false,
    unreadCount: 0,
    lastInboundAt: params.lastInboundAt === undefined ? new Date() : params.lastInboundAt,
    lastMessageAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  h.conversations.set(cv.id, cv);
  return { ct, cv };
}

function authorizeQa(org: string, cv: string, ct: string, phone: string) {
  Object.assign(process.env, { EVOLUTION_AI_QA_ORG_ID: org, EVOLUTION_AI_QA_CONVERSATION_ID: cv,
    EVOLUTION_AI_QA_CONTACT_ID: ct, EVOLUTION_AI_QA_RECIPIENT: phone });
  h.agentProfiles.set(org, { organizationId: org, enabled: true });
}

beforeAll(() => {
  process.env.APP_BASE_URL = "https://crm.ejemplo.test";
  process.env.DATABASE_URL = "postgresql://t:t@localhost:5432/t";
  process.env.BETTER_AUTH_SECRET = "secret-test-suficiente-123456";
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 33).toString("base64");
  process.env.META_WEBHOOK_VERIFY_TOKEN = "meta-verify-secret-xyz";
  process.env.META_GRAPH_BASE_URL = "https://graph.facebook.com";
  process.env.META_GRAPH_API_VERSION = "v25.0";
  process.env.EVOLUTION = "on";
  process.env.EVOLUTION_API_URL = "https://evo.ejemplo.test";
  process.env.EVOLUTION_API_KEY = "EVO_GLOBAL_KEY_SECRETA_12345";
  process.env.EVOLUTION_WEBHOOK_TOKEN = "evo-route-token-seguro";
});

beforeEach(() => {
  process.env.EVOLUTION = "on";
  process.env.EVOLUTION_AI_ENABLED = "off";
  process.env.EVOLUTION_API_URL = "https://evo.ejemplo.test";
  process.env.EVOLUTION_API_KEY = "EVO_GLOBAL_KEY_SECRETA_12345";
  h.publishedEvents.length = 0;
  h.metaCreds.clear();
  h.evoCreds.clear();
  h.contacts.clear();
  h.conversations.clear();
  h.messages.clear();
  h.mediaAssets.clear();
  h.reactions.clear();
  h.attempts.clear();
  h.templates.clear();
  h.agentProfiles.clear();
  h.storedFiles.clear();
  h.dispatches.length = 0;
  h.failNextMessageInsert = false;
  h.activeBotOrgId = "org_evo";
  vi.restoreAllMocks();
});

afterEach(() => {
  process.env = { ...ENV_ORIG };
  process.env.APP_BASE_URL = "https://crm.ejemplo.test";
  process.env.DATABASE_URL = "postgresql://t:t@localhost:5432/t";
  process.env.BETTER_AUTH_SECRET = "secret-test-suficiente-123456";
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 33).toString("base64");
  process.env.META_WEBHOOK_VERIFY_TOKEN = "meta-verify-secret-xyz";
  process.env.META_GRAPH_BASE_URL = "https://graph.facebook.com";
  process.env.META_GRAPH_API_VERSION = "v25.0";
});

describe("A. Fase 4 — Resolución segura del proveedor", () => {
  it("resuelve Meta o Evolution por organización, bloquea EVOLUTION=off, desconexión y credenciales contradictorias sin fallback Meta", async () => {
    seedMetaOrg("org_meta");
    seedEvoOrg("org_evo", "connected");

    const metaConn = await resolveWhatsAppConnection("org_meta");
    expect(metaConn.kind).toBe("meta");
    const evoConn = await resolveWhatsAppConnection("org_evo");
    expect(evoConn.kind).toBe("evolution");

    // Sin credenciales
    await expect(resolveWhatsAppConnection("org_none")).rejects.toMatchObject({
      code: "not_connected",
    });

    // Desconectada / connecting / reconnect_required -> bloquea sin fallback Meta
    h.evoCreds.get("org_evo")!.status = "disconnected";
    await expect(resolveWhatsAppConnection("org_evo")).rejects.toMatchObject({
      code: "not_connected",
    });
    h.evoCreds.get("org_evo")!.status = "reconnect_required";
    await expect(resolveWhatsAppConnection("org_evo")).rejects.toMatchObject({
      code: "reconnect_required",
    });

    // EVOLUTION=off con fila Evolution -> bloquea explícitamente sin caer a Meta
    h.evoCreds.get("org_evo")!.status = "connected";
    process.env.EVOLUTION = "off";
    await expect(resolveWhatsAppConnection("org_evo")).rejects.toMatchObject({
      code: "provider_disabled",
    });

    // Credenciales contradictorias (Meta + Evolution presentes) -> falla cerrado
    process.env.EVOLUTION = "on";
    seedMetaOrg("org_conflict");
    seedEvoOrg("org_conflict", "connected");
    await expect(resolveWhatsAppConnection("org_conflict")).rejects.toMatchObject({
      code: "provider_conflict",
    });
  });

  it("verifica propiedad HMAC del instanceName y aislamiento entre organizaciones", async () => {
    seedEvoOrg("org_a", "connected");
    h.evoCreds.get("org_a")!.instanceName = buildEvolutionInstanceName("org_b");
    await expect(resolveWhatsAppConnection("org_a")).rejects.toMatchObject({
      code: "provider_conflict",
    });
  });
});

describe("B. Fase 4 — Envío de texto, destinatarios, errores y resultado incierto", () => {
  it("envía texto por Evolution, persiste evo:<org>:<keyId> y jamás cae a Meta", async () => {
    seedEvoOrg("org_evo", "connected");
    seedContactAndConv({
      orgId: "org_evo",
      contactId: "ct_1",
      convId: "cv_1",
      phone: "525512345678",
      lastInboundAt: new Date(Date.now() - 10 * 24 * 3600_000), // > 24 h (abierta para Evolution)
    });

    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          key: { id: "EVO_KEY_1", remoteJid: "525512345678@s.whatsapp.net", fromMe: true },
          message: { conversation: "Hola desde Fase 4" },
          messageType: "conversation",
          messageTimestamp: 1798176624,
          status: "PENDING",
        }),
        { status: 201 }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    const { messageId } = await sendText({
      organizationId: "org_evo",
      conversationId: "cv_1",
      text: "Hola desde Fase 4",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(url).toContain("/message/sendText/");
    expect(url).not.toContain("graph.facebook.com");
    expect((init.headers as Record<string, string>).apikey).toBe("EVO_GLOBAL_KEY_SECRETA_12345");
    expect(JSON.parse(String(init.body))).toEqual({
      number: "525512345678",
      text: "Hola desde Fase 4",
    });

    const saved = h.messages.get(messageId)!;
    expect(saved.waMessageId).toBe(evolutionScopedMessageId("org_evo", "EVO_KEY_1"));
    expect(saved.status).toBe("pending");
    expect(saved.origin).toBe("operator");

    // QA real: el ID de la respuesta debe servir para aplicar los ACK sin reenviar.
    for (const status of ["DELIVERY_ACK", "READ", "DELIVERY_ACK"]) {
      await processEvolutionWebhookPayload({
        event: "messages.update",
        instance: buildEvolutionInstanceName("org_evo"),
        data: { key: { id: "EVO_KEY_1", remoteJid: "525512345678@s.whatsapp.net" }, update: { status } },
      });
    }
    expect(h.messages.get(messageId)?.status).toBe("read");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect([...h.messages.values()].filter((m) => m.conversationId === "cv_1")).toHaveLength(1);
  });

  it("rechaza LID no resoluble, contacto ambiguo e identidad inválida sin convertir LID en teléfono", async () => {
    seedEvoOrg("org_evo", "connected");
    seedContactAndConv({
      orgId: "org_evo",
      contactId: "ct_lid",
      convId: "cv_lid",
      phone: null,
      waUserId: "lid:100200300400",
      waIdentity: "lid:100200300400",
    });

    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await expect(
      sendText({
        organizationId: "org_evo",
        conversationId: "cv_lid",
        text: "Intento a LID puro",
      })
    ).rejects.toBeInstanceOf(SendError);

    expect(
      resolveEvolutionRecipient({
        phone: null,
        waUserId: "lid:100",
        waIdentity: "lid:200",
      })
    ).toMatchObject({ ok: false, reason: "ambiguous" });
    expect(
      resolveEvolutionRecipient({
        phone: null,
        waUserId: null,
        waIdentity: "bsuid:MX.1",
      })
    ).toMatchObject({ ok: false, reason: "unsupported" });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("no asume éxito en HTTP 200 sin key.id o error:true, sanitiza 401/404/429/500 y no reintenta en timeout incierto", async () => {
    seedEvoOrg("org_evo", "connected");
    seedContactAndConv({
      orgId: "org_evo",
      contactId: "ct_err",
      convId: "cv_err",
      phone: "525511112222",
    });

    // 1) HTTP 200 sin key.id -> resultado incierto, guarda mensaje failed y NO reintenta
    const mockMalformed = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", mockMalformed);
    const errMalformed = await sendText({
      organizationId: "org_evo",
      conversationId: "cv_err",
      text: "Respuesta rara 200",
    }).catch((e) => e);
    expect(errMalformed).toBeInstanceOf(SendError);
    expect(errMalformed.uncertain).toBe(true);
    expect(errMalformed.messageId).toBeTruthy();
    expect(h.messages.get(errMalformed.messageId)?.status).toBe("failed");
    expect(mockMalformed).toHaveBeenCalledTimes(1);

    // Aun con ID, un error explícito nunca se interpreta como éxito.
    const explicitError = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      error: true, key: { id: "ERROR_KEY" }, message: { conversation: "ejemplo" },
    }), { status: 201 }));
    vi.stubGlobal("fetch", explicitError);
    const explicitResult = await sendText({
      organizationId: "org_evo", conversationId: "cv_err", text: "Error explícito",
    }).catch((e) => e);
    expect(explicitResult.uncertain).toBe(true);
    expect(explicitError).toHaveBeenCalledTimes(1);

    // 2) Timeout / caída red -> resultado incierto, guarda failed y jamás reintenta ni filtra secretos
    const mockTimeout = vi.fn().mockRejectedValueOnce(new Error("socket hang up"));
    vi.stubGlobal("fetch", mockTimeout);
    const errTimeout = await sendText({
      organizationId: "org_evo",
      conversationId: "cv_err",
      text: "Timeout envio",
    }).catch((e) => e);
    expect(errTimeout).toBeInstanceOf(SendError);
    expect(errTimeout.uncertain).toBe(true);
    expect(mockTimeout).toHaveBeenCalledTimes(1);
    expect(errTimeout.message).not.toContain("EVO_GLOBAL_KEY_SECRETA_12345");
    expect(errTimeout.message).not.toContain("tok_org_evo");

    // 3) HTTP 401 / 404 / 429 / 500 -> errores sanitizados, cero secretos, cero fallback Meta
    for (const status of [401, 404, 429, 500]) {
      const m = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            message: `Error raw apikey=EVO_GLOBAL_KEY_SECRETA_12345 status ${status}`,
          }),
          { status }
        )
      );
      vi.stubGlobal("fetch", m);
      const err = await sendText({
        organizationId: "org_evo",
        conversationId: "cv_err",
        text: `Test ${status}`,
      }).catch((e) => e);
      expect(err).toBeInstanceOf(SendError);
      expect(err.message).not.toContain("EVO_GLOBAL_KEY_SECRETA_12345");
      expect(m).toHaveBeenCalledTimes(1);
    }
  });
});

describe("C. Fase 4 — Multimedia saliente, descarga segura y protección viewOnce", () => {
  it("envía imagen, video, documento, audio ordinario, nota de voz PTT y sticker respetando límites y sin loguear base64", async () => {
    seedEvoOrg("org_evo", "connected");
    seedContactAndConv({
      orgId: "org_evo",
      contactId: "ct_m",
      convId: "cv_m",
      phone: "525533334444",
    });

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify({ key: { id: `M_${fetchMock.mock.calls.length}` } }), {
        status: 201,
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const imgBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("IMG_DATA")]);
    const vidBytes = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from("ftypmp42"), Buffer.from("VID_DATA")]);
    const pdfBytes = Buffer.from("%PDF-1.4\nPDF_DATA");
    const mp3Bytes = Buffer.concat([Buffer.from("ID3\x03\x00"), Buffer.from("MP3_DATA")]);
    const oggBytes = Buffer.from("OggS\x00\x02OPUS_DATA");
    const webpBytes = Buffer.from("RIFF\x00\x00\x00\x00WEBPVP8 ");

    // Imagen
    await sendMediaMessage({
      organizationId: "org_evo",
      conversationId: "cv_m",
      file: { data: imgBytes, mimeType: "image/jpeg", fileName: "foto.jpg" },
      caption: "Catálogo",
    });
    expect(fetchMock.mock.calls[0]![0]).toContain("/message/sendMedia/");
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toMatchObject({
      mediatype: "image",
      caption: "Catálogo",
      media: imgBytes.toString("base64"),
    });

    // Video
    await sendMediaMessage({
      organizationId: "org_evo",
      conversationId: "cv_m",
      file: { data: vidBytes, mimeType: "video/mp4", fileName: "clip.mp4" },
    });
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body)).mediatype).toBe("video");

    // Documento
    await sendMediaMessage({
      organizationId: "org_evo",
      conversationId: "cv_m",
      file: { data: pdfBytes, mimeType: "application/pdf", fileName: "cotizacion.pdf" },
    });
    expect(JSON.parse(String(fetchMock.mock.calls[2]![1]?.body))).toMatchObject({
      mediatype: "document",
      fileName: "cotizacion.pdf",
    });

    // Audio ordinario (voz: false)
    await sendMediaMessage({
      organizationId: "org_evo",
      conversationId: "cv_m",
      file: { data: mp3Bytes, mimeType: "audio/mpeg", fileName: "pista.mp3" },
      voz: false,
    });
    expect(fetchMock.mock.calls[3]![0]).toContain("/message/sendMedia/");
    expect(JSON.parse(String(fetchMock.mock.calls[3]![1]?.body)).mediatype).toBe("audio");

    // Nota de voz PTT Ogg/Opus -> /message/sendWhatsAppAudio/
    await sendMediaMessage({
      organizationId: "org_evo",
      conversationId: "cv_m",
      file: { data: oggBytes, mimeType: "audio/ogg; codecs=opus" },
      voz: true,
    });
    expect(fetchMock.mock.calls[4]![0]).toContain("/message/sendWhatsAppAudio/");

    // Sticker válido <= 100 KB -> /message/sendSticker/
    await sendMediaMessage({
      organizationId: "org_evo",
      conversationId: "cv_m",
      file: { data: webpBytes, mimeType: "image/webp" },
      sticker: true,
    });
    expect(fetchMock.mock.calls[5]![0]).toContain("/message/sendSticker/");

    const logs = [...logSpy.mock.calls, ...warnSpy.mock.calls].flat().join(" ");
    expect(logs).not.toContain(imgBytes.toString("base64"));

    // Validaciones de límite, MIME prohibido y sticker inválido
    await expect(
      sendMediaMessage({
        organizationId: "org_evo",
        conversationId: "cv_m",
        file: {
          data: Buffer.alloc(MEDIA_LIMITS.image.maxBytes + 1),
          mimeType: "image/jpeg",
        },
      })
    ).rejects.toMatchObject({ code: "too_large" });

    await expect(
      sendMediaMessage({
        organizationId: "org_evo",
        conversationId: "cv_m",
        file: { data: Buffer.from("<svg></svg>"), mimeType: "image/svg+xml" },
      })
    ).rejects.toBeInstanceOf(MediaValidationError);

    await expect(
      sendMediaMessage({
        organizationId: "org_evo",
        conversationId: "cv_m",
        file: { data: Buffer.from("PNG"), mimeType: "image/png" },
        sticker: true,
      })
    ).rejects.toMatchObject({ code: "unsupported_type" });
  });

  it("descarga multimedia evo:<keyId> solo de la misma org, bloquea URL arbitraria, archivo ajeno y viewOnce", async () => {
    seedEvoOrg("org_evo", "connected");
    seedEvoOrg("org_other", "connected");

    // Adjunto con URL maliciosa en payload -> se ignora por completo, usa getBase64FromMediaMessage
    h.mediaAssets.set("ma_ok", {
      id: "ma_ok",
      organizationId: "org_evo",
      kind: "image",
      waMediaId: "evo:IN_IMG_1",
      mimeType: "image/jpeg",
      fileName: null,
      fileSize: null,
      caption: null,
      payload: {
        evolutionKey: {
          id: "IN_IMG_1",
          remoteJid: "525511112222@s.whatsapp.net",
          fromMe: false,
        },
        evolutionAuth: {
          credentialId: "ecred_org_evo",
          generationId: "ecred_org_evo",
          instanceId: "uuid_org_evo",
          instanceName: buildEvolutionInstanceName("org_evo"),
        },
        url: "http://169.254.169.254/latest/meta-data",
      },
      storagePath: null,
      fetchStatus: "pending",
      fetchError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    h.messages.set("msg_ok_ref", {
      id: "msg_ok_ref",
      organizationId: "org_evo",
      conversationId: "cv_any",
      waMessageId: "evo:org_evo:IN_IMG_1",
      direction: "in",
      type: "image",
      text: null,
      status: "delivered",
      error: null,
      aiGenerated: false,
      origin: "manual",
      mediaAssetId: "ma_ok",
      replyToWaMessageId: null,
      editedAt: null,
      originalText: null,
      waTimestamp: new Date(),
      createdAt: new Date(),
    });

    // Adjunto viewOnce -> bloqueado permanentemente aunque pida forzar
    h.mediaAssets.set("ma_vo", {
      id: "ma_vo",
      organizationId: "org_evo",
      kind: "image",
      waMediaId: "evo:view_once",
      mimeType: "image/jpeg",
      fileName: null,
      fileSize: null,
      caption: null,
      payload: { viewOnceUnsupported: {} },
      storagePath: null,
      fetchStatus: "pending",
      fetchError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    h.messages.set("msg_vo_ref", {
      id: "msg_vo_ref",
      organizationId: "org_evo",
      conversationId: "cv_any",
      waMessageId: "evo:org_evo:VO_IN_1",
      direction: "in",
      type: "view_once",
      text: null,
      status: "delivered",
      error: null,
      aiGenerated: false,
      origin: "manual",
      mediaAssetId: "ma_vo",
      replyToWaMessageId: null,
      editedAt: null,
      originalText: null,
      waTimestamp: new Date(),
      createdAt: new Date(),
    });

    const jpgReal = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("BINARIO_REAL_JPG")]);
    const b64Payload = jpgReal.toString("base64");
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          mediaType: "imageMessage",
          base64: b64Payload,
          mimetype: "image/jpeg",
          fileName: "foto.jpg",
          caption: "Prueba QA 6.5-A01",
          size: { fileLength: { low: jpgReal.length, high: 0, unsigned: true }, height: 320, width: 240 },
          buffer: null,
        }),
        { status: 201 }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    // Org ajena no puede descargar ni leer ma_ok
    expect(await ensureAssetAvailable("org_other", "ma_ok")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    // viewOnce jamás descarga
    expect(await ensureAssetAvailable("org_evo", "ma_vo", { forzar: true })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    // Descarga legítima
    const downloaded = await ensureAssetAvailable("org_evo", "ma_ok");
    expect(downloaded?.fetchStatus).toBe("available");
    expect(downloaded?.fileSize).toBe(jpgReal.length);
    expect(h.storedFiles.get("org_evo/ma_ok")).toEqual(jpgReal);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toContain("/chat/getBase64FromMediaMessage/");
    expect(fetchMock.mock.calls[0]![0]).not.toContain("169.254.169.254");
  });
});

describe("C.1 QA 6.5 — Contrato de descarga real Evolution v2.3.7", () => {
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  const fixture = {
    mediaType: "imageMessage",
    mimetype: "image/jpeg",
    fileName: "qa.jpg",
    base64: jpg.toString("base64"),
    size: { fileLength: { low: jpg.length, high: 0, unsigned: true }, height: 20, width: 30 },
    buffer: null,
  };
  const input = {
    instanceName: "vocero_qa_media",
    key: { id: "QA_IMG", fromMe: false },
    maxBytes: jpg.length,
  };

  function mockResponse(response: Record<string, unknown>) {
    const mock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify(response), { status: 201 })
    );
    vi.stubGlobal("fetch", mock);
    return mock;
  }

  it("acepta size estructurado y calcula fileSize a partir de los bytes reales", async () => {
    const mock = mockResponse(fixture);
    expect(await downloadEvolutionMediaBase64(input)).toMatchObject({
      data: jpg, fileSize: jpg.length, mimeType: "image/jpeg", fileName: "qa.jpg",
    });
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("conserva compatibilidad con size numérico y prefijo data URL", async () => {
    mockResponse({ ...fixture, size: jpg.length, base64: `data:image/jpeg;base64,${fixture.base64}` });
    expect(await downloadEvolutionMediaBase64(input)).toMatchObject({ data: jpg, fileSize: jpg.length });
  });

  it("rechaza size numérico superior al límite", async () => {
    mockResponse({ ...fixture, size: jpg.length + 1 });
    await expect(downloadEvolutionMediaBase64(input)).rejects.toMatchObject({ status: 413 });
  });

  it("no permite que size estructurado engañoso evada el límite de bytes reales", async () => {
    mockResponse({ ...fixture, size: { fileLength: { low: 1, high: 0, unsigned: true } } });
    await expect(downloadEvolutionMediaBase64({ ...input, maxBytes: jpg.length - 1 }))
      .rejects.toMatchObject({ status: 413 });
  });

  it("rechaza base64 ausente o inválido aun con size estructurado", async () => {
    mockResponse({ ...fixture, base64: "" });
    await expect(downloadEvolutionMediaBase64(input)).rejects.toMatchObject({ code: "invalid_response" });
    mockResponse({ ...fixture, base64: "!!!!" });
    await expect(downloadEvolutionMediaBase64(input)).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("conserva bloqueo MIME prohibido y formato binario falso", async () => {
    mockResponse({ ...fixture, mimetype: "image/svg+xml" });
    await expect(downloadEvolutionMediaBase64(input)).rejects.toMatchObject({ status: 415 });
    mockResponse({ ...fixture, base64: Buffer.from("notJPEG!").toString("base64") });
    await expect(downloadEvolutionMediaBase64(input)).rejects.toMatchObject({ status: 415 });
  });

  it("no acepta error explícito aunque el base64 tenga contenido", async () => {
    mockResponse({ ...fixture, error: true });
    await expect(downloadEvolutionMediaBase64(input)).rejects.toMatchObject({ code: "http_error" });
  });
});

describe("D. Fase 4 — Consistencia de envíos, ecos fromMe y fallo Postgres post-envío", () => {
  it("deduplica eco fromMe posterior sin pausar la IA y reconcilia eco fromMe anterior sin falsas pausas", async () => {
    process.env.EVOLUTION_AI_ENABLED = "on";
    seedEvoOrg("org_evo", "connected");
    const { cv } = seedContactAndConv({
      orgId: "org_evo",
      contactId: "ct_echo",
      convId: "cv_echo",
      phone: "525511112222",
      aiEnabled: true,
    });

    authorizeQa("org_evo", "cv_echo", "ct_echo", "525511112222");
    // Caso 1: Envío IA termina primero -> luego llega webhook fromMe posterior (mismo keyId)
    const fetchOk1 = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ key: { id: "AI_KEY_AFTER" } }), { status: 201 })
    );
    vi.stubGlobal("fetch", fetchOk1);
    await sendText({
      organizationId: "org_evo",
      conversationId: "cv_echo",
      text: "Respuesta IA 1",
      aiGenerated: true,
    });

    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: buildEvolutionInstanceName("org_evo"),
      data: {
        key: { id: "AI_KEY_AFTER", remoteJid: "525511112222@s.whatsapp.net", fromMe: true },
        message: { conversation: "Respuesta IA 1" },
      },
    });
    // Repetido una segunda vez
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: buildEvolutionInstanceName("org_evo"),
      data: {
        key: { id: "AI_KEY_AFTER", remoteJid: "525511112222@s.whatsapp.net", fromMe: true },
        message: { conversation: "Respuesta IA 1" },
      },
    });

    const msgs1 = [...h.messages.values()].filter((m) => m.conversationId === "cv_echo");
    expect(msgs1).toHaveLength(1);
    expect(msgs1[0]?.origin).toBe("ai");
    expect(msgs1[0]?.aiGenerated).toBe(true);
    expect(cv.aiEnabled).toBe(true);
    expect(cv.handoffReason).toBeNull();

    // Caso 2: Carrera where webhook fromMe de un envío IA ganó INSERT antes de persistOutbound
    const fetchRace = vi.fn().mockImplementation(async () => {
      // Simular que el webhook fromMe de AI_KEY_RACE llega justo antes de responder HTTP
      await processEvolutionWebhookPayload({
        event: "messages.upsert",
        instance: buildEvolutionInstanceName("org_evo"),
        data: {
          key: { id: "AI_KEY_RACE", remoteJid: "525511112222@s.whatsapp.net", fromMe: true },
          message: { conversation: "Respuesta IA carrera" },
        },
      });
      return new Response(JSON.stringify({ key: { id: "AI_KEY_RACE" } }), { status: 201 });
    });
    vi.stubGlobal("fetch", fetchRace);

    await sendText({
      organizationId: "org_evo",
      conversationId: "cv_echo",
      text: "Respuesta IA carrera",
      aiGenerated: true,
    });

    const msgs2 = [...h.messages.values()].filter((m) => m.conversationId === "cv_echo");
    expect(msgs2).toHaveLength(2);
    const raceMsg = msgs2.find((m) => m.waMessageId === evolutionScopedMessageId("org_evo", "AI_KEY_RACE"));
    expect(raceMsg?.origin).toBe("ai");
    expect(raceMsg?.aiGenerated).toBe(true);
    expect(cv.aiEnabled).toBe(true);
    expect(cv.handoffReason).toBeNull();

    // Caso 3: Respuesta manual real desde el teléfono SÍ marca manual y pausa IA
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: buildEvolutionInstanceName("org_evo"),
      data: {
        key: { id: "PHONE_MANUAL_1", remoteJid: "525511112222@s.whatsapp.net", fromMe: true },
        message: { conversation: "Contestado desde teléfono" },
      },
    });
    expect(cv.aiEnabled).toBe(false);
    expect(cv.handoffReason).toBe("manual_reply");
  });

  it("si falla Postgres tras HTTP exitoso, no reenvía el mensaje por Evolution", async () => {
    seedEvoOrg("org_evo", "connected");
    seedContactAndConv({
      orgId: "org_evo",
      contactId: "ct_dbfail",
      convId: "cv_dbfail",
      phone: "525544445555",
    });

    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ key: { id: "SENT_BEFORE_DB_ERR" } }), { status: 201 })
    );
    vi.stubGlobal("fetch", fetchMock);
    h.failNextMessageInsert = true;

    const err = await sendText({
      organizationId: "org_evo",
      conversationId: "cv_dbfail",
      text: "Aceptado antes de fallo DB",
    }).catch((e) => e);

    expect(err).toBeInstanceOf(SendError);
    expect(err.message).toContain("no se reenvió para evitar duplicados");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("E. Fase 4 — Compatibilidad Meta, citas, reacciones, reenvío, bot API y protección IA", () => {
  it("Meta conserva ventana 24h y plantillas; Evolution bloquea plantillas sin llamar Graph", async () => {
    seedMetaOrg("org_meta");
    seedContactAndConv({
      orgId: "org_meta",
      contactId: "ct_meta",
      convId: "cv_meta",
      phone: "525577778888",
      lastInboundAt: new Date(Date.now() - 48 * 3600_000), // ventana cerrada en Meta
    });

    await expect(
      sendText({
        organizationId: "org_meta",
        conversationId: "cv_meta",
        text: "Texto fuera de 24h en Meta",
      })
    ).rejects.toMatchObject({ code: "window_closed" });

    // Plantilla sí funciona en Meta
    h.templates.set("tpl_1", {
      id: "tpl_1",
      organizationId: "org_meta",
      name: "bienvenida",
      language: "es_MX",
      status: "approved",
      body: "Hola {{1}}",
    });
    const metaFetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ messages: [{ id: "wamid.META_TPL" }] }), { status: 200 })
    );
    vi.stubGlobal("fetch", metaFetch);
    const tplRes = await sendTemplate({
      organizationId: "org_meta",
      conversationId: "cv_meta",
      templateId: "tpl_1",
      variables: ["Ana"],
    });
    expect(tplRes.messageId).toBeTruthy();
    expect(metaFetch.mock.calls[0]![0]).toContain("graph.facebook.com");

    // Evolution bloquea plantillas
    seedEvoOrg("org_evo", "connected");
    seedContactAndConv({
      orgId: "org_evo",
      contactId: "ct_evo_t",
      convId: "cv_evo_t",
      phone: "525599990000",
    });
    h.templates.set("tpl_evo", {
      id: "tpl_evo",
      organizationId: "org_evo",
      name: "hola",
      language: "es_MX",
      status: "approved",
      body: "Hola",
    });
    await expect(
      sendTemplate({
        organizationId: "org_evo",
        conversationId: "cv_evo_t",
        templateId: "tpl_evo",
      })
    ).rejects.toBeInstanceOf(TemplateError);
  });

  it("citas, reacciones, ubicación/contactos, reenvío y rutas /api/bot/* operan con Evolution sin enviar prefijo evo:<org>:", async () => {
    seedEvoOrg("org_evo", "connected");
    seedContactAndConv({
      orgId: "org_evo",
      contactId: "ct_1",
      convId: "cv_1",
      phone: "525512345678",
    });
    seedContactAndConv({
      orgId: "org_evo",
      contactId: "ct_2",
      convId: "cv_2",
      phone: "525598765432",
    });

    h.messages.set("msg_in_1", {
      id: "msg_in_1",
      organizationId: "org_evo",
      conversationId: "cv_1",
      waMessageId: evolutionScopedMessageId("org_evo", "RAW_IN_KEY_1"),
      direction: "in",
      type: "text",
      text: "Precio por favor",
      status: "delivered",
      error: null,
      aiGenerated: false,
      origin: "manual",
      mediaAssetId: null,
      replyToWaMessageId: null,
      editedAt: null,
      originalText: null,
      waTimestamp: new Date(),
      createdAt: new Date(),
    });
    // Mensaje de otra conexión Meta incompatible
    h.messages.set("msg_old_meta", {
      id: "msg_old_meta",
      organizationId: "org_evo",
      conversationId: "cv_1",
      waMessageId: "wamid.INCOMPATIBLE_META",
      direction: "in",
      type: "text",
      text: "Viejo de Meta",
      status: "delivered",
      error: null,
      aiGenerated: false,
      origin: "manual",
      mediaAssetId: null,
      replyToWaMessageId: null,
      editedAt: null,
      originalText: null,
      waTimestamp: new Date(),
      createdAt: new Date(),
    });

    // No se permite citar wamid. incompatible
    await expect(
      sendText({
        organizationId: "org_evo",
        conversationId: "cv_1",
        text: "Intento cita vieja",
        replyToMessageId: "msg_old_meta",
      })
    ).rejects.toMatchObject({ code: "reply_unavailable" });

    expect(extractEvolutionRawKeyId("org_evo", "evo:org_other:ABC")).toEqual({
      ok: false,
      reason: "cross_tenant",
    });

    const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      });
      return new Response(
        JSON.stringify({ key: { id: `OUT_EVO_${calls.length}` }, message: { conversation: "resultado de ejemplo" }, ok: true }),
        { status: 200 }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    // 1. Cita válida -> quoted.key.id es RAW_IN_KEY_1 (SIN evo:org_evo:)
    await sendText({
      organizationId: "org_evo",
      conversationId: "cv_1",
      text: "Te mando precio",
      replyToMessageId: "msg_in_1",
    });
    expect((calls[0]!.body.quoted as { key: { id: string } }).key.id).toBe("RAW_IN_KEY_1");
    expect(JSON.stringify(calls[0]!.body)).not.toContain("evo:org_evo:");

    // 2. Reacción + quitar reacción -> envío sin evo:org_evo:
    await reaccionar({
      organizationId: "org_evo",
      conversationId: "cv_1",
      messageId: "msg_in_1",
      emoji: "👍",
      userId: "usr_1",
    });
    expect(calls[1]!.url).toContain("/message/sendReaction/");
    expect((calls[1]!.body.key as { id: string }).id).toBe("RAW_IN_KEY_1");

    await expect(
      reaccionar({
        organizationId: "org_evo",
        conversationId: "cv_1",
        messageId: "msg_old_meta",
        emoji: "👍",
        userId: "usr_1",
      })
    ).rejects.toBeInstanceOf(ReaccionError);

    // 3. Ubicación y contactos
    await sendStructured({
      organizationId: "org_evo",
      conversationId: "cv_1",
      kind: "location",
      location: { latitude: 19.43, longitude: -99.13, name: "Sucursal" },
    });
    expect(calls[2]!.url).toContain("/message/sendLocation/");

    await sendStructured({
      organizationId: "org_evo",
      conversationId: "cv_1",
      kind: "contacts",
      contacts: [{ name: "Soporte", phone: "525500001111" }],
    });
    expect(calls[3]!.url).toContain("/message/sendContact/");

    // 4. Reenvío de texto entre conversaciones de Evolution
    await forwardMessage({
      organizationId: "org_evo",
      conversationId: "cv_2",
      sourceMessageId: "msg_in_1",
    });
    expect(calls[4]!.url).toContain("/message/sendText/");
    expect(calls[4]!.body.text).toBe("Precio por favor");

    // 5. /api/bot/context (ventana abierta) + /api/bot/typing + /api/bot/messages
    // Con EVOLUTION_AI_ENABLED=off (default), /api/bot/messages y /api/bot/typing bloquean sin llamar Evolution
    const typingBlocked = await botTypingPost(
      new Request("https://crm.ejemplo.test/api/bot/typing", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: "cv_1" }),
      })
    );
    expect(typingBlocked.status).toBe(200);
    expect(await typingBlocked.json()).toEqual({ ok: false, reason: "evolution_ai_disabled" });

    const botMsgBlocked = await botMessagesPost(
      new Request("https://crm.ejemplo.test/api/bot/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: "cv_1", text: "Respuesta bot bloqueada" }),
      })
    );
    expect(botMsgBlocked.status).toBe(409);

    process.env.EVOLUTION_AI_ENABLED = "on";
    authorizeQa("org_evo", "cv_1", "ct_1", "525512345678");
    const ctxRes = await botContextGet(
      new Request("https://crm.ejemplo.test/api/bot/context?conversationId=cv_1")
    );
    expect(ctxRes.status).toBe(200);
    const ctxJson = await ctxRes.json();
    expect(ctxJson.conversation.windowOpen).toBe(true);

    const typingRes = await botTypingPost(
      new Request("https://crm.ejemplo.test/api/bot/typing", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: "cv_1" }),
      })
    );
    expect(typingRes.status).toBe(200);
    expect(await typingRes.json()).toEqual({ ok: true });
    expect(calls.some((c) => c.url.includes("/chat/sendPresence/"))).toBe(true);
    expect(calls.some((c) => c.url.includes("/chat/markMessageAsRead/"))).toBe(true);

    const botMsgRes = await botMessagesPost(
      new Request("https://crm.ejemplo.test/api/bot/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: "cv_1", text: "Respuesta bot" }),
      })
    );
    expect(botMsgRes.status).toBe(200);

    // 6. /api/bot/media/ma_... sirviendo adjunto almacenado y bloqueando raw wamid Evolution
    h.mediaAssets.set("ma_bot_1", {
      id: "ma_bot_1",
      organizationId: "org_evo",
      kind: "image",
      waMediaId: "evo:BOT_IMG_1",
      mimeType: "image/png",
      fileName: "bot.png",
      fileSize: 4,
      caption: null,
      payload: { evolutionKey: { id: "BOT_IMG_1" } },
      storagePath: "org_evo/ma_bot_1",
      fetchStatus: "available",
      fetchError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    h.storedFiles.set("org_evo/ma_bot_1", Buffer.from("PNG!"));

    const botMediaOk = await botMediaGet(
      new Request("https://crm.ejemplo.test/api/bot/media/ma_bot_1"),
      { params: Promise.resolve({ mediaId: "ma_bot_1" }) }
    );
    expect(botMediaOk.status).toBe(200);

    const botMediaRawRejected = await botMediaGet(
      new Request("https://crm.ejemplo.test/api/bot/media/RAW_WAMID_WITHOUT_MA"),
      { params: Promise.resolve({ mediaId: "RAW_WAMID_WITHOUT_MA" }) }
    );
    expect(botMediaRawRejected.status).toBe(404);
  });

  it("mantiene deshabilitado el despacho automático de IA para Evolution salvo EVOLUTION_AI_ENABLED=on + connected y siempre protegido si EVOLUTION=off", async () => {
    seedEvoOrg("org_evo", "connected");
    seedContactAndConv({
      orgId: "org_evo",
      contactId: "ct_ai",
      convId: "cv_ai",
      phone: "525512345678",
    });
    h.agentProfiles.set("org_evo", { organizationId: "org_evo", enabled: true });

    // Default (EVOLUTION_AI_ENABLED=off) -> no encola despacho
    process.env.EVOLUTION_AI_ENABLED = "off";
    await despacharAlCerebro("cv_ai", "org_evo", "msg_in");
    expect(h.dispatches).toHaveLength(0);

    // EVOLUTION=off con fila Evolution -> también bloqueado
    process.env.EVOLUTION = "off";
    process.env.EVOLUTION_AI_ENABLED = "on";
    await despacharAlCerebro("cv_ai", "org_evo", "msg_in");
    expect(h.dispatches).toHaveLength(0);

    // EVOLUTION=on + EVOLUTION_AI_ENABLED=on + desconectada -> bloqueado
    process.env.EVOLUTION = "on";
    h.evoCreds.get("org_evo")!.status = "disconnected";
    await despacharAlCerebro("cv_ai", "org_evo", "msg_in");
    expect(h.dispatches).toHaveLength(0);

    // La sesión conectada sin alcance explícito no despacha.
    h.evoCreds.get("org_evo")!.status = "connected";
    await despacharAlCerebro("cv_ai", "org_evo", "msg_in");
    expect(h.dispatches).toHaveLength(0);
    authorizeQa("org_evo", "cv_ai", "ct_ai", "525512345678");
    await despacharAlCerebro("cv_ai", "org_evo", "msg_in");
    expect(h.dispatches).toHaveLength(1);
    expect(h.dispatches[0]).toEqual({
      organizationId: "org_evo",
      conversationId: "cv_ai",
      messageIds: ["msg_in"],
    });
  });

  it("WhatsAppTransport de Meta conserva funcionamiento normal", async () => {
    seedMetaOrg("org_meta");
    const conn = await resolveWhatsAppConnection("org_meta");
    const transport = createWhatsAppTransport(conn);
    expect(transport.kind).toBe("meta");
    expect(transport.capabilities.templatesSupported).toBe(true);
    expect(transport.capabilities.outsideWindow).toBe("template");
  });
});
