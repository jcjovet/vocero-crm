import { apiError, withAuth } from "@/lib/api";
import { isEvolutionConfigured } from "@/server/evolution/config";
import { evolutionDisabledResponse } from "@/server/evolution/flag";
import {
  EvolutionServiceError,
  syncEvolutionStatusForOrg,
} from "@/server/evolution/instances";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * 076 — Consulta el estado en vivo en Evolution API y lo sincroniza en
 * `evolution_credentials`.
 */
export const GET = withAuth(async (session) => {
  if (!isEvolutionConfigured()) return evolutionDisabledResponse();

  try {
    const result = await syncEvolutionStatusForOrg(session.organizationId);
    return Response.json(result, { headers: NO_STORE });
  } catch (err) {
    if (err instanceof EvolutionServiceError) {
      return apiError(err.status, err.code, err.message);
    }
    throw err;
  }
});
