import { eq } from "drizzle-orm";
import { z } from "zod";
import { apiError, parseBody, withAuth } from "@/lib/api";
import { getDb, schema } from "@/lib/db";
import { scoped } from "@/lib/db/tenant";
import { getContactById } from "@/server/contacts";
import {
  extractIdempotencyKeyHeader,
  sendErrorResponse,
} from "@/server/http/send-error";
import { getOrCreateConversation } from "@/server/inbox/ingest";
import { pausarIaTrasEnvioDeLaBandeja } from "@/server/inbox/pausa-manual";
import { SendError, sendText } from "@/server/inbox/send";
import { isWindowOpen } from "@/server/inbox/window";
import {
  resolveWhatsAppConnection,
  WhatsAppProviderError,
} from "@/server/whatsapp/provider";
import {
  sendTemplate,
  TemplateError,
  templateErrorStatus,
} from "@/server/whatsapp/templates";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const bodySchema = z.union([
  z.object({
    templateId: z.string().min(1),
    variables: z.array(z.string().trim().max(500)).max(10).optional(),
  }),
  z.object({
    text: z.string().trim().min(1, "Escribe el mensaje para iniciar").max(4096),
  }),
]);

/**
 * Abre la conversación con un contacto que NUNCA ha escrito (capturado
 * a mano).
 *
 * - Con Meta Cloud API: exige plantilla aprobada (regla de Meta).
 * - Con Evolution API: permite texto libre con `Idempotency-Key`, sin exigir
 *   plantilla ni ventana previa, fallando cerrado si la conexión no está lista.
 *
 * La conversación se crea AQUÍ y no al capturar el contacto: un hilo vacío
 * ensuciaría la Bandeja y rompería su orden por último mensaje.
 */
export const POST = withAuth(async (session, req: Request, ctx: Params) => {
  const { id } = await ctx.params;
  const idem = extractIdempotencyKeyHeader(req);
  if (!idem.ok) return idem.response;

  const contact = await getContactById(session.organizationId, id);
  if (!contact) return apiError(404, "not_found", "Contacto no encontrado");
  if (!contact.phone && !contact.waIdentity) {
    return apiError(422, "no_identity", "Este contacto no tiene a dónde escribir");
  }

  const body = await parseBody(req, bodySchema);
  if (!body.ok) return body.response;

  let connectionKind: "meta" | "evolution";
  try {
    const resolved = await resolveWhatsAppConnection(session.organizationId);
    connectionKind = resolved.kind;
  } catch (err) {
    if (err instanceof WhatsAppProviderError) {
      return apiError(
        err.code === "provider_disabled" ||
          err.code === "provider_conflict" ||
          err.code === "not_connected" ||
          err.code === "reconnect_required"
          ? 409
          : 422,
        err.code,
        err.message
      );
    }
    throw err;
  }

  const db = getDb();
  const existing = await db
    .select({ id: schema.conversation.id, lastInboundAt: schema.conversation.lastInboundAt })
    .from(schema.conversation)
    .where(
      scoped(
        schema.conversation.organizationId,
        session.organizationId,
        eq(schema.conversation.contactId, id),
        eq(schema.conversation.isTest, false)
      )
    )
    .limit(1);

  if (connectionKind === "evolution") {
    if (!("text" in body.data)) {
      return apiError(
        422,
        "templates_not_supported",
        "Tu organización usa Evolution API: inicia la conversación con un mensaje de texto directo, sin plantilla de Meta."
      );
    }
    const conversation =
      existing[0] ?? (await getOrCreateConversation(session.organizationId, id));
    try {
      const result = await sendText({
        organizationId: session.organizationId,
        conversationId: conversation.id,
        text: body.data.text,
        idempotencyKey: idem.key,
        idempotencyContext: `start:${session.userId ?? "session"}`,
      });
      await pausarIaTrasEnvioDeLaBandeja(session.organizationId, conversation.id);
      return Response.json({
        messageId: result.messageId,
        conversationId: conversation.id,
      });
    } catch (err) {
      if (err instanceof SendError) {
        return sendErrorResponse(err);
      }
      throw err;
    }
  }

  if (!("templateId" in body.data)) {
    return apiError(
      409,
      "template_required",
      "WhatsApp Cloud API de Meta exige una plantilla aprobada para iniciar la conversación."
    );
  }

  // Gastar una plantilla teniendo la ventana abierta es tirar dinero y
  // reputación de plantilla: se avisa en vez de enviarla.
  if (existing[0] && isWindowOpen(existing[0].lastInboundAt)) {
    return apiError(
      409,
      "window_open",
      "Esta persona te escribió hace menos de 24 h: puedes responderle directo desde la Bandeja, sin plantilla"
    );
  }

  const conversation =
    existing[0] ?? (await getOrCreateConversation(session.organizationId, id));

  try {
    const result = await sendTemplate({
      organizationId: session.organizationId,
      conversationId: conversation.id,
      templateId: body.data.templateId,
      variables: body.data.variables,
    });
    return Response.json({
      messageId: result.messageId,
      conversationId: conversation.id,
    });
  } catch (err) {
    if (err instanceof TemplateError) {
      return apiError(templateErrorStatus(err), err.code, err.message);
    }
    if (err instanceof SendError) {
      return apiError(409, err.code, err.message);
    }
    throw err;
  }
});
