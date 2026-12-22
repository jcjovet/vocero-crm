import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { decryptSecret } from "@/lib/crypto";

/**
 * 076 — Pruebas unitarias de credenciales cifradas, gestión de instancias,
 * exclusividad frente a Meta, concurrencia, fallos parciales y rutas internas
 * `/api/settings/evolution/*`.
 */

type EvoRow = {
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

const state = vi.hoisted(() => ({
  session: {
    userId: "usr_1",
    organizationId: "org_alpha_001",
    role: "owner" as string,
  },
  authorized: true,
  evoRows: new Map<string, EvoRow>(),
  metaOrgs: new Set<string>(),
  failNextInsert: false,
  failNextDelete: false,
  forceUniqueViolationOnInsert: false,
  failNextTxCommit: false,
  commitStillPersistsOnFailure: false,
  failNextReconcileSelect: false,
  failReconcileAfterInsert: false,
  txTail: Promise.resolve(),
  txDepth: 0,
  txDepthDuringFetch: [] as number[],
  advisoryLockExecCount: 0,
  forUpdateCount: 0,
}));

const dbMock = vi.hoisted(() => {
  function extractOrgId(cond: unknown): string | null {
    const str = JSON.stringify(cond);
    const matches = str.match(/org_[a-zA-Z0-9_]+/g);
    return matches?.[0] ?? null;
  }

  function makeExecutor(
    evoMap: Map<string, EvoRow>,
    metaSet: Set<string>
  ) {
    return {
      execute: async () => {
        state.advisoryLockExecCount += 1;
        return [];
      },
      select: () => ({
        from: (table: { __name?: string }) => ({
          where: (cond: unknown) => {
            const chain = {
              for: () => {
                state.forUpdateCount += 1;
                return chain;
              },
              limit: async () => {
                if (table.__name === "organization") {
                  return [{ id: state.session.organizationId }];
                }
                if (table.__name === "meta_credentials") {
                  const orgId = extractOrgId(cond) ?? state.session.organizationId;
                  return metaSet.has(orgId) ? [{ id: "cred_meta_1" }] : [];
                }
                if (table.__name === "evolution_credentials") {
                  if (state.failNextReconcileSelect) {
                    state.failNextReconcileSelect = false;
                    throw new Error("PostgreSQL connection refused during reconcile");
                  }
                  const orgId = extractOrgId(cond) ?? state.session.organizationId;
                  const row = evoMap.get(orgId);
                  return row ? [row] : [];
                }
                return [];
              },
            };
            return chain;
          },
        }),
      }),
      insert: (table: { __name?: string }) => ({
        values: async (val: EvoRow) => {
          if (table.__name !== "evolution_credentials") return;
          if (state.failNextInsert) {
            state.failNextInsert = false;
            if (state.failReconcileAfterInsert) {
              state.failReconcileAfterInsert = false;
              state.failNextReconcileSelect = true;
            }
            throw new Error("DB connection lost");
          }
          if (state.forceUniqueViolationOnInsert) {
            state.forceUniqueViolationOnInsert = false;
            throw Object.assign(new Error("duplicate"), { code: "23505" });
          }
          if (evoMap.has(val.organizationId)) {
            throw Object.assign(new Error("duplicate"), { code: "23505" });
          }
          evoMap.set(val.organizationId, { ...val });
        },
      }),
      update: (table: { __name?: string }) => ({
        set: (patch: Partial<EvoRow>) => ({
          where: async (cond: unknown) => {
            if (table.__name !== "evolution_credentials") return;
            const orgId = extractOrgId(cond) ?? state.session.organizationId;
            const current = evoMap.get(orgId);
            if (!current) return;
            evoMap.set(orgId, { ...current, ...patch });
          },
        }),
      }),
      delete: (table: { __name?: string }) => ({
        where: async (cond: unknown) => {
          if (table.__name !== "evolution_credentials") return;
          if (state.failNextDelete) {
            state.failNextDelete = false;
            throw new Error("DB delete failed");
          }
          const orgId = extractOrgId(cond) ?? state.session.organizationId;
          evoMap.delete(orgId);
        },
      }),
    };
  }

  return {
    getDb: () => {
      const base = makeExecutor(state.evoRows, state.metaOrgs);
      return {
        ...base,
        transaction: async <T>(
          fn: (tx: ReturnType<typeof makeExecutor>) => Promise<T>
        ): Promise<T> => {
          const prev = state.txTail;
          let release!: () => void;
          state.txTail = new Promise<void>((r) => {
            release = r;
          });
          await prev;
          state.txDepth += 1;
          const snapshot = new Map(state.evoRows);
          try {
            const res = await fn(makeExecutor(snapshot, state.metaOrgs));
            if (state.failNextTxCommit) {
              state.failNextTxCommit = false;
              const persistAnyway = state.commitStillPersistsOnFailure;
              state.commitStillPersistsOnFailure = false;
              if (persistAnyway) {
                state.evoRows.clear();
                for (const [k, v] of snapshot) state.evoRows.set(k, v);
              }
              throw new Error("Lost COMMIT acknowledgment from PostgreSQL");
            }
            state.evoRows.clear();
            for (const [k, v] of snapshot) state.evoRows.set(k, v);
            return res;
          } finally {
            state.txDepth -= 1;
            release();
          }
        },
      };
    },
  };
});

vi.mock("@/lib/db", () => ({
  getDb: dbMock.getDb,
  schema: {
    organization: { __name: "organization", id: "organization.id" },
    metaCredentials: {
      __name: "meta_credentials",
      id: "meta_credentials.id",
      organizationId: "meta_credentials.organization_id",
    },
    evolutionCredentials: {
      __name: "evolution_credentials",
      id: "evolution_credentials.id",
      organizationId: "evolution_credentials.organization_id",
    },
  },
}));

vi.mock("@/lib/db/tenant", () => ({
  scoped: (_col: unknown, organizationId: string) => ({ scopedOrg: organizationId }),
}));

vi.mock("@/lib/auth/session", () => ({
  UnauthorizedError: class UnauthorizedError extends Error {},
  requireSession: async () => {
    if (!state.authorized) {
      const { UnauthorizedError } = await import("@/lib/auth/session");
      throw new UnauthorizedError("No autenticado");
    }
    return state.session;
  },
}));

import {
  getEvolutionCredentialsByOrg,
  insertEvolutionCredentials,
  updateEvolutionConnectionState,
} from "@/server/evolution/credentials";
import {
  buildEvolutionInstanceName,
  createEvolutionInstanceForOrg,
  deleteEvolutionInstanceForOrg,
  inspectRemoteEvolutionInstance,
  isOwnedEvolutionInstance,
  logoutEvolutionInstanceForOrg,
} from "@/server/evolution/instances";
import { GET as getEvolutionSettings } from "@/app/api/settings/evolution/route";
import {
  DELETE as deleteInstanceRoute,
  POST as postInstanceRoute,
} from "@/app/api/settings/evolution/instance/route";
import { GET as getQrRoute } from "@/app/api/settings/evolution/qr/route";
import { GET as getStatusRoute } from "@/app/api/settings/evolution/status/route";

const ENV_ORIGINAL = { ...process.env };
const fetchMock = vi.fn<typeof fetch>();

beforeAll(() => {
  process.env.APP_BASE_URL = "https://crm.ejemplo.test";
  process.env.DATABASE_URL = "postgresql://t:t@localhost:5432/t";
  process.env.BETTER_AUTH_SECRET = "secret-de-test-suficiente-123";
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 11).toString("base64");
  process.env.META_WEBHOOK_VERIFY_TOKEN = "verify-meta-token-123";
});

