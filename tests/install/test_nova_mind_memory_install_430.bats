#!/usr/bin/env bats
# BATS tests for nova-mind issue #430 (SE #1509, H1): the installer wiring
# for the nova-mind-memory plugin.
#
# agent-install.sh must install nova-mind-memory to the extensions dir with
# runtime dependencies only, apply migrations 090-097 in autocommit mode
# (NO -1 flag: 090 batches DO/COMMIT, 096 uses CREATE INDEX CONCURRENTLY),
# and enable the plugin in openclaw.json under the canary/rollback-safe
# slot rules (TC-430-074/075).
#
# Run: bats tests/install/test_nova_mind_memory_install_430.bats

BATS_TEST_DIRNAME="$(cd "$(dirname "$BATS_TEST_FILENAME")" && pwd)"
REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"

PLUGIN_SOURCE="$REPO_ROOT/memory/plugins/nova-mind-memory"
INSTALL_SCRIPT="${AGENT_INSTALL_SCRIPT:-$REPO_ROOT/agent-install.sh}"

# ─── helpers ────────────────────────────────────────────────────────────────

# Scratch layout mirroring test_turn_context_installed_artifact_598.bats:
# a fake repo with stubbed pg-env/peer-detection libs so sourcing
# agent-install.sh in test mode stops at the TEST_MODE guard.
_make_scratch() {
    SCRATCH="$(mktemp -d)"
    OPENCLAW="$SCRATCH/.openclaw"
    mkdir -p "$OPENCLAW"
    printf '%s\n' '{' '  "host": "localhost",' '  "port": 5432,' '  "database": "test_memory",' '  "user": "testuser",' '  "password": ""' '}' >"$OPENCLAW/postgres.json"
    FAKE_REPO="$SCRATCH/repo"
    mkdir -p "$FAKE_REPO/memory/lib" "$FAKE_REPO/lib"
    cp "$INSTALL_SCRIPT" "$FAKE_REPO/agent-install.sh"
    printf '%s\n' 'load_pg_env() { :; }' 'load_pg_superuser_env() { :; }' >"$FAKE_REPO/memory/lib/pg-env.sh"
    printf '%s\n' '# stub' >"$FAKE_REPO/lib/agent-chat-peer-detection.sh"
}

setup() {
    _make_scratch
}

teardown() {
    # Drop a live-test database if this run created one.
    if [ -n "${LIVE_DB_NAME:-}" ]; then
        psql -h /var/run/postgresql -d postgres -c "DROP DATABASE IF EXISTS \"$LIVE_DB_NAME\"" >/dev/null 2>&1 || true
    fi
    rm -rf "$SCRATCH"
}

# ─── TC-430-INST-001: installed artifact ─────────────────────────────────────

