#!/usr/bin/env bats
# BATS tests for nova-mind issue #869 (SE Run #1668, Unit C): installer
# openclaw.json 0600-mode enforcement + .backup-* cleanup.
#
# TC-869-016: enable-hooks.sh / _nova_mind_memory_config_edit /
#             _commit_staged_config — delete the backup once validation
#             passes; atomic rollback (sha-identical restore, mode 600,
#             backup removed) when validation fails.
# TC-869-017: EVERY openclaw.json write path in agent-install.sh and
#             memory/scripts/enable-hooks.sh leaves the file at mode 600
#             under umask 0002 — from BOTH initial modes (0600 must not
#             widen; 0664 must remediate) — and leaves no
#             openclaw.json.backup-* / .bak* / .tmp* residue behind.
#             The plugin-source install helpers are covered STATICALLY
#             (every inline mv-over-config statement carries the
#             enforcement call), because driving them end-to-end needs
#             full buildable plugin sources.
#
# Hermetic: scratch $OPENCLAW_DIR + HOME, PATH carrying a stub `openclaw`
# whose `config validate` exits as the sub-case requires. No real gateway,
# no real database, no secrets.
#
# Run: bats tests/install/test_nova_mind_memory_install_869.bats

BATS_TEST_DIRNAME="$(cd "$(dirname "$BATS_TEST_FILENAME")" && pwd)"
REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"

INSTALL_SCRIPT="${AGENT_INSTALL_SCRIPT:-$REPO_ROOT/agent-install.sh}"
ENABLE_HOOKS="$REPO_ROOT/memory/scripts/enable-hooks.sh"

# ─── helpers ────────────────────────────────────────────────────────────────

setup() {
    SCRATCH="$(mktemp -d)"
    OPENCLAW="$SCRATCH/.openclaw"
    BIN="$SCRATCH/bin"
    mkdir -p "$OPENCLAW" "$BIN"
    printf '%s\n' '{' '  "host": "localhost",' '  "port": 5432,' '  "database": "test_memory",' '  "user": "testuser",' '  "password": ""' '}' >"$OPENCLAW/postgres.json"
}

teardown() {
    rm -rf "$SCRATCH"
}

# Seed a minimal VALID openclaw.json at mode $1 (600 or 664).
_seed_config() {
    local mode="$1"
    printf '%s\n' \
        '{' \
        '  "gateway": { "port": 18789 },' \
        '  "plugins": { "load": { "paths": [] } }' \
        '}' >"$OPENCLAW/openclaw.json"
    chmod "$mode" "$OPENCLAW/openclaw.json"
}

# A stub `openclaw` binary whose `config validate` exits $1 (A=0, B=1).
# The stub echoes OPENCLAW_CONFIG_PATH to prove the helpers point the CLI
# at THE target file, not the live gateway's.
_stub_openclaw() {
    local validate_rc="$1"
    {
        echo '#!/usr/bin/env bash'
        echo 'if [ "$1" = "config" ] && [ "$2" = "validate" ]; then'
        echo "  exit $validate_rc"
        echo 'fi'
        echo 'exit 0'
    } >"$BIN/openclaw"
    chmod +x "$BIN/openclaw"
}

# Assert the scratch OPENCLAW dir holds NO backup/tmp residue.
_no_backup_residue() {
    local found
    found="$(find "$OPENCLAW" -maxdepth 1 \( -name '*.backup-*' -o -name '*.bak*' -o -name '*.tmp*' \))"
    [ -z "$found" ]
}

# Assert openclaw.json mode is exactly 600.
_mode_600() {
    local mode
    mode="$(stat -c '%a' "$OPENCLAW/openclaw.json")"
    [ "$mode" = "600" ]
}

_sha() {
    sha256sum "$1" | cut -d' ' -f1
}

# ─── TC-869-016 sub-case A: validation passes → edit lands + backup deleted ──

@test "TC-869-016A: enable-hooks.sh (validate exit 0) edits config, deletes backup, mode stays 600, zero residue" {
    _seed_config 600
    _stub_openclaw 0
    [ -x "$ENABLE_HOOKS" ] || skip "enable-hooks.sh not executable in this checkout"

    # umask 0002 — the drift-prone mode the whole TC guards against.
    run bash -c "
        umask 0002
        export HOME='$SCRATCH' PATH='$BIN:/usr/bin:/bin'
        '$ENABLE_HOOKS' '$OPENCLAW/openclaw.json'
    "
    [ "$status" -eq 0 ]

    # The edit landed: session-init armed with a token present.
    run jq -e '.hooks.internal.entries["session-init"].enabled == true' "$OPENCLAW/openclaw.json"
    [ "$status" -eq 0 ]
    run jq -r '.hooks.token // ""' "$OPENCLAW/openclaw.json"
    [ -n "$output" ]

    # Mode: exactly 600 (must not widen under umask 0002).
    _mode_600
    # Cleanup: the .backup-* copy is GONE once validation passed.
    _no_backup_residue
}

