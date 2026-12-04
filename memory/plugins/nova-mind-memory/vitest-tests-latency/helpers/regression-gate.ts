/**
 * C13b (TC-430-123) — the rolling-baseline latency regression gate.
 *
 * Pure, file-backed, host-local: every latency run RECORDS its p95s as a
 * dated JSON measurement; the gate compares the current run against the
 * LATEST previously recorded baseline and FAILS when either p95 regressed
 * by more than 25%.  This is INDEPENDENT of the absolute gates
 * (TC-430-119/120): a run can pass 750ms/150ms and still fail here.
 *
 * The baseline store is intentionally host-local (per-machine rolling
 * record, default under se-runs/1509/latency-baselines — configurable via
 * NMM_LATENCY_BASELINE_DIR) because latency baselines are only comparable
 * on the same hardware.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export interface LatencyMeasurement {
  /** ISO timestamp of the measurement run. */
  ts: string;
  /** memory_search p95 (ms) — end-to-end per call. */
  searchP95Ms: number;
  /** memory_get p95 (ms). */
  getP95Ms: number;
  /** Optional splits the ruling asks to record separately. */
  searchEmbedP95Ms?: number;
  searchDbP95Ms?: number;
  meta?: Record<string, unknown>;
}

export const REGRESSION_TOLERANCE = 1.25;

export function baselineDir(): string {
  return (
    process.env.NMM_LATENCY_BASELINE_DIR ||
    path.join(os.homedir(), ".openclaw", "workspace", "se-runs", "1509", "latency-baselines")
  );
}

/** The latest previously-recorded measurement, or null when none exists. */
export function loadRollingBaseline(dir: string = baselineDir()): LatencyMeasurement | null {
  if (!fs.existsSync(dir)) return null;
  const files = fs
    .readdirSync(dir)
    .filter((f) => /^measurement-.*\.json$/.test(f))
    .sort();
  if (files.length === 0) return null;
  const raw = fs.readFileSync(path.join(dir, files[files.length - 1]), "utf8");
  return JSON.parse(raw) as LatencyMeasurement;
}

/** Append a dated measurement to the rolling record. */
export function recordMeasurement(m: LatencyMeasurement, dir: string = baselineDir()): string {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = m.ts.replace(/[:.]/g, "-");
  const file = path.join(dir, `measurement-${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify(m, null, 2));
  return file;
}

/**
 * The gate: pass unless either p95 regressed > 25% over the baseline.
 * (Equality — exactly +25% — passes; only "more than 25%" fails, per the
 * TC's wording.)
 */
export function checkRegressionGate(
  baseline: LatencyMeasurement,
  current: LatencyMeasurement,
  tolerance: number = REGRESSION_TOLERANCE
): { pass: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const searchLimit = baseline.searchP95Ms * tolerance;
  if (current.searchP95Ms > searchLimit) {
    reasons.push(
      `memory_search p95 regressed ${current.searchP95Ms}ms > ${Math.round(searchLimit)}ms ` +
        `(baseline ${baseline.searchP95Ms}ms x ${tolerance})`
    );
  }
  const getLimit = baseline.getP95Ms * tolerance;
  if (current.getP95Ms > getLimit) {
    reasons.push(
      `memory_get p95 regressed ${current.getP95Ms}ms > ${Math.round(getLimit)}ms ` +
        `(baseline ${baseline.getP95Ms}ms x ${tolerance})`
    );
  }
  return { pass: reasons.length === 0, reasons };
}
