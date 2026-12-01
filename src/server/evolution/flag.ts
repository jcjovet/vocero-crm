/**
 * 076 — Bandera de activación del proveedor alternativo Evolution API v2.
 *
 * Mismo trato que los módulos opcionales (ADR-001, `AGENDA`, `ATRIBUCION`,
 * `API_V1`): el código y la migración viajan siempre en `main` (la tabla
 * `evolution_credentials` vacía es inerte), y una variable de despliegue decide
 * si la superficie existe. Apagada por defecto, toda ruta de Evolution
 * responde 404 sin cuerpo y Meta Cloud API opera sin cambios.
 *
 * Por decisión explícita de fase, solo el valor `"on"` (tras `trim()` y
 * `toLowerCase()`) activa Evolution; `true`, `1`, `yes`, `si` u otros valores
 * la mantienen apagada.
 *
 * Se lee de `process.env` directo, no por `getEnv()`, para que consultar si la
 * superficie existe nunca falle si otra variable opcional del entorno está
 * incompleta.
 */
export function parseEvolutionFlag(raw: string | undefined): boolean {
  return (raw ?? "").trim().toLowerCase() === "on";
}

export function evolutionEnabled(): boolean {
  return parseEvolutionFlag(process.env.EVOLUTION);
}

/**
 * 076 (Fase 4) — Compuerta explícita de respuestas automáticas de IA para
 * organizaciones Evolution. Por seguridad permanece apagada por defecto hasta
 * validar correlación `fromMe` y contratos v2.3.7 en entorno autorizado.
 */
export function evolutionAutoReplyEnabled(): boolean {
  return evolutionEnabled() && parseEvolutionFlag(process.env.EVOLUTION_AI_ENABLED);
}

/** 404 sin cuerpo: con Evolution apagado la ruta no existe en esta instancia. */
export function evolutionDisabledResponse(): Response {
  return new Response(null, { status: 404 });
}