@test "TC-430-INST-001: install target has dist + manifest + runtime deps only, imports cleanly" {
    [ -d "$PLUGIN_SOURCE" ] || skip "plugin source not present"

    local SOURCE="$SCRATCH/source"
    local TARGET="$SCRATCH/.openclaw/extensions/nova-mind-memory"
    cp -r "$PLUGIN_SOURCE" "$SOURCE"
    rm -rf "$SOURCE/node_modules" "$SOURCE/dist"

    # Hermetic: SKIP_MIGRATIONS=1 under TEST_MODE so no database is touched.
    run env -i \
        HOME="$SCRATCH" \
        PATH="/usr/bin:/bin:/usr/local/bin" \
        AGENT_INSTALL_TEST_MODE=1 \
        NOVA_MIND_MEMORY_TEST_SKIP_MIGRATIONS=1 \
        SCRIPT_DIR="$FAKE_REPO" \
        OPENCLAW_DIR="$OPENCLAW" \
        NMM_SOURCE="$SOURCE" \
        NMM_TARGET="$TARGET" \
        bash -c '
            set -e
            source "$SCRIPT_DIR/agent-install.sh"
            _install_nova_mind_memory_plugin "$NMM_SOURCE" "$NMM_TARGET"
            exit 0
        '
    [ "$status" -eq 0 ]

    # dist + manifest landed in the target.
    [ -f "$TARGET/dist/index.js" ]
    [ -f "$TARGET/openclaw.plugin.json" ]

    # Build-only packages must NOT be RUNTIME dependencies (devDependencies
    # stay listed in the verbatim-copied package.json — only node_modules is
    # --omit=dev; the 598 convention).
    run jq -e '.dependencies // {} | has("typescript")' "$TARGET/package.json"
    [ "$status" -ne 0 ]
    run jq -e '.dependencies // {} | has("@types/node")' "$TARGET/package.json"
    [ "$status" -ne 0 ]
    run jq -e '.dependencies // {} | has("@types/pg")' "$TARGET/package.json"
    [ "$status" -ne 0 ]
    # And none of them may be INSTALLED in the target.
    [ ! -e "$TARGET/node_modules/.bin/tsc" ]
    [ ! -d "$TARGET/node_modules/typescript" ]

    # Every runtime dependency resolves from the target directory.
    local dep
    for dep in $(jq -r '.dependencies // {} | keys[]' "$TARGET/package.json"); do
        (cd "$TARGET" && node -e "require.resolve('$dep')")
    done

    # The deployed dist imports cleanly from a stripped environment
    # (exactly how the OpenClaw plugin loader would see it).
    run env -i \
        HOME="$SCRATCH" \
        PATH="/usr/bin:/bin:/usr/local/bin" \
        node -e 'import("'"$TARGET"'/dist/index.js").then(() => process.exit(0), (e) => { console.error(String(e)); process.exit(1); })'
    [ "$status" -eq 0 ]
}

# ─── TC-430-INST-002: fresh config ───────────────────────────────────────────

@test "TC-430-INST-002: fresh openclaw.json gets slots.memory=nova-mind-memory, dreaming off, load path; plugins.allow stays ABSENT" {
    local cfg="$OPENCLAW/openclaw.json"
    printf '%s\n' '{"channels":{}}' >"$cfg"

    run env -i \
        HOME="$SCRATCH" \
        PATH="/usr/bin:/bin:/usr/local/bin" \
        AGENT_INSTALL_TEST_MODE=1 \
        SCRIPT_DIR="$FAKE_REPO" \
        OPENCLAW_DIR="$OPENCLAW" \
        NMM_CFG="$cfg" \
        NMM_TARGET="$SCRATCH/.openclaw/extensions/nova-mind-memory" \
        bash -c '
            set -e
            source "$SCRIPT_DIR/agent-install.sh"
            _nova_mind_memory_config_edit "$NMM_CFG" "$NMM_TARGET"
        '
    [ "$status" -eq 0 ]

    # Slot owner set for a fresh (unset) slot.
    [ "$(jq -r '.plugins.slots.memory' "$cfg")" = "nova-mind-memory" ]
    # Deployed default: dreaming OFF (memory-core stays unloaded).
    [ "$(jq -r '.plugins.entries."nova-mind-memory".config.dreaming.enabled' "$cfg")" = "false" ]
    [ "$(jq -r '.plugins.entries."nova-mind-memory".enabled' "$cfg")" = "true" ]
    # Load path registered.
    run jq -e --arg p "$SCRATCH/.openclaw/extensions/nova-mind-memory" \
        '.plugins.load.paths | index($p) != null' "$cfg"
    [ "$status" -eq 0 ]
    # plugins.allow must NOT be created on a config that omits it.
    run jq -e 'has("plugins") and (.plugins | has("allow"))' "$cfg"
    [ "$status" -ne 0 ]
}

# ─── TC-430-INST-003: prod/rollback-shaped config ────────────────────────────

