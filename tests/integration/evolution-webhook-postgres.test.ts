import { randomBytes } from "node:crypto";
import path from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { and, eq, inArray } from "drizzle-orm";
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
 * 076 (Fases 3 y 3.1) — Pruebas de integración reales de webhooks e ingesta de
 * Evolution API contra PostgreSQL local desechable (`vocero-evolution-test-db`).
 *
 * Requisitos obligatorios:
 * - `DATABASE_URL` presente explícitamente en el proceso (jamás se lee `.env`).
 * - Destino estricto: `127.0.0.1:55432`, base `vocero_evolution_test`, usuario `vocero_test`.
 * - Sin mocks de Drizzle ni conexiones externas a Evolution/Meta reales.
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
import { insertEvolutionCredentials } from "@/server/evolution/credentials";
import { buildEvolutionInstanceName } from "@/server/evolution/instances";
import { syncEvolutionContactsForOrg } from "@/server/evolution/contacts-sync";
import { evolutionScopedMessageId } from "@/server/evolution/normalizer";
import {
  processEvolutionWebhookPayload,
  resetEvolutionConnectionWatermarksForTests,
} from "@/server/evolution/ingest";
import { extractVerifiedEvolutionAuthMeta } from "@/server/evolution/webhook-auth";
import { POST as evolutionWebhookPost } from "@/app/api/webhooks/evolution/[webhookToken]/route";
import { programarFallosDePrueba } from "@/server/dev/webhook-fallo";
import { procesarEvento } from "@/server/webhooks/worker";
import { guardarEvento, tomarEvento, tomarPendientes } from "@/server/webhooks/eventos";
import * as leadActivityModule from "@/server/inbox/lead-activity";

const EXPECTED_HOST = "127.0.0.1";
const EXPECTED_PORT = "55432";
const EXPECTED_DB = "vocero_evolution_test";
const EXPECTED_USER = "vocero_test";

const RUN_PREFIX = `itg_wh_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
const trackedOrgIds = new Set<string>();

function makeOrgId(label: string): string {
  const id = `${RUN_PREFIX}_${label}_${randomBytes(2).toString("hex")}`;
  trackedOrgIds.add(id);
  return id;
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
    VALUES (${orgId}, ${`Org Webhook Test ${orgId}`}, ${orgId.toLowerCase()}, now())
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

function makeWebhookReq(
  token: string,
  payload: object,
  secret: string
): Request {
  return new Request(`https://crm.integracion.test/api/webhooks/evolution/${token}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-vocero-webhook-secret": secret,
    },
    body: JSON.stringify(payload),
  });
}

beforeAll(async () => {
  validatedUrl = assertSafeLocalDisposableDatabase();

  process.env.APP_BASE_URL = "https://crm.integracion.test";
  process.env.BETTER_AUTH_SECRET = "integracion-better-auth-secret-32chars";
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 41).toString("base64");
  process.env.META_WEBHOOK_VERIFY_TOKEN = "integracion-meta-verify-token";
  process.env.EVOLUTION = "on";
  process.env.EVOLUTION_API_KEY = "evo-itg-global-key-no-real";
  process.env.EVOLUTION_API_URL = "https://evo.integracion.test";
  process.env.EVOLUTION_WEBHOOK_TOKEN = "evo-itg-webhook-token-seguro";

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
  process.env.EVOLUTION_WEBHOOK_TOKEN = "evo-itg-webhook-token-seguro";
  resetEvolutionConnectionWatermarksForTests();
  h.afterCallbacks.length = 0;
  programarFallosDePrueba(0);
  vi.restoreAllMocks();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  programarFallosDePrueba(0);
  if (adminSql) {
    await cleanupTrackedOrganizations(adminSql);
  }
});

afterAll(async () => {
  if (adminSql) {
    await cleanupTrackedOrganizations(adminSql).catch(() => {});
  }
  await Promise.all([
    adminSql?.end({ timeout: 5 }).catch(() => {}),
    validatedUrl ? getSql().end({ timeout: 5 }).catch(() => {}) : Promise.resolve(),
  ]);
});

