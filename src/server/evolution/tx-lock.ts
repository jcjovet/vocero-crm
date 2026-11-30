import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { getDb, schema } from "@/lib/db";

type DbClient = ReturnType<typeof getDb>;
export type DbTx = Parameters<Parameters<DbClient["transaction"]>[0]>[0];

/**
 * Deriva dos enteros de 32 bits con signo deterministas por `organizationId`
 * para `pg_advisory_xact_lock(int4, int4)`.
 */
export function organizationAdvisoryLockKeys(organizationId: string): [number, number] {
  const digest = createHash("sha256")
    .update(`vocero:whatsapp:org:${organizationId}`)
    .digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

/**
 * Adquiere bloqueo distribuido transaccional (`pg_advisory_xact_lock`) y
 * bloqueo de fila `FOR UPDATE` sobre `organization` dentro de una transacción
 * PostgreSQL corta.
 *
 * Al ser transaccional (`xact`), PostgreSQL libera el advisory lock
 * automáticamente en `COMMIT`, `ROLLBACK` o caída de conexión, evitando
 * retener bloqueos en el pool de `postgres-js`.
 */
export async function acquireOrgLockInTx(
  tx: DbTx,
  organizationId: string
): Promise<boolean> {
  if (typeof tx.execute !== "function") {
    throw new Error("La transacción PostgreSQL requiere soporte execute() para bloqueos");
  }
  const [k1, k2] = organizationAdvisoryLockKeys(organizationId);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${k1}, ${k2})`);

  const rows = await tx
    .select({ id: schema.organization.id })
    .from(schema.organization)
    .where(eq(schema.organization.id, organizationId))
    .for("update")
    .limit(1);

  return rows.length > 0;
}
