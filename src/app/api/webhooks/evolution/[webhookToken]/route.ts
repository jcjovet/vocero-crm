import { getEnv } from "@/lib/env";
import { getEvolutionCredentialsByInstanceName } from "@/server/evolution/credentials";
import { evolutionEnabled } from "@/server/evolution/flag";
import {
  attachVerifiedEvolutionAuthMeta,
  evolutionWebhookEnvelopeSchema,
  extractPayloadInstanceId,
  PayloadTooLargeError,
  readBoundedRawBody,
  sanitizeEvolutionWebhookPayload,
  verifyEvolutionDeliverySecret,
} from "@/server/evolution/webhook-auth";
import { isValidWebhookToken } from "@/server/inbox/webhook";
import { recibirEvento } from "@/server/webhooks/recibir";

/**
 * 076 — Webhook público de Evolution API v2.3.7.
 *
 * Capas de autenticación y aislamiento:
 * 1. Bandera `EVOLUTION=on` obligatoria (si está apagada -> 404 sin cuerpo).
 * 2. Segmento `[webhookToken]` validado en tiempo constante contra
 *    `EVOLUTION_WEBHOOK_TOKEN` (jamás reutiliza tokens de Meta ni `EVOLUTION_API_KEY`).
 *    Importante: el proxy inverso debe redactar o excluir el segmento secreto
 *    de los access logs para evitar filtrar `webhookToken`.
 * 3. Límite de tamaño de cuerpo (`1 MiB`) y validación estricta de JSON/envelope.
 * 4. Resolución de organización exclusivamente por `instanceName` en
 *    `evolution_credentials` y validación en tiempo constante del secreto
 *    individual (`x-vocero-webhook-secret` o `Authorization: Bearer`).
 * 5. Sanitización por lista blanca antes de persistir (nunca persiste `apikey`,
 *    `destination`, `server_url`, cabeceras, QR/base64, ni llaves descargables)
 *    y agregado de identidad verificada `_voceroAuth` en servidor.
 * 6. Persistencia durable en `webhook_event` vía `recibirEvento("evolution", ...)`
 *    antes de responder `200` (o `503` si falla Postgres).
 */
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ webhookToken: string }> };

export async function POST(req: Request, { params }: Params) {
  if (!evolutionEnabled()) {
    return new Response(null, { status: 404 });
  }

  const { webhookToken } = await params;
  const env = getEnv();
  const expectedRouteToken = env.EVOLUTION_WEBHOOK_TOKEN?.trim() ?? "";
  if (!isValidWebhookToken(webhookToken, expectedRouteToken)) {
    return new Response(null, { status: 404 });
  }

  let rawBody: string;
  try {
    rawBody = await readBoundedRawBody(req);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return Response.json({ received: false }, { status: 413 });
    }
    return Response.json({ received: false }, { status: 400 });
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    return Response.json({ received: false }, { status: 400 });
  }

  const envelopeResult = evolutionWebhookEnvelopeSchema.safeParse(parsedJson);
  if (!envelopeResult.success) {
    return Response.json({ received: false }, { status: 400 });
  }
  const envelope = envelopeResult.data;

  let creds: Awaited<ReturnType<typeof getEvolutionCredentialsByInstanceName>>;
  try {
    creds = await getEvolutionCredentialsByInstanceName(envelope.instance);
  } catch {
    console.error("[evolution-webhook] error consultando credenciales de instancia");
    return Response.json({ received: false }, { status: 503 });
  }

  const secretOk = verifyEvolutionDeliverySecret(
    req.headers,
    creds?.webhookSecret ?? null
  );
  if (!creds || !secretOk) {
    return Response.json({ received: false }, { status: 401 });
  }

  const payloadInstanceId = extractPayloadInstanceId(envelope);
  if (payloadInstanceId && creds.instanceId && payloadInstanceId !== creds.instanceId) {
    return Response.json({ received: false }, { status: 401 });
  }

  // Sanitiza el sobre ANTES de persistir para garantizar que ningún secreto
  // (`apikey`, tokens, `destination`, `server_url`, QR/base64, `mediaKey`) llegue
  // a `webhook_event.payload`, y adjunta la identidad verificada en servidor.
  const sanitizedPayload = sanitizeEvolutionWebhookPayload(envelope);
  const securedPayload = attachVerifiedEvolutionAuthMeta(sanitizedPayload, {
    credentialId: creds.id,
    organizationId: creds.organizationId,
    instanceName: creds.instanceName,
    instanceId: creds.instanceId ?? payloadInstanceId ?? null,
    receivedAt: new Date().toISOString(),
  });

  // `rawBody` solo se usa en memoria para `huellaDe(rawBody)` (dedup SHA-256).
  return recibirEvento("evolution", securedPayload, rawBody, "evolution-webhook");
}
