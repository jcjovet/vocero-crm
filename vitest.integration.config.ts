import { defineConfig } from "vitest/config";
import path from "node:path";

/**
 * Configuración aislada para pruebas de integración reales contra PostgreSQL
 * local desechable (`tests/integration/*.test.ts`).
 *
 * No se incluye en `vitest.config.ts` (`pnpm test`) para mantener la suite
 * unitaria ordinaria independiente de base de datos externa.
 */
export default defineConfig({
  esbuild: { jsx: "automatic" },
  test: {
    include: ["tests/integration/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
    },
  },
});
