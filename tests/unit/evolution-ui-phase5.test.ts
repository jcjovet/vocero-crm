import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationDto, MessageDto } from "@/lib/types";
import {
  evolutionPollingDelayMs,
  formatWindowFooterLabel,
  isSafeQrImageSrc,
  mapEvolutionHttpError,
} from "@/lib/evolution-ui";
import {
  createIdempotencyKey,
  describeDeliveryCheck,
  parseSendFailure,
  resolveIntentIdempotencyKey,
} from "@/lib/send-idempotency";
import { buildEvolutionInstanceName } from "@/server/evolution/instances";
import { serializeConversation } from "@/server/inbox/queries";
import type { getDb } from "@/lib/db";
import * as schema from "@/lib/db/schema";

/**
 * 076 (Fase 5) — Pruebas completas de UI, selector de proveedor,
 * EvolutionWizard, capacidades dinámicas, sincronización de contactos,
 * idempotencia/incertidumbre en compositor e hilo, y regresión de Meta.
 */

const h = vi.hoisted(() => ({
  authorized: true,
  session: {
    userId: "usr_p5_1",
    organizationId: "org_p5_a",
    role: "owner" as string,
  },
  metaCreds: new Map<string, Record<string, unknown>>(),
  evoCreds: new Map<string, Record<string, unknown>>(),
  contacts: new Map<string, Record<string, unknown>>(),
  conversations: new Map<string, Record<string, unknown>>(),
  messages: new Map<string, Record<string, unknown>>(),
  leads: new Map<string, Record<string, unknown>>(),
  templates: new Map<string, Record<string, unknown>>(),
  attempts: new Map<string, Record<string, unknown>>(),
  sendTemplateCalls: [] as Array<Record<string, unknown>>,
  sendTextCalls: [] as Array<Record<string, unknown>>,
  nextSendTextError: null as null | Error,
  beforeContactUpdate: null as null | ((id: string) => void),
}));

function extractStrings(
  node: unknown,
  out: string[] = [],
  seen: WeakSet<object> = new WeakSet(),
  depth = 0
): string[] {
  if (!node || typeof node !== "object" || depth > 25) return out;
  if (seen.has(node)) return out;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) extractStrings(item, out, seen, depth + 1);
    return out;
  }
  const rec = node as Record<string, unknown>;
  if ("value" in rec && typeof rec.value === "string") out.push(rec.value);
  if ("value" in rec && Array.isArray(rec.value)) {
    for (const v of rec.value) if (typeof v === "string") out.push(v);
  }
  for (const v of Object.values(rec)) extractStrings(v, out, seen, depth + 1);
  return out;
}