@test "TC-430-INST-003: prod-shaped config appends allow, PRESERVES slots.memory; NOVA_MIND_MEMORY_SLOT switches it" {
    local cfg="$OPENCLAW/openclaw.json"
    printf '%s\n' '{"plugins":{"load":{"paths":["/x/memory-core"]},"allow":["memory-core","turn-context"],"slots":{"memory":"memory-core"},"entries":{"memory-core":{"enabled":true,"config":{"hooks":{"allowConversationAccess":true}}}}}}' >"$cfg"

    # Default (no override): preserve memory-core as slot owner.
    run env -i \
        HOME="$SCRATCH" \
        PATH="/usr/bin:/bin:/usr/local/bin" \
        AGENT_INSTALL_TEST_MODE=1 \
        SCRIPT_DIR="$FAKE_REPO" \
        OPENCLAW_DIR="$OPENCLAW" \
        NMM_CFG="$cfg" \
        NMM_TARGET="$SCRATCH/.openclaw/extensions/nova-mind-memory" \
        bash -c '
            set -e
            source "$SCRIPT_DIR/agent-install.sh"
            _nova_mind_memory_config_edit "$NMM_CFG" "$NMM_TARGET"
        '
    [ "$status" -eq 0 ]

    # allow appended (unique), memory-core entry untouched, slot PRESERVED.
    [ "$(jq -r '.plugins.allow | index("nova-mind-memory") != null' "$cfg")" = "true" ]
    [ "$(jq -r '.plugins.slots.memory' "$cfg")" = "memory-core" ]
    [ "$(jq -r '.plugins.entries."memory-core".config.hooks.allowConversationAccess' "$cfg")" = "true" ]

    # Explicit override switches the slot.
    run env -i \
        HOME="$SCRATCH" \
        PATH="/usr/bin:/bin:/usr/local/bin" \
        AGENT_INSTALL_TEST_MODE=1 \
        NOVA_MIND_MEMORY_SLOT="nova-mind-memory" \
        SCRIPT_DIR="$FAKE_REPO" \
        OPENCLAW_DIR="$OPENCLAW" \
        NMM_CFG="$cfg" \
        NMM_TARGET="$SCRATCH/.openclaw/extensions/nova-mind-memory" \
        bash -c '
            set -e
            source "$SCRIPT_DIR/agent-install.sh"
            _nova_mind_memory_config_edit "$NMM_CFG" "$NMM_TARGET"
        '
    [ "$status" -eq 0 ]
    [ "$(jq -r '.plugins.slots.memory' "$cfg")" = "nova-mind-memory" ]
}

# ─── S2 (nova-mind#860): D1/D3/D8/D13b installer legs ─────────────────────────

@test "D1 (nova-mind#841/#860): agent-install.sh NEVER writes agents.defaults.heartbeat" {
    # The retired key (2026.11.5, #824/#1538) crashed OpenClaw 2026.12.13
    # boots with status=78/CONFIG.  Zero jq WRITE patterns may remain in
    # either installer; the read-only stale-config warning is permitted.
    local n
    n=$(grep -cE "agents[.]defaults[.]heartbeat[.][a-zA-Z]+ *=" "$INSTALL_SCRIPT" || true)
    [ "$n" = "0" ]
    n=$(grep -cE "agents[.]defaults[.]heartbeat[.][a-zA-Z]+ *=" "$REPO_ROOT/shell-install.sh" || true)
    [ "$n" = "0" ]
}

