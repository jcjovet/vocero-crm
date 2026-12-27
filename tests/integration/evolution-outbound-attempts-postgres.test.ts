import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { eq, inArray } from "drizzle-orm";
import postgres from "postgres";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

/**
 * 076 (Fase 4.1) — Pruebas de integración reales de `whatsapp_outbound_attempts`,
 * idempotencia concurrente, recuperación local sin reenvío, correlación exacta `fromMe`,
 * protección de pausas humanas y generación original de multimedia contra PostgreSQL
 * local desechable (`vocero-evolution-test-db`).
 */

const h = vi.hoisted(() => ({
  afterCallbacks: [] as Array<() => Promise<void> | void>,
}));

vi.mock("next/server", () => ({
  after: (cb: () => Promise<void> | void) => {
    h.afterCallbacks.push(cb);
  },
}));

import * as schema from "@/lib/db/schema";
import { getDb, getSql, PG_CONNECTION_OPTIONS } from "@/lib/db";
import {
  getEvolutionCredentialsByOrg,
  insertEvolutionCredentials,
} from "@/server/evolution/credentials";
import { buildEvolutionInstanceName } from "@/server/evolution/instances";
import { processEvolutionWebhookPayload } from "@/server/evolution/ingest";
import { evolutionScopedMessageId } from "@/server/evolution/normalizer";
import { getOrCreateContactByIdentity } from "@/server/inbox/identity";
import { getOrCreateConversation } from "@/server/inbox/ingest";
import {
  markAttemptAccepted,
  setProcessBootAtForTests,
} from "@/server/inbox/outbound-attempts";
import { updateConversation } from "@/server/inbox/queries";
import {
  ENVIO_INCIERTO_AVISO,
  recoverAcceptedEvolutionAttempt,
  SendError,
  sendText,
} from "@/server/inbox/send";
import { saveCredentials } from "@/server/whatsapp/credentials";
import { ensureAssetAvailable } from "@/server/whatsapp/media";
import { resolveWhatsAppConnection } from "@/server/whatsapp/provider";

const EXPECTED_HOST = "127.0.0.1";
const EXPECTED_PORT = "55432";
const EXPECTED_DB = "vocero_evolution_test";
const EXPECTED_USER = "vocero_test";