beforeEach(() => {
  process.env.EVOLUTION = "on";
  process.env.EVOLUTION_API_URL = "https://evo.ejemplo.test";
  process.env.EVOLUTION_API_KEY = "evo-global-secret-key-999";
  process.env.EVOLUTION_WEBHOOK_TOKEN = "evo-route-token-qa-123";
  state.session = {
    userId: "usr_1",
    organizationId: "org_alpha_001",
    role: "owner",
  };
  state.authorized = true;
  state.evoRows.clear();
  state.metaOrgs.clear();
  state.failNextInsert = false;
  state.failNextDelete = false;
  state.forceUniqueViolationOnInsert = false;
  state.failNextTxCommit = false;
  state.commitStillPersistsOnFailure = false;
  state.failNextReconcileSelect = false;
  state.failReconcileAfterInsert = false;
  state.txDepth = 0;
  state.txDepthDuringFetch = [];
  state.advisoryLockExecCount = 0;
  state.forUpdateCount = 0;
  fetchMock.mockReset();
  vi.stubGlobal("fetch", ((...args: Parameters<typeof fetch>) => {
    state.txDepthDuringFetch.push(state.txDepth);
    return fetchMock(...args);
  }) as typeof fetch);
});

afterEach(() => {
  process.env = { ...ENV_ORIGINAL };
  process.env.APP_BASE_URL = "https://crm.ejemplo.test";
  process.env.DATABASE_URL = "postgresql://t:t@localhost:5432/t";
  process.env.BETTER_AUTH_SECRET = "secret-de-test-suficiente-123";
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 11).toString("base64");
  process.env.META_WEBHOOK_VERIFY_TOKEN = "verify-meta-token-123";
  vi.unstubAllGlobals();
});