@test "D3 (nova-mind#860): config edit seeds hooks.allowConversationAccess=true (preserving an explicit operator false)" {
    local cfg="$OPENCLAW/openclaw.json"
    printf '%s\n' '{"channels":{}}' >"$cfg"

    run env -i \
        HOME="$SCRATCH" \
        PATH="/usr/bin:/bin:/usr/local/bin" \
        AGENT_INSTALL_TEST_MODE=1 \
        SCRIPT_DIR="$FAKE_REPO" \
        OPENCLAW_DIR="$OPENCLAW" \
        NMM_CFG="$cfg" \
        NMM_TARGET="$SCRATCH/.openclaw/extensions/nova-mind-memory" \
        bash -c '
            set -e
            source "$SCRIPT_DIR/agent-install.sh"
            _nova_mind_memory_config_edit "$NMM_CFG" "$NMM_TARGET"
        '
    [ "$status" -eq 0 ]
    # Seeded true out of the box (typed hooks would otherwise be blocked).
    [ "$(jq -r '.plugins.entries."nova-mind-memory".hooks.allowConversationAccess' "$cfg")" = "true" ]

    # Operator override survives a re-run (false is preserved, not clobbered).
    printf '%s\n' '{"channels":{}}' >"$cfg"
    jq '.plugins.entries."nova-mind-memory" = {"enabled": true, "hooks": {"allowConversationAccess": false}}' "$cfg" >"$cfg.x" && mv "$cfg.x" "$cfg"
    run env -i \
        HOME="$SCRATCH" \
        PATH="/usr/bin:/bin:/usr/local/bin" \
        AGENT_INSTALL_TEST_MODE=1 \
        SCRIPT_DIR="$FAKE_REPO" \
        OPENCLAW_DIR="$OPENCLAW" \
        NMM_CFG="$cfg" \
        NMM_TARGET="$SCRATCH/.openclaw/extensions/nova-mind-memory" \
        bash -c '
            set -e
            source "$SCRIPT_DIR/agent-install.sh"
            _nova_mind_memory_config_edit "$NMM_CFG" "$NMM_TARGET"
        '
    [ "$status" -eq 0 ]
    [ "$(jq -r '.plugins.entries."nova-mind-memory".hooks.allowConversationAccess' "$cfg")" = "false" ]
}

@test "D13b (nova-mind#860): config edit seeds the default agentDatabases entry (existing entries preserved)" {
    local cfg="$OPENCLAW/openclaw.json"
    printf '%s\n' '{"channels":{}}' >"$cfg"

    # DB_NAME is re-derived from postgres.json during source, so the seed
    # database name is re-set AFTER source (the INST-004 pattern).
    run env -i \
        HOME="$SCRATCH" \
        PATH="/usr/bin:/bin:/usr/local/bin" \
        AGENT_NAME="nova-staging" \
        AGENT_INSTALL_TEST_MODE=1 \
        SCRIPT_DIR="$FAKE_REPO" \
        OPENCLAW_DIR="$OPENCLAW" \
        NMM_SEED_DB="nova_staging_memory" \
        NMM_CFG="$cfg" \
        NMM_TARGET="$SCRATCH/.openclaw/extensions/nova-mind-memory" \
        bash -c '
            set -e
            source "$SCRIPT_DIR/agent-install.sh"
            DB_NAME="$NMM_SEED_DB"
            _nova_mind_memory_config_edit "$NMM_CFG" "$NMM_TARGET"
        '
    [ "$status" -eq 0 ]
    # `openclaw memory status` works out of the box (no --agent).
    [ "$(jq -r '.plugins.entries."nova-mind-memory".config.agentDatabases."nova-staging".database' "$cfg")" = "nova_staging_memory" ]

    # Existing operator entries are preserved (never clobbered).
    printf '%s\n' '{"channels":{}}' >"$cfg"
    jq '.plugins.entries."nova-mind-memory" = {"enabled": true, "config": {"agentDatabases": {"existing-agent": {"database": "existing_memory", "host": "elsewhere"}}}}' "$cfg" >"$cfg.x" && mv "$cfg.x" "$cfg"
    run env -i \
        HOME="$SCRATCH" \
        PATH="/usr/bin:/bin:/usr/local/bin" \
        AGENT_NAME="nova-staging" \
        AGENT_INSTALL_TEST_MODE=1 \
        SCRIPT_DIR="$FAKE_REPO" \
        OPENCLAW_DIR="$OPENCLAW" \
        NMM_SEED_DB="nova_staging_memory" \
        NMM_CFG="$cfg" \
        NMM_TARGET="$SCRATCH/.openclaw/extensions/nova-mind-memory" \
        bash -c '
            set -e
            source "$SCRIPT_DIR/agent-install.sh"
            DB_NAME="$NMM_SEED_DB"
            _nova_mind_memory_config_edit "$NMM_CFG" "$NMM_TARGET"
        '
    [ "$status" -eq 0 ]
    [ "$(jq -r '.plugins.entries."nova-mind-memory".config.agentDatabases."existing-agent".database' "$cfg")" = "existing_memory" ]
    [ "$(jq -r '.plugins.entries."nova-mind-memory".config.agentDatabases."existing-agent".host' "$cfg")" = "elsewhere" ]
    [ "$(jq -r '.plugins.entries."nova-mind-memory".config.agentDatabases."nova-staging".database' "$cfg")" = "nova_staging_memory" ]
}

