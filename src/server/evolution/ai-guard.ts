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
  opts: { requireConnected?: boolean } = {}
): Promise<
  | { allowed: true; hasEvolution: boolean }
  | { allowed: false; reason: EvolutionAiBlockReason; message: string }
> {
  const evo = await getEvolutionConnectionSummary(organizationId);
  if (!evo) {
    return { allowed: true, hasEvolution: false };
  }
  if (!evolutionEnabled()) {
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
  return { allowed: true, hasEvolution: true };
}

export async function assertEvolutionAiAllowed(
  organizationId: string,
  opts: { requireConnected?: boolean } = {}
): Promise<void> {
  const check = await inspectEvolutionAiGate(organizationId, opts);
  if (!check.allowed) {
    throw new EvolutionAiDisabledError(check.reason, check.message);
  }
}
