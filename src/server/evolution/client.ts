import { z } from "zod";
import { leerConfigEvolution } from "./config";

/**
 * 076 — Cliente HTTP para Evolution API v2.3.7 (evoapicloud/evolution-api:v2.3.7)
 * usando `fetch` nativo y TypeScript estricto.
 *
 * Única frontera de salida hacia el servidor Evolution API:
 * - Usa exclusivamente `EVOLUTION_API_URL` y `EVOLUTION_API_KEY` del servidor.
 * - Timeout explícito + cancelación vía `AbortSignal`.
 * - `redirect: "manual"` para impedir que redirecciones reenvíen `apikey`.
 * - Sin reintentos automáticos en operaciones mutables.
 * - Errores tipados y sanitizados (jamás expone encabezados, llaves ni cuerpos).
 */

export const DEFAULT_EVOLUTION_TIMEOUT_MS = 15_000;
export const DEFAULT_EVOLUTION_MAX_RESPONSE_BYTES = 1 * 1024 * 1024;
export const MAX_EVOLUTION_MEDIA_RESPONSE_BYTES_CAP = 140 * 1024 * 1024;

export type EvolutionErrorCode =
  | "not_configured"
  | "timeout"
  | "aborted"
  | "network_error"
  | "redirect_blocked"
  | "response_too_large"
  | "rate_limited"
  | "invalid_json"
  | "invalid_response"
  | "unauthorized"
  | "not_found"
  | "conflict"
  | "http_error";

export class EvolutionApiError extends Error {
  readonly status: number;
  readonly code: EvolutionErrorCode;
  readonly retryable: boolean;

  constructor(
    message: string,
    opts: { status: number; code: EvolutionErrorCode; retryable?: boolean }
  ) {
    super(message);
    this.name = "EvolutionApiError";
    this.status = opts.status;
    this.code = opts.code;
    this.retryable = opts.retryable ?? false;
  }
}

export type EvolutionClientOptions = {
  timeoutMs?: number;
  maxResponseBytes?: number;
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
};

export type EvolutionConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnect_required";

export type EvolutionRawState = "open" | "connecting" | "close" | "closed";

export type EvolutionQrPayload = {
  base64: string | null;
  code: string | null;
  pairingCode: string | null;
  count: number | null;
};

export type CreateInstanceInput = {
  instanceName: string;
  number?: string;
  webhook?: EvolutionWebhookConfig;
};

export type CreateInstanceResult = {
  instanceName: string;
  instanceId: string | null;
  token: string;
  rawStatus: string | null;
  qrcode: EvolutionQrPayload | null;
};

export type ConnectInstanceResult = EvolutionQrPayload & {
  rawState: string | null;
};

export type ConnectionStateResult = {
  instanceName: string | null;
  rawState: string;
  status: EvolutionConnectionStatus;
};

export type RemoteInstanceInfo = {
  instanceName: string;
  instanceId: string | null;
  rawStatus: string | null;
  ownerJid: string | null;
  profileName: string | null;
};

export type EvolutionRemoteContact = {
  remoteJid: string | null;
  name: string | null;
  pushName: string | null;
  verifiedName: string | null;
};

export type EvolutionWebhookConfig = {
  enabled: boolean;
  url: string;
  byEvents: boolean;
  base64: boolean;
  headers: Record<string, string>;
  events: string[];
};

const nonEmptyOrNull = (v: string | null | undefined): string | null => {
  const trimmed = v?.trim();
  return trimmed ? trimmed : null;
};

export const INSTANCE_NAME_RE = /^[a-zA-Z0-9_-]{3,64}$/;

export function assertValidInstanceName(instanceName: string): string {
  if (!INSTANCE_NAME_RE.test(instanceName)) {
    throw new EvolutionApiError(
      "Nombre de instancia Evolution inválido",
      { status: 400, code: "invalid_response", retryable: false }
    );
  }
  return instanceName;
}

const qrBlockSchema = z
  .object({
    base64: z.string().nullish(),
    code: z.string().nullish(),
    pairingCode: z.string().nullish(),
    count: z.number().int().nonnegative().nullish(),
  })
  .passthrough();

