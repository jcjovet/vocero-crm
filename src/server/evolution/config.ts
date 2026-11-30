import { parseEvolutionFlag } from "./flag";

/**
 * 076 — Configuración centralizada del servidor Evolution API v2.
 *
 * Lee las variables de entorno del servidor (jamás parámetros del navegador) y
 * valida que la bandera `EVOLUTION=on`, `EVOLUTION_API_URL` (http/https sin
 * credenciales ni query/hash) y `EVOLUTION_API_KEY` estén completas antes de
 * habilitar las rutas o emitir solicitudes remotas.
 */

export type EvolutionConfigProblem =
  | "disabled"
  | "missing_url"
  | "invalid_url"
  | "missing_api_key";

export type EvolutionConfig =
  | {
      active: true;
      baseUrl: string;
      host: string;
      apiKey: string;
      webhookToken: string | null;
    }
  | {
      active: false;
      reason: EvolutionConfigProblem;
    };

type EnvSource = Record<string, string | undefined>;

export function leerConfigEvolution(env: EnvSource = process.env): EvolutionConfig {
  if (!parseEvolutionFlag(env.EVOLUTION)) {
    return { active: false, reason: "disabled" };
  }

  const rawUrl = env.EVOLUTION_API_URL?.trim();
  if (!rawUrl) {
    return { active: false, reason: "missing_url" };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return { active: false, reason: "invalid_url" };
  }

  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return { active: false, reason: "invalid_url" };
  }
  if (parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) {
    return { active: false, reason: "invalid_url" };
  }

  const apiKey = env.EVOLUTION_API_KEY?.trim();
  if (!apiKey) {
    return { active: false, reason: "missing_api_key" };
  }

  const cleanPath = parsedUrl.pathname.replace(/\/+$/, "");
  const webhookToken = env.EVOLUTION_WEBHOOK_TOKEN?.trim() || null;

  return {
    active: true,
    baseUrl: `${parsedUrl.origin}${cleanPath}`,
    host: parsedUrl.host,
    apiKey,
    webhookToken,
  };
}

export function isEvolutionConfigured(env: EnvSource = process.env): boolean {
  return leerConfigEvolution(env).active;
}
