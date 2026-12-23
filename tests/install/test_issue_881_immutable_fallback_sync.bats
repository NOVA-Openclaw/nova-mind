#!/usr/bin/env bats
# BATS tests for nova-mind#881 (+ #885 Suite B2): immutable/unwritable
# target handling in agent-install.sh sync_directory() and
# cognition/focus/bootstrap-context/install.sh sync_fallback_files().
#
# Covers TC-881-INST-001..009 from the SE Run #1680 test design
# (memory/se-runs/se-1680-test-cases.md §2.2).
#
# Safety: no sudo, no real chattr. Targets are made effectively immutable
# from the test user's perspective via `chmod 0444` plus PATH-prepended
# `lsattr` shims; a restricted-PATH sub-case exercises a missing `lsattr`.

BATS_TEST_DIRNAME="$(cd "$(dirname "$BATS_TEST_FILENAME")" && pwd)"
REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
INSTALLER="$REPO_ROOT/agent-install.sh"
COGNITION_INSTALLER="$REPO_ROOT/cognition/focus/bootstrap-context/install.sh"

setup() {
    SRC="$(mktemp -d)"
    TGT="$(mktemp -d)"
    SHIM_DIR="$(mktemp -d)"
    SYNC_OUT_FILE=""
    _install_lsattr_shim
    export FORCE_INSTALL=0
}

teardown() {
    [ -n "${SYNC_OUT_FILE:-}" ] && rm -f "$SYNC_OUT_FILE"
    chmod -R u+w "$SRC" "$TGT" "$SHIM_DIR" 2>/dev/null || true
    rm -rf "$SRC" "$TGT" "$SHIM_DIR"
}

# lsattr shim: attribute column from $LSATTR_SHIM_ATTRS (default: plain
# extents flag, no 'i'), exit code from $LSATTR_SHIM_EXIT, optional stderr
# from $LSATTR_SHIM_STDERR (tmpfs "Operation not supported" emulation).
_install_lsattr_shim() {
    mkdir -p "$SHIM_DIR/bin"
    cat >"$SHIM_DIR/bin/lsattr" <<'EOF'
#!/usr/bin/env bash
if [ -n "${LSATTR_SHIM_STDERR:-}" ]; then
    printf '%s\n' "$LSATTR_SHIM_STDERR" >&2
fi
printf '%s %s\n' "${LSATTR_SHIM_ATTRS:---------------e-------}" "${@: -1}"
exit "${LSATTR_SHIM_EXIT:-0}"
EOF
    chmod +x "$SHIM_DIR/bin/lsattr"
    export PATH="$SHIM_DIR/bin:$PATH"
}

# Source sync_directory + helpers from the installer under the same shell
# options the installer runs with (set -euo pipefail), with the globals the
# functions expect.
_source_sync_directory() {
    RED='\033[0;31m'
    GREEN='\033[0;32m'
    YELLOW='\033[1;33m'
    BLUE='\033[0;34m'
    NC='\033[0m'
    CHECK_MARK="${GREEN}✅${NC}"
    CROSS_MARK="${RED}❌${NC}"
    WARNING="${YELLOW}⚠️${NC}"
    INFO="${BLUE}ℹ️${NC}"
    SYNC_UPDATED=0
    SYNC_SKIPPED=0
    SYNC_ADDED=0
    SYNC_IMMUTABLE=0

    local fn
    for fn in _immutable_or_unwritable_target _report_immutable_target sync_directory; do
        local body
        body="$(awk -v fn="$fn" '
            $0 == fn"() {" { in_fn = 1 }
            in_fn { print }
            in_fn && /^}$/ { exit }
        ' "$INSTALLER")"
        if [ -z "$body" ]; then
            echo "$fn not found in $INSTALLER" >&2
            return 1
        fi
        eval "$body"
    done
    set -euo pipefail
}

# Source sync_fallback_files from the cognition bootstrap installer.
_source_sync_fallback_files() {
    local body
    body="$(awk '
        $0 == "sync_fallback_files() {" { in_fn = 1 }
        in_fn { print }
        in_fn && /^}$/ { exit }
    ' "$COGNITION_INSTALLER")"
    if [ -z "$body" ]; then
        echo "sync_fallback_files not found in $COGNITION_INSTALLER" >&2
        return 1
    fi
    eval "$body"
    set -e
}