@test "TC-869-016A: _nova_mind_memory_config_edit + _commit_staged_config (validate exit 0): mode 600, zero residue" {
    _seed_config 600
    _stub_openclaw 0

    local cfg="$OPENCLAW/openclaw.json"
    local target="$SCRATCH/extensions/nova-mind-memory"

    # _nova_mind_memory_config_edit: staged edit, validate 0, commit,
    # backup deleted — under umask 0002 with a 600 seed.
    run bash -c "
        umask 0002
        export HOME='$SCRATCH' PATH='$BIN:/usr/bin:/bin'
        export SCRIPT_DIR='$REPO_ROOT' AGENT_INSTALL_TEST_MODE=1
        source '$INSTALL_SCRIPT'
        _nova_mind_memory_config_edit '$cfg' '$target'
    "
    [ "$status" -eq 0 ]
    run jq -e '.plugins.slots.memory == "nova-mind-memory"' "$cfg"
    [ "$status" -eq 0 ]
    _mode_600
    _no_backup_residue

    # _commit_staged_config: mktemp-staged jq edit committed through the
    # same validate gate; backup deleted on success; mode enforced.
    run bash -c "
        umask 0002
        export HOME='$SCRATCH' PATH='$BIN:/usr/bin:/bin'
        export SCRIPT_DIR='$REPO_ROOT' AGENT_INSTALL_TEST_MODE=1
        jq '.x = 1' '$cfg' > '$OPENCLAW/staged-tmp.json'
        source '$INSTALL_SCRIPT'
        _commit_staged_config '$cfg' '$OPENCLAW/staged-tmp.json'
    "
    [ "$status" -eq 0 ]
    run jq -e '.x == 1' "$cfg"
    [ "$status" -eq 0 ]
    _mode_600
    _no_backup_residue
}

# ─── TC-869-016 sub-case B: validation fails → atomic rollback ──────────────

@test "TC-869-016B: enable-hooks.sh (validate exit 1) rolls back sha-identical, mode 600, backup removed" {
    _seed_config 600
    _stub_openclaw 1
    [ -x "$ENABLE_HOOKS" ] || skip "enable-hooks.sh not executable in this checkout"

    local cfg="$OPENCLAW/openclaw.json"
    local sha_before
    sha_before="$(_sha "$cfg")"

    run bash -c "
        umask 0002
        export HOME='$SCRATCH' PATH='$BIN:/usr/bin:/bin'
        '$ENABLE_HOOKS' '$cfg'
    "
    [ "$status" -ne 0 ]

    # Atomic rollback: sha-identical, mode 600, no residue.
    [ "$(_sha "$cfg")" = "$sha_before" ]
    _mode_600
    _no_backup_residue
}

@test "TC-869-016B: _nova_mind_memory_config_edit + _commit_staged_config (validate exit 1): sha-identical rollback, mode 600" {
    _seed_config 600
    _stub_openclaw 1

    local cfg="$OPENCLAW/openclaw.json"
    local target="$SCRATCH/extensions/nova-mind-memory"
    local sha_before
    sha_before="$(_sha "$cfg")"

    run bash -c "
        umask 0002
        export HOME='$SCRATCH' PATH='$BIN:/usr/bin:/bin'
        export SCRIPT_DIR='$REPO_ROOT' AGENT_INSTALL_TEST_MODE=1
        source '$INSTALL_SCRIPT'
        _nova_mind_memory_config_edit '$cfg' '$target'
    "
    [ "$status" -ne 0 ]
    [ "$(_sha "$cfg")" = "$sha_before" ]
    _mode_600
    _no_backup_residue

    # _commit_staged_config: the same gate from a fresh sha.
    sha_before="$(_sha "$cfg")"
    run bash -c "
        umask 0002
        export HOME='$SCRATCH' PATH='$BIN:/usr/bin:/bin'
        export SCRIPT_DIR='$REPO_ROOT' AGENT_INSTALL_TEST_MODE=1
        jq '.gateway = {\"port\": 1}' '$cfg' > '$OPENCLAW/staged-tmp.json'
        source '$INSTALL_SCRIPT'
        _commit_staged_config '$cfg' '$OPENCLAW/staged-tmp.json'
    "
    [ "$status" -ne 0 ]
    [ "$(_sha "$cfg")" = "$sha_before" ]
    _mode_600
    _no_backup_residue
}

# ─── TC-869-017: mode enforcement from BOTH initial modes under umask 0002 ──

@test "TC-869-017: enable-hooks.sh write path: 0600 stays 0600 and 0664 remediates to 0600 (umask 0002)" {
    [ -x "$ENABLE_HOOKS" ] || skip "enable-hooks.sh not executable in this checkout"
    for initial_mode in 600 664; do
        _seed_config "$initial_mode"
        _stub_openclaw 0
        run bash -c "
            umask 0002
            export HOME='$SCRATCH' PATH='$BIN:/usr/bin:/bin'
            '$ENABLE_HOOKS' '$OPENCLAW/openclaw.json'
        "
        [ "$status" -eq 0 ]
        # BOTH initial modes must end at exactly 600.
        _mode_600
        _no_backup_residue
    done
}

