/**
 * 076 (Fase 5) — Helpers de idempotencia y manejo seguro de resultados
 * inciertos (`uncertain_outcome`) en la interfaz de envío.
 */

import type { MessageDto } from "@/lib/types";

/** Solo describe el estado persistido del mensaje exacto; no envía ni infiere entrega. */
export function describeDeliveryCheck(
  messages: readonly Pick<MessageDto, "id" | "status" | "deliveryUncertainty">[] | null,
  messageId: string | null
): string {
  if (!messages) return "No se pudo consultar el estado. Intenta actualizar más tarde, sin reenviar.";
  const message = messageId ? messages.find((m) => m.id === messageId) : undefined;
  if (!message) return "No hay confirmación local para este mensaje. Verifica en WhatsApp antes de reenviar.";
  if (message.deliveryUncertainty) return "El envío sigue sin confirmar en Vocero. Verifica en WhatsApp; no se ha reenviado.";
  const labels: Record<MessageDto["status"], string> = {
    pending: "Pendiente de confirmación.",
    sent: "Enviado.",
    delivered: "Entregado.",
    read: "Leído.",
    failed: "Fallido según el estado guardado.",
  };
  return `Estado registrado: ${labels[message.status]}`;
}

export type SendFailureDetails = {
  code: string | null;
  message: string;
  uncertain: boolean;
  retryable: boolean;
  attemptId: string | null;
  messageId: string | null;
};

export type SendIntentState = {
  signature: string;
  key: string;
  uncertain: boolean;
  attemptId: string | null;
  messageId: string | null;
};

/**
 * Genera una clave idempotente compatible con el validador de servidor
 * (`[A-Za-z0-9_.:-]{1,128}`). No usa almacenamiento persistente.
 */
export function createIdempotencyKey(prefix = "ui"): string {
  const safePrefix = prefix.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 16) || "ui";
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `${safePrefix}_${globalThis.crypto.randomUUID()}`;
  }
  const rand = Math.random().toString(36).slice(2, 12);
  return `${safePrefix}_${Date.now().toString(36)}_${rand}`;
}

/**
 * Conserva exactamente la misma clave de idempotencia mientras exista un
 * reintento pendiente o un resultado incierto sin resolver para la misma
 * intención de envío (`signature`).
 */
export function resolveIntentIdempotencyKey(
  current: SendIntentState | null,
  signature: string,
  prefix = "ui"
): SendIntentState {
  if (current && (current.uncertain || current.signature === signature)) {
    return current;
  }
  return {
    signature,
    key: createIdempotencyKey(prefix),
    uncertain: false,
    attemptId: null,
    messageId: null,
  };
}

/**
 * Traduce respuestas de error de `/api/conversations/[id]/messages`, `/media`,
 * `/forward` o `/start-conversation`, conservando señales estructuradas de
 * resultado incierto (`409 uncertain_outcome`).
 */
export function parseSendFailure(status: number, body: unknown): SendFailureDetails {
  const rec =
    body && typeof body === "object"
      ? (body as {
          error?: {
            code?: unknown;
            message?: unknown;
            uncertain?: unknown;
            retryable?: unknown;
            attemptId?: unknown;
            messageId?: unknown;
          };
        })
      : null;
  const errObj = rec?.error;
  const code = typeof errObj?.code === "string" ? errObj.code : null;
  const uncertain = errObj?.uncertain === true || code === "uncertain_outcome" || code === "attempt_in_progress";
  const retryable =
    uncertain || code === "idempotency_conflict" ? false
      : typeof errObj?.retryable === "boolean" ? errObj.retryable
        : status >= 500 || status === 429 || status === 0;
  const message =
    typeof errObj?.message === "string" && errObj.message.trim()
      ? errObj.message.trim()
      : uncertain
        ? "Envío sin confirmación. Verifica en WhatsApp antes de reenviar"
        : `Error ${status}`;

  return {
    code,
    message,
    uncertain,
    retryable,
    attemptId: typeof errObj?.attemptId === "string" ? errObj.attemptId : null,
    messageId: typeof errObj?.messageId === "string" ? errObj.messageId : null,
  };
}