describe("Integración real PostgreSQL — Webhooks e ingesta Evolution (Fase 3)", () => {
  it("Fase 5.1 — importa contactos de la instancia verificada, sin sobrescribir manuales y sin hilos", async () => {
    const orgId = makeOrgId("contacts_sync");
    await createTestOrganization(orgId, adminSql!);
    const db = getDb();
    const instanceName = buildEvolutionInstanceName(orgId);
    const instanceId = `uuid_${orgId}`;
    await insertEvolutionCredentials({
      organizationId: orgId, instanceName, instanceId,
      status: "connected", token: "test-token", webhookSecret: "test-secret",
    });
    const phone = "59170000101";
    await db.insert(schema.contact).values({
      id: `ct_${orgId}_manual`, organizationId: orgId,
      channel: "whatsapp", waIdentity: phone, phone, name: "Nombre humano", nameSource: "manual",
    });

    const mock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/instance/fetchInstances") {
        return Response.json([{ name: instanceName, id: instanceId, connectionStatus: "open" }]);
      }
      if (url.pathname === `/chat/findContacts/${instanceName}`) {
        return Response.json([
          { remoteJid: `${phone}@s.whatsapp.net`, pushName: "No pisar" },
          { remoteJid: "59170000102@s.whatsapp.net", pushName: "Nuevo perfil" },
        ]);
      }
      throw new Error("Solicitud remota no simulada");
    });
    vi.stubGlobal("fetch", mock);
    expect(await syncEvolutionContactsForOrg(orgId)).toEqual({ created: 1, updated: 0, skipped: 1, errors: 0 });
    expect(await syncEvolutionContactsForOrg(orgId)).toEqual({ created: 0, updated: 0, skipped: 2, errors: 0 });
    const rows = await db.select().from(schema.contact).where(eq(schema.contact.organizationId, orgId));
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.phone === phone)).toMatchObject({ name: "Nombre humano", nameSource: "manual" });
    expect(await db.select().from(schema.conversation).where(eq(schema.conversation.organizationId, orgId))).toHaveLength(0);
    expect(mock).toHaveBeenCalledTimes(6);
  });

  it("persiste evento durablemente en webhook_event, deduplica por huella y procesa contacto, conversación y mensaje", async () => {
    const sqlClient = adminSql!;
    const db = getDb();
    const orgId = makeOrgId("durable_1");
    await createTestOrganization(orgId, sqlClient);

    const instanceName = `vocero_${orgId.slice(-12)}_aa11bb`;
    const secret = `sec_${randomBytes(12).toString("hex")}`;
    await insertEvolutionCredentials({
      organizationId: orgId,
      instanceName,
      instanceId: `uuid_${orgId}`,
      token: `tok_${randomBytes(12).toString("hex")}`,
      webhookSecret: secret,
      status: "connected",
    });

    const payload = {
      event: "messages.upsert",
      instance: instanceName,
      instanceId: `uuid_${orgId}`,
      data: {
        key: { id: "ITG_MSG_1", remoteJid: "5215512340001@s.whatsapp.net", fromMe: false },
        pushName: "Cliente Real PG",
        messageTimestamp: 1730001000,
        message: { conversation: "Hola desde PostgreSQL real" },
      },
    };

    const res1 = await evolutionWebhookPost(
      makeWebhookReq("evo-itg-webhook-token-seguro", payload, secret),
      { params: Promise.resolve({ webhookToken: "evo-itg-webhook-token-seguro" }) }
    );
    expect(res1.status).toBe(200);
    expect(h.afterCallbacks).toHaveLength(1);

    // Entrega repetida del mismo cuerpo -> mismo huella UNIQUE -> no programa segundo after()
    const resDup = await evolutionWebhookPost(
      makeWebhookReq("evo-itg-webhook-token-seguro", payload, secret),
      { params: Promise.resolve({ webhookToken: "evo-itg-webhook-token-seguro" }) }
    );
    expect(resDup.status).toBe(200);
    expect(h.afterCallbacks).toHaveLength(1);

    await h.afterCallbacks[0]!();

    const events = await db
      .select()
      .from(schema.webhookEvent)
      .where(eq(schema.webhookEvent.organizationId, orgId));
    expect(events).toHaveLength(1);
    expect(events[0]?.fuente).toBe("evolution");
    expect(events[0]?.status).toBe("procesado");

    const contacts = await db
      .select()
      .from(schema.contact)
      .where(eq(schema.contact.organizationId, orgId));
    expect(contacts).toHaveLength(1);
    expect(contacts[0]?.waIdentity).toBe("525512340001");
    expect(contacts[0]?.name).toBe("Cliente Real PG");

    const convs = await db
      .select()
      .from(schema.conversation)
      .where(eq(schema.conversation.organizationId, orgId));
    expect(convs).toHaveLength(1);

    const msgs = await db
      .select()
      .from(schema.message)
      .where(eq(schema.message.organizationId, orgId));
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.waMessageId).toBe(evolutionScopedMessageId(orgId, "ITG_MSG_1"));
    expect(msgs[0]?.text).toBe("Hola desde PostgreSQL real");
  });

  it("maneja procesamiento concurrente del mismo key.id sin duplicar mensajes ni contactos", async () => {
    const sqlClient = adminSql!;
    const db = getDb();
    const orgId = makeOrgId("concurrent_msg");
    await createTestOrganization(orgId, sqlClient);

    const instanceName = `vocero_${orgId.slice(-12)}_cc22dd`;
    await insertEvolutionCredentials({
      organizationId: orgId,
      instanceName,
      instanceId: `uuid_${orgId}`,
      token: "tok-conc",
      webhookSecret: "sec-conc",
      status: "connected",
    });

    const payload = {
      event: "messages.upsert",
      instance: instanceName,
      data: {
        key: { id: "ITG_RACE_1", remoteJid: "5215599991111@s.whatsapp.net", fromMe: false },
        pushName: "Concurrente",
        messageTimestamp: 1730001100,
        message: { conversation: "Mensaje concurrente" },
      },
    };

    await Promise.all([
      processEvolutionWebhookPayload(payload),
      processEvolutionWebhookPayload(payload),
    ]);

    const contacts = await db
      .select()
      .from(schema.contact)
      .where(eq(schema.contact.organizationId, orgId));
    const convs = await db
      .select()
      .from(schema.conversation)
      .where(eq(schema.conversation.organizationId, orgId));
    const msgs = await db
      .select()
      .from(schema.message)
      .where(eq(schema.message.organizationId, orgId));

    expect(contacts).toHaveLength(1);
    expect(convs).toHaveLength(1);
    expect(msgs).toHaveLength(1);
  });

  it("aísla multi-tenant incluso cuando dos organizaciones reciben exactamente el mismo key.id y teléfono", async () => {
    const sqlClient = adminSql!;
    const db = getDb();
    const orgA = makeOrgId("tenant_a");
    const orgB = makeOrgId("tenant_b");
    await createTestOrganization(orgA, sqlClient);
    await createTestOrganization(orgB, sqlClient);

    const instA = `vocero_${orgA.slice(-10)}_aaaa`;
    const instB = `vocero_${orgB.slice(-10)}_bbbb`;
    await insertEvolutionCredentials({
      organizationId: orgA,
      instanceName: instA,
      instanceId: `uuid_${orgA}`,
      token: "tok-a",
      webhookSecret: "sec-a",
      status: "connected",
    });
    await insertEvolutionCredentials({
      organizationId: orgB,
      instanceName: instB,
      instanceId: `uuid_${orgB}`,
      token: "tok-b",
      webhookSecret: "sec-b",
      status: "connected",
    });

    const sharedKeyId = "BAE5_SHARED_CROSS_ORG";
    const sharedJid = "5215577778888@s.whatsapp.net";

    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: instA,
      data: {
        key: { id: sharedKeyId, remoteJid: sharedJid, fromMe: false },
        pushName: "Cliente en A",
        message: { conversation: "Texto en A" },
      },
    });
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: instB,
      data: {
        key: { id: sharedKeyId, remoteJid: sharedJid, fromMe: false },
        pushName: "Cliente en B",
        message: { conversation: "Texto en B" },
      },
    });

    const msgsA = await db
      .select()
      .from(schema.message)
      .where(eq(schema.message.organizationId, orgA));
    const msgsB = await db
      .select()
      .from(schema.message)
      .where(eq(schema.message.organizationId, orgB));

    expect(msgsA).toHaveLength(1);
    expect(msgsB).toHaveLength(1);
    expect(msgsA[0]?.text).toBe("Texto en A");
    expect(msgsB[0]?.text).toBe("Texto en B");
    expect(msgsA[0]?.waMessageId).not.toBe(msgsB[0]?.waMessageId);
  });

  it("reintenta un evento webhook_event tras fallo transitorio y termina como procesado en PostgreSQL real", async () => {
    const sqlClient = adminSql!;
    const db = getDb();
    const orgId = makeOrgId("retry_flow");
    await createTestOrganization(orgId, sqlClient);

    const instanceName = `vocero_${orgId.slice(-12)}_ee33ff`;
    const secret = "sec-retry";
    await insertEvolutionCredentials({
      organizationId: orgId,
      instanceName,
      instanceId: `uuid_${orgId}`,
      token: "tok-retry",
      webhookSecret: secret,
      status: "connected",
    });

    const payload = {
      event: "messages.upsert",
      instance: instanceName,
      data: {
        key: { id: "ITG_RETRY_1", remoteJid: "5215566667777@s.whatsapp.net", fromMe: false },
        pushName: "Reintento",
        message: { conversation: "Mensaje tras reintento" },
      },
    };

    const res = await evolutionWebhookPost(
      makeWebhookReq("evo-itg-webhook-token-seguro", payload, secret),
      { params: Promise.resolve({ webhookToken: "evo-itg-webhook-token-seguro" }) }
    );
    expect(res.status).toBe(200);
    const [row] = await db
      .select()
      .from(schema.webhookEvent)
      .where(eq(schema.webhookEvent.organizationId, orgId));
    expect(row?.status).toBe("pendiente");

    // Inyectamos fallo controlado en el arnés (solo permitido con WA_MOCK_ENABLED=true en dev;
    // aquí simulamos fallo en el primer intento usando spy sobre procesarFuente).
    const procesarMod = await import("@/server/webhooks/procesar");
    const spy = vi
      .spyOn(procesarMod, "procesarFuente")
      .mockRejectedValueOnce(new Error("Fallo transitorio simulado en procesamiento"));

    await h.afterCallbacks[0]!();

    const [afterFail] = await db
      .select()
      .from(schema.webhookEvent)
      .where(eq(schema.webhookEvent.id, row!.id));
    expect(afterFail?.status).toBe("pendiente");
    expect(afterFail?.attempts).toBe(1);
    expect(afterFail?.lastError).toContain("Fallo transitorio simulado");

    spy.mockRestore();

    // Forzamos notBefore al pasado para poder reclamar inmediatamente en el test real
    await db
      .update(schema.webhookEvent)
      .set({ notBefore: new Date(Date.now() - 1000) })
      .where(eq(schema.webhookEvent.id, row!.id));

    const reclamado = await tomarEvento(row!.id, new Date());
    expect(reclamado).not.toBeNull();
    // Devolvemos a pendiente listo para ejecutar vía procesarEvento
    await db
      .update(schema.webhookEvent)
      .set({
        status: "pendiente",
        leasedUntil: null,
        notBefore: new Date(Date.now() - 1000),
      })
      .where(eq(schema.webhookEvent.id, row!.id));

    await procesarEvento(row!.id);

    const [finalRow] = await db
      .select()
      .from(schema.webhookEvent)
      .where(eq(schema.webhookEvent.id, row!.id));
    expect(finalRow?.status).toBe("procesado");

    const msgs = await db
      .select()
      .from(schema.message)
      .where(eq(schema.message.organizationId, orgId));
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.text).toBe("Mensaje tras reintento");
  });

  it("ejecuta ciclo completo real: media pending sin Graph, fromMe pausa IA, estados monotónicos y contacts sin hilos vacíos", async () => {
    const sqlClient = adminSql!;
    const db = getDb();
    const orgId = makeOrgId("full_lifecycle");
    await createTestOrganization(orgId, sqlClient);

    const instanceName = `vocero_${orgId.slice(-12)}_99aabb`;
    await insertEvolutionCredentials({
      organizationId: orgId,
      instanceName,
      instanceId: `uuid_${orgId}`,
      token: "tok-life",
      webhookSecret: "sec-life",
      status: "connecting",
    });

    // 1. contacts.upsert no crea conversaciones ni leads
    await processEvolutionWebhookPayload({
      event: "contacts.upsert",
      instance: instanceName,
      data: [{ id: "5215512349999@s.whatsapp.net", pushName: "Agenda Previa" }],
    });
    expect(
      await db.select().from(schema.conversation).where(eq(schema.conversation.organizationId, orgId))
    ).toHaveLength(0);

    // 2. Mensaje entrante con imagen -> crea media_asset pending con waMediaId "evo:..."
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: instanceName,
      data: {
        key: { id: "IMG_PG_1", remoteJid: "5215512349999@s.whatsapp.net", fromMe: false },
        message: {
          imageMessage: { mimetype: "image/jpeg", caption: "Comprobante" },
        },
      },
    });
    const assets = await db
      .select()
      .from(schema.mediaAsset)
      .where(eq(schema.mediaAsset.organizationId, orgId));
    expect(assets).toHaveLength(1);
    expect(assets[0]?.waMediaId).toBe("evo:IMG_PG_1");
    expect(assets[0]?.fetchStatus).toBe("pending");

    // 3. Eco manual fromMe: true pausa la IA en PostgreSQL real y avanza estados sin regresiones
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: instanceName,
      data: {
        key: { id: "OUT_PG_1", remoteJid: "5215512349999@s.whatsapp.net", fromMe: true },
        message: { conversation: "Recibido, te atiendo" },
      },
    });
    await processEvolutionWebhookPayload({
      event: "messages.update",
      instance: instanceName,
      data: [
        { key: { id: "OUT_PG_1" }, update: { status: "READ" } },
        { key: { id: "OUT_PG_1" }, update: { status: "SERVER_ACK" } },
      ],
    });

    const [conv] = await db
      .select()
      .from(schema.conversation)
      .where(eq(schema.conversation.organizationId, orgId));
    expect(conv?.aiEnabled).toBe(false);
    expect(conv?.handoffReason).toBe("manual_reply");

    const outMsgs = await db
      .select()
      .from(schema.message)
      .where(eq(schema.message.waMessageId, evolutionScopedMessageId(orgId, "OUT_PG_1")));
    expect(outMsgs[0]?.status).toBe("read");
    expect(outMsgs[0]?.origin).toBe("manual");

    // 4. connection.update actualiza estado bajo lock transaccional real
    await processEvolutionWebhookPayload({
      event: "connection.update",
      instance: instanceName,
      data: { state: "open", wuid: "5215500001111@s.whatsapp.net" },
    });
    const [evoRow] = await db
      .select()
      .from(schema.evolutionCredentials)
      .where(eq(schema.evolutionCredentials.organizationId, orgId));
    expect(evoRow?.status).toBe("connected");
    expect(evoRow?.phoneNumber).toBe("525500001111");
  });

  it("sanitiza secretos antes de guardar webhook_event, adjunta _voceroAuth real y trata viewOnce como sin_vista en PostgreSQL", async () => {
    const db = getDb();
    const orgId = makeOrgId("san_pg");
    await createTestOrganization(orgId, adminSql!);

    const instanceName = `vocero_${orgId.slice(-12)}_sanpg`;
    await insertEvolutionCredentials({
      organizationId: orgId,
      instanceName,
      instanceId: `uuid_${orgId}`,
      token: "tok-san-pg",
      webhookSecret: "sec-san-pg",
      status: "connected",
    });

    const dirtyRes = await evolutionWebhookPost(
      makeWebhookReq(
        "evo-itg-webhook-token-seguro",
        {
          event: "messages.upsert",
          instance: instanceName,
          instanceId: `uuid_${orgId}`,
          apikey: "PG_LEAK_APIKEY",
          server_url: "https://evo.interno.pg:8080",
          destination: "https://crm.integracion.test/api/webhooks/evolution/evo-itg-webhook-token-seguro",
          _voceroAuth: {
            credentialId: "FAKE",
            organizationId: "org_fake",
            instanceName: "fake",
          },
          data: {
            key: { id: "PG_SAN_1", remoteJid: "5215522223333@s.whatsapp.net", fromMe: false },
            apikey: "DATA_LEAK_KEY",
            headers: { authorization: "Bearer LEAK_HDR" },
            pairingCode: "PAIR-PG",
            base64: "BASE64_PG_LEAK",
            message: {
              imageMessage: {
                mimetype: "image/jpeg",
                caption: "Foto sanitizada PG",
                mediaKey: "PG_MEDIA_KEY",
                url: "https://mmg.whatsapp.net/leak",
                directPath: "/v/leak",
                jpegThumbnail: "THUMB_LEAK",
              },
            },
          },
        },
        "sec-san-pg"
      ),
      { params: Promise.resolve({ webhookToken: "evo-itg-webhook-token-seguro" }) }
    );
    expect(dirtyRes.status).toBe(200);

    const viewOnceRes = await evolutionWebhookPost(
      makeWebhookReq(
        "evo-itg-webhook-token-seguro",
        {
          event: "messages.upsert",
          instance: instanceName,
          instanceId: `uuid_${orgId}`,
          data: {
            key: { id: "PG_VO_1", remoteJid: "5215522223333@s.whatsapp.net", fromMe: false },
            message: {
              viewOnceMessageV2: {
                message: {
                  imageMessage: { mimetype: "image/jpeg", mediaKey: "VO_KEY" },
                },
              },
            },
          },
        },
        "sec-san-pg"
      ),
      { params: Promise.resolve({ webhookToken: "evo-itg-webhook-token-seguro" }) }
    );
    expect(viewOnceRes.status).toBe(200);

    const savedRows = await db
      .select()
      .from(schema.webhookEvent)
      .where(eq(schema.webhookEvent.organizationId, orgId));
    expect(savedRows).toHaveLength(2);

    const serialized = JSON.stringify(savedRows.map((r) => r.payload));
    expect(serialized).not.toContain("PG_LEAK_APIKEY");
    expect(serialized).not.toContain("DATA_LEAK_KEY");
    expect(serialized).not.toContain("LEAK_HDR");
    expect(serialized).not.toContain("evo-itg-webhook-token-seguro");
    expect(serialized).not.toContain("PAIR-PG");
    expect(serialized).not.toContain("BASE64_PG_LEAK");
    expect(serialized).not.toContain("PG_MEDIA_KEY");
    expect(serialized).not.toContain("https://mmg.whatsapp.net/leak");
    expect(serialized).not.toContain("THUMB_LEAK");
    expect(serialized).not.toContain("VO_KEY");
    expect(serialized).not.toContain("FAKE");

    for (const row of savedRows) {
      const auth = extractVerifiedEvolutionAuthMeta(row.payload);
      expect(auth?.organizationId).toBe(orgId);
      expect(auth?.instanceName).toBe(instanceName);
      expect(auth?.instanceId).toBe(`uuid_${orgId}`);
    }

    for (const cb of h.afterCallbacks) await cb();

    const [voMsg] = await db
      .select()
      .from(schema.message)
      .where(eq(schema.message.waMessageId, evolutionScopedMessageId(orgId, "PG_VO_1")));
    expect(voMsg?.type).toBe("view_once");
    expect(voMsg?.text).toBeNull();
    expect(voMsg?.mediaAssetId).toBeNull();
  });

  it("rechaza eventos pertenecientes a una conexión eliminada y recreada con el mismo instanceName en PostgreSQL real", async () => {
    const db = getDb();
    const orgId = makeOrgId("recreate_pg");
    await createTestOrganization(orgId, adminSql!);

    const instanceName = `vocero_${orgId.slice(-12)}_recre`;
    await insertEvolutionCredentials({
      organizationId: orgId,
      instanceName,
      instanceId: "uuid-pg-v1",
      token: "tok-v1",
      webhookSecret: "sec-v1",
      status: "connected",
    });

    const res = await evolutionWebhookPost(
      makeWebhookReq(
        "evo-itg-webhook-token-seguro",
        {
          event: "messages.upsert",
          instance: instanceName,
          instanceId: "uuid-pg-v1",
          data: {
            key: { id: "OLD_V1_MSG", remoteJid: "5215510101010@s.whatsapp.net", fromMe: false },
            message: { conversation: "Mensaje antes de borrar v1" },
          },
        },
        "sec-v1"
      ),
      { params: Promise.resolve({ webhookToken: "evo-itg-webhook-token-seguro" }) }
    );
    expect(res.status).toBe(200);

    const [pendingRow] = await db
      .select()
      .from(schema.webhookEvent)
      .where(eq(schema.webhookEvent.organizationId, orgId));
    expect(pendingRow).toBeDefined();

    // Eliminar instancia v1 y crear nueva instancia v2 con el MISMO instanceName
    await db
      .delete(schema.evolutionCredentials)
      .where(eq(schema.evolutionCredentials.organizationId, orgId));
    await insertEvolutionCredentials({
      organizationId: orgId,
      instanceName,
      instanceId: "uuid-pg-v2",
      token: "tok-v2",
      webhookSecret: "sec-v2",
      status: "connecting",
    });

    await procesarEvento(pendingRow!.id);

    const msgs = await db
      .select()
      .from(schema.message)
      .where(eq(schema.message.organizationId, orgId));
    expect(msgs).toHaveLength(0);

    const [currentCred] = await db
      .select()
      .from(schema.evolutionCredentials)
      .where(eq(schema.evolutionCredentials.organizationId, orgId));
    expect(currentCred?.instanceId).toBe("uuid-pg-v2");
    expect(currentCred?.status).toBe("connecting");
  });

  it("revierte atómicamente message, media_asset y unreadCount en PostgreSQL cuando falla una escritura posterior y recupera en el reintento", async () => {
    const db = getDb();
    const orgId = makeOrgId("tx_pg");
    await createTestOrganization(orgId, adminSql!);

    const instanceName = `vocero_${orgId.slice(-12)}_txpg`;
    await insertEvolutionCredentials({
      organizationId: orgId,
      instanceName,
      instanceId: `uuid_${orgId}`,
      token: "tok-tx",
      webhookSecret: "sec-tx",
      status: "connected",
    });

    const spy = vi
      .spyOn(leadActivityModule, "onLeadActivity")
      .mockRejectedValueOnce(new Error("Fallo simulado dentro de tx real"));

    const payload = {
      event: "messages.upsert",
      instance: instanceName,
      instanceId: `uuid_${orgId}`,
      data: {
        key: { id: "PG_TX_ROLLBACK_1", remoteJid: "5215566667777@s.whatsapp.net", fromMe: false },
        message: {
          imageMessage: { mimetype: "image/jpeg", caption: "Imagen TX PostgreSQL" },
        },
      },
    };

    await expect(processEvolutionWebhookPayload(payload)).rejects.toThrow(
      "Fallo simulado dentro de tx real"
    );
    spy.mockRestore();

    // Rollback total en PostgreSQL: cero mensajes, cero media_asset, unreadCount=0
    expect(
      await db.select().from(schema.message).where(eq(schema.message.organizationId, orgId))
    ).toHaveLength(0);
    expect(
      await db.select().from(schema.mediaAsset).where(eq(schema.mediaAsset.organizationId, orgId))
    ).toHaveLength(0);
    const [convAfterFail] = await db
      .select()
      .from(schema.conversation)
      .where(eq(schema.conversation.organizationId, orgId));
    expect(convAfterFail?.unreadCount ?? 0).toBe(0);

    // Reintento limpio: 1 mensaje, 1 media_asset vinculado y unreadCount=1
    await processEvolutionWebhookPayload(payload);
    const msgs = await db
      .select()
      .from(schema.message)
      .where(eq(schema.message.organizationId, orgId));
    const assets = await db
      .select()
      .from(schema.mediaAsset)
      .where(eq(schema.mediaAsset.organizationId, orgId));
    const [convAfterOk] = await db
      .select()
      .from(schema.conversation)
      .where(eq(schema.conversation.organizationId, orgId));
    expect(msgs).toHaveLength(1);
    expect(assets).toHaveLength(1);
    expect(msgs[0]?.mediaAssetId).toBe(assets[0]?.id);
    expect(convAfterOk?.unreadCount).toBe(1);
  });

  it("difiere messages.update fuera de orden vía webhook_event y aplica estado READ cuando llega messages.upsert en PostgreSQL", async () => {
    const db = getDb();
    const orgId = makeOrgId("ooo_pg");
    await createTestOrganization(orgId, adminSql!);

    const instanceName = `vocero_${orgId.slice(-12)}_ooopg`;
    await insertEvolutionCredentials({
      organizationId: orgId,
      instanceName,
      instanceId: `uuid_${orgId}`,
      token: "tok-ooo",
      webhookSecret: "sec-ooo",
      status: "connected",
    });

    // 1. Llega messages.update antes que messages.upsert
    const updateRes = await evolutionWebhookPost(
      makeWebhookReq(
        "evo-itg-webhook-token-seguro",
        {
          event: "messages.update",
          instance: instanceName,
          instanceId: `uuid_${orgId}`,
          data: { key: { id: "OOO_PG_1" }, update: { status: "READ" } },
        },
        "sec-ooo"
      ),
      { params: Promise.resolve({ webhookToken: "evo-itg-webhook-token-seguro" }) }
    );
    expect(updateRes.status).toBe(200);
    for (const cb of [...h.afterCallbacks]) await cb();
    h.afterCallbacks.length = 0;

    const [deferredRow] = await db
      .select()
      .from(schema.webhookEvent)
      .where(eq(schema.webhookEvent.organizationId, orgId));
    expect(deferredRow?.status).toBe("pendiente");
    expect(deferredRow?.attempts).toBe(1);

    // 2. Llega el eco saliente posterior
    const upsertRes = await evolutionWebhookPost(
      makeWebhookReq(
        "evo-itg-webhook-token-seguro",
        {
          event: "messages.upsert",
          instance: instanceName,
          instanceId: `uuid_${orgId}`,
          data: {
            key: { id: "OOO_PG_1", remoteJid: "5215588880000@s.whatsapp.net", fromMe: true },
            message: { conversation: "Mensaje posterior" },
          },
        },
        "sec-ooo"
      ),
      { params: Promise.resolve({ webhookToken: "evo-itg-webhook-token-seguro" }) }
    );
    expect(upsertRes.status).toBe(200);
    for (const cb of [...h.afterCallbacks]) await cb();

    // 3. Reintentar evento diferido de actualización
    await db
      .update(schema.webhookEvent)
      .set({ notBefore: new Date(Date.now() - 1000) })
      .where(eq(schema.webhookEvent.id, deferredRow!.id));
    await procesarEvento(deferredRow!.id);

    const [retriedRow] = await db
      .select()
      .from(schema.webhookEvent)
      .where(eq(schema.webhookEvent.id, deferredRow!.id));
    expect(retriedRow?.status).toBe("procesado");

    const [msg] = await db
      .select()
      .from(schema.message)
      .where(eq(schema.message.waMessageId, evolutionScopedMessageId(orgId, "OOO_PG_1")));
    expect(msg?.status).toBe("read");
  });

  it("con EVOLUTION=off deja eventos pendientes sin gastar attempts mientras toma otros canales y reanuda al reactivar EVOLUTION=on", async () => {
    const db = getDb();
    const orgId = makeOrgId("off_pg");
    await createTestOrganization(orgId, adminSql!);

    const instanceName = `vocero_${orgId.slice(-12)}_offpg`;
    await insertEvolutionCredentials({
      organizationId: orgId,
      instanceName,
      instanceId: `uuid_${orgId}`,
      token: "tok-off",
      webhookSecret: "sec-off",
      status: "connected",
    });

    const res = await evolutionWebhookPost(
      makeWebhookReq(
        "evo-itg-webhook-token-seguro",
        {
          event: "messages.upsert",
          instance: instanceName,
          instanceId: `uuid_${orgId}`,
          data: {
            key: { id: "OFF_PG_1", remoteJid: "5215544445555@s.whatsapp.net", fromMe: false },
            message: { conversation: "Guardado mientras estaba on" },
          },
        },
        "sec-off"
      ),
      { params: Promise.resolve({ webhookToken: "evo-itg-webhook-token-seguro" }) }
    );
    expect(res.status).toBe(200);

    const metaSaved = await guardarEvento({
      organizationId: orgId,
      fuente: "whatsapp",
      payload: { entry: [] },
      rawBody: JSON.stringify({ entry: [] }),
    });

    const [evoEvent] = await db
      .select()
      .from(schema.webhookEvent)
      .where(
        and(
          eq(schema.webhookEvent.organizationId, orgId),
          eq(schema.webhookEvent.fuente, "evolution")
        )
      );
    expect(evoEvent).toBeDefined();

    // Apagar bandera
    process.env.EVOLUTION = "off";

    expect(await tomarEvento(evoEvent!.id)).toBeNull();
    const taken = await tomarPendientes(20, new Date(Date.now() + 5000));
    expect(taken.some((f) => f.id === evoEvent!.id)).toBe(false);
    expect(taken.some((f) => f.id === metaSaved.id)).toBe(true);

    const [evoUnchanged] = await db
      .select()
      .from(schema.webhookEvent)
      .where(eq(schema.webhookEvent.id, evoEvent!.id));
    expect(evoUnchanged?.status).toBe("pendiente");
    expect(evoUnchanged?.attempts).toBe(0);

    // Reactivar bandera -> procesa limpiamente
    process.env.EVOLUTION = "on";
    await procesarEvento(evoEvent!.id);

    const [evoProcessed] = await db
      .select()
      .from(schema.webhookEvent)
      .where(eq(schema.webhookEvent.id, evoEvent!.id));
    expect(evoProcessed?.status).toBe("procesado");
    expect(
      await db
        .select()
        .from(schema.message)
        .where(eq(schema.message.waMessageId, evolutionScopedMessageId(orgId, "OFF_PG_1")))
    ).toHaveLength(1);
  });

  it("mantiene aislamiento estricto multi-organización en PostgreSQL con el mismo teléfono y key.id", async () => {
    const db = getDb();
    const org1 = makeOrgId("iso1_pg");
    const org2 = makeOrgId("iso2_pg");
    await createTestOrganization(org1, adminSql!);
    await createTestOrganization(org2, adminSql!);

    await insertEvolutionCredentials({
      organizationId: org1,
      instanceName: `vocero_${org1.slice(-10)}_a`,
      instanceId: "uuid-iso-pg-1",
      token: "t1",
      webhookSecret: "s1",
      status: "connected",
    });
    await insertEvolutionCredentials({
      organizationId: org2,
      instanceName: `vocero_${org2.slice(-10)}_b`,
      instanceId: "uuid-iso-pg-2",
      token: "t2",
      webhookSecret: "s2",
      status: "connected",
    });

    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: `vocero_${org1.slice(-10)}_a`,
      data: {
        key: { id: "SAME_PG_KEY", remoteJid: "5215599998888@s.whatsapp.net", fromMe: false },
        message: { conversation: "Hola Org 1" },
      },
    });
    await processEvolutionWebhookPayload({
      event: "messages.upsert",
      instance: `vocero_${org2.slice(-10)}_b`,
      data: {
        key: { id: "SAME_PG_KEY", remoteJid: "5215599998888@s.whatsapp.net", fromMe: false },
        message: { conversation: "Hola Org 2" },
      },
    });

    const msgs1 = await db
      .select()
      .from(schema.message)
      .where(eq(schema.message.organizationId, org1));
    const msgs2 = await db
      .select()
      .from(schema.message)
      .where(eq(schema.message.organizationId, org2));
    expect(msgs1).toHaveLength(1);
    expect(msgs2).toHaveLength(1);
    expect(msgs1[0]?.text).toBe("Hola Org 1");
    expect(msgs2[0]?.text).toBe("Hola Org 2");
    expect(msgs1[0]?.waMessageId).not.toBe(msgs2[0]?.waMessageId);
  });
});
