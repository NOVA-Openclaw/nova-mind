import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import * as os from "os";

/**
 * C3b LIVE integration tests: the per-agent registry against REAL throwaway
 * databases on the local cluster (SE #1509, approved staging pattern).
 *
 * Guardrails (mandatory, from SE #1509 leadership):
 * - Every database is named nova_mind_430_c3_* and created per run by role
 *   nova (the nova_mind_666_* precedent); a pre-run sweep drops crashed-run
 *   leftovers and afterAll drops everything this run created.
 * - template0/template1 are never modified: template0 is used READ-ONLY as
 *   a CREATE DATABASE template to obtain a pgvector-free fixture; template1
 *   (which carries vector) is the default template. No CREATE EXTENSION
 *   outside throwaway DBs, no role changes, no ALTER ROLE ever.
 * - Production nova_memory and peer databases are never connected to for
 *   writes; real database NAMES appear only in pure resolution assertions.
 * - statement_timeout (10s) + query_timeout (8s) ride on every connection
 *   via the plugin's own createPool (mirrors turn-context's proven values).
 * - No PGPASSWORD anywhere: connections go over the peer-auth unix socket
 *   ("/var/run/postgresql" — the only spelling granted peer auth; verified
 *   2026-12-04). The TCP host-alias variant would need the production TCP
 *   secret and is recorded as an explicit C12 gap instead.
 *
 * Fixture-value derivations:
 * - Port 59999 — nothing listens on it on this host; connecting to
 *   127.0.0.1:59999 refuses instantly, so the unreachable test is fast and
 *   needs no secret (refusal happens before any auth).
 * - The run tag (pid + time base36) keeps names unique across concurrent
 *   runs while staying far under the 63-byte database-name limit.
 */

import register from "../src/index.ts";
import {
  AgentDbRegistry,
  AgentDatabaseFailedClosedError,
  normalizePluginConfig,
  createPool,
  type AgentPoolLike,
  type PoolFactory,
} from "../src/index.ts";
import type { PluginLogger } from "../src/plugin-types.js";

/** Peer-auth socket host — the only passwordless spelling (verified). */
const SOCKET_HOST = "/var/run/postgresql";
/** Unique-per-run prefix for every throwaway database we create. */
const PREFIX = `nova_mind_430_c3_${process.pid.toString(36)}${Date.now()
  .toString(36)
  .slice(-4)}`;

const DB = {
  base: `${PREFIX}_base`, // template1 -> inherits pgvector
  novector: `${PREFIX}_nov`, // template0 -> NO pgvector (TC-430-082)
  shared: `${PREFIX}_shared`, // collision fixture (TC-430-086)
  other: `${PREFIX}_other`, // collision control (TC-430-086)
  peers: [`${PREFIX}_nh`, `${PREFIX}_gb`, `${PREFIX}_vx`], // TC-430-031
  // `${PREFIX}_missing` is deliberately NEVER created (TC-430-032).
};

/** The real factory the plugin ships (used un-injected for the live runs). */
const realPoolFactory: PoolFactory = async (overrides) =>
  (await createPool(overrides)) as unknown as AgentPoolLike;

let adminPool: AgentPoolLike;
const createdDatabases: string[] = [];

/**
 * Run one statement on the admin connection (peer-auth socket, database
 * postgres). CREATE/DROP DATABASE must run outside transactions — node-pg
 * autocommits single statements, which is exactly why this helper exists
 * instead of a client.query inside a transaction.
 */
async function adminQuery(sql: string): Promise<Record<string, unknown>[]> {
  const result = await adminPool.query(sql);
  return result.rows ?? [];
}

/** Drop every leftover throwaway database from any previous run. */
async function sweepLeftovers(): Promise<void> {
  const rows = await adminQuery(
    `SELECT datname FROM pg_database WHERE datname LIKE 'nova_mind_430_c3_%'`
  );
  for (const row of rows) {
    // WITH (FORCE): killed lingering connections from crashed runs.
    await adminQuery(`DROP DATABASE IF EXISTS "${row.datname}" WITH (FORCE)`);
  }
}

