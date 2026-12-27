import { randomBytes } from "node:crypto";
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
 * 076 (Fase 4) — Pruebas de integración reales de transporte WhatsApp (Meta vs
 * Evolution API simulada) contra PostgreSQL local desechable (`vocero-evolution-test-db`).
 *
 * Requisitos obligatorios:
 * - `DATABASE_URL` explícita en el proceso (jamás se carga `.env`).
 * - Destino estricto: `127.0.0.1:55432`, base `vocero_evolution_test`, usuario `vocero_test`.
 * - Sin mocks de Drizzle ni llamadas externas reales.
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
import { SendError, sendMediaMessage, sendText } from "@/server/inbox/send";
import { reaccionar } from "@/server/inbox/reacciones";
import { getOrCreateContactByIdentity } from "@/server/inbox/identity";
import { getOrCreateConversation } from "@/server/inbox/ingest";
import { saveCredentials } from "@/server/whatsapp/credentials";
import { ensureAssetAvailable, leerAdjunto } from "@/server/whatsapp/media";
import { resolveWhatsAppConnection } from "@/server/whatsapp/provider";

const EXPECTED_HOST = "127.0.0.1";
const EXPECTED_PORT = "55432";
const EXPECTED_DB = "vocero_evolution_test";
const EXPECTED_USER = "vocero_test";

const RUN_PREFIX = `itg_tr_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
const trackedOrgIds = new Set<string>();
const trackedUserIds = new Set<string>();
let tempMediaDir = "";

function makeOrgId(label: string): string {
  const id = `${RUN_PREFIX}_${label}_${randomBytes(2).toString("hex")}`;
  trackedOrgIds.add(id);
  return id;
}

async function createTestUserAndMember(
  orgId: string,
  label: string,
  sqlClient: ReturnType<typeof postgres>
): Promise<string> {
  const suffix = randomBytes(3).toString("hex");
  const userId = `${RUN_PREFIX}_usr_${label}_${suffix}`;
  const memberId = `${RUN_PREFIX}_mem_${label}_${suffix}`;
  const email = `${userId.toLowerCase()}@integracion.test`;
  trackedUserIds.add(userId);

  await sqlClient`
    INSERT INTO "user" ("id", "name", "email", "email_verified", "created_at", "updated_at")
    VALUES (${userId}, ${`Operador Test ${label}`}, ${email}, false, now(), now())
  `;
  await sqlClient`
    INSERT INTO "member" ("id", "organization_id", "user_id", "role", "created_at")
    VALUES (${memberId}, ${orgId}, ${userId}, 'owner', now())
  `;
  return userId;
}

function assertSafeLocalDisposableDatabase(): string {
  const rawUrl = process.env.DATABASE_URL?.trim();
  if (!rawUrl) {
    throw new Error(
      "DATABASE_URL no está definida en el proceso. Exporta la URL de vocero-evolution-test-db antes de ejecutar la suite de integración (nunca se carga .env)."
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("DATABASE_URL no es una URL válida.");
  }
  const dbName = parsed.pathname.replace(/^\//, "");
  if (
    (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") ||
    parsed.hostname !== EXPECTED_HOST ||
    parsed.port !== EXPECTED_PORT ||
    dbName !== EXPECTED_DB ||
    parsed.username !== EXPECTED_USER
  ) {
    throw new Error(
      `Destino PostgreSQL rechazado por seguridad: host=${parsed.hostname}, port=${parsed.port || "(vacío)"}, db=${dbName}, user=${parsed.username || "(vacío)"}.`
    );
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
    VALUES (${orgId}, ${`Org Transport Test ${orgId}`}, ${orgId.toLowerCase()}, now())
    ON CONFLICT ("id") DO NOTHING
  `;
}

async function cleanupTrackedOrganizations(
  sqlClient: ReturnType<typeof postgres>
): Promise<void> {
  const db = drizzle(sqlClient, { schema });
  if (trackedOrgIds.size > 0) {
    const ids = [...trackedOrgIds];
    await db.delete(schema.lead).where(inArray(schema.lead.organizationId, ids));
    await db.delete(schema.organization).where(inArray(schema.organization.id, ids));
    trackedOrgIds.clear();
  }
  if (trackedUserIds.size > 0) {
    const userIds = [...trackedUserIds];
    await db.delete(schema.user).where(inArray(schema.user.id, userIds));
    trackedUserIds.clear();
  }
}

