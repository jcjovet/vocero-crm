import { z } from "zod";
import { apiError, withAuth } from "@/lib/api";
import { canConfigure } from "@/lib/auth/roles";
import { isEvolutionConfigured } from "@/server/evolution/config";
import { evolutionDisabledResponse } from "@/server/evolution/flag";
import {
  createEvolutionInstanceForOrg,
  deleteEvolutionInstanceForOrg,
  EvolutionServiceError,
} from "@/server/evolution/instances";

export const dynamic = "force-dynamic";

const NO_STORE = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
  Pragma: "no-cache",
};

const createSchema = z.object({
  phoneNumber: z
    .string()
    .trim()
    .regex(/^\d{7,15}$/, "El número debe tener entre 7 y 15 dígitos")
    .optional(),
});

/**
 * 076 — Crea la instancia aislada de Evolution para la organización de la
 * sesión y devuelve el estado inicial (y QR temporal si vino en la creación).
 */
export const POST = withAuth(async (session, req: Request) => {
  if (!isEvolutionConfigured()) return evolutionDisabledResponse();
  if (!canConfigure(session.role)) {
    return apiError(
      403,
      "forbidden",
      "Solo quien administra la cuenta puede conectar Evolution."
    );
  }

  let rawBody: unknown = {};
  const text = await req.text();
  if (text.trim()) {
    try {
      rawBody = JSON.parse(text);
    } catch {
      return apiError(422, "invalid_body", "El body debe ser JSON válido");
    }
  }

  const parsed = createSchema.safeParse(rawBody);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
      .join("; ");
    return apiError(422, "invalid_body", detail);
  }

  try {
    const created = await createEvolutionInstanceForOrg(session.organizationId, {
      phoneNumber: parsed.data.phoneNumber,
    });
    return Response.json(
      {
        ok: true,
        instanceName: created.instanceName,
        status: created.status,
        qr: created.qr
          ? {
              base64: created.qr.base64,
              code: created.qr.code,
              pairingCode: created.qr.pairingCode,
            }
          : null,
      },
      { status: 201, headers: NO_STORE }
    );
  } catch (err) {
    if (err instanceof EvolutionServiceError) {
      return apiError(err.status, err.code, err.message);
    }
    throw err;
  }
});

/**
 * 076 — Cierra sesión y elimina las credenciales Evolution de la organización,
 * conservando contactos, conversaciones y leads. Idempotente.
 */
export const DELETE = withAuth(async (session, req: Request) => {
  if (!isEvolutionConfigured()) return evolutionDisabledResponse();
  if (!canConfigure(session.role)) {
    return apiError(
      403,
      "forbidden",
      "Solo quien administra la cuenta puede desconectar Evolution."
    );
  }

  const deleteRemoteParam = new URL(req.url, "http://localhost").searchParams.get(
    "deleteRemote"
  );
  const deleteRemote = deleteRemoteParam !== "false";

  try {
    await deleteEvolutionInstanceForOrg(session.organizationId, { deleteRemote });
    return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof EvolutionServiceError) {
      return apiError(err.status, err.code, err.message);
    }
    throw err;
  }
});
