import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 076 — Pruebas unitarias de exclusividad bidireccional Meta ↔ Evolution.
 *
 * Verifica:
 * - Meta activo bloquea Evolution (servicio y POST /api/settings/evolution/instance).
 * - Evolution activo bloquea Meta (saveCredentials, PUT /api/settings/whatsapp y alta embebida).
 * - Solicitudes concurrentes de ambos proveedores usando un lock transaccional compartido.
 * - Comportamiento con EVOLUTION=off (normal sin filas Evolution; bloqueado si existen credenciales Evolution).
 * - Protección de secretos ante excepciones inesperadas.
 */

type MetaRow = {
  id: string;
  organizationId: string;
  wabaId: string;
  messagingAccountId: string | null;
  phoneNumberId: string;
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  tokenCipher: string;
  tokenIv: string;
  tokenTag: string;
  status: string;
};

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
    organizationId: "org_excl_001",
    role: "owner" as string,
  },
  metaRows: new Map<string, MetaRow>(),
  evoRows: new Map<string, EvoRow>(),
  txTail: Promise.resolve(),
  pauseAfterLockMs: 0,
  advisoryLockExecCount: 0,
  omitTxInGetDb: false,
  omitEvolutionSchema: false,
}));

const dbMock = vi.hoisted(() => {
  function extractOrgId(cond: unknown): string {
    const str = JSON.stringify(cond);
    const m = str.match(/org_[a-zA-Z0-9_]+/);
    return m?.[0] ?? state.session.organizationId;
  }

  function makeExecutor(
    metaMap: Map<string, MetaRow>,
    evoMap: Map<string, EvoRow>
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
              for: async () => {
                // Simula la serialización real del bloqueo FOR UPDATE sobre organization
                // en Postgres cuando la lectura se usa dentro de db.transaction.
                return [{ id: extractOrgId(cond) }];
              },
              limit: async () => {
                const orgId = extractOrgId(cond);
                if (table.__name === "organization") {
                  return [{ id: orgId }];
                }
                if (table.__name === "meta_credentials") {
                  const row = metaMap.get(orgId);
                  return row ? [row] : [];
                }
                if (table.__name === "evolution_credentials") {
                  const row = evoMap.get(orgId);
                  return row ? [row] : [];
                }
                return [];
              },
            };
            // Compatibilidad con `.for("update").limit(1)`
            const forFn = () => ({
              limit: async () => {
                if (state.pauseAfterLockMs > 0) {
                  await new Promise((r) => setTimeout(r, state.pauseAfterLockMs));
                }
                return [{ id: extractOrgId(cond) }];
              },
            });
            return { ...chain, for: forFn };
          },
        }),
      }),
      insert: (table: { __name?: string }) => ({
        values: (val: Record<string, unknown>) => {
          const runInsert = async () => {
            const orgId = val.organizationId as string;
            if (table.__name === "evolution_credentials") {
              if (evoMap.has(orgId)) {
                throw Object.assign(new Error("duplicate"), { code: "23505" });
              }
              evoMap.set(orgId, val as unknown as EvoRow);
            }
            if (table.__name === "meta_credentials") {
              metaMap.set(orgId, val as unknown as MetaRow);
            }
          };
          const promise = runInsert();
          return Object.assign(promise, {
            onConflictDoUpdate: async () => {
              await promise;
            },
          });
        },
      }),
      update: () => ({ set: () => ({ where: async () => {} }) }),
      delete: () => ({ where: async () => {} }),
    };
  }

  return {
    getDb: () => {
      const base = makeExecutor(state.metaRows, state.evoRows);
      if (state.omitTxInGetDb) {
        return base;
      }
      return {
        ...base,
        transaction: async <T>(
          fn: (tx: ReturnType<typeof makeExecutor>) => Promise<T>
        ): Promise<T> => {
          // Serializa transacciones para simular el bloqueo FOR UPDATE sobre organization.
          const prev = state.txTail;
          let release!: () => void;
          state.txTail = new Promise<void>((r) => {
            release = r;
          });
          await prev;
          const metaSnap = new Map(state.metaRows);
          const evoSnap = new Map(state.evoRows);
          try {
            const result = await fn(makeExecutor(metaSnap, evoSnap));
            state.metaRows.clear();
            for (const [k, v] of metaSnap) state.metaRows.set(k, v);
            state.evoRows.clear();
            for (const [k, v] of evoSnap) state.evoRows.set(k, v);
            return result;
          } finally {
            release();
          }
        },
      };
    },
  };
});