/** Registry under test for the current test + captured log lines. */
let registry: AgentDbRegistry | null = null;
let logLines: string[] = [];

function makeRegistry(config: Record<string, unknown>): AgentDbRegistry {
  logLines = [];
  const logger: PluginLogger = {
    debug: (m) => logLines.push(m),
    info: (m) => logLines.push(m),
    warn: (m) => logLines.push(m),
    error: (m) => logLines.push(m),
  };
  registry = new AgentDbRegistry({
    config: normalizePluginConfig(config),
    poolFactory: realPoolFactory,
    logger,
  });
  return registry;
}

/** Minimal fake PluginApi for the register()-level gateway-boot tests. */
function makeFakeApi(pluginConfig: Record<string, unknown>) {
  const captured: { capabilities: unknown[] } = { capabilities: [] };
  return {
    api: {
      logger: {
        debug: (m: string) => logLines.push(m),
        info: (m: string) => logLines.push(m),
        warn: (m: string) => logLines.push(m),
        error: (m: string) => logLines.push(m),
      } as PluginLogger,
      pluginConfig,
      registerMemoryCapability: (capability: unknown) => {
        captured.capabilities.push(capability);
      },
      registerTool: () => undefined,
      // C7 fixture plumbing: register() subscribes to before_prompt_build
      // now; the hook is captured and never invoked by these tests.
      on: () => undefined,
      // C8 fixture plumbing: the maintenance service and /dreaming
      // command registrations — captured, never invoked here.
      registerService: () => undefined,
      registerCommand: () => undefined,
      // C11 fixture plumbing: register() registers the memory CLI.
      registerCli: () => undefined,
    },
    captured,
  };
}

beforeAll(async () => {
  // Admin connection: peer-auth socket, database postgres, statement_timeout
  // via createPool. Override wins over postgres.json's TCP host.
  adminPool = (await createPool({
    database: "postgres",
    host: SOCKET_HOST,
    user: os.userInfo().username,
  })) as unknown as AgentPoolLike;

  await sweepLeftovers();

  // Create this run's throwaway databases. Default template = template1
  // (carries vector); the novector fixture is cloned READ-ONLY from
  // template0 so it starts without pgvector.
  const names = [DB.base, DB.novector, DB.shared, DB.other, ...DB.peers];
  for (const name of names) {
    const template = name === DB.novector ? ` TEMPLATE template0` : ``;
    await adminQuery(`CREATE DATABASE "${name}"${template}`);
    createdDatabases.push(name);
  }
}, 120_000);

afterEach(async () => {
  // Release every pool before the next test so DROP WITH (FORCE) has
  // nothing to kill and no connection leaks across tests.
  await registry?.closeAll();
  registry = null;
});

