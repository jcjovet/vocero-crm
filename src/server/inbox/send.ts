import { matchesEvolutionQaScope, readEvolutionQaScope } from "@/server/evolution/qa-scope";
import { and, eq, gte, inArray, ne } from "drizzle-orm";
import { getDb, schema } from "@/lib/db";
import { newId } from "@/lib/db/ids";
import { scoped } from "@/lib/db/tenant";
import { graphRequest, MetaApiError, normalizeRecipient } from "@/lib/meta/client";
import { type Destinatario, destinatarioMeta } from "@/lib/meta/destinatario";
import { publish } from "@/server/events/bus";
import { inspectEvolutionAiGate } from "@/server/evolution/ai-guard";
import { EvolutionApiError } from "@/server/evolution/client";
import { extractEvolutionRawKeyId, resolveEvolutionRecipient } from "@/server/evolution/jid";
import { EvolutionUncertainOutcomeError } from "@/server/evolution/messages";
import {
  markReconnectRequired,
  type Credentials,
} from "@/server/whatsapp/credentials";
import {
  assertSafeMediaBinary,
  MediaBinaryValidationError,
} from "@/server/whatsapp/media-magic";
import {
  buildOutboundPayloadHash,
  findAcceptedAttemptById,
  hashBufferSha256,
  markAttemptAccepted,
  markAttemptFailedDefinitive,
  markAttemptPersistedInTx,
  markAttemptUncertain,
  prepareAndClaimEvolutionAttempt,
  scopeClientIdempotencyKey,
  type OutboundAttemptRow,
} from "@/server/inbox/outbound-attempts";
import { ENVIO_INCIERTO_AVISO, SendError } from "@/server/inbox/send-error";
export {
  ENVIO_INCIERTO_AVISO,
  SendError,
  type SendErrorCode,
} from "@/server/inbox/send-error";
import {
  createWhatsAppTransport,
  resolveWhatsAppConnection,
  WhatsAppProviderError,
  type ResolvedWhatsAppConnection,
  type WhatsAppProviderKind,
  type WhatsAppQuotedTarget,
  type WhatsAppRecipientContact,
  type WhatsAppTransport,
} from "@/server/whatsapp/provider";
import { isWindowOpen, replyWindow } from "@/server/inbox/window";
import { plainSocialText } from "@/lib/social-text";
import { IG_PREFIX } from "@/server/inbox/identity";
import {
  getInstagramCredentialsByOrg,
  markInstagramReconnectRequired,
  type InstagramCredentials,
} from "@/server/instagram/credentials";
import { sendInstagramText } from "@/server/instagram/send";
import { FB_PREFIX } from "@/server/inbox/identity";
import {
  getMessengerCredentialsByOrg,
  markMessengerReconnectRequired,
  type MessengerCredentials,
} from "@/server/messenger/credentials";
import { sendMessengerText } from "@/server/messenger/send";
import { TT_PREFIX } from "@/server/inbox/identity";
import {
  getTiktokCredentialsByOrg,
  markTiktokReconnectRequired,
  type TiktokCredentials,
} from "@/server/tiktok/credentials";
import { sendTiktokText } from "@/server/tiktok/send";
import { prepararAudioSaliente } from "@/server/whatsapp/nota-de-voz";
import {
  cabeOtroMensaje,
  salientesDesdeElUltimoEntrante,
} from "@/server/inbox/outbound-cap";
import {
  capabilitiesFor,
  capabilitiesForConnection,
  outboundLimitMessage,
  textFits,
  textLimitMessage,
  windowClosedMessage,
  windowMsFor,
  aiWindowClosedMessage,
} from "@/server/channels/capabilities";
import { isChannelEnabled } from "@/server/channels/enabled";
import { serializeMessage } from "@/server/inbox/ingest";
import { conCita, type CitaEncontrada } from "@/server/inbox/quotes";
import {
  saveMediaFile,
  validateOutgoing,
  validateOutgoingSticker,
} from "@/server/whatsapp/media";

/** Error tipado del envío; `code` mapea a HTTP en la capa de API (reexportado de send-error.ts). */

type SendResult = { messageId: string };

type SendTarget = {
  conversation: typeof schema.conversation.$inferSelect;
  contact: WhatsAppRecipientContact;
  whatsapp?: {
    connection: ResolvedWhatsAppConnection;
    transport: WhatsAppTransport;
  };
  /** null cuando el destino no es WhatsApp Meta (014 / Evolution). */
  credentials: Credentials | null;
  /** El destinatario en la forma que Meta espera o equivalente textual en otros canales. */
  destinatario: Destinatario;
  /** El identificador a secas, para lo que no arma un payload de Graph. */
  recipient: string;
  /** 014: presente solo en conversaciones de Instagram. */
  instagram?: InstagramCredentials;
  /** 017: presente solo en conversaciones de Messenger. */
  messenger?: MessengerCredentials;
  /** 022: presente solo en conversaciones de TikTok. */
  tiktok?: TiktokCredentials;
  /**
   * 024: el envío sale con la etiqueta de agente humano. Lo decide el
   * pre-vuelo (`assertReplyWindow`), no cada canal por su cuenta.
   */
  humanAgentTag?: boolean;
};

function mapProviderOrTransportError(err: unknown, attemptId?: string): SendError {
  if (err instanceof SendError) return err;
  if (err instanceof WhatsAppProviderError) {
    switch (err.code) {
      case "reconnect_required":
        return new SendError("reconnect_required", err.message);
      case "unavailable":
        return new SendError("meta_unavailable", err.message);
      case "provider_conflict":
      case "provider_disabled":
      case "not_connected":
        return new SendError("not_connected", err.message);
      case "unsupported_capability":
        return new SendError("reply_unavailable", err.message);
      case "invalid_recipient":
        return new SendError("meta_error", err.message);
    }
  }
  if (err instanceof EvolutionUncertainOutcomeError) {
    return new SendError("uncertain_outcome", ENVIO_INCIERTO_AVISO, {
      uncertain: true,
      retryable: false,
      attemptId,
    });
  }
  if (err instanceof EvolutionApiError) {
    if (
      err.status === 0 ||
      err.status >= 500 ||
      err.status === 429 ||
      err.code === "timeout" ||
      err.code === "network_error" ||
      err.code === "rate_limited"
    ) {
      return new SendError("meta_unavailable", err.message, { attemptId });
    }
    return new SendError("meta_error", err.message, { attemptId, retryable: false });
  }
  throw err;
}

/**
 * 024 — La puerta de la ventana para los canales con extensión humana
 * (Instagram y Messenger). Devuelve si el envío lleva la etiqueta.
 *
 * - Dentro de la ventana normal escribe cualquiera.
 * - Después, y hasta el tope de la extensión, solo una persona, con la
 *   etiqueta. La IA no: Meta reserva esa etiqueta a agentes humanos.
 * - Pasado el tope (o sin ningún mensaje del cliente) no escribe nadie, y se
 *   dice aquí en vez de dejar que la plataforma rechace el envío con un error
 *   que el operador no entiende.
 */
function assertReplyWindow(
  conversation: SendTarget["conversation"],
  aiGenerated: boolean
): boolean {
  const w = replyWindow(conversation.channel, conversation.lastInboundAt);
  if (!w.operatorOpen) {
    throw new SendError("window_closed", windowClosedMessage(conversation.channel));
  }
  if (aiGenerated && !w.standardOpen) {
    throw new SendError("window_closed", aiWindowClosedMessage(conversation.channel));
  }
  return w.humanAgentTag;
}

