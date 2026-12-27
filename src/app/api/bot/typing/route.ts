import { resolveEvolutionRecipient } from "@/server/evolution/jid";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "@/lib/db";
import { apiError, parseBody } from "@/lib/api";
import { requireBotKey, resolveInstanceOrg } from "@/server/bot/auth";
import { inspectEvolutionAiGate } from "@/server/evolution/ai-guard";
import {
  createWhatsAppTransport,
  resolveWhatsAppConnection,
  WhatsAppProviderError,
} from "@/server/whatsapp/provider";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ conversationId: z.string().min(1) });

/**
 * Indicador "escribiendo…" + marcar leído el último inbound.
 * POST /api/bot/typing {conversationId}
 *
 * Best-effort por contrato: al bot JAMÁS le vale reintentar esto — si falla el
 * proveedor se responde 200 {ok:false} y la conversación sigue.
 */
export async function POST(req: Request) {
  const denied = requireBotKey(req);
  if (denied) return denied;

  const organizationId = await resolveInstanceOrg();
  if (!organizationId) {
    return apiError(409, "no_org", "La instancia aún no tiene organización");
  }
  const body = await parseBody(req, bodySchema);
  if (!body.ok) return body.response;

  const db = getDb();
  const convs = await db
    .select({
      conversation: schema.conversation,
      contact: {
        phone: schema.contact.phone,
        waUserId: schema.contact.waUserId,
        waIdentity: schema.contact.waIdentity,
      },
    })
    .from(schema.conversation)
    .innerJoin(schema.contact, eq(schema.conversation.contactId, schema.contact.id))
    .where(
      and(
        eq(schema.conversation.organizationId, organizationId),
        eq(schema.conversation.id, body.data.conversationId)
      )
    )
    .limit(1);
  const conv = convs[0]?.conversation;
  const contact = convs[0]?.contact;
  if (!conv || !contact) return apiError(404, "not_found", "Conversación no encontrada");
  if (conv.isTest) {
    // Sandbox: jamás toca la API real (guardrail del Laboratorio).
    return Response.json({ ok: false, reason: "sandbox" });
  }
  if (!conv.aiEnabled || conv.handoffAt) {
    // Handoff/IA pausada: un humano atiende — "escribiendo…" aquí sería
    // mentirle al cliente. Se omite sin tocar la plataforma.
    return Response.json({ ok: false, reason: "ai_paused" });
  }

  const aiGate = await inspectEvolutionAiGate(organizationId, {
    requireConnected: true, conversationId: conv.id,
  });
  if (!aiGate.allowed) {
    return Response.json({ ok: false, reason: aiGate.reason });
  }

  if (aiGate.hasEvolution) {
    const resolved = resolveEvolutionRecipient(contact);
    if (!resolved.ok || resolved.number !== aiGate.qaRecipient)
      return Response.json({ ok: false, reason: "evolution_ai_disabled" });
  }

  const msgs = await db
    .select({ waMessageId: schema.message.waMessageId })
    .from(schema.message)
    .where(
      and(
        eq(schema.message.organizationId, organizationId),
        eq(schema.message.conversationId, conv.id),
        eq(schema.message.direction, "in"),
        isNotNull(schema.message.waMessageId)
      )
    )
    .orderBy(desc(schema.message.createdAt))
    .limit(1);
  const wamid = msgs[0]?.waMessageId;
  if (!wamid) return Response.json({ ok: false, reason: "no_inbound" });

  let connection: Awaited<ReturnType<typeof resolveWhatsAppConnection>>;
  try {
    connection = await resolveWhatsAppConnection(organizationId);
  } catch (err) {
    if (err instanceof WhatsAppProviderError) {
      if (
        err.code === "not_connected" ||
        err.code === "provider_disabled" ||
        err.code === "provider_conflict" ||
        err.code === "reconnect_required"
      ) {
        return apiError(409, "no_connection", err.message);
      }
      return Response.json({ ok: false, reason: "provider_unavailable" });
    }
    throw err;
  }

  if (aiGate.hasEvolution && connection.kind !== "evolution")
    return Response.json({ ok: false, reason: "evolution_ai_disabled" });
  const transport = createWhatsAppTransport(connection);
  try {
    await transport.sendTyping({ contact, inboundWaMessageId: wamid });
    if (connection.kind === "evolution") {
      // Meta combina read + typing en una sola llamada; Evolution los separa.
      await transport.markRead({ contact, inboundWaMessageId: wamid }).catch(() => {});
    }
    return Response.json({ ok: true });
  } catch {
    return Response.json({
      ok: false,
      reason: connection.kind === "evolution" ? "evolution_error" : "meta_error",
    });
  }
}
