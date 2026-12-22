import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { eq, inArray, sql } from "drizzle-orm";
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
import * as schema from "@/lib/db/schema";
import { getDb, getSql, PG_CONNECTION_OPTIONS } from "@/lib/db";
import {
  getEvolutionConnectionSummary,
  getEvolutionCredentialsByOrg,
  insertEvolutionCredentials,
  updateEvolutionConnectionState,
} from "@/server/evolution/credentials";
import {
  acquireOrgLockInTx,
  organizationAdvisoryLockKeys,
} from "@/server/evolution/tx-lock";
import {
  createEvolutionInstanceForOrg,
  deleteEvolutionInstanceForOrg,
} from "@/server/evolution/instances";
import {
  MetaProviderConflictError,
  saveCredentials,
} from "@/server/whatsapp/credentials";

/**
 * 076 — Pruebas de integración reales contra PostgreSQL local desechable.
 *
 * Requisitos previos (verificados fail-closed antes de cualquier escritura):
 * - `DATABASE_URL` exportada explícitamente en el proceso actual (jamás se lee `.env`).
 * - Destino exacto: `127.0.0.1:55432`, base `vocero_evolution_test`, usuario `vocero_test`.
 * - Evolution API simulado localmente vía `node:http` sobre `127.0.0.1` (cero red externa).
 */

const EXPECTED_HOST = "127.0.0.1";
const EXPECTED_PORT = "55432";
const EXPECTED_DB = "vocero_evolution_test";
const EXPECTED_USER = "vocero_test";