@test "D8 (nova-mind#860): memory-extract entry persists to openclaw.json WITHOUT an op_openrouter secrets provider; config validates" {
    [ -d "$REPO_ROOT/memory/plugins/memory-extract" ] || skip "memory-extract source not present"

    local SOURCE="$SCRATCH/source-mx"
    local TARGET="$SCRATCH/.openclaw/extensions/memory-extract"
    cp -r "$REPO_ROOT/memory/plugins/memory-extract" "$SOURCE"
    rm -rf "$SOURCE/node_modules" "$SOURCE/dist"

    # Fresh staging shape: NO secrets.providers at all.
    printf '%s\n' '{"channels":{}}' >"$OPENCLAW/openclaw.json"

    run env -i \
        HOME="$SCRATCH" \
        PATH="/usr/bin:/bin:/usr/local/bin" \
        AGENT_INSTALL_TEST_MODE=1 \
        SCRIPT_DIR="$FAKE_REPO" \
        OPENCLAW_DIR="$OPENCLAW" \
        MX_SOURCE="$SOURCE" \
        MX_TARGET="$TARGET" \
        MX_CFG="$OPENCLAW/openclaw.json" \
        bash -c '
            set -e
            source "$SCRIPT_DIR/agent-install.sh"
            _install_memory_extract_plugin "$MX_SOURCE" "$MX_TARGET"
        '
    [ "$status" -eq 0 ] || {
        echo "$output" >&2
        return 1
    }

    # D8: the staged registration is COMMITTED even without a provider.
    [ "$(jq -r '.plugins.entries."memory-extract".enabled' "$OPENCLAW/openclaw.json")" = "true" ]
    run jq -e --arg p "$TARGET" '.plugins.load.paths | index($p) != null' "$OPENCLAW/openclaw.json"
    [ "$status" -eq 0 ]
    # artifacts
    [ -f "$TARGET/dist/index.js" ]
    [ -f "$TARGET/openclaw.plugin.json" ]

    # Full staging-shaped config passes the REAL validator (plugin resolvable
    # through load.paths) when the CLI is present.
    if command -v openclaw >/dev/null 2>&1; then
        run env OPENCLAW_CONFIG_PATH="$OPENCLAW/openclaw.json" openclaw config validate
        [ "$status" -eq 0 ] || {
            echo "validate output: $output" >&2
            return 1
        }
    fi
}

