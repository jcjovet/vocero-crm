import { getEvolutionConnectionSummary, type EvolutionConnectionSummary } from "./credentials";
import { isEvolutionConfigured } from "./config";
import { isOwnedEvolutionInstance } from "./instances";
import { getDb, schema } from "@/lib/db";
import { scoped } from "@/lib/db/tenant";

/** Motivo informativo de bloqueo; el transporte mantiene su propia guarda. */
export function evolutionSendBlockedReason(
  organizationId: string,
  evo: Pick<EvolutionConnectionSummary, "status" | "instanceName">,
  hasMeta: boolean
): string | null {
  if (hasMeta) return "Hay un conflicto entre Meta y Evolution. Resuélvelo en Ajustes → WhatsApp.";
  if (!isEvolutionConfigured()) return "Evolution API está desactivado o no configurado. Revisa los ajustes del servidor.";
  if (!isOwnedEvolutionInstance(evo.instanceName, organizationId)) {
    return "No se pudo verificar la identidad de la instancia Evolution.";
  }
  if (evo.status !== "connected") return "Evolution API no está conectado. Vincula WhatsApp en Ajustes → WhatsApp.";
  return null;
}

export async function whatsappUiConnection(organizationId: string): Promise<{
  provider: "meta" | "evolution";
  blockedReason: string | null;
}> {
  const evo = await getEvolutionConnectionSummary(organizationId);
  if (!evo) return { provider: "meta", blockedReason: null };
  const [meta] = await getDb().select({ id: schema.metaCredentials.id })
    .from(schema.metaCredentials)
    .where(scoped(schema.metaCredentials.organizationId, organizationId))
    .limit(1);
  return {
    provider: "evolution",
    blockedReason: evolutionSendBlockedReason(organizationId, evo, Boolean(meta)),
  };
}