const RUN_PREFIX = `itg_evo_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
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
      `Destino PostgreSQL rechazado por seguridad. Se exige host=${EXPECTED_HOST}, port=${EXPECTED_PORT}, db=${EXPECTED_DB}, user=${EXPECTED_USER}; se recibió host=${parsed.hostname}, port=${parsed.port || "(vacío)"}, db=${dbName}, user=${parsed.username || "(vacío)"}.`
    );
  }

  return rawUrl;
}

type MockRemoteInstance = {
  instanceName: string;
  instanceId: string;
  token: string;
  status: string;
};

let validatedUrl = "";
let adminSql: ReturnType<typeof postgres> | null = null;
let sqlConnA: ReturnType<typeof postgres> | null = null;
let sqlConnB: ReturnType<typeof postgres> | null = null;

let mockServer: Server | null = null;
let mockSeq = 0;
const mockInstances = new Map<string, MockRemoteInstance>();
const mockHttpCalls: Array<{ method: string; path: string }> = [];
const mockOverrides: {
  failLogoutWithStatus: number | null;
  failDeleteWithStatus: number | null;
  delayCreateMs: number;
  onCreateBeforeRespond: (() => Promise<void>) | null;
} = {
  failLogoutWithStatus: null,
  failDeleteWithStatus: null,
  delayCreateMs: 0,
  onCreateBeforeRespond: null,
};

async function createTestOrganization(
  orgId: string,
  sqlClient: ReturnType<typeof postgres>
): Promise<void> {
  trackedOrgIds.add(orgId);
  await sqlClient`
    INSERT INTO "organization" ("id", "name", "slug", "created_at")
    VALUES (${orgId}, ${`Org Test ${orgId}`}, ${orgId.toLowerCase()}, now())
    ON CONFLICT ("id") DO NOTHING
  `;
}

async function cleanupTrackedOrganizations(
  sqlClient: ReturnType<typeof postgres>
): Promise<void> {
  if (trackedOrgIds.size === 0) return;
  const ids = [...trackedOrgIds];
  await drizzle(sqlClient, { schema })
    .delete(schema.organization)
    .where(inArray(schema.organization.id, ids));
  trackedOrgIds.clear();
}

function getPgErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const direct = (err as { code?: unknown }).code;
  if (typeof direct === "string") return direct;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const nested = (cause as { code?: unknown }).code;
    if (typeof nested === "string") return nested;
  }
  return undefined;
}

async function expectPgErrorCode(
  promise: Promise<unknown>,
  expectedCode: string
): Promise<void> {
  try {
    await promise;
    expect.unreachable(`Se esperaba error PostgreSQL ${expectedCode}`);
  } catch (err) {
    expect(getPgErrorCode(err)).toBe(expectedCode);
  }
}

beforeAll(async () => {
  validatedUrl = assertSafeLocalDisposableDatabase();

  // Variables mínimas deterministas para pruebas sin leer .env real.
  process.env.APP_BASE_URL = "https://crm.integracion.test";
  process.env.BETTER_AUTH_SECRET = "integracion-better-auth-secret-32chars";
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 23).toString("base64");
  process.env.META_WEBHOOK_VERIFY_TOKEN = "integracion-meta-verify-token";
  process.env.EVOLUTION = "on";
  process.env.EVOLUTION_API_KEY = "evo-itg-global-key-no-real";
  process.env.EVOLUTION_WEBHOOK_TOKEN = "evo-route-itg-no-real";

  adminSql = postgres(validatedUrl, {
    max: 1,
    connect_timeout: 5,
    idle_timeout: 10,
    ...PG_CONNECTION_OPTIONS,
  });

  const identity = await adminSql<Array<{ db: string; usr: string }>>`
    SELECT current_database() AS db, current_user AS usr
  `;
  if (
    identity[0]?.db !== EXPECTED_DB ||
    identity[0]?.usr !== EXPECTED_USER
  ) {
    throw new Error(
      `Identidad de PostgreSQL inesperada: db=${identity[0]?.db}, usr=${identity[0]?.usr}`
    );
  }

  // Asegura migraciones reales aplicadas usando el migrador oficial de Drizzle.
  await migrate(drizzle(adminSql), {
    migrationsFolder: path.resolve(process.cwd(), "drizzle"),
  });

  sqlConnA = postgres(validatedUrl, {
    max: 1,
    connect_timeout: 5,
    idle_timeout: 10,
    ...PG_CONNECTION_OPTIONS,
  });
  sqlConnB = postgres(validatedUrl, {
    max: 1,
    connect_timeout: 5,
    idle_timeout: 10,
    ...PG_CONNECTION_OPTIONS,
  });

  mockServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    mockHttpCalls.push({ method, path: url.pathname + url.search });

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const parsedBody = rawBody
      ? (JSON.parse(rawBody) as Record<string, unknown>)
      : {};

    if (method === "POST" && url.pathname === "/instance/create") {
      if (mockOverrides.delayCreateMs > 0) {
        await new Promise((r) => setTimeout(r, mockOverrides.delayCreateMs));
      }
      if (mockOverrides.onCreateBeforeRespond) {
        const hook = mockOverrides.onCreateBeforeRespond;
        mockOverrides.onCreateBeforeRespond = null;
        await hook();
      }
      const instanceName = String(parsedBody.instanceName ?? "");
      if (mockInstances.has(instanceName)) {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Instance already exists" }));
        return;
      }
      mockSeq += 1;
      const instanceId = `evo-itg-uuid-${mockSeq}`;
      const token = `evo-itg-tok-${mockSeq}`;
      mockInstances.set(instanceName, {
        instanceName,
        instanceId,
        token,
        status: "connecting",
      });
      res.writeHead(201, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          instance: {
            instanceName,
            instanceId,
            integration: "WHATSAPP-BAILEYS",
            status: "connecting",
          },
          hash: token,
          qrcode: { base64: "data:image/png;base64,ZmFrZQ==", code: "qr-code", count: 1 },
        })
      );
      return;
    }

    if (method === "GET" && url.pathname === "/instance/fetchInstances") {
      const targetName = url.searchParams.get("instanceName");
      const list = [...mockInstances.values()]
        .filter((item) => !targetName || item.instanceName === targetName)
        .map((item) => ({
          id: item.instanceId,
          name: item.instanceName,
          connectionStatus: item.status,
        }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(list));
      return;
    }

    if (method === "DELETE" && url.pathname.startsWith("/instance/logout/")) {
      const name = decodeURIComponent(url.pathname.slice("/instance/logout/".length));
      if (mockOverrides.failLogoutWithStatus) {
        res.writeHead(mockOverrides.failLogoutWithStatus, {
          "content-type": "application/json",
        });
        res.end(JSON.stringify({ message: "Simulated logout failure" }));
        return;
      }
      const found = mockInstances.get(name);
      if (!found) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Not found" }));
        return;
      }
      found.status = "close";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "SUCCESS", error: false }));
      return;
    }

    if (method === "DELETE" && url.pathname.startsWith("/instance/delete/")) {
      const name = decodeURIComponent(url.pathname.slice("/instance/delete/".length));
      if (mockOverrides.failDeleteWithStatus) {
        res.writeHead(mockOverrides.failDeleteWithStatus, {
          "content-type": "application/json",
        });
        res.end(JSON.stringify({ message: "Simulated delete failure" }));
        return;
      }
      if (!mockInstances.has(name)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Not found" }));
        return;
      }
      mockInstances.delete(name);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "SUCCESS", error: false }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "Unhandled mock endpoint" }));
  });

  await new Promise<void>((resolve) => {
    mockServer!.listen(0, "127.0.0.1", resolve);
  });
  const addr = mockServer.address() as AddressInfo;
  process.env.EVOLUTION_API_URL = `http://127.0.0.1:${addr.port}`;
});

beforeEach(() => {
  process.env.EVOLUTION = "on";
  mockInstances.clear();
  mockHttpCalls.length = 0;
  mockOverrides.failLogoutWithStatus = null;
  mockOverrides.failDeleteWithStatus = null;
  mockOverrides.delayCreateMs = 0;
  mockOverrides.onCreateBeforeRespond = null;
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
    await cleanupTrackedOrganizations(adminSql).catch(() => {});
  }
  await Promise.all([
    sqlConnA?.end({ timeout: 5 }).catch(() => {}),
    sqlConnB?.end({ timeout: 5 }).catch(() => {}),
    adminSql?.end({ timeout: 5 }).catch(() => {}),
    validatedUrl ? getSql().end({ timeout: 5 }).catch(() => {}) : Promise.resolve(),
    mockServer
      ? new Promise<void>((resolve) => mockServer!.close(() => resolve()))
      : Promise.resolve(),
  ]);
});

