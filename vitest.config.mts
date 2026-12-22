import os from 'node:os';
import { defineConfig } from 'vitest/config';

// Half the cores, at most 4: parallel test runs must not exhaust a big host's memory.
const workers = Math.max(1, Math.min(4, Math.floor(os.availableParallelism() / 2)));

export default defineConfig({
  test: {
    // `tests/engine/**` spawns bash + jq per case (the engine is a 3000-line shell
    // script and is tested by running it, not by reimplementing it). On a loaded
    // machine an individual case drifts past the 5s default even though it finishes
    // fine in isolation, so the ceiling is generous on purpose — it is a guard
    // against a genuinely hung child, not a target.
    testTimeout: 30_000,
    maxWorkers: workers,
    include: ['tests/**/*.test.ts', 'tests/**/*.test.mjs'],
  },
});
