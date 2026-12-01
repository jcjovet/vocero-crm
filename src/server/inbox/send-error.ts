/**
 * 008 / 076 (Fase 4.1) — Error tipado de envío y aviso estándar de resultado incierto.
 * Separado de `send.ts` para evitar dependencias circulares con intentos salientes
 * y adaptadores HTTP.
 */

export const ENVIO_INCIERTO_AVISO =
  "Envío sin confirmación. Verifica en WhatsApp antes de reenviar";

export type SendErrorCode =
  | "sandbox_violation"
  | "not_connected"
  | "reconnect_required"
  | "window_closed"
  /** 022: el canal no admite más mensajes hasta que el cliente escriba. */
  | "message_limit"
  /** 022: el texto no cabe en el canal de esa conversación. */
  | "text_too_long"
  | "meta_error"
  | "meta_unavailable"
  | "upload_failed"
  /** 039: el mensaje a citar no es de aquí, no salió a la plataforma, o el canal no cita. */
  | "reply_unavailable"
  /** 076 (4.1): envío sin confirmación definitiva; prohibido reintentar automáticamente. */
  | "uncertain_outcome"
  /** 076 (4.1): misma Idempotency-Key reutilizada con payload diferente. */
  | "idempotency_conflict"
  /** 076 (4.1): solicitud idempotente idéntica aún en vuelo. */
  | "attempt_in_progress"
  /** 076 (4.1): IA automática bloqueada para Evolution por bandera apagada. */
  | "evolution_ai_disabled";

export class SendError extends Error {
  code: SendErrorCode;
  /** 008: presente cuando el fallo ocurrió TRAS persistir el mensaje (failed). */
  messageId?: string;
  /** 068: código numérico de Meta (`errors[0].code`) cuando el rechazo vino de Graph. */
  metaCode?: number | null;
  /** 076: resultado remoto incierto (timeout/red/5xx ambiguo; NO reintentar automáticamente). */
  uncertain?: boolean;
  /** 076 (4.1): identificador durable del intento en `whatsapp_outbound_attempts`. */
  attemptId?: string;
  /** 076 (4.1): indica explícitamente al llamador si es seguro reintentar. */
  retryable?: boolean;

  constructor(
    code: SendErrorCode,
    message: string,
    opts?: {
      messageId?: string;
      metaCode?: number | null;
      uncertain?: boolean;
      attemptId?: string;
      retryable?: boolean;
    }
  ) {
    super(message);
    this.name = "SendError";
    this.code = code;
    this.messageId = opts?.messageId;
    this.metaCode = opts?.metaCode ?? null;
    this.uncertain = opts?.uncertain ?? code === "uncertain_outcome";
    this.attemptId = opts?.attemptId;
    this.retryable = opts?.retryable;
  }
}