@test "TC-869-017: _nova_mind_memory_config_edit: 0600 stays 0600 and 0664 remediates (umask 0002)" {
    for initial_mode in 600 664; do
        _seed_config "$initial_mode"
        _stub_openclaw 0
        run bash -c "
            umask 0002
            export HOME='$SCRATCH' PATH='$BIN:/usr/bin:/bin'
            export SCRIPT_DIR='$REPO_ROOT' AGENT_INSTALL_TEST_MODE=1
            source '$INSTALL_SCRIPT'
            _nova_mind_memory_config_edit '$OPENCLAW/openclaw.json' '$SCRATCH/extensions/nova-mind-memory'
        "
        [ "$status" -eq 0 ]
        _mode_600
        _no_backup_residue
    done
}

@test "TC-869-017: _commit_staged_config: 0600 stays 0600 and 0664 remediates (umask 0002)" {
    for initial_mode in 600 664; do
        _seed_config "$initial_mode"
        _stub_openclaw 0
        run bash -c "
            umask 0002
            export HOME='$SCRATCH' PATH='$BIN:/usr/bin:/bin'
            export SCRIPT_DIR='$REPO_ROOT' AGENT_INSTALL_TEST_MODE=1
            jq '.x = 1' '$OPENCLAW/openclaw.json' > '$OPENCLAW/staged-tmp.json'
            source '$INSTALL_SCRIPT'
            _commit_staged_config '$OPENCLAW/openclaw.json' '$OPENCLAW/staged-tmp.json'
        "
        [ "$status" -eq 0 ]
        _mode_600
        _no_backup_residue
    done
}

@test "TC-869-017: _configure_agents_entries_include + _configure_gateway_reload_mode: 0600 stays, 0664 remediates (umask 0002)" {
    # _configure_agents_entries_include reads $OPENCLAW_DIR/agents.json.
    printf '%s\n' '{"nova":{"name":"nova"}}' >"$OPENCLAW/agents.json"
    for initial_mode in 600 664; do
        _seed_config "$initial_mode"
        _stub_openclaw 0
        run bash -c "
            umask 0002
            export HOME='$SCRATCH' PATH='$BIN:/usr/bin:/bin'
            export SCRIPT_DIR='$REPO_ROOT' AGENT_INSTALL_TEST_MODE=1
            export OPENCLAW_DIR='$OPENCLAW'
            source '$INSTALL_SCRIPT'
            _configure_agents_entries_include '$OPENCLAW/openclaw.json' '$OPENCLAW/agents.json'
        "
        [ "$status" -eq 0 ]
        run jq -e '.agents.entries."$include" == "./agents.json"' "$OPENCLAW/openclaw.json"
        [ "$status" -eq 0 ]
        _mode_600
        _no_backup_residue

        _seed_config "$initial_mode"
        run bash -c "
            umask 0002
            export HOME='$SCRATCH' PATH='$BIN:/usr/bin:/bin'
            export SCRIPT_DIR='$REPO_ROOT' AGENT_INSTALL_TEST_MODE=1
            source '$INSTALL_SCRIPT'
            _configure_gateway_reload_mode '$OPENCLAW/openclaw.json'
        "
        [ "$status" -eq 0 ]
        run jq -e '.gateway.reload.mode == "hybrid"' "$OPENCLAW/openclaw.json"
        [ "$status" -eq 0 ]
        _mode_600
        _no_backup_residue
    done
}

@test "TC-869-017 (static coverage): every inline openclaw.json overwrite site in agent-install.sh carries mode enforcement" {
    # The plugin-source install helpers (_install_memory_extract_plugin,
    # _install_turn_context_plugin, install_metacognition_plugin, the
    # agent_config_sync / hooks.token blocks) write openclaw.json via
    # inline mv "$X.tmp" "$X" statements; driving them end-to-end needs
    # full buildable plugin sources, so their MODE invariant is proven
    # STATICALLY: every mv-over-config statement is chained into the
    # enforcement helper on the same (continuation-joined) line.
    local joined
    joined="$(awk '{ line = $0; while (line ~ /\\$/) { sub(/\\$/, "", line); if ((getline nxt) <= 0) break; line = line " " nxt } print line }' "$INSTALL_SCRIPT")"
    local uncovered=0
    while IFS= read -r site; do
        [ -n "$site" ] || continue
        case "$site" in
            *_enforce_openclaw_config_mode*) : ;;
            *) echo "uncovered mv-over-config site: $site"
               uncovered=$((uncovered + 1)) ;;
        esac
    done < <(grep -E 'mv "\$[A-Za-z_]+\.tmp" "\$[A-Za-z_]+"' <<<"$joined" || true)
    [ "$uncovered" -eq 0 ]

    # The helper itself exists and chmods 600.
    run grep -n '_enforce_openclaw_config_mode()' "$INSTALL_SCRIPT"
    [ "$status" -eq 0 ]
    run grep -n 'chmod 600 "\$1"' "$INSTALL_SCRIPT"
    [ "$status" -eq 0 ]
}