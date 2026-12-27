import { and, eq } from "drizzle-orm";
import { getDb, schema } from "@/lib/db";
import { resolveEvolutionRecipient } from "@/server/evolution/jid";
import { hasEvolutionQaScope, matchesEvolutionQaScope, readEvolutionQaScope } from "@/server/evolution/qa-scope";
import { getEvolutionConnectionSummary } from "@/server/evolution/credentials";
import { evolutionAutoReplyEnabled, evolutionEnabled } from "@/server/evolution/flag";

/**
 * 076 (Fase 4.1) — Guarda centralizada para impedir cualquier envío o acción
 * automática de IA sobre organizaciones Evolution mientras `EVOLUTION_AI_ENABLED`
 * no sea explícitamente `"on"`, o cuando `EVOLUTION=off`.
 *
 * Jamás hace fallback hacia Meta ni bloquea organizaciones Meta puras.
 */

export type EvolutionAiBlockReason =
  | "evolution_disabled"
  | "evolution_ai_disabled"
  | "evolution_not_connected";

export class EvolutionAiDisabledError extends Error {
  readonly reason: EvolutionAiBlockReason;

  constructor(reason: EvolutionAiBlockReason, message: string) {
    super(message);
    this.name = "EvolutionAiDisabledError";
    this.reason = reason;
  }
}

export async function inspectEvolutionAiGate(
  organizationId: string,
  opts: { requireConnected?: boolean; conversationId?: string } = {}
): Promise<
  | { allowed: true; hasEvolution: boolean; qaRecipient?: string }
  | { allowed: false; reason: EvolutionAiBlockReason; message: string }
> {
  const evo = await getEvolutionConnectionSummary(organizationId);
  if (!evo && !hasEvolutionQaScope()) {
    return { allowed: true, hasEvolution: false };
  }
  if (!evo || !evolutionEnabled()) {
    return {
      allowed: false,
      reason: "evolution_disabled",
      message: "Evolution API está deshabilitado en esta instancia",
    };
  }
  if (!evolutionAutoReplyEnabled()) {
    return {
      allowed: false,
      reason: "evolution_ai_disabled",
      message:
        "Las respuestas automáticas de IA para Evolution API están deshabilitadas",
    };
  }
  if (opts.requireConnected && evo.status !== "connected") {
    return {
      allowed: false,
      reason: "evolution_not_connected",
      message: "La sesión de WhatsApp en Evolution API no está conectada",
    };
  }
  const denied = {
    allowed: false as const, reason: "evolution_ai_disabled" as const,
    message: "La IA real está fuera del alcance autorizado de QA o en pausa",
  };
  const scope = readEvolutionQaScope();
  if (!scope || scope.org !== organizationId || scope.conversation !== opts.conversationId) return denied;
  const db = getDb();
  const [row] = await db.select({ conversation: schema.conversation, contact: schema.contact })
    .from(schema.conversation)
    .innerJoin(schema.contact, and(eq(schema.conversation.contactId, schema.contact.id),
      eq(schema.contact.organizationId, organizationId)))
    .where(and(eq(schema.conversation.organizationId, organizationId), eq(schema.conversation.id, scope.conversation)))
    .limit(1);
  if (!row) return denied;
  const resolved = resolveEvolutionRecipient(row.contact);
  if (!resolved.ok || !matchesEvolutionQaScope(scope, { ...row, recipient: resolved.number })) return denied;
  const [profile] = await db.select({ enabled: schema.agentProfile.enabled }).from(schema.agentProfile)
    .where(eq(schema.agentProfile.organizationId, organizationId)).limit(1);
  if (profile?.enabled !== true) return denied;
  return { allowed: true, hasEvolution: true, qaRecipient: resolved.number };
}

export async function assertEvolutionAiAllowed(
  organizationId: string,
  opts: { requireConnected?: boolean; conversationId?: string } = {}
): Promise<void> {
  const check = await inspectEvolutionAiGate(organizationId, opts);
  if (!check.allowed) {
    throw new EvolutionAiDisabledError(check.reason, check.message);
  }
}