/**
 * Pre-flight común de todo envío por la conversación (008): existencia +
 * tenant, sandbox del Laboratorio (ASERCIÓN DURA, FR-031: jamás toca la API
 * real), ventana de 24 h, credenciales y destinatario.
 */
async function prepareSend(
  conversationId: string,
  organizationId: string,
  /** 024: quién escribe decide si puede usar la extensión humana. */
  aiGenerated: boolean = false
): Promise<SendTarget> {
  const db = getDb();
  const rows = await db
    .select({
      conversation: schema.conversation,
      contact: schema.contact,
    })
    .from(schema.conversation)
    .innerJoin(
      schema.contact,
      eq(schema.conversation.contactId, schema.contact.id)
    )
    .where(eq(schema.conversation.id, conversationId))
    .limit(1);
  const row = rows[0];
  if (!row || row.conversation.organizationId !== organizationId) {
    throw new SendError("meta_error", "Conversación no encontrada");
  }

  if (row.conversation.isTest) {
    throw new SendError(
      "sandbox_violation",
      "Conversación de prueba del Laboratorio: el envío real está prohibido"
    );
  }

  const aiGate = aiGenerated ? await inspectEvolutionAiGate(organizationId, { requireConnected: true, conversationId }) : null;
  if (aiGate && !aiGate.allowed) throw new SendError("evolution_ai_disabled", aiGate.message, { retryable: false });
  if (aiGate?.hasEvolution && row.conversation.channel !== "whatsapp") {
    throw new SendError("evolution_ai_disabled", "Fuera de alcance QA", { retryable: false });
  }

  // 014: Instagram tiene su propio transporte, su propia ventana y NO tiene
  // plantillas. Se resuelve antes que las credenciales de WhatsApp para no
  // exigirle a una instancia de solo-Instagram un numero conectado.
  if (row.conversation.channel === "instagram") {
    // Una conversacion de un canal apagado puede existir (se apago despues de
    // recibirla): falla claro en vez de intentar un transporte que no aplica.
    if (!isChannelEnabled("instagram")) {
      throw new SendError(
        "not_connected",
        "El canal de Instagram está desactivado en esta instancia"
      );
    }
    const igCreds = await getInstagramCredentialsByOrg(organizationId);
    if (!igCreds) {
      throw new SendError(
        "not_connected",
        "No hay cuenta de Instagram conectada"
      );
    }
    if (igCreds.status === "reconnect_required") {
      throw new SendError(
        "reconnect_required",
        "El token de Instagram expiró: reconecta la cuenta en Configuración"
      );
    }
    const igRecipient = row.contact.waIdentity.startsWith(IG_PREFIX)
      ? row.contact.waIdentity.slice(IG_PREFIX.length)
      : row.contact.waIdentity;
    const humanAgentTag = assertReplyWindow(row.conversation, aiGenerated);
    return {
      humanAgentTag,
      conversation: row.conversation,
      contact: row.contact,
      credentials: null,
      // Instagram no pasa por la Graph API de WhatsApp; el campo existe para
      // cumplir el tipo y su camino de envío no lo mira.
      destinatario: { to: igRecipient },
      recipient: igRecipient,
      instagram: igCreds,
    };
  }

  // 017: Messenger, mismo trato que Instagram: transporte propio, ventana
  // propia (con etiqueta fuera de ella) y sin plantillas.
  if (row.conversation.channel === "messenger") {
    if (!isChannelEnabled("messenger")) {
      throw new SendError(
        "not_connected",
        "El canal de Messenger está desactivado en esta instancia"
      );
    }
    const fbCreds = await getMessengerCredentialsByOrg(organizationId);
    if (!fbCreds) {
      throw new SendError(
        "not_connected",
        "No hay página de Facebook conectada"
      );
    }
    if (fbCreds.status === "reconnect_required") {
      throw new SendError(
        "reconnect_required",
        "El token de la página expiró: reconecta Messenger en Configuración"
      );
    }
    const fbRecipient = row.contact.waIdentity.startsWith(FB_PREFIX)
      ? row.contact.waIdentity.slice(FB_PREFIX.length)
      : row.contact.waIdentity;
    const humanAgentTag = assertReplyWindow(row.conversation, aiGenerated);
    return {
      humanAgentTag,
      conversation: row.conversation,
      contact: row.contact,
      credentials: null,
      // Messenger tampoco pasa por la Graph API de WhatsApp.
      destinatario: { to: fbRecipient },
      recipient: fbRecipient,
      messenger: fbCreds,
    };
  }

  // 022: TikTok. Transporte propio (Zernio) y los dos límites que ningún otro
  // canal tiene: la ventana no se puede reabrir, y admite un número contado de
  // mensajes desde el último entrante. Los dos se preguntan a las capacidades
  // y se comprueban AQUÍ, antes de llamar a nadie: el envío que la plataforma
  // rechazaría no sale, y falla con un motivo que el operador entiende.
  if (row.conversation.channel === "tiktok") {
    if (!isChannelEnabled("tiktok")) {
      throw new SendError(
        "not_connected",
        "El canal de TikTok está desactivado en esta instancia"
      );
    }
    const ttCreds = await getTiktokCredentialsByOrg(organizationId);
    if (!ttCreds) {
      throw new SendError("not_connected", "No hay cuenta de TikTok conectada");
    }
    if (ttCreds.status === "reconnect_required") {
      throw new SendError(
        "reconnect_required",
        "La llave de Zernio dejó de servir: reconecta TikTok en Configuración"
      );
    }
    if (
      !isWindowOpen(
        row.conversation.lastInboundAt,
        new Date(),
        windowMsFor("tiktok")
      )
    ) {
      throw new SendError("window_closed", windowClosedMessage("tiktok"));
    }
    const enviados = await salientesDesdeElUltimoEntrante(
      organizationId,
      conversationId
    );
    if (!cabeOtroMensaje("tiktok", enviados)) {
      throw new SendError("message_limit", outboundLimitMessage("tiktok"));
    }
    const ttRecipient = row.contact.waIdentity.startsWith(TT_PREFIX)
      ? row.contact.waIdentity.slice(TT_PREFIX.length)
      : row.contact.waIdentity;
    return {
      conversation: row.conversation,
      contact: row.contact,
      credentials: null,
      // TikTok tampoco pasa por la Graph API de WhatsApp.
      destinatario: { to: ttRecipient },
      recipient: ttRecipient,
      tiktok: ttCreds,
    };
  }

  // 076 (Fase 4): resolución única y fail-closed de la conexión WhatsApp
  // (Meta vs Evolution) exclusivamente desde credenciales persistidas en BD.
  let connection: ResolvedWhatsAppConnection;
  try {
    connection = await resolveWhatsAppConnection(organizationId);
  } catch (err) {
    throw mapProviderOrTransportError(err);
  }
  const transport = createWhatsAppTransport(connection);
  const caps = capabilitiesForConnection(row.conversation.channel, connection.kind);

  if (
    caps.windowMs !== null &&
    caps.outsideWindow === "template" &&
    !isWindowOpen(row.conversation.lastInboundAt)
  ) {
    throw new SendError(
      "window_closed",
      windowClosedMessage(row.conversation.channel)
    );
  }

  if (connection.kind === "evolution") {
    const evoTarget = resolveEvolutionRecipient(row.contact);
    if (!evoTarget.ok) {
      throw new SendError("meta_error", evoTarget.message);
    }
    if (aiGenerated && (!aiGate?.hasEvolution ||
        !matchesEvolutionQaScope(readEvolutionQaScope(), { ...row, recipient: evoTarget.number }))) {
      throw new SendError("evolution_ai_disabled", "Destinatario fuera de alcance QA", { retryable: false });
    }
    return {
      conversation: row.conversation,
      contact: row.contact,
      whatsapp: { connection, transport },
      credentials: null,
      destinatario: { to: evoTarget.number },
      recipient: evoTarget.number,
    };
  }

  if (aiGate?.hasEvolution) throw new SendError("evolution_ai_disabled", "Proveedor distinto de Evolution QA", { retryable: false });
  const destinatario = destinatarioMeta(
    row.contact.phone ? normalizeRecipient(row.contact.phone) : null,
    row.contact.waUserId
  );
  const recipient = destinatario
    ? "to" in destinatario
      ? destinatario.to
      : destinatario.recipient
    : null;
  if (!destinatario || !recipient) {
    throw new SendError(
      "meta_error",
      "El contacto no tiene teléfono ni identidad de WhatsApp utilizable"
    );
  }

  return {
    conversation: row.conversation,
    contact: row.contact,
    whatsapp: { connection, transport },
    credentials: connection.credentials,
    destinatario,
    recipient,
  };
}