beforeAll(async () => {
  validatedUrl = assertSafeLocalDisposableDatabase();
  tempMediaDir = mkdtempSync(path.join(os.tmpdir(), "vocero-itg-media-"));

  process.env.APP_BASE_URL = "https://crm.integracion.test";
  process.env.BETTER_AUTH_SECRET = "integracion-better-auth-secret-32chars";
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 47).toString("base64");
  process.env.META_WEBHOOK_VERIFY_TOKEN = "integracion-meta-verify-token";
  process.env.META_GRAPH_BASE_URL = "https://graph.facebook.com";
  process.env.META_GRAPH_API_VERSION = "v25.0";
  process.env.EVOLUTION = "on";
  process.env.EVOLUTION_API_KEY = "evo-itg-tr-global-key-no-real";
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

  const identity = await adminSql<Array<{ db: string; usr: string }>>`
    SELECT current_database() AS db, current_user AS usr
  `;
  if (identity[0]?.db !== EXPECTED_DB || identity[0]?.usr !== EXPECTED_USER) {
    throw new Error(
      `Identidad PostgreSQL inesperada: db=${identity[0]?.db}, usr=${identity[0]?.usr}`
    );
  }

  await migrate(drizzle(adminSql), {
    migrationsFolder: path.resolve(process.cwd(), "drizzle"),
  });
});

beforeEach(() => {
  process.env.EVOLUTION = "on";
  process.env.EVOLUTION_AI_ENABLED = "off";
  process.env.EVOLUTION_API_KEY = "evo-itg-tr-global-key-no-real";
  process.env.EVOLUTION_API_URL = "https://evo.integracion.test";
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
    // Conexión lazy no abierta
  }
  if (tempMediaDir) {
    rmSync(tempMediaDir, { recursive: true, force: true });
  }
});