@test "098 + 010 migrations are idempotent on a live throwaway DB (D7/D13b)" {
    command -v psql >/dev/null || skip "psql not available"

    LIVE_DB_NAME="nova_mind_430_inst9810_$$${RANDOM}"
    psql -h /var/run/postgresql -d postgres -c "CREATE DATABASE \"$LIVE_DB_NAME\"" >/dev/null

    # extraction_failures base (085 + 086 = PRE-098 CHECK), then 098 twice.
    psql -h /var/run/postgresql -d "$LIVE_DB_NAME" >/dev/null <<'SQL'
CREATE TABLE IF NOT EXISTS channel_transcripts (id BIGSERIAL PRIMARY KEY);
SQL
    psql -h /var/run/postgresql -d "$LIVE_DB_NAME" -v ON_ERROR_STOP=1 -f "$REPO_ROOT/memory/migrations/085_extraction_failures.sql" >/dev/null
    psql -h /var/run/postgresql -d "$LIVE_DB_NAME" -v ON_ERROR_STOP=1 -f "$REPO_ROOT/memory/migrations/086_extraction_failures_json_parse_failure.sql" >/dev/null
    psql -h /var/run/postgresql -d "$LIVE_DB_NAME" -v ON_ERROR_STOP=1 -f "$REPO_ROOT/memory/plugins/nova-mind-memory/database/migrations/098_extraction_failures_outbound_send_failed.sql" >/dev/null
    psql -h /var/run/postgresql -d "$LIVE_DB_NAME" -v ON_ERROR_STOP=1 -f "$REPO_ROOT/memory/plugins/nova-mind-memory/database/migrations/098_extraction_failures_outbound_send_failed.sql" >/dev/null

    # The widened CHECK accepts the outbound reason (twice-run = idempotent).
    psql -h /var/run/postgresql -d "$LIVE_DB_NAME" -tAc "INSERT INTO extraction_failures (channel_transcript_id, session_key, sender_name, sender_id, content, stderr_tail, stdout_tail, exit_code, failure_reason, status) VALUES (NULL, 's', 'n', 'i', 'c', 'e', '', NULL, 'outbound_send_failed', 'unreplayable')" >/dev/null
    [ "$(psql -h /var/run/postgresql -d "$LIVE_DB_NAME" -tAc "SELECT count(*)::int FROM extraction_failures WHERE failure_reason='outbound_send_failed' AND status='unreplayable'")" = "1" ]

    # 010: standalone shape (regular shared_bootstrap_context without the
    # column) gets it added; fresh-db and re-run paths stay clean.
    psql -h /var/run/postgresql -d "$LIVE_DB_NAME" >/dev/null <<'SQL'
CREATE TABLE IF NOT EXISTS shared_bootstrap_context (id serial PRIMARY KEY, payload text);
SQL
    psql -h /var/run/postgresql -d "$LIVE_DB_NAME" -v ON_ERROR_STOP=1 -f "$REPO_ROOT/database/pre-migrations/010-ensure-bootstrap-priority-rank.sql" >/dev/null
    psql -h /var/run/postgresql -d "$LIVE_DB_NAME" -v ON_ERROR_STOP=1 -f "$REPO_ROOT/database/pre-migrations/010-ensure-bootstrap-priority-rank.sql" >/dev/null
    [ "$(psql -h /var/run/postgresql -d "$LIVE_DB_NAME" -tAc "SELECT count(*) FROM information_schema.columns WHERE table_name='shared_bootstrap_context' AND column_name='priority_rank'")" = "1" ]

    psql -h /var/run/postgresql -d postgres -c "DROP DATABASE \"$LIVE_DB_NAME\"" >/dev/null
    LIVE_DB_NAME=""
}

# ─── TC-430-INST-004: live throwaway DB migrations ────────────────────────────