/**
 * 039 — El mensaje al que se responde citando, validado ANTES de enviar: de
 * esta conversación, con id en la plataforma y en un canal que cita. Si no,
 * no se envía: mandarlo sin la cita en silencio haría creer al operador que
 * el cliente verá a qué responde.
 */
async function resolverMensajeCitado(
  target: SendTarget,
  replyToMessageId: string | undefined
): Promise<CitaEncontrada | null> {
  if (!replyToMessageId) return null;
  const caps = capabilitiesForConnection(
    target.conversation.channel,
    target.whatsapp?.connection.kind ?? null
  );
  if (!caps.quoteReplies) {
    throw new SendError(
      "reply_unavailable",
      `${caps.label} no permite responder citando un mensaje`
    );
  }
  const rows = await getDb()
    .select({ message: schema.message, media: schema.mediaAsset })
    .from(schema.message)
    .leftJoin(
      schema.mediaAsset,
      eq(schema.message.mediaAssetId, schema.mediaAsset.id)
    )
    .where(
      and(
        eq(schema.message.organizationId, target.conversation.organizationId),
        eq(schema.message.conversationId, target.conversation.id),
        eq(schema.message.id, replyToMessageId)
      )
    )
    .limit(1);
  const row = rows[0];
  if (!row) {
    throw new SendError(
      "reply_unavailable",
      "El mensaje que quieres citar no es de esta conversación"
    );
  }
  if (!row.message.waMessageId) {
    throw new SendError(
      "reply_unavailable",
      "Ese mensaje no llegó a WhatsApp, así que no se puede citar"
    );
  }
  if (target.whatsapp?.connection.kind === "evolution") {
    const raw = extractEvolutionRawKeyId(
      target.conversation.organizationId,
      row.message.waMessageId
    );
    if (!raw.ok) {
      throw new SendError(
        "reply_unavailable",
        raw.reason === "cross_tenant"
          ? "No se pueden citar mensajes de otra organización"
          : "Ese mensaje pertenece a otra conexión incompatible y no se puede citar en Evolution"
      );
    }
  }
  return row;
}

function toQuotedTarget(cita: CitaEncontrada | null): WhatsAppQuotedTarget | null {
  if (!cita?.message.waMessageId) return null;
  return {
    waMessageId: cita.message.waMessageId,
    direction: cita.message.direction === "out" ? "out" : "in",
    text: cita.message.text,
  };
}

async function persistOutbound(input: {
  organizationId: string;
  conversationId: string;
  waMessageId: string | null;
  type: string;
  text: string | null;
  /**
   * 014: 'sent' existe porque no todos los canales confirman por webhook.
   * WhatsApp entra como 'pending' y avanza con los `statuses` de Meta;
   * Instagram no manda ese evento salvo que se suscriba aparte, asi que la
   * aceptacion de la plataforma ES la confirmacion. Sin esto el mensaje se
   * queda con el reloj puesto para siempre aunque ya se haya entregado.
   */
  status: "pending" | "sent" | "failed";
  error?: string | null;
  aiGenerated?: boolean;
  origin: "ai" | "operator";
  mediaAssetId?: string | null;
  media?: typeof schema.mediaAsset.$inferSelect | null;
  /** 039: el mensaje citado, ya validado por `resolverMensajeCitado`. */
  cita?: CitaEncontrada | null;
  providerKind?: WhatsAppProviderKind;
  attemptId?: string | null;
  uncertainty?: { attemptId: string; hint: string } | null;
}): Promise<string> {
  const db = getDb();
  const baseValues = {
    id: newId("message"),
    organizationId: input.organizationId,
    conversationId: input.conversationId,
    waMessageId: input.waMessageId,
    direction: "out" as const,
    type: input.type,
    text: input.text,
    status: input.status,
    error: input.error ?? null,
    aiGenerated: input.aiGenerated ?? false,
    origin: input.origin,
    mediaAssetId: input.mediaAssetId ?? null,
    replyToWaMessageId: input.cita?.message.waMessageId ?? null,
  };

  if (input.providerKind === "evolution" && input.waMessageId) {
    const scWaId = input.waMessageId;
    const result = await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(schema.message)
        .values(baseValues)
        .onConflictDoNothing({ target: [schema.message.waMessageId] })
        .returning();
      if (inserted[0]) {
        await tx
          .update(schema.conversation)
          .set({ lastMessageAt: new Date(), updatedAt: new Date() })
          .where(eq(schema.conversation.id, input.conversationId));
        if (input.attemptId) {
          await markAttemptPersistedInTx(tx, input.attemptId, {
            organizationId: input.organizationId,
            messageId: inserted[0].id,
            waMessageId: scWaId,
          });
        }
        return { message: inserted[0], reconciled: false };
      }

      // Eco `fromMe` llegó antes que persistOutbound usando exactamente el
      // mismo `waMessageId = evo:<orgId>:<keyId>`. Reconciliación determinista.
      const existingRows = await tx
        .select()
        .from(schema.message)
        .where(
          and(
            eq(schema.message.organizationId, input.organizationId),
            eq(schema.message.waMessageId, scWaId)
          )
        )
        .limit(1);
      const existing = existingRows[0];
      if (!existing) {
        throw new Error(`No se pudo insertar ni reconciliar ${scWaId}`);
      }
      if (
        existing.conversationId === input.conversationId &&
        existing.direction === "out" &&
        existing.origin === "manual"
      ) {
        const updatedRows = await tx
          .update(schema.message)
          .set({
            origin: input.origin,
            aiGenerated: input.aiGenerated ?? false,
            mediaAssetId: existing.mediaAssetId ?? input.mediaAssetId ?? null,
            replyToWaMessageId:
              existing.replyToWaMessageId ?? input.cita?.message.waMessageId ?? null,
            status: existing.status === "failed" ? input.status : existing.status,
          })
          .where(eq(schema.message.id, existing.id))
          .returning();
        const updatedMsg = updatedRows[0] ?? existing;

        // 076 (4.1): Solo revertir `manual_reply` si existe prueba causal exacta
        // de que ESTE mensaje reconciliado provocó la pausa temporal y no hubo
        // intervención humana previa o concurrente ni otro mensaje humano.
        if (input.aiGenerated) {
          const convRows = await tx
            .select({
              id: schema.conversation.id,
              aiEnabled: schema.conversation.aiEnabled,
              handoffAt: schema.conversation.handoffAt,
              handoffReason: schema.conversation.handoffReason,
            })
            .from(schema.conversation)
            .where(
              scoped(
                schema.conversation.organizationId,
                input.organizationId,
                eq(schema.conversation.id, input.conversationId)
              )
            )
            .for("update")
            .limit(1);
          const conv = convRows[0];
          const causedStrictlyByThisEcho =
            Boolean(conv) &&
            conv!.handoffReason === "manual_reply" &&
            conv!.aiEnabled === false &&
            conv!.handoffAt !== null &&
            conv!.handoffAt.getTime() === existing.createdAt.getTime();

          if (causedStrictlyByThisEcho) {
            const otherManual = await tx
              .select({ id: schema.message.id })
              .from(schema.message)
              .where(
                and(
                  eq(schema.message.organizationId, input.organizationId),
                  eq(schema.message.conversationId, input.conversationId),
                  eq(schema.message.direction, "out"),
                  inArray(schema.message.origin, ["manual", "operator"]),
                  ne(schema.message.id, existing.id),
                  gte(schema.message.createdAt, existing.createdAt)
                )
              )
              .limit(1);
            if (!otherManual[0]) {
              await tx
                .update(schema.conversation)
                .set({
                  aiEnabled: true,
                  handoffAt: null,
                  handoffReason: null,
                  updatedAt: new Date(),
                })
                .where(
                  and(
                    eq(schema.conversation.organizationId, input.organizationId),
                    eq(schema.conversation.id, input.conversationId),
                    eq(schema.conversation.handoffReason, "manual_reply"),
                    eq(schema.conversation.handoffAt, existing.createdAt)
                  )
                );
            }
          }
        }

        await tx
          .update(schema.conversation)
          .set({ lastMessageAt: new Date(), updatedAt: new Date() })
          .where(eq(schema.conversation.id, input.conversationId));

        if (input.attemptId) {
          await markAttemptPersistedInTx(tx, input.attemptId, {
            organizationId: input.organizationId,
            messageId: updatedMsg.id,
            waMessageId: scWaId,
          });
        }

        return { message: updatedMsg, reconciled: true };
      }

      if (input.attemptId) {
        await markAttemptPersistedInTx(tx, input.attemptId, {
          organizationId: input.organizationId,
          messageId: existing.id,
          waMessageId: scWaId,
        });
      }

      return { message: existing, reconciled: true };
    });

    if (result.reconciled) {
      publish(input.organizationId, {
        type: "conversation.updated",
        data: { conversation: { id: input.conversationId } },
      });
    } else {
      publish(input.organizationId, {
        type: "message.new",
        data: {
          conversationId: input.conversationId,
          message: serializeMessage(
            result.message,
            input.media ?? null,
            input.cita ?? null,
            [],
            input.uncertainty ?? null
          ),
        },
      });
    }
    return result.message.id;
  }

  const inserted = await db
    .insert(schema.message)
    .values(baseValues)
    .returning();
  const message = inserted[0]!;

  await db
    .update(schema.conversation)
    .set({ lastMessageAt: new Date(), updatedAt: new Date() })
    .where(eq(schema.conversation.id, input.conversationId));

  publish(input.organizationId, {
    type: "message.new",
    data: {
      conversationId: input.conversationId,
      message: serializeMessage(
        message,
        input.media ?? null,
        input.cita ?? null,
        [],
        input.uncertainty ?? null
      ),
    },
  });

  return message.id;
}

