import { getDb } from "@/lib/db";
import { publish } from "@/server/events/bus";
import { getOrCreateContactByIdentity } from "@/server/inbox/identity";
import { ingestInboundMessage, ingestManualEcho } from "@/server/inbox/ingest";
import { applyStatusUpdate, MissingTargetMessageError } from "@/server/inbox/status";
import { aplicarReaccionWhatsApp } from "@/server/inbox/reacciones";
import { aplicarEdicionWhatsApp } from "@/server/inbox/ediciones";
import type { WebhookProcessContext } from "@/server/webhooks/procesar";
import { evolutionAutoReplyEnabled, evolutionEnabled } from "./flag";
import {
  type EvolutionCredentials,
  getEvolutionCredentialsByInstanceName,
  updateEvolutionConnectionState,
} from "./credentials";
import { acquireOrgLockInTx } from "./tx-lock";
import {
  evolutionWebhookEnvelopeSchema,
  extractPayloadInstanceId,
  extractVerifiedEvolutionAuthMeta,
  normalizeEvolutionEventName,
  type VerifiedEvolutionAuthMeta,
} from "./webhook-auth";
import {
  evolutionCandidateMessageIds,
  evolutionScopedMessageId,
  normalizeEvolutionConnectionUpdate,
  normalizeEvolutionContacts,
  normalizeEvolutionMessagesEdited,
  normalizeEvolutionMessagesUpdate,
  normalizeEvolutionMessagesUpsert,
  normalizeEvolutionQrUpdate,
} from "./normalizer";

/**
 * 076 — Procesador durable de eventos de Evolution API v2.3.7.
 *
 * Se invoca desde `procesarFuente("evolution", payload, context)` tras haberse
 * guardado el evento sanitizado en `webhook_event`. Reutiliza contactos,
 * conversaciones, mensajes transaccionales, estados monotónicos, ediciones,
 * reacciones y ecos manuales de Vocero.
 */

export const MAX_DEFERRED_DEPENDENCY_ATTEMPTS = 2;
export const MAX_DEFERRED_DEPENDENCY_AGE_MS = 10 * 60_000;

/**
 * Marca temporal en memoria por `credentialId` para rechazar `connection.update`
 * atrasados cuando Evolution entrega eventos fuera de orden dentro del mismo
 * proceso. Sin columna adicional en BD (sin migraciones en Fase 3.1), tras un
 * reinicio la protección contra eventos previos a la instancia recae en
 * `creds.createdAt`.
 */
const lastConnectionEventAtByCredId = new Map<string, number>();

export function resetEvolutionConnectionWatermarksForTests(): void {
  lastConnectionEventAtByCredId.clear();
}

function attachVerifiedEvolutionMediaAuth(
  media: import("@/server/inbox/ingest").MediaInput | null,
  creds: EvolutionCredentials
): import("@/server/inbox/ingest").MediaInput | null {
  if (!media || media.fetchStatus !== "pending" || !media.waMediaId?.startsWith("evo:")) {
    return media;
  }
  const basePayload =
    media.payload && typeof media.payload === "object"
      ? { ...(media.payload as Record<string, unknown>) }
      : {};
  delete basePayload.evolutionAuth;
  return {
    ...media,
    payload: {
      ...basePayload,
      evolutionAuth: {
        credentialId: creds.id,
        generationId: creds.id,
        instanceId: creds.instanceId ?? null,
        instanceName: creds.instanceName,
      },
    },
  };
}

function parseEvolutionEventTimestamp(raw?: string | null): Date | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function shouldDeferMissingTarget(context?: WebhookProcessContext): boolean {
  if (!context) return false;
  const attempts = context.attempts ?? 1;
  if (attempts > MAX_DEFERRED_DEPENDENCY_ATTEMPTS) return false;
  if (
    context.receivedAt &&
    Date.now() - context.receivedAt.getTime() > MAX_DEFERRED_DEPENDENCY_AGE_MS
  ) {
    return false;
  }
  return true;
}

