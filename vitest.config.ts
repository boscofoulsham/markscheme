import { defineConfig } from "vitest/config";

// The timing tests assert their own bounds (well above normal run times, far below the minutes that quadratic
// behaviour takes). The default 5 s test timeout fired before those bounds on busy CI runners, so it is raised.
export default defineConfig({ test: { include: ["tests/**/*.test.ts"], testTimeout: 60_000, hookTimeout: 60_000 } });