async function completeAcceptedAttemptLocal(input: {
  attempt: OutboundAttemptRow;
  organizationId: string;
  conversationId: string;
  type: string;
  text: string | null;
  aiGenerated?: boolean;
  origin: "ai" | "operator";
  cita?: CitaEncontrada | null;
}): Promise<SendResult> {
  let media: typeof schema.mediaAsset.$inferSelect | null = null;
  if (input.attempt.mediaAssetId) {
    const [assetRow] = await getDb()
      .select()
      .from(schema.mediaAsset)
      .where(
        scoped(
          schema.mediaAsset.organizationId,
          input.organizationId,
          eq(schema.mediaAsset.id, input.attempt.mediaAssetId)
        )
      )
      .limit(1);
    media = assetRow ?? null;
  }

  const messageId = await persistOutbound({
    organizationId: input.organizationId,
    conversationId: input.conversationId,
    waMessageId: input.attempt.waMessageId!,
    type: input.type,
    text: input.text,
    status: "pending",
    aiGenerated: input.aiGenerated,
    origin: input.origin,
    mediaAssetId: input.attempt.mediaAssetId ?? null,
    media,
    cita: input.cita ?? null,
    providerKind: "evolution",
    attemptId: input.attempt.id,
  });
  return { messageId };
}

/**
 * 076 (4.1) — Recuperación local sin reenvío HTTP de un intento ya confirmado
 * por Evolution (`status = "accepted"` con `wa_message_id` guardado).
 */
export async function recoverAcceptedEvolutionAttempt(
  organizationId: string,
  attemptId: string,
  fallback: { text?: string | null; aiGenerated?: boolean } = {}
): Promise<SendResult> {
  const attempt = await findAcceptedAttemptById(organizationId, attemptId);
  if (!attempt || attempt.status !== "accepted" || !attempt.waMessageId) {
    throw new SendError(
      "meta_error",
      "No existe un intento aceptado pendiente de completar para ese identificador"
    );
  }
  return completeAcceptedAttemptLocal({
    attempt,
    organizationId,
    conversationId: attempt.conversationId,
    type: attempt.operationKind,
    text: fallback.text ?? null,
    aiGenerated: fallback.aiGenerated ?? attempt.origin === "ai",
    origin: attempt.origin === "ai" ? "ai" : "operator",
  });
}