describe("cifrado y aislamiento en evolution_credentials", () => {
  it("cifra token y webhookSecret con AES-256-GCM y permite descifrarlos solo en servidor", async () => {
    const instanceName = buildEvolutionInstanceName("org_alpha_001");
    await insertEvolutionCredentials({
      organizationId: "org_alpha_001",
      instanceName,
      token: "evo-inst-token-secreto",
      webhookSecret: "evo-webhook-hmac-secreto",
      status: "connecting",
    });

    const rawRow = state.evoRows.get("org_alpha_001")!;
    expect(rawRow.id).toMatch(/^ecred_[0-9a-z]{20}$/);
    const serialized = JSON.stringify(rawRow);
    expect(serialized).not.toContain("evo-inst-token-secreto");
    expect(serialized).not.toContain("evo-webhook-hmac-secreto");
    expect(serialized).not.toContain(process.env.EVOLUTION_API_KEY!);

    expect(
      decryptSecret({
        cipher: rawRow.tokenCipher,
        iv: rawRow.tokenIv,
        tag: rawRow.tokenTag,
      })
    ).toBe("evo-inst-token-secreto");

    const decrypted = await getEvolutionCredentialsByOrg("org_alpha_001");
    expect(decrypted?.token).toBe("evo-inst-token-secreto");
    expect(decrypted?.webhookSecret).toBe("evo-webhook-hmac-secreto");

    // Aislamiento: otra organización no ve esta fila.
    expect(await getEvolutionCredentialsByOrg("org_beta_002")).toBeNull();
  });

  it("actualiza updatedAt explícitamente al cambiar estado y valida estados permitidos", async () => {
    const instanceName = buildEvolutionInstanceName("org_alpha_001");
    await insertEvolutionCredentials({
      organizationId: "org_alpha_001",
      instanceName,
      token: "tok",
      webhookSecret: "sec",
      status: "connecting",
    });
    const before = state.evoRows.get("org_alpha_001")!.updatedAt;
    await new Promise((r) => setTimeout(r, 10));
    await updateEvolutionConnectionState("org_alpha_001", { status: "connected" });
    const after = state.evoRows.get("org_alpha_001")!;
    expect(after.status).toBe("connected");
    expect(after.updatedAt.getTime()).toBeGreaterThan(before.getTime());

    await expect(
      updateEvolutionConnectionState("org_alpha_001", {
        status: "invalido" as never,
      })
    ).rejects.toThrow();
  });

  it("genera instanceName exclusivo por organización y despliegue", () => {
    const a = buildEvolutionInstanceName("org_alpha_001");
    const b = buildEvolutionInstanceName("org_beta_002");
    expect(a).not.toBe(b);
    expect(isOwnedEvolutionInstance(a, "org_alpha_001")).toBe(true);
    expect(isOwnedEvolutionInstance(a, "org_beta_002")).toBe(false);
    expect(
      isOwnedEvolutionInstance(
        a,
        "org_alpha_001",
        Buffer.alloc(32, 99).toString("base64")
      )
    ).toBe(false);
  });
});

describe("gestión de instancias: exclusividad, concurrencia, fallos parciales y borrado seguro", () => {
  it("rechaza crear instancia cuando ya existe Meta conectado (409 provider_already_connected)", async () => {
    state.metaOrgs.add("org_alpha_001");
    await expect(createEvolutionInstanceForOrg("org_alpha_001")).rejects.toMatchObject({
      status: 409,
      code: "provider_already_connected",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("Fase 6.2 — rechaza crear sin token de webhook antes de llamar a Evolution", async () => {
    delete process.env.EVOLUTION_WEBHOOK_TOKEN;
    await expect(createEvolutionInstanceForOrg("org_alpha_001")).rejects.toMatchObject({
      status: 503,
      code: "webhook_not_configured",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.evoRows.size).toBe(0);
  });

  it("Fase 6.2 — registra webhook con el mismo secreto individual que persiste cifrado", async () => {
    const orgId = "org_alpha_001";
    const instanceName = buildEvolutionInstanceName(orgId);
    fetchMock.mockResolvedValueOnce(Response.json({
      instance: { instanceName, instanceId: "uuid-webhook-qa" },
      hash: "inst-token-qa",
      qrcode: { code: "qa" },
    }, { status: 201 }));
    const created = await createEvolutionInstanceForOrg(orgId);
    const requestBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    const persisted = await getEvolutionCredentialsByOrg(orgId);
    expect(persisted).not.toBeNull();
    expect(requestBody.webhook).toMatchObject({
      enabled: true,
      byEvents: false,
      base64: false,
      url: "https://crm.ejemplo.test/api/webhooks/evolution/evo-route-token-qa-123",
      headers: { "x-vocero-webhook-secret": persisted!.webhookSecret },
      events: expect.arrayContaining(["CONNECTION_UPDATE", "MESSAGES_UPSERT", "MESSAGES_UPDATE"]),
    });
    expect(persisted!.webhookSecret).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(created)).not.toContain(persisted!.webhookSecret);
    expect(JSON.stringify(state.evoRows.get(orgId))).not.toContain(persisted!.webhookSecret);
  });

  it("serializa solicitudes concurrentes de creación sin duplicar llamadas a Evolution API", async () => {
    let createCalls = 0;
    fetchMock.mockImplementation(async () => {
      createCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return new Response(
        JSON.stringify({
          instance: {
            instanceName: buildEvolutionInstanceName("org_alpha_001"),
            instanceId: "uuid-1",
          },
          hash: "inst-tok-concurrente",
        }),
        { status: 201 }
      );
    });

    const [r1, r2] = await Promise.allSettled([
      createEvolutionInstanceForOrg("org_alpha_001"),
      createEvolutionInstanceForOrg("org_alpha_001"),
    ]);

    expect(createCalls).toBe(1);
    expect(r1.status).toBe("fulfilled");
    expect(r2.status).toBe("rejected");
    if (r2.status === "rejected") {
      expect(r2.reason).toMatchObject({ status: 409, code: "already_exists" });
    }
  });

  it("maneja fallo parcial previo al COMMIT: reconsulta Postgres y ejecuta rollback remoto verificado", async () => {
    const instanceName = buildEvolutionInstanceName("org_alpha_001");
    state.failNextInsert = true;
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            instance: {
              instanceName,
              instanceId: "uuid-rollback-1",
            },
            hash: "tok-temporal",
          }),
          { status: 201 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([{ id: "uuid-rollback-1", name: instanceName }]),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "SUCCESS" }), { status: 200 }));

    await expect(createEvolutionInstanceForOrg("org_alpha_001")).rejects.toMatchObject({
      status: 503,
      code: "persistence_failed",
    });

    expect(state.evoRows.size).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[1]![0])).toContain("/instance/fetchInstances");
    expect(fetchMock.mock.calls[2]![1]?.method).toBe("DELETE");
    expect(String(fetchMock.mock.calls[2]![0])).toContain("/instance/delete/");
  });

  it("en colisión de inserción DB (23505) devuelve 409 already_exists sin borrar la instancia ganadora", async () => {
    state.forceUniqueViolationOnInsert = true;
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          instance: {
            instanceName: buildEvolutionInstanceName("org_alpha_001"),
            instanceId: "uuid-race-1",
          },
          hash: "tok-race",
        }),
        { status: 201 }
      )
    );

    await expect(createEvolutionInstanceForOrg("org_alpha_001")).rejects.toMatchObject({
      status: 409,
      code: "already_exists",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("logoutEvolutionInstanceForOrg verifica instanceId remoto, cierra sesión y actualiza estado a disconnected", async () => {
    const instanceName = buildEvolutionInstanceName("org_alpha_001");
    await insertEvolutionCredentials({
      organizationId: "org_alpha_001",
      instanceName,
      instanceId: "uuid-logout-1",
      token: "tok",
      webhookSecret: "sec",
      status: "connected",
    });
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([{ id: "uuid-logout-1", name: instanceName }]),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: "SUCCESS" }), { status: 200 })
      );

    const res = await logoutEvolutionInstanceForOrg("org_alpha_001");
    expect(res).toEqual({ status: "disconnected" });
    expect(state.evoRows.get("org_alpha_001")?.status).toBe("disconnected");
  });

  it("eliminación rechaza de forma segura (409) y conserva el registro si instanceName no pertenece al despliegue/organización", async () => {
    await insertEvolutionCredentials({
      organizationId: "org_alpha_001",
      instanceName: "instancia_ajena_otro_despliegue",
      instanceId: "uuid-ajeno-1",
      token: "tok",
      webhookSecret: "sec",
      status: "connected",
    });

    await expect(deleteEvolutionInstanceForOrg("org_alpha_001")).rejects.toMatchObject({
      status: 409,
      code: "instance_ownership_mismatch",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.evoRows.get("org_alpha_001")?.instanceName).toBe(
      "instancia_ajena_otro_despliegue"
    );
  });
});

