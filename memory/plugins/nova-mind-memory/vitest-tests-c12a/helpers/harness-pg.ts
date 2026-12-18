import fs from "node:fs";
/**
 * C12b harness DB bridge (nova-mind#430, SE #1509): connection params for
 * the real throwaway Postgres DBs, from the runner script's secret-safe
 * env bridge (NMM_HARNESS_PG*), which reads ~/.openclaw/postgres.json so
 * the hermetic test worker (HOME redirected) can still authenticate to
 * the local server.  NEVER prints or commits the values; fails fast and
 * loud when the bridge is absent (a run without it cannot touch Postgres).
 */

export interface HarnessPgDefaults {
  host: string;
  port?: number;
  user?: string;
  password?: string;
}

export function harnessPgDefaults(): HarnessPgDefaults {
  const host = process.env.NMM_HARNESS_PGHOST;
  if (!host) {
    throw new Error(
      "[se1509-harness] NMM_HARNESS_PGHOST missing — run through harness/run-host-harness.sh " +
        "(it bridges ~/.openclaw/postgres.json; the local server's socket auth needs it)"
    );
  }
  return {
    host,
    port: process.env.NMM_HARNESS_PGPORT ? Number(process.env.NMM_HARNESS_PGPORT) : undefined,
    user: process.env.NMM_HARNESS_PGUSER || undefined,
    password: readPassfile() ?? (process.env.NMM_HARNESS_PGPASSWORD || undefined),
  };
}

/** The runner's mode-0600 passfile (the hermetic worker strips env
 * credentials; the file — deleted by the runner on exit — carries them). */
function readPassfile(): string | undefined {
  const file = process.env.NMM_HARNESS_PG_PASSFILE;
  if (!file || !fs.existsSync(file)) return undefined;
  const value = fs.readFileSync(file, "utf8").trim();
  return value.length > 0 ? value : undefined;
}