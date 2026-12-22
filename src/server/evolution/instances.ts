import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { getDb, schema } from "@/lib/db";
import { scoped } from "@/lib/db/tenant";
import { getEnv } from "@/lib/env";
import {
  connectInstance,
  createInstance,
  deleteInstance,
  EvolutionApiError,
  fetchInstanceByName,
  getConnectionState,
  logoutInstance,
  type EvolutionQrPayload,
  type RemoteInstanceInfo,
} from "./client";
import {
  deleteEvolutionCredentialsByOrg,
  getEvolutionConnectionSummary,
  insertEvolutionCredentials,
  updateEvolutionConnectionState,
  type EvolutionConnectionSummary,
  type EvolutionStatus,
} from "./credentials";
import { acquireOrgLockInTx } from "./tx-lock";
import { buildEvolutionWebhookConfig } from "./webhook-auth";

/**
 * 076 — Gestión de instancias de Evolution API v2 por organización.
 *
 * Responsabilidades:
 * - Generar `instanceName` determinista en el servidor ligado a `(despliegue, orgId)`.
 * - Generar secretos de webhook con `randomBytes`.
 * - Hacer cumplir exclusividad frente a `meta_credentials` (HTTP 409 `provider_already_connected`).
 * - Proteger creación/desconexión concurrentes por organización.
 * - Manejar fallos parciales entre Evolution API y PostgreSQL.
 */

export class EvolutionServiceError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "EvolutionServiceError";
    this.status = status;
    this.code = code;
  }
}

export type CreateEvolutionInstanceResult = {
  instanceName: string;
  status: EvolutionStatus;
  qr: EvolutionQrPayload | null;
};

export type EvolutionQrResult = {
  status: EvolutionStatus;
  base64: string | null;
  code: string | null;
  pairingCode: string | null;
};

export type EvolutionStatusSyncResult = {
  status: EvolutionStatus;
  rawState: string;
  phoneNumber: string | null;
  profileName: string | null;
};

export type DeleteEvolutionInstanceResult = {
  ok: true;
  existed: boolean;
  remoteDeleted: boolean;
};

const orgLocks = new Map<string, Promise<void>>();

/**
 * Serializa mutaciones de instancia por `organizationId` dentro del proceso
 * para evitar dobles creaciones en Evolution API ante clics o peticiones
 * simultáneas. La unicidad final en múltiples procesos la garantiza Postgres.
 */
export async function withOrgLock<T>(
  organizationId: string,
  fn: () => Promise<T>
): Promise<T> {
  const prev = orgLocks.get(organizationId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate);
  orgLocks.set(organizationId, chained);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (orgLocks.get(organizationId) === chained) {
      orgLocks.delete(organizationId);
    }
  }
}

/**
 * Genera el nombre único de instancia exclusivamente en el servidor.
 * Incluye un tag HMAC ligado a `ENCRYPTION_KEY` + `organizationId` para
 * identificar inequívocamente la pertenencia a esta organización y despliegue.
 */
export function buildEvolutionInstanceName(
  organizationId: string,
  deploymentKey: string = getEnv().ENCRYPTION_KEY
): string {
  const orgSlug =
    organizationId
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "")
      .slice(-8) || "org";
  const tag = createHmac("sha256", deploymentKey)
    .update(`vocero:evolution:instance:${organizationId}`)
    .digest("hex")
    .slice(0, 12);
  return `vocero_${orgSlug}_${tag}`;
}

