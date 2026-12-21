import { eq, inArray, ne, or } from "drizzle-orm";
import { getDb, schema } from "@/lib/db";
import { newId } from "@/lib/db/ids";
import { scoped } from "@/lib/db/tenant";
import { normalizeMx } from "@/lib/meta/client";
import { isEvolutionConfigured } from "./config";
import {
  findContacts,
  type EvolutionRemoteContact,
} from "./client";
import { getEvolutionCredentialsByOrg } from "./credentials";
import { evolutionEnabled } from "./flag";
import { EvolutionServiceError, verifyRemoteOwnership, withOrgLock } from "./instances";
import { acquireOrgLockInTx } from "./tx-lock";
import { normalizeEvolutionJid } from "./jid";
import { getCredentialsByOrg } from "@/server/whatsapp/credentials";

export type EvolutionContactsSyncResult = {
  created: number;
  updated: number;
  skipped: number;
  errors: number;
};

const activeSyncsByOrg = new Set<string>();
const BATCH_SIZE = 500;

function pickPreferredName(item: EvolutionRemoteContact): string | null {
  for (const candidate of [item.name, item.verifiedName, item.pushName]) {
    const trimmed = candidate?.trim();
    if (trimmed) return trimmed.slice(0, 120);
  }
  return null;
}

/**
 * 076 (Fase 5) — Sincroniza contactos desde Evolution API hacia `contact`
 * (`channel = "whatsapp"`), preservando `nameSource === "manual"`, evitando
 * duplicados y sin crear conversaciones vacías, leads artificiales ni mensajes.
 */