async function executeEvolutionOutboundAttempt(input: {
  organizationId: string;
  conversationId: string;
  creds: { id: string; instanceId: string | null };
  idempotencyKey?: string | null;
  idempotencyContext?: string;
  origin: "ai" | "operator";
  operationKind: OutboundAttemptRow["operationKind"];
  payloadHash: string;
  dispatchId?: string | null;
  type: string;
  text: string | null;
  aiGenerated?: boolean;
  cita?: CitaEncontrada | null;
  prepareMediaAsset?: (attemptId: string) => Promise<{
    mediaAssetId: string;
    media: typeof schema.mediaAsset.$inferSelect;
    onMediaUploaded: (uploadedId: string) => Promise<void>;
  }>;
  performHttpSend: (ctx: {
    onMediaUploaded?: (uploadedId: string) => Promise<void>;
  }) => Promise<{ waMessageId: string }>;
  persistDefinitiveFailureMessage?: boolean;
}): Promise<SendResult> {
  const scopedKey = scopeClientIdempotencyKey(
    input.idempotencyKey,
    input.idempotencyContext ?? "internal"
  );

  const decision = await prepareAndClaimEvolutionAttempt({
    organizationId: input.organizationId,
    conversationId: input.conversationId,
    evolutionCredentialId: input.creds.id,
    evolutionGenerationId: input.creds.id,
    evolutionInstanceId: input.creds.instanceId ?? null,
    clientIdempotencyKey: scopedKey,
    origin: input.origin,
    operationKind: input.operationKind,
    payloadHash: input.payloadHash,
    dispatchId: input.dispatchId ?? null,
  });

  if (decision.kind === "replay_persisted") {
    return { messageId: decision.messageId };
  }

  if (decision.kind === "complete_accepted") {
    return completeAcceptedAttemptLocal({
      attempt: decision.attempt,
      organizationId: input.organizationId,
      conversationId: input.conversationId,
      type: input.type,
      text: input.text,
      aiGenerated: input.aiGenerated,
      origin: input.origin,
      cita: input.cita,
    });
  }

  const attemptId = decision.attempt.id;
  let mediaAssetId: string | null = null;
  let media: typeof schema.mediaAsset.$inferSelect | null = null;
  let onMediaUploaded: ((uploadedId: string) => Promise<void>) | undefined;

  if (input.prepareMediaAsset) {
    const prepared = await input.prepareMediaAsset(attemptId);
    mediaAssetId = prepared.mediaAssetId;
    media = prepared.media;
    onMediaUploaded = prepared.onMediaUploaded;
  }

  let waMessageId: string;
  try {
    const sent = await input.performHttpSend({ onMediaUploaded });
    waMessageId = sent.waMessageId;
  } catch (err) {
    const sendErr = mapProviderOrTransportError(err, attemptId);
    const httpStatus =
      err instanceof EvolutionApiError || err instanceof EvolutionUncertainOutcomeError
        ? err.status
        : null;
    const rawCode =
      err instanceof EvolutionUncertainOutcomeError || err instanceof EvolutionApiError
        ? err.code
        : sendErr.code;

    if (sendErr.uncertain) {
      let failedMessageId: string | undefined;
      try {
        failedMessageId = await persistOutbound({
          organizationId: input.organizationId,
          conversationId: input.conversationId,
          waMessageId: null,
          type: input.type,
          text: input.text,
          status: "failed",
          error: ENVIO_INCIERTO_AVISO,
          aiGenerated: input.aiGenerated,
          origin: input.origin,
          mediaAssetId,
          media,
          cita: input.cita,
          providerKind: "evolution",
          uncertainty: { attemptId, hint: ENVIO_INCIERTO_AVISO },
        });
      } catch (persistErr) {
        console.error(
          `[envío] no se pudo guardar mensaje failed tras resultado incierto en ${attemptId}:`,
          persistErr instanceof Error ? persistErr.message : "error"
        );
      }

      await markAttemptUncertain(attemptId, {
        organizationId: input.organizationId,
        messageId: failedMessageId ?? null,
        errorCode: rawCode,
        errorMessage: ENVIO_INCIERTO_AVISO,
        httpStatus,
      }).catch(() => {});

      sendErr.code = "uncertain_outcome";
      sendErr.message = ENVIO_INCIERTO_AVISO;
      sendErr.messageId = failedMessageId;
      sendErr.attemptId = attemptId;
      sendErr.uncertain = true;
      sendErr.retryable = false;
      throw sendErr;
    }

    let failedMessageId: string | undefined;
    if (input.persistDefinitiveFailureMessage) {
      try {
        failedMessageId = await persistOutbound({
          organizationId: input.organizationId,
          conversationId: input.conversationId,
          waMessageId: null,
          type: input.type,
          text: input.text,
          status: "failed",
          error: sendErr.message,
          aiGenerated: input.aiGenerated,
          origin: input.origin,
          mediaAssetId,
          media,
          cita: input.cita,
          providerKind: "evolution",
        });
      } catch {
        // Mejor esfuerzo en fallo definitivo
      }
    }

    await markAttemptFailedDefinitive(attemptId, {
      organizationId: input.organizationId,
      messageId: failedMessageId ?? null,
      errorCode: sendErr.code,
      errorMessage: sendErr.message,
      httpStatus,
    }).catch(() => {});

    sendErr.messageId = failedMessageId;
    sendErr.attemptId = attemptId;
    sendErr.retryable = false;
    throw sendErr;
  }

  // Transacción corta independiente: registrar primero waMessageId y estado `accepted`.
  try {
    await markAttemptAccepted(attemptId, {
      organizationId: input.organizationId,
      waMessageId,
      httpStatus: 201,
    });
  } catch {
    console.error(
      `[envío] Evolution aceptó (${waMessageId}) para intento ${attemptId}, pero PostgreSQL no respondió al registrar aceptación`
    );
    throw new SendError(
      "uncertain_outcome",
      "WhatsApp aceptó el envío, pero PostgreSQL no respondió al registrar la confirmación (no se reenvió para evitar duplicados)",
      { attemptId, uncertain: true, retryable: false }
    );
  }

  // Transacción de materialización de mensaje e intento -> `persisted`.
  try {
    const messageId = await persistOutbound({
      organizationId: input.organizationId,
      conversationId: input.conversationId,
      waMessageId,
      type: input.type,
      text: input.text,
      status: "pending",
      aiGenerated: input.aiGenerated,
      origin: input.origin,
      mediaAssetId,
      media,
      cita: input.cita,
      providerKind: "evolution",
      attemptId,
    });
    return { messageId };
  } catch {
    console.error(
      `[envío] Evolution aceptó (${waMessageId}) en intento ${attemptId} (accepted), pero falló el guardado local del mensaje`
    );
    throw new SendError(
      "meta_error",
      "WhatsApp aceptó el envío, pero ocurrió un error al guardarlo en la base de datos (no se reenvió para evitar duplicados)",
      { attemptId, retryable: false }
    );
  }
}

