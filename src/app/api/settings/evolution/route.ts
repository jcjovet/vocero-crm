import { withAuth } from "@/lib/api";
import { isEvolutionConfigured } from "@/server/evolution/config";
import { evolutionDisabledResponse } from "@/server/evolution/flag";
import { getEvolutionInstanceInfo } from "@/server/evolution/instances";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * 076 — Estado sanitario de la conexión Evolution de la organización.
 * Nunca devuelve secretos, tokens ni campos de cifrado.
 */
export const GET = withAuth(async (session) => {
  if (!isEvolutionConfigured()) return evolutionDisabledResponse();

  const summary = await getEvolutionInstanceInfo(session.organizationId);
  return Response.json(
    {
      available: true,
      connection: summary
        ? {
            instanceName: summary.instanceName,
            phoneNumber: summary.phoneNumber,
            profileName: summary.profileName,
            status: summary.status,
            createdAt: summary.createdAt.toISOString(),
          }
        : null,
    },
    { headers: NO_STORE }
  );
});