describe("A. Migraciones reales y esquema de evolution_credentials", () => {
  it("verifica migraciones aplicadas según drizzle/meta/_journal.json (incluidas 0032 y 0033) e idempotencia al re-ejecutar migrate()", async () => {
    const sqlClient = adminSql!;
    const journalPath = path.resolve(process.cwd(), "drizzle", "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      entries: Array<{ idx: number; tag: string; when: number }>;
    };
    expect(journal.entries.length).toBeGreaterThanOrEqual(34);
    expect(journal.entries.some((e) => e.tag === "0032_chunky_jackal")).toBe(true);
    expect(journal.entries.some((e) => e.tag === "0033_round_hiroim")).toBe(true);

    const expectedTimestamps = journal.entries.map((e) => String(e.when));
    const expectedLatest = expectedTimestamps[expectedTimestamps.length - 1];

    const appliedRows = await sqlClient<Array<{ created_at: string }>>`
      SELECT created_at::text AS created_at
      FROM "drizzle"."__drizzle_migrations"
      ORDER BY created_at ASC
    `;
    expect(appliedRows).toHaveLength(journal.entries.length);
    expect(appliedRows.map((r) => r.created_at)).toEqual(expectedTimestamps);

    const before = await sqlClient<Array<{ cnt: number; max_created: string }>>`
      SELECT count(*)::int AS cnt, max(created_at)::text AS max_created
      FROM "drizzle"."__drizzle_migrations"
    `;
    expect(before[0]?.cnt).toBe(journal.entries.length);
    expect(before[0]?.max_created).toBe(expectedLatest);

    // Re-ejecutar el migrador oficial debe ser completamente idempotente.
    await migrate(drizzle(sqlClient), {
      migrationsFolder: path.resolve(process.cwd(), "drizzle"),
    });

    const after = await sqlClient<Array<{ cnt: number; max_created: string }>>`
      SELECT count(*)::int AS cnt, max(created_at)::text AS max_created
      FROM "drizzle"."__drizzle_migrations"
    `;
    expect(after[0]?.cnt).toBe(before[0]?.cnt);
    expect(after[0]?.max_created).toBe(expectedLatest);
  });

  it("confirma estructura efectiva: columnas NOT NULL, defaults, PK, FK CASCADE e índices únicos", async () => {
    const sqlClient = adminSql!;

    const cols = await sqlClient<
      Array<{ column_name: string; is_nullable: string; column_default: string | null }>
    >`
      SELECT column_name, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'evolution_credentials'
      ORDER BY ordinal_position
    `;

    const colMap = new Map(cols.map((c) => [c.column_name, c]));
    expect(cols).toHaveLength(16);
    expect(cols.map((c) => c.column_name)).toEqual([
      "id",
      "organization_id",
      "instance_name",
      "instance_id",
      "phone_number",
      "profile_name",
      "owner_jid",
      "token_cipher",
      "token_iv",
      "token_tag",
      "webhook_secret_cipher",
      "webhook_secret_iv",
      "webhook_secret_tag",
      "status",
      "created_at",
      "updated_at",
    ]);

    for (const requiredCol of [
      "id",
      "organization_id",
      "instance_name",
      "token_cipher",
      "token_iv",
      "token_tag",
      "webhook_secret_cipher",
      "webhook_secret_iv",
      "webhook_secret_tag",
      "status",
      "created_at",
      "updated_at",
    ]) {
      expect(colMap.get(requiredCol)?.is_nullable).toBe("NO");
    }

    for (const nullableCol of ["instance_id", "phone_number", "profile_name", "owner_jid"]) {
      expect(colMap.get(nullableCol)?.is_nullable).toBe("YES");
    }

    expect(colMap.get("status")?.column_default).toContain("disconnected");
    expect(colMap.get("created_at")?.column_default).toContain("now()");
    expect(colMap.get("updated_at")?.column_default).toContain("now()");

    const fkRows = await sqlClient<
      Array<{ constraint_name: string; delete_rule: string; foreign_table: string }>
    >`
      SELECT
        tc.constraint_name,
        rc.delete_rule,
        ccu.table_name AS foreign_table
      FROM information_schema.table_constraints tc
      JOIN information_schema.referential_constraints rc
        ON tc.constraint_name = rc.constraint_name
       AND tc.constraint_schema = rc.constraint_schema
      JOIN information_schema.constraint_column_usage ccu
        ON rc.unique_constraint_name = ccu.constraint_name
       AND rc.unique_constraint_schema = ccu.constraint_schema
      WHERE tc.table_schema = 'public'
        AND tc.table_name = 'evolution_credentials'
        AND tc.constraint_type = 'FOREIGN KEY'
    `;
    expect(fkRows).toEqual([
      {
        constraint_name: "evolution_credentials_organization_id_organization_id_fk",
        delete_rule: "CASCADE",
        foreign_table: "organization",
      },
    ]);

    const pkRows = await sqlClient<Array<{ column_name: string }>>`
      SELECT kcu.column_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name
       AND tc.table_schema = kcu.table_schema
      WHERE tc.table_schema = 'public'
        AND tc.table_name = 'evolution_credentials'
        AND tc.constraint_type = 'PRIMARY KEY'
    `;
    expect(pkRows).toEqual([{ column_name: "id" }]);

    const indexes = await sqlClient<Array<{ indexname: string; indexdef: string }>>`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'evolution_credentials'
    `;
    const names = indexes.map((i) => i.indexname);
    expect(names).toContain("evolution_credentials_org_uq");
    expect(names).toContain("evolution_credentials_instance_uq");
  });

  it("hace cumplir restricciones NOT NULL (23502), FK (23503) y UNIQUE (23505) en PostgreSQL real", async () => {
    const sqlClient = adminSql!;
    const org1 = makeOrgId("schema_1");
    const org2 = makeOrgId("schema_2");
    await createTestOrganization(org1, sqlClient);
    await createTestOrganization(org2, sqlClient);

    // 1. Violación FK 23503
    await expectPgErrorCode(
      sqlClient`
        INSERT INTO "evolution_credentials" (
          "id", "organization_id", "instance_name",
          "token_cipher", "token_iv", "token_tag",
          "webhook_secret_cipher", "webhook_secret_iv", "webhook_secret_tag"
        ) VALUES (
          ${`ecred_${randomBytes(6).toString("hex")}`},
          ${`org_inexistente_${randomBytes(4).toString("hex")}`},
          ${`inst_fk_${randomBytes(4).toString("hex")}`},
          'c', 'iv', 'tag', 'wc', 'wiv', 'wtag'
        )
      `,
      "23503"
    );

    // 2. Violación NOT NULL 23502
    await expectPgErrorCode(
      sqlClient`
        INSERT INTO "evolution_credentials" (
          "id", "organization_id", "instance_name",
          "token_cipher", "token_iv", "token_tag",
          "webhook_secret_cipher", "webhook_secret_iv", "webhook_secret_tag"
        ) VALUES (
          ${`ecred_${randomBytes(6).toString("hex")}`},
          ${org1},
          ${`inst_nn_${randomBytes(4).toString("hex")}`},
          NULL, 'iv', 'tag', 'wc', 'wiv', 'wtag'
        )
      `,
      "23502"
    );

    // 3. Registro base válido + duplicados 23505 por organization_id e instance_name
    const sharedInstance = `inst_uq_${randomBytes(4).toString("hex")}`;
    await insertEvolutionCredentials({
      organizationId: org1,
      instanceName: sharedInstance,
      instanceId: "uuid-uq-1",
      token: "tok-uq-1",
      webhookSecret: "sec-uq-1",
      status: "connecting",
    });

    await expectPgErrorCode(
      insertEvolutionCredentials({
        organizationId: org1,
        instanceName: `inst_otro_${randomBytes(4).toString("hex")}`,
        instanceId: "uuid-uq-2",
        token: "tok-uq-2",
        webhookSecret: "sec-uq-2",
        status: "connecting",
      }),
      "23505"
    );

    await expectPgErrorCode(
      insertEvolutionCredentials({
        organizationId: org2,
        instanceName: sharedInstance,
        instanceId: "uuid-uq-3",
        token: "tok-uq-3",
        webhookSecret: "sec-uq-3",
        status: "connecting",
      }),
      "23505"
    );
  });
});