/** Envía un mensaje de texto libre por WhatsApp (Meta o Evolution) u otro canal. */
export async function sendText(input: {
  conversationId: string;
  organizationId: string;
  text: string;
  aiGenerated?: boolean;
  /** 039: id local del mensaje al que se responde citando. */
  replyToMessageId?: string;
  idempotencyKey?: string | null;
  idempotencyContext?: string;
  dispatchId?: string | null;
}): Promise<SendResult> {
  const target = await prepareSend(
    input.conversationId,
    input.organizationId,
    input.aiGenerated ?? false
  );
  const canal = target.conversation.channel;
  const providerKind = target.whatsapp?.connection.kind ?? null;
  const caps = capabilitiesForConnection(canal, providerKind);

  // 024: la IA escribe con formato de WhatsApp (y a veces Markdown). En un
  // canal que no lo dibuja se le quitan las marcas ANTES de medir, enviar y
  // guardar: lo que queda en el hilo es lo que el cliente leyó. Lo que escribe
  // una persona no se toca.
  const text =
    input.aiGenerated && caps.textFormat === "plain"
      ? plainSocialText(input.text)
      : input.text;

  // 022: el límite de longitud es del canal. WhatsApp y TikTok lo declaran en
  // caracteres y se comprueba aquí, antes de llamar a nadie; Instagram y
  // Messenger (en bytes) lo siguen comprobando en su propio camino.
  if (caps.maxTextChars !== null && !textFits(canal, text)) {
    throw new SendError("text_too_long", textLimitMessage(canal));
  }

  // `let`: si Meta rechaza la cita (068), el mensaje sale y se guarda sin ella.
  let cita = await resolverMensajeCitado(target, input.replyToMessageId);

  if (target.whatsapp?.connection.kind === "evolution") {
    const evoCreds = target.whatsapp.connection.credentials;
    const evolutionTransport = target.whatsapp.transport;
    const origin = input.aiGenerated ? "ai" : "operator";
    const payloadHash = buildOutboundPayloadHash({
      organizationId: input.organizationId,
      conversationId: input.conversationId,
      recipient: target.recipient,
      operationKind: "text",
      origin,
      text,
      replyToWaMessageId: cita?.message.waMessageId ?? null,
    });
    return executeEvolutionOutboundAttempt({
      organizationId: input.organizationId,
      conversationId: input.conversationId,
      creds: { id: evoCreds.id, instanceId: evoCreds.instanceId },
      idempotencyKey: input.idempotencyKey,
      idempotencyContext: input.idempotencyContext,
      origin,
      operationKind: "text",
      payloadHash,
      dispatchId: input.dispatchId,
      type: "text",
      text,
      aiGenerated: input.aiGenerated,
      cita,
      performHttpSend: async () => {
        if (input.aiGenerated) {
          const gate = await inspectEvolutionAiGate(input.organizationId, {
            requireConnected: true, conversationId: input.conversationId,
          });
          if (!gate.allowed || !gate.hasEvolution || gate.qaRecipient !== target.recipient) {
            throw new SendError("evolution_ai_disabled", "Alcance QA revocado antes del envío", { retryable: false });
          }
        }
        return evolutionTransport.sendText({ contact: target.contact, text, quoted: toQuotedTarget(cita) });
      },
    });
  }

  const enviarPorMeta = (conLaCita: boolean) =>
    callGraphSend(
      target.credentials!,
      conCita(
        {
          messaging_product: "whatsapp",
          ...target.destinatario,
          type: "text",
          text: { body: text },
        },
        conLaCita ? cita?.message.waMessageId : undefined
      )
    );

  /**
   * 068 — Meta a veces rechaza con 131009 («Parameter value is not valid») una
   * respuesta que cita, y el cliente se quedaba sin respuesta. Si lo rechazado
   * llevaba cita, se reintenta UNA vez como texto simple. Solo aplica a Meta.
   */
  const enviarPorMetaConRespaldo = async (): Promise<string> => {
    try {
      return await enviarPorMeta(true);
    } catch (err) {
      if (!cita || !esRechazoDeParametro(err)) throw err;
      console.warn(
        `[envío] Meta rechazó con 131009 un texto que citaba en ${input.conversationId} (cuerpo=${text.length} car.); se reintenta como texto simple`
      );
      cita = null;
      return enviarPorMeta(false);
    }
  };

  let waMessageId: string;
  if (target.instagram) {
    waMessageId = await callInstagramSend(target, text);
  } else if (target.messenger) {
    waMessageId = await callMessengerSend(target, text);
  } else if (target.tiktok) {
    waMessageId = await callTiktokSend(target, text);
  } else {
    waMessageId = await enviarPorMetaConRespaldo();
  }

  const messageId = await persistOutbound({
    organizationId: input.organizationId,
    conversationId: input.conversationId,
    waMessageId,
    type: "text",
    text,
    status: caps.deliveryReceipts ? "pending" : "sent",
    aiGenerated: input.aiGenerated,
    origin: input.aiGenerated ? "ai" : "operator",
    cita,
    providerKind: providerKind ?? undefined,
  });
  return { messageId };
}

/**
 * 008 — Envía un adjunto de archivo (imagen/video/audio/documento/sticker).
 * El archivo queda ANTES en el volumen local (fuente durable de la preview);
 * si falla tras eso, el mensaje se persiste `failed` (visible en el hilo,
 * nunca se pierde en silencio) y el SendError lleva `messageId`.
 */
