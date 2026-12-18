/**
 * C13b latency-gate suite config (nova-mind#430, SE #1509).
 *
 * Deliberately SEPARATE from vitest-tests/ (the fast unit/live glob the
 * CI `unit` stage runs): the corpus build + 100+100+30x3 queries + the
 * regression-gate injections take minutes, so the latency gates run as
 * their own CI stage via ci/run-latency-gates.sh (wired into
 * ci/run-dual-host.sh) — one command, same rules (--maxWorkers=1, 2G cap
 * applied by the runner script, throwaway DBs, raw numbers recorded to
 * the rolling baseline store).
 */

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["vitest-tests-latency/**/*.vitest.test.ts"],
    pool: "forks",
    isolate: true,
    fileParallelism: false,
    maxWorkers: 1,
    minWorkers: 1,
    testTimeout: 900_000,
    hookTimeout: 900_000,
  },
});
