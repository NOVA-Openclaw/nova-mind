#!/bin/bash
# Bootstrap Context System Installer
# Installs database schema, hook, and fallback files

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OPENCLAW_DIR="$HOME/.openclaw"
HOOK_DIR="$OPENCLAW_DIR/hooks/db-bootstrap-context"
FALLBACK_DIR="$OPENCLAW_DIR/bootstrap-fallback"

# Load shared agent DB resolver. Explicit PGDATABASE/postgres.json wins;
# otherwise the DB is "$(whoami)_memory". Issue: nova-mind #775.
PG_ENV_SH="$OPENCLAW_DIR/lib/pg-env.sh"
if [ -f "$PG_ENV_SH" ]; then
    # shellcheck source=../../../../memory/lib/pg-env.sh
    source "$PG_ENV_SH"
fi
DB_NAME="${DB_NAME:-$(resolve_agent_db)}"

# Sanity: never silently connect as the postgres superuser.
DB_USER="${DB_USER:-$(whoami)}"
if [ "$DB_USER" = "postgres" ]; then
    echo "❌ Error: This installer must run as the agent peer, not postgres." >&2
    exit 1
fi

echo "=== Bootstrap Context System Installation ==="
echo ""

# Check prerequisites
if ! command -v psql &> /dev/null; then
    echo "❌ Error: psql not found. Install PostgreSQL client."
    exit 1
fi

if ! command -v openclaw &> /dev/null; then
    echo "⚠️  Warning: openclaw command not found. Make sure OpenClaw is installed."
fi

# Test database connection
echo "Testing database connection..."
if ! psql -d "$DB_NAME" -c "SELECT 1" > /dev/null 2>&1; then
    echo "❌ Error: Cannot connect to database '$DB_NAME'"
    exit 1
fi
echo "✅ Database connection OK"
echo ""

# Install audit triggers
echo "Installing audit triggers..."
psql -d "$DB_NAME" -f "$SCRIPT_DIR/sql/triggers.sql"
echo "✅ Triggers installed"
echo ""

# Install OpenClaw hook
echo "Installing OpenClaw hook..."
mkdir -p "$HOOK_DIR"
cp "$SCRIPT_DIR/hook/handler.ts" "$HOOK_DIR/"
cp "$SCRIPT_DIR/hook/bootstrap-pg-config.ts" "$HOOK_DIR/"
cp "$SCRIPT_DIR/hook/HOOK.md" "$HOOK_DIR/"
cp "$SCRIPT_DIR/hook/package.json" "$HOOK_DIR/"
echo "✅ Hook files installed at $HOOK_DIR"

# Install hook Node.js dependencies
echo "Installing hook dependencies..."
if command -v npm &> /dev/null; then
    (cd "$HOOK_DIR" && npm install --production 2>&1) || {
        echo "❌ Error: npm install failed in $HOOK_DIR"
        exit 1
    }
    echo "✅ Hook dependencies installed"
else
    echo "❌ Error: npm not found. Required to install hook dependencies (pg)."
    exit 1
fi
echo ""

# Create fallback directory
echo "Creating fallback directory..."
mkdir -p "$FALLBACK_DIR"
if [ -d "$SCRIPT_DIR/fallback" ]; then
    cp "$SCRIPT_DIR/fallback/"*.md "$FALLBACK_DIR/" 2>/dev/null || true
    echo "✅ Fallback files copied"
else
    echo "⚠️  No fallback files found (optional)"
fi
echo ""

# Verify installation
echo "Verifying installation..."
FUNCTIONS=$(psql -d "$DB_NAME" -t -c "SELECT COUNT(*) FROM pg_proc WHERE proname LIKE '%bootstrap%'")
echo "✅ Database functions: $FUNCTIONS found"

# Postflight rank-collision validation (nova-mind#850 drop-order rework):
# the per-table unique indexes cannot see across the federation boundary
# (local base vs shared_memory base via the shared_bootstrap_context
# foreign table), so the assembled set is validated here on every install.
# The function arrives with migration 068; before that, say so and continue.
if psql -d "$DB_NAME" -t -c "SELECT 1 FROM pg_proc WHERE proname = 'bootstrap_assert_no_rank_conflicts'" | grep -q 1; then
    if psql -d "$DB_NAME" -v ON_ERROR_STOP=1 -c "SELECT bootstrap_assert_no_rank_conflicts()" >/dev/null 2>&1; then
        echo "✅ Rank collision check passed (no local-vs-federated rank ties)"
    else
        echo "❌ Rank collision check FAILED: local rows share ranks with federated rows — renumber with bootstrap_set_rank() and re-run install"
        exit 1
    fi
else
    echo "⚠️  bootstrap_assert_no_rank_conflicts() not installed yet (run cognition/migrations/068_bootstrap_priority_rank.sql) — skipping rank collision check"
fi

if [ -f "$HOOK_DIR/handler.ts" ] && [ -f "$HOOK_DIR/HOOK.md" ]; then
    echo "✅ Hook files verified"
else
    echo "❌ Error: Hook files not found"
    exit 1
fi

echo ""
echo "=== Installation Complete ==="
echo ""
echo "Next steps:"
echo "1. Migrate existing context files:"
echo "   cd $SCRIPT_DIR && psql -d $DB_NAME -f sql/migrate-initial-context.sql"
echo ""
echo "2. Test the hook:"
echo "   psql -d $DB_NAME -c \"SELECT * FROM get_agent_bootstrap('test');\""
echo ""
echo "3. Restart OpenClaw gateway for hook to take effect"
echo ""
echo "Documentation: $SCRIPT_DIR/docs/MANAGEMENT.md"