const metaConnectMocks = vi.hoisted(() => ({
  testConnection: vi.fn(),
  registerWebhookForNumber: vi.fn(),
  descubrirCuentaDeMensajes: vi.fn(),
  unregisterWebhookForNumber: vi.fn(),
  unregisterWebhookForMessagingAccount: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  getDb: dbMock.getDb,
  schema: {
    organization: { __name: "organization", id: "organization.id" },
    metaCredentials: {
      __name: "meta_credentials",
      id: "meta_credentials.id",
      organizationId: "meta_credentials.organization_id",
    },
    get evolutionCredentials() {
      if (state.omitEvolutionSchema) return undefined;
      return {
        __name: "evolution_credentials",
        id: "evolution_credentials.id",
        organizationId: "evolution_credentials.organization_id",
      };
    },
  },
}));

vi.mock("@/lib/db/tenant", () => ({
  scoped: (_col: unknown, organizationId: string) => ({ scopedOrg: organizationId }),
}));

vi.mock("@/lib/auth/session", () => ({
  UnauthorizedError: class UnauthorizedError extends Error {},
  requireSession: async () => state.session,
}));

vi.mock("@/server/whatsapp/connect", () => metaConnectMocks);

import {
  ensureNoEvolutionCredentials,
  saveCredentials,
} from "@/server/whatsapp/credentials";
import { PUT as putWhatsappSettings } from "@/app/api/settings/whatsapp/route";
import { POST as postWhatsappEmbedded } from "@/app/api/settings/whatsapp/embedded/route";
import { POST as postEvolutionInstance } from "@/app/api/settings/evolution/instance/route";
import { completarAltaEmbebida } from "@/server/whatsapp/embedded";
import {
  buildEvolutionInstanceName,
  createEvolutionInstanceForOrg,
} from "@/server/evolution/instances";
import { insertEvolutionCredentials } from "@/server/evolution/credentials";

const ENV_ORIGINAL = { ...process.env };
const fetchMock = vi.fn<typeof fetch>();

beforeAll(() => {
  process.env.APP_BASE_URL = "https://crm.ejemplo.test";
  process.env.DATABASE_URL = "postgresql://t:t@localhost:5432/t";
  process.env.BETTER_AUTH_SECRET = "secret-de-test-suficiente-123";
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 17).toString("base64");
  process.env.META_WEBHOOK_VERIFY_TOKEN = "verify-meta-token-123";
  process.env.META_APP_ID = "1234567890";
  process.env.META_EMBEDDED_CONFIG_ID = "9876543210";
  process.env.META_APP_SECRET = "meta-app-secret-no-exponer";
});

beforeEach(() => {
  process.env.EVOLUTION = "on";
  process.env.EVOLUTION_API_URL = "https://evo.ejemplo.test";
  process.env.EVOLUTION_API_KEY = "evo-global-secret-key-no-exponer";
  process.env.EVOLUTION_WEBHOOK_TOKEN = "evo-route-test-exclusivity";
  state.metaRows.clear();
  state.evoRows.clear();
  state.pauseAfterLockMs = 0;
  state.advisoryLockExecCount = 0;
  state.omitTxInGetDb = false;
  state.omitEvolutionSchema = false;
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);

  metaConnectMocks.testConnection.mockReset().mockResolvedValue({
    ok: true,
    displayPhoneNumber: "+52 55 1111 2222",
    verifiedName: "Negocio Meta",
  });
  metaConnectMocks.registerWebhookForNumber.mockReset().mockResolvedValue({ ok: true });
  metaConnectMocks.descubrirCuentaDeMensajes.mockReset().mockResolvedValue(null);
});

afterEach(() => {
  process.env = { ...ENV_ORIGINAL };
  process.env.APP_BASE_URL = "https://crm.ejemplo.test";
  process.env.DATABASE_URL = "postgresql://t:t@localhost:5432/t";
  process.env.BETTER_AUTH_SECRET = "secret-de-test-suficiente-123";
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 17).toString("base64");
  process.env.META_WEBHOOK_VERIFY_TOKEN = "verify-meta-token-123";
  process.env.META_APP_ID = "1234567890";
  process.env.META_EMBEDDED_CONFIG_ID = "9876543210";
  process.env.META_APP_SECRET = "meta-app-secret-no-exponer";
  vi.unstubAllGlobals();
});

