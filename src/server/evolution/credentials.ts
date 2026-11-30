import { eq } from "drizzle-orm";
import { z } from "zod";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import { getDb, schema } from "@/lib/db";
import { newId } from "@/lib/db/ids";
import { scoped } from "@/lib/db/tenant";

/**
 * 076 — Persistencia y cifrado en reposo de `evolution_credentials`.
 *
 * Reutiliza exclusivamente AES-256-GCM de `src/lib/crypto/index.ts`
 * (`ENCRYPTION_KEY`) para cifrar tanto el token de instancia como el secreto de
 * webhook por instancia. La Global API Key (`EVOLUTION_API_KEY`) jamás se
 * persiste en PostgreSQL.
 */

export const EVOLUTION_STATUSES = [
  "disconnected",
  "connecting",
  "connected",
  "reconnect_required",
] as const;

export const evolutionStatusSchema = z.enum(EVOLUTION_STATUSES);
export type EvolutionStatus = z.infer<typeof evolutionStatusSchema>;

export type EvolutionCredentials = {
  id: string;
  organizationId: string;
  instanceName: string;
  instanceId: string | null;
  phoneNumber: string | null;
  profileName: string | null;
  ownerJid: string | null;
  status: EvolutionStatus;
  token: string;
  webhookSecret: string;
  createdAt: Date;
  updatedAt: Date;
};

export type EvolutionConnectionSummary = {
  instanceName: string;
  instanceId: string | null;
  phoneNumber: string | null;
  profileName: string | null;
  ownerJid: string | null;
  status: EvolutionStatus;
  createdAt: Date;
  updatedAt: Date;
};

export type NewEvolutionCredentialsInput = {
  organizationId: string;
  instanceName: string;
  instanceId?: string | null;
  phoneNumber?: string | null;
  profileName?: string | null;
  ownerJid?: string | null;
  token: string;
  webhookSecret: string;
  status?: EvolutionStatus;
};

type Row = typeof schema.evolutionCredentials.$inferSelect;
type DbLike = Pick<ReturnType<typeof getDb>, "select" | "insert" | "update" | "delete">;

function validateStatus(raw: string): EvolutionStatus {
  return evolutionStatusSchema.parse(raw);
}

