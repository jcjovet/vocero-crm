import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getTableName, type Table } from "drizzle-orm";
import { encryptSecret } from "@/lib/crypto";

/**
 * 076 (Fase 3) — Pruebas unitarias completas del webhook de Evolution API v2.3.7:
 * A. Seguridad (bandera, tokens, secretos por instancia, límites, logs).
 * B. Persistencia durable (webhook_event, 503 ante fallo DB, dedup, reintentos).
 * C. Normalización (texto, media, ubicación, vCard, reacciones, ediciones, citas, JID/LID, grupos).
 * D. Integración con Vocero (contactos, conversaciones, fromMe sin bucles, estados monotónicos, no-envío por Meta).
 */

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

type WebhookEventRow = {
  id: string;
  organizationId: string;
  fuente: string;
  payload: unknown;
  huella: string;
  status: string;
  attempts: number;
  notBefore: Date;
  leasedUntil: Date | null;
  lastError: string | null;
  processedAt: Date | null;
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

const h = vi.hoisted(() => ({
  afterCallbacks: [] as Array<() => Promise<void> | void>,
  publishedEvents: [] as Array<{ organizationId: string; event: { type: string; data: unknown } }>,
  evoCreds: new Map<string, EvoCredRow>(),
  metaCreds: new Map<string, { id: string; organizationId: string }>(),
  contacts: new Map<string, ContactRow>(),
  conversations: new Map<string, ConversationRow>(),
  messages: new Map<string, MessageRow>(),
  mediaAssets: new Map<string, MediaAssetRow>(),
  webhookEvents: new Map<string, WebhookEventRow>(),
  reactions: new Map<string, ReactionRow>(),
  agentProfiles: new Map<string, { organizationId: string; enabled: boolean }>(),
  dispatched: [] as Array<{ conversationId: string; organizationId: string; messageId: string }>,
  failNextCredLookup: false,
  failNextWebhookInsert: false,
  failNextMediaAssetInsert: false,
  failNextConversationUpdate: false,
  failOnLeadActivityOnce: false,
  leadActivityCalls: 0,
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
      if (typeof rec.value === "string") {
        out.push(rec.value);
      } else if (Array.isArray(rec.value)) {
        for (const v of rec.value) {
          if (typeof v === "string") out.push(v);
        }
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
      const orgId = literals[0] ?? "org_a";
      return [{ id: orgId }];
    }
    if (tableName === "meta_credentials") {
      const match = [...h.metaCreds.values()].filter((m) =>
        literals.includes(m.organizationId)
      );
      return match;
    }
    if (tableName === "evolution_credentials") {
      if (h.failNextCredLookup) {
        h.failNextCredLookup = false;
        throw new Error("PostgreSQL unavailable while verifying instance");
      }
      const match = [...h.evoCreds.values()].filter(
        (c) => literals.includes(c.instanceName) || literals.includes(c.organizationId)
      );
      return match;
    }
    if (tableName === "webhook_event") {
      if (literals.includes("pendiente") || literals.includes("en_proceso")) {
        const excluirEvolution = literals.includes("evolution");
        const now = Date.now();
        return [...h.webhookEvents.values()].filter((w) => {
          if (excluirEvolution && w.fuente === "evolution") return false;
          if (w.status === "pendiente") return w.notBefore.getTime() <= now;
          if (w.status === "en_proceso") {
            return w.leasedUntil !== null && w.leasedUntil.getTime() <= now;
          }
          return false;
        });
      }
      const byId = [...h.webhookEvents.values()].filter(
        (w) => literals.includes(w.id) || literals.includes(w.huella)
      );
      return byId;
    }
    if (tableName === "contact") {
      const org = literals.find((x) => x.startsWith("org_"));
      const match = [...h.contacts.values()].filter((c) => {
        if (org && c.organizationId !== org) return false;
        return (
          literals.includes(c.id) ||
          literals.includes(c.waIdentity) ||
          (c.phone ? literals.includes(c.phone) : false) ||
          (c.waUserId ? literals.includes(c.waUserId) : false)
        );
      });
      return match;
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
      const org = literals.find((x) => x.startsWith("org_"));
      const match = [...h.messages.values()].filter((m) => {
        if (org && m.organizationId !== org) return false;
        return (
          literals.includes(m.id) ||
          (m.waMessageId ? literals.includes(m.waMessageId) : false)
        );
      });
      if (cols && "message" in cols && match[0]) {
        const m = match[0];
        const cv = h.conversations.get(m.conversationId)!;
        const ct = h.contacts.get(cv.contactId)!;
        return [{ message: m, conversation: cv, contact: ct, media: m.mediaAssetId ? (h.mediaAssets.get(m.mediaAssetId) ?? null) : null }];
      }
      return match;
    }
    if (tableName === "media_asset") {
      return [...h.mediaAssets.values()].filter((a) => literals.includes(a.id));
    }
    if (tableName === "message_reaction") {
      const list = [...h.reactions.values()].filter((r) => literals.includes(r.messageId));
      return list.map((r) => ({
        r,
        usuario: null,
        contacto: h.contacts.get(h.conversations.get(r.conversationId)?.contactId ?? "")?.name ?? null,
      }));
    }
    if (tableName === "agent_profile") {
      return [...h.agentProfiles.values()].filter((p) => literals.includes(p.organizationId));
    }
    return [];
  }

  function makeExecutor() {
    return {
      execute: async () => [],
      select: (cols?: Record<string, unknown>) => ({
        from: (table: unknown) => makeSelectBuilder(tableNameOf(table), cols),
      }),
      insert: (table: unknown) => ({
        values: (val: Record<string, unknown>) => {
          const tableName = tableNameOf(table);
          let ignoreConflict = false;
          let upsertReaction = false;

          const run = async (): Promise<unknown[]> => {
            if (tableName === "webhook_event") {
              if (h.failNextWebhookInsert) {
                h.failNextWebhookInsert = false;
                throw new Error("DB error persisting webhook_event");
              }
              const row: WebhookEventRow = {
                id: String(val.id),
                organizationId: String(val.organizationId),
                fuente: String(val.fuente),
                payload: val.payload,
                huella: String(val.huella),
                status: "pendiente",
                attempts: 0,
                notBefore: new Date(),
                leasedUntil: null,
                lastError: null,
                processedAt: null,
                createdAt: new Date(),
                updatedAt: new Date(),
              };
              const dup = [...h.webhookEvents.values()].find((w) => w.huella === row.huella);
              if (dup) {
                if (ignoreConflict) return [];
                throw Object.assign(new Error("duplicate huella"), { code: "23505" });
              }
              h.webhookEvents.set(row.id, row);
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
                nameSource: (val.nameSource as "perfil" | "manual") ?? "perfil",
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
              if (dup) return ignoreConflict ? [] : [];
              h.contacts.set(row.id, row);
              return [row];
            }
            if (tableName === "conversation") {
              const row: ConversationRow = {
                id: String(val.id),
                organizationId: String(val.organizationId),
                contactId: String(val.contactId),
                channel: (val.channel as ConversationRow["channel"]) ?? "whatsapp",
                channelThreadRef: (val.channelThreadRef as string | null) ?? null,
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
            if (tableName === "message") {
              const row: MessageRow = {
                id: String(val.id),
                organizationId: String(val.organizationId),
                conversationId: String(val.conversationId),
                waMessageId: (val.waMessageId as string | null) ?? null,
                direction: val.direction as "in" | "out",
                type: String(val.type ?? "text"),
                text: (val.text as string | null) ?? null,
                status: String(val.status ?? "pending"),
                error: null,
                aiGenerated: false,
                origin: (val.origin as MessageRow["origin"]) ?? "operator",
                mediaAssetId: null,
                replyToWaMessageId: (val.replyToWaMessageId as string | null) ?? null,
                editedAt: null,
                originalText: null,
                waTimestamp: (val.waTimestamp as Date | null) ?? new Date(),
                createdAt: new Date(),
              };
              if (row.waMessageId) {
                const dup = [...h.messages.values()].find(
                  (m) => m.waMessageId === row.waMessageId
                );
                if (dup) return ignoreConflict ? [] : [];
              }
              h.messages.set(row.id, row);
              return [row];
            }
            if (tableName === "media_asset") {
              if (h.failNextMediaAssetInsert) {
                h.failNextMediaAssetInsert = false;
                throw new Error("DB error persisting media_asset");
              }
              const row: MediaAssetRow = {
                id: String(val.id),
                organizationId: String(val.organizationId),
                kind: String(val.kind),
                waMediaId: (val.waMediaId as string | null) ?? null,
                mimeType: (val.mimeType as string | null) ?? null,
                fileName: (val.fileName as string | null) ?? null,
                fileSize: null,
                caption: (val.caption as string | null) ?? null,
                payload: val.payload ?? null,
                storagePath: null,
                fetchStatus: (val.fetchStatus as MediaAssetRow["fetchStatus"]) ?? "pending",
                fetchError: null,
                createdAt: new Date(),
                updatedAt: new Date(),
              };
              h.mediaAssets.set(row.id, row);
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
            if (tableName === "evolution_credentials") {
              const row = [...h.evoCreds.values()].find((c) =>
                literals.includes(c.organizationId)
              );
              if (row) {
                Object.assign(row, patch);
              }
              return row ? [row] : [];
            }
            if (tableName === "contact") {
              const row = [...h.contacts.values()].find((c) => literals.includes(c.id));
              if (row) Object.assign(row, patch);
              return row ? [row] : [];
            }
            if (tableName === "conversation") {
              if (h.failNextConversationUpdate) {
                h.failNextConversationUpdate = false;
                throw new Error("DB error updating conversation");
              }
              const cv = [...h.conversations.values()].find(
                (c) => literals.includes(c.id) || literals.includes(c.organizationId)
              );
              if (cv) {
                // Simula `isNull(handoffAt)` en pausarIaPorRespuestaManual
                if (patch.handoffReason === "manual_reply" && cv.handoffAt !== null) {
                  return [];
                }
                if (patch.unreadCount && typeof patch.unreadCount === "object") {
                  cv.unreadCount += 1;
                }
                const nextPatch = { ...patch };
                if (typeof nextPatch.unreadCount === "object") {
                  delete nextPatch.unreadCount;
                }
                Object.assign(cv, nextPatch);
                return [cv];
              }
              return [];
            }
            if (tableName === "message") {
              const msg = [...h.messages.values()].find((m) => literals.includes(m.id));
              if (msg) Object.assign(msg, patch);
              return msg ? [msg] : [];
            }
            if (tableName === "media_asset") {
              const asset = [...h.mediaAssets.values()].find((a) => literals.includes(a.id));
              if (asset) Object.assign(asset, patch);
              return asset ? [asset] : [];
            }
            if (tableName === "webhook_event") {
              const row = [...h.webhookEvents.values()].find((w) => literals.includes(w.id));
              if (row) Object.assign(row, patch);
              return withReturning && row ? [row] : [];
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
        transaction: async <T>(fn: (tx: ReturnType<typeof makeExecutor>) => Promise<T>) => {
          const snapContacts = new Map(
            [...h.contacts.entries()].map(([k, v]) => [k, { ...v }])
          );
          const snapConversations = new Map(
            [...h.conversations.entries()].map(([k, v]) => [k, { ...v }])
          );
          const snapMessages = new Map(
            [...h.messages.entries()].map(([k, v]) => [k, { ...v }])
          );
          const snapMediaAssets = new Map(
            [...h.mediaAssets.entries()].map(([k, v]) => [k, { ...v }])
          );
          const snapReactions = new Map(
            [...h.reactions.entries()].map(([k, v]) => [k, { ...v }])
          );
          const snapEvoCreds = new Map(
            [...h.evoCreds.entries()].map(([k, v]) => [k, { ...v }])
          );
          try {
            return await fn(makeExecutor());
          } catch (err) {
            h.contacts.clear();
            for (const [k, v] of snapContacts) h.contacts.set(k, v);
            h.conversations.clear();
            for (const [k, v] of snapConversations) h.conversations.set(k, v);
            h.messages.clear();
            for (const [k, v] of snapMessages) h.messages.set(k, v);
            h.mediaAssets.clear();
            for (const [k, v] of snapMediaAssets) h.mediaAssets.set(k, v);
            h.reactions.clear();
            for (const [k, v] of snapReactions) h.reactions.set(k, v);
            h.evoCreds.clear();
            for (const [k, v] of snapEvoCreds) h.evoCreds.set(k, v);
            throw err;
          }
        },
      };
    },
  };
});

vi.mock("next/server", () => ({
  after: (cb: () => Promise<void> | void) => {
    h.afterCallbacks.push(cb);
  },
}));

vi.mock("@/lib/db", async (orig) => {
  const real = await orig<typeof import("@/lib/db")>();
  return {
    ...real,
    getDb: dbMock.getDb,
  };
});

vi.mock("@/server/events/bus", () => ({
  publish: (organizationId: string, event: { type: string; data: unknown }) => {
    h.publishedEvents.push({ organizationId, event });
  },
}));

vi.mock("@/server/inbox/lead-activity", () => ({
  onLeadActivity: async () => {
    if (h.failOnLeadActivityOnce) {
      h.failOnLeadActivityOnce = false;
      throw new Error("Fallo simulado en onLeadActivity dentro de tx");
    }
    h.leadActivityCalls += 1;
  },
}));

vi.mock("@/server/dispatch/encolar", async (orig) => {
  const real = await orig<typeof import("@/server/dispatch/encolar")>();
  return {
    ...real,
    despacharAlCerebro: async (
      conversationId: string,
      organizationId: string,
      messageId: string
    ) => {
      h.dispatched.push({ conversationId, organizationId, messageId });
    },
  };
});

import { POST as evolutionWebhookPost } from "@/app/api/webhooks/evolution/[webhookToken]/route";
import { normalizeEvolutionJid } from "@/server/evolution/jid";
import {
  buildEvolutionWebhookConfig,
  extractVerifiedEvolutionAuthMeta,
  normalizeEvolutionEventName,
  sanitizeEvolutionWebhookPayload,
} from "@/server/evolution/webhook-auth";
import {
  evolutionScopedMessageId,
  normalizeEvolutionMessagesUpsert,
  parseVcardContact,
} from "@/server/evolution/normalizer";
import {
  MAX_DEFERRED_DEPENDENCY_ATTEMPTS,
  processEvolutionWebhookPayload,
  resetEvolutionConnectionWatermarksForTests,
} from "@/server/evolution/ingest";
import { SendError, sendText } from "@/server/inbox/send";
import { MissingTargetMessageError } from "@/server/inbox/status";
import { ensureAssetAvailable } from "@/server/whatsapp/media";
import { tomarEvento, tomarPendientes } from "@/server/webhooks/eventos";
import { procesarEvento } from "@/server/webhooks/worker";
import { procesarFuente } from "@/server/webhooks/procesar";
import { resolverOrganizacion } from "@/server/webhooks/organizacion";
import { recibirEvento } from "@/server/webhooks/recibir";

const ENV_ORIGINAL = { ...process.env };

function registerMockEvolutionOrg(params: {
  orgId: string;
  instanceName: string;
  instanceId?: string | null;
  token?: string;
  webhookSecret?: string;
  status?: string;
}) {
  const encToken = encryptSecret(params.token ?? `tok-${params.orgId}`);
  const encSecret = encryptSecret(params.webhookSecret ?? `sec-${params.orgId}`);
  h.evoCreds.set(params.orgId, {
    id: `ecred_${params.orgId}`,
    organizationId: params.orgId,
    instanceName: params.instanceName,
    instanceId: params.instanceId === undefined ? `uuid-${params.orgId}` : params.instanceId,
    phoneNumber: null,
    profileName: null,
    ownerJid: null,
    tokenCipher: encToken.cipher,
    tokenIv: encToken.iv,
    tokenTag: encToken.tag,
    webhookSecretCipher: encSecret.cipher,
    webhookSecretIv: encSecret.iv,
    webhookSecretTag: encSecret.tag,
    status: params.status ?? "connecting",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

function makeWebhookRequest(
  token: string,
  body: string | object,
  headers: Record<string, string> = {}
) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  return new Request(`https://crm.ejemplo.test/api/webhooks/evolution/${token}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body: raw,
  });
}

beforeAll(() => {
  process.env.APP_BASE_URL = "https://crm.ejemplo.test";
  process.env.DATABASE_URL = "postgresql://t:t@localhost:5432/t";
  process.env.BETTER_AUTH_SECRET = "secret-de-test-suficiente-123";
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 31).toString("base64");
  process.env.META_WEBHOOK_VERIFY_TOKEN = "meta-verify-secret-xyz";
  process.env.EVOLUTION_WEBHOOK_TOKEN = "evo-route-token-seguro";
  process.env.EVOLUTION_API_KEY = "evo-global-api-key-no-exponer";
  process.env.EVOLUTION_API_URL = "https://evo.ejemplo.test";
});

beforeEach(() => {
  process.env.EVOLUTION = "on";
  process.env.EVOLUTION_WEBHOOK_TOKEN = "evo-route-token-seguro";
  process.env.EVOLUTION_API_KEY = "evo-global-api-key-no-exponer";
  h.afterCallbacks.length = 0;
  h.publishedEvents.length = 0;
  h.evoCreds.clear();
  h.metaCreds.clear();
  h.contacts.clear();
  h.conversations.clear();
  h.messages.clear();
  h.mediaAssets.clear();
  h.webhookEvents.clear();
  h.reactions.clear();
  h.agentProfiles.clear();
  h.dispatched.length = 0;
  h.failNextCredLookup = false;
  h.failNextWebhookInsert = false;
  h.failNextMediaAssetInsert = false;
  h.failNextConversationUpdate = false;
  h.failOnLeadActivityOnce = false;
  h.leadActivityCalls = 0;
  resetEvolutionConnectionWatermarksForTests();
});

afterEach(() => {
  process.env = { ...ENV_ORIGINAL };
  process.env.APP_BASE_URL = "https://crm.ejemplo.test";
  process.env.DATABASE_URL = "postgresql://t:t@localhost:5432/t";
  process.env.BETTER_AUTH_SECRET = "secret-de-test-suficiente-123";
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 31).toString("base64");
  process.env.META_WEBHOOK_VERIFY_TOKEN = "meta-verify-secret-xyz";
  process.env.EVOLUTION_WEBHOOK_TOKEN = "evo-route-token-seguro";
  process.env.EVOLUTION_API_KEY = "evo-global-api-key-no-exponer";
  process.env.EVOLUTION_API_URL = "https://evo.ejemplo.test";
  vi.restoreAllMocks();
});

describe("A. Seguridad del endpoint POST /api/webhooks/evolution/[webhookToken]", () => {
  it("con EVOLUTION=off responde 404 sin cuerpo ni acceso a BD", async () => {
    process.env.EVOLUTION = "off";
    registerMockEvolutionOrg({ orgId: "org_a", instanceName: "vocero_org_a_1234" });

    const res = await evolutionWebhookPost(
      makeWebhookRequest(
        "evo-route-token-seguro",
        { event: "messages.upsert", instance: "vocero_org_a_1234", data: {} },
        { "x-vocero-webhook-secret": "sec-org_a" }
      ),
      { params: Promise.resolve({ webhookToken: "evo-route-token-seguro" }) }
    );
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("");
    expect(h.webhookEvents.size).toBe(0);
  });

  it("rechaza token de ruta incorrecto o reutilización de tokens de Meta / EVOLUTION_API_KEY", async () => {
    registerMockEvolutionOrg({ orgId: "org_a", instanceName: "vocero_org_a_1234" });

    for (const badToken of [
      "token-invalido",
      process.env.META_WEBHOOK_VERIFY_TOKEN!,
      process.env.EVOLUTION_API_KEY!,
    ]) {
      const res = await evolutionWebhookPost(
        makeWebhookRequest(
          badToken,
          { event: "messages.upsert", instance: "vocero_org_a_1234", data: {} },
          { "x-vocero-webhook-secret": "sec-org_a" }
        ),
        { params: Promise.resolve({ webhookToken: badToken }) }
      );
      expect(res.status).toBe(404);
    }
  });

  it("rechaza secreto individual inválido, ausente, de otra org o apikey del body (401)", async () => {
    registerMockEvolutionOrg({
      orgId: "org_a",
      instanceName: "vocero_org_a_1234",
      webhookSecret: "sec-org-a-seguro",
    });
    registerMockEvolutionOrg({
      orgId: "org_b",
      instanceName: "vocero_org_b_5678",
      webhookSecret: "sec-org-b-distinto",
    });

    const payload = {
      event: "messages.upsert",
      instance: "vocero_org_a_1234",
      organizationId: "org_b",
      apikey: process.env.EVOLUTION_API_KEY,
      data: { key: { id: "m1", remoteJid: "5215511112222@s.whatsapp.net", fromMe: false } },
    };

    for (const headers of [
      {},
      { "x-vocero-webhook-secret": "incorrecto" },
      { "x-vocero-webhook-secret": "sec-org-b-distinto" },
      { "x-vocero-webhook-secret": process.env.EVOLUTION_API_KEY! },
      { authorization: `Bearer ${process.env.EVOLUTION_API_KEY!}` },
    ] as Array<Record<string, string>>) {
      const res = await evolutionWebhookPost(
        makeWebhookRequest("evo-route-token-seguro", payload, headers),
        { params: Promise.resolve({ webhookToken: "evo-route-token-seguro" }) }
      );
      expect(res.status).toBe(401);
      expect(h.webhookEvents.size).toBe(0);
    }

    // Instancia desconocida también responde 401 sin enumeración ni persistencia
    const unknownRes = await evolutionWebhookPost(
      makeWebhookRequest(
        "evo-route-token-seguro",
        { event: "messages.upsert", instance: "vocero_desconocida_1", data: {} },
        { "x-vocero-webhook-secret": "sec-org-a-seguro" }
      ),
      { params: Promise.resolve({ webhookToken: "evo-route-token-seguro" }) }
    );
    expect(unknownRes.status).toBe(401);
    expect(h.webhookEvents.size).toBe(0);
  });

  it("acepta Bearer o x-vocero-webhook-secret y rechaza instanceId inconsistente (401), JSON roto (400) y >1 MiB (413)", async () => {
    registerMockEvolutionOrg({
      orgId: "org_a",
      instanceName: "vocero_org_a_1234",
      instanceId: "uuid-real-a",
      webhookSecret: "sec-org-a-seguro",
    });

    const badJson = await evolutionWebhookPost(
      makeWebhookRequest("evo-route-token-seguro", "{no-json", {
        "x-vocero-webhook-secret": "sec-org-a-seguro",
      }),
      { params: Promise.resolve({ webhookToken: "evo-route-token-seguro" }) }
    );
    expect(badJson.status).toBe(400);

    const badEnvelope = await evolutionWebhookPost(
      makeWebhookRequest(
        "evo-route-token-seguro",
        { event: "messages.upsert", instance: "nombre con espacios" },
        { "x-vocero-webhook-secret": "sec-org-a-seguro" }
      ),
      { params: Promise.resolve({ webhookToken: "evo-route-token-seguro" }) }
    );
    expect(badEnvelope.status).toBe(400);

    const tooBig = await evolutionWebhookPost(
      makeWebhookRequest(
        "evo-route-token-seguro",
        JSON.stringify({
          event: "messages.upsert",
          instance: "vocero_org_a_1234",
          data: { pad: "x".repeat(1024 * 1024 + 64) },
        }),
        { "x-vocero-webhook-secret": "sec-org-a-seguro" }
      ),
      { params: Promise.resolve({ webhookToken: "evo-route-token-seguro" }) }
    );
    expect(tooBig.status).toBe(413);

    const badInstanceId = await evolutionWebhookPost(
      makeWebhookRequest(
        "evo-route-token-seguro",
        {
          event: "messages.upsert",
          instance: "vocero_org_a_1234",
          instanceId: "uuid-suplantado",
          data: {},
        },
        { authorization: "Bearer sec-org-a-seguro" }
      ),
      { params: Promise.resolve({ webhookToken: "evo-route-token-seguro" }) }
    );
    expect(badInstanceId.status).toBe(401);

    const validBearer = await evolutionWebhookPost(
      makeWebhookRequest(
        "evo-route-token-seguro",
        {
          event: "messages.upsert",
          instance: "vocero_org_a_1234",
          instanceId: "uuid-real-a",
          data: {
            key: { id: "BAE_OK_1", remoteJid: "5215512345678@s.whatsapp.net", fromMe: false },
            message: { conversation: "Hola desde Bearer" },
          },
        },
        { authorization: "Bearer sec-org-a-seguro" }
      ),
      { params: Promise.resolve({ webhookToken: "evo-route-token-seguro" }) }
    );
    expect(validBearer.status).toBe(200);
    expect(h.webhookEvents.size).toBe(1);
    const savedEvent = [...h.webhookEvents.values()][0]!;
    expect(savedEvent.fuente).toBe("evolution");
    expect(savedEvent.organizationId).toBe("org_a");
  });

  it("no filtra secretos en logs ni en respuestas HTTP y bloquea resolverOrganizacion para instancias desconocidas", async () => {
    const logs: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((...a) => logs.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a) => logs.push(a.join(" ")));

    registerMockEvolutionOrg({
      orgId: "org_a",
      instanceName: "vocero_org_a_1234",
      token: "inst-tok-secreto-xyz",
      webhookSecret: "wh-secret-xyz",
    });

    const res401 = await evolutionWebhookPost(
      makeWebhookRequest(
        "evo-route-token-seguro",
        { event: "messages.upsert", instance: "vocero_org_a_1234", data: {} },
        { "x-vocero-webhook-secret": "bad" }
      ),
      { params: Promise.resolve({ webhookToken: "evo-route-token-seguro" }) }
    );
    const bodyText = await res401.text();

    const rejectedDirect = await recibirEvento(
      "evolution",
      { event: "messages.upsert", instance: "inst_desconocida_1", data: {} },
      "{}",
      "evolution-webhook"
    );
    expect(rejectedDirect.status).toBe(401);
    expect(h.afterCallbacks).toHaveLength(0);

    const combined = `${bodyText} ${logs.join(" ")}`;
    expect(combined).not.toContain("evo-route-token-seguro");
    expect(combined).not.toContain("evo-global-api-key-no-exponer");
    expect(combined).not.toContain("inst-tok-secreto-xyz");
    expect(combined).not.toContain("wh-secret-xyz");
  });
});

describe("B. Persistencia durable, deduplicación, concurrencia y contrato remoto", () => {
  it("devuelve 503 si falla Postgres al consultar instancia o al guardar evento sin procesar", async () => {
    registerMockEvolutionOrg({
      orgId: "org_a",
      instanceName: "vocero_org_a_1234",
      webhookSecret: "sec-org-a",
    });

    h.failNextCredLookup = true;
    const resDbDown = await evolutionWebhookPost(
      makeWebhookRequest(
        "evo-route-token-seguro",
        { event: "messages.upsert", instance: "vocero_org_a_1234", data: {} },
        { "x-vocero-webhook-secret": "sec-org-a" }
      ),
      { params: Promise.resolve({ webhookToken: "evo-route-token-seguro" }) }
    );
    expect(resDbDown.status).toBe(503);
    expect(h.afterCallbacks).toHaveLength(0);

    h.failNextWebhookInsert = true;
    const resInsertFail = await evolutionWebhookPost(
      makeWebhookRequest(
        "evo-route-token-seguro",
        { event: "messages.upsert", instance: "vocero_org_a_1234", data: {} },
        { "x-vocero-webhook-secret": "sec-org-a" }
      ),
      { params: Promise.resolve({ webhookToken: "evo-route-token-seguro" }) }
    );
    expect(resInsertFail.status).toBe(503);
    expect(h.afterCallbacks).toHaveLength(0);
  });

  it("resuelve organizationId exclusivamente desde instanceName y deduplica entregas repetidas/simultáneas", async () => {
    registerMockEvolutionOrg({
      orgId: "org_a",
      instanceName: "vocero_org_a_1234",
      webhookSecret: "sec-org-a",
    });

    // Ignora organizationId malicioso en payload
    const resolvedOrg = await resolverOrganizacion("evolution", {
      event: "messages.upsert",
      instance: "vocero_org_a_1234",
      organizationId: "org_victima",
      data: {},
    });
    expect(resolvedOrg).toBe("org_a");

    const body = {
      event: "messages.upsert",
      instance: "vocero_org_a_1234",
      data: {
        key: { id: "BAE_DUP_1", remoteJid: "5215510002000@s.whatsapp.net", fromMe: false },
        pushName: "Carlos",
        message: { conversation: "Hola" },
        messageTimestamp: 1730000000,
      },
    };

    const [r1, r2] = await Promise.all([
      evolutionWebhookPost(
        makeWebhookRequest("evo-route-token-seguro", body, {
          "x-vocero-webhook-secret": "sec-org-a",
        }),
        { params: Promise.resolve({ webhookToken: "evo-route-token-seguro" }) }
      ),
      evolutionWebhookPost(
        makeWebhookRequest("evo-route-token-seguro", body, {
          "x-vocero-webhook-secret": "sec-org-a",
        }),
        { params: Promise.resolve({ webhookToken: "evo-route-token-seguro" }) }
      ),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(h.webhookEvents.size).toBe(1);
    expect(h.afterCallbacks).toHaveLength(1);

    await h.afterCallbacks[0]!();
    // Re-procesamiento simultáneo del mismo mensaje por distinto webhook payload (distinta huella, mismo key.id)
    await Promise.all([
      procesarFuente("evolution", body),
      procesarFuente("evolution", body),
    ]);

    expect(h.messages.size).toBe(1);
    const savedMsg = [...h.messages.values()][0]!;
    expect(savedMsg.waMessageId).toBe(evolutionScopedMessageId("org_a", "BAE_DUP_1"));
  });

  it("reintento tras fallo en procesamiento y construcción segura del contrato webhook/set (sin llamada HTTP remota)", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const cfg = buildEvolutionWebhookConfig({
      appBaseUrl: "https://crm.ejemplo.test/",
      webhookToken: "evo-route-token-seguro",
      webhookSecret: "sec-instancia-1",
    });
    expect(cfg).toEqual({
      enabled: true,
      url: "https://crm.ejemplo.test/api/webhooks/evolution/evo-route-token-seguro",
      byEvents: false,
      base64: false,
      headers: { "x-vocero-webhook-secret": "sec-instancia-1" },
      events: [
        "MESSAGES_UPSERT",
        "MESSAGES_UPDATE",
        "MESSAGES_EDITED",
        "CONNECTION_UPDATE",
        "QRCODE_UPDATED",
        "CONTACTS_UPSERT",
        "CONTACTS_UPDATE",
      ],
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Evento desconocido se ignora sin lanzar error (no genera reintentos infinitos)
    registerMockEvolutionOrg({ orgId: "org_a", instanceName: "vocero_org_a_1234" });
    await expect(
      procesarFuente("evolution", {
        event: "application.startup",
        instance: "vocero_org_a_1234",
        data: {},
      })
    ).resolves.toBeUndefined();
  });
});

describe("C. Normalización de eventos, tipos de mensaje, JID y LID", () => {
  it("normaliza texto, botones, media, ubicación, vCard, reacción, edición, citas y protocolo", () => {
    expect(normalizeEvolutionEventName("MESSAGES_UPSERT")).toBe("messages.upsert");
    expect(normalizeEvolutionEventName("messages.edited")).toBe("messages.edited");
    expect(normalizeEvolutionEventName("unknown.event")).toBeNull();

    const parsedVcard = parseVcardContact(
      "BEGIN:VCARD\nVERSION:3.0\nFN:Ana López\nTEL;waid=5215512345678:+52 55 1234 5678\nEND:VCARD",
      null
    );
    expect(parsedVcard).toEqual({
      name: { formatted_name: "Ana López" },
      phones: [{ phone: "+52 55 1234 5678" }],
    });

    const actions = normalizeEvolutionMessagesUpsert([
      {
        key: { id: "M_EXT", remoteJid: "5215512345678:2@s.whatsapp.net", fromMe: false },
        pushName: "Luis",
        messageTimestamp: 1730000100,
        message: {
          ephemeralMessage: {
            message: {
              extendedTextMessage: {
                text: "Te cito este mensaje",
                contextInfo: { stanzaId: "M_PREV" },
              },
            },
          },
        },
      },
      {
        key: { id: "M_IMG", remoteJid: "5215512345678@s.whatsapp.net", fromMe: false },
        message: {
          imageMessage: {
            mimetype: "image/jpeg",
            caption: "Foto del medidor",
            url: "https://url-arbitraria-que-no-se-descarga.test/img.enc",
          },
        },
      },
      {
        key: { id: "M_PTT", remoteJid: "5215512345678@s.whatsapp.net", fromMe: false },
        message: {
          audioMessage: { mimetype: "audio/ogg; codecs=opus", ptt: true },
        },
      },
      {
        key: { id: "M_LOC", remoteJid: "5215512345678@s.whatsapp.net", fromMe: false },
        message: {
          locationMessage: { degreesLatitude: 19.4326, degreesLongitude: -99.1332, name: "CDMX" },
        },
      },
      {
        key: { id: "M_BTN", remoteJid: "5215512345678@s.whatsapp.net", fromMe: false },
        message: {
          buttonsResponseMessage: { selectedDisplayText: "Sí, confirmar" },
        },
      },
      {
        key: { id: "M_PROTO", remoteJid: "5215512345678@s.whatsapp.net", fromMe: false },
        message: {
          protocolMessage: { type: 5 },
        },
      },
      {
        key: { id: "M_POLL", remoteJid: "5215512345678@s.whatsapp.net", fromMe: false },
        message: {
          pollCreationMessage: { name: "¿Qué horario?" },
        },
      },
    ]);

    expect(actions[0]).toMatchObject({
      kind: "message",
      type: "text",
      text: "Te cito este mensaje",
      replyToKeyId: "M_PREV",
      identity: { identity: "525512345678", phone: "525512345678" },
    });
    expect(actions[1]).toMatchObject({
      kind: "message",
      type: "image",
      media: {
        kind: "image",
        waMediaId: "evo:M_IMG",
        caption: "Foto del medidor",
        fetchStatus: "pending",
      },
    });
    // Verifica que no guardamos URL arbitraria en payload de media
    if (actions[1]?.kind === "message") {
      expect(JSON.stringify(actions[1].media?.payload)).not.toContain("url-arbitraria");
    }
    expect(actions[2]).toMatchObject({
      kind: "message",
      type: "audio",
      media: {
        kind: "audio",
        payload: expect.objectContaining({ ptt: true }),
      },
    });
    expect(actions[3]).toMatchObject({
      kind: "message",
      type: "location",
      media: {
        kind: "location",
        fetchStatus: "available",
        payload: { latitude: 19.4326, longitude: -99.1332, name: "CDMX" },
      },
    });
    expect(actions[4]).toMatchObject({
      kind: "message",
      type: "text",
      text: "Sí, confirmar",
    });
    expect(actions[5]).toEqual({ kind: "ignore", reason: "protocol_message" });
    expect(actions[6]).toMatchObject({ kind: "sin_vista", type: "pollCreationMessage" });
  });

  it("maneja @lid con alternativa, @lid sin teléfono sin inventar número e ignora grupos/status/newsletters", () => {
    const lidWithAlt = normalizeEvolutionJid({
      remoteJid: "123456789012345@lid",
      remoteJidAlt: "5215598765432@s.whatsapp.net",
    });
    expect(lidWithAlt).toEqual({
      kind: "individual",
      rawJid: "123456789012345@lid",
      isLid: true,
      lidId: "123456789012345",
      phone: "525598765432",
      identity: "525598765432",
      waUserId: "lid:123456789012345",
    });

    const lidUnresolved = normalizeEvolutionJid({
      remoteJid: "99887766554433@lid",
    });
    expect(lidUnresolved).toEqual({
      kind: "individual",
      rawJid: "99887766554433@lid",
      isLid: true,
      lidId: "99887766554433",
      phone: null,
      identity: "lid:99887766554433",
      waUserId: "lid:99887766554433",
    });

    expect(normalizeEvolutionJid({ remoteJid: "12036300123@g.us" }).kind).toBe("ignored");
    expect(normalizeEvolutionJid({ remoteJid: "status@broadcast" }).kind).toBe("ignored");
    expect(normalizeEvolutionJid({ remoteJid: "12345@newsletter" }).kind).toBe("ignored");
  });
});

describe("C.1 QA 6.5.2 — Citas en contextInfo del registro Evolution", () => {
  const item = {
    key: { id: "QA_CITA_1", remoteJid: "5215512345678@s.whatsapp.net", fromMe: false },
    message: { conversation: "Respuesta de prueba" },
    contextInfo: {
      stanzaId: "QA_PREV",
      participant: "JID_PRIVADO_NO_PERSISTIR",
      quotedMessage: { conversation: "CONTENIDO_CITADO_NO_PERSISTIR" },
      mediaKey: "LLAVE_PRIVADA_NO_PERSISTIR",
    },
  };

  it.each([
    ["registro único", item],
    ["lista de registros", [item]],
    ["lista messages", { messages: [item] }],
  ])("sanitiza únicamente stanzaId y normaliza la cita: %s", (_label, data) => {
    const clean = sanitizeEvolutionWebhookPayload({
      event: "messages.upsert", instance: "vocero_cita_qa", data,
    });
    const dumped = JSON.stringify(clean);
    expect(dumped).toContain("QA_PREV");
    expect(dumped).not.toContain("JID_PRIVADO_NO_PERSISTIR");
    expect(dumped).not.toContain("CONTENIDO_CITADO_NO_PERSISTIR");
    expect(dumped).not.toContain("LLAVE_PRIVADA_NO_PERSISTIR");
    expect(normalizeEvolutionMessagesUpsert(clean.data)).toEqual([
      expect.objectContaining({ kind: "message", text: "Respuesta de prueba", replyToKeyId: "QA_PREV" }),
    ]);
  });

  it("conserva precedencia de una cita interna sobre el contexto del registro", () => {
    const clean = sanitizeEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: "vocero_cita_qa",
      data: {
        ...item,
        message: {
          extendedTextMessage: { text: "Respuesta", contextInfo: { stanzaId: "INTERNO" } },
        },
      },
    });
    expect(normalizeEvolutionMessagesUpsert(clean.data)[0]).toMatchObject({ replyToKeyId: "INTERNO" });
  });

  it("no inventa citas con campos ausentes, vacíos o de tipo incorrecto", () => {
    for (const contextInfo of [null, {}, { stanzaId: "" }, { stanzaId: "  " }, { stanzaId: 123 }, { forwarded: true }]) {
      const clean = sanitizeEvolutionWebhookPayload({
        event: "messages.upsert", instance: "vocero_cita_qa", data: { ...item, contextInfo },
      });
      expect(normalizeEvolutionMessagesUpsert(clean.data)[0]).toMatchObject({
        kind: "message", replyToKeyId: null,
      });
    }
  });

  it("no habilita citas ni contenido en viewOnce", () => {
    const clean = sanitizeEvolutionWebhookPayload({
      event: "messages.upsert", instance: "vocero_cita_qa",
      data: {
        ...item,
        message: { viewOnceMessageV2: { message: { imageMessage: { caption: "VISTA_PRIVADA" } } } },
      },
    });
    expect(JSON.stringify(clean)).not.toContain("VISTA_PRIVADA");
    expect(normalizeEvolutionMessagesUpsert(clean.data)[0]).toMatchObject({
      kind: "sin_vista", replyToKeyId: null,
    });
  });

  it("persiste mediante webhook autenticado el identificador citado con ámbito de organización", async () => {
    const orgId = "org_cita_qa";
    const instance = "vocero_cita_qa";
    const secret = "secret-cita-qa";
    registerMockEvolutionOrg({ orgId, instanceName: instance, webhookSecret: secret, status: "connected" });
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance,
      data: {
        key: { ...item.key, id: "QA_PREV", fromMe: true },
        message: { conversation: "Mensaje original" },
      },
    });

    const res = await evolutionWebhookPost(
      makeWebhookRequest("evo-route-token-seguro", {
        event: "messages.upsert", instance, data: item,
      }, { "x-vocero-webhook-secret": secret }),
      { params: Promise.resolve({ webhookToken: "evo-route-token-seguro" }) }
    );
    expect(res.status).toBe(200);
    expect(h.webhookEvents.size).toBe(1);
    const event = [...h.webhookEvents.values()][0]!;
    expect(JSON.stringify(event.payload)).not.toContain("CONTENIDO_CITADO_NO_PERSISTIR");
    for (const cb of h.afterCallbacks) await cb();

    const original = [...h.messages.values()].find((m) => m.waMessageId === evolutionScopedMessageId(orgId, "QA_PREV"));
    const reply = [...h.messages.values()].find((m) => m.waMessageId === evolutionScopedMessageId(orgId, "QA_CITA_1"));
    expect(original).toBeDefined();
    expect(reply).toMatchObject({
      organizationId: orgId, direction: "in",
      conversationId: original?.conversationId,
      replyToWaMessageId: original?.waMessageId,
    });
    expect(h.messages.size).toBe(2);
  });
});

describe("D. Integración con Vocero, aislamiento, fromMe, estados y protección IA/Meta", () => {
  it("crea contacto, reutiliza conversación, reconcilia LID y respeta nameSource manual", async () => {
    registerMockEvolutionOrg({ orgId: "org_a", instanceName: "vocero_org_a_1234" });

    // 1. Llega primero solo como @lid sin número
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: "vocero_org_a_1234",
      data: {
        key: { id: "LID_1", remoteJid: "777888999@lid", fromMe: false },
        pushName: "Cliente LID",
        message: { conversation: "Hola desde LID" },
      },
    });
    expect(h.contacts.size).toBe(1);
    const contact = [...h.contacts.values()][0]!;
    expect(contact.waIdentity).toBe("lid:777888999");
    expect(contact.phone).toBeNull();
    expect(contact.waUserId).toBe("lid:777888999");
    expect(h.conversations.size).toBe(1);

    // Operador renombra manualmente el contacto
    contact.name = "Cliente VIP Manual";
    contact.nameSource = "manual";

    // 2. Llega otro mensaje con @lid + senderPn resoluble -> reconcilia al MISMO contacto y respeta nombre manual
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: "vocero_org_a_1234",
      data: {
        key: { id: "LID_2", remoteJid: "777888999@lid", fromMe: false },
        senderPn: "5215544332211",
        pushName: "Otro Nombre WA",
        message: { conversation: "Segundo mensaje" },
      },
    });
    expect(h.contacts.size).toBe(1);
    expect(h.conversations.size).toBe(1);
    expect(contact.phone).toBe("525544332211");
    expect(contact.name).toBe("Cliente VIP Manual");
    expect(h.messages.size).toBe(2);
    // Protección IA Fase 3: jamás dispara despacho ni Meta en mensajes Evolution
    expect(h.dispatched).toHaveLength(0);
  });

  it("fromMe pausa la IA sin bucle y messages.update actualiza estados de forma monotónica sin afectar otra org", async () => {
    registerMockEvolutionOrg({ orgId: "org_a", instanceName: "vocero_org_a_1234" });
    registerMockEvolutionOrg({ orgId: "org_b", instanceName: "vocero_org_b_5678" });

    // Mismo key.id en org_a y org_b no colisionan
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: "vocero_org_a_1234",
      data: {
        key: { id: "SHARED_KEY_1", remoteJid: "5215511112222@s.whatsapp.net", fromMe: false },
        pushName: "Contacto A",
        message: { conversation: "Mensaje org A" },
      },
    });
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: "vocero_org_b_5678",
      data: {
        key: { id: "SHARED_KEY_1", remoteJid: "5215511112222@s.whatsapp.net", fromMe: false },
        pushName: "Contacto B",
        message: { conversation: "Mensaje org B" },
      },
    });
    expect(h.messages.size).toBe(2);

    // Eco manual fromMe: true en org_a (crea saliente manual y pausa IA)
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: "vocero_org_a_1234",
      data: {
        key: { id: "ECHO_1", remoteJid: "5215511112222@s.whatsapp.net", fromMe: true },
        pushName: "Negocio Pro",
        message: { conversation: "Te respondo desde el teléfono" },
        messageTimestamp: 1730000200,
      },
    });
    const convA = [...h.conversations.values()].find((c) => c.organizationId === "org_a")!;
    expect(convA.aiEnabled).toBe(false);
    expect(convA.handoffReason).toBe("manual_reply");
    // pushName de fromMe no pisó el nombre del cliente
    const contactA = h.contacts.get(convA.contactId)!;
    expect(contactA.name).toBe("Contacto A");

    // Estado READ luego DELIVERY_ACK fuera de orden -> nunca degrada de read a delivered
    await processEvolutionWebhookPayload({
      event: "messages.update",
      instance: "vocero_org_a_1234",
      data: [
        { key: { id: "ECHO_1", remoteJid: "5215511112222@s.whatsapp.net" }, update: { status: "READ" } },
        { key: { id: "ECHO_1", remoteJid: "5215511112222@s.whatsapp.net" }, update: { status: "DELIVERY_ACK" } },
      ],
    });
    const echoMsg = [...h.messages.values()].find(
      (m) => m.waMessageId === evolutionScopedMessageId("org_a", "ECHO_1")
    )!;
    expect(echoMsg.status).toBe("read");

    // Reacción y edición del mismo mensaje compartido por key.id sin deduplicarse incorrectamente
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: "vocero_org_a_1234",
      data: {
        key: { id: "REACT_1", remoteJid: "5215511112222@s.whatsapp.net", fromMe: false },
        message: {
          reactionMessage: {
            key: { id: "SHARED_KEY_1", remoteJid: "5215511112222@s.whatsapp.net", fromMe: false },
            text: "👍",
          },
        },
      },
    });
    expect(h.reactions.size).toBe(1);

    await processEvolutionWebhookPayload({
      event: "messages.edited",
      instance: "vocero_org_a_1234",
      data: {
        key: { id: "EDIT_1", remoteJid: "5215511112222@s.whatsapp.net", fromMe: false },
        messageTimestamp: 1730000300,
        message: {
          protocolMessage: {
            type: 14,
            key: { id: "SHARED_KEY_1" },
            editedMessage: { conversation: "Mensaje org A editado" },
          },
        },
      },
    });
    const editedMsg = [...h.messages.values()].find(
      (m) => m.waMessageId === evolutionScopedMessageId("org_a", "SHARED_KEY_1")
    )!;
    expect(editedMsg.text).toBe("Mensaje org A editado");
    expect(editedMsg.originalText).toBe("Mensaje org A");
  });

  it("contacts.upsert/update no crean conversaciones vacías, connection.update respeta estados y send/media no usan Meta", async () => {
    registerMockEvolutionOrg({
      orgId: "org_a",
      instanceName: "vocero_org_a_1234",
      status: "connecting",
    });

    await processEvolutionWebhookPayload({
      event: "contacts.upsert",
      instance: "vocero_org_a_1234",
      data: [
        { id: "5215533334444@s.whatsapp.net", pushName: "Solo Agenda" },
        { id: "12036300000@g.us", pushName: "Grupo Ignorado" },
      ],
    });
    expect(h.contacts.size).toBe(1);
    expect(h.conversations.size).toBe(0);
    expect(h.messages.size).toBe(0);
    expect(h.leadActivityCalls).toBe(0);

    await processEvolutionWebhookPayload({
      event: "connection.update",
      instance: "vocero_org_a_1234",
      data: { state: "open", wuid: "5215588887777@s.whatsapp.net" },
    });
    expect(h.evoCreds.get("org_a")?.status).toBe("connected");
    expect(h.evoCreds.get("org_a")?.phoneNumber).toBe("525588887777");

    await processEvolutionWebhookPayload({
      event: "connection.update",
      instance: "vocero_org_a_1234",
      data: { state: "close", statusReason: 401 },
    });
    expect(h.evoCreds.get("org_a")?.status).toBe("reconnect_required");

    // Organización Evolution no dispara envíos por Meta ni descargas contra Graph API
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const ct = [...h.contacts.values()][0]!;
    h.conversations.set("cv_evo_1", {
      id: "cv_evo_1",
      organizationId: "org_a",
      contactId: ct.id,
      channel: "whatsapp",
      channelThreadRef: null,
      aiEnabled: true,
      handoffAt: null,
      handoffReason: null,
      isTest: false,
      unreadCount: 0,
      lastInboundAt: new Date(),
      lastMessageAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await expect(
      sendText({
        organizationId: "org_a",
        conversationId: "cv_evo_1",
        text: "Intento saliente en Fase 3",
      })
    ).rejects.toBeInstanceOf(SendError);

    h.mediaAssets.set("ma_evo_1", {
      id: "ma_evo_1",
      organizationId: "org_a",
      kind: "image",
      waMediaId: "evo:IMG_KEY_1",
      mimeType: "image/jpeg",
      fileName: null,
      fileSize: null,
      caption: null,
      payload: { evolutionKey: { id: "IMG_KEY_1" } },
      storagePath: null,
      fetchStatus: "pending",
      fetchError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    expect(await ensureAssetAvailable("org_a", "ma_evo_1")).toBeNull();
    expect(h.mediaAssets.get("ma_evo_1")?.fetchStatus).toBe("pending");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("E. Fase 3.1 — Sanitización antes de persistir, _voceroAuth, instancias obsoletas y viewOnce", () => {
  it("elimina secretos, apikey, destination, server_url, headers, QR/base64 y mediaKey antes de guardar en webhook_event", async () => {
    registerMockEvolutionOrg({
      orgId: "org_san",
      instanceName: "vocero_san_1",
      instanceId: "uuid-san-1",
      webhookSecret: "sec-san-1",
    });

    const dirtyPayload = {
      event: "messages.upsert",
      instance: "vocero_san_1",
      instanceId: "uuid-san-1",
      date_time: "2026-11-30T20:00:00Z",
      apikey: "EVO_INSTANCE_APIKEY_SENSIBLE",
      server_url: "https://evo.interno:8080",
      destination: "https://crm.ejemplo.test/api/webhooks/evolution/evo-route-token-seguro?token=leak",
      sender: "5215500001111@s.whatsapp.net",
      _voceroAuth: {
        credentialId: "FORGED_CRED",
        organizationId: "org_victim",
        instanceName: "forged",
      },
      data: {
        key: { id: "SAN_MSG_1", remoteJid: "5215511112222@s.whatsapp.net", fromMe: false },
        pushName: "Cliente Seguro",
        messageTimestamp: 1730000001,
        apikey: "ANOTHER_KEY",
        headers: { authorization: "Bearer SECRET_HEADER" },
        base64: "AAAABBBBCCCC_BASE64_PESADO",
        pairingCode: "PAIR-1234",
        message: {
          imageMessage: {
            mimetype: "image/jpeg",
            caption: "Foto segura",
            mediaKey: "MEDIA_KEY_SECRETA",
            url: "https://mmg.whatsapp.net/secret/enc",
            directPath: "/v/t62.123",
            jpegThumbnail: "THUMB_BASE64_SECRETO",
            fileLength: 1024,
          },
        },
      },
    };

    const res = await evolutionWebhookPost(
      makeWebhookRequest("evo-route-token-seguro", dirtyPayload, {
        "x-vocero-webhook-secret": "sec-san-1",
      }),
      { params: Promise.resolve({ webhookToken: "evo-route-token-seguro" }) }
    );
    expect(res.status).toBe(200);
    expect(h.webhookEvents.size).toBe(1);

    const saved = [...h.webhookEvents.values()][0]!;
    const dumped = JSON.stringify(saved.payload);

    expect(dumped).not.toContain("EVO_INSTANCE_APIKEY_SENSIBLE");
    expect(dumped).not.toContain("ANOTHER_KEY");
    expect(dumped).not.toContain("https://evo.interno:8080");
    expect(dumped).not.toContain("evo-route-token-seguro");
    expect(dumped).not.toContain("SECRET_HEADER");
    expect(dumped).not.toContain("AAAABBBBCCCC_BASE64_PESADO");
    expect(dumped).not.toContain("PAIR-1234");
    expect(dumped).not.toContain("MEDIA_KEY_SECRETA");
    expect(dumped).not.toContain("https://mmg.whatsapp.net/secret/enc");
    expect(dumped).not.toContain("/v/t62.123");
    expect(dumped).not.toContain("THUMB_BASE64_SECRETO");
    expect(dumped).not.toContain("FORGED_CRED");
    expect(dumped).not.toContain("org_victim");

    const auth = extractVerifiedEvolutionAuthMeta(saved.payload);
    expect(auth).not.toBeNull();
    expect(auth?.credentialId).toBe("ecred_org_san");
    expect(auth?.organizationId).toBe("org_san");
    expect(auth?.instanceName).toBe("vocero_san_1");
    expect(auth?.instanceId).toBe("uuid-san-1");

    // Ejecutar after() debe procesar la imagen y dejar media_asset pending sin llaves descargables
    for (const cb of h.afterCallbacks) await cb();
    expect(h.messages.size).toBe(1);
    const asset = [...h.mediaAssets.values()][0]!;
    expect(asset.waMediaId).toBe("evo:SAN_MSG_1");
    expect(asset.fetchStatus).toBe("pending");
    expect(JSON.stringify(asset.payload)).not.toContain("MEDIA_KEY_SECRETA");
  });

  it("sanitiza QR/pairingCode en qrcode.updated antes de persistir", () => {
    const cleanQr = sanitizeEvolutionWebhookPayload({
      event: "qrcode.updated",
      instance: "vocero_qr_1",
      apikey: "GLOBAL_OR_INSTANCE_SECRET",
      destination: "https://evil.leak?token=abc",
      data: {
        qrcode: {
          code: "2@SECRET_QR_TOKEN",
          base64: "data:image/png;base64,SENSITIVE",
          pairingCode: "XYZ-987",
        },
      },
    });
    const text = JSON.stringify(cleanQr);
    expect(text).not.toContain("2@SECRET_QR_TOKEN");
    expect(text).not.toContain("SENSITIVE");
    expect(text).not.toContain("XYZ-987");
    expect(text).not.toContain("GLOBAL_OR_INSTANCE_SECRET");
    expect(text).not.toContain("evil.leak");
  });

  it("trata viewOnceMessage, viewOnceMessageV2, viewOnceMessageV2Extension y viewOnce:true como sin_vista sin descarga ni media_asset", async () => {
    registerMockEvolutionOrg({
      orgId: "org_vo",
      instanceName: "vocero_vo_1",
      instanceId: "uuid-vo-1",
      webhookSecret: "sec-vo-1",
    });

    const variants = [
      {
        id: "VO_1",
        message: {
          viewOnceMessage: {
            message: {
              imageMessage: {
                mimetype: "image/jpeg",
                caption: "Secreto 1",
                mediaKey: "K1",
                url: "https://cdn.ejemplo/1",
              },
            },
          },
        },
      },
      {
        id: "VO_2",
        message: {
          viewOnceMessageV2: {
            message: {
              videoMessage: {
                mimetype: "video/mp4",
                caption: "Secreto 2",
                mediaKey: "K2",
              },
            },
          },
        },
      },
      {
        id: "VO_3",
        message: {
          viewOnceMessageV2Extension: {
            message: {
              audioMessage: {
                mimetype: "audio/ogg",
                mediaKey: "K3",
              },
            },
          },
        },
      },
      {
        id: "VO_4",
        message: {
          imageMessage: {
            viewOnce: true,
            mimetype: "image/jpeg",
            caption: "Secreto 4",
            mediaKey: "K4",
          },
        },
      },
    ];

    for (const v of variants) {
      const actions = normalizeEvolutionMessagesUpsert({
        key: { id: v.id, remoteJid: "5215599990001@s.whatsapp.net", fromMe: false },
        message: v.message,
        messageTimestamp: 1730000100,
      });
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({
        kind: "sin_vista",
        type: "view_once",
        replyToKeyId: null,
      });

      const res = await evolutionWebhookPost(
        makeWebhookRequest(
          "evo-route-token-seguro",
          {
            event: "messages.upsert",
            instance: "vocero_vo_1",
            instanceId: "uuid-vo-1",
            data: {
              key: { id: v.id, remoteJid: "5215599990001@s.whatsapp.net", fromMe: false },
              message: v.message,
              messageTimestamp: 1730000100,
            },
          },
          { "x-vocero-webhook-secret": "sec-vo-1" }
        ),
        { params: Promise.resolve({ webhookToken: "evo-route-token-seguro" }) }
      );
      expect(res.status).toBe(200);
    }

    for (const cb of h.afterCallbacks) await cb();

    const dumpedEvents = JSON.stringify([...h.webhookEvents.values()].map((e) => e.payload));
    expect(dumpedEvents).not.toContain("Secreto 1");
    expect(dumpedEvents).not.toContain("Secreto 4");
    expect(dumpedEvents).not.toContain("https://cdn.ejemplo/1");

    expect(h.mediaAssets.size).toBe(0);
    expect(h.messages.size).toBe(4);
    for (const m of h.messages.values()) {
      expect(m.type).toBe("view_once");
      expect(m.text).toBeNull();
      expect(m.mediaAssetId).toBeNull();
    }
  });

  it("rechaza eventos pendientes si la instancia se eliminó o se recreó con el mismo instanceName (nuevo credentialId o instanceId)", async () => {
    registerMockEvolutionOrg({
      orgId: "org_recreate",
      instanceName: "vocero_reuso_1",
      instanceId: "uuid-antigua",
      webhookSecret: "sec-old",
    });

    const res = await evolutionWebhookPost(
      makeWebhookRequest(
        "evo-route-token-seguro",
        {
          event: "messages.upsert",
          instance: "vocero_reuso_1",
          instanceId: "uuid-antigua",
          data: {
            key: { id: "OLD_CONN_MSG", remoteJid: "5215500009999@s.whatsapp.net", fromMe: false },
            message: { conversation: "Evento de instancia vieja" },
          },
        },
        { "x-vocero-webhook-secret": "sec-old" }
      ),
      { params: Promise.resolve({ webhookToken: "evo-route-token-seguro" }) }
    );
    expect(res.status).toBe(200);

    // 1) Se borra la conexión antes de ejecutar worker
    h.evoCreds.delete("org_recreate");
    for (const cb of [...h.afterCallbacks]) await cb();
    expect(h.messages.size).toBe(0);
    const savedRow = [...h.webhookEvents.values()][0]!;
    expect(savedRow.status).toBe("procesado");

    // 2) Se recrea otra instancia con el MISMO instanceName (nuevo credentialId e instanceId ausente)
    const encTok2 = encryptSecret("t2");
    const encSec2 = encryptSecret("sec-new");
    h.evoCreds.set("org_recreate_new", {
      id: "ecred_org_recreate_NEW",
      organizationId: "org_recreate_new",
      instanceName: "vocero_reuso_1",
      instanceId: null,
      phoneNumber: null,
      profileName: null,
      ownerJid: null,
      tokenCipher: encTok2.cipher,
      tokenIv: encTok2.iv,
      tokenTag: encTok2.tag,
      webhookSecretCipher: encSec2.cipher,
      webhookSecretIv: encSec2.iv,
      webhookSecretTag: encSec2.tag,
      status: "connecting",
      createdAt: new Date(Date.now() + 5000),
      updatedAt: new Date(Date.now() + 5000),
    });

    await processEvolutionWebhookPayload(savedRow.payload, {
      webhookEventId: savedRow.id,
      organizationId: "org_recreate_new",
      receivedAt: savedRow.createdAt,
      attempts: 1,
    });
    expect(h.messages.size).toBe(0);
    expect(h.contacts.size).toBe(0);
    expect(h.evoCreds.get("org_recreate_new")?.status).toBe("connecting");
  });

  it("maneja filas heredadas sin _voceroAuth rechazando las previas a creds.createdAt sin rellenar _voceroAuth", async () => {
    registerMockEvolutionOrg({
      orgId: "org_legacy",
      instanceName: "vocero_legacy_1",
      instanceId: "uuid-leg-1",
    });
    const creds = h.evoCreds.get("org_legacy")!;
    creds.createdAt = new Date("2026-11-30T12:00:00Z");

    const legacyPayload = {
      event: "messages.upsert",
      instance: "vocero_legacy_1",
      data: {
        key: { id: "LEG_OLD", remoteJid: "5215500001234@s.whatsapp.net", fromMe: false },
        message: { conversation: "Heredado viejo" },
      },
    };

    // Recibido ANTES de crear la credencial actual -> descartado
    await processEvolutionWebhookPayload(legacyPayload, {
      webhookEventId: "whe_old",
      organizationId: "org_legacy",
      receivedAt: new Date("2026-11-30T11:00:00Z"),
      attempts: 1,
    });
    expect(h.messages.size).toBe(0);

    // Recibido DESPUÉS de crear la credencial actual y misma org -> aceptado
    await processEvolutionWebhookPayload(legacyPayload, {
      webhookEventId: "whe_ok",
      organizationId: "org_legacy",
      receivedAt: new Date("2026-11-30T12:05:00Z"),
      attempts: 1,
    });
    expect(h.messages.size).toBe(1);
    expect(extractVerifiedEvolutionAuthMeta(legacyPayload)).toBeNull();
  });
});

describe("F. Fase 3.1 — Consistencia transaccional, rollback y concurrencia", () => {
  it("revierte message y media_asset si falla conversation u onLeadActivity y reintenta con unreadCount=1 y SSE post-commit", async () => {
    registerMockEvolutionOrg({
      orgId: "org_tx",
      instanceName: "vocero_tx_1",
      instanceId: "uuid-tx-1",
    });

    const payload = {
      event: "messages.upsert",
      instance: "vocero_tx_1",
      instanceId: "uuid-tx-1",
      data: {
        key: { id: "TX_FAIL_1", remoteJid: "5215577776666@s.whatsapp.net", fromMe: false },
        pushName: "Cliente TX",
        messageTimestamp: 1730000200,
        message: {
          imageMessage: { mimetype: "image/jpeg", caption: "Adjunto TX" },
        },
      },
    };

    // 1. Fallo en conversation.update revierte message y media_asset y NO emite SSE
    h.failNextConversationUpdate = true;
    await expect(processEvolutionWebhookPayload(payload)).rejects.toThrow();
    expect(h.messages.size).toBe(0);
    expect(h.mediaAssets.size).toBe(0);
    expect(h.publishedEvents).toHaveLength(0);

    // 2. Fallo en onLeadActivity también revierte message, media_asset y unreadCount
    h.failOnLeadActivityOnce = true;
    await expect(processEvolutionWebhookPayload(payload)).rejects.toThrow();
    expect(h.messages.size).toBe(0);
    expect(h.mediaAssets.size).toBe(0);
    expect(h.publishedEvents).toHaveLength(0);
    const convBeforeRetry = [...h.conversations.values()][0]!;
    expect(convBeforeRetry.unreadCount).toBe(0);

    // 3. Reintento exitoso deja 1 mensaje, 1 media_asset vinculado, unreadCount=1 y SSE post-commit
    await processEvolutionWebhookPayload(payload);
    expect(h.messages.size).toBe(1);
    expect(h.mediaAssets.size).toBe(1);
    const msg = [...h.messages.values()][0]!;
    const asset = [...h.mediaAssets.values()][0]!;
    expect(msg.mediaAssetId).toBe(asset.id);
    expect([...h.conversations.values()][0]?.unreadCount).toBe(1);
    expect(h.publishedEvents.map((e) => e.event.type)).toEqual([
      "message.new",
      "conversation.updated",
    ]);
  });

  it("dos entregas concurrentes del mismo mensaje producen un único mensaje e incremento único de unreadCount", async () => {
    registerMockEvolutionOrg({
      orgId: "org_conc",
      instanceName: "vocero_conc_1",
      instanceId: "uuid-conc-1",
    });

    const payload = {
      event: "messages.upsert",
      instance: "vocero_conc_1",
      instanceId: "uuid-conc-1",
      data: {
        key: { id: "CONC_1", remoteJid: "5215544443333@s.whatsapp.net", fromMe: false },
        message: { conversation: "Mensaje concurrente" },
      },
    };

    await Promise.all([
      processEvolutionWebhookPayload(payload),
      processEvolutionWebhookPayload(payload),
    ]);

    expect(h.messages.size).toBe(1);
    expect([...h.conversations.values()][0]?.unreadCount).toBe(1);
    expect(h.publishedEvents.filter((e) => e.event.type === "message.new")).toHaveLength(1);
  });
});

describe("G. Fase 3.1 — EVOLUTION=off y eventos fuera de orden", () => {
  it("con EVOLUTION=off rechaza nuevos POST (404), preserva eventos pendientes sin gastar attempts y reanuda al reactivar EVOLUTION=on", async () => {
    registerMockEvolutionOrg({
      orgId: "org_off",
      instanceName: "vocero_off_1",
      instanceId: "uuid-off-1",
      webhookSecret: "sec-off-1",
    });

    const resOn = await evolutionWebhookPost(
      makeWebhookRequest(
        "evo-route-token-seguro",
        {
          event: "messages.upsert",
          instance: "vocero_off_1",
          instanceId: "uuid-off-1",
          data: {
            key: { id: "PENDING_OFF_1", remoteJid: "5215511119999@s.whatsapp.net", fromMe: false },
            message: { conversation: "Pendiente antes de apagar" },
          },
        },
        { "x-vocero-webhook-secret": "sec-off-1" }
      ),
      { params: Promise.resolve({ webhookToken: "evo-route-token-seguro" }) }
    );
    expect(resOn.status).toBe(200);
    const pendingEvo = [...h.webhookEvents.values()][0]!;

    // También hay un evento Meta WhatsApp listo
    h.webhookEvents.set("whe_meta_ready", {
      id: "whe_meta_ready",
      organizationId: "org_meta",
      fuente: "whatsapp",
      payload: { entry: [] },
      huella: "huella_meta_ready",
      status: "pendiente",
      attempts: 0,
      notBefore: new Date(Date.now() - 1000),
      leasedUntil: null,
      lastError: null,
      processedAt: null,
      createdAt: new Date(Date.now() - 1000),
      updatedAt: new Date(Date.now() - 1000),
    });

    // Apagar EVOLUTION
    process.env.EVOLUTION = "off";

    const res404 = await evolutionWebhookPost(
      makeWebhookRequest("evo-route-token-seguro", { event: "messages.upsert" }),
      { params: Promise.resolve({ webhookToken: "evo-route-token-seguro" }) }
    );
    expect(res404.status).toBe(404);

    // tomarPendientes y tomarEvento omiten Evolution sin consumir intentos y sí toman Meta
    const pendientesOff = await tomarPendientes(10, new Date());
    expect(pendientesOff.map((f) => f.id)).toEqual(["whe_meta_ready"]);
    expect(await tomarEvento(pendingEvo.id)).toBeNull();
    expect(h.webhookEvents.get(pendingEvo.id)?.status).toBe("pendiente");
    expect(h.webhookEvents.get(pendingEvo.id)?.attempts).toBe(0);

    // Reactivar EVOLUTION=on -> retoma evento pendiente y crea el mensaje
    process.env.EVOLUTION = "on";
    await procesarEvento(pendingEvo.id);
    expect(h.webhookEvents.get(pendingEvo.id)?.status).toBe("procesado");
    expect(h.messages.size).toBe(1);
  });

  it("difiere messages.update, reacción y edición fuera de orden de forma acotada y expira sin quedar agotado si el mensaje nunca existe", async () => {
    registerMockEvolutionOrg({
      orgId: "org_ooo",
      instanceName: "vocero_ooo_1",
      instanceId: "uuid-ooo-1",
    });

    const ctxAttempt1 = {
      webhookEventId: "whe_ooo_1",
      organizationId: "org_ooo",
      receivedAt: new Date(),
      attempts: 1,
    };

    // 1. Estado fuera de orden -> lanza MissingTargetMessageError en intento <= MAX_DEFERRED_DEPENDENCY_ATTEMPTS
    await expect(
      processEvolutionWebhookPayload(
        {
          event: "messages.update",
          instance: "vocero_ooo_1",
          instanceId: "uuid-ooo-1",
          data: { key: { id: "OOO_MSG_1" }, update: { status: "READ" } },
        },
        ctxAttempt1
      )
    ).rejects.toBeInstanceOf(MissingTargetMessageError);

    // 2. Reacción y edición fuera de orden también difieren dentro del límite
    await expect(
      processEvolutionWebhookPayload(
        {
          event: "messages.upsert",
          instance: "vocero_ooo_1",
          instanceId: "uuid-ooo-1",
          data: {
            key: { id: "REACT_OOO", remoteJid: "5215500001010@s.whatsapp.net", fromMe: false },
            message: {
              reactionMessage: { key: { id: "OOO_MSG_1" }, text: "👍" },
            },
          },
        },
        ctxAttempt1
      )
    ).rejects.toBeInstanceOf(MissingTargetMessageError);

    await expect(
      processEvolutionWebhookPayload(
        {
          event: "messages.edited",
          instance: "vocero_ooo_1",
          instanceId: "uuid-ooo-1",
          data: {
            key: { id: "EDIT_OOO", remoteJid: "5215500001010@s.whatsapp.net", fromMe: false },
            message: {
              editedMessage: {
                message: {
                  protocolMessage: {
                    key: { id: "OOO_MSG_1" },
                    editedMessage: { conversation: "Texto corregido" },
                  },
                },
              },
            },
          },
        },
        ctxAttempt1
      )
    ).rejects.toBeInstanceOf(MissingTargetMessageError);

    // 3. Llega el mensaje padre y los reintentos aplican todo
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: "vocero_ooo_1",
      instanceId: "uuid-ooo-1",
      data: {
        key: { id: "OOO_MSG_1", remoteJid: "5215500001010@s.whatsapp.net", fromMe: false },
        message: { conversation: "Mensaje original" },
      },
    });

    await processEvolutionWebhookPayload(
      {
        event: "messages.update",
        instance: "vocero_ooo_1",
        instanceId: "uuid-ooo-1",
        data: { key: { id: "OOO_MSG_1" }, update: { status: "READ" } },
      },
      { ...ctxAttempt1, attempts: 2 }
    );
    await processEvolutionWebhookPayload(
      {
        event: "messages.edited",
        instance: "vocero_ooo_1",
        instanceId: "uuid-ooo-1",
        data: {
          key: { id: "EDIT_OOO", remoteJid: "5215500001010@s.whatsapp.net", fromMe: false },
          message: {
            editedMessage: {
              message: {
                protocolMessage: {
                  key: { id: "OOO_MSG_1" },
                  editedMessage: { conversation: "Texto corregido" },
                },
              },
            },
          },
        },
      },
      { ...ctxAttempt1, attempts: 2 }
    );

    const msg = [...h.messages.values()][0]!;
    expect(msg.status).toBe("read");
    expect(msg.text).toBe("Texto corregido");

    // 4. Si el mensaje padre jamás existe, al superar el límite NO vuelve a lanzar (evita 'agotado')
    await expect(
      processEvolutionWebhookPayload(
        {
          event: "messages.update",
          instance: "vocero_ooo_1",
          instanceId: "uuid-ooo-1",
          data: { key: { id: "NEVER_EXISTS" }, update: { status: "READ" } },
        },
        { ...ctxAttempt1, attempts: MAX_DEFERRED_DEPENDENCY_ATTEMPTS + 1 }
      )
    ).resolves.toBeUndefined();
  });

  it("rechaza connection.update con date_time atrasado respecto a una actualización más reciente", async () => {
    registerMockEvolutionOrg({
      orgId: "org_conn_order",
      instanceName: "vocero_conn_order_1",
      instanceId: "uuid-co-1",
      status: "connecting",
    });
    h.evoCreds.get("org_conn_order")!.createdAt = new Date("2026-11-30T10:00:00Z");

    await processEvolutionWebhookPayload({
      event: "connection.update",
      instance: "vocero_conn_order_1",
      date_time: "2026-11-30T12:00:00Z",
      data: { state: "open", wuid: "5215500002222@s.whatsapp.net" },
    });
    expect(h.evoCreds.get("org_conn_order")?.status).toBe("connected");

    // Evento atrasado (11:30Z < 12:00Z) NO puede degradar el estado a connecting/disconnected
    await processEvolutionWebhookPayload({
      event: "connection.update",
      instance: "vocero_conn_order_1",
      date_time: "2026-11-30T11:30:00Z",
      data: { state: "connecting" },
    });
    expect(h.evoCreds.get("org_conn_order")?.status).toBe("connected");
  });
});

describe("H. Fase 3.1 — Cobertura JID/LID y aislamiento multi-organización", () => {
  it("normaliza secuencia JID/LID, alternativas contradictorias, señales concurrentes y aislamiento estricto entre organizaciones", async () => {
    registerMockEvolutionOrg({
      orgId: "org_iso_1",
      instanceName: "vocero_iso_1",
      instanceId: "uuid-iso-1",
    });
    registerMockEvolutionOrg({
      orgId: "org_iso_2",
      instanceName: "vocero_iso_2",
      instanceId: "uuid-iso-2",
    });

    // Secuencia 3 mensajes para mismo @lid sin tabla extra en BD:
    // M1 (@lid puro) + M2 (@lid + remoteJidAlt) + M3 (@lid puro)
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: "vocero_iso_1",
      data: {
        key: { id: "SEQ_1", remoteJid: "9988776655@lid", fromMe: false },
        message: { conversation: "Primero solo LID" },
      },
    });
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: "vocero_iso_1",
      data: {
        key: {
          id: "SEQ_2",
          remoteJid: "9988776655@lid",
          remoteJidAlt: "5215533339999@s.whatsapp.net",
          participantAlt: "5215588887777@s.whatsapp.net",
          fromMe: false,
        },
        message: { conversation: "Segundo con remoteJidAlt prioritario" },
      },
    });
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: "vocero_iso_1",
      data: {
        key: { id: "SEQ_3", remoteJid: "9988776655@lid", fromMe: false },
        message: { conversation: "Tercero nuevamente solo LID" },
      },
    });

    const iso1Contacts = [...h.contacts.values()].filter((c) => c.organizationId === "org_iso_1");
    expect(iso1Contacts).toHaveLength(1);
    expect(iso1Contacts[0]?.waIdentity).toBe("lid:9988776655");
    expect(iso1Contacts[0]?.waUserId).toBe("lid:9988776655");
    // Ante remoteJidAlt y participantAlt contradictorios en chat 1:1, gana remoteJidAlt
    expect(iso1Contacts[0]?.phone).toBe("525533339999");
    expect(iso1Contacts[0]?.phone).not.toBe("525588887777");
    expect([...h.messages.values()].filter((m) => m.organizationId === "org_iso_1")).toHaveLength(
      3
    );

    // Mismo teléfono y key.id en org_iso_2 permanece totalmente aislado
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: "vocero_iso_2",
      data: {
        key: { id: "SEQ_1", remoteJid: "5215533339999@s.whatsapp.net", fromMe: false },
        message: { conversation: "Otra org mismo teléfono" },
      },
    });

    const iso2Msgs = [...h.messages.values()].filter((m) => m.organizationId === "org_iso_2");
    expect(iso2Msgs).toHaveLength(1);
    expect(iso2Msgs[0]?.waMessageId).toBe(evolutionScopedMessageId("org_iso_2", "SEQ_1"));
  });
});