function matchesVerifiedConnection(
  creds: EvolutionCredentials,
  params: {
    instanceName: string;
    payloadInstanceId: string | null;
    verifiedAuth: VerifiedEvolutionAuthMeta | null;
    context?: WebhookProcessContext;
  }
): boolean {
  if (creds.instanceName !== params.instanceName) return false;
  if (
    params.payloadInstanceId &&
    creds.instanceId &&
    params.payloadInstanceId !== creds.instanceId
  ) {
    return false;
  }

  if (params.verifiedAuth) {
    if (creds.id !== params.verifiedAuth.credentialId) return false;
    if (creds.organizationId !== params.verifiedAuth.organizationId) return false;
    if (creds.instanceName !== params.verifiedAuth.instanceName) return false;
    if (
      params.verifiedAuth.instanceId &&
      creds.instanceId !== params.verifiedAuth.instanceId
    ) {
      return false;
    }
    if (
      params.context?.organizationId &&
      params.context.organizationId !== params.verifiedAuth.organizationId
    ) {
      return false;
    }
    return true;
  }

  // Fila heredada sin `_voceroAuth` o llamada interna directa: nunca rellenar `_voceroAuth`.
  if (
    params.context?.organizationId &&
    creds.organizationId !== params.context.organizationId
  ) {
    return false;
  }
  if (
    params.context?.receivedAt &&
    creds.createdAt.getTime() > params.context.receivedAt.getTime()
  ) {
    return false;
  }
  return true;
}

async function verifyActiveConnectionLocked(params: {
  organizationId: string;
  instanceName: string;
  payloadInstanceId: string | null;
  verifiedAuth: VerifiedEvolutionAuthMeta | null;
  context?: WebhookProcessContext;
}): Promise<boolean> {
  return getDb().transaction(async (tx) => {
    await acquireOrgLockInTx(tx, params.organizationId);
    const current = await getEvolutionCredentialsByInstanceName(params.instanceName, tx);
    if (!current) return false;
    return matchesVerifiedConnection(current, params);
  });
}

