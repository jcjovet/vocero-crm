import { z } from "zod";
import { apiError, parseBody, withAuth } from "@/lib/api";
import {
  extractIdempotencyKeyHeader,
  sendErrorResponse,
} from "@/server/http/send-error";
import { getConversation } from "@/server/inbox/queries";
import { capabilitiesFor } from "@/server/channels/capabilities";
import { ForwardImageError, forwardImage } from "@/server/inbox/forward-image";
import { pausarIaTrasEnvioDeLaBandeja } from "@/server/inbox/pausa-manual";
import { SendError } from "@/server/inbox/send";
import { MediaValidationError } from "@/server/whatsapp/media";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

// Solo el id del mensaje de origen: nada de URLs ni rutas (`.strict()`).
const bodySchema = z
  .object({
    sourceMessageId: z.string().regex(/^[\w-]{1,64}$/),
    caption: z.string().trim().max(1024).optional(),
  })
  .strict();

/**
 * 042 — Reenvía a ESTA conversación la imagen de un mensaje del historial
 * (`{ sourceMessageId, caption? }`). Destino y origen se resuelven dentro de
 * la organización de la sesión; lo ajeno o inexistente es 404.
 */
export const POST = withAuth(async (session, req: Request, ctx: Params) => {
  const { id } = await ctx.params;
  const idem = extractIdempotencyKeyHeader(req);
  if (!idem.ok) return idem.response;

  const target = await getConversation(session.organizationId, id);
  if (!target) return apiError(404, "not_found", "Conversación no encontrada");
  if (target.conversation.isTest) {
    return apiError(403, "sandbox_violation", "No se reenvían imágenes al Laboratorio");
  }
  if (!capabilitiesFor(target.conversation.channel).outboundMedia) {
    return apiError(422, "invalid", "Esa conversación no admite imágenes; elige una de WhatsApp");
  }
  const body = await parseBody(req, bodySchema);
  if (!body.ok) return body.response;

  try {
    const result = await forwardImage({
      organizationId: session.organizationId,
      conversationId: id,
      ...body.data,
      idempotencyKey: idem.key,
      idempotencyContext: `forward-image:${session.userId ?? "session"}`,
    });
    // 068: reenviar lo hace una persona: la IA se hace a un lado.
    await pausarIaTrasEnvioDeLaBandeja(session.organizationId, id);
    return Response.json({ messageId: result.messageId }, { status: 201 });
  } catch (err) {
    if (err instanceof ForwardImageError) return apiError(err.status, err.code, err.message);
    if (err instanceof MediaValidationError) {
      return apiError(err.code === "too_large" ? 413 : 415, err.code, err.message);
    }
    if (err instanceof SendError) {
      return sendErrorResponse(err);
    }
    throw err;
  }
});