const dbMock = vi.hoisted(() => {
  function tableNameOf(t: unknown): string {
    if (!t || typeof t !== "object") return "";
    const sym = Symbol.for("drizzle:Name");
    return String((t as Record<symbol, unknown>)[sym] ?? "");
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function makeExecutor(): any {
    return {
      select: () => ({
        from: (table: unknown) => {
          const name = tableNameOf(table);
          let cond: unknown = null;
          const run = async (): Promise<Record<string, unknown>[]> => {
            const lits = extractStrings(cond);
            const orgFilter = lits.find((s) => s.startsWith("org_")) ?? h.session.organizationId;

            if (name === "organization") return [{ id: orgFilter }];
            if (name === "meta_credentials") {
              const row = h.metaCreds.get(orgFilter);
              return row ? [row] : [];
            }
            if (name === "evolution_credentials") {
              const row = h.evoCreds.get(orgFilter);
              return row ? [row] : [];
            }
            if (name === "contact") {
              const all = [...h.contacts.values()].filter((c) => c.organizationId === orgFilter);
              const contactId = lits.find((s) => s.startsWith("ct_"));
              if (contactId) return all.filter((c) => c.id === contactId);
              return all;
            }
            if (name === "conversation") {
              const all = [...h.conversations.values()].filter((c) => c.organizationId === orgFilter);
              const ctId = lits.find((s) => s.startsWith("ct_"));
              if (ctId) return all.filter((c) => c.contactId === ctId);
              const cvId = lits.find((s) => s.startsWith("cv_"));
              if (cvId) return all.filter((c) => c.id === cvId);
              return all;
            }
            if (name === "template") {
              return [...h.templates.values()].filter((t) => t.organizationId === orgFilter);
            }
            if (name === "whatsapp_outbound_attempts") {
              return [...h.attempts.values()].filter((a) => a.organizationId === orgFilter);
            }
            return [];
          };
          const chain = {
            innerJoin: () => chain,
            leftJoin: () => chain,
            where: (c: unknown) => {
              cond = c;
              return chain;
            },
            orderBy: () => chain,
            groupBy: () => chain,
            for: () => chain,
            limit: async (n?: number) => {
              const rows = await run();
              return typeof n === "number" ? rows.slice(0, n) : rows;
            },
            then: (res: (v: unknown[]) => unknown, rej?: (e: unknown) => unknown) =>
              run().then(res, rej),
          };
          return chain;
        },
      }),
      insert: (table: unknown) => ({
        values: (rawValues: Record<string, unknown> | Record<string, unknown>[]) => {
          const name = tableNameOf(table);
          const list = Array.isArray(rawValues) ? rawValues : [rawValues];
          let ignoreConflict = false;
          const exec = async (): Promise<Record<string, unknown>[]> => {
            if (name === "contact") {
              const inserted: Record<string, unknown>[] = [];
              for (const v of list) {
                const dup = [...h.contacts.values()].find(
                  (c) =>
                    c.organizationId === v.organizationId &&
                    c.channel === (v.channel ?? "whatsapp") &&
                    c.waIdentity === v.waIdentity
                );
                if (dup) {
                  if (ignoreConflict) continue;
                  throw Object.assign(new Error("duplicate"), { code: "23505" });
                }
                const row = {
                  id: v.id ?? `ct_${h.contacts.size + 1}`,
                  organizationId: v.organizationId,
                  channel: v.channel ?? "whatsapp",
                  waIdentity: v.waIdentity,
                  phone: v.phone ?? null,
                  name: v.name ?? v.phone ?? "Sin nombre",
                  nameSource: v.nameSource ?? "perfil",
                  aiPaused: false,
                  createdAt: new Date(),
                  updatedAt: new Date(),
                };
                h.contacts.set(String(row.id), row);
                inserted.push(row);
              }
              return inserted;
            }
            if (name === "conversation") {
              const v = list[0]!;
              const row = {
                id: `cv_${h.conversations.size + 1}`,
                ...v,
                lastInboundAt: null,
                createdAt: new Date(),
                updatedAt: new Date(),
              };
              h.conversations.set(String(row.id), row);
              return [row];
            }
            return [];
          };
          const chain = {
            onConflictDoNothing: () => {
              ignoreConflict = true;
              return chain;
            },
            returning: () => exec(),
            then: (res: (v: unknown[]) => unknown, rej?: (e: unknown) => unknown) =>
              exec().then(res, rej),
          };
          return chain;
        },
      }),
      update: (table: unknown) => ({
        set: (patch: Record<string, unknown>) => {
          const name = tableNameOf(table);
          let cond: unknown = null;
          const exec = async () => {
            const lits = extractStrings(cond);
            if (name === "contact") {
              const id = lits.find((s) => s.startsWith("ct_"));
              const row = id ? h.contacts.get(id) : undefined;
              if (row && id) {
                h.beforeContactUpdate?.(id);
                if (lits.includes("manual") && row.nameSource === "manual") return [];
                Object.assign(row, patch);
                return [row];
              }
            }
            return [];
          };
          return {
            where: (c: unknown) => {
              cond = c;
              return {
                returning: () => exec(),
                then: (res: (v: unknown[]) => unknown, rej?: (e: unknown) => unknown) =>
                  exec().then(res, rej),
              };
            },
          };
        },
      }),
      execute: async () => [],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      transaction: async <T>(fn: (tx: any) => Promise<T>) =>
        fn(makeExecutor()),
    };
  }

  return {
    getDb: () => makeExecutor() as unknown as ReturnType<typeof getDb>,
  };
});

vi.mock("@/lib/db", async (orig) => {
  const real = await orig<typeof import("@/lib/db")>();
  return { ...real, getDb: dbMock.getDb };
});

vi.mock("@/lib/auth/session", () => ({
  UnauthorizedError: class UnauthorizedError extends Error {},
  requireSession: async () => {
    if (!h.authorized) throw new Error("No autenticado");
    return { ...h.session };
  },
  getSessionOrNull: async () => (h.authorized ? { ...h.session } : null),
}));

vi.mock("@/server/inbox/pausa-manual", () => ({
  pausarIaPorRespuestaManual: async () => false,
  pausarIaTrasEnvioDeLaBandeja: async () => {},
}));

vi.mock("@/server/inbox/send", async (orig) => {
  const real = await orig<typeof import("@/server/inbox/send")>();
  return {
    ...real,
    sendText: vi.fn(async (input: Record<string, unknown>) => {
      h.sendTextCalls.push(input);
      if (h.nextSendTextError) {
        const err = h.nextSendTextError;
        h.nextSendTextError = null;
        throw err;
      }
      return { messageId: "msg_evo_started_1" };
    }),
  };
});

vi.mock("@/server/whatsapp/templates", async (orig) => {
  const real = await orig<typeof import("@/server/whatsapp/templates")>();
  return {
    ...real,
    sendTemplate: vi.fn(async (input: Record<string, unknown>) => {
      h.sendTemplateCalls.push(input);
      return { messageId: "msg_meta_tpl_1" };
    }),
  };
});

import { GET as whatsappSettingsGet } from "@/app/api/settings/whatsapp/route";
import { GET as templatesGet } from "@/app/api/templates/route";
import { POST as syncEvolutionPost } from "@/app/api/contacts/sync-evolution/route";
import { POST as startConversationPost } from "@/app/api/contacts/[id]/start-conversation/route";
import { encryptSecret } from "@/lib/crypto";
import { SendError, ENVIO_INCIERTO_AVISO } from "@/server/inbox/send";
import { onboardingStatus } from "@/server/onboarding/status";
import { channelsStatus } from "@/server/channels/status";
import { EvolutionWizard } from "@/components/settings/evolution-wizard";
import { WhatsappWizard } from "@/components/settings/whatsapp-wizard";
import { Composer } from "@/components/inbox/composer";
import { MessageThread } from "@/components/inbox/message-thread";
import { StartConversation } from "@/components/contacts/start-conversation";

const SAMPLE_PNG_QR = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";

function seedMeta(orgId: string) {
  const tok = encryptSecret("EAAB_SECRET_META_TOKEN_XYZ");
  h.metaCreds.set(orgId, {
    id: `mcred_${orgId}`,
    organizationId: orgId,
    wabaId: "waba_123",
    messagingAccountId: null,
    phoneNumberId: "pn_123",
    displayPhoneNumber: "+52 55 1111 2222",
    verifiedName: "Meta Demo",
    token: "EAAB_SECRET_META_TOKEN_XYZ",
    tokenCipher: tok.cipher,
    tokenIv: tok.iv,
    tokenTag: tok.tag,
    status: "connected",
  });
}

function seedEvo(
  orgId: string,
  status: "disconnected" | "connecting" | "connected" | "reconnect_required" = "connected"
) {
  const tok = encryptSecret("EVO_INSTANCE_SECRET_TOKEN");
  const sec = encryptSecret("EVO_WEBHOOK_INDIVIDUAL_SECRET");
  h.evoCreds.set(orgId, {
    id: `ecred_${orgId}`,
    organizationId: orgId,
    instanceName: buildEvolutionInstanceName(orgId),
    instanceId: `uuid_${orgId}`,
    phoneNumber: "5215599990000",
    profileName: "Ferretería Evolution",
    ownerJid: "5215599990000@s.whatsapp.net",
    tokenCipher: tok.cipher,
    tokenIv: tok.iv,
    tokenTag: tok.tag,
    webhookSecretCipher: sec.cipher,
    webhookSecretIv: sec.iv,
    webhookSecretTag: sec.tag,
    status,
    createdAt: new Date("2026-12-01T10:00:00.000Z"),
    updatedAt: new Date("2026-12-01T10:00:00.000Z"),
  });
}

function mockContactFetch(
  contacts: () => Promise<unknown[]> | unknown[],
  remoteId = "uuid_org_p5_a"
) {
  const instanceName = buildEvolutionInstanceName("org_p5_a");
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/instance/fetchInstances") {
      expect(url.searchParams.get("instanceName")).toBe(instanceName);
      return Response.json([{ name: instanceName, id: remoteId, connectionStatus: "open" }]);
    }
    if (url.pathname === `/chat/findContacts/${instanceName}`) return Response.json(await contacts());
    throw new Error("Solicitud remota no simulada");
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

beforeAll(() => {
  process.env.APP_BASE_URL = "https://crm.ejemplo.test";
  process.env.DATABASE_URL = "postgresql://t:t@localhost:5432/t";
  process.env.BETTER_AUTH_SECRET = "secret-phase5-unit-test-123456";
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 41).toString("base64");
  process.env.META_WEBHOOK_VERIFY_TOKEN = "meta-verify-phase5";
  process.env.EVOLUTION_API_URL = "https://evo.ejemplo.test";
  process.env.EVOLUTION_API_KEY = "SUPER_SECRET_GLOBAL_EVO_API_KEY";
  process.env.EVOLUTION_WEBHOOK_TOKEN = "SUPER_SECRET_EVO_WEBHOOK_TOKEN";
});

