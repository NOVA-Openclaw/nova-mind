#!/bin/bash
# enable-hooks.sh - Safely enable nova-memory hooks in OpenClaw config
# Uses jq for safe JSON patching

set -e

CONFIG_FILE="${1:-$HOME/.openclaw/openclaw.json}"
# Note: semantic-recall and agent-turn-context are now consolidated into the
# turn-context plugin (memory/plugins/turn-context/). See issue #182.
# Note: memory-extract is now a plugin (memory/plugins/memory-extract/). See issue #726.
HOOKS_TO_ENABLE=("session-init")
DRY_RUN="${DRY_RUN:-0}"

# Color codes
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
RED='\033[0;31m'
NC='\033[0m'

echo "Nova-Memory Hook Configuration Tool"
echo "===================================="
echo ""
echo "Config file: $CONFIG_FILE"
echo "Hooks to enable: ${HOOKS_TO_ENABLE[*]}"
echo ""

# Check if jq is installed
if ! command -v jq &> /dev/null; then
    echo -e "${RED}Error: jq is required but not installed${NC}"
    echo "Install: sudo apt install jq"
    exit 1
fi

# Check if config file exists
if [ ! -f "$CONFIG_FILE" ]; then
    echo -e "${RED}Error: Config file not found: $CONFIG_FILE${NC}"
    exit 1
fi

# Validate JSON
if ! jq empty "$CONFIG_FILE" 2>/dev/null; then
    echo -e "${RED}Error: Invalid JSON in config file${NC}"
    exit 1
fi

# Create backup — #869 (CONFIG_SAFETY/SECRETS_HYGIENE): install -m 600 so
# no secret-bearing copy of openclaw.json ever sits on disk
# world/group-readable (the previous bare `cp` inherited the ambient umask
# and minted a 0664 backup under umask 0002).
BACKUP_FILE="${CONFIG_FILE}.backup-$(date +%Y%m%d-%H%M%S)"
if [ "$DRY_RUN" -eq 0 ]; then
    install -m 600 "$CONFIG_FILE" "$BACKUP_FILE"
    echo -e "${GREEN}✓${NC} Created backup (mode 600): $BACKUP_FILE"
else
    echo -e "${BLUE}[DRY-RUN]${NC} Would create backup: $BACKUP_FILE"
fi

# Generate a hooks token if one does not already exist. Enabling hooks
# without a token leaves the gateway unbootable, so this must happen
# atomically with the hooks.enabled change (#724).
if ! command -v openssl &> /dev/null; then
    echo -e "${RED}Error: openssl is required to generate hooks.token${NC}"
    exit 1
fi

HOOKS_TOKEN=$(openssl rand -hex 32)

# Build jq filter to enable hooks
# This handles multiple cases:
# 1. No hooks section at all
# 2. Hooks section exists but no internal section
# 3. Internal section exists but no entries
# 4. Entries exist but our hooks are missing or disabled

JQ_FILTER='
# Ensure hooks section exists
if has("hooks") | not then
  .hooks = {
    "enabled": true,
    "internal": {
      "enabled": true,
      "entries": {}
    }
  }
else . end |

# Ensure hooks.enabled is true
.hooks.enabled = true |

# Ensure internal section exists
if .hooks | has("internal") | not then
  .hooks.internal = {
    "enabled": true,
    "entries": {}
  }
else . end |

# Ensure internal.enabled is true
.hooks.internal.enabled = true |

# Ensure a token exists (set only if missing)
.hooks.token //= $token |

# Ensure entries object exists
if .hooks.internal | has("entries") | not then
  .hooks.internal.entries = {}
else . end |

# Enable each hook
# Note: semantic-recall and agent-turn-context replaced by turn-context plugin (#182)
# Note: memory-extract replaced by plugin (#726)
.hooks.internal.entries["session-init"] = {"enabled": true}
'

# Apply the filter
if [ "$DRY_RUN" -eq 0 ]; then
    TEMP_FILE=$(mktemp)
    if jq --arg token "$HOOKS_TOKEN" "$JQ_FILTER" "$CONFIG_FILE" > "$TEMP_FILE" && jq empty "$TEMP_FILE" 2>/dev/null; then
        # #869: mktemp created the tmp at 0600, but enforce the target mode
        # anyway — a drifted 0664 config is REMEDIATED here, never widened,
        # and every downstream check relies on 0600 exactly.
        mv "$TEMP_FILE" "$CONFIG_FILE"
        chmod 600 "$CONFIG_FILE"
        echo -e "${GREEN}✓${NC} Config updated successfully"
    else
        echo -e "${RED}Error: Failed to update config${NC}"
        rm -f "$TEMP_FILE"
        # Atomic rollback: restore the backup byte-for-byte, keep 600.
        cp "$BACKUP_FILE" "$CONFIG_FILE"
        chmod 600 "$CONFIG_FILE"
        rm -f "$BACKUP_FILE"
        exit 1
    fi
    # #869 (TC-869-016): post-edit validation when the CLI is available —
    # a config that fails validation is rolled back from the backup and
    # the script exits non-zero (OPENCLAW_CONFIG_PATH so the CLI validates
    # THIS file, not whatever the live gateway runs).
    if command -v openclaw &>/dev/null; then
        if ! OPENCLAW_CONFIG_PATH="$CONFIG_FILE" openclaw config validate >/dev/null 2>&1; then
            echo -e "${RED}Error: openclaw config validate failed — restoring config backup${NC}"
            cp "$BACKUP_FILE" "$CONFIG_FILE"
            chmod 600 "$CONFIG_FILE"
            rm -f "$BACKUP_FILE"
            exit 1
        fi
    fi
    # #869 (UNIVERSAL/CONFIG_SAFETY): validation passed — the backup is a
    # copy of live secrets with no reason to exist. Delete it (never keep
    # .backup-* files "just in case").
    rm -f "$BACKUP_FILE"
else
    echo -e "${BLUE}[DRY-RUN]${NC} Would apply this configuration:"
    echo ""
    jq --arg token "$HOOKS_TOKEN" "$JQ_FILTER" "$CONFIG_FILE" | jq '.hooks'
fi

echo ""
echo "Enabled hooks:"
for hook in "${HOOKS_TO_ENABLE[@]}"; do
    STATUS=$(jq -r ".hooks.internal.entries.\"$hook\".enabled // false" "$CONFIG_FILE")
    if [ "$STATUS" = "true" ]; then
        echo -e "  ${GREEN}✓${NC} $hook"
    else
        echo -e "  ${YELLOW}⚠${NC} $hook (status: $STATUS)"
    fi
done

echo ""
if [ "$DRY_RUN" -eq 0 ]; then
    echo -e "${GREEN}Done!${NC} Restart OpenClaw gateway for changes to take effect:"
    echo "  openclaw gateway restart"
else
    echo -e "${BLUE}[DRY-RUN]${NC} No changes made. Run without DRY_RUN=1 to apply."
fi
echo ""
