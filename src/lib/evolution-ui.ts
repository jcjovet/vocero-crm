/**
 * 076 (Fase 5) — Helpers puros de UI para el selector de proveedor WhatsApp,
 * EvolutionWizard, validación de QR, backoff de polling, errores HTTP y
 * etiquetas de capacidades dinámicas (Meta vs Evolution).
 *
 * No almacena secretos, tokens ni QR en almacenamiento persistente.
 */

export type WhatsAppProviderChoice = "meta" | "evolution";

export type EvolutionConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnect_required";

export type EvolutionWizardVisualState =
  | "disconnected"
  | "preparing"
  | "waiting_qr"
  | "connecting"
  | "connected"
  | "reconnect_required"
  | "temporary_error"
  | "service_unavailable";

export type EvolutionConnectionPublic = {
  instanceName: string;
  phoneNumber: string | null;
  profileName: string | null;
  status: EvolutionConnectionStatus;
  createdAt: string;
};

export type EvolutionUiErrorKind =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "rate_limit"
  | "service_unavailable"
  | "temporary_error";

export type MappedEvolutionUiError = {
  kind: EvolutionUiErrorKind;
  visualState: "temporary_error" | "service_unavailable";
  message: string;
  retryable: boolean;
};

// El QR no es una descarga arbitraria: acotar memoria y aceptar solo
// Base64 canónico con firma raster que coincida con el MIME declarado.
// No sustituye un decodificador de imágenes completo.
const MAX_QR_BASE64_LENGTH = 512 * 1024;

function rasterMime(bytes: string): string | null {
  if (bytes.length >= 33 && bytes.startsWith("\x89PNG\r\n\x1a\n") &&
      bytes.slice(12, 16) === "IHDR") return "png";
  if (bytes.length >= 4 && bytes.startsWith("\xff\xd8\xff") &&
      bytes.endsWith("\xff\xd9")) return "jpeg";
  if (bytes.length >= 14 && (bytes.startsWith("GIF87a") || bytes.startsWith("GIF89a")) &&
      bytes.endsWith(";")) return "gif";
  if (bytes.length >= 20 && bytes.startsWith("RIFF") &&
      bytes.slice(8, 12) === "WEBP" && ["VP8 ", "VP8L", "VP8X"].includes(bytes.slice(12, 16))) return "webp";
  return null;
}

/** Solo imágenes raster locales (sin SVG, URL remota ni Base64 malformado). */
export function isSafeQrImageSrc(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > MAX_QR_BASE64_LENGTH + 128) return null;
  const compact = raw.trim().replace(/[\r\n]/g, "");
  const uri = /^data:image\/(png|jpeg|jpg|webp|gif);base64,(.*)$/i.exec(compact);
  const payload = uri ? uri[2]! : compact;
  if (!payload || payload.length > MAX_QR_BASE64_LENGTH ||
      payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return null;
  try {
    const bytes = globalThis.atob(payload);
    if (globalThis.btoa(bytes) !== payload) return null;
    const mime = rasterMime(bytes);
    const declared = uri?.[1]?.toLowerCase().replace(/^jpg$/, "jpeg");
    if (!mime || (declared && declared !== mime)) return null;
    return `data:image/${mime};base64,${payload}`;
  } catch {
    return null;
  }
}

/**
 * Intervalo de polling controlado con backoff acotado para evitar ráfagas
 * simultáneas contra `/api/settings/evolution/*`.
 */
export function evolutionPollingDelayMs(attempt: number, hasQr: boolean): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const base = hasQr ? 4000 : 2500;
  const factor = Math.pow(1.4, Math.min(safeAttempt, 5));
  return Math.min(15_000, Math.round(base * factor));
}

/**
 * Mapea errores HTTP del backend hacia mensajes claros en español y estado
 * visual seguro, sin filtrar detalles internos ni secretos.
 */
export function mapEvolutionHttpError(
  status: number,
  code?: string | null,
  serverMessage?: string | null
): MappedEvolutionUiError {
  const msg = typeof serverMessage === "string" && serverMessage.trim()
    ? serverMessage.trim()
    : null;

  if (status === 401) {
    return {
      kind: "unauthorized",
      visualState: "temporary_error",
      message: "Tu sesión expiró. Vuelve a iniciar sesión para continuar.",
      retryable: false,
    };
  }
  if (status === 403) {
    return {
      kind: "forbidden",
      visualState: "temporary_error",
      message: msg ?? "Solo quien administra la cuenta puede gestionar WhatsApp.",
      retryable: false,
    };
  }
  if (status === 404) {
    return {
      kind: "not_found",
      visualState: "temporary_error",
      message:
        code === "not_connected"
          ? "La instancia aún no existe o ya fue desconectada."
          : "Esta función de Evolution API no está disponible o fue desactivada.",
      retryable: false,
    };
  }
  if (status === 409) {
    return {
      kind: "conflict",
      visualState: "temporary_error",
      message:
        msg ??
        "Existe un conflicto con otra conexión activa de WhatsApp. Verifica el estado antes de continuar.",
      retryable: false,
    };
  }
  if (status === 429) {
    return {
      kind: "rate_limit",
      visualState: "temporary_error",
      message: msg ?? "Demasiadas solicitudes seguidas. Espera unos segundos antes de reintentar.",
      retryable: true,
    };
  }
  if (status === 503 || status === 502 || status === 504 || status === 0) {
    return {
      kind: "service_unavailable",
      visualState: "service_unavailable",
      message: msg ?? "El servicio de Evolution API no responde por el momento.",
      retryable: true,
    };
  }
  return {
    kind: "temporary_error",
    visualState: "temporary_error",
    message: msg ?? "Ocurrió un error temporal al consultar Evolution API.",
    retryable: true,
  };
}

/**
 * Texto del pie del compositor según capacidades dinámicas del canal/proveedor.
 */
export function formatWindowFooterLabel(input: {
  windowOpen: boolean;
  windowRemainingMs: number;
  windowless?: boolean;
  humanOpen?: boolean;
  humanRemainingText?: string;
  windowRemainingText?: string;
}): string {
  if (
    input.windowless ||
    !Number.isFinite(input.windowRemainingMs) ||
    input.windowRemainingMs >= Number.MAX_SAFE_INTEGER / 2
  ) {
    return "Sesión activa · sin límite de 24 h";
  }
  if (!input.windowOpen && input.humanOpen) {
    return `Ventana humana · quedan ${input.humanRemainingText ?? ""}`;
  }
  return `Ventana abierta · quedan ${input.windowRemainingText ?? ""}`;
}
