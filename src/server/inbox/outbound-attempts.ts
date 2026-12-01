import { createHash } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { getDb, schema } from "@/lib/db";
import { newId } from "@/lib/db/ids";
import { scoped } from "@/lib/db/tenant";
import { ENVIO_INCIERTO_AVISO, SendError } from "@/server/inbox/send-error";

/**
 * 076 (Fase 4.1) — Máquina de estados y bitácora write-ahead para intentos
 * salientes (`whatsapp_outbound_attempts`).
 *
 * Política de retención y limpieza segura:
 * - Estados terminales resueltos (`persisted`, `failed_definitive`,
 *   `reconciled_by_webhook`) pueden purgarse tras una ventana amplia (p. ej. 30+
 *   días) una vez fuera de la ventana de duplicados o auditoría.
 * - Intentos `uncertain`, `accepted`, `pending_send` o `sending` JAMÁS deben
 *   purgarse automáticamente mientras sigan protegiendo contra reenvíos
 *   duplicados o esperando reconciliación humana / por webhook.
 */

export type OutboundAttemptStatus =
  typeof schema.whatsappOutboundAttempt.$inferSelect.status;

export type OutboundAttemptRow =
  typeof schema.whatsappOutboundAttempt.$inferSelect;

export const VALID_ATTEMPT_TRANSITIONS: Record<
  OutboundAttemptStatus,
  readonly OutboundAttemptStatus[]
> = {
  pending_send: ["sending", "failed_definitive", "uncertain"],
  sending: [
    "accepted",
    "persisted",
    "failed_definitive",
    "uncertain",
    "reconciled_by_webhook",
  ],
  accepted: ["persisted", "reconciled_by_webhook"],
  uncertain: ["persisted", "reconciled_by_webhook", "failed_definitive"],
  persisted: [],
  failed_definitive: [],
  reconciled_by_webhook: [],
};

export function canTransitionAttemptStatus(
  from: OutboundAttemptStatus,
  to: OutboundAttemptStatus
): boolean {
  return VALID_ATTEMPT_TRANSITIONS[from].includes(to);
}

export function assertValidAttemptTransition(
  from: OutboundAttemptStatus,
  to: OutboundAttemptStatus
): void {
  if (!canTransitionAttemptStatus(from, to)) {
    throw new Error(
      `Transición inválida de intento saliente: ${from} -> ${to}`
    );
  }
}

export function isResolvedTerminalAttemptStatus(
  status: OutboundAttemptStatus
): boolean {
  return (
    status === "persisted" ||
    status === "failed_definitive" ||
    status === "reconciled_by_webhook"
  );
}

export const STALE_IN_FLIGHT_ATTEMPT_MS = 120_000;
let processBootAt = new Date();

export function setProcessBootAtForTests(date: Date): void {
  processBootAt = date;
}

export function getProcessBootAt(): Date {
  return processBootAt;
}

export function isAbandonedInFlightAttempt(
  attempt: Pick<OutboundAttemptRow, "status" | "updatedAt">,
  now: Date = new Date()
): boolean {
  if (attempt.status !== "pending_send" && attempt.status !== "sending") {
    return false;
  }
  if (attempt.updatedAt.getTime() < processBootAt.getTime()) {
    return true;
  }
  return now.getTime() - attempt.updatedAt.getTime() > STALE_IN_FLIGHT_ATTEMPT_MS;
}