beforeEach(() => {
  process.env.EVOLUTION = "on";
  h.authorized = true;
  h.session = { userId: "usr_p5_1", organizationId: "org_p5_a", role: "owner" };
  h.metaCreds.clear();
  h.evoCreds.clear();
  h.contacts.clear();
  h.conversations.clear();
  h.messages.clear();
  h.leads.clear();
  h.templates.clear();
  h.attempts.clear();
  h.sendTemplateCalls.length = 0;
  h.sendTextCalls.length = 0;
  h.nextSendTextError = null;
  h.beforeContactUpdate = null;
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("A. Fase 5 — Helpers puros de QR, backoff, errores HTTP e idempotencia", () => {
  it("valida estrictamente fuentes seguras de QR y rechaza SVG/JS/URLs externas", () => {
    expect(isSafeQrImageSrc(SAMPLE_PNG_QR)).toBe(SAMPLE_PNG_QR);
    const rawB64 = SAMPLE_PNG_QR.split(",")[1]!;
    expect(isSafeQrImageSrc(rawB64)).toBe(SAMPLE_PNG_QR);
    expect(isSafeQrImageSrc(`data:image/png;base64,${Buffer.from("A".repeat(80)).toString("base64")}`)).toBeNull();
    expect(isSafeQrImageSrc(SAMPLE_PNG_QR.replace("image/png", "image/webp"))).toBeNull();
    expect(isSafeQrImageSrc("A".repeat(512 * 1024 + 4))).toBeNull();

    expect(isSafeQrImageSrc("")).toBeNull();
    expect(isSafeQrImageSrc(null)).toBeNull();
    expect(isSafeQrImageSrc("https://evil.test/qr.png")).toBeNull();
    expect(isSafeQrImageSrc("javascript:alert(1)")).toBeNull();
    expect(isSafeQrImageSrc("data:image/svg+xml;base64,PHN2Zy8+")).toBeNull();
    const fakePngWithSvg = `data:image/png;base64,${Buffer.from("<svg><script>alert(1)</script></svg>").toString("base64")}`;
    expect(isSafeQrImageSrc(fakePngWithSvg)).toBeNull();
  });

  it("calcula backoff controlado de polling y mapea errores HTTP 401/403/404/409/429/503 sin secretos", () => {
    const d0 = evolutionPollingDelayMs(0, false);
    const d3 = evolutionPollingDelayMs(3, false);
    const d20 = evolutionPollingDelayMs(20, true);
    expect(d0).toBe(2500);
    expect(d3).toBeGreaterThan(d0);
    expect(d20).toBeLessThanOrEqual(15_000);

    expect(mapEvolutionHttpError(401)).toMatchObject({ kind: "unauthorized", retryable: false });
    expect(mapEvolutionHttpError(403)).toMatchObject({ kind: "forbidden", retryable: false });
    expect(mapEvolutionHttpError(404, "not_connected")).toMatchObject({ kind: "not_found" });
    expect(mapEvolutionHttpError(409, "provider_already_connected")).toMatchObject({
      kind: "conflict",
      retryable: false,
    });
    expect(mapEvolutionHttpError(429)).toMatchObject({ kind: "rate_limit", retryable: true });
    expect(mapEvolutionHttpError(503)).toMatchObject({
      kind: "service_unavailable",
      visualState: "service_unavailable",
      retryable: true,
    });
  });

  it("preserva la clave de idempotencia ante reintento/incertidumbre y genera nueva solo si cambia el intento", () => {
    const k1 = createIdempotencyKey("msg");
    expect(k1).toMatch(/^msg_[A-Za-z0-9_.:-]+$/);

    const intent1 = resolveIntentIdempotencyKey(null, "text:cv1::hola", "msg");
    const retrySame = resolveIntentIdempotencyKey(intent1, "text:cv1::hola", "msg");
    expect(retrySame.key).toBe(intent1.key);

    // Con estado incierto activo, incluso si cambia la firma conserva bloqueo hasta confirmación.
    const locked = resolveIntentIdempotencyKey(
      { ...intent1, uncertain: true, attemptId: "woa_1", messageId: "msg_1" },
      "text:cv1::otro",
      "msg"
    );
    expect(locked.key).toBe(intent1.key);
    expect(locked.uncertain).toBe(true);

    // Sin incertidumbre, distinto texto genera clave nueva.
    const intent2 = resolveIntentIdempotencyKey(intent1, "text:cv1::adios", "msg");
    expect(intent2.key).not.toBe(intent1.key);

    expect(parseSendFailure(409, { error: { code: "attempt_in_progress", retryable: true } })).toMatchObject({ uncertain: true, retryable: false });
    const parsed = parseSendFailure(409, {
      error: {
        code: "uncertain_outcome",
        message: ENVIO_INCIERTO_AVISO,
        uncertain: true,
        retryable: false,
        attemptId: "woa_99",
      },
    });
    expect(parsed).toMatchObject({
      code: "uncertain_outcome",
      uncertain: true,
      retryable: false,
      attemptId: "woa_99",
    });

    expect(
      formatWindowFooterLabel({
        windowOpen: true,
        windowRemainingMs: Number.MAX_SAFE_INTEGER,
        windowless: true,
      })
    ).toContain("sin límite de 24 h");
  });
});

describe("B. Fase 5 — Endpoints de selector, plantillas, onboarding y sincronización segura", () => {
  it("con EVOLUTION=off oculta Evolution, mantiene Meta intacto y /sync-evolution responde 404", async () => {
    process.env.EVOLUTION = "off";
    seedMeta("org_p5_a");

    const waRes = await whatsappSettingsGet();
    expect(waRes.status).toBe(200);
    const waBody = await waRes.json();
    expect(waBody.evolutionAvailable).toBe(false);
    expect(waBody.provider).toBe("meta");
    expect(waBody.evolution).toBeUndefined();
    expect(waBody.connection?.tokenLast4).toBe("_XYZ");

    const tplRes = await templatesGet();
    expect(tplRes.status).toBe(200);
    expect((await tplRes.json()).templatesSupported).toBe(true);

    const syncRes = await syncEvolutionPost();
    expect(syncRes.status).toBe(404);
  });

  it("con EVOLUTION=on expone selector y conflicto sin filtrar secretos en respuestas HTTP", async () => {
    seedEvo("org_p5_a", "connected");
    const res = await whatsappSettingsGet();
    expect(res.status).toBe(200);
    const raw = await res.text();
    const json = JSON.parse(raw);

    expect(json.evolutionAvailable).toBe(true);
    expect(json.provider).toBe("evolution");
    expect(json.evolution).toMatchObject({
      phoneNumber: "5215599990000",
      profileName: "Ferretería Evolution",
      status: "connected",
    });
    expect(raw).not.toContain("SUPER_SECRET_GLOBAL_EVO_API_KEY");
    expect(raw).not.toContain("SUPER_SECRET_EVO_WEBHOOK_TOKEN");
    expect(raw).not.toContain("EVO_INSTANCE_SECRET_TOKEN");
    expect(raw).not.toContain("EVO_WEBHOOK_INDIVIDUAL_SECRET");
    expect(raw).not.toContain("tokenCipher");

    // Conflicto cuando coexisten Meta y Evolution
    seedMeta("org_p5_a");
    const conflictRes = await whatsappSettingsGet();
    expect((await conflictRes.json()).provider).toBe("conflict");
  });

  it("POST /api/contacts/sync-evolution sincroniza sin duplicados, respeta manuales, no crea hilos y protege concurrencia", async () => {
    // 403 si no administra
    h.session.role = "member";
    const forbidden = await syncEvolutionPost();
    expect(forbidden.status).toBe(403);
    h.session.role = "owner";

    // 409 si no está conectado
    seedEvo("org_p5_a", "connecting");
    const notConn = await syncEvolutionPost();
    expect(notConn.status).toBe(409);

    // Conectar y sembrar contactos previos: 1 manual, 1 perfil, y otro de otra org
    seedEvo("org_p5_a", "connected");
    h.contacts.set("ct_manual_1", {
      id: "ct_manual_1",
      organizationId: "org_p5_a",
      channel: "whatsapp",
      waIdentity: "525510001000",
      phone: "525510001000",
      name: "Don Pepe Editado",
      nameSource: "manual",
    });
    h.contacts.set("ct_perfil_1", {
      id: "ct_perfil_1",
      organizationId: "org_p5_a",
      channel: "whatsapp",
      waIdentity: "525520002000",
      phone: "525520002000",
      name: "525520002000",
      nameSource: "perfil",
    });
    h.contacts.set("ct_other_org", {
      id: "ct_other_org",
      organizationId: "org_p5_b",
      channel: "whatsapp",
      waIdentity: "525530003000",
      phone: "525530003000",
      name: "Otro Tenant",
      nameSource: "manual",
    });

    mockContactFetch(() => [
            { remoteJid: "5215510001000@s.whatsapp.net", pushName: "Pepe Perfil" },
            { remoteJid: "5215520002000@s.whatsapp.net", verifiedName: "Ana Actualizada" },
            { remoteJid: "5215530003000@s.whatsapp.net", pushName: "Nuevo Aislado" },
            { remoteJid: "5215530003000@s.whatsapp.net", pushName: "Duplicado En Lote" },
            { remoteJid: "120363000000@g.us", name: "Grupo Ventas" },
            { remoteJid: "status@broadcast", name: "Estados" },
            { remoteJid: "998877665544@lid", pushName: "LID Sin Numero" },
            { remoteJid: "5215599990000@s.whatsapp.net", pushName: "Yo Mismo" },
            { remoteJid: "", pushName: "Malformado" },
          ]);

    const res = await syncEvolutionPost();
    expect(res.status).toBe(200);
    const summary = await res.json();
    expect(summary).toEqual({ created: 1, updated: 1, skipped: 6, errors: 1 });

    // Nombre manual conservado intacto
    expect(h.contacts.get("ct_manual_1")?.name).toBe("Don Pepe Editado");
    expect(h.contacts.get("ct_manual_1")?.nameSource).toBe("manual");
    // Perfil actualizado
    expect(h.contacts.get("ct_perfil_1")?.name).toBe("Ana Actualizada");
    // Otro tenant intacto
    expect(h.contacts.get("ct_other_org")?.name).toBe("Otro Tenant");
    // No creó conversaciones vacías ni leads
    expect(h.conversations.size).toBe(0);
    expect(h.leads.size).toBe(0);

    // Concurrencia simultánea -> segunda petición bloqueada con 409 sync_in_progress
    let releaseSlow!: () => void;
    const gate = new Promise<void>((r) => {
      releaseSlow = r;
    });
    mockContactFetch(async () => {
      await gate;
      return [];
    });
    const firstP = syncEvolutionPost();
    const secondRes = await syncEvolutionPost();
    expect(secondRes.status).toBe(409);
    expect((await secondRes.json()).error.code).toBe("sync_in_progress");
    releaseSlow();
    expect((await firstP).status).toBe(200);
  });

  it("Fase 5.1 — rechaza identidad remota ajena antes de consultar contactos", async () => {
    seedEvo("org_p5_a");
    const fetchMock = mockContactFetch(() => [{ remoteJid: "59170000001@s.whatsapp.net" }], "otra_instancia");
    const res = await syncEvolutionPost();
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("instance_ownership_mismatch");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(h.contacts.size).toBe(0);
  });

  it("Fase 5.1 — descarta contactos si se reemplaza la credencial durante el HTTP", async () => {
    seedEvo("org_p5_a");
    mockContactFetch(() => {
      const old = h.evoCreds.get("org_p5_a")!;
      h.evoCreds.set("org_p5_a", { ...old, id: "ecred_replacement" });
      return [{ remoteJid: "59170000001@s.whatsapp.net", pushName: "No importar" }];
    });
    const res = await syncEvolutionPost();
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("connection_changed");
    expect(h.contacts.size).toBe(0);
  });

  it("Fase 5.1 — conserva un nombre manual modificado entre SELECT y UPDATE", async () => {
    seedEvo("org_p5_a");
    const id = "ct_race";
    h.contacts.set(id, { id, organizationId: "org_p5_a", channel: "whatsapp",
      phone: "59170000001", waIdentity: "59170000001", name: "Antes", nameSource: "perfil" });
    h.beforeContactUpdate = () => {
      Object.assign(h.contacts.get(id)!, { name: "Edición humana", nameSource: "manual" });
    };
    mockContactFetch(() => [{ remoteJid: "59170000001@s.whatsapp.net", pushName: "Remoto" }]);
    const res = await syncEvolutionPost();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ created: 0, updated: 0, skipped: 1, errors: 0 });
    expect(h.contacts.get(id)).toMatchObject({ name: "Edición humana", nameSource: "manual" });
  });

  it("StartConversation soporta texto libre con Idempotency-Key en Evolution y preserva plantillas en Meta", async () => {
    seedEvo("org_p5_a", "connected");
    h.contacts.set("ct_start_evo", {
      id: "ct_start_evo",
      organizationId: "org_p5_a",
      channel: "whatsapp",
      waIdentity: "525544445555",
      phone: "525544445555",
      name: "Cliente Nuevo",
    });

    const evoRes = await startConversationPost(
      new Request("https://crm.ejemplo.test/api/contacts/ct_start_evo/start-conversation", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": "start_idem_1",
        },
        body: JSON.stringify({ text: "Hola desde Evolution" }),
      }),
      { params: Promise.resolve({ id: "ct_start_evo" }) }
    );
    expect(evoRes.status).toBe(200);
    expect(h.sendTextCalls).toHaveLength(1);
    expect(h.sendTextCalls[0]).toMatchObject({
      text: "Hola desde Evolution",
      idempotencyKey: "start_idem_1",
    });

    // Resultado incierto propagado con 409 uncertain_outcome
    h.nextSendTextError = new SendError("uncertain_outcome", ENVIO_INCIERTO_AVISO, {
      uncertain: true,
      retryable: false,
      attemptId: "woa_start_unc",
    });
    const uncRes = await startConversationPost(
      new Request("https://crm.ejemplo.test/api/contacts/ct_start_evo/start-conversation", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": "start_idem_2",
        },
        body: JSON.stringify({ text: "Segundo mensaje" }),
      }),
      { params: Promise.resolve({ id: "ct_start_evo" }) }
    );
    expect(uncRes.status).toBe(409);
    const uncBody = await uncRes.json();
    expect(uncBody.error).toMatchObject({
      code: "uncertain_outcome",
      uncertain: true,
      retryable: false,
      attemptId: "woa_start_unc",
    });

    // Regresión Meta: sigue usando sendTemplate y respetando window_open
    h.evoCreds.clear();
    seedMeta("org_p5_a");
    h.contacts.set("ct_start_meta", {
      id: "ct_start_meta",
      organizationId: "org_p5_a",
      channel: "whatsapp",
      waIdentity: "525566667777",
      phone: "525566667777",
      name: "Cliente Meta",
    });
    const metaRes = await startConversationPost(
      new Request("https://crm.ejemplo.test/api/contacts/ct_start_meta/start-conversation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ templateId: "tpl_1", variables: ["Ana"] }),
      }),
      { params: Promise.resolve({ id: "ct_start_meta" }) }
    );
    expect(metaRes.status).toBe(200);
    expect(h.sendTemplateCalls).toHaveLength(1);
    expect(h.sendTemplateCalls[0]).toMatchObject({ templateId: "tpl_1" });
  });

  it("actualiza onboardingStatus, channelsStatus y serializeConversation según el proveedor activo", async () => {
    const oldInbound = new Date(Date.now() - 48 * 3600_000);
    const convRow = {
      id: "cv_1",
      organizationId: "org_p5_a",
      contactId: "ct_1",
      channel: "whatsapp" as const,
      channelThreadRef: null,
      aiEnabled: true,
      handoffAt: null,
      handoffReason: null,
      isTest: false,
      unreadCount: 0,
      lastInboundAt: oldInbound,
      lastMessageAt: oldInbound,
      createdAt: oldInbound,
      updatedAt: oldInbound,
    };
    const contactRow = {
      id: "ct_1",
      organizationId: "org_p5_a",
      channel: "whatsapp" as const,
      waIdentity: "525511112222",
      phone: "525511112222",
      waUserId: null,
      name: "Ana",
      nameSource: "perfil" as const,
      notes: null,
      ficha: {},
      source: null,
      sourceDetail: null,
      aiPaused: false,
      archivedAt: null,
      createdAt: oldInbound,
      updatedAt: oldInbound,
    };

    const metaDto = serializeConversation(convRow, contactRow, null, null, null, "meta");
    expect(metaDto.windowOpen).toBe(false);
    expect(metaDto.composer.templatesSupported).toBe(true);
    expect(metaDto.composer.windowless).toBe(false);

    const evoDto = serializeConversation(convRow, contactRow, null, null, null, "evolution");
    expect(evoDto.windowOpen).toBe(true);
    expect(evoDto.composer.templatesSupported).toBe(false);
    expect(evoDto.composer.windowless).toBe(true);
    const blockedDto = serializeConversation(convRow, contactRow, null, null, null, "evolution", "No conectado");
    expect(blockedDto.windowOpen).toBe(false);
    expect(blockedDto.composer.sendBlockedReason).toBe("No conectado");
    expect(renderToStaticMarkup(createElement(Composer, {
      conversation: blockedDto, onSend: async () => null, onSent: () => {},
    }))).toContain("No conectado");

    // onboardingStatus + channelsStatus con Evolution conectado
    seedEvo("org_p5_a", "connected");
    const mockOnboardingDb = {
      select: () => ({
        from: (table: unknown) => {
          const chain = {
            where: () => chain,
            limit: async () => {
              if (table === schema.evolutionCredentials) {
                return [h.evoCreds.get("org_p5_a")];
              }
              return [];
            },
          };
          return chain;
        },
      }),
    } as unknown as ReturnType<typeof getDb>;
    const ob = await onboardingStatus("org_p5_a", mockOnboardingDb);
    expect(ob.steps.find((s) => s.key === "whatsapp")?.status).toBe("ready");

    const ch = await channelsStatus("org_p5_a");
    expect(ch.find((c) => c.channel === "whatsapp")).toMatchObject({
      connected: true,
      source: "evolution",
      account: "5215599990000",
    });
  });
});

