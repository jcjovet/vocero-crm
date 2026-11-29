import { afterEach, describe, expect, it, vi } from "vitest";
import { parseEnv } from "node:util";
import { readFileSync } from "node:fs";
import path from "node:path";

vi.mock("@/lib/db", () => ({ getDb: vi.fn(), schema: {}, PG_CONNECTION_OPTIONS: {} }));
vi.mock("@/lib/db/tenant", () => ({ scoped: vi.fn() }));

import {
  evolutionDisabledResponse,
  evolutionEnabled,
  parseEvolutionFlag,
} from "@/server/evolution/flag";
import { safeParseEnv } from "@/lib/env";
import { newId } from "@/lib/db/ids";
import { evaluateEnv, formatResult } from "@/server/doctor/checks";

/**
 * 076 — Bandera de activación, variables de entorno y secretos de Evolution API.
 *
 * Garantiza que:
 * - Por defecto Evolution está apagado y `evolutionDisabledResponse()` devuelve 404.
 * - Solo `"on"` (tras trim y lowercase) enciende la bandera; `true`, `1`, `yes`, `si` no.
 * - Las variables opcionales de Evolution validan bien y los secretos jamás se imprimen.
 */

const RAIZ = path.resolve(import.meta.dirname, "..", "..");
const ENV_ORIGINAL = { ...process.env };

const ENV_BASE = {
  APP_BASE_URL: "https://localhost",
  DATABASE_URL: "postgresql://postgres:pw-secreta-xyz@postgres:5432/vocero",
  BETTER_AUTH_SECRET: "secreto-de-sesiones-" + "s".repeat(24),
  ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  META_WEBHOOK_VERIFY_TOKEN: "token-verificacion-" + "t".repeat(45),
};

afterEach(() => {
  process.env = { ...ENV_ORIGINAL };
});

describe("parseEvolutionFlag", () => {
  it("apagado por defecto cuando no existe o está vacío", () => {
    expect(parseEvolutionFlag(undefined)).toBe(false);
    expect(parseEvolutionFlag("")).toBe(false);
    expect(parseEvolutionFlag("   ")).toBe(false);
  });

  it("acepta exclusivamente `on` tras trim() y toLowerCase()", () => {
    expect(parseEvolutionFlag("on")).toBe(true);
    expect(parseEvolutionFlag("ON")).toBe(true);
    expect(parseEvolutionFlag("On")).toBe(true);
    expect(parseEvolutionFlag("  on  ")).toBe(true);
    expect(parseEvolutionFlag("\tON\n")).toBe(true);
  });

  it("rechaza `true`, `1`, `yes`, `si` y cualquier otro valor", () => {
    expect(parseEvolutionFlag("true")).toBe(false);
    expect(parseEvolutionFlag("TRUE")).toBe(false);
    expect(parseEvolutionFlag("1")).toBe(false);
    expect(parseEvolutionFlag("yes")).toBe(false);
    expect(parseEvolutionFlag("si")).toBe(false);
    expect(parseEvolutionFlag("sí")).toBe(false);
    expect(parseEvolutionFlag("off")).toBe(false);
    expect(parseEvolutionFlag("false")).toBe(false);
    expect(parseEvolutionFlag("0")).toBe(false);
    expect(parseEvolutionFlag("onn")).toBe(false);
  });
});

describe("evolutionEnabled y evolutionDisabledResponse", () => {
  it("lee process.env.EVOLUTION y devuelve false por defecto", () => {
    delete process.env.EVOLUTION;
    expect(evolutionEnabled()).toBe(false);

    process.env.EVOLUTION = "true";
    expect(evolutionEnabled()).toBe(false);

    process.env.EVOLUTION = "  ON ";
    expect(evolutionEnabled()).toBe(true);
  });

  it("evolutionDisabledResponse devuelve 404 sin cuerpo", async () => {
    const res = evolutionDisabledResponse();
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("");
  });
});

describe("variables de entorno opcionales de Evolution y SECRET_KEYS", () => {
  it("son opcionales: sin ellas el entorno base valida sin errores", () => {
    const parsed = safeParseEnv(ENV_BASE);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.EVOLUTION).toBeUndefined();
      expect(parsed.data.EVOLUTION_API_URL).toBeUndefined();
      expect(parsed.data.EVOLUTION_API_KEY).toBeUndefined();
      expect(parsed.data.EVOLUTION_WEBHOOK_TOKEN).toBeUndefined();
    }
  });

  it("acepta configuración completa y trata strings vacíos como ausentes", () => {
    const parsed = safeParseEnv({
      ...ENV_BASE,
      EVOLUTION: "on",
      EVOLUTION_API_URL: "https://evo.ejemplo.test",
      EVOLUTION_API_KEY: "evo-global-key-secreta",
      EVOLUTION_WEBHOOK_TOKEN: "evo-webhook-token-dedicado",
    });
    expect(parsed.success).toBe(true);

    const emptyUrl = safeParseEnv({ ...ENV_BASE, EVOLUTION_API_URL: "" });
    expect(emptyUrl.success).toBe(true);
  });

  it("rechaza EVOLUTION_API_URL mal formada", () => {
    const parsed = safeParseEnv({ ...ENV_BASE, EVOLUTION_API_URL: "no-es-url" });
    expect(parsed.success).toBe(false);
  });

  it("oculta EVOLUTION_API_KEY y EVOLUTION_WEBHOOK_TOKEN en el reporte de doctor", () => {
    const apiKey = "evo-secret-key-987654";
    const webhookToken = "evo-webhook-secret-123456";
    const { results } = evaluateEnv({
      ...ENV_BASE,
      EVOLUTION_API_KEY: apiKey,
      EVOLUTION_WEBHOOK_TOKEN: webhookToken,
    });
    const text = results.map(formatResult).join("\n");
    expect(text).not.toContain(apiKey);
    expect(text).not.toContain(webhookToken);
  });

  it(".env.example documenta las 4 variables comentadas sin secretos reales", () => {
    const ejemplo = readFileSync(path.join(RAIZ, ".env.example"), "utf8");
    expect(ejemplo).toContain("# EVOLUTION=on");
    expect(ejemplo).toContain("# EVOLUTION_API_URL=");
    expect(ejemplo).toContain("# EVOLUTION_API_KEY=");
    expect(ejemplo).toContain("# EVOLUTION_WEBHOOK_TOKEN=");
    // Comentadas: parseEnv no debe activarlas por defecto.
    const parsed = parseEnv(ejemplo);
    expect(parsed.EVOLUTION).toBeUndefined();
    expect(parsed.EVOLUTION_API_URL).toBeUndefined();
    expect(parsed.EVOLUTION_API_KEY).toBeUndefined();
    expect(parsed.EVOLUTION_WEBHOOK_TOKEN).toBeUndefined();
  });

  it("newId genera identificadores con prefijo ecred_ para evolution_credentials", () => {
    expect(newId("evolutionCredentials")).toMatch(/^ecred_[0-9a-z]{20}$/);
  });
});