export function isOwnedEvolutionInstance(
  instanceName: string,
  organizationId: string,
  deploymentKey: string = getEnv().ENCRYPTION_KEY
): boolean {
  const expected = buildEvolutionInstanceName(organizationId, deploymentKey);
  const a = Buffer.from(instanceName, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function generateEvolutionWebhookSecret(): string {
  return randomBytes(32).toString("hex");
}

function isUniqueViolation(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "23505";
}

function mapClientErrorToService(err: unknown, context: string): EvolutionServiceError {
  if (err instanceof EvolutionServiceError) return err;
  if (err instanceof EvolutionApiError) {
    if (err.code === "conflict") {
      return new EvolutionServiceError(
        409,
        "instance_conflict",
        "La instancia ya existe en el servidor Evolution sin credenciales locales registradas"
      );
    }
    return new EvolutionServiceError(
      503,
      "evolution_unavailable",
      `${context}: ${err.message}`
    );
  }
  return new EvolutionServiceError(
    503,
    "evolution_unavailable",
    `${context}: error inesperado al comunicarse con Evolution API`
  );
}

async function hasMetaConnection(
  organizationId: string,
  db: Pick<ReturnType<typeof getDb>, "select">
): Promise<boolean> {
  const rows = await db
    .select({ id: schema.metaCredentials.id })
    .from(schema.metaCredentials)
    .where(scoped(schema.metaCredentials.organizationId, organizationId))
    .limit(1);
  return rows.length > 0;
}

type RemoteOwnershipResult =
  | { status: "verified"; remote: RemoteInstanceInfo }
  | { status: "not_found" };

/**
 * Verificación obligatoria de propiedad remota (sin modo opt-out):
 * exige firma HMAC en `instanceName`, `instanceId` local no vacío, respuesta
 * válida de `GET /instance/fetchInstances` y coincidencia exacta de `instanceId`.
 * Solo retorna `{ status: "not_found" }` cuando Evolution confirma ausencia
 * (`404` o `200 []` sin coincidencia).
 */
export async function verifyRemoteOwnership(
  organizationId: string,
  instanceName: string,
  expectedInstanceId: string | null | undefined
): Promise<RemoteOwnershipResult> {
  if (!isOwnedEvolutionInstance(instanceName, organizationId)) {
    throw new EvolutionServiceError(
      409,
      "instance_ownership_mismatch",
      "La instancia registrada no corresponde al identificador seguro de esta organización"
    );
  }

  const localInstanceId = expectedInstanceId?.trim() ?? "";
  if (!localInstanceId) {
    throw new EvolutionServiceError(
      409,
      "remote_identity_unverified",
      "La instancia local no tiene instanceId registrado; requiere conciliación administrativa antes de operar remotamente"
    );
  }

  let remote: RemoteInstanceInfo | null;
  try {
    remote = await fetchInstanceByName(instanceName);
  } catch (err) {
    throw mapClientErrorToService(
      err,
      "No se pudo verificar la identidad de la instancia en Evolution"
    );
  }

  if (!remote) {
    return { status: "not_found" };
  }

  const remoteInstanceId = remote.instanceId?.trim() ?? "";
  if (!remoteInstanceId) {
    throw new EvolutionServiceError(
      503,
      "remote_identity_unverified",
      "Evolution API no devolvió instanceId para verificar la propiedad de la instancia"
    );
  }

  if (remoteInstanceId !== localInstanceId) {
    throw new EvolutionServiceError(
      409,
      "instance_ownership_mismatch",
      "El identificador remoto de la instancia no coincide con el registrado para esta organización"
    );
  }

  return { status: "verified", remote };
}

async function bestEffortRollbackRemote(
  instanceName: string,
  organizationId: string,
  expectedInstanceId: string | null | undefined
): Promise<void> {
  try {
    const ownership = await verifyRemoteOwnership(
      organizationId,
      instanceName,
      expectedInstanceId
    );
    if (ownership.status === "not_found") return;
    await deleteInstance(instanceName);
  } catch (err) {
    if (err instanceof EvolutionApiError && err.code === "not_found") return;
    console.warn(
      `[evolution] omitido o fallido rollback remoto seguro tras error previo al COMMIT (${organizationId})`
    );
  }
}

export async function getEvolutionInstanceInfo(
  organizationId: string
): Promise<EvolutionConnectionSummary | null> {
  return getEvolutionConnectionSummary(organizationId);
}

/**
 * Crea la instancia de la organización en Evolution API y persiste sus
 * credenciales cifradas. Protege exclusividad con Meta (`409
 * provider_already_connected`), concurrencia por organización y fallos
 * parciales entre Evolution API y PostgreSQL sin borrar remotamente ante
 * COMMIT incierto.
 */
export async function createEvolutionInstanceForOrg(
  organizationId: string,
  input: { phoneNumber?: string } = {}
): Promise<CreateEvolutionInstanceResult> {
  return withOrgLock(organizationId, async () => {
    const db = getDb();

    if (await hasMetaConnection(organizationId, db)) {
      throw new EvolutionServiceError(
        409,
        "provider_already_connected",
        "Desconecta WhatsApp Cloud API de Meta antes de conectar Evolution"
      );
    }

    const existing = await getEvolutionConnectionSummary(organizationId, db);
    if (existing) {
      throw new EvolutionServiceError(
        409,
        "already_exists",
        "La organización ya tiene una instancia de Evolution registrada"
      );
    }

    const instanceName = buildEvolutionInstanceName(organizationId);
    const webhookSecret = generateEvolutionWebhookSecret();

    // 076 Fase 6.2: configurar el webhook al crear la instancia, antes de
    // entregar el QR. Sin token de ruta no se puede recibir ningún evento.
    // La credencial se persiste antes de devolver el QR al usuario; un evento
    // prematuro nunca atraviesa la autenticación por secreto individual.
    const webhookToken = process.env.EVOLUTION_WEBHOOK_TOKEN?.trim();
    if (!webhookToken) {
      throw new EvolutionServiceError(
        503,
        "webhook_not_configured",
        "Configura EVOLUTION_WEBHOOK_TOKEN en el servidor antes de conectar WhatsApp"
      );
    }
    let webhook: ReturnType<typeof buildEvolutionWebhookConfig>;
    try {
      const appBaseUrl = getEnv().APP_BASE_URL;
      const url = new URL(appBaseUrl);
      if (url.username || url.password || url.search || url.hash) {
        throw new Error("URL no permitida");
      }
      webhook = buildEvolutionWebhookConfig({ appBaseUrl, webhookToken, webhookSecret });
    } catch {
      throw new EvolutionServiceError(
        503,
        "webhook_not_configured",
        "APP_BASE_URL no es válida para el webhook de Evolution"
      );
    }

    let remote;
    try {
      // La llamada remota corre FUERA de toda transacción de PostgreSQL.
      remote = await createInstance({
        instanceName,
        number: input.phoneNumber,
        webhook,
      });
    } catch (err) {
      // Re-evaluación no destructiva en Postgres: otro proceso pudo haber
      // completado la conexión de Meta o Evolution mientras corría el request.
      if (await hasMetaConnection(organizationId, db)) {
        throw new EvolutionServiceError(
          409,
          "provider_already_connected",
          "Desconecta WhatsApp Cloud API de Meta antes de conectar Evolution"
        );
      }
      if (await getEvolutionConnectionSummary(organizationId, db)) {
        throw new EvolutionServiceError(
          409,
          "already_exists",
          "La organización ya tiene una instancia de Evolution registrada"
        );
      }
      if (
        err instanceof EvolutionApiError &&
        (err.code === "timeout" || err.code === "network_error")
      ) {
        throw new EvolutionServiceError(
          503,
          "evolution_unavailable",
          "No se recibió confirmación de Evolution API; si la instancia alcanzó a crearse, verifica el estado antes de reintentar."
        );
      }
      throw mapClientErrorToService(err, "No se pudo crear la instancia en Evolution");
    }

    let insertReached = false;
    let insertRejected = false;
    let conflictWithoutRollback = false;
    try {
      await db.transaction(async (tx) => {
        const orgExists = await acquireOrgLockInTx(tx, organizationId);
        if (!orgExists) {
          throw new EvolutionServiceError(
            404,
            "organization_not_found",
            "Organización no encontrada"
          );
        }

        if (await hasMetaConnection(organizationId, tx)) {
          throw new EvolutionServiceError(
            409,
            "provider_already_connected",
            "Desconecta WhatsApp Cloud API de Meta antes de conectar Evolution"
          );
        }

        const raceExisting = await getEvolutionConnectionSummary(organizationId, tx);
        if (raceExisting) {
          conflictWithoutRollback = true;
          throw new EvolutionServiceError(
            409,
            "already_exists",
            "La organización ya tiene una instancia de Evolution registrada"
          );
        }

        insertReached = true;
        try {
          await insertEvolutionCredentials(
            {
              organizationId,
              instanceName,
              instanceId: remote.instanceId,
              phoneNumber: input.phoneNumber ?? null,
              token: remote.token,
              webhookSecret,
              status: "connecting",
            },
            tx
          );
        } catch (dbErr) {
          insertRejected = true;
          if (isUniqueViolation(dbErr)) {
            conflictWithoutRollback = true;
            throw new EvolutionServiceError(
              409,
              "already_exists",
              "La organización ya tiene una instancia de Evolution registrada"
            );
          }
          throw new EvolutionServiceError(
            503,
            "persistence_failed",
            "No se pudieron guardar las credenciales de Evolution; intenta de nuevo"
          );
        }
      });
    } catch (err) {
      if (conflictWithoutRollback) {
        throw err;
      }

      // Solo puede evaluarse rollback si el fallo ocurrió inequívocamente antes
      // de emitir COMMIT; aun así, siempre reconsultamos PostgreSQL primero.
      const preCommitFailure = !insertReached || insertRejected;

      let reconciled: EvolutionConnectionSummary | null;
      try {
        reconciled = await getEvolutionConnectionSummary(organizationId);
      } catch {
        throw new EvolutionServiceError(
          503,
          "persistence_uncertain",
          "No se pudo confirmar si el registro en PostgreSQL quedó guardado; no se eliminará la instancia remota automáticamente."
        );
      }

      if (reconciled) {
        if (remote.instanceId && reconciled.instanceId === remote.instanceId) {
          return {
            instanceName,
            status: reconciled.status,
            qr: remote.qrcode,
          };
        }
        throw new EvolutionServiceError(
          409,
          "already_exists",
          "La organización ya tiene una instancia de Evolution registrada"
        );
      }

      if (!preCommitFailure) {
        throw new EvolutionServiceError(
          503,
          "persistence_uncertain",
          "El resultado de COMMIT en PostgreSQL es incierto; no se eliminó la instancia remota. Verifica el estado antes de reintentar."
        );
      }

      await bestEffortRollbackRemote(instanceName, organizationId, remote.instanceId);
      if (err instanceof EvolutionServiceError) {
        throw err;
      }
      throw new EvolutionServiceError(
        503,
        "persistence_failed",
        "No se pudieron guardar las credenciales de Evolution; intenta de nuevo"
      );
    }

    return {
      instanceName,
      status: "connecting",
      qr: remote.qrcode,
    };
  });
}

async function updateStatusInLockedTx(
  organizationId: string,
  expected: Pick<EvolutionConnectionSummary, "instanceName" | "instanceId">,
  patch: { status: EvolutionStatus }
): Promise<void> {
  await getDb().transaction(async (tx) => {
    await acquireOrgLockInTx(tx, organizationId);
    const current = await getEvolutionConnectionSummary(organizationId, tx);
    if (
      !current ||
      current.instanceName !== expected.instanceName ||
      current.instanceId !== expected.instanceId
    ) {
      return;
    }
    await updateEvolutionConnectionState(organizationId, patch, tx);
  });
}

/**
 * Solicita un código QR (o `pairingCode` opcional) para la instancia de la
 * organización. Nunca registra el QR en logs.
 */
export async function getEvolutionQrForOrg(
  organizationId: string,
  opts: { phone?: string } = {}
): Promise<EvolutionQrResult> {
  return withOrgLock(organizationId, async () => {
    const summary = await getEvolutionConnectionSummary(organizationId);
    if (!summary) {
      throw new EvolutionServiceError(
        404,
        "not_connected",
        "No hay una instancia de Evolution conectada para esta organización"
      );
    }
    if (summary.status === "connected") {
      throw new EvolutionServiceError(
        409,
        "already_connected",
        "La instancia de Evolution ya está conectada"
      );
    }

    let qr;
    try {
      qr = await connectInstance(summary.instanceName, { number: opts.phone });
    } catch (err) {
      if (err instanceof EvolutionApiError && err.code === "not_found") {
        await updateStatusInLockedTx(organizationId, summary, {
          status: "reconnect_required",
        });
        throw new EvolutionServiceError(
          404,
          "not_connected",
          "La instancia ya no existe en el servidor Evolution"
        );
      }
      throw mapClientErrorToService(err, "No se pudo obtener el código QR");
    }

    if (qr.rawState?.toLowerCase() === "open") {
      await updateStatusInLockedTx(organizationId, summary, { status: "connected" });
      throw new EvolutionServiceError(
        409,
        "already_connected",
        "La instancia de Evolution ya está conectada"
      );
    }

    if (summary.status !== "connecting") {
      await updateStatusInLockedTx(organizationId, summary, { status: "connecting" });
    }

    return {
      status: "connecting",
      base64: qr.base64,
      code: qr.code,
      pairingCode: qr.pairingCode,
    };
  });
}

/**
 * Consulta en vivo el estado de conexión en Evolution API y lo sincroniza en
 * `evolution_credentials`.
 */
export async function syncEvolutionStatusForOrg(
  organizationId: string
): Promise<EvolutionStatusSyncResult> {
  return withOrgLock(organizationId, async () => {
    const summary = await getEvolutionConnectionSummary(organizationId);
    if (!summary) {
      throw new EvolutionServiceError(
        404,
        "not_connected",
        "No hay una instancia de Evolution registrada para esta organización"
      );
    }

    let state;
    try {
      state = await getConnectionState(summary.instanceName);
    } catch (err) {
      if (err instanceof EvolutionApiError && err.code === "not_found") {
        await updateStatusInLockedTx(organizationId, summary, {
          status: "reconnect_required",
        });
        return {
          status: "reconnect_required",
          rawState: "not_found",
          phoneNumber: summary.phoneNumber,
          profileName: summary.profileName,
        };
      }
      throw mapClientErrorToService(err, "No se pudo consultar el estado de Evolution");
    }

    await updateStatusInLockedTx(organizationId, summary, { status: state.status });

    return {
      status: state.status,
      rawState: state.rawState,
      phoneNumber: summary.phoneNumber,
      profileName: summary.profileName,
    };
  });
}

/**
 * Diagnóstico de solo lectura de una posible instancia remota para la
 * organización sin adoptarla ni eliminarla automáticamente.
 */
export async function inspectRemoteEvolutionInstance(
  organizationId: string
): Promise<{
  expectedInstanceName: string;
  localSummary: EvolutionConnectionSummary | null;
  remote: RemoteInstanceInfo | null;
  instanceIdMatches: boolean | null;
}> {
  const expectedInstanceName = buildEvolutionInstanceName(organizationId);
  const localSummary = await getEvolutionConnectionSummary(organizationId);
  const remote = await fetchInstanceByName(expectedInstanceName);
  const instanceIdMatches =
    localSummary?.instanceId && remote?.instanceId
      ? localSummary.instanceId === remote.instanceId
      : null;

  return {
    expectedInstanceName,
    localSummary,
    remote,
    instanceIdMatches,
  };
}

/**
 * Cierra la sesión de WhatsApp en Evolution manteniendo el registro local.
 * Exige verificación obligatoria de propiedad remota (`instanceName` +
 * `instanceId`) antes de invocar `logout`.
 */
export async function logoutEvolutionInstanceForOrg(
  organizationId: string
): Promise<{ status: "disconnected" }> {
  return withOrgLock(organizationId, async () => {
    const summary = await getEvolutionConnectionSummary(organizationId);
    if (!summary) {
      throw new EvolutionServiceError(
        404,
        "not_connected",
        "No hay una instancia de Evolution registrada para esta organización"
      );
    }

    const ownership = await verifyRemoteOwnership(
      organizationId,
      summary.instanceName,
      summary.instanceId
    );

    if (ownership.status === "not_found") {
      await updateStatusInLockedTx(organizationId, summary, {
        status: "reconnect_required",
      });
      throw new EvolutionServiceError(
        404,
        "not_connected",
        "La instancia ya no existe en el servidor Evolution"
      );
    }

    try {
      await logoutInstance(summary.instanceName);
    } catch (err) {
      if (err instanceof EvolutionApiError && err.code === "not_found") {
        await updateStatusInLockedTx(organizationId, summary, {
          status: "reconnect_required",
        });
        throw new EvolutionServiceError(
          404,
          "not_connected",
          "La instancia ya no existe en el servidor Evolution"
        );
      }
      throw mapClientErrorToService(err, "No se pudo cerrar la sesión en Evolution");
    }

    await updateStatusInLockedTx(organizationId, summary, { status: "disconnected" });
    return { status: "disconnected" };
  });
}

/**
 * Desconecta y elimina las credenciales de Evolution de la organización de
 * forma idempotente, conservando contactos, conversaciones y leads.
 * Exige verificación obligatoria de propiedad remota (`instanceName` +
 * `instanceId` en `fetchInstances`) y nunca borra el registro local si falla la
 * verificación o la desconexión/eliminación en Evolution.
 */
export async function deleteEvolutionInstanceForOrg(
  organizationId: string,
  opts: { deleteRemote?: boolean } = {}
): Promise<DeleteEvolutionInstanceResult> {
  return withOrgLock(organizationId, async () => {
    const summary = await getEvolutionConnectionSummary(organizationId);
    if (!summary) {
      return { ok: true, existed: false, remoteDeleted: false };
    }

    const ownership = await verifyRemoteOwnership(
      organizationId,
      summary.instanceName,
      summary.instanceId
    );

    let remoteDeleted = false;
    if (ownership.status === "verified") {
      try {
        await logoutInstance(summary.instanceName);
      } catch (err) {
        if (!(err instanceof EvolutionApiError && err.code === "not_found")) {
          throw mapClientErrorToService(
            err,
            "No se pudo cerrar la sesión de WhatsApp en Evolution; se conservó el registro local para reintentar"
          );
        }
      }

      if (opts.deleteRemote !== false) {
        try {
          await deleteInstance(summary.instanceName);
          remoteDeleted = true;
        } catch (err) {
          if (err instanceof EvolutionApiError && err.code === "not_found") {
            remoteDeleted = true;
          } else {
            try {
              await updateStatusInLockedTx(organizationId, summary, {
                status: "disconnected",
              });
            } catch {
              // Preservar el error principal de Evolution API.
            }
            throw mapClientErrorToService(
              err,
              "Se cerró la sesión pero no se pudo eliminar la instancia en Evolution; se conservó el registro local para reintentar"
            );
          }
        }
      }
    }

    let existed = true;
    try {
      await getDb().transaction(async (tx) => {
        await acquireOrgLockInTx(tx, organizationId);
        const current = await getEvolutionConnectionSummary(organizationId, tx);
        if (!current) {
          existed = false;
          return;
        }
        if (
          current.instanceName !== summary.instanceName ||
          current.instanceId !== summary.instanceId
        ) {
          throw new EvolutionServiceError(
            409,
            "concurrent_instance_change",
            "La instancia de Evolution cambió durante la desconexión; verifica el estado e intenta de nuevo"
          );
        }
        await deleteEvolutionCredentialsByOrg(organizationId, tx);
      });
    } catch (err) {
      if (err instanceof EvolutionServiceError) throw err;
      throw new EvolutionServiceError(
        503,
        "disconnect_persistence_failed",
        "La instancia se desconectó en Evolution, pero falló la limpieza local. Reintenta desconectar para completar el proceso."
      );
    }

    return { ok: true, existed, remoteDeleted };
  });
}