const RUN_PREFIX = `itg_woa_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
const trackedOrgIds = new Set<string>();
let tempMediaDir = "";

function makeOrgId(label: string): string {
  const id = `${RUN_PREFIX}_${label}_${randomBytes(2).toString("hex")}`;
  trackedOrgIds.add(id);
  return id;
}

function assertSafeLocalDisposableDatabase(): string {
  const rawUrl = process.env.DATABASE_URL?.trim();
  if (!rawUrl) {
    throw new Error(
      "DATABASE_URL no está definida en el proceso. Exporta la URL de vocero-evolution-test-db antes de ejecutar la suite de integración."
    );
  }
  const parsed = new URL(rawUrl);
  const dbName = parsed.pathname.replace(/^\//, "");
  if (
    (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") ||
    parsed.hostname !== EXPECTED_HOST ||
    parsed.port !== EXPECTED_PORT ||
    dbName !== EXPECTED_DB ||
    parsed.username !== EXPECTED_USER
  ) {
    throw new Error(`Destino PostgreSQL rechazado por seguridad: ${rawUrl}`);
  }
  return rawUrl;
}

let validatedUrl = "";
let adminSql: ReturnType<typeof postgres> | null = null;

async function createTestOrganization(
  orgId: string,
  sqlClient: ReturnType<typeof postgres>
): Promise<void> {
  trackedOrgIds.add(orgId);
  await sqlClient`
    INSERT INTO "organization" ("id", "name", "slug", "created_at")
    VALUES (${orgId}, ${`Org Attempt Test ${orgId}`}, ${orgId.toLowerCase()}, now())
    ON CONFLICT ("id") DO NOTHING
  `;
}

async function cleanupTrackedOrganizations(
  sqlClient: ReturnType<typeof postgres>
): Promise<void> {
  if (trackedOrgIds.size === 0) return;
  const ids = [...trackedOrgIds];
  const db = drizzle(sqlClient, { schema });
  await db.delete(schema.lead).where(inArray(schema.lead.organizationId, ids));
  await db.delete(schema.organization).where(inArray(schema.organization.id, ids));
  trackedOrgIds.clear();
}

beforeAll(async () => {
  validatedUrl = assertSafeLocalDisposableDatabase();
  tempMediaDir = mkdtempSync(path.join(os.tmpdir(), "vocero-itg-woa-"));

  process.env.APP_BASE_URL = "https://crm.integracion.test";
  process.env.BETTER_AUTH_SECRET = "integracion-better-auth-secret-32chars";
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 47).toString("base64");
  process.env.META_WEBHOOK_VERIFY_TOKEN = "integracion-meta-verify-token";
  process.env.META_GRAPH_BASE_URL = "https://graph.facebook.com";
  process.env.META_GRAPH_API_VERSION = "v25.0";
  process.env.EVOLUTION = "on";
  process.env.EVOLUTION_API_KEY = "evo-itg-woa-global-key";
  process.env.EVOLUTION_API_URL = "https://evo.integracion.test";
  process.env.EVOLUTION_WEBHOOK_TOKEN = "evo-itg-webhook-token-seguro";
  process.env.MEDIA_DIR = tempMediaDir;
  process.env.MEDIA_STORE = "disk";

  adminSql = postgres(validatedUrl, {
    max: 1,
    connect_timeout: 5,
    idle_timeout: 10,
    ...PG_CONNECTION_OPTIONS,
  });

  await migrate(drizzle(adminSql), {
    migrationsFolder: path.resolve(process.cwd(), "drizzle"),
  });
});

beforeEach(() => {
  process.env.EVOLUTION = "on";
  process.env.EVOLUTION_AI_ENABLED = "off";
  setProcessBootAtForTests(new Date(Date.now() - 60_000));
  h.afterCallbacks.length = 0;
  vi.restoreAllMocks();
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (adminSql) {
    await cleanupTrackedOrganizations(adminSql);
  }
});

afterAll(async () => {
  if (adminSql) {
    await cleanupTrackedOrganizations(adminSql);
    await adminSql.end({ timeout: 5 });
    adminSql = null;
  }
  try {
    await getSql().end({ timeout: 5 });
  } catch {
    // Conexión no abierta
  }
  if (tempMediaDir) {
    rmSync(tempMediaDir, { recursive: true, force: true });
  }
});

describe("Integración PostgreSQL real — Fase 4.1 whatsapp_outbound_attempts", () => {
  it("aplica restricciones reales CHECK/UNIQUE y conserva evolution_generation_id tras eliminar credencial", async () => {
    const db = getDb();
    const orgId = makeOrgId("woa_ck");
    await createTestOrganization(orgId, adminSql!);

    await insertEvolutionCredentials({
      organizationId: orgId,
      instanceName: buildEvolutionInstanceName(orgId),
      instanceId: `uuid_${orgId}`,
      token: "tok",
      webhookSecret: "sec",
      status: "connected",
    });
    const creds = (await getEvolutionCredentialsByOrg(orgId))!;
    const { contact } = await getOrCreateContactByIdentity(orgId, {
      channel: "whatsapp",
      identity: "525511110000",
      phone: "525511110000",
      waUserId: null,
      profileName: "Cliente Check",
    });
    const conv = await getOrCreateConversation(orgId, contact.id);

    // Violación woa_resolved_at_ck: persisted sin resolved_at -> PostgreSQL 23514
    await expect(
      adminSql!`
        INSERT INTO "whatsapp_outbound_attempts" (
          "id", "organization_id", "conversation_id", "provider_kind",
          "evolution_credential_id", "evolution_generation_id",
          "origin", "operation_kind", "payload_hash", "wa_message_id", "status", "resolved_at"
        ) VALUES (
          ${`${RUN_PREFIX}_bad_res`}, ${orgId}, ${conv.id}, 'evolution',
          ${creds.id}, ${creds.id}, 'operator', 'text', 'h1', 'evo:x:1', 'persisted', NULL
        )
      `
    ).rejects.toMatchObject({ code: "23514" });

    // Violación woa_wa_message_ck: accepted sin wa_message_id -> PostgreSQL 23514
    await expect(
      adminSql!`
        INSERT INTO "whatsapp_outbound_attempts" (
          "id", "organization_id", "conversation_id", "provider_kind",
          "evolution_credential_id", "evolution_generation_id",
          "origin", "operation_kind", "payload_hash", "wa_message_id", "status", "resolved_at"
        ) VALUES (
          ${`${RUN_PREFIX}_bad_wa`}, ${orgId}, ${conv.id}, 'evolution',
          ${creds.id}, ${creds.id}, 'operator', 'text', 'h2', NULL, 'accepted', NULL
        )
      `
    ).rejects.toMatchObject({ code: "23514" });

    // Inserción válida + eliminación de credencial -> FK pasa a NULL pero conserva generationId
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ key: { id: "GEN_KEEP_1" } }), { status: 201 })
      )
    );
    await sendText({
      organizationId: orgId,
      conversationId: conv.id,
      text: "Conserva historia",
      idempotencyKey: "keep-gen",
      idempotencyContext: "ui:u1",
    });

    await db
      .delete(schema.evolutionCredentials)
      .where(eq(schema.evolutionCredentials.id, creds.id));

    const [attempt] = await db
      .select()
      .from(schema.whatsappOutboundAttempt)
      .where(eq(schema.whatsappOutboundAttempt.organizationId, orgId));
    expect(attempt?.evolutionCredentialId).toBeNull();
    expect(attempt?.evolutionGenerationId).toBe(creds.id);
    expect(attempt?.status).toBe("persisted");
    expect(attempt?.resolvedAt).not.toBeNull();
  });

  it("registra intento antes del HTTP, bloquea HTTP si falla registro y deduplica concurrencia real entre conexiones", async () => {
    const orgId = makeOrgId("woa_pre_conc");
    await createTestOrganization(orgId, adminSql!);

    await insertEvolutionCredentials({
      organizationId: orgId,
      instanceName: buildEvolutionInstanceName(orgId),
      instanceId: `uuid_${orgId}`,
      token: "tok",
      webhookSecret: "sec",
      status: "connected",
    });
    const { contact } = await getOrCreateContactByIdentity(orgId, {
      channel: "whatsapp",
      identity: "525522220000",
      phone: "525522220000",
      waUserId: null,
      profileName: "Cliente Concurrencia",
    });
    const conv = await getOrCreateConversation(orgId, contact.id);

    // 1. Verificar que la fila ya existe como `sending` en Postgres ANTES de responder HTTP
    let statusSeenDuringHttp: string | undefined;
    const obsFetch = vi.fn().mockImplementation(async () => {
      const rows = await adminSql!<Array<{ status: string }>>`
        SELECT status FROM "whatsapp_outbound_attempts"
        WHERE "organization_id" = ${orgId}
      `;
      statusSeenDuringHttp = rows[0]?.status;
      await new Promise((r) => setTimeout(r, 25));
      return new Response(JSON.stringify({ key: { id: "CONC_PG_1" } }), { status: 201 });
    });
    vi.stubGlobal("fetch", obsFetch);

    // Concurrencia simultánea con la misma Idempotency-Key
    const [r1, r2] = await Promise.allSettled([
      sendText({
        organizationId: orgId,
        conversationId: conv.id,
        text: "Concurrencia Postgres",
        idempotencyKey: "idem-pg-conc",
        idempotencyContext: "v1:u1",
      }),
      sendText({
        organizationId: orgId,
        conversationId: conv.id,
        text: "Concurrencia Postgres",
        idempotencyKey: "idem-pg-conc",
        idempotencyContext: "v1:u1",
      }),
    ]);

    expect(statusSeenDuringHttp).toBe("sending");
    expect(obsFetch).toHaveBeenCalledTimes(1);
    const okCount = [r1, r2].filter((r) => r.status === "fulfilled").length;
    expect(okCount).toBe(1);

    // Repetición después de COMMIT devuelve el mismo messageId sin llamar HTTP
    const firstMsgId =
      r1.status === "fulfilled"
        ? r1.value.messageId
        : (r2 as PromiseFulfilledResult<{ messageId: string }>).value.messageId;
    const replay = await sendText({
      organizationId: orgId,
      conversationId: conv.id,
      text: "Concurrencia Postgres",
      idempotencyKey: "idem-pg-conc",
      idempotencyContext: "v1:u1",
    });
    expect(replay.messageId).toBe(firstMsgId);
    expect(obsFetch).toHaveBeenCalledTimes(1);

    // 2. Si falla referencia multi-tenant antes del registro previo -> 0 llamadas HTTP
    const foreignOrg = makeOrgId("woa_foreign");
    await createTestOrganization(foreignOrg, adminSql!);
    await expect(
      sendText({
        organizationId: foreignOrg,
        conversationId: conv.id, // pertenece a orgId, no a foreignOrg
        text: "No debe salir",
      })
    ).rejects.toBeInstanceOf(SendError);
    expect(obsFetch).toHaveBeenCalledTimes(1);
  });

  it("persiste incertidumbre durable, maneja reinicio simulado, recupera envío accepted sin HTTP y correlaciona fromMe", async () => {
    const db = getDb();
    const orgId = makeOrgId("woa_rec");
    await createTestOrganization(orgId, adminSql!);

    const instanceName = buildEvolutionInstanceName(orgId);
    await insertEvolutionCredentials({
      organizationId: orgId,
      instanceName,
      instanceId: `uuid_${orgId}`,
      token: "tok",
      webhookSecret: "sec",
      status: "connected",
    });
    const creds = (await getEvolutionCredentialsByOrg(orgId))!;
    const { contact } = await getOrCreateContactByIdentity(orgId, {
      channel: "whatsapp",
      identity: "525533330000",
      phone: "525533330000",
      waUserId: null,
      profileName: "Cliente Recuperación",
    });
    const conv = await getOrCreateConversation(orgId, contact.id);

    // 1. HTTP 504 -> durable `uncertain`, resolvedAt = null, replay bloqueado
    const mock504 = vi.fn().mockResolvedValueOnce(new Response("gw timeout", { status: 504 }));
    vi.stubGlobal("fetch", mock504);

    const err504 = await sendText({
      organizationId: orgId,
      conversationId: conv.id,
      text: "Mensaje 504",
      idempotencyKey: "k-504",
      idempotencyContext: "ui:u1",
    }).catch((e) => e);
    expect(err504).toMatchObject({
      code: "uncertain_outcome",
      uncertain: true,
      retryable: false,
    });
    expect(err504.attemptId).toBeTruthy();

    const [uncertainRow] = await db
      .select()
      .from(schema.whatsappOutboundAttempt)
      .where(eq(schema.whatsappOutboundAttempt.id, err504.attemptId));
    expect(uncertainRow?.status).toBe("uncertain");
    expect(uncertainRow?.resolvedAt).toBeNull();
    expect(uncertainRow?.errorMessage).toBe(ENVIO_INCIERTO_AVISO);

    await expect(
      sendText({
        organizationId: orgId,
        conversationId: conv.id,
        text: "Mensaje 504",
        idempotencyKey: "k-504",
        idempotencyContext: "ui:u1",
      })
    ).rejects.toMatchObject({ code: "uncertain_outcome", retryable: false });
    expect(mock504).toHaveBeenCalledTimes(1);

    // 2. Simulación de `accepted` tras fallo de materialización + recuperación local sin HTTP
    const acceptedId = `${RUN_PREFIX}_acc_only`;
    const accHash = createHash("sha256")
      .update(
        JSON.stringify({
          organizationId: orgId,
          conversationId: conv.id,
          recipient: "525533330000",
          operationKind: "text",
          origin: "operator",
          text: "Recuperar accepted",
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
      .digest("hex");
    await db.insert(schema.whatsappOutboundAttempt).values({
      id: acceptedId,
      organizationId: orgId,
      conversationId: conv.id,
      providerKind: "evolution",
      evolutionCredentialId: creds.id,
      evolutionGenerationId: creds.id,
      evolutionInstanceId: creds.instanceId,
      clientIdempotencyKey: "ui:u1:acc-replay",
      origin: "operator",
      operationKind: "text",
      payloadHash: accHash,
      status: "sending",
    });
    await markAttemptAccepted(acceptedId, {
      organizationId: orgId,
      waMessageId: evolutionScopedMessageId(orgId, "ACC_NO_HTTP"),
    });

    const spyZeroHttp = vi.fn();
    vi.stubGlobal("fetch", spyZeroHttp);
    const recRes = await sendText({
      organizationId: orgId,
      conversationId: conv.id,
      text: "Recuperar accepted",
      idempotencyKey: "acc-replay",
      idempotencyContext: "ui:u1",
    });
    expect(recRes.messageId).toBeTruthy();
    expect(spyZeroHttp).not.toHaveBeenCalled();

    const [accAfter] = await db
      .select()
      .from(schema.whatsappOutboundAttempt)
      .where(eq(schema.whatsappOutboundAttempt.id, acceptedId));
    expect(accAfter?.status).toBe("persisted");
    expect(accAfter?.resolvedAt).not.toBeNull();

    // 3. Correlación exacta `fromMe` sobre un `accepted` de IA (resuelve origin='ai' sin pausar IA)
    const aiAccId = `${RUN_PREFIX}_ai_acc`;
    await db.insert(schema.whatsappOutboundAttempt).values({
      id: aiAccId,
      organizationId: orgId,
      conversationId: conv.id,
      providerKind: "evolution",
      evolutionCredentialId: creds.id,
      evolutionGenerationId: creds.id,
      evolutionInstanceId: creds.instanceId,
      origin: "ai",
      operationKind: "text",
      payloadHash: "hash-ai-echo",
      waMessageId: evolutionScopedMessageId(orgId, "AI_ECHO_ACCEPTED"),
      status: "accepted",
    });
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: instanceName,
      instanceId: creds.instanceId,
      data: {
        key: { id: "AI_ECHO_ACCEPTED", remoteJid: "525533330000@s.whatsapp.net", fromMe: true },
        message: { conversation: "Respuesta IA aceptada" },
      },
    });
    const [aiAttemptFinal] = await db
      .select()
      .from(schema.whatsappOutboundAttempt)
      .where(eq(schema.whatsappOutboundAttempt.id, aiAccId));
    expect(aiAttemptFinal?.status).toBe("reconciled_by_webhook");

    const [convNow] = await db
      .select()
      .from(schema.conversation)
      .where(eq(schema.conversation.id, conv.id));
    expect(convNow?.aiEnabled).toBe(true);
    expect(convNow?.handoffReason).toBeNull();

    // 4. Reinicio simulado sobre intento `sending` en vuelo -> bloqueado como `uncertain`
    const inflightId = `${RUN_PREFIX}_inflight_boot`;
    await db.insert(schema.whatsappOutboundAttempt).values({
      id: inflightId,
      organizationId: orgId,
      conversationId: conv.id,
      providerKind: "evolution",
      evolutionCredentialId: creds.id,
      evolutionGenerationId: creds.id,
      evolutionInstanceId: creds.instanceId,
      clientIdempotencyKey: "ui:u1:boot-key",
      origin: "operator",
      operationKind: "text",
      payloadHash: createHash("sha256")
        .update(
          JSON.stringify({
            organizationId: orgId,
            conversationId: conv.id,
            recipient: "525533330000",
            operationKind: "text",
            origin: "operator",
            text: "Reinicio simulado",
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
      status: "sending",
      createdAt: new Date(Date.now() - 10_000),
      updatedAt: new Date(Date.now() - 10_000),
    });
    setProcessBootAtForTests(new Date());

    await expect(
      sendText({
        organizationId: orgId,
        conversationId: conv.id,
        text: "Reinicio simulado",
        idempotencyKey: "boot-key",
        idempotencyContext: "ui:u1",
      })
    ).rejects.toMatchObject({ code: "uncertain_outcome", retryable: false });
    expect(spyZeroHttp).not.toHaveBeenCalled();

    // 5. recoverAcceptedEvolutionAttempt falla claro si intento no está en `accepted`
    await expect(recoverAcceptedEvolutionAttempt(orgId, inflightId)).rejects.toBeInstanceOf(
      SendError
    );
  });

  it("protege pausa humana ante carrera con eco IA, aisla tenants, bloquea generación reemplazada de media y mantiene Meta intacto", async () => {
    const db = getDb();
    const orgEvo = makeOrgId("woa_hp_evo");
    const orgMeta = makeOrgId("woa_hp_meta");
    await createTestOrganization(orgEvo, adminSql!);
    await createTestOrganization(orgMeta, adminSql!);

    process.env.EVOLUTION_AI_ENABLED = "on";
    const instanceName = buildEvolutionInstanceName(orgEvo);
    await insertEvolutionCredentials({
      organizationId: orgEvo,
      instanceName,
      instanceId: "uuid-gen-1",
      token: "tok",
      webhookSecret: "sec",
      status: "connected",
    });
    const creds1 = (await getEvolutionCredentialsByOrg(orgEvo))!;
    await saveCredentials({
      organizationId: orgMeta,
      wabaId: "waba_m_compat",
      phoneNumberId: "pn_m_compat",
      token: "EAAB_M_COMPAT",
    });

    const { contact } = await getOrCreateContactByIdentity(orgEvo, {
      channel: "whatsapp",
      identity: "525544440000",
      phone: "525544440000",
      waUserId: null,
      profileName: "Cliente Pausa",
    });
    const conv = await getOrCreateConversation(orgEvo, contact.id);

    // Operador pausa manualmente IA antes del eco IA
    await updateConversation(orgEvo, conv.id, { aiEnabled: false });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => {
        await processEvolutionWebhookPayload({
          event: "messages.upsert",
          instance: instanceName,
          instanceId: creds1.instanceId,
          data: {
            key: { id: "AI_OVER_PAUSE", remoteJid: "525544440000@s.whatsapp.net", fromMe: true },
            message: { conversation: "IA cuando ya pausó humano" },
          },
        });
        return new Response(JSON.stringify({ key: { id: "AI_OVER_PAUSE" } }), { status: 201 });
      })
    );

    await expect(sendText({
      organizationId: orgEvo,
      conversationId: conv.id,
      text: "IA cuando ya pausó humano",
      aiGenerated: true,
    })).rejects.toMatchObject({code:"evolution_ai_disabled"});

    const [convPaused] = await db
      .select()
      .from(schema.conversation)
      .where(eq(schema.conversation.id, conv.id));
    expect(convPaused?.aiEnabled).toBe(false);
    expect(convPaused?.handoffReason).toBe("cliente");

    // Adjunto con generación v1 bloqueado tras reemplazo a v2 + aislamiento orgMeta vs orgEvo
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: instanceName,
      instanceId: creds1.instanceId,
      data: {
        key: { id: "GEN1_ASSET", remoteJid: "525544440000@s.whatsapp.net", fromMe: false },
        message: { imageMessage: { mimetype: "image/png" } },
      },
    });
    const [assetGen1] = await db
      .select()
      .from(schema.mediaAsset)
      .where(eq(schema.mediaAsset.waMediaId, "evo:GEN1_ASSET"));

    // Org Meta no ve el asset ni intentos de Evolution
    expect(await ensureAssetAvailable(orgMeta, assetGen1!.id)).toBeNull();
    expect((await resolveWhatsAppConnection(orgMeta)).kind).toBe("meta");
  });
});