describe("Integración PostgreSQL real — Fase 4 Transporte saliente y multimedia", () => {
  it("selecciona Meta vs Evolution por org, falla cerrado ante credenciales contradictorias y jamás hace fallback a Meta", async () => {
    const orgMeta = makeOrgId("tr_meta");
    const orgEvo = makeOrgId("tr_evo");
    const orgConf = makeOrgId("tr_conf");
    await createTestOrganization(orgMeta, adminSql!);
    await createTestOrganization(orgEvo, adminSql!);
    await createTestOrganization(orgConf, adminSql!);

    await saveCredentials({
      organizationId: orgMeta,
      wabaId: "waba_tr_1",
      phoneNumberId: "pn_tr_1",
      token: "EAAB_TR_META",
    });

    await insertEvolutionCredentials({
      organizationId: orgEvo,
      instanceName: buildEvolutionInstanceName(orgEvo),
      instanceId: `uuid_${orgEvo}`,
      token: "tok_evo_1",
      webhookSecret: "sec_evo_1",
      status: "connected",
    });

    expect((await resolveWhatsAppConnection(orgMeta)).kind).toBe("meta");
    expect((await resolveWhatsAppConnection(orgEvo)).kind).toBe("evolution");

    // Apagar bandera con fila Evolution presente -> bloqueado sin fallback Meta
    process.env.EVOLUTION = "off";
    await expect(resolveWhatsAppConnection(orgEvo)).rejects.toMatchObject({
      code: "provider_disabled",
    });
    expect((await resolveWhatsAppConnection(orgMeta)).kind).toBe("meta");
    process.env.EVOLUTION = "on";

    // Credenciales contradictorias insertadas directo en Postgres -> falla cerrado
    await saveCredentials({
      organizationId: orgConf,
      wabaId: "waba_conf",
      phoneNumberId: "pn_conf",
      token: "EAAB_CONF",
    });
    await insertEvolutionCredentials({
      organizationId: orgConf,
      instanceName: buildEvolutionInstanceName(orgConf),
      instanceId: `uuid_${orgConf}`,
      token: "tok_conf",
      webhookSecret: "sec_conf",
      status: "connected",
    });
    await expect(resolveWhatsAppConnection(orgConf)).rejects.toMatchObject({
      code: "provider_conflict",
    });
  });

  it("persiste evo:<org>:<keyId>, reconcilia ecos fromMe anterior/posterior en Postgres real y avanza estados", async () => {
    const db = getDb();
    const orgId = makeOrgId("tr_echo");
    await createTestOrganization(orgId, adminSql!);

    const instanceName = buildEvolutionInstanceName(orgId);
    await insertEvolutionCredentials({
      organizationId: orgId,
      instanceName,
      instanceId: `uuid_${orgId}`,
      token: "tok_echo",
      webhookSecret: "sec_echo",
      status: "connected",
    });

    const { contact } = await getOrCreateContactByIdentity(orgId, {
      channel: "whatsapp",
      identity: "525511112222",
      phone: "525511112222",
      waUserId: null,
      profileName: "Cliente Echo",
    });
    const conv = await getOrCreateConversation(orgId, contact.id);

    // 1. Eco fromMe LLEGANDO ANTES de que persistOutbound guarde la respuesta IA
    const fetchRace = vi.fn().mockImplementation(async () => {
      await processEvolutionWebhookPayload({
        event: "messages.upsert",
        instance: instanceName,
        instanceId: `uuid_${orgId}`,
        data: {
          key: {
            id: "PG_RACE_KEY_1",
            remoteJid: "525511112222@s.whatsapp.net",
            fromMe: true,
          },
          message: { conversation: "Respuesta IA rápida" },
        },
      });
      return new Response(
        JSON.stringify({ key: { id: "PG_RACE_KEY_1" }, status: "PENDING" }),
        { status: 201 }
      );
    });
    vi.stubGlobal("fetch", fetchRace);

    await db.insert(schema.agentProfile).values({ id:"ap_"+orgId, organizationId:orgId, enabled:true })
      .onConflictDoUpdate({target:schema.agentProfile.organizationId,set:{enabled:true}});
    Object.assign(process.env, { EVOLUTION_AI_QA_ORG_ID:orgId, EVOLUTION_AI_QA_CONVERSATION_ID:conv.id,
      EVOLUTION_AI_QA_CONTACT_ID:conv.contactId, EVOLUTION_AI_QA_RECIPIENT:"525511112222" });
    const prevEvolutionAi = process.env.EVOLUTION_AI_ENABLED;
    process.env.EVOLUTION_AI_ENABLED = "on";
    let messageId: string;
    try {
      ({ messageId } = await sendText({
        organizationId: orgId,
        conversationId: conv.id,
        text: "Respuesta IA rápida",
        aiGenerated: true,
      }));
    } finally {
      for (const k of ["ORG_ID","CONVERSATION_ID","CONTACT_ID","RECIPIENT"]) delete process.env["EVOLUTION_AI_QA_"+k];
      if (prevEvolutionAi === undefined) delete process.env.EVOLUTION_AI_ENABLED;
      else process.env.EVOLUTION_AI_ENABLED = prevEvolutionAi;
    }

    // Debe existir un solo mensaje, origin="ai", sin falsa pausa manual_reply
    const msgs = await db
      .select()
      .from(schema.message)
      .where(eq(schema.message.conversationId, conv.id));
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.id).toBe(messageId);
    expect(msgs[0]?.waMessageId).toBe(evolutionScopedMessageId(orgId, "PG_RACE_KEY_1"));
    expect(msgs[0]?.origin).toBe("ai");
    expect(msgs[0]?.aiGenerated).toBe(true);

    const [convAfterRace] = await db
      .select()
      .from(schema.conversation)
      .where(eq(schema.conversation.id, conv.id));
    expect(convAfterRace?.aiEnabled).toBe(true);
    expect(convAfterRace?.handoffReason).toBeNull();

    // 2. Webhook fromMe repetido posterior NO duplica ni pausa
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: instanceName,
      instanceId: `uuid_${orgId}`,
      data: {
        key: {
          id: "PG_RACE_KEY_1",
          remoteJid: "525511112222@s.whatsapp.net",
          fromMe: true,
        },
        message: { conversation: "Respuesta IA rápida" },
      },
    });
    expect(
      await db.select().from(schema.message).where(eq(schema.message.conversationId, conv.id))
    ).toHaveLength(1);

    // 3. messages.update avanza estado en Postgres real
    await processEvolutionWebhookPayload({
      event: "messages.update",
      instance: instanceName,
      instanceId: `uuid_${orgId}`,
      data: { key: { id: "PG_RACE_KEY_1" }, update: { status: "READ" } },
    });
    const [msgRead] = await db
      .select()
      .from(schema.message)
      .where(eq(schema.message.id, messageId));
    expect(msgRead?.status).toBe("read");
  });

  it("maneja resultado incierto ante timeout sin reintentar y conserva media/mensajes aislados por org", async () => {
    const db = getDb();
    const org1 = makeOrgId("tr_inc1");
    const org2 = makeOrgId("tr_inc2");
    await createTestOrganization(org1, adminSql!);
    await createTestOrganization(org2, adminSql!);

    await insertEvolutionCredentials({
      organizationId: org1,
      instanceName: buildEvolutionInstanceName(org1),
      instanceId: `uuid_${org1}`,
      token: "t1",
      webhookSecret: "s1",
      status: "connected",
    });
    await insertEvolutionCredentials({
      organizationId: org2,
      instanceName: buildEvolutionInstanceName(org2),
      instanceId: `uuid_${org2}`,
      token: "t2",
      webhookSecret: "s2",
      status: "connected",
    });

    const { contact: c1 } = await getOrCreateContactByIdentity(org1, {
      channel: "whatsapp",
      identity: "525500001000",
      phone: "525500001000",
      waUserId: null,
      profileName: "Cliente 1",
    });
    const cv1 = await getOrCreateConversation(org1, c1.id);

    const timeoutMock = vi.fn().mockRejectedValueOnce(new Error("connect ETIMEDOUT"));
    vi.stubGlobal("fetch", timeoutMock);

    const err = await sendText({
      organizationId: org1,
      conversationId: cv1.id,
      text: "Mensaje con timeout",
    }).catch((e) => e);
    expect(err).toBeInstanceOf(SendError);
    expect(err.uncertain).toBe(true);
    expect(timeoutMock).toHaveBeenCalledTimes(1);

    const [failedMsg] = await db
      .select()
      .from(schema.message)
      .where(eq(schema.message.conversationId, cv1.id));
    expect(failedMsg?.status).toBe("failed");

    // Envío multimedia + cita + reacción aislados entre org1 y org2
    const jpgBin = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("IMG_PG")]);
    const okMediaMock = vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify({ key: { id: "SAME_REMOTE_KEY" } }), { status: 201 })
    );
    vi.stubGlobal("fetch", okMediaMock);

    await sendMediaMessage({
      organizationId: org1,
      conversationId: cv1.id,
      file: { data: jpgBin, mimeType: "image/jpeg", fileName: "ok.jpg" },
      caption: "Foto PG",
    });

    const sentMsgs = await db
      .select()
      .from(schema.message)
      .where(eq(schema.message.waMessageId, evolutionScopedMessageId(org1, "SAME_REMOTE_KEY")));
    expect(sentMsgs).toHaveLength(1);

    const reactorUserId = await createTestUserAndMember(org1, "rx", adminSql!);
    const reactionsAfter = await reaccionar({
      organizationId: org1,
      conversationId: cv1.id,
      messageId: sentMsgs[0]!.id,
      emoji: "❤️",
      userId: reactorUserId,
    });
    expect(reactionsAfter.some((r) => r.emoji === "❤️")).toBe(true);
    expect(okMediaMock).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(okMediaMock.mock.calls[1]![1]?.body)).not.toContain(`evo:${org1}:`);

    // Org2 no puede descargar el media_asset de org1
    expect(await ensureAssetAvailable(org2, sentMsgs[0]!.mediaAssetId!)).toBeNull();
  });

  it("descarga adjunto evo: por getBase64FromMediaMessage en Postgres real y separa viewOnce, generación reemplazada, fallo transitorio, MIME inválido y payload malformado", async () => {
    const db = getDb();
    const orgId = makeOrgId("tr_dl");
    await createTestOrganization(orgId, adminSql!);

    const instanceName = buildEvolutionInstanceName(orgId);
    await insertEvolutionCredentials({
      organizationId: orgId,
      instanceName,
      instanceId: "uuid-dl-1",
      token: "t-dl",
      webhookSecret: "s-dl",
      status: "connected",
    });
    const credsV1 = (await getEvolutionCredentialsByOrg(orgId))!;

    // Stub determinista desde antes de la ingesta para controlar el fetch post-commit
    const pngBin = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from("REAL_PNG_BYTES_1234"),
    ]);
    const dlMock = vi.fn().mockImplementation(async () =>
      new Response(
        JSON.stringify({ base64: pngBin.toString("base64"), mimetype: "image/png" }),
        { status: 200 }
      )
    );
    vi.stubGlobal("fetch", dlMock);

    // 1. Ingresar imagen normal y mensaje viewOnce
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: instanceName,
      instanceId: "uuid-dl-1",
      data: {
        key: { id: "PG_DL_IMG", remoteJid: "525577770000@s.whatsapp.net", fromMe: false },
        message: { imageMessage: { mimetype: "image/png", caption: "Comprobante" } },
      },
    });
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: instanceName,
      instanceId: "uuid-dl-1",
      data: {
        key: { id: "PG_DL_VO", remoteJid: "525577770000@s.whatsapp.net", fromMe: false },
        message: {
          viewOnceMessageV2: {
            message: { imageMessage: { mimetype: "image/jpeg" } },
          },
        },
      },
    });

    const assets = await db
      .select()
      .from(schema.mediaAsset)
      .where(eq(schema.mediaAsset.organizationId, orgId));
    expect(assets).toHaveLength(1); // viewOnce no crea media_asset

    // 2. Descarga ordinaria exitosa: archivo almacenado, bytes exactos, MIME y sin fallback Meta
    const ready = await ensureAssetAvailable(orgId, assets[0]!.id);
    expect(ready?.fetchStatus).toBe("available");
    expect(ready?.mimeType).toBe("image/png");
    expect(ready?.storagePath).toBe(`${orgId}/${assets[0]!.id}`);
    const read = await leerAdjunto(orgId, ready!);
    expect(read?.data).toEqual(pngBin);
    expect(dlMock.mock.calls.length).toBeGreaterThanOrEqual(1);
    for (const [callUrl] of dlMock.mock.calls) {
      expect(String(callUrl)).toContain("/chat/getBase64FromMediaMessage/");
      expect(String(callUrl)).not.toContain("graph.facebook.com");
    }

    // 3. Fallo transitorio (HTTP 503), MIME inválido/spoofeado y respuesta malformada
    const failTransientMock = vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify({ message: "upstream busy" }), { status: 503 })
    );
    vi.stubGlobal("fetch", failTransientMock);

    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: instanceName,
      instanceId: "uuid-dl-1",
      data: {
        key: { id: "PG_DL_ERR", remoteJid: "525577770000@s.whatsapp.net", fromMe: false },
        message: { imageMessage: { mimetype: "image/jpeg", caption: "Fallo transitorio" } },
      },
    });
    const errAssets = await db
      .select()
      .from(schema.mediaAsset)
      .where(eq(schema.mediaAsset.waMediaId, "evo:PG_DL_ERR"));
    const transientRes = await ensureAssetAvailable(orgId, errAssets[0]!.id, { forzar: true });
    expect(transientRes).toBeNull();
    const [errRow] = await db
      .select()
      .from(schema.mediaAsset)
      .where(eq(schema.mediaAsset.id, errAssets[0]!.id));
    expect(errRow?.fetchStatus).toBe("failed");

    // Respuesta con MIME prohibido o contenido spoofeado (HTML disfrazado de JPEG)
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () =>
        new Response(
          JSON.stringify({
            base64: Buffer.from("<html><script>alert(1)</script></html>").toString("base64"),
            mimetype: "image/jpeg",
          }),
          { status: 200 }
        )
      )
    );
    expect(await ensureAssetAvailable(orgId, errAssets[0]!.id, { forzar: true })).toBeNull();

    // Respuesta Base64 malformada
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () =>
        new Response(
          JSON.stringify({
            base64: "%%%no_es_base64%%%",
            mimetype: "image/jpeg",
          }),
          { status: 200 }
        )
      )
    );
    expect(await ensureAssetAvailable(orgId, errAssets[0]!.id, { forzar: true })).toBeNull();

    // 4. Generación reemplazada (instancia v1 borrada y recreada v2 homónima) -> descarga bloqueada sin HTTP
    await db
      .delete(schema.evolutionCredentials)
      .where(eq(schema.evolutionCredentials.id, credsV1.id));
    await insertEvolutionCredentials({
      organizationId: orgId,
      instanceName,
      instanceId: "uuid-dl-2",
      token: "t-dl-2",
      webhookSecret: "s-dl-2",
      status: "connected",
    });

    const spyBlocked = vi.fn();
    vi.stubGlobal("fetch", spyBlocked);
    expect(await ensureAssetAvailable(orgId, errAssets[0]!.id, { forzar: true })).toBeNull();
    expect(spyBlocked).not.toHaveBeenCalled();

    // 5. Conexión desconectada bloquea futuros envíos sin caer a Meta
    const creds = await getEvolutionCredentialsByOrg(orgId);
    expect(creds).not.toBeNull();
    await db
      .update(schema.evolutionCredentials)
      .set({ status: "disconnected" })
      .where(eq(schema.evolutionCredentials.organizationId, orgId));

    const [conv] = await db
      .select()
      .from(schema.conversation)
      .where(eq(schema.conversation.organizationId, orgId));
    await expect(
      sendText({
        organizationId: orgId,
        conversationId: conv!.id,
        text: "No debe salir ni caer a Meta",
      })
    ).rejects.toMatchObject({ code: "not_connected" });
  });
});