export async function processEvolutionWebhookPayload(
  payload: unknown,
  context?: WebhookProcessContext
): Promise<void> {
  if (!evolutionEnabled()) {
    return;
  }

  const parsed = evolutionWebhookEnvelopeSchema.safeParse(payload);
  if (!parsed.success) {
    console.warn("[evolution-webhook] envelope inválido descartado al procesar");
    return;
  }

  const envelope = parsed.data;
  const verifiedAuth = extractVerifiedEvolutionAuthMeta(payload);
  const payloadInstanceId = extractPayloadInstanceId(envelope);
  const creds = await getEvolutionCredentialsByInstanceName(envelope.instance);
  if (!creds) {
    console.warn(
      `[evolution-webhook] evento descartado para instancia no registrada (${envelope.instance})`
    );
    return;
  }

  const verificationParams = {
    instanceName: envelope.instance,
    payloadInstanceId,
    verifiedAuth,
    context,
  };

  if (!matchesVerifiedConnection(creds, verificationParams)) {
    console.warn(
      `[evolution-webhook] evento descartado por identidad de conexión obsoleta o inconsistente (${creds.organizationId})`
    );
    return;
  }

  const eventName = normalizeEvolutionEventName(envelope.event);
  if (!eventName) {
    // Evento desconocido o ajeno al alcance actual: se marca procesado sin reintentos infinitos.
    return;
  }

  const organizationId = creds.organizationId;
  const deferMissingTarget = shouldDeferMissingTarget(context);
  const eventTimestamp = parseEvolutionEventTimestamp(envelope.date_time);

  switch (eventName) {
    case "messages.upsert": {
      const actions = normalizeEvolutionMessagesUpsert(envelope.data);
      const hasActionable = actions.some((action) => action.kind !== "ignore");
      if (!hasActionable) return;

      const stillValid = await verifyActiveConnectionLocked({
        organizationId,
        ...verificationParams,
      });
      if (!stillValid) {
        console.warn(
          `[evolution-webhook] messages.upsert descartado porque la conexión cambió durante el bloqueo (${organizationId})`
        );
        return;
      }

      // Primero persistir mensajes entrantes/ecos y luego aplicar reacciones/ediciones
      // del mismo lote para evitar falsos fuera de orden intra-lote.
      const orderedActions = [
        ...actions.filter((a) => a.kind !== "reaction" && a.kind !== "edit"),
        ...actions.filter((a) => a.kind === "reaction" || a.kind === "edit"),
      ];

      let firstDeferredError: MissingTargetMessageError | null = null;

      for (const action of orderedActions) {
        if (action.kind === "ignore") continue;

        if (action.kind === "reaction") {
          try {
            await aplicarReaccionWhatsApp({
              organizationId,
              targetWaMessageIds: evolutionCandidateMessageIds(
                organizationId,
                action.targetKeyId
              ),
              actorIdentity: action.identity,
              emoji: action.emoji,
              esNegocio: action.fromMe,
              logId: action.keyId,
              throwIfMissing: deferMissingTarget,
            });
          } catch (err) {
            if (err instanceof MissingTargetMessageError && deferMissingTarget) {
              firstDeferredError ??= err;
              continue;
            }
            throw err;
          }
          continue;
        }

        if (action.kind === "edit") {
          try {
            await aplicarEdicionWhatsApp({
              organizationId,
              targetWaMessageIds: evolutionCandidateMessageIds(
                organizationId,
                action.targetKeyId
              ),
              texto: action.texto,
              esPie: action.esPie,
              fecha: action.fecha,
              quien: action.fromMe
                ? { tipo: "negocio" }
                : { tipo: "cliente", actorIdentity: action.identity },
              logId: action.keyId,
              throwIfMissing: deferMissingTarget,
            });
          } catch (err) {
            if (err instanceof MissingTargetMessageError && deferMissingTarget) {
              firstDeferredError ??= err;
              continue;
            }
            throw err;
          }
          continue;
        }

        const scopedId = evolutionScopedMessageId(organizationId, action.keyId);
        const replyToWaMessageId = action.replyToKeyId
          ? evolutionScopedMessageId(organizationId, action.replyToKeyId)
          : null;

        if (action.kind === "sin_vista") {
          if (action.fromMe) {
            await ingestManualEcho({
              organizationId,
              identity: action.identity,
              waMessageId: scopedId,
              type: action.type,
              text: null,
              timestamp: action.timestamp,
              media: null,
              replyToWaMessageId,
              sinVista: true,
              evolutionGenerationId: creds.id,
            });
          } else {
            await ingestInboundMessage({
              organizationId,
              identity: action.identity,
              waMessageId: scopedId,
              type: action.type,
              text: null,
              timestamp: action.timestamp,
              media: null,
              replyToWaMessageId,
              despertar: false,
            });
          }
          continue;
        }

        const verifiedMedia = attachVerifiedEvolutionMediaAuth(action.media, creds);

        if (action.fromMe) {
          await ingestManualEcho({
            organizationId,
            identity: action.identity,
            waMessageId: scopedId,
            type: action.type,
            text: action.text,
            timestamp: action.timestamp,
            media: verifiedMedia,
            replyToWaMessageId,
            sinVista: false,
            evolutionGenerationId: creds.id,
          });
        } else {
          await ingestInboundMessage({
            organizationId,
            identity: action.identity,
            waMessageId: scopedId,
            type: action.type,
            text: action.text,
            timestamp: action.timestamp,
            media: verifiedMedia,
            replyToWaMessageId,
            // Fase 4: el despertar automático de Evolution queda deshabilitado por
            // defecto (`EVOLUTION_AI_ENABLED=off`) hasta validar en entorno real.
            despertar: evolutionAutoReplyEnabled(),
          });
        }
      }

      if (firstDeferredError) {
        throw firstDeferredError;
      }
      return;
    }

    case "messages.update": {
      const updates = normalizeEvolutionMessagesUpdate(envelope.data);
      if (updates.length === 0) return;

      const stillValid = await verifyActiveConnectionLocked({
        organizationId,
        ...verificationParams,
      });
      if (!stillValid) return;

      let firstDeferredError: MissingTargetMessageError | null = null;
      for (const item of updates) {
        const candidates = evolutionCandidateMessageIds(organizationId, item.keyId);
        let matchedAny = false;
        let lastMissing: MissingTargetMessageError | null = null;

        for (const id of candidates) {
          try {
            await applyStatusUpdate(
              organizationId,
              {
                id,
                status: item.status,
                timestamp: item.timestamp,
              },
              { throwIfMissing: deferMissingTarget }
            );
            matchedAny = true;
          } catch (err) {
            if (err instanceof MissingTargetMessageError) {
              lastMissing = err;
              continue;
            }
            throw err;
          }
        }

        if (!matchedAny && deferMissingTarget && lastMissing) {
          firstDeferredError ??= lastMissing;
        }
      }

      if (firstDeferredError) {
        throw firstDeferredError;
      }
      return;
    }

    case "messages.edited": {
      const edits = normalizeEvolutionMessagesEdited(envelope.data);
      if (edits.length === 0) return;

      const stillValid = await verifyActiveConnectionLocked({
        organizationId,
        ...verificationParams,
      });
      if (!stillValid) return;

      let firstDeferredError: MissingTargetMessageError | null = null;
      for (const edit of edits) {
        try {
          await aplicarEdicionWhatsApp({
            organizationId,
            targetWaMessageIds: evolutionCandidateMessageIds(
              organizationId,
              edit.targetKeyId
            ),
            texto: edit.texto,
            esPie: edit.esPie,
            fecha: edit.fecha,
            quien: edit.fromMe
              ? { tipo: "negocio" }
              : { tipo: "cliente", actorIdentity: edit.identity },
            logId: edit.keyId,
            throwIfMissing: deferMissingTarget,
          });
        } catch (err) {
          if (err instanceof MissingTargetMessageError && deferMissingTarget) {
            firstDeferredError ??= err;
            continue;
          }
          throw err;
        }
      }

      if (firstDeferredError) {
        throw firstDeferredError;
      }
      return;
    }

    case "connection.update": {
      const patch = normalizeEvolutionConnectionUpdate(envelope.data);
      if (!patch) return;

      const updated = await getDb().transaction(async (tx) => {
        await acquireOrgLockInTx(tx, organizationId);
        const current = await getEvolutionCredentialsByInstanceName(envelope.instance, tx);
        if (!current || !matchesVerifiedConnection(current, verificationParams)) {
          return null;
        }

        if (eventTimestamp) {
          const eventMs = eventTimestamp.getTime();
          if (eventMs < current.createdAt.getTime()) {
            return null;
          }
          const lastKnownMs = lastConnectionEventAtByCredId.get(current.id);
          if (lastKnownMs !== undefined && eventMs < lastKnownMs) {
            return null;
          }
          lastConnectionEventAtByCredId.set(current.id, eventMs);
        }

        await updateEvolutionConnectionState(organizationId, patch, tx);
        return {
          status: patch.status,
          phoneNumber: patch.phoneNumber ?? current.phoneNumber ?? null,
          profileName: current.profileName ?? null,
        };
      });
      if (updated) {
        publish(organizationId, {
          type: "whatsapp.connection",
          data: updated,
        });
      }
      return;
    }

    case "qrcode.updated": {
      // Validación segura sin registrar base64, códigos ni secretos en logs.
      normalizeEvolutionQrUpdate(envelope.data);
      return;
    }

    case "contacts.upsert":
    case "contacts.update": {
      const contacts = normalizeEvolutionContacts(envelope.data);
      const validContacts = contacts.filter(
        (item) => item.identity.phone || item.identity.profileName
      );
      if (validContacts.length === 0) return;

      const stillValid = await verifyActiveConnectionLocked({
        organizationId,
        ...verificationParams,
      });
      if (!stillValid) return;

      for (const item of validContacts) {
        await getOrCreateContactByIdentity(organizationId, item.identity);
      }
      return;
    }
  }
}