export async function sendMediaMessage(input: {
  conversationId: string;
  organizationId: string;
  file: { data: Buffer; mimeType: string; fileName?: string };
  caption?: string;
  /** 039: id local del mensaje al que se responde citando. */
  replyToMessageId?: string;
  /** 044: grabado en el compositor; sale como nota de voz si es Ogg/Opus. */
  voz?: boolean;
  /** 076: envío explícito como sticker WebP. */
  sticker?: boolean;
  aiGenerated?: boolean;
  idempotencyKey?: string | null;
  idempotencyContext?: string;
}): Promise<SendResult> {
  // 044: un WebM grabado se pasa a Ogg antes de validar (WhatsApp no acepta WebM).
  const audio =
    !input.sticker && input.file.mimeType.startsWith("audio/")
      ? prepararAudioSaliente(input.file, input.voz === true)
      : { file: input.file, voice: false };
  const file = audio.file;
  // Validación previa (FR-007): tipo y tamaño antes de tocar disco o red.
  let kind: "image" | "video" | "audio" | "document" | "sticker";
  if (input.sticker) {
    validateOutgoingSticker(file.mimeType, file.data.byteLength);
    kind = "sticker";
  } else {
    kind = validateOutgoing(file.mimeType, file.data.byteLength);
  }

  const target = await prepareSend(
    input.conversationId,
    input.organizationId,
    input.aiGenerated ?? false
  );
  if (input.aiGenerated && target.whatsapp?.connection.kind === "evolution") {
    throw new SendError("evolution_ai_disabled", "QA solo admite texto", { retryable: false });
  }
  const whatsapp = target.whatsapp;
  const providerKind = whatsapp?.connection.kind ?? null;
  const sendCaps = capabilitiesForConnection(target.conversation.channel, providerKind);
  if (!sendCaps.outboundMedia) {
    throw new SendError(
      "meta_error",
      `Todavía no se pueden enviar adjuntos por ${sendCaps.label}; manda el texto`
    );
  }
  if (!whatsapp) {
    throw new SendError(
      "meta_error",
      "El canal actual no admite envío de adjuntos por WhatsAppTransport"
    );
  }

  try {
    assertSafeMediaBinary(file.data, file.mimeType, {
      requireMagic: providerKind === "evolution",
    });
  } catch (err) {
    if (err instanceof MediaBinaryValidationError) {
      throw new SendError("meta_error", err.message, { retryable: false });
    }
    throw err;
  }

  const cita = await resolverMensajeCitado(target, input.replyToMessageId);
  const quotedTarget = toQuotedTarget(cita);
  const db = getDb();

  const createLocalAsset = async (attemptId?: string) => {
    const assetId = newId("mediaAsset");
    const storagePath = await saveMediaFile(
      input.organizationId,
      assetId,
      file.data,
      file.mimeType
    );
    const assetRows = await db
      .insert(schema.mediaAsset)
      .values({
        id: assetId,
        organizationId: input.organizationId,
        kind,
        mimeType: file.mimeType,
        fileName: file.fileName ?? null,
        fileSize: file.data.byteLength,
        caption: input.caption ?? null,
        storagePath,
        fetchStatus: "available",
      })
      .returning();
    const asset = assetRows[0]!;
    if (attemptId) {
      await db
        .update(schema.whatsappOutboundAttempt)
        .set({ mediaAssetId: assetId, updatedAt: new Date() })
        .where(
          scoped(
            schema.whatsappOutboundAttempt.organizationId,
            input.organizationId,
            eq(schema.whatsappOutboundAttempt.id, attemptId)
          )
        );
    }
    const onMediaUploaded = async (uploadedId: string) => {
      await db
        .update(schema.mediaAsset)
        .set({ waMediaId: uploadedId, updatedAt: new Date() })
        .where(eq(schema.mediaAsset.id, assetId));
    };
    return { mediaAssetId: assetId, media: asset, onMediaUploaded };
  };

  if (whatsapp.connection.kind === "evolution") {
    const evoCreds = whatsapp.connection.credentials;
    const origin = input.aiGenerated ? "ai" : "operator";
    const payloadHash = buildOutboundPayloadHash({
      organizationId: input.organizationId,
      conversationId: input.conversationId,
      recipient: target.recipient,
      operationKind: kind,
      origin,
      replyToWaMessageId: cita?.message.waMessageId ?? null,
      mediaBytesDigest: hashBufferSha256(file.data),
      mimeType: file.mimeType,
      fileName: file.fileName ?? null,
      caption: input.caption ?? null,
      voice: audio.voice,
      sticker: input.sticker,
    });
    return executeEvolutionOutboundAttempt({
      organizationId: input.organizationId,
      conversationId: input.conversationId,
      creds: { id: evoCreds.id, instanceId: evoCreds.instanceId },
      idempotencyKey: input.idempotencyKey,
      idempotencyContext: input.idempotencyContext,
      origin,
      operationKind: kind,
      payloadHash,
      type: kind,
      text: null,
      aiGenerated: input.aiGenerated,
      cita,
      prepareMediaAsset: (attemptId) => createLocalAsset(attemptId),
      persistDefinitiveFailureMessage: true,
      performHttpSend: ({ onMediaUploaded }) =>
        kind === "sticker"
          ? whatsapp.transport.sendSticker({
              contact: target.contact,
              file,
              quoted: quotedTarget,
              onMediaUploaded,
            })
          : kind === "audio"
            ? whatsapp.transport.sendAudio({
                contact: target.contact,
                file,
                voice: audio.voice,
                quoted: quotedTarget,
                onMediaUploaded,
              })
            : whatsapp.transport.sendMedia({
                contact: target.contact,
                kind,
                file,
                caption: input.caption,
                quoted: quotedTarget,
                onMediaUploaded,
              }),
    });
  }

  const { mediaAssetId: assetId, media: asset, onMediaUploaded } =
    await createLocalAsset();

  try {
    const sent =
      kind === "sticker"
        ? await whatsapp.transport.sendSticker({
            contact: target.contact,
            file,
            quoted: quotedTarget,
            onMediaUploaded,
          })
        : kind === "audio"
          ? await whatsapp.transport.sendAudio({
              contact: target.contact,
              file,
              voice: audio.voice,
              quoted: quotedTarget,
              onMediaUploaded,
            })
          : await whatsapp.transport.sendMedia({
              contact: target.contact,
              kind,
              file,
              caption: input.caption,
              quoted: quotedTarget,
              onMediaUploaded,
            });
    const waMessageId = sent.waMessageId;

    const messageId = await persistOutbound({
      organizationId: input.organizationId,
      conversationId: input.conversationId,
      waMessageId,
      type: kind,
      text: null,
      status: "pending",
      aiGenerated: input.aiGenerated,
      origin: input.aiGenerated ? "ai" : "operator",
      mediaAssetId: assetId,
      media: asset,
      cita,
      providerKind: "meta",
    });
    return { messageId };
  } catch (err) {
    let sendErr: SendError;
    if (err instanceof SendError) {
      sendErr = err;
    } else if (err instanceof MetaApiError && err.isAuthError) {
      // Mismo criterio que el texto: SOLO 401/código 190 (fix 2026-08-04).
      await markReconnectRequired(input.organizationId);
      sendErr = new SendError(
        "reconnect_required",
        "El token de WhatsApp expiró: reconecta el número en Configuración"
      );
    } else if (
      err instanceof WhatsAppProviderError ||
      err instanceof EvolutionUncertainOutcomeError ||
      err instanceof EvolutionApiError
    ) {
      sendErr = mapProviderOrTransportError(err);
    } else {
      sendErr = new SendError(
        "upload_failed",
        "No se pudo subir el adjunto a WhatsApp"
      );
    }
    sendErr.messageId = await persistOutbound({
      organizationId: input.organizationId,
      conversationId: input.conversationId,
      waMessageId: null,
      type: kind,
      text: null,
      status: "failed",
      error: sendErr.message,
      aiGenerated: input.aiGenerated,
      origin: input.aiGenerated ? "ai" : "operator",
      mediaAssetId: assetId,
      media: asset,
      cita,
      providerKind: "meta",
    });
    throw sendErr;
  }
}

export type LocationInput = {
  latitude: number;
  longitude: number;
  name?: string;
  address?: string;
};

export type ContactInput = { name: string; phone: string };

/** 008 — Envía una ubicación o contactos (payload estructurado, sin archivo). */
export async function sendStructured(
  input: {
    conversationId: string;
    organizationId: string;
    /** 039: id local del mensaje al que se responde citando. */
    replyToMessageId?: string;
    aiGenerated?: boolean;
    idempotencyKey?: string | null;
    idempotencyContext?: string;
  } & (
    | { kind: "location"; location: LocationInput }
    | { kind: "contacts"; contacts: ContactInput[] }
  )
): Promise<SendResult> {
  const target = await prepareSend(
    input.conversationId,
    input.organizationId,
    input.aiGenerated ?? false
  );
  if (input.aiGenerated && target.whatsapp?.connection.kind === "evolution") {
    throw new SendError("evolution_ai_disabled", "QA solo admite texto", { retryable: false });
  }
  // Ubicaciones y contactos son mensajes de WhatsApp: en los demás canales no
  // hay transporte de WhatsApp que usar.
  if (!target.whatsapp) {
    throw new SendError(
      "meta_error",
      "Este canal no admite ubicaciones ni contactos; manda el texto"
    );
  }
  const whatsapp = target.whatsapp;
  const cita = await resolverMensajeCitado(target, input.replyToMessageId);
  const quotedTarget = toQuotedTarget(cita);

  if (whatsapp.connection.kind === "evolution") {
    const evoCreds = whatsapp.connection.credentials;
    const origin = input.aiGenerated ? "ai" : "operator";
    const db = getDb();
    const payloadHash = buildOutboundPayloadHash({
      organizationId: input.organizationId,
      conversationId: input.conversationId,
      recipient: target.recipient,
      operationKind: input.kind,
      origin,
      replyToWaMessageId: cita?.message.waMessageId ?? null,
      location: input.kind === "location" ? input.location : null,
      contacts: input.kind === "contacts" ? input.contacts : null,
    });
    return executeEvolutionOutboundAttempt({
      organizationId: input.organizationId,
      conversationId: input.conversationId,
      creds: { id: evoCreds.id, instanceId: evoCreds.instanceId },
      idempotencyKey: input.idempotencyKey,
      idempotencyContext: input.idempotencyContext,
      origin,
      operationKind: input.kind,
      payloadHash,
      type: input.kind,
      text: null,
      aiGenerated: input.aiGenerated,
      cita,
      prepareMediaAsset: async (attemptId) => {
        const assetRows = await db
          .insert(schema.mediaAsset)
          .values({
            id: newId("mediaAsset"),
            organizationId: input.organizationId,
            kind: input.kind,
            payload: input.kind === "location" ? input.location : input.contacts,
            fetchStatus: "available",
          })
          .returning();
        const asset = assetRows[0]!;
        await db
          .update(schema.whatsappOutboundAttempt)
          .set({ mediaAssetId: asset.id, updatedAt: new Date() })
          .where(
            scoped(
              schema.whatsappOutboundAttempt.organizationId,
              input.organizationId,
              eq(schema.whatsappOutboundAttempt.id, attemptId)
            )
          );
        return {
          mediaAssetId: asset.id,
          media: asset,
          onMediaUploaded: async () => {},
        };
      },
      performHttpSend: () =>
        input.kind === "location"
          ? whatsapp.transport.sendLocation({
              contact: target.contact,
              location: input.location,
              quoted: quotedTarget,
            })
          : whatsapp.transport.sendContacts({
              contact: target.contact,
              contacts: input.contacts,
              quoted: quotedTarget,
            }),
    });
  }

  const sent =
    input.kind === "location"
      ? await whatsapp.transport.sendLocation({
          contact: target.contact,
          location: input.location,
          quoted: quotedTarget,
        })
      : await whatsapp.transport.sendContacts({
          contact: target.contact,
          contacts: input.contacts,
          quoted: quotedTarget,
        });
  const waMessageId = sent.waMessageId;

  const db = getDb();
  const assetRows = await db
    .insert(schema.mediaAsset)
    .values({
      id: newId("mediaAsset"),
      organizationId: input.organizationId,
      kind: input.kind,
      payload: input.kind === "location" ? input.location : input.contacts,
      fetchStatus: "available",
    })
    .returning();
  const asset = assetRows[0]!;

  const messageId = await persistOutbound({
    organizationId: input.organizationId,
    conversationId: input.conversationId,
    waMessageId,
    type: input.kind,
    text: null,
    status: "pending",
    aiGenerated: input.aiGenerated,
    origin: input.aiGenerated ? "ai" : "operator",
    mediaAssetId: asset.id,
    media: asset,
    cita,
    providerKind: "meta",
  });
  return { messageId };
}