@test "TC-430-INST-004: migrations 090-097 apply idempotently to a throwaway DB with real base DDL" {
    [ -d "$PLUGIN_SOURCE" ] || skip "plugin source not present"
    command -v psql >/dev/null || skip "psql not available"

    # Throwaway database only (SE #1509 safety): nova_mind_430_inst_*.
    LIVE_DB_NAME="nova_mind_430_inst_$$${RANDOM}"
    psql -h /var/run/postgresql -d postgres -c "CREATE DATABASE \"$LIVE_DB_NAME\"" >/dev/null

    # Minimal REAL base (the 090-097 prerequisite slice of
    # database/schema.sql): pgvector + memory_embeddings.
    psql -h /var/run/postgresql -d "$LIVE_DB_NAME" >/dev/null <<'SQL'
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE IF NOT EXISTS memory_embeddings (
    id SERIAL,
    source_type varchar(50) NOT NULL,
    source_id text,
    content text NOT NULL,
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now(),
    confidence real DEFAULT 1.0,
    last_confirmed_at timestamptz DEFAULT now(),
    embedding vector(1024),
    CONSTRAINT memory_embeddings_pkey PRIMARY KEY (id)
);
SQL

    local SOURCE="$SCRATCH/source"
    local TARGET="$SCRATCH/.openclaw/extensions/nova-mind-memory"
    cp -r "$PLUGIN_SOURCE" "$SOURCE"
    rm -rf "$SOURCE/node_modules" "$SOURCE/dist"

    # Two passes against the throwaway DB (migrations ON, no skip): the
    # second pass proves idempotency on the autocommit path.  AMBIENT env
    # (no env -i): unlike the hermetic artifact tests, the migration path
    # needs the operator's normal auth (~/.pgpass) — exactly how a real
    # agent-install.sh run authenticates.  OPENCLAW_DIR still points at
    # the scratch dir so the config edit never touches a real config.
    local pass
    for pass in 1 2; do
        run env \
            AGENT_INSTALL_TEST_MODE=1 \
            SCRIPT_DIR="$FAKE_REPO" \
            OPENCLAW_DIR="$OPENCLAW" \
            NMM_SOURCE="$SOURCE" \
            NMM_TARGET="$TARGET" \
            NMM_DB_USER="$(id -un)" \
            NMM_DB_NAME="$LIVE_DB_NAME" \
            bash -c '
                set -e
                source "$SCRIPT_DIR/agent-install.sh"
                # Override the postgres.json-derived targets AFTER the
                # source (section 3 sets them from the ambient config).
                DB_USER="$NMM_DB_USER"
                DB_NAME="$NMM_DB_NAME"
                _install_nova_mind_memory_plugin "$NMM_SOURCE" "$NMM_TARGET"
            '
        [ "$status" -eq 0 ] || {
            echo "pass $pass failed:" >&2
            echo "$output" >&2
            return 1
        }
    done

    # All 090-097 objects exist.
    local obj
    for obj in nova_intents nova_maintenance_state nova_reflections \
               nova_sweep_extraction_queue nova_flush_notes \
               idx_memory_embeddings_content_fts idx_nova_flush_notes_content_fts \
               idx_nova_flush_notes_vector idx_memory_embeddings_model; do
        [ "$(psql -h /var/run/postgresql -d "$LIVE_DB_NAME" -tAc "SELECT to_regclass('$obj') IS NOT NULL")" = "t" ] || {
            echo "missing object: $obj" >&2
            return 1
        }
    done
    # 090 column + 097 review columns.
    [ "$(psql -h /var/run/postgresql -d "$LIVE_DB_NAME" -tAc "SELECT count(*) FROM information_schema.columns WHERE table_name='memory_embeddings' AND column_name='embedding_model'")" = "1" ]
    [ "$(psql -h /var/run/postgresql -d "$LIVE_DB_NAME" -tAc "SELECT count(*) FROM information_schema.columns WHERE table_name='nova_reflections' AND column_name LIKE 'review_%'")" = "5" ]
    [ "$(psql -h /var/run/postgresql -d "$LIVE_DB_NAME" -tAc "SELECT count(*) FROM information_schema.columns WHERE table_name='nova_reflections' AND column_name='review_attempts'")" = "1" ]

    psql -h /var/run/postgresql -d postgres -c "DROP DATABASE \"$LIVE_DB_NAME\"" >/dev/null
    LIVE_DB_NAME=""
}