describe("B. Bloqueos transaccionales reales entre conexiones independientes", () => {
  it("bloquea FOR UPDATE y pg_advisory_xact_lock entre dos conexiones y libera al hacer COMMIT", async () => {
    const sqlClient = adminSql!;
    const orgId = makeOrgId("locks_commit");
    await createTestOrganization(orgId, sqlClient);

    const dbA = drizzle(sqlConnA!, { schema });
    const dbB = drizzle(sqlConnB!, { schema });
    const [k1, k2] = organizationAdvisoryLockKeys(orgId);

    const timeline: string[] = [];
    let releaseA!: () => void;
    const holdA = new Promise<void>((r) => {
      releaseA = r;
    });
    let markALocked!: () => void;
    const aLocked = new Promise<void>((r) => {
      markALocked = r;
    });

    const txAPromise = dbA.transaction(async (txA) => {
      const ok = await acquireOrgLockInTx(txA, orgId);
      expect(ok).toBe(true);
      timeline.push("A_locked");
      markALocked();
      await holdA;
      timeline.push("A_committing");
    });

    await aLocked;

    // Mientras A retiene el lock, B verifica que pg_try_advisory_xact_lock da false
    // y que FOR UPDATE falla por lock_timeout (55P03) en vez de saltarse el bloqueo.
    const tryLockWhileHeld = await dbB.transaction(async (txB) => {
      const res = await txB.execute<{ acquired: boolean }>(
        sql`SELECT pg_try_advisory_xact_lock(${k1}, ${k2}) AS acquired`
      );
      return res[0]?.acquired;
    });
    expect(tryLockWhileHeld).toBe(false);

    await expectPgErrorCode(
      dbB.transaction(async (txB) => {
        await txB.execute(sql`SET LOCAL lock_timeout = '120ms'`);
        await txB
          .select({ id: schema.organization.id })
          .from(schema.organization)
          .where(eq(schema.organization.id, orgId))
          .for("update")
          .limit(1);
      }),
      "55P03"
    );

    // Ahora lanzamos B sin lock_timeout corto para verificar que espera hasta el COMMIT de A.
    const txBPromise = dbB.transaction(async (txB) => {
      const ok = await acquireOrgLockInTx(txB, orgId);
      expect(ok).toBe(true);
      timeline.push("B_locked");
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(timeline).toEqual(["A_locked"]);
    releaseA();

    await Promise.all([txAPromise, txBPromise]);
    expect(timeline).toEqual(["A_locked", "A_committing", "B_locked"]);

    // Cero advisory locks retenidos en pg_locks tras el COMMIT en el pool.
    const activeLocks = await sqlClient<Array<{ cnt: number }>>`
      SELECT count(*)::int AS cnt
      FROM pg_locks
      WHERE locktype = 'advisory'
        AND objsubid = 2
        AND classid::bigint = ${k1 >>> 0}
        AND objid::bigint = ${k2 >>> 0}
    `;
    expect(activeLocks[0]?.cnt).toBe(0);
  });

  it("libera pg_advisory_xact_lock y FOR UPDATE tras ROLLBACK sin retener locks en el pool", async () => {
    const sqlClient = adminSql!;
    const orgId = makeOrgId("locks_rollback");
    await createTestOrganization(orgId, sqlClient);

    const dbA = drizzle(sqlConnA!, { schema });
    const dbB = drizzle(sqlConnB!, { schema });
    const [k1, k2] = organizationAdvisoryLockKeys(orgId);

    await expect(
      dbA.transaction(async (txA) => {
        await acquireOrgLockInTx(txA, orgId);
        throw new Error("rollback intencional en txA");
      })
    ).rejects.toThrow("rollback intencional en txA");

    const acquiredAfterRollback = await dbB.transaction(async (txB) => {
      const res = await txB.execute<{ acquired: boolean }>(
        sql`SELECT pg_try_advisory_xact_lock(${k1}, ${k2}) AS acquired`
      );
      return res[0]?.acquired;
    });
    expect(acquiredAfterRollback).toBe(true);

    const activeLocks = await sqlClient<Array<{ cnt: number }>>`
      SELECT count(*)::int AS cnt
      FROM pg_locks
      WHERE locktype = 'advisory'
        AND objsubid = 2
        AND classid::bigint = ${k1 >>> 0}
        AND objid::bigint = ${k2 >>> 0}
    `;
    expect(activeLocks[0]?.cnt).toBe(0);
  });

  it("permite concurrencia inmediata entre organizaciones diferentes sin bloqueo cruzado", async () => {
    const sqlClient = adminSql!;
    const org1 = makeOrgId("locks_iso_1");
    const org2 = makeOrgId("locks_iso_2");
    await createTestOrganization(org1, sqlClient);
    await createTestOrganization(org2, sqlClient);

    const dbA = drizzle(sqlConnA!, { schema });
    const dbB = drizzle(sqlConnB!, { schema });

    let releaseOrg1!: () => void;
    const holdOrg1 = new Promise<void>((r) => {
      releaseOrg1 = r;
    });
    let markOrg1Locked!: () => void;
    const org1Locked = new Promise<void>((r) => {
      markOrg1Locked = r;
    });

    const p1 = dbA.transaction(async (txA) => {
      await acquireOrgLockInTx(txA, org1);
      markOrg1Locked();
      await holdOrg1;
    });

    await org1Locked;

    // Mientras org1 está bloqueada en connA, org2 debe adquirir inmediatamente en connB.
    const okOrg2 = await dbB.transaction(async (txB) => {
      await txB.execute(sql`SET LOCAL lock_timeout = '150ms'`);
      return acquireOrgLockInTx(txB, org2);
    });
    expect(okOrg2).toBe(true);

    releaseOrg1();
    await p1;
  });
});

describe("C. Exclusividad bidireccional real Meta <-> Evolution en PostgreSQL", () => {
  it("Meta conectado bloquea Evolution (409) sin crear fila ni llamar a Evolution", async () => {
    const sqlClient = adminSql!;
    const orgId = makeOrgId("excl_meta_first");
    await createTestOrganization(orgId, sqlClient);

    await saveCredentials({
      organizationId: orgId,
      wabaId: "waba_itg_1",
      phoneNumberId: `pn_itg_${randomBytes(4).toString("hex")}`,
      token: "EAAG-meta-itg-secret-token",
    });

    await expect(createEvolutionInstanceForOrg(orgId)).rejects.toMatchObject({
      status: 409,
      code: "provider_already_connected",
    });
    expect(mockHttpCalls).toHaveLength(0);
    expect(await getEvolutionConnectionSummary(orgId)).toBeNull();
  });

  it("Evolution conectado bloquea Meta (MetaProviderConflictError) sin sobrescribir", async () => {
    const sqlClient = adminSql!;
    const orgId = makeOrgId("excl_evo_first");
    await createTestOrganization(orgId, sqlClient);

    await createEvolutionInstanceForOrg(orgId);

    await expect(
      saveCredentials({
        organizationId: orgId,
        wabaId: "waba_itg_2",
        phoneNumberId: `pn_itg_${randomBytes(4).toString("hex")}`,
        token: "EAAG-meta-itg-secret-2",
      })
    ).rejects.toBeInstanceOf(MetaProviderConflictError);

    const metaRows = await sqlClient<Array<{ cnt: number }>>`
      SELECT count(*)::int AS cnt FROM "meta_credentials" WHERE "organization_id" = ${orgId}
    `;
    expect(metaRows[0]?.cnt).toBe(0);
  });

  it("solicitudes concurrentes: si Meta persiste primero, Evolution revierte su instancia remota y falla con 409", async () => {
    const sqlClient = adminSql!;
    const orgId = makeOrgId("race_meta_wins");
    await createTestOrganization(orgId, sqlClient);

    mockOverrides.onCreateBeforeRespond = async () => {
      // Meta gana la carrera mientras Evolution espera respuesta HTTP.
      await saveCredentials({
        organizationId: orgId,
        wabaId: "waba_race_win",
        phoneNumberId: `pn_race_${randomBytes(4).toString("hex")}`,
        token: "EAAG-meta-race-winner",
      });
    };

    await expect(createEvolutionInstanceForOrg(orgId)).rejects.toMatchObject({
      status: 409,
      code: "provider_already_connected",
    });

    const metaRows = await sqlClient<Array<{ cnt: number }>>`
      SELECT count(*)::int AS cnt FROM "meta_credentials" WHERE "organization_id" = ${orgId}
    `;
    const evoRows = await sqlClient<Array<{ cnt: number }>>`
      SELECT count(*)::int AS cnt FROM "evolution_credentials" WHERE "organization_id" = ${orgId}
    `;
    expect(metaRows[0]?.cnt).toBe(1);
    expect(evoRows[0]?.cnt).toBe(0);
    expect(mockInstances.size).toBe(0);
    expect(mockHttpCalls.some((c) => c.path.startsWith("/instance/delete/"))).toBe(true);
  });

  it("solicitudes concurrentes: si Evolution persiste primero bajo lock real, Meta falla con 409 y jamás coexisten", async () => {
    const sqlClient = adminSql!;
    const orgId = makeOrgId("race_evo_wins");
    await createTestOrganization(orgId, sqlClient);

    // Creamos en Evolution con un pequeño retraso HTTP y lanzamos Meta justo después de la creación remota
    // o en paralelo compitiendo por el lock transaccional de Postgres.
    const [evoRes, metaRes] = await Promise.allSettled([
      createEvolutionInstanceForOrg(orgId),
      (async () => {
        await new Promise((r) => setTimeout(r, 15));
        return saveCredentials({
          organizationId: orgId,
          wabaId: "waba_race_lose",
          phoneNumberId: `pn_race_${randomBytes(4).toString("hex")}`,
          token: "EAAG-meta-race-loser",
        });
      })(),
    ]);

    const metaRows = await sqlClient<Array<{ cnt: number }>>`
      SELECT count(*)::int AS cnt FROM "meta_credentials" WHERE "organization_id" = ${orgId}
    `;
    const evoRows = await sqlClient<Array<{ cnt: number }>>`
      SELECT count(*)::int AS cnt FROM "evolution_credentials" WHERE "organization_id" = ${orgId}
    `;
    expect((metaRows[0]?.cnt ?? 0) + (evoRows[0]?.cnt ?? 0)).toBe(1);

    if (evoRes.status === "fulfilled") {
      expect(metaRes.status).toBe("rejected");
      expect(evoRows[0]?.cnt).toBe(1);
      expect(metaRows[0]?.cnt).toBe(0);
    }
  });

  it("con EVOLUTION=off permite Meta normalmente sin filas Evolution, pero bloquea Meta si existe fila Evolution", async () => {
    const sqlClient = adminSql!;
    const orgMetaOk = makeOrgId("flag_off_ok");
    const orgBlocked = makeOrgId("flag_off_blocked");
    await createTestOrganization(orgMetaOk, sqlClient);
    await createTestOrganization(orgBlocked, sqlClient);

    await insertEvolutionCredentials({
      organizationId: orgBlocked,
      instanceName: `vocero_off_${randomBytes(4).toString("hex")}`,
      instanceId: "uuid-off-1",
      token: "tok-off-1",
      webhookSecret: "sec-off-1",
      status: "connected",
    });

    process.env.EVOLUTION = "off";

    await expect(
      saveCredentials({
        organizationId: orgMetaOk,
        wabaId: "waba_off_ok",
        phoneNumberId: `pn_off_${randomBytes(4).toString("hex")}`,
        token: "EAAG-meta-off-ok",
      })
    ).resolves.toBeUndefined();

    await expect(
      saveCredentials({
        organizationId: orgBlocked,
        wabaId: "waba_off_blk",
        phoneNumberId: `pn_blk_${randomBytes(4).toString("hex")}`,
        token: "EAAG-meta-off-blocked",
      })
    ).rejects.toBeInstanceOf(MetaProviderConflictError);
  });
});

function parseUtcTimestampMs(value: Date | string | null | undefined): number {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) {
      throw new Error("Timestamp Date inválido (NaN)");
    }
    return ms;
  }
  if (typeof value === "string" && value.trim()) {
    // Drizzle instala un parser transparente en `postgres-js` cuando `adminSql`
    // se pasa a `drizzle(adminSql)`, por lo que `timestamp without time zone`
    // llega como texto sin offset en UTC (`TimeZone: "UTC"` en PG_CONNECTION_OPTIONS).
    const trimmed = value.trim();
    const hasExplicitTz = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(trimmed);
    const isoUtc = hasExplicitTz
      ? trimmed.replace(" ", "T")
      : `${trimmed.replace(" ", "T")}Z`;
    const ms = Date.parse(isoUtc);
    if (!Number.isFinite(ms)) {
      throw new Error(`Timestamp string inválido: ${trimmed}`);
    }
    return ms;
  }
  throw new Error("Timestamp ausente o con tipo inesperado");
}