export async function syncEvolutionContactsForOrg(
  organizationId: string
): Promise<EvolutionContactsSyncResult> {
  if (!evolutionEnabled() || !isEvolutionConfigured()) {
    throw new EvolutionServiceError(
      404,
      "not_found",
      "Evolution API no está habilitado"
    );
  }

  if (activeSyncsByOrg.has(organizationId)) {
    throw new EvolutionServiceError(
      409,
      "sync_in_progress",
      "Ya hay una sincronización de contactos en curso para esta organización."
    );
  }

  activeSyncsByOrg.add(organizationId);
  try {
    return await withOrgLock(organizationId, async () => {
      const [meta, evo] = await Promise.all([
        getCredentialsByOrg(organizationId),
        getEvolutionCredentialsByOrg(organizationId),
      ]);

      if (meta && evo) {
        throw new EvolutionServiceError(
          409,
          "provider_already_connected",
          "Existen credenciales contradictorias de Meta y Evolution. Resuelve la conexión antes de sincronizar."
        );
      }

      if (!evo || evo.status !== "connected") {
        throw new EvolutionServiceError(
          409,
          "not_connected",
          "Conecta Evolution API primero para sincronizar tus contactos."
        );
      }

      // No confiar solamente en el nombre determinista: una instancia puede
      // haber sido sustituida en el servidor compartido.
      const verify = async () => {
        const remote = await verifyRemoteOwnership(organizationId, evo.instanceName, evo.instanceId);
        if (remote.status !== "verified") {
          throw new EvolutionServiceError(409, "not_connected", "La instancia remota ya no existe.");
        }
      };
      await verify();

      const selfPhoneRaw = evo.phoneNumber ? evo.phoneNumber.replace(/\D/g, "") : null;
      const selfPhone = selfPhoneRaw ? normalizeMx(selfPhoneRaw) : null;
      const selfOwnerRaw = evo.ownerJid?.split("@")[0]?.split(":")[0]?.replace(/\D/g, "") ?? null;
      const selfOwner = selfOwnerRaw ? normalizeMx(selfOwnerRaw) : null;

      let remoteContacts: EvolutionRemoteContact[];
      try {
        remoteContacts = await findContacts(evo.instanceName);
      } catch {
        throw new EvolutionServiceError(503, "evolution_unavailable",
          "No se pudieron obtener los contactos desde Evolution.");
      }
      // Detecta sustitución remota durante la lectura; nunca escribir datos
      // del resultado si la identidad cambió.
      await verify();

      const deduped = new Map<string, string | null>();
      let errors = 0;
      let skipped = 0;

      for (const item of remoteContacts) {
        if (!item || typeof item.remoteJid !== "string" || !item.remoteJid.trim()) {
          errors += 1;
          continue;
        }

        // Solo contactos individuales con número telefónico resoluble (`@s.whatsapp.net`).
        const jidNorm = normalizeEvolutionJid({ remoteJid: item.remoteJid });
        if (jidNorm.kind !== "individual" || !jidNorm.phone) {
          skipped += 1;
          continue;
        }

        const phoneDigits = jidNorm.phone.replace(/\D/g, "");
        if (
          (selfPhone && phoneDigits === selfPhone) ||
          (selfOwner && phoneDigits === selfOwner)
        ) {
          skipped += 1;
          continue;
        }

        const candidateName = pickPreferredName(item);
        if (deduped.has(jidNorm.phone)) {
          const existingName = deduped.get(jidNorm.phone) ?? null;
          if (!existingName && candidateName) {
            deduped.set(jidNorm.phone, candidateName);
          }
          skipped += 1;
          continue;
        }
        deduped.set(jidNorm.phone, candidateName);
      }

      const entries = [...deduped.entries()];
      if (entries.length === 0) {
        return { created: 0, updated: 0, skipped, errors };
      }

      // No mantener la transacción durante llamadas HTTP. El lock compartido
      // con la gestión de instancias evita carreras locales; el lock de Postgres
      // protege la escritura y comprueba la generación de nuevo.
      return await getDb().transaction(async (db) => {
        if (!(await acquireOrgLockInTx(db, organizationId))) {
          throw new EvolutionServiceError(409, "not_connected", "La organización ya no existe.");
        }
        const current = await getEvolutionCredentialsByOrg(organizationId, db);
        const [currentMeta] = await db.select({ id: schema.metaCredentials.id })
          .from(schema.metaCredentials)
          .where(scoped(schema.metaCredentials.organizationId, organizationId))
          .limit(1);
        if (currentMeta || !current || current.id !== evo.id ||
            current.instanceName !== evo.instanceName || current.instanceId !== evo.instanceId ||
            current.status !== "connected" || !isEvolutionConfigured()) {
          throw new EvolutionServiceError(409, "connection_changed", "La conexión cambió durante la sincronización. Vuelve a intentarlo.");
        }
        let created = 0;
        let updated = 0;

        for (let i = 0; i < entries.length; i += BATCH_SIZE) {
          const batch = entries.slice(i, i + BATCH_SIZE);
          const phones = batch.map(([phone]) => phone);

          const existingRows = await db
            .select({
              id: schema.contact.id,
              phone: schema.contact.phone,
              waIdentity: schema.contact.waIdentity,
              name: schema.contact.name,
              nameSource: schema.contact.nameSource,
            })
            .from(schema.contact)
            .where(
              scoped(
                schema.contact.organizationId,
                organizationId,
                eq(schema.contact.channel, "whatsapp"),
                or(
                  inArray(schema.contact.waIdentity, phones),
                  inArray(schema.contact.phone, phones)
                )
              )
            );

          const byPhone = new Map<string, (typeof existingRows)[number]>();
          for (const row of existingRows) {
            byPhone.set(row.waIdentity, row);
            if (row.phone) byPhone.set(row.phone, row);
          }

          const toInsert: Array<{ phone: string; name: string }> = [];
          for (const [phone, remoteName] of batch) {
            const existing = byPhone.get(phone);
            if (!existing) {
              toInsert.push({ phone, name: remoteName ?? phone });
              continue;
            }

            // Jamás sobrescribir nombres editados manualmente.
            if (existing.nameSource === "manual") {
              skipped += 1;
              continue;
            }

            const canUpdateName =
              remoteName !== null &&
              remoteName !== phone &&
              remoteName !== existing.name;

            if (!canUpdateName) {
              skipped += 1;
              continue;
            }

            const changed = await db
              .update(schema.contact)
              .set({
                name: remoteName,
                nameSource: "perfil",
                updatedAt: new Date(),
              })
              .where(
                scoped(
                  schema.contact.organizationId,
                  organizationId,
                  eq(schema.contact.id, existing.id),
                  eq(schema.contact.channel, "whatsapp"),
                  ne(schema.contact.nameSource, "manual"),
                  eq(schema.contact.name, existing.name)
                )
              ).returning({ id: schema.contact.id });
            updated += changed.length;
            skipped += 1 - changed.length;
          }

          if (toInsert.length > 0) {
            const inserted = await db
              .insert(schema.contact)
              .values(
                toInsert.map((row) => ({
                  id: newId("contact"),
                  organizationId,
                  channel: "whatsapp" as const,
                  waIdentity: row.phone,
                  phone: row.phone,
                  name: row.name,
                  nameSource: "perfil" as const,
                }))
              )
              .onConflictDoNothing({
                target: [
                  schema.contact.organizationId,
                  schema.contact.channel,
                  schema.contact.waIdentity,
                ],
              })
              .returning({ id: schema.contact.id });

            created += inserted.length;
            skipped += toInsert.length - inserted.length;
          }
        }

        return { created, updated, skipped, errors };
      });
    });
  } finally {
    activeSyncsByOrg.delete(organizationId);
  }
}