afterAll(async () => {
  for (const name of createdDatabases) {
    await adminQuery(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  }
  // In-suite proof that the sweep left nothing behind (mirrored by the
  // psql check in the completion report).
  const rows = await adminQuery(
    `SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'nova_mind_430_c3_%'`
  );
  await (adminPool as unknown as { end: () => Promise<void> }).end();
  expect(Number(rows[0]?.n ?? -1)).toBe(0);
}, 120_000);

describe("nova-mind-memory C3b: live throwaway-DB integration (TC-430-030/031/032/080/081/082/086/116/117)", () => {
  it(
    "TC-430-030: nova resolves to nova_memory by convention; a configured agent queries ONLY its resolved database",
    async () => {
      // Pure resolution half: no connection to production, the NAME only.
      const bare = makeRegistry({});
      expect(bare.databaseNameFor("nova")).toBe("nova_memory");

      // Live half: nova configured (override map, as deployments would for
      // a test/staging DB) to this run's throwaway base database.
      const reg = makeRegistry({
        databaseDefaults: { host: SOCKET_HOST },
        agentDatabases: { nova: { database: DB.base } },
      });
      const entry = await reg.openForAgent("nova");
      expect(entry.status).toBe("ready");
      expect(entry.database).toBe(DB.base);

      // Prove queries hit the resolved database and nothing else.
      const rows = await reg.withAgent("nova", async (pool) => {
        const result = await pool.query("SELECT current_database()::text AS db");
        return result.rows ?? [];
      });
      expect(rows[0]?.db).toBe(DB.base);
    },
    30_000
  );

  it(
    "TC-430-031: each peer agent opens its own database with no cross-talk",
    async () => {
      const reg = makeRegistry({
        databaseDefaults: { host: SOCKET_HOST },
        agentDatabases: {
          newhart: { database: DB.peers[0] },
          graybeard: { database: DB.peers[1] },
          victoria: { database: DB.peers[2] },
        },
      });
      for (let i = 0; i < 3; i++) {
        const agentId = ["newhart", "graybeard", "victoria"][i];
        const entry = await reg.openForAgent(agentId);
        expect(entry.status).toBe("ready");
        const rows = await reg.withAgent(agentId, async (pool) => {
          const result = await pool.query("SELECT current_database()::text AS db");
          return result.rows ?? [];
        });
        expect(rows[0]?.db).toBe(DB.peers[i]);
      }
      // All three opened, all distinct identities, none collided.
      const health = reg.health();
      expect(health.details.readyCount).toBe(3);
      expect(health.status).toBe("ready");
    },
    30_000
  );

  it(
    "TC-430-032: an unprovisioned agent fails closed with a clear error, never a crash",
    async () => {
      const reg = makeRegistry({
        databaseDefaults: { host: SOCKET_HOST },
        // Deliberately never created -> 3D000 undefined_database.
        agentDatabases: { ghost: { database: `${PREFIX}_missing` } },
      });
      const entry = await reg.openForAgent("ghost");
      expect(entry.status).toBe("unavailable");
      expect(entry.reason).toBe("unprovisioned");
      await expect(reg.ensureUsable("ghost")).rejects.toThrow(/unavailable/);
      // Health reports it without throwing for any caller.
      expect(reg.health().details.agents.ghost.reason).toBe("unprovisioned");
    },
    30_000
  );

  it(
    "TC-430-080: unreachable at boot degrades to a status; register() still completes (gateway boots)",
    async () => {
      const reg = makeRegistry({
        databaseDefaults: { host: SOCKET_HOST },
        // 127.0.0.1:59999 — refused instantly, before any auth exchange.
        agentDatabases: { bad: { database: DB.base, host: "127.0.0.1", port: 59999 } },
      });
      const entry = await reg.openForAgent("bad");
      expect(entry.status).toBe("unavailable");
      expect(entry.reason).toBe("unreachable");

      // Gateway-boot simulation through the REAL register() path (real
      // createPool factory, background bootstrap): must not throw, and the
      // unhealthy agent must not prevent registration of the capability.
      logLines = [];
      const { api, captured } = makeFakeApi({
        databaseDefaults: { host: SOCKET_HOST },
        agentDatabases: { bad: { database: DB.base, host: "127.0.0.1", port: 59999 } },
      });
      expect(() => register(api)).not.toThrow();
      expect(captured.capabilities.length).toBe(1);
      // Give the fire-and-forget bootstrap a moment, then check health.
      await new Promise((resolve) => setTimeout(resolve, 500));
      const healthViaCapability = await (
        (captured.capabilities[0] as { providerRuntime: { open: (p: unknown) => Promise<{ provider: { health: () => Promise<unknown> } }> } })
          .providerRuntime.open({ agentId: "bad", context: {} })
      );
      const health = (await healthViaCapability.provider.health()) as {
        status: string;
        details: { agents: Record<string, { status: string; reason?: string }> };
      };
      expect(health.details.agents.bad.status).toBe("unavailable");
      expect(health.details.agents.bad.reason).toBe("unreachable");
    },
    30_000
  );

  it(
    "TC-430-081: mid-session backend loss degrades; the next call recovers without a restart",
    async () => {
      const reg = makeRegistry({
        databaseDefaults: { host: SOCKET_HOST },
        agentDatabases: { nova: { database: DB.base } },
      });
      await reg.openForAgent("nova");
      expect((await reg.openForAgent("nova")).status).toBe("ready");

      // Kill the pool's live backends from the admin connection — a REAL
      // mid-session server-side loss (pg_terminate_backend), not a mock.
      const rows = await adminQuery(
        `SELECT pid FROM pg_stat_activity WHERE datname = '${DB.base}' AND pid <> pg_backend_pid()`
      );
      for (const row of rows) {
        await adminQuery(`SELECT pg_terminate_backend(${row.pid})`);
      }

      // The in-flight/next query fails; the registry degrades the entry.
      await expect(
        reg.withAgent("nova", async (pool) => pool.query("SELECT 1"))
      ).rejects.toThrow();
      const degraded = await reg.openForAgent("nova");
      expect(["degraded", "unavailable"]).toContain(degraded.status);

      // pg.Pool re-establishes connections on demand; the next successful
      // call flips the entry back to ready — no gateway restart involved.
      await reg.withAgent("nova", async (pool) => pool.query("SELECT 1"));
      expect((await reg.openForAgent("nova")).status).toBe("ready");
    },
    30_000
  );

  it(
    "TC-430-082: a database without pgvector reports a clear, specific error",
    async () => {
      const reg = makeRegistry({
        databaseDefaults: { host: SOCKET_HOST },
        agentDatabases: { nov: { database: DB.novector } },
      });
      const entry = await reg.openForAgent("nov");
      expect(entry.status).toBe("unavailable");
      expect(entry.reason).toBe("pgvector_missing");
      // The remediation text names the extension for the operator.
      expect(
        logLines.some((line) => line.includes("pgvector") && line.includes("vector"))
      ).toBe(true);
      await expect(reg.ensureUsable("nov")).rejects.toThrow(/pgvector/i);
    },
    30_000
  );

  it(
    "TC-430-086 case (a): identical database strings -> BOTH agents fail closed (release gate)",
    async () => {
      const reg = makeRegistry({
        databaseDefaults: { host: SOCKET_HOST },
        agentDatabases: {
          agentA: { database: DB.shared },
          agentB: { database: DB.shared },
        },
      });
      const a = await reg.openForAgent("agentA");
      expect(a.status).toBe("ready"); // first claimer is healthy until the twin appears
      const b = await reg.openForAgent("agentB");
      expect(b.status).toBe("failed-closed");
      expect(b.reason).toBe("same_physical_database");
      expect((await reg.openForAgent("agentA")).status).toBe("failed-closed");

      await expect(reg.ensureUsable("agentA")).rejects.toThrow(/failed closed/);
      await expect(reg.ensureUsable("agentB")).rejects.toThrow(/failed closed/);
      const health = reg.health();
      expect(health.status).toBe("unavailable");
      expect(health.details.readyCount).toBe(0);
    },
    30_000
  );

  it(
    "TC-430-086 case (b): different config tuples, same physical database -> probe still catches it",
    async () => {
      // agentA leaves the port implicit; agentB spells port 5432 out. The
      // config TUPLES differ, so string equality cannot catch this — only
      // the live (system_identifier, db oid) probe does. (The TCP host-alias
      // variant needs the production TCP secret and is a recorded C12 gap.)
      const reg = makeRegistry({
        databaseDefaults: { host: SOCKET_HOST },
        agentDatabases: {
          agentA: { database: DB.shared },
          agentB: { database: DB.shared, port: 5432 },
        },
      });
      await reg.openForAgent("agentA");
      const b = await reg.openForAgent("agentB");
      expect(b.status).toBe("failed-closed");
      expect((await reg.openForAgent("agentA")).status).toBe("failed-closed");
    },
    30_000
  );

  // ── C12b-2 item 9: the TCP HOST-ALIAS variant of case (b). ──
  // Runs only when the operator supplies NMM_TEST_TCP_DSN
  // (postgresql://user:password@host:port — the PRODUCTION TCP secret;
  // tests NEVER create roles or passwords).  Without it, the variant is a
  // documented skip, not a silent gap.
  const TCP_DSN = (process.env.NMM_TEST_TCP_DSN ?? "").trim();
  const tcpVariant = TCP_DSN ? it : it.skip;
  tcpVariant(
    "TC-430-086 case (b, TCP host-alias): socket vs TCP alias of the SAME physical database fails both closed (skipped unless NMM_TEST_TCP_DSN is supplied — tests never create roles/passwords)",
    async () => {
      // Parse the operator DSN — host/port/user/password only; the
      // DATABASE stays our throwaway DB.shared, never a production one.
      const url = new URL(TCP_DSN);
      const tcpHost = url.hostname || "localhost";
      const tcpPort = url.port ? Number(url.port) : 5432;
      const tcpUser = decodeURIComponent(url.username || "") || undefined;
      const tcpPassword = decodeURIComponent(url.password || "") || undefined;
      expect(tcpPassword, "operator DSN must carry the TCP secret").toBeTruthy();

      const reg = makeRegistry({
        databaseDefaults: { host: SOCKET_HOST },
        agentDatabases: {
          // agentA: the unix socket; agentB: the TCP host alias.  The
          // config STRINGS differ (host '/var/run/postgresql' vs e.g.
          // 'localhost'), so only the live identity probe can catch it.
          agentA: { database: DB.shared },
          agentB: {
            database: DB.shared,
            host: tcpHost,
            port: tcpPort,
            user: tcpUser,
            password: tcpPassword,
          },
        },
      });
      const a = await reg.openForAgent("agentA");
      expect(a.status).toBe("ready");
      const b = await reg.openForAgent("agentB");
      expect(b.status).toBe("failed-closed");
      expect(b.reason).toBe("same_physical_database");
      expect((await reg.openForAgent("agentA")).status).toBe("failed-closed");
      expect((await reg.openForAgent("agentA")).reason).toBe("same_physical_database");
      await expect(reg.ensureUsable("agentB")).rejects.toBeInstanceOf(
        AgentDatabaseFailedClosedError
      );
    },
    30_000
  );

  it(
    "TC-430-086 control: two DIFFERENT physical databases stay ready",
    async () => {
      const reg = makeRegistry({
        databaseDefaults: { host: SOCKET_HOST },
        agentDatabases: {
          agentA: { database: DB.shared },
          agentC: { database: DB.other },
        },
      });
      expect((await reg.openForAgent("agentA")).status).toBe("ready");
      expect((await reg.openForAgent("agentC")).status).toBe("ready");
      expect(reg.health().status).toBe("ready");
    },
    30_000
  );

  it(
    "TC-430-116/117: no health or log line ever carries a DSN or credential",
    async () => {
      // Re-run an unhealthy-agent flow and inspect EVERY captured surface.
      const reg = makeRegistry({
        databaseDefaults: { host: SOCKET_HOST },
        agentDatabases: { bad: { database: DB.base, host: "127.0.0.1", port: 59999 } },
      });
      await reg.openForAgent("bad");

      const healthJson = JSON.stringify(reg.health());
      const logText = logLines.join("\n");
      for (const surface of [healthJson, logText]) {
        expect(surface).not.toContain("postgres://");
        expect(surface).not.toMatch(/password\s*[:=]/i);
        expect(surface).not.toContain("PGPASSWORD");
      }
    },
    30_000
  );
});