describe("D. Persistencia real, cifrado, aislamiento, updatedAt y ON DELETE CASCADE", () => {
  it("cifra secretos en reposo, descifra en servidor, aísla por org, avanza updatedAt y borra en cascada", async () => {
    const sqlClient = adminSql!;
    const org1 = makeOrgId("persist_1");
    const org2 = makeOrgId("persist_2");
    await createTestOrganization(org1, sqlClient);
    await createTestOrganization(org2, sqlClient);

    const created = await createEvolutionInstanceForOrg(org1);
    const plainCreds = await getEvolutionCredentialsByOrg(org1);
    const initialSummary = await getEvolutionConnectionSummary(org1);
    expect(plainCreds).not.toBeNull();
    expect(initialSummary).not.toBeNull();

    const rawDbRows = await sqlClient<
      Array<{
        token_cipher: string;
        token_iv: string;
        token_tag: string;
        webhook_secret_cipher: string;
        status: string;
        created_at: Date | string;
        updated_at: Date | string;
      }>
    >`
      SELECT token_cipher, token_iv, token_tag, webhook_secret_cipher, status, created_at, updated_at
      FROM "evolution_credentials"
      WHERE "organization_id" = ${org1}
    `;
    expect(rawDbRows).toHaveLength(1);
    const serialized = JSON.stringify(rawDbRows[0]);
    expect(serialized).not.toContain(plainCreds!.token);
    expect(serialized).not.toContain(plainCreds!.webhookSecret);

    // Aislamiento entre organizaciones
    expect(await getEvolutionCredentialsByOrg(org2)).toBeNull();
    expect(await getEvolutionConnectionSummary(org2)).toBeNull();

    // Normalización segura UTC y consistencia entre SQL directo (UTC) y Drizzle
    const initialCreatedAt = parseUtcTimestampMs(rawDbRows[0]!.created_at);
    const initialUpdatedAt = parseUtcTimestampMs(rawDbRows[0]!.updated_at);
    const initialSummaryUpdatedAt = parseUtcTimestampMs(initialSummary!.updatedAt);
    expect(Number.isNaN(initialCreatedAt)).toBe(false);
    expect(Number.isNaN(initialUpdatedAt)).toBe(false);
    expect(Number.isNaN(initialSummaryUpdatedAt)).toBe(false);
    expect(Math.abs(initialSummaryUpdatedAt - initialUpdatedAt)).toBeLessThanOrEqual(5);

    await new Promise((r) => setTimeout(r, 25));
    await updateEvolutionConnectionState(org1, {
      status: "connected",
      phoneNumber: "5215599990000",
      profileName: "Ferretería Prueba",
    });

    const updatedSummary = await getEvolutionConnectionSummary(org1);
    const afterDbRows = await sqlClient<Array<{ updated_at: Date | string }>>`
      SELECT updated_at
      FROM "evolution_credentials"
      WHERE "organization_id" = ${org1}
    `;
    expect(updatedSummary?.status).toBe("connected");
    expect(updatedSummary?.instanceName).toBe(created.instanceName);

    const updatedSummaryAt = parseUtcTimestampMs(updatedSummary!.updatedAt);
    const afterRawUpdatedAt = parseUtcTimestampMs(afterDbRows[0]?.updated_at);
    expect(Number.isNaN(updatedSummaryAt)).toBe(false);
    expect(Number.isNaN(afterRawUpdatedAt)).toBe(false);
    expect(updatedSummaryAt).toBeGreaterThan(initialUpdatedAt);
    expect(afterRawUpdatedAt).toBeGreaterThan(initialUpdatedAt);
    expect(Math.abs(updatedSummaryAt - afterRawUpdatedAt)).toBeLessThanOrEqual(5);

    // Eliminación en cascada exclusivamente de datos ficticios de prueba
    await sqlClient`DELETE FROM "organization" WHERE "id" = ${org1}`;
    trackedOrgIds.delete(org1);

    const afterCascade = await sqlClient<Array<{ cnt: number }>>`
      SELECT count(*)::int AS cnt FROM "evolution_credentials" WHERE "organization_id" = ${org1}
    `;
    expect(afterCascade[0]?.cnt).toBe(0);
  });
});