describe("endpoints internos /api/settings/evolution/*", () => {
  it("con bandera desactivada o configuración incompleta responden 404 sin cuerpo y sin llamadas remotas", async () => {
    process.env.EVOLUTION = "off";
    for (const res of [
      await getEvolutionSettings(),
      await postInstanceRoute(new Request("https://crm.test/api/settings/evolution/instance", { method: "POST" })),
      await getQrRoute(new Request("https://crm.test/api/settings/evolution/qr")),
      await getStatusRoute(),
      await deleteInstanceRoute(new Request("https://crm.test/api/settings/evolution/instance", { method: "DELETE" })),
    ]) {
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("");
    }

    process.env.EVOLUTION = "on";
    delete process.env.EVOLUTION_API_KEY;
    const incomplete = await postInstanceRoute(
      new Request("https://crm.test/api/settings/evolution/instance", { method: "POST" })
    );
    expect(incomplete.status).toBe(404);
    expect(await incomplete.text()).toBe("");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("exige autenticación (401) y canConfigure (403 para member)", async () => {
    state.authorized = false;
    expect((await getEvolutionSettings()).status).toBe(401);

    state.authorized = true;
    state.session.role = "member";
    expect(
      (
        await postInstanceRoute(
          new Request("https://crm.test/api/settings/evolution/instance", {
            method: "POST",
          })
        )
      ).status
    ).toBe(403);
    expect(
      (await getQrRoute(new Request("https://crm.test/api/settings/evolution/qr"))).status
    ).toBe(403);
    expect(
      (
        await deleteInstanceRoute(
          new Request("https://crm.test/api/settings/evolution/instance", {
            method: "DELETE",
          })
        )
      ).status
    ).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("flujo completo sanitizado: crear → QR (no-store) → status → GET settings → delete", async () => {
    const expectedName = buildEvolutionInstanceName("org_alpha_001");

    // 1. POST /instance
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          instance: { instanceName: expectedName, instanceId: "evo-uuid-1" },
          hash: "inst-token-no-exponer",
          qrcode: { base64: "data:image/png;base64,QR1", code: "2@qr1" },
        }),
        { status: 201 }
      )
    );
    const createdRes = await postInstanceRoute(
      new Request("https://crm.test/api/settings/evolution/instance", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ organizationId: "org_atacante", phoneNumber: "5215512345678" }),
      })
    );
    expect(createdRes.status).toBe(201);
    expect(createdRes.headers.get("cache-control")).toContain("no-store");
    const createdBody = await createdRes.text();
    expect(createdBody).not.toContain("inst-token-no-exponer");
    expect(createdBody).not.toContain(process.env.EVOLUTION_API_KEY!);
    expect(createdBody).not.toContain("org_atacante");
    expect(JSON.parse(createdBody)).toMatchObject({
      ok: true,
      instanceName: expectedName,
      status: "connecting",
    });

    // 2. GET /qr
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          base64: "data:image/png;base64,QR2",
          code: "2@qr2",
          pairingCode: "ABCD1234",
        }),
        { status: 200 }
      )
    );
    const qrRes = await getQrRoute(
      new Request("https://crm.test/api/settings/evolution/qr?phone=5215512345678")
    );
    expect(qrRes.status).toBe(200);
    expect(qrRes.headers.get("cache-control")).toContain("no-store");
    expect(await qrRes.json()).toEqual({
      status: "connecting",
      base64: "data:image/png;base64,QR2",
      code: "2@qr2",
      pairingCode: "ABCD1234",
    });

    // 3. GET /status -> sincroniza connected
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ instance: { instanceName: expectedName, state: "open" } }),
        { status: 200 }
      )
    );
    const statusRes = await getStatusRoute();
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toEqual({
      status: "connected",
      rawState: "open",
      phoneNumber: "5215512345678",
      profileName: null,
    });

    // GET /qr cuando ya está conectado -> 409 already_connected
    const qrConnected = await getQrRoute(
      new Request("https://crm.test/api/settings/evolution/qr")
    );
    expect(qrConnected.status).toBe(409);

    // 4. GET /api/settings/evolution -> sin secretos ni cipher/iv/tag
    const settingsRes = await getEvolutionSettings();
    expect(settingsRes.status).toBe(200);
    const settingsText = await settingsRes.text();
    expect(settingsText).not.toContain("tokenCipher");
    expect(settingsText).not.toContain("webhookSecret");
    expect(settingsText).not.toContain("inst-token-no-exponer");
    expect(JSON.parse(settingsText)).toMatchObject({
      available: true,
      connection: {
        instanceName: expectedName,
        phoneNumber: "5215512345678",
        status: "connected",
      },
    });

    // 5. DELETE /instance (verificación obligatoria fetchInstances + logout + delete) e idempotencia
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([{ id: "evo-uuid-1", name: expectedName }]),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "SUCCESS" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "SUCCESS" }), { status: 200 }));
    const delRes = await deleteInstanceRoute(
      new Request("https://crm.test/api/settings/evolution/instance", { method: "DELETE" })
    );
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true });
    expect(state.evoRows.size).toBe(0);

    const delAgain = await deleteInstanceRoute(
      new Request("https://crm.test/api/settings/evolution/instance", { method: "DELETE" })
    );
    expect(delAgain.status).toBe(200);
  });

  it("recuperación y bordes adicionales: timeout sin delete destructivo, 409 remoto, 422, 404 not_connected, reconnect_required, deleteRemote=false y fallos de logout", async () => {
    const expectedName = buildEvolutionInstanceName("org_alpha_001");

    // 1. Timeout en creación remota: devuelve 503 sin guardar ni ejecutar DELETE destructivo
    fetchMock.mockRejectedValueOnce(new DOMException("Aborted", "AbortError"));
    await expect(createEvolutionInstanceForOrg("org_alpha_001")).rejects.toMatchObject({
      status: 503,
      code: "evolution_unavailable",
    });
    expect(state.evoRows.size).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 2. Conflicto 409 en Evolution sin fila local -> 409 instance_conflict sin adoptar ni borrar
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: "Instance already in use" }), { status: 409 })
    );
    await expect(createEvolutionInstanceForOrg("org_alpha_001")).rejects.toMatchObject({
      status: 409,
      code: "instance_conflict",
    });
    expect(state.evoRows.size).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 3. Diagnóstico seguro de solo lectura (inspectRemoteEvolutionInstance)
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify([
          { id: "uuid-remoto", name: expectedName, connectionStatus: "close" },
        ]),
        { status: 200 }
      )
    );
    const inspected = await inspectRemoteEvolutionInstance("org_alpha_001");
    expect(inspected).toMatchObject({
      expectedInstanceName: expectedName,
      localSummary: null,
      remote: { instanceName: expectedName, instanceId: "uuid-remoto", rawStatus: "close" },
      instanceIdMatches: null,
    });

    // 4. HTTP 422 en POST /instance y GET /qr, y 404 not_connected en GET /qr y GET /status
    const badJson = await postInstanceRoute(
      new Request("https://crm.test/api/settings/evolution/instance", {
        method: "POST",
        body: "{invalido",
      })
    );
    expect(badJson.status).toBe(422);

    const badPhoneBody = await postInstanceRoute(
      new Request("https://crm.test/api/settings/evolution/instance", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ phoneNumber: "abc" }),
      })
    );
    expect(badPhoneBody.status).toBe(422);

    const badQrQuery = await getQrRoute(
      new Request("https://crm.test/api/settings/evolution/qr?phone=abc")
    );
    expect(badQrQuery.status).toBe(422);

    expect(
      (await getQrRoute(new Request("https://crm.test/api/settings/evolution/qr"))).status
    ).toBe(404);
    const statusNotConnected = await getStatusRoute();
    expect(statusNotConnected.status).toBe(404);
    expect(await statusNotConnected.json()).toMatchObject({
      error: { code: "not_connected" },
    });

    // 5. Transición a reconnect_required cuando Evolution responde 404 en /status y /qr
    await insertEvolutionCredentials({
      organizationId: "org_alpha_001",
      instanceName: expectedName,
      instanceId: "uuid-local-1",
      token: "tok-local-1",
      webhookSecret: "sec-local-1",
      status: "connecting",
    });

    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 404 }));
    const statusMissingRemote = await getStatusRoute();
    expect(statusMissingRemote.status).toBe(200);
    expect(await statusMissingRemote.json()).toMatchObject({
      status: "reconnect_required",
      rawState: "not_found",
    });
    expect(state.evoRows.get("org_alpha_001")?.status).toBe("reconnect_required");

    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 404 }));
    const qrMissingRemote = await getQrRoute(
      new Request("https://crm.test/api/settings/evolution/qr")
    );
    expect(qrMissingRemote.status).toBe(404);

    // 6. Fallo de logout en logoutEvolutionInstanceForOrg (503 sin cambiar a disconnected)
    await updateEvolutionConnectionState("org_alpha_001", { status: "connected" });
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([{ id: "uuid-local-1", name: expectedName }]),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response("err", { status: 500 }));
    await expect(logoutEvolutionInstanceForOrg("org_alpha_001")).rejects.toMatchObject({
      status: 503,
      code: "evolution_unavailable",
    });
    expect(state.evoRows.get("org_alpha_001")?.status).toBe("connected");

    // 7. Protección obligatoria contra borrado cuando instanceId remoto no coincide (conserva fila local)
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify([{ id: "uuid-ajeno-distinto", name: expectedName }]),
        { status: 200 }
      )
    );
    await expect(deleteEvolutionInstanceForOrg("org_alpha_001")).rejects.toMatchObject({
      status: 409,
      code: "instance_ownership_mismatch",
    });
    expect(state.evoRows.get("org_alpha_001")?.instanceId).toBe("uuid-local-1");

    // 8. DELETE con ?deleteRemote=false (verificación + solo logout, sin /instance/delete)
    const beforeCalls = fetchMock.mock.calls.length;
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([{ id: "uuid-local-1", name: expectedName }]),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: "SUCCESS", error: false }), { status: 200 })
      );
    const delNoRemote = await deleteInstanceRoute(
      new Request("https://crm.test/api/settings/evolution/instance?deleteRemote=false", {
        method: "DELETE",
      })
    );
    expect(delNoRemote.status).toBe(200);
    const newCalls = fetchMock.mock.calls.slice(beforeCalls);
    expect(newCalls).toHaveLength(2);
    expect(String(newCalls[0]![0])).toContain("/instance/fetchInstances");
    expect(String(newCalls[1]![0])).toContain("/instance/logout/");
    expect(state.evoRows.size).toBe(0);

    // 9. Fallo parcial en desconexión: borra remoto pero falla delete local -> 503 recuperable + reintento idempotente
    await insertEvolutionCredentials({
      organizationId: "org_alpha_001",
      instanceName: expectedName,
      instanceId: "uuid-local-1",
      token: "tok-local-1",
      webhookSecret: "sec-local-1",
      status: "connected",
    });
    state.failNextDelete = true;
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([{ id: "uuid-local-1", name: expectedName }]),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "SUCCESS" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "SUCCESS" }), { status: 200 }));

    const failLocalDel = await deleteInstanceRoute(
      new Request("https://crm.test/api/settings/evolution/instance", { method: "DELETE" })
    );
    expect(failLocalDel.status).toBe(503);
    expect(await failLocalDel.json()).toMatchObject({
      error: { code: "disconnect_persistence_failed" },
    });
    expect(state.evoRows.get("org_alpha_001")?.instanceId).toBe("uuid-local-1");

    // Reintento: Evolution confirma ausencia (200 []) y se limpia el registro local idempotentemente
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }));
    const retryLocalDel = await deleteInstanceRoute(
      new Request("https://crm.test/api/settings/evolution/instance", { method: "DELETE" })
    );
    expect(retryLocalDel.status).toBe(200);
    expect(state.evoRows.size).toBe(0);
  });
});