describe("C. Fase 5 — Renderizado SSR, estados visuales, compositor e invariantes de seguridad", () => {
  it("WhatsappWizard mantiene UI original con EVOLUTION=off y muestra selector + bloqueo de conflicto con EVOLUTION=on", () => {
    const htmlOff = renderToStaticMarkup(
      createElement(WhatsappWizard, {
        initialSnapshot: {
          connection: null,
          evolutionAvailable: false,
          evolution: null,
          canManage: true,
        },
      })
    );
    expect(htmlOff).toContain("Conectar tu número de WhatsApp");
    expect(htmlOff).not.toContain("Selector de proveedor WhatsApp");
    expect(htmlOff).not.toContain("Evolution API");

    const htmlOnSelector = renderToStaticMarkup(
      createElement(WhatsappWizard, {
        initialSnapshot: {
          connection: null,
          evolutionAvailable: true,
          evolution: null,
          canManage: true,
          selectedProvider: "meta",
        },
      })
    );
    expect(htmlOnSelector).toContain("Selector de proveedor WhatsApp");
    expect(htmlOnSelector).toContain("Meta WhatsApp Cloud API");
    expect(htmlOnSelector).toContain("Evolution API (Código QR)");

    const htmlWaiting = renderToStaticMarkup(createElement(WhatsappWizard, {
      initialSnapshot: {
        connection: null, evolutionAvailable: true, canManage: true,
        selectedProvider: "evolution",
        evolution: {
          instanceName: "vocero_org_a", phoneNumber: null, profileName: null,
          status: "connecting", createdAt: "2026-12-01T10:00:00.000Z",
        },
      },
    }));
    expect(htmlWaiting).toContain("Conexión pendiente");
    expect(htmlWaiting).not.toContain(">Conectado</span>");

    const htmlConflict = renderToStaticMarkup(
      createElement(WhatsappWizard, {
        initialSnapshot: {
          connection: {
            wabaId: "w1",
            messagingAccountId: null,
            phoneNumberId: "pn1",
            displayPhoneNumber: "+52 55 1111 2222",
            verifiedName: "Meta Demo",
            status: "connected",
            tokenLast4: "_XYZ",
          },
          evolutionAvailable: true,
          evolution: {
            instanceName: "vocero_org_a",
            phoneNumber: "5215599990000",
            profileName: "Evo",
            status: "connected",
            createdAt: "2026-12-01T10:00:00.000Z",
          },
          canManage: true,
        },
      })
    );
    expect(htmlConflict).toContain("Conflicto detectado");
  });

  it("renderiza EvolutionWizard en todos sus estados visuales y protege credenciales/QR", () => {
    const baseConn = {
      instanceName: "vocero_org_a",
      phoneNumber: "5215599990000",
      profileName: "Ferretería",
      status: "connecting" as const,
      createdAt: "2026-12-01T10:00:00.000Z",
    };

    const htmlDisconnected = renderToStaticMarkup(
      createElement(EvolutionWizard, {
        connection: null,
        canManage: true,
        metaConnected: false,
        onChanged: () => {},
      })
    );
    expect(htmlDisconnected).toContain("Desconectado");
    expect(htmlDisconnected).toContain("Crear instancia y generar QR");

    const htmlPreparing = renderToStaticMarkup(
      createElement(EvolutionWizard, {
        connection: null,
        canManage: true,
        metaConnected: false,
        onChanged: () => {},
        initialStateOverride: { visualState: "preparing" },
      })
    );
    expect(htmlPreparing).toContain("Preparando conexión");

    const htmlEmptyQr = renderToStaticMarkup(
      createElement(EvolutionWizard, {
        connection: baseConn,
        canManage: true,
        metaConnected: false,
        onChanged: () => {},
        initialStateOverride: { visualState: "waiting_qr", qrBase64: null },
      })
    );
    expect(htmlEmptyQr).toContain("Esperando escaneo del QR");
    expect(htmlEmptyQr).toContain("QR todavía no disponible");

    const htmlWithQr = renderToStaticMarkup(
      createElement(EvolutionWizard, {
        connection: baseConn,
        canManage: true,
        metaConnected: false,
        onChanged: () => {},
        initialStateOverride: {
          visualState: "waiting_qr",
          qrBase64: SAMPLE_PNG_QR,
          pairingCode: "PAIR-8899",
        },
      })
    );
    expect(htmlWithQr).toContain(SAMPLE_PNG_QR);
    expect(htmlWithQr).toContain("PAIR-8899");
    expect(htmlWithQr).toContain("Actualizar QR");

    const htmlPairingOnly = renderToStaticMarkup(createElement(EvolutionWizard, {
      connection: baseConn, canManage: true, metaConnected: false, onChanged: () => {},
      initialStateOverride: { visualState: "waiting_qr", pairingCode: "PAIR-ONLY", qrBase64: null },
    }));
    expect(htmlPairingOnly).toContain("PAIR-ONLY");

    const htmlConnected = renderToStaticMarkup(
      createElement(EvolutionWizard, {
        connection: { ...baseConn, status: "connected" },
        canManage: true,
        metaConnected: false,
        onChanged: () => {},
      })
    );
    expect(htmlConnected).toContain("Conectado");
    expect(htmlConnected).toContain("5215599990000");
    expect(htmlConnected).toContain("Desconectar Evolution");

    const htmlReconnect = renderToStaticMarkup(
      createElement(EvolutionWizard, {
        connection: { ...baseConn, status: "reconnect_required" },
        canManage: true,
        metaConnected: false,
        onChanged: () => {},
      })
    );
    expect(htmlReconnect).toContain("Reconexión requerida");
    expect(htmlReconnect).toContain("Reconectar con QR");

    const htmlUnavailable = renderToStaticMarkup(
      createElement(EvolutionWizard, {
        connection: baseConn,
        canManage: true,
        metaConnected: false,
        onChanged: () => {},
        initialStateOverride: {
          visualState: "service_unavailable",
          errorBanner: mapEvolutionHttpError(503),
        },
      })
    );
    expect(htmlUnavailable).toContain("Servicio no disponible");

    const htmlConflict = renderToStaticMarkup(
      createElement(EvolutionWizard, {
        connection: null,
        canManage: true,
        metaConnected: true,
        onChanged: () => {},
      })
    );
    expect(htmlConflict).toContain("Meta) está conectado actualmente");
  });

  it("Composer bloquea >24h en Meta y mantiene texto libre en Evolution >24h; MessageThread distingue envíos inciertos", () => {
    const baseConv: ConversationDto = {
      id: "cv_ui_1",
      channel: "whatsapp",
      contact: { id: "ct_1", name: "Cliente UI", phone: "525511112222" },
      stageName: "Nuevo",
      aiEnabled: true,
      handoffAt: null,
      handoffReason: null,
      lastInboundAt: "2026-11-01T10:00:00.000Z",
      lastMessageAt: "2026-11-01T10:00:00.000Z",
      unreadCount: 0,
      windowOpen: false,
      windowRemainingMs: 0,
      humanWindow: null,
      composer: {
        media: true,
        structured: true,
        quoteReply: true,
        templatesSupported: true,
        windowless: false,
      },
      preview: "Hola",
      anuncio: null,
    };

    const htmlMetaClosed = renderToStaticMarkup(
      createElement(Composer, {
        conversation: baseConv,
        onSend: async () => null,
        onSent: () => {},
      })
    );
    expect(htmlMetaClosed).toContain("La ventana de 24 horas está cerrada.");

    const htmlEvoOpen = renderToStaticMarkup(
      createElement(Composer, {
        conversation: {
          ...baseConv,
          windowOpen: true,
          windowRemainingMs: Number.MAX_SAFE_INTEGER,
          composer: {
            ...baseConv.composer,
            templatesSupported: false,
            windowless: true,
          },
        },
        onSend: async () => null,
        onSent: () => {},
      })
    );
    expect(htmlEvoOpen).not.toContain("La ventana de 24 horas está cerrada.");
    expect(htmlEvoOpen).toContain("Escribe una respuesta…");
    expect(htmlEvoOpen).toContain("Sesión activa · sin límite de 24 h");

    const uncertainMsg: MessageDto = {
      id: "msg_unc_1",
      conversationId: "cv_ui_1",
      direction: "out",
      type: "text",
      text: "Mensaje incierto",
      status: "failed",
      error: ENVIO_INCIERTO_AVISO,
      aiGenerated: false,
      origin: "operator",
      media: null,
      quotable: false,
      replyTo: null,
      deliveryUncertainty: true,
      attemptId: "woa_1",
      deliveryHint: ENVIO_INCIERTO_AVISO,
      createdAt: "2026-12-01T10:00:00.000Z",
    };
    const htmlThread = renderToStaticMarkup(
      createElement(MessageThread, {
        messages: [uncertainMsg],
        contactName: "Cliente UI",
        onCheckDeliveryStatus: async () => "Estado consultado.",
      })
    );
    expect(htmlThread).toContain("Envío sin confirmar.");
    expect(htmlThread).toContain("Verificar estado");
    expect(describeDeliveryCheck([uncertainMsg], uncertainMsg.id)).toContain("sigue sin confirmar");
    expect(describeDeliveryCheck([{ ...uncertainMsg, deliveryUncertainty: false, status: "delivered" }], uncertainMsg.id)).toBe("Estado registrado: Entregado.");
    expect(describeDeliveryCheck([{ ...uncertainMsg, id: "ajeno", deliveryUncertainty: false, status: "delivered" }], uncertainMsg.id)).toContain("No hay confirmación local");
    expect(describeDeliveryCheck(null, uncertainMsg.id)).toContain("No se pudo consultar");

    const htmlStartEvo = renderToStaticMarkup(
      createElement(StartConversation, {
        contactId: "ct_1",
        initialTemplatesSupported: false,
        onStarted: () => {},
      })
    );
    expect(htmlStartEvo).toContain("start-conversation-evolution");
    expect(htmlStartEvo).toContain("Enviar e iniciar conversación");
  });

  it("verifica por código que la UI de Evolution cancela polling al desmontar y jamás usa almacenamiento persistente ni secretos", () => {
    const evoWizSrc = readFileSync(
      path.resolve(process.cwd(), "src/components/settings/evolution-wizard.tsx"),
      "utf8"
    );
    const waWizSrc = readFileSync(
      path.resolve(process.cwd(), "src/components/settings/whatsapp-wizard.tsx"),
      "utf8"
    );

    expect(evoWizSrc).toContain("AbortController");
    expect(evoWizSrc).toContain("pollAbortRef.current?.abort()");
    expect(evoWizSrc).toContain("clearTimeout(pollTimerRef.current)");
    expect(evoWizSrc).toContain("pollInFlightRef");
    for (const src of [evoWizSrc, waWizSrc]) {
      expect(src).not.toContain("localStorage");
      expect(src).not.toContain("sessionStorage");
      expect(src).not.toContain("EVOLUTION_API_KEY");
      expect(src).not.toContain("EVOLUTION_WEBHOOK_TOKEN");
      expect(src).not.toContain("tokenCipher");
      expect(src).not.toContain("webhookSecret");
    }
  });
});