# Call sync_directory directly (NOT under `run`) so the SYNC_* counters stay
# in this shell: output is captured via a file — command substitution would
# run the function in a subshell and lose the counter updates.
_call_sync_directory() {
    SYNC_OUT_FILE="$(mktemp)"
    if sync_directory "$SRC" "$TGT" "bootstrap-context files" >"$SYNC_OUT_FILE" 2>&1; then
        SYNC_RC=0
    else
        SYNC_RC=$?
    fi
    SYNC_OUT="$(cat "$SYNC_OUT_FILE")"
    rm -f "$SYNC_OUT_FILE"
}

# ─── TC-881-INST-001: unchanged immutable target skips quietly ─────────────────

@test "TC-881-INST-001: unchanged immutable target -> (unchanged, skipped), zero warnings" {
    mkdir -p "$SRC/fallback" "$TGT/fallback"
    printf 'shared content v1\n' >"$SRC/fallback/AGENTS.md"
    printf 'shared content v1\n' >"$TGT/fallback/AGENTS.md"
    chmod 0444 "$TGT/fallback/AGENTS.md"
    export LSATTR_SHIM_ATTRS='----i---------e-------'

    _source_sync_directory
    _call_sync_directory

    [ "$SYNC_RC" -eq 0 ]
    [[ "$SYNC_OUT" == *"fallback/AGENTS.md (unchanged, skipped)"* ]]
    [[ "$SYNC_OUT" != *"chattr"* ]]
    [[ "$SYNC_OUT" != *"Operation not permitted"* ]]
    [ "$SYNC_SKIPPED" -eq 1 ]
    [ "$SYNC_UPDATED" -eq 0 ]
    [ "$SYNC_ADDED" -eq 0 ]
    [ "$SYNC_IMMUTABLE" -eq 0 ]
}

# ─── TC-881-INST-002: changed immutable target -> actionable diagnostic ───────

@test "TC-881-INST-002: changed immutable target (0644, lsattr +i) -> diagnostic, no raw cp abort" {
    mkdir -p "$SRC/fallback" "$TGT/fallback"
    printf 'new bootstrap content\n' >"$SRC/fallback/AGENTS.md"
    printf 'old bootstrap content\n' >"$TGT/fallback/AGENTS.md"
    chmod 0644 "$TGT/fallback/AGENTS.md"
    export LSATTR_SHIM_ATTRS='----i---------e-------'

    _source_sync_directory
    _call_sync_directory

    [ "$SYNC_RC" -eq 0 ]
    [[ "$SYNC_OUT" != *"cp: cannot create regular file"* ]]
    [[ "$SYNC_OUT" != *"Operation not permitted"* ]]
    [[ "$SYNC_OUT" == *"fallback/AGENTS.md (immutable/unwritable target — NOT updated)"* ]]
    [[ "$SYNC_OUT" == *"target: $TGT/fallback/AGENTS.md"* ]]
    [[ "$SYNC_OUT" == *"source: $SRC/fallback/AGENTS.md"* ]]
    [[ "$SYNC_OUT" == *"sudo chattr -i $TGT/fallback/AGENTS.md"* ]]
    [[ "$SYNC_OUT" == *"sudo install -o root -g root -m 0444 $SRC/fallback/AGENTS.md $TGT/fallback/AGENTS.md"* ]]
    [[ "$SYNC_OUT" == *"sudo chattr +i $TGT/fallback/AGENTS.md"* ]]
    # Previous bytes preserved; never falsely reported as updated.
    [ "$(cat "$TGT/fallback/AGENTS.md")" = "old bootstrap content" ]
    [ "$SYNC_UPDATED" -eq 0 ]
    [ "$SYNC_IMMUTABLE" -eq 1 ]
}

@test "TC-881-INST-002b: changed immutable target (0444, lsattr +i) -> same diagnostic" {
    mkdir -p "$SRC/fallback" "$TGT/fallback"
    printf 'new bootstrap content\n' >"$SRC/fallback/AGENTS.md"
    printf 'old bootstrap content\n' >"$TGT/fallback/AGENTS.md"
    chmod 0444 "$TGT/fallback/AGENTS.md"
    export LSATTR_SHIM_ATTRS='----i---------e-------'

    _source_sync_directory
    _call_sync_directory

    [ "$SYNC_RC" -eq 0 ]
    [[ "$SYNC_OUT" != *"Operation not permitted"* ]]
    [[ "$SYNC_OUT" == *"sudo chattr -i $TGT/fallback/AGENTS.md"* ]]
    [ "$(cat "$TGT/fallback/AGENTS.md")" = "old bootstrap content" ]
    [ "$SYNC_UPDATED" -eq 0 ]
}