describe("exclusividad bidireccional Meta ↔ Evolution", () => {
  it("Meta activo bloquea Evolution en ruta HTTP (409 provider_already_connected) sin llamar a Evolution", async () => {
    await saveCredentials({
      organizationId: "org_excl_001",
      wabaId: "waba_1",
      phoneNumberId: "pn_1",
      token: "EAAG-meta-token-secreto",
    });

    const res = await postEvolutionInstance(
      new Request("https://crm.test/api/settings/evolution/instance", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      })
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: { code: "provider_already_connected" },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("Evolution activo bloquea alta manual de Meta (PUT /api/settings/whatsapp → 409) sin llamar a Meta", async () => {
    await insertEvolutionCredentials({
      organizationId: "org_excl_001",
      instanceName: buildEvolutionInstanceName("org_excl_001"),
      token: "evo-inst-tok",
      webhookSecret: "evo-wh-sec",
      status: "connecting",
    });

    const res = await putWhatsappSettings(
      new Request("https://crm.test/api/settings/whatsapp", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          wabaId: "waba_1",
          phoneNumberId: "pn_1",
          token: "EAAG-meta-token-secreto",
        }),
      })
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: { code: "provider_already_connected" },
    });
    expect(metaConnectMocks.testConnection).not.toHaveBeenCalled();
    expect(state.metaRows.size).toBe(0);
  });

  it("Evolution activo bloquea alta embebida de Meta (409 provider_already_connected) sin canjear código", async () => {
    await insertEvolutionCredentials({
      organizationId: "org_excl_001",
      instanceName: buildEvolutionInstanceName("org_excl_001"),
      token: "evo-inst-tok",
      webhookSecret: "evo-wh-sec",
      status: "connected",
    });

    await expect(
      completarAltaEmbebida({
        organizationId: "org_excl_001",
        code: "oauth-code-123",
        wabaId: "waba_1",
        phoneNumberId: "pn_1",
        pin: null,
      })
    ).rejects.toMatchObject({
      status: 409,
      code: "provider_already_connected",
    });

    const embeddedRes = await postWhatsappEmbedded(
      new Request("https://crm.ejemplo.test/api/settings/whatsapp/embedded", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://crm.ejemplo.test",
        },
        body: JSON.stringify({
          code: "oauth-code-123",
          wabaId: "123456",
          phoneNumberId: "654321",
          pin: null,
        }),
      })
    );
    expect(embeddedRes.status).toBe(409);
    expect(await embeddedRes.json()).toMatchObject({
      error: { code: "provider_already_connected" },
    });
    expect(state.metaRows.size).toBe(0);
  });

  it("con EVOLUTION=off sin credenciales Evolution, Meta funciona normalmente", async () => {
    process.env.EVOLUTION = "off";

    const evoRes = await postEvolutionInstance(
      new Request("https://crm.test/api/settings/evolution/instance", { method: "POST" })
    );
    expect(evoRes.status).toBe(404);

    const metaRes = await putWhatsappSettings(
      new Request("https://crm.test/api/settings/whatsapp", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          wabaId: "waba_1",
          phoneNumberId: "pn_1",
          token: "EAAG-meta-token-secreto",
        }),
      })
    );
    expect(metaRes.status).toBe(200);
    expect(state.metaRows.has("org_excl_001")).toBe(true);
  });

  it("con EVOLUTION=off pero con fila previa en evolution_credentials, Meta sigue bloqueado (409)", async () => {
    await insertEvolutionCredentials({
      organizationId: "org_excl_001",
      instanceName: buildEvolutionInstanceName("org_excl_001"),
      token: "evo-inst-tok",
      webhookSecret: "evo-wh-sec",
      status: "connected",
    });
    process.env.EVOLUTION = "off";

    const metaRes = await putWhatsappSettings(
      new Request("https://crm.test/api/settings/whatsapp", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          wabaId: "waba_1",
          phoneNumberId: "pn_1",
          token: "EAAG-meta-token-secreto",
        }),
      })
    );
    expect(metaRes.status).toBe(409);
    expect(await metaRes.json()).toMatchObject({
      error: { code: "provider_already_connected" },
    });
    expect(state.metaRows.size).toBe(0);

    await expect(
      saveCredentials({
        organizationId: "org_excl_001",
        wabaId: "waba_1",
        phoneNumberId: "pn_1",
        token: "EAAG-meta-token-secreto",
      })
    ).rejects.toMatchObject({
      status: 409,
      code: "provider_already_connected",
    });
  });

  it("solicitudes concurrentes Meta vs Evolution: solo una persiste y Evolution revierte si Meta ganó la carrera", async () => {
    const expectedName = buildEvolutionInstanceName("org_excl_001");
    let deletedRemote = false;

    fetchMock.mockImplementation(async (url, init) => {
      const target = String(url);
      if (target.endsWith("/instance/create")) {
        // Mientras Evolution llama remoto, Meta persiste primero antes de que
        // Evolution entre en su transacción FOR UPDATE.
        await saveCredentials({
          organizationId: "org_excl_001",
          wabaId: "waba_race",
          phoneNumberId: "pn_race",
          token: "EAAG-meta-race-token",
        });
        return new Response(
          JSON.stringify({
            instance: { instanceName: expectedName, instanceId: "uuid-race" },
            hash: "evo-race-tok",
          }),
          { status: 201 }
        );
      }
      if (target.includes("/instance/fetchInstances")) {
        return new Response(
          JSON.stringify([{ id: "uuid-race", name: expectedName }]),
          { status: 200 }
        );
      }
      if (target.includes("/instance/delete/") && init?.method === "DELETE") {
        deletedRemote = true;
        return new Response(
          JSON.stringify({ status: "SUCCESS", error: false }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 404 });
    });

    await expect(createEvolutionInstanceForOrg("org_excl_001")).rejects.toMatchObject({
      status: 409,
      code: "provider_already_connected",
    });

    expect(state.metaRows.size).toBe(1);
    expect(state.evoRows.size).toBe(0);
    expect(deletedRemote).toBe(true);
    expect(state.advisoryLockExecCount).toBeGreaterThanOrEqual(2);
  });

  it("carrera inversa: si Evolution persiste primero bajo FOR UPDATE, Meta falla con 409 sin sobrescribir", async () => {
    const expectedName = buildEvolutionInstanceName("org_excl_001");
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          instance: { instanceName: expectedName, instanceId: "uuid-evo-win" },
          hash: "evo-win-tok",
        }),
        { status: 201 }
      )
    );

    state.pauseAfterLockMs = 15;
    const [evoOutcome, metaOutcome] = await Promise.allSettled([
      createEvolutionInstanceForOrg("org_excl_001"),
      // Meta intenta guardar mientras Evolution está en curso
      (async () => {
        await new Promise((r) => setTimeout(r, 5));
        return saveCredentials({
          organizationId: "org_excl_001",
          wabaId: "waba_late",
          phoneNumberId: "pn_late",
          token: "EAAG-meta-late-token",
        });
      })(),
    ]);

    expect(evoOutcome.status).toBe("fulfilled");
    expect(metaOutcome.status).toBe("rejected");
    if (metaOutcome.status === "rejected") {
      expect(metaOutcome.reason).toMatchObject({
        status: 409,
        code: "provider_already_connected",
      });
    }
    expect(state.evoRows.size).toBe(1);
    expect(state.metaRows.size).toBe(0);
  });

  it("falla cerrado sin fallback si getDb no soporta transacciones en saveCredentials", async () => {
    state.omitTxInGetDb = true;
    await expect(
      saveCredentials({
        organizationId: "org_excl_001",
        wabaId: "waba_no_tx",
        phoneNumberId: "pn_no_tx",
        token: "EAAG-meta-no-tx-token",
      })
    ).rejects.toThrow();
    expect(state.metaRows.size).toBe(0);
  });

  it("falla cerrado sin fallback si falta schema.evolutionCredentials en ensureNoEvolutionCredentials o saveCredentials", async () => {
    state.omitEvolutionSchema = true;
    await expect(ensureNoEvolutionCredentials("org_excl_001")).rejects.toThrow();
    await expect(
      saveCredentials({
        organizationId: "org_excl_001",
        wabaId: "waba_no_schema",
        phoneNumberId: "pn_no_schema",
        token: "EAAG-meta-no-schema-token",
      })
    ).rejects.toThrow();
    expect(state.metaRows.size).toBe(0);
  });

  it("no filtra secretos en mensajes de error ante excepciones inesperadas", async () => {
    fetchMock.mockRejectedValueOnce(
      new Error(`fallo con header ${process.env.EVOLUTION_API_KEY} y ${process.env.ENCRYPTION_KEY}`)
    );
    const res = await postEvolutionInstance(
      new Request("https://crm.test/api/settings/evolution/instance", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      })
    );
    expect(res.status).toBe(503);
    const bodyText = await res.text();
    expect(bodyText).not.toContain(process.env.EVOLUTION_API_KEY!);
    expect(bodyText).not.toContain(process.env.ENCRYPTION_KEY!);
  });
});
