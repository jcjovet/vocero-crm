import { apiError, withAuth } from "@/lib/api";
import { canConfigure } from "@/lib/auth/roles";
import { isEvolutionConfigured } from "@/server/evolution/config";
import { syncEvolutionContactsForOrg } from "@/server/evolution/contacts-sync";
import { evolutionDisabledResponse } from "@/server/evolution/flag";
import { EvolutionServiceError } from "@/server/evolution/instances";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * 076 (Fase 5) — Sincroniza contactos de WhatsApp desde la instancia Evolution
 * conectada de la organización actual. Nunca recibe organizationId ni
 * instanceName del navegador.
 */
export const POST = withAuth(async (session) => {
  if (!isEvolutionConfigured()) return evolutionDisabledResponse();
  if (!canConfigure(session.role)) {
    return apiError(
      403,
      "forbidden",
      "Solo quien administra la cuenta puede sincronizar contactos desde Evolution."
    );
  }

  try {
    const summary = await syncEvolutionContactsForOrg(session.organizationId);
    return Response.json(summary, { headers: NO_STORE });
  } catch (err) {
    if (err instanceof EvolutionServiceError) {
      return apiError(err.status, err.code, err.message);
    }
    throw err;
  }
});