/** 068 — Meta rechazó un parámetro del mensaje (131009), no la conexión ni el destino. */
export const META_PARAMETRO_INVALIDO = 131009;

function esRechazoDeParametro(err: unknown): boolean {
  return err instanceof SendError && err.metaCode === META_PARAMETRO_INVALIDO;
}

/** Llama a Graph /messages y traduce errores de Meta a SendError. */
export async function callGraphSend(
  credentials: Credentials,
  payload: unknown
): Promise<string> {
  try {
    const res = await graphRequest<{ messages?: { id: string }[] }>(
      `${credentials.phoneNumberId}/messages`,
      { method: "POST", token: credentials.token, body: payload }
    );
    const id = res.messages?.[0]?.id;
    if (!id) throw new SendError("meta_error", "Meta no devolvió ID de mensaje");
    return id;
  } catch (err) {
    if (err instanceof MetaApiError) {
      if (err.isAuthError) {
        await markReconnectRequired(credentials.organizationId);
        throw new SendError(
          "reconnect_required",
          "El token de WhatsApp expiró: reconecta el número en Configuración"
        );
      }
      if (err.status === 0 || err.status >= 500) {
        throw new SendError("meta_unavailable", "Meta no está disponible ahora", {
          metaCode: err.code,
        });
      }
      throw new SendError("meta_error", err.message, { metaCode: err.code });
    }
    throw err;
  }
}


/**
 * 014 — Envío por el canal de Instagram. Traduce los fallos al mismo
 * vocabulario de SendError que ya usa WhatsApp, para que la bandeja no tenga
 * que aprender un idioma por plataforma.
 */
async function callInstagramSend(
  target: SendTarget,
  text: string
): Promise<string> {
  const creds = target.instagram!;

  const caps = capabilitiesFor("instagram");
  if (!textFits("instagram", text)) {
    throw new SendError(
      "meta_error",
      `${caps.label} no acepta mensajes de más de ${caps.maxTextBytes} bytes: acorta el texto`
    );
  }

  // Instagram no tiene plantillas: fuera de la ventana de 24 h la única vía
  // es la etiqueta de agente humano (hasta 7 días). 024: quién puede usarla
  // lo decidió ya el pre-vuelo.
  const humanAgentTag = target.humanAgentTag ?? false;

  try {
    const res = await sendInstagramText({
      credentials: creds,
      recipient: target.recipient,
      threadRef: target.conversation.channelThreadRef,
      text,
      humanAgentTag,
    });
    return res.platformMessageId;
  } catch (err) {
    if (err instanceof MetaApiError) {
      if (err.isAuthError) {
        await markInstagramReconnectRequired(creds.organizationId);
        throw new SendError(
          "reconnect_required",
          "El token de Instagram expiró o fue revocado: reconecta la cuenta"
        );
      }
      if (err.status === 0 || err.status >= 500) {
        throw new SendError(
          "meta_unavailable",
          "Instagram no está disponible en este momento; intenta de nuevo"
        );
      }
      throw new SendError("meta_error", err.message);
    }
    throw err;
  }
}

/**
 * 017 — Envío por el canal de Messenger. Mismo vocabulario de SendError que
 * WhatsApp e Instagram: la bandeja no aprende un idioma por plataforma.
 */
async function callMessengerSend(
  target: SendTarget,
  text: string
): Promise<string> {
  const creds = target.messenger!;

  const caps = capabilitiesFor("messenger");
  if (!textFits("messenger", text)) {
    throw new SendError(
      "meta_error",
      `${caps.label} no acepta mensajes de más de ${caps.maxTextBytes} bytes: acorta el texto`
    );
  }

  // Messenger no tiene plantillas: fuera de la ventana de 24 h la única vía
  // es la etiqueta de agente humano (hasta 7 días). 024: quién puede usarla
  // lo decidió ya el pre-vuelo.
  const humanAgentTag = target.humanAgentTag ?? false;

  try {
    const res = await sendMessengerText({
      credentials: creds,
      recipient: target.recipient,
      // Zernio responde dentro de SU conversación, no al PSID: sin esta
      // referencia el envío no tiene a dónde ir.
      threadRef: target.conversation.channelThreadRef,
      text,
      humanAgentTag,
    });
    return res.platformMessageId;
  } catch (err) {
    if (err instanceof MetaApiError) {
      if (err.isAuthError) {
        await markMessengerReconnectRequired(creds.organizationId);
        throw new SendError(
          "reconnect_required",
          "El token de la página expiró o fue revocado: reconecta Messenger"
        );
      }
      if (err.status === 0 || err.status >= 500) {
        throw new SendError(
          "meta_unavailable",
          "Messenger no está disponible en este momento; intenta de nuevo"
        );
      }
      throw new SendError("meta_error", err.message);
    }
    throw err;
  }
}

/**
 * 022 — Envío por el canal de TikTok. Mismo vocabulario de SendError que los
 * demás canales. La ventana y el tope ya se comprobaron en `prepareSend`.
 */
async function callTiktokSend(target: SendTarget, text: string): Promise<string> {
  const creds = target.tiktok!;

  try {
    const res = await sendTiktokText({
      credentials: creds,
      // Zernio responde dentro de SU conversación: sin esta referencia el
      // envío no tiene a dónde ir.
      threadRef: target.conversation.channelThreadRef,
      text,
    });
    return res.platformMessageId;
  } catch (err) {
    if (err instanceof MetaApiError) {
      if (err.isAuthError) {
        await markTiktokReconnectRequired(creds.organizationId);
        throw new SendError(
          "reconnect_required",
          "La llave de Zernio expiró o fue revocada: reconecta TikTok"
        );
      }
      if (err.status === 0 || err.status >= 500) {
        throw new SendError(
          "meta_unavailable",
          "TikTok no está disponible en este momento; intenta de nuevo"
        );
      }
      throw new SendError("meta_error", err.message);
    }
    throw err;
  }
}