function toDecryptedCredentials(row: Row): EvolutionCredentials {
  return {
    id: row.id,
    organizationId: row.organizationId,
    instanceName: row.instanceName,
    instanceId: row.instanceId,
    phoneNumber: row.phoneNumber,
    profileName: row.profileName,
    ownerJid: row.ownerJid,
    status: validateStatus(row.status),
    token: decryptSecret({
      cipher: row.tokenCipher,
      iv: row.tokenIv,
      tag: row.tokenTag,
    }),
    webhookSecret: decryptSecret({
      cipher: row.webhookSecretCipher,
      iv: row.webhookSecretIv,
      tag: row.webhookSecretTag,
    }),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toSummary(row: {
  instanceName: string;
  instanceId: string | null;
  phoneNumber: string | null;
  profileName: string | null;
  ownerJid: string | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}): EvolutionConnectionSummary {
  return {
    instanceName: row.instanceName,
    instanceId: row.instanceId,
    phoneNumber: row.phoneNumber,
    profileName: row.profileName,
    ownerJid: row.ownerJid,
    status: validateStatus(row.status),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Lectura segura sin descifrar ni exponer secretos (para respuestas de API). */
export async function getEvolutionConnectionSummary(
  organizationId: string,
  db: DbLike = getDb()
): Promise<EvolutionConnectionSummary | null> {
  const rows = await db
    .select({
      instanceName: schema.evolutionCredentials.instanceName,
      instanceId: schema.evolutionCredentials.instanceId,
      phoneNumber: schema.evolutionCredentials.phoneNumber,
      profileName: schema.evolutionCredentials.profileName,
      ownerJid: schema.evolutionCredentials.ownerJid,
      status: schema.evolutionCredentials.status,
      createdAt: schema.evolutionCredentials.createdAt,
      updatedAt: schema.evolutionCredentials.updatedAt,
    })
    .from(schema.evolutionCredentials)
    .where(scoped(schema.evolutionCredentials.organizationId, organizationId))
    .limit(1);

  return rows[0] ? toSummary(rows[0]) : null;
}

/**
 * Lectura completa con descifrado en servidor. Solo para módulos internos de
 * servidor que requieran operar con `token` o `webhookSecret`.
 */
export async function getEvolutionCredentialsByOrg(
  organizationId: string,
  db: DbLike = getDb()
): Promise<EvolutionCredentials | null> {
  const rows = await db
    .select()
    .from(schema.evolutionCredentials)
    .where(scoped(schema.evolutionCredentials.organizationId, organizationId))
    .limit(1);

  return rows[0] ? toDecryptedCredentials(rows[0]) : null;
}

/**
 * Busca credenciales descifradas por `instanceName` único en la tabla.
 * Uso exclusivo de autenticación y enrutamiento de webhooks Evolution en servidor;
 * jamás confía en un `organizationId` recibido externamente.
 */
export async function getEvolutionCredentialsByInstanceName(
  instanceName: string,
  db: DbLike = getDb()
): Promise<EvolutionCredentials | null> {
  const rows = await db
    .select()
    .from(schema.evolutionCredentials)
    .where(eq(schema.evolutionCredentials.instanceName, instanceName))
    .limit(1);

  return rows[0] ? toDecryptedCredentials(rows[0]) : null;
}

/** Construye los valores cifrados de una fila nueva sin tocar la Global API Key. */
export function buildEncryptedCredentialsRow(
  input: NewEvolutionCredentialsInput,
  now: Date = new Date()
) {
  const status = validateStatus(input.status ?? "disconnected");
  if (!input.token.trim()) {
    throw new Error("El token de instancia de Evolution es obligatorio");
  }
  if (!input.webhookSecret.trim()) {
    throw new Error("El secreto de webhook de Evolution es obligatorio");
  }

  const tokenEnc = encryptSecret(input.token);
  const webhookEnc = encryptSecret(input.webhookSecret);

  return {
    id: newId("evolutionCredentials"),
    organizationId: input.organizationId,
    instanceName: input.instanceName,
    instanceId: input.instanceId ?? null,
    phoneNumber: input.phoneNumber ?? null,
    profileName: input.profileName ?? null,
    ownerJid: input.ownerJid ?? null,
    tokenCipher: tokenEnc.cipher,
    tokenIv: tokenEnc.iv,
    tokenTag: tokenEnc.tag,
    webhookSecretCipher: webhookEnc.cipher,
    webhookSecretIv: webhookEnc.iv,
    webhookSecretTag: webhookEnc.tag,
    status,
    createdAt: now,
    updatedAt: now,
  };
}

export async function insertEvolutionCredentials(
  input: NewEvolutionCredentialsInput,
  db: DbLike = getDb()
): Promise<EvolutionConnectionSummary> {
  const values = buildEncryptedCredentialsRow(input);
  await db.insert(schema.evolutionCredentials).values(values);
  return toSummary(values);
}

export async function updateEvolutionConnectionState(
  organizationId: string,
  patch: {
    status?: EvolutionStatus;
    instanceId?: string | null;
    phoneNumber?: string | null;
    profileName?: string | null;
    ownerJid?: string | null;
  },
  db: DbLike = getDb()
): Promise<void> {
  const validatedStatus =
    patch.status !== undefined ? validateStatus(patch.status) : undefined;

  await db
    .update(schema.evolutionCredentials)
    .set({
      ...(validatedStatus !== undefined ? { status: validatedStatus } : {}),
      ...(patch.instanceId !== undefined ? { instanceId: patch.instanceId } : {}),
      ...(patch.phoneNumber !== undefined ? { phoneNumber: patch.phoneNumber } : {}),
      ...(patch.profileName !== undefined ? { profileName: patch.profileName } : {}),
      ...(patch.ownerJid !== undefined ? { ownerJid: patch.ownerJid } : {}),
      updatedAt: new Date(),
    })
    .where(scoped(schema.evolutionCredentials.organizationId, organizationId));
}

export async function deleteEvolutionCredentialsByOrg(
  organizationId: string,
  db: DbLike = getDb()
): Promise<void> {
  await db
    .delete(schema.evolutionCredentials)
    .where(scoped(schema.evolutionCredentials.organizationId, organizationId));
}

/** Últimos 4 caracteres del token de instancia para diagnóstico (jamás el token). */
export function evolutionTokenLast4(token: string): string {
  return token.slice(-4);
}