describe("E. Consistencia transaccional real vs inyección controlada de fallos", () => {
  it("hace ROLLBACK real en PostgreSQL si una transacción falla tras insertar", async () => {
    const sqlClient = adminSql!;
    const orgId = makeOrgId("tx_real_rollback");
    await createTestOrganization(orgId, sqlClient);

    const db = getDb();
    await expect(
      db.transaction(async (tx) => {
        await acquireOrgLockInTx(tx, orgId);
        await insertEvolutionCredentials(
          {
            organizationId: orgId,
            instanceName: `vocero_rb_${randomBytes(4).toString("hex")}`,
            instanceId: "uuid-rb-1",
            token: "tok-rb-1",
            webhookSecret: "sec-rb-1",
            status: "connecting",
          },
          tx
        );
        throw new Error("Fallo SQL/negocio dentro de la transacción");
      })
    ).rejects.toThrow("Fallo SQL/negocio dentro de la transacción");

    expect(await getEvolutionConnectionSummary(orgId)).toBeNull();
  });

  it("fallo real de persistencia previo al COMMIT (org inexistente) revierte instancia simulada en Evolution", async () => {
    const missingOrgId = `org_inexistente_${RUN_PREFIX}_${randomBytes(2).toString("hex")}`;

    await expect(createEvolutionInstanceForOrg(missingOrgId)).rejects.toMatchObject({
      status: 404,
      code: "organization_not_found",
    });

    expect(mockInstances.size).toBe(0);
    expect(mockHttpCalls.some((c) => c.path.startsWith("/instance/fetchInstances"))).toBe(
      true
    );
    expect(mockHttpCalls.some((c) => c.path.startsWith("/instance/delete/"))).toBe(
      true
    );
  });

  it("inyección controlada de ACK perdido tras COMMIT real: reconcilia contra Postgres y no borra remotamente", async () => {
    const sqlClient = adminSql!;
    const orgId = makeOrgId("ack_lost_real");
    await createTestOrganization(orgId, sqlClient);

    const db = getDb();
    const realTransaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce(async (fn) => {
      await realTransaction(fn);
      throw new Error("Simulated lost COMMIT ACK");
    });

    const created = await createEvolutionInstanceForOrg(orgId);
    expect(created.status).toBe("connecting");
    expect(mockInstances.size).toBe(1);
    expect(mockHttpCalls.some((c) => c.path.startsWith("/instance/delete/"))).toBe(false);

    const persisted = await getEvolutionConnectionSummary(orgId);
    expect(persisted?.instanceName).toBe(created.instanceName);
  });

  it("inyección controlada de COMMIT incierto con ROLLBACK real en Postgres: devuelve 503 persistence_uncertain sin borrar remotamente", async () => {
    const sqlClient = adminSql!;
    const orgId = makeOrgId("commit_uncertain_real");
    await createTestOrganization(orgId, sqlClient);

    const db = getDb();
    const realTransaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce(async (fn) => {
      await realTransaction(async (tx) => {
        await fn(tx);
        // Fuerza un ROLLBACK real en PostgreSQL después de haberse ejecutado el insert en el callback.
        throw new Error("Simulated uncertain COMMIT outcome after insert");
      });
    });

    await expect(createEvolutionInstanceForOrg(orgId)).rejects.toMatchObject({
      status: 503,
      code: "persistence_uncertain",
    });

    // Postgres quedó vacío tras el ROLLBACK y Evolution conservó la instancia remota sin borrarla.
    expect(await getEvolutionConnectionSummary(orgId)).toBeNull();
    expect(mockInstances.size).toBe(1);
    expect(mockHttpCalls.some((c) => c.path.startsWith("/instance/delete/"))).toBe(false);
  });

  it("conserva credenciales reales en Postgres si falla logout o delete en Evolution y permite reintento limpio", async () => {
    const sqlClient = adminSql!;
    const orgId = makeOrgId("disconnect_preserve");
    await createTestOrganization(orgId, sqlClient);

    await createEvolutionInstanceForOrg(orgId);
    await updateEvolutionConnectionState(orgId, { status: "connected" });

    // 1. Fallo de logout en mock HTTP -> mantiene status connected y fila en Postgres
    mockOverrides.failLogoutWithStatus = 500;
    await expect(deleteEvolutionInstanceForOrg(orgId)).rejects.toMatchObject({
      status: 503,
      code: "evolution_unavailable",
    });
    expect((await getEvolutionConnectionSummary(orgId))?.status).toBe("connected");

    // 2. logout pasa pero delete falla en mock HTTP -> marca disconnected y conserva fila en Postgres
    mockOverrides.failLogoutWithStatus = null;
    mockOverrides.failDeleteWithStatus = 500;
    await expect(deleteEvolutionInstanceForOrg(orgId)).rejects.toMatchObject({
      status: 503,
      code: "evolution_unavailable",
    });
    expect((await getEvolutionConnectionSummary(orgId))?.status).toBe("disconnected");

    // 3. Reintento sano -> borra en Evolution y limpia fila real en PostgreSQL
    mockOverrides.failDeleteWithStatus = null;
    const deleted = await deleteEvolutionInstanceForOrg(orgId);
    expect(deleted).toEqual({ ok: true, existed: true, remoteDeleted: true });
    expect(await getEvolutionConnectionSummary(orgId)).toBeNull();
    expect(mockInstances.size).toBe(0);
  });
});