# ─── TC-881-INST-003: mixed immutable + writable + added files continue ───────

@test "TC-881-INST-003: mixed sync continues past immutable target" {
    mkdir -p "$SRC/fallback" "$TGT/fallback"
    printf 'changed locked\n' >"$SRC/fallback/AGENTS.md"
    printf 'old locked\n' >"$TGT/fallback/AGENTS.md"
    chmod 0444 "$TGT/fallback/AGENTS.md"
    printf 'changed writable\n' >"$SRC/fallback/SOUL.md"
    printf 'old writable\n' >"$TGT/fallback/SOUL.md"
    printf 'brand new doc\n' >"$SRC/fallback/NEW_DOC.md"
    # Shim: 'i' only for the locked target.
    printf '%s\n' \
        '#!/usr/bin/env bash' \
        'case "${@: -1}" in' \
        '  *AGENTS.md) printf "%s %s\n" "----i---------e-------" "${@: -1}"; exit 0;;' \
        '  *) printf "%s %s\n" "--------------e-------" "${@: -1}"; exit 0;;' \
        'esac' >"$SHIM_DIR/bin/lsattr"

    _source_sync_directory
    _call_sync_directory

    [ "$SYNC_RC" -eq 0 ]
    [[ "$SYNC_OUT" == *"fallback/AGENTS.md (immutable/unwritable target — NOT updated)"* ]]
    [ "$(cat "$TGT/fallback/AGENTS.md")" = "old locked" ]
    [ "$(cat "$TGT/fallback/SOUL.md")" = "changed writable" ]
    [ "$SYNC_UPDATED" -eq 1 ]
    [ "$(cat "$TGT/fallback/NEW_DOC.md")" = "brand new doc" ]
    [ "$SYNC_ADDED" -eq 1 ]
    [[ "$SYNC_OUT" == *"1 immutable-skipped"* ]]
}

# ─── TC-881-INST-004: failing / missing lsattr under set -euo pipefail ────────

@test "TC-881-INST-004a: failing lsattr (tmpfs) + 0444 target -> writeability fallback, no crash" {
    mkdir -p "$SRC/fallback" "$TGT/fallback"
    printf 'new content\n' >"$SRC/fallback/AGENTS.md"
    printf 'old content\n' >"$TGT/fallback/AGENTS.md"
    chmod 0444 "$TGT/fallback/AGENTS.md"
    printf 'new sibling\n' >"$SRC/fallback/SOUL.md"
    printf 'old sibling\n' >"$TGT/fallback/SOUL.md"
    export LSATTR_SHIM_EXIT=1
    export LSATTR_SHIM_STDERR='lsattr: Operation not supported While reading flags on file'

    _source_sync_directory
    _call_sync_directory

    [ "$SYNC_RC" -eq 0 ]
    [[ "$SYNC_OUT" != *"cp: cannot create regular file"* ]]
    [[ "$SYNC_OUT" == *"fallback/AGENTS.md (immutable/unwritable target — NOT updated)"* ]]
    [[ "$SYNC_OUT" == *"sudo chattr -i $TGT/fallback/AGENTS.md"* ]]
    [ "$(cat "$TGT/fallback/AGENTS.md")" = "old content" ]
    [ "$(cat "$TGT/fallback/SOUL.md")" = "new sibling" ]
    [ "$SYNC_UPDATED" -eq 1 ]
}