const createInstanceResponseSchema = z
  .object({
    instance: z
      .object({
        instanceName: z.string().min(1),
        instanceId: z.string().nullish(),
        integration: z.string().nullish(),
        status: z.string().nullish(),
        token: z.string().nullish(),
      })
      .passthrough(),
    hash: z
      .union([
        z.string().min(1),
        z
          .object({
            apikey: z.string().nullish(),
            token: z.string().nullish(),
          })
          .passthrough(),
      ])
      .nullish(),
    token: z.string().nullish(),
    qrcode: qrBlockSchema.nullish(),
  })
  .passthrough();

const connectInstanceResponseSchema = z
  .object({
    base64: z.string().nullish(),
    code: z.string().nullish(),
    pairingCode: z.string().nullish(),
    count: z.number().int().nonnegative().nullish(),
    state: z.string().nullish(),
    qrcode: qrBlockSchema.nullish(),
    instance: z
      .object({
        instanceName: z.string().nullish(),
        state: z.string().nullish(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

const connectionStateResponseSchema = z
  .object({
    instance: z
      .object({
        instanceName: z.string().nullish(),
        state: z.string().min(1),
      })
      .passthrough()
      .nullish(),
    state: z.string().min(1).nullish(),
  })
  .passthrough()
  .refine((data) => Boolean(nonEmptyOrNull(data.instance?.state ?? data.state)), {
    message: "Falta el estado de conexión",
  });

const webhookSetResponseSchema = z
  .object({
    webhook: z.unknown().optional(),
  })
  .passthrough();

const instanceMutationResponseSchema = z
  .object({
    status: z.string().nullish(),
    error: z.boolean().nullish(),
    response: z
      .object({
        message: z.string().nullish(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

const fetchInstanceItemSchema = z
  .object({
    id: z.string().nullish(),
    instanceId: z.string().nullish(),
    name: z.string().nullish(),
    instanceName: z.string().nullish(),
    connectionStatus: z.string().nullish(),
    status: z.string().nullish(),
    ownerJid: z.string().nullish(),
    profileName: z.string().nullish(),
    instance: z
      .object({
        instanceId: z.string().nullish(),
        instanceName: z.string().nullish(),
        status: z.string().nullish(),
        owner: z.string().nullish(),
        profileName: z.string().nullish(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

const fetchInstancesResponseSchema = z.array(fetchInstanceItemSchema);

function composeSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal
): {
  signal: AbortSignal;
  didTimeout: () => boolean;
  cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    },
  };
}

function mapHttpError(status: number): { code: EvolutionErrorCode; retryable: boolean; message: string } {
  if (status === 401 || status === 403) {
    return {
      code: "unauthorized",
      retryable: false,
      message: "Evolution API rechazó la autenticación del servidor",
    };
  }
  if (status === 404) {
    return {
      code: "not_found",
      retryable: false,
      message: "La instancia no existe en Evolution API",
    };
  }
  if (status === 409) {
    return {
      code: "conflict",
      retryable: false,
      message: "Conflicto de estado o instancia existente en Evolution API",
    };
  }
  if (status === 429) {
    return {
      code: "rate_limited",
      retryable: false,
      message: "Evolution API limitó la tasa de solicitudes (HTTP 429)",
    };
  }
  if (status >= 500) {
    return {
      code: "http_error",
      retryable: true,
      message: `Evolution API no está disponible (HTTP ${status})`,
    };
  }
  return {
    code: "http_error",
    retryable: false,
    message: `Evolution API rechazó la solicitud (HTTP ${status})`,
  };
}

function parseContentLengthHeader(headers: Headers | undefined): number | null {
  const raw = headers?.get("content-length")?.trim();
  if (!raw || !/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

async function readResponseTextBounded(
  res: Response,
  maxBytes: number,
  didTimeout: () => boolean,
  signal: AbortSignal,
  externalSignal?: AbortSignal
): Promise<string> {
  const declaredLength = parseContentLengthHeader(res.headers);
  if (declaredLength !== null && declaredLength > maxBytes) {
    await res.body?.cancel().catch(() => { });
    throw new EvolutionApiError(
      "La respuesta de Evolution API excede el límite de tamaño permitido",
      {
        status: 413,
        code: "response_too_large",
        retryable: false,
      }
    );
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: false });
    const parts: string[] = [];
    let totalBytes = 0;

    let abortListener: (() => void) | null = null;
    const abortRace = new Promise<never>((_, reject) => {
      if (signal.aborted) {
        reject(new Error("aborted"));
        return;
      }
      abortListener = () => reject(new Error("aborted"));
      signal.addEventListener("abort", abortListener, { once: true });
    });

    try {
      while (true) {
        const { done, value } = await Promise.race([reader.read(), abortRace]);
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          parts.length = 0;
          await reader.cancel().catch(() => { });
          throw new EvolutionApiError(
            "La respuesta de Evolution API excede el límite de tamaño permitido",
            {
              status: 413,
              code: "response_too_large",
              retryable: false,
            }
          );
        }
        parts.push(decoder.decode(value, { stream: true }));
      }
      parts.push(decoder.decode());
      const out = parts.join("");
      parts.length = 0;
      return out;
    } catch (err) {
      parts.length = 0;
      await reader.cancel().catch(() => { });
      if (err instanceof EvolutionApiError) throw err;
      if (didTimeout()) {
        throw new EvolutionApiError("Evolution API tardó demasiado en entregar la respuesta", {
          status: 0,
          code: "timeout",
          retryable: true,
        });
      }
      if (externalSignal?.aborted) {
        throw new EvolutionApiError("Solicitud a Evolution API cancelada", {
          status: 0,
          code: "aborted",
          retryable: false,
        });
      }
      throw new EvolutionApiError("La conexión con Evolution API se interrumpió al leer la respuesta", {
        status: 0,
        code: "network_error",
        retryable: true,
      });
    } finally {
      if (abortListener) {
        signal.removeEventListener("abort", abortListener);
      }
    }
  }

  let text: string;
  try {
    text = typeof res.text === "function" ? await res.text() : "";
  } catch {
    if (didTimeout()) {
      throw new EvolutionApiError("Evolution API tardó demasiado en entregar la respuesta", {
        status: 0,
        code: "timeout",
        retryable: true,
      });
    }
    throw new EvolutionApiError("La conexión con Evolution API se interrumpió al leer la respuesta", {
      status: 0,
      code: "network_error",
      retryable: true,
    });
  }
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new EvolutionApiError(
      "La respuesta de Evolution API excede el límite de tamaño permitido",
      {
        status: 413,
        code: "response_too_large",
        retryable: false,
      }
    );
  }
  return text;
}

export async function evolutionRequest<T>(
  path: string,
  opts: EvolutionClientOptions & {
    method: "GET" | "POST" | "PUT" | "DELETE";
    body?: unknown;
    schema: z.ZodType<T>;
  }
): Promise<T> {
  const cfg = leerConfigEvolution(opts.env);
  if (!cfg.active) {
    throw new EvolutionApiError("Evolution API no está configurado", {
      status: 0,
      code: "not_configured",
      retryable: false,
    });
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_EVOLUTION_TIMEOUT_MS;
  const maxResponseBytes = Math.min(
    Math.max(1024, opts.maxResponseBytes ?? DEFAULT_EVOLUTION_MAX_RESPONSE_BYTES),
    MAX_EVOLUTION_MEDIA_RESPONSE_BYTES_CAP
  );
  const { signal, didTimeout, cleanup } = composeSignal(timeoutMs, opts.signal);
  const url = `${cfg.baseUrl}${path}`;

  let res: Response;
  try {
    res = await fetch(url, {
      method: opts.method,
      headers: {
        apikey: cfg.apiKey,
        Accept: "application/json",
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      redirect: "manual",
      signal,
    });
  } catch {
    cleanup();
    if (didTimeout()) {
      throw new EvolutionApiError("Evolution API tardó demasiado en responder", {
        status: 0,
        code: "timeout",
        retryable: true,
      });
    }
    if (opts.signal?.aborted) {
      throw new EvolutionApiError("Solicitud a Evolution API cancelada", {
        status: 0,
        code: "aborted",
        retryable: false,
      });
    }
    throw new EvolutionApiError("No se pudo conectar con Evolution API", {
      status: 0,
      code: "network_error",
      retryable: true,
    });
  }

  try {
    if (!res || typeof res !== "object") {
      throw new EvolutionApiError("Respuesta vacía o inválida de Evolution API", {
        status: 0,
        code: "invalid_response",
        retryable: false,
      });
    }

    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel().catch(() => { });
      throw new EvolutionApiError(
        "Evolution API intentó redirigir la solicitud; redirección bloqueada",
        {
          status: res.status || 302,
          code: "redirect_blocked",
          retryable: false,
        }
      );
    }

    if (!res.ok) {
      // Para respuestas de error pequeñas no almacenamos payloads masivos; leemos acotado para liberar socket.
      await readResponseTextBounded(res, 64 * 1024, didTimeout, signal, opts.signal).catch(() => "");
      const mapped = mapHttpError(res.status);
      throw new EvolutionApiError(mapped.message, {
        status: res.status,
        code: mapped.code,
        retryable: mapped.retryable,
      });
    }

    const text = await readResponseTextBounded(
      res,
      maxResponseBytes,
      didTimeout,
      signal,
      opts.signal
    );

    let json: unknown;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new EvolutionApiError("Respuesta JSON inválida de Evolution API", {
        status: res.status,
        code: "invalid_json",
        retryable: false,
      });
    }

    const parsed = opts.schema.safeParse(json);
    if (!parsed.success) {
      throw new EvolutionApiError(
        "La respuesta de Evolution API no coincide con el contrato esperado",
        {
          status: res.status,
          code: "invalid_response",
          retryable: false,
        }
      );
    }

    return parsed.data;
  } finally {
    cleanup();
  }
}

/**
 * Normaliza estados reportados por Evolution API v2 / Baileys al catálogo de
 * `evolution_credentials.status`.
 */
export function normalizeEvolutionState(
  rawState: string | null | undefined,
  opts?: { statusReason?: number | string | null }
): EvolutionConnectionStatus {
  const normalized = (rawState ?? "").trim().toLowerCase();
  if (normalized === "open" || normalized === "connected") {
    return "connected";
  }
  if (normalized === "connecting") {
    return "connecting";
  }
  const reason = String(opts?.statusReason ?? "").trim().toLowerCase();
  if (reason === "401" || reason === "loggedout" || reason === "logged_out") {
    return "reconnect_required";
  }
  if (normalized === "close" || normalized === "closed" || normalized === "disconnected") {
    return "disconnected";
  }
  return "reconnect_required";
}

function extractInstanceToken(
  data: z.infer<typeof createInstanceResponseSchema>
): string | null {
  if (typeof data.hash === "string" && data.hash.trim()) {
    return data.hash.trim();
  }
  if (data.hash && typeof data.hash === "object") {
    const nested = data.hash.apikey ?? data.hash.token;
    if (typeof nested === "string" && nested.trim()) {
      return nested.trim();
    }
  }
  if (typeof data.token === "string" && data.token.trim()) {
    return data.token.trim();
  }
  if (typeof data.instance.token === "string" && data.instance.token.trim()) {
    return data.instance.token.trim();
  }
  return null;
}

function extractQr(
  block: z.infer<typeof qrBlockSchema> | null | undefined
): EvolutionQrPayload | null {
  if (!block) return null;
  const base64 = nonEmptyOrNull(block.base64);
  const code = nonEmptyOrNull(block.code);
  const pairingCode = nonEmptyOrNull(block.pairingCode);
  const count = block.count ?? null;
  if (!base64 && !code && !pairingCode) return null;
  return { base64, code, pairingCode, count };
}

export async function createInstance(
  input: CreateInstanceInput,
  opts: EvolutionClientOptions = {}
): Promise<CreateInstanceResult> {
  const safeName = assertValidInstanceName(input.instanceName);
  const data = await evolutionRequest("/instance/create", {
    ...opts,
    method: "POST",
    body: {
      instanceName: safeName,
      qrcode: true,
      integration: "WHATSAPP-BAILEYS",
      ...(input.number ? { number: input.number } : {}),
      ...(input.webhook ? { webhook: input.webhook } : {}),
    },
    schema: createInstanceResponseSchema,
  });

  const token = extractInstanceToken(data);
  if (!token) {
    throw new EvolutionApiError(
      "Evolution API no devolvió un token de instancia válido",
      {
        status: 502,
        code: "invalid_response",
        retryable: false,
      }
    );
  }

  return {
    instanceName: data.instance.instanceName.trim(),
    instanceId: nonEmptyOrNull(data.instance.instanceId),
    token,
    rawStatus: nonEmptyOrNull(data.instance.status),
    qrcode: extractQr(data.qrcode),
  };
}

export async function connectInstance(
  instanceName: string,
  opts: EvolutionClientOptions & { number?: string } = {}
): Promise<ConnectInstanceResult> {
  const safeName = assertValidInstanceName(instanceName);
  const query = opts.number ? `?number=${encodeURIComponent(opts.number)}` : "";
  const data = await evolutionRequest(
    `/instance/connect/${encodeURIComponent(safeName)}${query}`,
    {
      ...opts,
      method: "GET",
      schema: connectInstanceResponseSchema,
    }
  );

  const nested = data.qrcode;
  return {
    base64: nonEmptyOrNull(data.base64) ?? nonEmptyOrNull(nested?.base64),
    code: nonEmptyOrNull(data.code) ?? nonEmptyOrNull(nested?.code),
    pairingCode: nonEmptyOrNull(data.pairingCode) ?? nonEmptyOrNull(nested?.pairingCode),
    count: data.count ?? nested?.count ?? null,
    rawState: nonEmptyOrNull(data.instance?.state) ?? nonEmptyOrNull(data.state),
  };
}

export async function getConnectionState(
  instanceName: string,
  opts: EvolutionClientOptions = {}
): Promise<ConnectionStateResult> {
  const safeName = assertValidInstanceName(instanceName);
  const data = await evolutionRequest(
    `/instance/connectionState/${encodeURIComponent(safeName)}`,
    {
      ...opts,
      method: "GET",
      schema: connectionStateResponseSchema,
    }
  );

  const rawState = nonEmptyOrNull(data.instance?.state) ?? nonEmptyOrNull(data.state) ?? "";
  return {
    instanceName: nonEmptyOrNull(data.instance?.instanceName),
    rawState,
    status: normalizeEvolutionState(rawState),
  };
}

/**
 * Configura el webhook de una instancia en Evolution API v2.3.7.
 * Preparado y verificable con mocks en Fase 2; no se activa contra rutas
 * públicas de recepción hasta la Fase 3.
 *
 * Nota v2.3.7: la clave `jwt_key` dentro de `headers` está reservada por
 * Evolution para firma JWT automática; nunca debe usarse para headers literales.
 */
export async function setWebhook(
  instanceName: string,
  webhook: EvolutionWebhookConfig,
  opts: EvolutionClientOptions = {}
): Promise<void> {
  const safeName = assertValidInstanceName(instanceName);
  if (Object.keys(webhook.headers).some((k) => k.toLowerCase() === "jwt_key")) {
    throw new EvolutionApiError(
      "El encabezado reservado jwt_key no puede enviarse como cabecera literal",
      { status: 400, code: "invalid_response", retryable: false }
    );
  }
  await evolutionRequest(`/webhook/set/${encodeURIComponent(safeName)}`, {
    ...opts,
    method: "POST",
    body: { webhook },
    schema: webhookSetResponseSchema,
  });
}

export async function logoutInstance(
  instanceName: string,
  opts: EvolutionClientOptions = {}
): Promise<void> {
  const safeName = assertValidInstanceName(instanceName);
  const data = await evolutionRequest(`/instance/logout/${encodeURIComponent(safeName)}`, {
    ...opts,
    method: "DELETE",
    schema: instanceMutationResponseSchema,
  });
  if (data.error === true) {
    throw new EvolutionApiError("Evolution API reportó un fallo al cerrar sesión", {
      status: 502,
      code: "http_error",
      retryable: false,
    });
  }
}

export async function deleteInstance(
  instanceName: string,
  opts: EvolutionClientOptions = {}
): Promise<void> {
  const safeName = assertValidInstanceName(instanceName);
  const data = await evolutionRequest(`/instance/delete/${encodeURIComponent(safeName)}`, {
    ...opts,
    method: "DELETE",
    schema: instanceMutationResponseSchema,
  });
  if (data.error === true) {
    throw new EvolutionApiError("Evolution API reportó un fallo al eliminar la instancia", {
      status: 502,
      code: "http_error",
      retryable: false,
    });
  }
}

/**
 * Consulta de solo lectura de una instancia en Evolution API v2.3.7 mediante
 * `GET /instance/fetchInstances?instanceName=...`.
 *
 * No lee ni adopta tokens (`AUTHENTICATION_EXPOSE_IN_FETCH_INSTANCES` es false
 * por defecto en v2.3.7); sirve únicamente para diagnóstico e identificación de
 * pertenencia (`instanceId`).
 */
export async function fetchInstanceByName(
  instanceName: string,
  opts: EvolutionClientOptions = {}
): Promise<RemoteInstanceInfo | null> {
  const safeName = assertValidInstanceName(instanceName);
  let items: z.infer<typeof fetchInstancesResponseSchema>;
  try {
    items = await evolutionRequest(
      `/instance/fetchInstances?instanceName=${encodeURIComponent(safeName)}`,
      {
        ...opts,
        method: "GET",
        schema: fetchInstancesResponseSchema,
      }
    );
  } catch (err) {
    if (err instanceof EvolutionApiError && err.code === "not_found") {
      return null;
    }
    throw err;
  }

  const matched = items.find((item) => {
    const name =
      nonEmptyOrNull(item.name) ??
      nonEmptyOrNull(item.instanceName) ??
      nonEmptyOrNull(item.instance?.instanceName);
    return name === safeName;
  });
  if (!matched) return null;

  return {
    instanceName: safeName,
    instanceId:
      nonEmptyOrNull(matched.id) ??
      nonEmptyOrNull(matched.instanceId) ??
      nonEmptyOrNull(matched.instance?.instanceId),
    rawStatus:
      nonEmptyOrNull(matched.connectionStatus) ??
      nonEmptyOrNull(matched.status) ??
      nonEmptyOrNull(matched.instance?.status),
    ownerJid:
      nonEmptyOrNull(matched.ownerJid) ?? nonEmptyOrNull(matched.instance?.owner),
    profileName:
      nonEmptyOrNull(matched.profileName) ??
      nonEmptyOrNull(matched.instance?.profileName),
  };
}

const findContactItemSchema = z
  .object({
    id: z.string().nullish(),
    remoteJid: z.string().nullish(),
    jid: z.string().nullish(),
    name: z.string().nullish(),
    pushName: z.string().nullish(),
    verifiedName: z.string().nullish(),
    notify: z.string().nullish(),
  })
  .passthrough();

const findContactsResponseSchema = z.union([
  z.array(findContactItemSchema),
  z
    .object({
      contacts: z.array(findContactItemSchema),
    })
    .passthrough(),
]);

/**
 * Consulta contactos conocidos de la instancia en Evolution API v2.3.7
 * (`POST /chat/findContacts/{instanceName}`).
 */
export async function findContacts(
  instanceName: string,
  opts: EvolutionClientOptions = {}
): Promise<EvolutionRemoteContact[]> {
  const safeName = assertValidInstanceName(instanceName);
  const data = await evolutionRequest(
    `/chat/findContacts/${encodeURIComponent(safeName)}`,
    {
      ...opts,
      method: "POST",
      body: {},
      schema: findContactsResponseSchema,
    }
  );
  const items = Array.isArray(data) ? data : data.contacts;
  return items.map((item) => ({
    remoteJid:
      nonEmptyOrNull(item.remoteJid) ??
      nonEmptyOrNull(item.jid) ??
      nonEmptyOrNull(item.id),
    name: nonEmptyOrNull(item.name),
    pushName: nonEmptyOrNull(item.pushName) ?? nonEmptyOrNull(item.notify),
    verifiedName: nonEmptyOrNull(item.verifiedName),
  }));
}
