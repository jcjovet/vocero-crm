import type { SendError, SendErrorCode } from "@/server/inbox/send-error";

export const SEND_ERROR_STATUS: Record<SendErrorCode, number> = {
  sandbox_violation: 403,
  not_connected: 409,
  reconnect_required: 409,
  window_closed: 409,
  message_limit: 409,
  uncertain_outcome: 409,
  idempotency_conflict: 409,
  attempt_in_progress: 409,
  evolution_ai_disabled: 409,
  text_too_long: 422,
  meta_error: 422,
  meta_unavailable: 503,
  upload_failed: 502,
  reply_unavailable: 422,
};

export function sendErrorResponse(err: SendError): Response {
  const status = SEND_ERROR_STATUS[err.code];
  const isUncertain = err.uncertain === true || err.code === "uncertain_outcome";
  const retryable =
    typeof err.retryable === "boolean"
      ? err.retryable
      : isUncertain ||
          err.code === "idempotency_conflict" ||
          err.code === "attempt_in_progress"
        ? false
        : undefined;

  return Response.json(
    {
      error: {
        code: err.code,
        message: err.message,
        ...(isUncertain ? { uncertain: true } : {}),
        ...(retryable !== undefined ? { retryable } : {}),
        ...(err.attemptId ? { attemptId: err.attemptId } : {}),
        ...(err.messageId ? { messageId: err.messageId } : {}),
      },
    },
    { status }
  );
}

/**
 * Extrae y valida la cabecera `Idempotency-Key` (opcional) sin alterar contratos
 * existentes cuando no se envía.
 */
export function extractIdempotencyKeyHeader(
  req: Request
): { ok: true; key?: string } | { ok: false; response: Response } {
  const raw = req.headers.get("idempotency-key");
  if (raw === null) return { ok: true };
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      response: Response.json(
        {
          error: {
            code: "invalid_idempotency_key",
            message: "La cabecera Idempotency-Key no puede estar vacía",
          },
        },
        { status: 422 }
      ),
    };
  }
  if (trimmed.length > 128 || !/^[A-Za-z0-9_.:-]+$/.test(trimmed)) {
    return {
      ok: false,
      response: Response.json(
        {
          error: {
            code: "invalid_idempotency_key",
            message:
              "Idempotency-Key debe tener entre 1 y 128 caracteres válidos [A-Za-z0-9_.:-]",
          },
        },
        { status: 422 }
      ),
    };
  }
  return { ok: true, key: trimmed };
}