@test "TC-881-INST-004b: missing lsattr (restricted PATH) + 0444 target -> writeability fallback" {
    mkdir -p "$SRC/fallback" "$TGT/fallback"
    printf 'new content\n' >"$SRC/fallback/AGENTS.md"
    printf 'old content\n' >"$TGT/fallback/AGENTS.md"
    chmod 0444 "$TGT/fallback/AGENTS.md"
    printf 'new sibling\n' >"$SRC/fallback/SOUL.md"
    printf 'old sibling\n' >"$TGT/fallback/SOUL.md"

    # Restricted bin: every tool sync_directory needs EXCEPT lsattr.
    local restricted
    restricted="$(mktemp -d)"
    for tool in sha256sum awk find sed cp mkdir dirname grep; do
        ln -s "$(command -v "$tool")" "$restricted/$tool"
    done

    _source_sync_directory
    SYNC_OUT_FILE="$(mktemp)"
    # shellcheck disable=SC2030
    if PATH="$restricted" sync_directory "$SRC" "$TGT" "bootstrap-context files" >"$SYNC_OUT_FILE" 2>&1; then
        SYNC_RC=0
    else
        SYNC_RC=$?
    fi
    SYNC_OUT="$(cat "$SYNC_OUT_FILE")"
    rm -f "$SYNC_OUT_FILE"
    rm -rf "$restricted"

    [ "$SYNC_RC" -eq 0 ]
    [[ "$SYNC_OUT" != *"cp: cannot create regular file"* ]]
    [[ "$SYNC_OUT" == *"fallback/AGENTS.md (immutable/unwritable target — NOT updated)"* ]]
    [ "$(cat "$TGT/fallback/AGENTS.md")" = "old content" ]
    [ "$(cat "$TGT/fallback/SOUL.md")" = "new sibling" ]
}

# ─── TC-881-INST-005: FORCE_INSTALL=1 with immutable target ────────────────────

@test "TC-881-INST-005: FORCE_INSTALL=1 with immutable target never aborts" {
    mkdir -p "$SRC/fallback" "$TGT/fallback"
    printf 'forced new\n' >"$SRC/fallback/AGENTS.md"
    printf 'old locked\n' >"$TGT/fallback/AGENTS.md"
    chmod 0444 "$TGT/fallback/AGENTS.md"
    export LSATTR_SHIM_ATTRS='----i---------e-------'

    # (a) changed content under force: diagnostic, never a raw cp abort.
    export FORCE_INSTALL=1
    _source_sync_directory
    _call_sync_directory
    [ "$SYNC_RC" -eq 0 ]
    [[ "$SYNC_OUT" != *"cp: cannot create regular file"* ]]
    [[ "$SYNC_OUT" != *"Operation not permitted"* ]]
    [[ "$SYNC_OUT" == *"sudo chattr -i $TGT/fallback/AGENTS.md"* ]]
    [ "$(cat "$TGT/fallback/AGENTS.md")" = "old locked" ]
    [ "$SYNC_UPDATED" -eq 0 ]
    [ "$SYNC_IMMUTABLE" -eq 1 ]

    # (b) identical content under force: skips cleanly, no abort.
    printf 'old locked\n' >"$SRC/fallback/AGENTS.md"
    _call_sync_directory
    [ "$SYNC_RC" -eq 0 ]
    [[ "$SYNC_OUT" != *"cp: cannot create regular file"* ]]
    [ "$SYNC_SKIPPED" -eq 1 ]
}

# ─── TC-881-INST-006: happy path writable updated & added ──────────────────────

@test "TC-881-INST-006: writable target -> added + updated + skipped all tracked" {
    mkdir -p "$SRC/fallback" "$SRC/hook/sub" "$TGT/fallback"
    printf 'same\n' >"$SRC/fallback/SAME.md"
    printf 'same\n' >"$TGT/fallback/SAME.md"
    printf 'changed\n' >"$SRC/fallback/CHANGED.md"
    printf 'old\n' >"$TGT/fallback/CHANGED.md"
    printf 'nested new\n' >"$SRC/hook/sub/new.ts"

    _source_sync_directory
    _call_sync_directory

    [ "$SYNC_RC" -eq 0 ]
    [ "$SYNC_ADDED" -eq 1 ]
    [ "$SYNC_UPDATED" -eq 1 ]
    [ "$SYNC_SKIPPED" -eq 1 ]
    [ "$(cat "$TGT/fallback/CHANGED.md")" = "changed" ]
    [ "$(cat "$TGT/hook/sub/new.ts")" = "nested new" ]
    [[ "$SYNC_OUT" == *"Summary: 3 bootstrap-context files"* ]]
}

# ─── TC-881-INST-007: lsattr path letter-'i' false-positive guard ──────────────