describe("Fase 2.2 — COMMIT incierto, verificación remota obligatoria y concurrencia", () => {
  it("COMMIT exitoso con ACK perdido: reconsulta Postgres y retorna éxito sin ejecutar rollback remoto", async () => {
    const instanceName = buildEvolutionInstanceName("org_alpha_001");
    state.failNextTxCommit = true;
    state.commitStillPersistsOnFailure = true;

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          instance: { instanceName, instanceId: "uuid-ack-lost-1" },
          hash: "tok-ack-lost",
        }),
        { status: 201 }
      )
    );

    const created = await createEvolutionInstanceForOrg("org_alpha_001");
    expect(created.instanceName).toBe(instanceName);
    expect(created.status).toBe("connecting");
    expect(state.evoRows.get("org_alpha_001")?.instanceId).toBe("uuid-ack-lost-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("resultado incierto de COMMIT sin fila confirmada: falla cerrado con 503 persistence_uncertain sin borrar remotamente", async () => {
    const instanceName = buildEvolutionInstanceName("org_alpha_001");
    state.failNextTxCommit = true;
    state.commitStillPersistsOnFailure = false;

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          instance: { instanceName, instanceId: "uuid-uncertain-1" },
          hash: "tok-uncertain",
        }),
        { status: 201 }
      )
    );

    await expect(createEvolutionInstanceForOrg("org_alpha_001")).rejects.toMatchObject({
      status: 503,
      code: "persistence_uncertain",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(state.evoRows.size).toBe(0);
  });

  it("Postgres inaccesible durante reconciliación post-error: devuelve 503 persistence_uncertain sin borrar remotamente", async () => {
    const instanceName = buildEvolutionInstanceName("org_alpha_001");
    state.failNextInsert = true;
    state.failReconcileAfterInsert = true;

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          instance: { instanceName, instanceId: "uuid-pg-down-1" },
          hash: "tok-pg-down",
        }),
        { status: 201 }
      )
    );

    await expect(createEvolutionInstanceForOrg("org_alpha_001")).rejects.toMatchObject({
      status: 503,
      code: "persistence_uncertain",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("si otro proceso registró otra instancia concurrentemente, devuelve 409 already_exists sin borrar la ganadora", async () => {
    const instanceName = buildEvolutionInstanceName("org_alpha_001");

    fetchMock.mockImplementationOnce(async () => {
      await insertEvolutionCredentials({
        organizationId: "org_alpha_001",
        instanceName,
        instanceId: "uuid-winner-other",
        token: "tok-winner",
        webhookSecret: "sec-winner",
        status: "connecting",
      });
      return new Response(
        JSON.stringify({
          instance: { instanceName, instanceId: "uuid-loser-1" },
          hash: "tok-loser",
        }),
        { status: 201 }
      );
    });

    await expect(createEvolutionInstanceForOrg("org_alpha_001")).rejects.toMatchObject({
      status: 409,
      code: "already_exists",
    });
    expect(state.evoRows.get("org_alpha_001")?.instanceId).toBe("uuid-winner-other");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("fetchInstanceByName distingue ausencia confirmada (404 / []) vs respuesta incompleta ({}) o error HTTP/red", async () => {
    const instanceName = buildEvolutionInstanceName("org_alpha_001");

    // 1. Ausencia confirmada con 404 y [] permite limpieza local idempotente sin DELETE remoto
    await insertEvolutionCredentials({
      organizationId: "org_alpha_001",
      instanceName,
      instanceId: "uuid-gone-1",
      token: "tok-1",
      webhookSecret: "sec-1",
      status: "connected",
    });
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 404 }));
    await expect(deleteEvolutionInstanceForOrg("org_alpha_001")).resolves.toEqual({
      ok: true,
      existed: true,
      remoteDeleted: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(state.evoRows.size).toBe(0);

    // 2. Ausencia confirmada en logout marca reconnect_required y falla con 404
    await insertEvolutionCredentials({
      organizationId: "org_alpha_001",
      instanceName,
      instanceId: "uuid-gone-2",
      token: "tok-2",
      webhookSecret: "sec-2",
      status: "connected",
    });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }));
    await expect(logoutEvolutionInstanceForOrg("org_alpha_001")).rejects.toMatchObject({
      status: 404,
      code: "not_connected",
    });
    expect(state.evoRows.get("org_alpha_001")?.status).toBe("reconnect_required");

    // 3. Respuesta incompleta/malformada (200 {}) falla cerrado (503) y conserva registro local
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }));
    await expect(deleteEvolutionInstanceForOrg("org_alpha_001")).rejects.toMatchObject({
      status: 503,
      code: "evolution_unavailable",
    });
    expect(state.evoRows.get("org_alpha_001")?.instanceId).toBe("uuid-gone-2");

    // 4. Error de red en fetchInstances falla cerrado (503) sin logout ni delete ni limpieza local
    fetchMock.mockRejectedValueOnce(new TypeError("network failure"));
    await expect(deleteEvolutionInstanceForOrg("org_alpha_001")).rejects.toMatchObject({
      status: 503,
      code: "evolution_unavailable",
    });
    expect(state.evoRows.get("org_alpha_001")?.instanceId).toBe("uuid-gone-2");
  });

  it("exige instanceId local y remoto válidos y no permite desactivar verifyRemote desde el navegador", async () => {
    const instanceName = buildEvolutionInstanceName("org_alpha_001");

    // 1. instanceId local faltante -> 409 remote_identity_unverified sin llamadas ni borrado local
    await insertEvolutionCredentials({
      organizationId: "org_alpha_001",
      instanceName,
      instanceId: null,
      token: "tok-missing-local",
      webhookSecret: "sec-missing-local",
      status: "connected",
    });
    await expect(logoutEvolutionInstanceForOrg("org_alpha_001")).rejects.toMatchObject({
      status: 409,
      code: "remote_identity_unverified",
    });
    await expect(deleteEvolutionInstanceForOrg("org_alpha_001")).rejects.toMatchObject({
      status: 409,
      code: "remote_identity_unverified",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.evoRows.get("org_alpha_001")).toBeDefined();

    // 2. instanceId remoto faltante en fetchInstances -> 503 remote_identity_unverified sin logout ni delete
    state.evoRows.clear();
    await insertEvolutionCredentials({
      organizationId: "org_alpha_001",
      instanceName,
      instanceId: "uuid-local-strict",
      token: "tok-strict",
      webhookSecret: "sec-strict",
      status: "connected",
    });
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify([{ name: instanceName }]), { status: 200 })
    );
    await expect(deleteEvolutionInstanceForOrg("org_alpha_001")).rejects.toMatchObject({
      status: 503,
      code: "remote_identity_unverified",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(state.evoRows.get("org_alpha_001")).toBeDefined();

    // 3. Parámetro verifyRemote=false en ruta HTTP no desactiva verificación obligatoria
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify([{ id: "uuid-otro-tenant", name: instanceName }]),
        { status: 200 }
      )
    );
    const bypassAttempt = await deleteInstanceRoute(
      new Request(
        "https://crm.test/api/settings/evolution/instance?verifyRemote=false",
        { method: "DELETE" }
      )
    );
    expect(bypassAttempt.status).toBe(409);
    expect(await bypassAttempt.json()).toMatchObject({
      error: { code: "instance_ownership_mismatch" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(state.evoRows.get("org_alpha_001")).toBeDefined();
  });

  it("no borra fila local si falla logout remoto, falla delete remoto o hay timeout en delete", async () => {
    const instanceName = buildEvolutionInstanceName("org_alpha_001");
    await insertEvolutionCredentials({
      organizationId: "org_alpha_001",
      instanceName,
      instanceId: "uuid-del-fail",
      token: "tok-del-fail",
      webhookSecret: "sec-del-fail",
      status: "connected",
    });

    // 1. Fallo en logout impide delete remoto y conserva fila local intacta
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify([{ id: "uuid-del-fail", name: instanceName }]), { status: 200 })
      )
      .mockResolvedValueOnce(new Response("err", { status: 500 }));
    await expect(deleteEvolutionInstanceForOrg("org_alpha_001")).rejects.toMatchObject({
      status: 503,
      code: "evolution_unavailable",
    });
    expect(state.evoRows.get("org_alpha_001")?.status).toBe("connected");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 2. deleteRemote=false también exige logout exitoso antes de limpiar fila local
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify([{ id: "uuid-del-fail", name: instanceName }]), { status: 200 })
      )
      .mockResolvedValueOnce(new Response("err", { status: 502 }));
    await expect(
      deleteEvolutionInstanceForOrg("org_alpha_001", { deleteRemote: false })
    ).rejects.toMatchObject({
      status: 503,
      code: "evolution_unavailable",
    });
    expect(state.evoRows.get("org_alpha_001")).toBeDefined();

    // 3. Fallo/timeout en deleteInstance tras logout exitoso marca disconnected pero NO borra fila local
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify([{ id: "uuid-del-fail", name: instanceName }]), { status: 200 })
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "SUCCESS" }), { status: 200 }))
      .mockRejectedValueOnce(new DOMException("Aborted", "AbortError"));
    await expect(deleteEvolutionInstanceForOrg("org_alpha_001")).rejects.toMatchObject({
      status: 503,
      code: "evolution_unavailable",
    });
    expect(state.evoRows.get("org_alpha_001")?.status).toBe("disconnected");
  });

  it("serializa create y delete concurrentes usando lock transaccional (advisory lock + FOR UPDATE) sin HTTP dentro de tx", async () => {
    const instanceName = buildEvolutionInstanceName("org_alpha_001");
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/instance/create")) {
        await new Promise((r) => setTimeout(r, 15));
        return new Response(
          JSON.stringify({
            instance: { instanceName, instanceId: "uuid-conc-del" },
            hash: "tok-conc-del",
          }),
          { status: 201 }
        );
      }
      if (url.includes("/instance/fetchInstances")) {
        return new Response(
          JSON.stringify([{ id: "uuid-conc-del", name: instanceName }]),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ status: "SUCCESS" }), { status: 200 });
    });

    const [created, deleted] = await Promise.all([
      createEvolutionInstanceForOrg("org_alpha_001"),
      deleteEvolutionInstanceForOrg("org_alpha_001"),
    ]);

    expect(created.instanceName).toBe(instanceName);
    expect(deleted).toEqual({ ok: true, existed: true, remoteDeleted: true });
    expect(state.evoRows.size).toBe(0);
    expect(state.advisoryLockExecCount).toBeGreaterThanOrEqual(2);
    expect(state.forUpdateCount).toBeGreaterThanOrEqual(2);
    expect(state.txDepthDuringFetch.every((depth) => depth === 0)).toBe(true);
  });

  it("jamás expone secretos ni Global API Key en errores de persistencia o propiedad", async () => {
    const errorResponses: string[] = [];
    const instanceName = buildEvolutionInstanceName("org_alpha_001");
    state.failNextTxCommit = true;
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          instance: { instanceName, instanceId: "uuid-sec-1" },
          hash: "inst-secret-token-xyz",
        }),
        { status: 201 }
      )
    );
    try {
      await createEvolutionInstanceForOrg("org_alpha_001");
    } catch (err) {
      errorResponses.push(String((err as Error).message));
    }

    await insertEvolutionCredentials({
      organizationId: "org_alpha_001",
      instanceName,
      instanceId: null,
      token: "inst-secret-token-xyz",
      webhookSecret: "webhook-secret-xyz",
      status: "connected",
    });
    try {
      await deleteEvolutionInstanceForOrg("org_alpha_001");
    } catch (err) {
      errorResponses.push(String((err as Error).message));
    }

    const joined = errorResponses.join(" ");
    expect(joined).not.toContain("evo-global-secret-key-999");
    expect(joined).not.toContain("inst-secret-token-xyz");
    expect(joined).not.toContain("webhook-secret-xyz");
  });
});