export function sanitizeAttemptErrorMessage(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]")
    .replace(/apikey["':=\s]+[A-Za-z0-9._-]+/gi, "apikey [redacted]")
    .replace(/data:[^;]+;base64,[A-Za-z0-9+/=]+/gi, "[base64-redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/**
 * Aísla `Idempotency-Key` por organización (índice único) y por contexto autorizado
 * (`ui`, `v1`, `bot`, `forward`, `media`, etc.) para que dos superficies distintas
 * no colisionen accidentalmente.
 */
export function scopeClientIdempotencyKey(
  rawKey: string | null | undefined,
  authorizedContext: string
): string | null {
  const trimmed = rawKey?.trim();
  if (!trimmed) return null;
  if (trimmed.length > 128 || !/^[A-Za-z0-9_.:-]+$/.test(trimmed)) {
    throw new SendError(
      "meta_error",
      "Idempotency-Key inválida: usa 1 a 128 caracteres [A-Za-z0-9_.:-]"
    );
  }
  const safeCtx = authorizedContext.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 64);
  return `${safeCtx}:${trimmed}`;
}

export function buildOutboundPayloadHash(input: {
  organizationId: string;
  conversationId: string;
  recipient: string;
  operationKind: OutboundAttemptRow["operationKind"];
  origin: OutboundAttemptRow["origin"];
  text?: string | null;
  replyToWaMessageId?: string | null;
  mediaBytesDigest?: string | null;
  mimeType?: string | null;
  fileName?: string | null;
  caption?: string | null;
  voice?: boolean;
  sticker?: boolean;
  location?: {
    latitude: number;
    longitude: number;
    name?: string;
    address?: string;
  } | null;
  contacts?: Array<{ name: string; phone: string }> | null;
}): string {
  const canonical = JSON.stringify({
    organizationId: input.organizationId,
    conversationId: input.conversationId,
    recipient: input.recipient,
    operationKind: input.operationKind,
    origin: input.origin,
    text: input.text ?? null,
    replyToWaMessageId: input.replyToWaMessageId ?? null,
    mediaBytesDigest: input.mediaBytesDigest ?? null,
    mimeType: input.mimeType ?? null,
    fileName: input.fileName ?? null,
    caption: input.caption ?? null,
    voice: Boolean(input.voice),
    sticker: Boolean(input.sticker),
    location: input.location ?? null,
    contacts: input.contacts ?? null,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export function hashBufferSha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

export type PrepareAttemptDecision =
  | { kind: "execute"; attempt: OutboundAttemptRow }
  | {
      kind: "replay_persisted";
      attempt: OutboundAttemptRow;
      messageId: string;
    }
  | { kind: "complete_accepted"; attempt: OutboundAttemptRow };

type DbTx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

async function verifyMultiTenantLinksInTx(
  tx: DbTx,
  input: {
    organizationId: string;
    conversationId: string;
    evolutionCredentialId?: string | null;
    mediaAssetId?: string | null;
    dispatchId?: string | null;
  }
): Promise<void> {
  const [conv] = await tx
    .select({ id: schema.conversation.id })
    .from(schema.conversation)
    .where(
      scoped(
        schema.conversation.organizationId,
        input.organizationId,
        eq(schema.conversation.id, input.conversationId)
      )
    )
    .limit(1);
  if (!conv) {
    throw new SendError("meta_error", "Conversación fuera de organización");
  }

  if (input.evolutionCredentialId) {
    const [cred] = await tx
      .select({ id: schema.evolutionCredentials.id })
      .from(schema.evolutionCredentials)
      .where(
        scoped(
          schema.evolutionCredentials.organizationId,
          input.organizationId,
          eq(schema.evolutionCredentials.id, input.evolutionCredentialId)
        )
      )
      .limit(1);
    if (!cred) {
      throw new SendError("not_connected", "Credencial Evolution fuera de organización");
    }
  }

  if (input.mediaAssetId) {
    const [asset] = await tx
      .select({ id: schema.mediaAsset.id })
      .from(schema.mediaAsset)
      .where(
        scoped(
          schema.mediaAsset.organizationId,
          input.organizationId,
          eq(schema.mediaAsset.id, input.mediaAssetId)
        )
      )
      .limit(1);
    if (!asset) {
      throw new SendError("meta_error", "Adjunto multimedia fuera de organización");
    }
  }

  if (input.dispatchId) {
    const [dsp] = await tx
      .select({ id: schema.dispatch.id })
      .from(schema.dispatch)
      .where(
        scoped(
          schema.dispatch.organizationId,
          input.organizationId,
          eq(schema.dispatch.id, input.dispatchId),
          eq(schema.dispatch.conversationId, input.conversationId)
        )
      )
      .limit(1);
    if (!dsp) {
      throw new SendError("meta_error", "Despacho fuera de conversación u organización");
    }
  }
}

async function resolveExistingIdempotentAttempt(
  tx: DbTx,
  existing: OutboundAttemptRow,
  expected: {
    payloadHash: string;
    operationKind: OutboundAttemptRow["operationKind"];
    origin: OutboundAttemptRow["origin"];
  }
): Promise<PrepareAttemptDecision> {
  if (
    existing.payloadHash !== expected.payloadHash ||
    existing.operationKind !== expected.operationKind ||
    existing.origin !== expected.origin
  ) {
    throw new SendError(
      "idempotency_conflict",
      "La Idempotency-Key ya fue utilizada con un contenido u operación diferente",
      {
        attemptId: existing.id,
        messageId: existing.messageId ?? undefined,
        retryable: false,
      }
    );
  }

  if (
    (existing.status === "persisted" || existing.status === "reconciled_by_webhook") &&
    existing.messageId
  ) {
    return {
      kind: "replay_persisted",
      attempt: existing,
      messageId: existing.messageId,
    };
  }

  if (existing.status === "accepted") {
    return { kind: "complete_accepted", attempt: existing };
  }

  if (existing.status === "uncertain") {
    throw new SendError("uncertain_outcome", ENVIO_INCIERTO_AVISO, {
      attemptId: existing.id,
      messageId: existing.messageId ?? undefined,
      uncertain: true,
      retryable: false,
    });
  }

  if (existing.status === "failed_definitive") {
    const replayCode = (existing.errorCode as SendError["code"]) || "meta_error";
    throw new SendError(
      replayCode,
      existing.errorMessage || "El intento previo fue rechazado por el proveedor",
      {
        attemptId: existing.id,
        messageId: existing.messageId ?? undefined,
        retryable: false,
      }
    );
  }

  // `pending_send` o `sending`: si quedó abandonado tras reinicio o excedió TTL, promover a `uncertain`.
  if (isAbandonedInFlightAttempt(existing)) {
    const updated = await tx
      .update(schema.whatsappOutboundAttempt)
      .set({
        status: "uncertain",
        errorCode: "abandoned_in_flight",
        errorMessage: ENVIO_INCIERTO_AVISO,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.whatsappOutboundAttempt.id, existing.id),
          inArray(schema.whatsappOutboundAttempt.status, ["pending_send", "sending"])
        )
      )
      .returning();
    const row = updated[0] ?? existing;
    throw new SendError("uncertain_outcome", ENVIO_INCIERTO_AVISO, {
      attemptId: row.id,
      messageId: row.messageId ?? undefined,
      uncertain: true,
      retryable: false,
    });
  }

  throw new SendError(
    "attempt_in_progress",
    "Ya existe un envío idéntico en curso para esta solicitud",
    {
      attemptId: existing.id,
      retryable: false,
    }
  );
}

/**
 * Fase pre-red (transacción corta + COMMIT antes de tocar Evolution API):
 * 1. Valida pertenencia multi-tenant.
 * 2. Verifica idempotencia por `Idempotency-Key` (o bloqueo conservador sin clave).
 * 3. Inserta `pending_send` y confirma COMMIT.
 * 4. Reclama atómicamente `pending_send -> sending`.
 */
export async function prepareAndClaimEvolutionAttempt(input: {
  organizationId: string;
  conversationId: string;
  evolutionCredentialId: string;
  evolutionGenerationId: string;
  evolutionInstanceId: string | null;
  clientIdempotencyKey: string | null;
  origin: OutboundAttemptRow["origin"];
  operationKind: OutboundAttemptRow["operationKind"];
  payloadHash: string;
  mediaAssetId?: string | null;
  dispatchId?: string | null;
}): Promise<PrepareAttemptDecision> {
  const db = getDb();

  const preCommit = await db.transaction(async (tx) => {
    await verifyMultiTenantLinksInTx(tx, {
      organizationId: input.organizationId,
      conversationId: input.conversationId,
      evolutionCredentialId: input.evolutionCredentialId,
      mediaAssetId: input.mediaAssetId,
      dispatchId: input.dispatchId,
    });

    if (input.clientIdempotencyKey) {
      const [existing] = await tx
        .select()
        .from(schema.whatsappOutboundAttempt)
        .where(
          scoped(
            schema.whatsappOutboundAttempt.organizationId,
            input.organizationId,
            eq(schema.whatsappOutboundAttempt.conversationId, input.conversationId),
            eq(
              schema.whatsappOutboundAttempt.clientIdempotencyKey,
              input.clientIdempotencyKey
            )
          )
        )
        .limit(1);
      if (existing) {
        return resolveExistingIdempotentAttempt(tx, existing, {
          payloadHash: input.payloadHash,
          operationKind: input.operationKind,
          origin: input.origin,
        });
      }
    } else {
      // Sin Idempotency-Key: proteger contra reenvío de intentos no resueltos o inciertos idénticos.
      const unresolved = await tx
        .select()
        .from(schema.whatsappOutboundAttempt)
        .where(
          scoped(
            schema.whatsappOutboundAttempt.organizationId,
            input.organizationId,
            eq(schema.whatsappOutboundAttempt.conversationId, input.conversationId),
            eq(schema.whatsappOutboundAttempt.payloadHash, input.payloadHash),
            inArray(schema.whatsappOutboundAttempt.status, [
              "pending_send",
              "sending",
              "accepted",
              "uncertain",
            ])
          )
        )
        .orderBy(desc(schema.whatsappOutboundAttempt.createdAt))
        .limit(1);
      const blocker = unresolved[0];
      if (blocker) {
        if (blocker.status === "accepted") {
          return { kind: "complete_accepted" as const, attempt: blocker };
        }
        if (isAbandonedInFlightAttempt(blocker)) {
          await tx
            .update(schema.whatsappOutboundAttempt)
            .set({
              status: "uncertain",
              errorCode: "abandoned_in_flight",
              errorMessage: ENVIO_INCIERTO_AVISO,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(schema.whatsappOutboundAttempt.id, blocker.id),
                inArray(schema.whatsappOutboundAttempt.status, [
                  "pending_send",
                  "sending",
                ])
              )
            );
        }
        if (blocker.status === "uncertain" || isAbandonedInFlightAttempt(blocker)) {
          throw new SendError("uncertain_outcome", ENVIO_INCIERTO_AVISO, {
            attemptId: blocker.id,
            messageId: blocker.messageId ?? undefined,
            uncertain: true,
            retryable: false,
          });
        }
        throw new SendError(
          "attempt_in_progress",
          "Ya existe un envío idéntico en curso para esta conversación",
          {
            attemptId: blocker.id,
            retryable: false,
          }
        );
      }
    }

    const attemptId = newId("whatsappOutboundAttempt");
    const inserted = await tx
      .insert(schema.whatsappOutboundAttempt)
      .values({
        id: attemptId,
        organizationId: input.organizationId,
        conversationId: input.conversationId,
        providerKind: "evolution",
        evolutionCredentialId: input.evolutionCredentialId,
        evolutionGenerationId: input.evolutionGenerationId,
        evolutionInstanceId: input.evolutionInstanceId,
        clientIdempotencyKey: input.clientIdempotencyKey,
        origin: input.origin,
        operationKind: input.operationKind,
        payloadHash: input.payloadHash,
        mediaAssetId: input.mediaAssetId ?? null,
        dispatchId: input.dispatchId ?? null,
        status: "pending_send",
        resolvedAt: null,
      })
      .onConflictDoNothing({
        target: [
          schema.whatsappOutboundAttempt.organizationId,
          schema.whatsappOutboundAttempt.conversationId,
          schema.whatsappOutboundAttempt.clientIdempotencyKey,
        ],
        where: isNotNull(schema.whatsappOutboundAttempt.clientIdempotencyKey),
      })
      .returning();

    const created = inserted[0];
    if (!created && input.clientIdempotencyKey) {
      // Carrera concurrente entre dos conexiones: leer fila ganadora y resolver.
      const [winner] = await tx
        .select()
        .from(schema.whatsappOutboundAttempt)
        .where(
          scoped(
            schema.whatsappOutboundAttempt.organizationId,
            input.organizationId,
            eq(schema.whatsappOutboundAttempt.conversationId, input.conversationId),
            eq(
              schema.whatsappOutboundAttempt.clientIdempotencyKey,
              input.clientIdempotencyKey
            )
          )
        )
        .limit(1);
      if (winner) {
        return resolveExistingIdempotentAttempt(tx, winner, {
          payloadHash: input.payloadHash,
          operationKind: input.operationKind,
          origin: input.origin,
        });
      }
    }
    if (!created) {
      throw new SendError(
        "meta_unavailable",
        "No se pudo registrar el intento saliente en PostgreSQL"
      );
    }

    return { kind: "claim" as const, attempt: created };
  });

  if (preCommit.kind !== "claim") {
    return preCommit;
  }

  // Paso 4: reclamo atómico exclusivo fuera de la transacción de registro previo.
  const claimed = await db
    .update(schema.whatsappOutboundAttempt)
    .set({ status: "sending", updatedAt: new Date() })
    .where(
      and(
        eq(schema.whatsappOutboundAttempt.id, preCommit.attempt.id),
        eq(schema.whatsappOutboundAttempt.status, "pending_send")
      )
    )
    .returning();
  const claimedRow = claimed[0];
  if (!claimedRow) {
    throw new SendError(
      "attempt_in_progress",
      "Otro proceso reclamó simultáneamente este intento saliente",
      { attemptId: preCommit.attempt.id, retryable: false }
    );
  }

  return { kind: "execute", attempt: claimedRow };
}

/**
 * Transacción corta independiente inmediata tras recibir `key.id` de Evolution,
 * antes de escrituras locales más complejas (`persistOutbound`).
 */
export async function markAttemptAccepted(
  attemptId: string,
  input: {
    organizationId: string;
    waMessageId: string;
    httpStatus?: number;
  }
): Promise<OutboundAttemptRow | null> {
  const rows = await getDb()
    .update(schema.whatsappOutboundAttempt)
    .set({
      status: "accepted",
      waMessageId: input.waMessageId,
      httpStatus: input.httpStatus ?? 201,
      errorCode: null,
      errorMessage: null,
      resolvedAt: null,
      updatedAt: new Date(),
    })
    .where(
      scoped(
        schema.whatsappOutboundAttempt.organizationId,
        input.organizationId,
        eq(schema.whatsappOutboundAttempt.id, attemptId),
        inArray(schema.whatsappOutboundAttempt.status, ["sending", "uncertain"])
      )
    )
    .returning();
  return rows[0] ?? null;
}

export async function markAttemptPersistedInTx(
  tx: DbTx,
  attemptId: string,
  input: {
    organizationId: string;
    messageId: string;
    waMessageId: string;
  }
): Promise<OutboundAttemptRow | null> {
  const now = new Date();
  const rows = await tx
    .update(schema.whatsappOutboundAttempt)
    .set({
      status: "persisted",
      messageId: input.messageId,
      waMessageId: input.waMessageId,
      errorCode: null,
      errorMessage: null,
      resolvedAt: now,
      updatedAt: now,
    })
    .where(
      scoped(
        schema.whatsappOutboundAttempt.organizationId,
        input.organizationId,
        eq(schema.whatsappOutboundAttempt.id, attemptId),
        inArray(schema.whatsappOutboundAttempt.status, [
          "accepted",
          "sending",
          "uncertain",
        ])
      )
    )
    .returning();
  return rows[0] ?? null;
}

export async function markAttemptUncertain(
  attemptId: string,
  input: {
    organizationId: string;
    messageId?: string | null;
    errorCode?: string | null;
    errorMessage: string;
    httpStatus?: number | null;
  }
): Promise<OutboundAttemptRow | null> {
  const rows = await getDb()
    .update(schema.whatsappOutboundAttempt)
    .set({
      status: "uncertain",
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      errorCode: input.errorCode ?? "uncertain_outcome",
      errorMessage: sanitizeAttemptErrorMessage(input.errorMessage),
      httpStatus: input.httpStatus ?? null,
      resolvedAt: null,
      updatedAt: new Date(),
    })
    .where(
      scoped(
        schema.whatsappOutboundAttempt.organizationId,
        input.organizationId,
        eq(schema.whatsappOutboundAttempt.id, attemptId),
        inArray(schema.whatsappOutboundAttempt.status, [
          "pending_send",
          "sending",
          "uncertain",
        ])
      )
    )
    .returning();
  return rows[0] ?? null;
}

export async function markAttemptFailedDefinitive(
  attemptId: string,
  input: {
    organizationId: string;
    messageId?: string | null;
    errorCode: string;
    errorMessage: string;
    httpStatus?: number | null;
  }
): Promise<OutboundAttemptRow | null> {
  const now = new Date();
  const rows = await getDb()
    .update(schema.whatsappOutboundAttempt)
    .set({
      status: "failed_definitive",
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      errorCode: input.errorCode,
      errorMessage: sanitizeAttemptErrorMessage(input.errorMessage),
      httpStatus: input.httpStatus ?? null,
      resolvedAt: now,
      updatedAt: now,
    })
    .where(
      scoped(
        schema.whatsappOutboundAttempt.organizationId,
        input.organizationId,
        eq(schema.whatsappOutboundAttempt.id, attemptId),
        inArray(schema.whatsappOutboundAttempt.status, [
          "pending_send",
          "sending",
        ])
      )
    )
    .returning();
  return rows[0] ?? null;
}

/**
 * Búsqueda exacta para correlación `fromMe` por `(organizationId, generationId, waMessageId)`.
 * Jamás correlaciona por texto, destinatario ni proximidad temporal.
 */
export async function findAttemptForEvolutionEcho(
  tx: DbTx,
  input: {
    organizationId: string;
    generationId: string | null;
    waMessageId: string;
  }
): Promise<OutboundAttemptRow | null> {
  const conditions = [
    eq(schema.whatsappOutboundAttempt.waMessageId, input.waMessageId),
  ];
  if (input.generationId) {
    conditions.push(
      eq(schema.whatsappOutboundAttempt.evolutionGenerationId, input.generationId)
    );
  }
  const [row] = await tx
    .select()
    .from(schema.whatsappOutboundAttempt)
    .where(scoped(schema.whatsappOutboundAttempt.organizationId, input.organizationId, ...conditions))
    .limit(1);
  return row ?? null;
}

export async function markAttemptReconciledByWebhookInTx(
  tx: DbTx,
  attemptId: string,
  input: {
    organizationId: string;
    messageId: string;
    waMessageId: string;
  }
): Promise<OutboundAttemptRow | null> {
  const now = new Date();
  const rows = await tx
    .update(schema.whatsappOutboundAttempt)
    .set({
      status: "reconciled_by_webhook",
      messageId: input.messageId,
      waMessageId: input.waMessageId,
      resolvedAt: now,
      updatedAt: now,
    })
    .where(
      scoped(
        schema.whatsappOutboundAttempt.organizationId,
        input.organizationId,
        eq(schema.whatsappOutboundAttempt.id, attemptId),
        inArray(schema.whatsappOutboundAttempt.status, [
          "sending",
          "accepted",
          "uncertain",
        ])
      )
    )
    .returning();
  return rows[0] ?? null;
}

/**
 * Devuelve un conjunto de `messageId` locales con intento en estado `uncertain`
 * para hidratar el DTO del hilo sin alterar tablas previas.
 */
export async function getUncertainAttemptByMessageIds(
  organizationId: string,
  messageIds: readonly string[]
): Promise<Map<string, { attemptId: string; hint: string }>> {
  const out = new Map<string, { attemptId: string; hint: string }>();
  if (messageIds.length === 0) return out;
  const rows = await getDb()
    .select({
      id: schema.whatsappOutboundAttempt.id,
      messageId: schema.whatsappOutboundAttempt.messageId,
    })
    .from(schema.whatsappOutboundAttempt)
    .where(
      scoped(
        schema.whatsappOutboundAttempt.organizationId,
        organizationId,
        inArray(schema.whatsappOutboundAttempt.messageId, [...messageIds]),
        eq(schema.whatsappOutboundAttempt.status, "uncertain")
      )
    );
  for (const r of rows) {
    if (r.messageId) {
      out.set(r.messageId, { attemptId: r.id, hint: ENVIO_INCIERTO_AVISO });
    }
  }
  return out;
}

export async function findAcceptedAttemptById(
  organizationId: string,
  attemptId: string
): Promise<OutboundAttemptRow | null> {
  const [row] = await getDb()
    .select()
    .from(schema.whatsappOutboundAttempt)
    .where(
      scoped(
        schema.whatsappOutboundAttempt.organizationId,
        organizationId,
        eq(schema.whatsappOutboundAttempt.id, attemptId),
        isNull(schema.whatsappOutboundAttempt.resolvedAt)
      )
    )
    .limit(1);
  return row ?? null;
}
