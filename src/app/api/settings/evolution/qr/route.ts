import { apiError, withAuth } from "@/lib/api";
import { canConfigure } from "@/lib/auth/roles";
import { isEvolutionConfigured } from "@/server/evolution/config";
import { evolutionDisabledResponse } from "@/server/evolution/flag";
import {
  EvolutionServiceError,
  getEvolutionQrForOrg,
} from "@/server/evolution/instances";

export const dynamic = "force-dynamic";

const QR_NO_STORE = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
  Pragma: "no-cache",
};

/**
 * 076 — Solicita el código QR (o `pairingCode` opcional con `?phone=...`) para
 * vincular la instancia Evolution de la organización.
 */
export const GET = withAuth(async (session, req: Request) => {
  if (!isEvolutionConfigured()) return evolutionDisabledResponse();
  if (!canConfigure(session.role)) {
    return apiError(
      403,
      "forbidden",
      "Solo quien administra la cuenta puede solicitar el código QR."
    );
  }

  const phoneParam = new URL(req.url, "http://localhost").searchParams
    .get("phone")
    ?.trim();
  if (phoneParam !== undefined && phoneParam !== "" && !/^\d{7,15}$/.test(phoneParam)) {
    return apiError(
      422,
      "invalid_query",
      "El parámetro phone debe contener entre 7 y 15 dígitos"
    );
  }

  try {
    const qr = await getEvolutionQrForOrg(session.organizationId, {
      phone: phoneParam || undefined,
    });
    return Response.json(qr, { headers: QR_NO_STORE });
  } catch (err) {
    if (err instanceof EvolutionServiceError) {
      return apiError(err.status, err.code, err.message);
    }
    throw err;
  }
});