@test "TC-881-INST-007: filenames containing 'i' never false-positive as immutable" {
    mkdir -p "$SRC/fallback" "$SRC/dir_with_i" "$TGT/fallback" "$TGT/dir_with_i"
    printf 'new identity\n' >"$SRC/fallback/IDENTITY.md"
    printf 'old identity\n' >"$TGT/fallback/IDENTITY.md"
    printf 'new init\n' >"$SRC/dir_with_i/init.md"
    printf 'old init\n' >"$TGT/dir_with_i/init.md"
    chmod 0644 "$TGT/fallback/IDENTITY.md" "$TGT/dir_with_i/init.md"

    _source_sync_directory
    _call_sync_directory

    [ "$SYNC_RC" -eq 0 ]
    [ "$SYNC_UPDATED" -eq 2 ]
    [[ "$SYNC_OUT" != *"immutable/unwritable"* ]]
    [[ "$SYNC_OUT" != *"chattr"* ]]
    [ "$(cat "$TGT/fallback/IDENTITY.md")" = "new identity" ]
    [ "$(cat "$TGT/dir_with_i/init.md")" = "new init" ]
}

# ─── TC-881-INST-008: cognition install.sh fallback copy (secondary path) ─────

@test "TC-881-INST-008: cognition install.sh fallback copy warns on immutable AGENTS.md, copies siblings" {
    local src_fallback="$SRC/bootstrap-context/fallback"
    mkdir -p "$src_fallback" "$TGT"
    printf 'fresh fallback agents v2\n' >"$src_fallback/AGENTS.md"
    printf 'fresh fallback soul v2\n' >"$src_fallback/SOUL.md"
    # Simulates the real-world 707-byte immutable ~/.openclaw/bootstrap-fallback/AGENTS.md.
    printf 'outdated stuck content\n' >"$TGT/AGENTS.md"
    chmod 0444 "$TGT/AGENTS.md"
    printf 'old soul\n' >"$TGT/SOUL.md"

    _source_sync_fallback_files
    local out rc
    out="$(sync_fallback_files "$src_fallback" "$TGT" 2>&1)"
    rc=$?

    [ "$rc" -eq 0 ]
    [[ "$out" == *"immutable/unwritable"* ]]
    [[ "$out" == *"sudo chattr -i $TGT/AGENTS.md"* ]]
    [[ "$out" == *"sudo install -o root -g root -m 0444 $src_fallback/AGENTS.md $TGT/AGENTS.md"* ]]
    [[ "$out" == *"sudo chattr +i $TGT/AGENTS.md"* ]]
    # Honest summary: does NOT claim all files copied.
    [[ "$out" == *"1 not updated (immutable/unwritable)"* ]]
    [[ "$out" != *"Fallback files copied"* ]]
    # Immutable target untouched; writable sibling updated.
    [ "$(cat "$TGT/AGENTS.md")" = "outdated stuck content" ]
    [ "$(cat "$TGT/SOUL.md")" = "fresh fallback soul v2" ]
}

@test "TC-881-INST-008b: cognition install.sh fallback copy clean pass reports copies" {
    local src_fallback="$SRC/bootstrap-context/fallback"
    mkdir -p "$src_fallback" "$TGT"
    printf 'fresh fallback agents v2\n' >"$src_fallback/AGENTS.md"
    printf 'fresh fallback soul v2\n' >"$src_fallback/SOUL.md"

    _source_sync_fallback_files
    local out rc
    out="$(sync_fallback_files "$src_fallback" "$TGT" 2>&1)"
    rc=$?

    [ "$rc" -eq 0 ]
    [[ "$out" == *"2 copied, 0 unchanged, 0 not updated"* ]]
    [ "$(cat "$TGT/AGENTS.md")" = "fresh fallback agents v2" ]
}

# ─── TC-881-INST-009: ShellCheck gate ──────────────────────────────────────────

@test "TC-881-INST-009: shellcheck zero new warnings on modified installers" {
    command -v shellcheck >/dev/null || skip "shellcheck not installed"

    run shellcheck "$INSTALLER"
    [ "$status" -eq 0 ]

    # install.sh carries the pre-existing info-level SC1091 (external
    # source path, line 17, present on the baseline revision too); no
    # OTHER warning or error may appear.
    run shellcheck "$COGNITION_INSTALLER"
    local total sc1091
    total="$(grep -c 'SC[0-9][0-9][0-9][0-9]' <<<"$output")"
    sc1091="$(grep -c 'SC1091' <<<"$output")"
    [ "$total" -eq "$sc1091" ]
}
