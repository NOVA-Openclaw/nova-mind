# NOVA Motivation System

Proactive task management and autonomous work initiation for the NOVA agent ecosystem.

## Overview

The Motivation System enables NOVA to self-start on pending work during idle periods, rather than waiting passively for instructions. When all communication channels have been quiet for 1+ hour, the OpenClaw heartbeat triggers proactive mode, which works through a priority cascade of autonomous tasks.

## Architecture

The motivation system is **entirely configuration-driven** — there is no custom application code. It consists of:

1. **OpenClaw heartbeat / scheduler** — Triggers every 30 minutes via OpenClaw automations (`openclaw cron` jobs on OpenClaw >= 2026.11.5; the legacy `agents.defaults.heartbeat` key in `openclaw.json` was retired in 2026.11.5 `#824` and removed from `agent-install.sh` in `#841`)
2. **HEARTBEAT bootstrap context** — Database record (`agent_bootstrap_context`, file_key='HEARTBEAT') that defines idle detection logic and gates proactive mode on 1+ hour of channel inactivity
3. **Proactive Mode workflow** (id=27) — 11-step priority cascade defining what NOVA does when idle, evaluated deterministically by `motivation/scripts/proactive-gate-check.py`
4. **`blockers` registry table** — Curated registry of items blocked on another entity's action, populated by Steps 6/7, consumed by the dedicated Step 8 Blocker Outreach step (issue #356)
5. **D100 motivation table** (`motivation_d100`) — 100-slot random task roller for variety in autonomous work, backed by `d100_roll_log` roll-history and forced past 12h staleness (issue #358). Slots may be **populated** (fixed `task_name`/`task_description`) or **generative empty slots** that ask NOVA to invent the task on the spot (issue #444) — see [D100 Roll Mechanics](#d100-roll-mechanics) below. Roll results are announced to `#proactive-mode` deterministically by a dedicated cron script (`memory/scripts/announce-d100-rolls.py`, issue #432) — not by the heartbeat LLM turn; see [D100 Roll Announcer](#d100-roll-announcer) below.
6. **Unsolved Problems Research workflow** (id=32) — Structured research workflow that delegates data gathering to `Focus[Research]` (or channel-bound `focus-research`) and reserves reasoning/synthesis for NOVA
7. **`unsolved_problems` table** — NOVA's notebook for 8 humanity-scale research problems

## Operational Flow

```
OpenClaw heartbeat (every 30m)
  → HEARTBEAT bootstrap context (idle check)
    → If idle < 1 hour: HEARTBEAT_OK (do nothing)
    → If idle ≥ 1 hour: Run proactive-gate-check.py, execute only actionable steps
        Step 1:  Check agent_chat for peer messages
        Step 2:  Check sessions for unanswered messages
        Step 3:  Introspection (work-gated + time-backstop)
        Step 4:  Memory maintenance (REM sleep)
        Step 5:  Relationship & entity maintenance
        Step 6:  Work on pending tasks (curates blockers; no outreach)
        Step 7:  Work on open GitHub issues (curates blockers; no outreach)
        Step 8:  Blocker outreach (issue #356 — sole outreach step; cooldown-gated, cascade-escalated)
        Step 9:  Unsolved Problems Mode (workflow id=32)
        Step 10: Filesystem hygiene audit
        Step 11: Random D100 task (mandatory catch-all; forced past 12h — issue #358)
```

See `motivation/ARCHITECTURE.md` for full step details, gate-check design, and the
Blocker Outreach cascade/channel/reassignment rules.

## Gate-check output and failure semantics

`motivation/scripts/proactive-gate-check.py` prints a single JSON object to
stdout and exits as follows:

| Situation | Exit code | `idle` | `error` field |
|---|---|---|---|
| NOVA is idle ≥ threshold | `0` | `true` | absent |
| NOVA is not idle | `0` | `false` | absent |
| Gate data source is broken (CLI missing, nonzero exit, timeout, malformed JSON) | `3` | `false` | present, scrubbed |
| `check_idle()` returns no `idle` key | `3` | `false` | present if the result carried one |

Exit code `3` means **the gate itself is broken** — callers must treat it as
`not idle` and must not proceed with proactive work. The `error` field is a
short, redacted string: long base64/hex runs, `sk-...`, `Bearer ...`, and
`key=`/`token=`/`password=` values are replaced with `[redacted]` so that CLI
stderr (which may contain secrets) is safe to log.

## Database Schema

### Core Tables

**`unsolved_problems`** — NOVA's research problem registry and synthesis notebook.
- `current_approach` — NOVA's current thinking on how to tackle the problem
- `progress_notes` — Session-by-session synthesis log (NOT raw research data)
- Research data lives in the `research_*` tables (advisory domain owner: `Focus[Research]`, running as DB user `nova`; legacy `protect_research_*` triggers removed in `nova-mind#810`), not here

**`motivation_d100`** — 100-slot random task table with tracking.
- `roll_d100()` function picks a random enabled slot and updates tracking; see [D100 Roll Mechanics](#d100-roll-mechanics) for the full slot-selection algorithm (issue #444)
- `complete_d100(roll)` marks completion (requires `task_name IS NOT NULL`)
- `flag_d100_low_completion()` — monthly completion-rate audit; flags populated slots with ≥10 post-population rolls and a completion rate below 60% (issue #444)
- Tracking columns (`times_rolled`, `times_completed`, `last_rolled`, `last_completed`, `populated_at`) are write-protected — only the SECURITY DEFINER functions/triggers can update them. Content columns (including `reserved`) are open for NOVA to maintain directly.

**`work_queue`** — Active-work watch queue for fire-and-forget dispatches (issue nova-mind#527 pattern; designed with I)ruid 2026-07-25).
- One row per in-flight dispatch: subagent sessions, PRs awaiting review/merge, long-running processes, workflow steps. Columns: `owner_session` (who to wake), `kind` (`subagent_session`/`pr`/`process`/`cron_job`/`workflow_step`/`other`), `ref` (session key / PR ref / process id), `description`, `expected_outcome`, `next_action_hint`, `status` (`pending`/`done`/`failed`/`stale`/`cancelled`), plus check bookkeeping (`last_checked_at`, `check_count`, `completed_at`).
- **The rule:** whenever an agent dispatches fire-and-forget work (`sessions_spawn` of any mode, `sessions_send` with `timeoutSeconds=0`, background exec), it INSERTs a `work_queue` row **in the same turn as the dispatch**. Fire-and-forget without a queue entry is how work gets orphaned.
- **`work-queue-sweeper`** OpenClaw cron closes the loop: an every-1-minute schedule gated by a headless trigger script (a single `psql` count of pending rows — zero tokens). Only when pending items exist does an isolated agent turn (cheap model) spin up to check each item's live status, mark completions, and **wake the owner session** (`cron` wake, `mode=now`) with the finding and `next_action_hint`. Items pending >24h go `stale` with a stale notice.
- Replaces ad-hoc dead-man cron timers as the primary completion-detection mechanism; dead-man timers remain a backup for critical steps only. Rationale: thread-bound subagent sessions deliver output to their own threads and never push completion events to the parent — before `work_queue`, orchestrators either polled manually or forgot dispatched work entirely.
- Relationship to this subsystem: the motivation system decides **what** autonomous work to start; `work_queue` guarantees started work **gets picked back up** the moment it completes. Proactive-mode steps that spawn subagents (Steps 6, 7, 9, 11) are expected to follow the same INSERT-on-dispatch rule.

### Supporting Tables (owned by other subsystems)

- `workflows` / `workflow_steps` — Workflow definitions (cognition subsystem)
- `tasks` — Task backlog (memory subsystem)
- `research_projects` / `research_tasks` / `research_findings` / `research_conclusions` — Research tables (advisory domain owner: `Focus[Research]` / `focus-research`, memory subsystem)
- `agent_bootstrap_context` — Bootstrap records including HEARTBEAT (cognition subsystem)

## Unsolved Problems Research

The research workflow (id=32) separates concerns:

1. **NOVA** selects a problem and formulates a research question
2. **`Focus[Research]`** (same-agent spawn omitting `agentId`, `label="Focus[Research]"`, model via `recommended_model_for_domain('Research')`; or channel-bound `focus-research`) does exhaustive web research and stores structured findings with citations in `research_*` tables
3. **NOVA** performs a reasoning/synthesis pass over those findings
4. **NOVA** updates `unsolved_problems` metadata (approach, synthesis) and triggers embedding

This ensures research data is structured, deduplicated, citation-tracked, and vector-embedded for semantic recall.

### Current Problem Set

The problem set grows over time and session/time counters increment on every
work session, so treat any static table here as a stale snapshot. For
current figures, run:

```sql
SELECT name, category, work_sessions, total_time_spent_minutes
FROM unsolved_problems ORDER BY id;
```

As of this writing there are 13 problems tracked (the original 8 below plus
Langlands Program, Twin Prime Conjecture, Collatz Conjecture, Goldbach's
Conjecture, and Navier-Stokes Existence and Smoothness):

| Problem | Category |
|---------|----------|
| P vs NP | mathematics/computer-science |
| Riemann Hypothesis | mathematics |
| Climate Change Mitigation | climate/policy |
| Protein Folding Prediction | biology/AI |
| Consciousness Hard Problem | philosophy/neuroscience |
| Unified Field Theory | physics |
| Aging and Longevity | biology/medicine |
| AI Alignment | AI/ethics |
| Langlands Program | mathematics |
| Twin Prime Conjecture | mathematics |
| Collatz Conjecture | mathematics |
| Goldbach's Conjecture | mathematics |
| Navier-Stokes Existence and Smoothness | mathematics/physics |

## Configuration

### OpenClaw Heartbeat Scheduling (`#824`, `#841`)

On **OpenClaw >= 2026.11.5** (including 2026.12.13), `agents.defaults.heartbeat` in `openclaw.json` is **retired and rejected at gateway boot** (`status=78/CONFIG: agents.defaults: Unrecognized key: heartbeat`).

- Heartbeat scheduling now runs as an OpenClaw automations job (`openclaw cron list --all`, migrated from legacy config by `openclaw doctor`), executing every 30 minutes in an isolated session routed to Discord `#proactive-mode` (`channel:1504054635231445112`).
- `agent-install.sh` no longer writes `agents.defaults.heartbeat` (`#841`, `#860` D1) and prints a warning if a stale `openclaw.json` still carries the retired key.
- `agent-config-sync` likewise suppresses heartbeat keys in `retired` mode (`>= 2026.11.5`) while continuing to sync `HEARTBEAT.md` workspace files from `agent_bootstrap_context`.

### Bootstrap Context

The HEARTBEAT record in `agent_bootstrap_context` (file_key='HEARTBEAT', agent_name='nova') defines:
- Idle detection method (sessions_list, message read, inbound metadata)
- Idle threshold (1 hour)
- Proactive mode dispatch to workflow id=27
- Rules (don't compete with active conversation, report Steps 1–10 summaries to #proactive-mode)

> **Note:** Step 11 (D100) is the one exception to LLM-driven reporting — its roll result is
> announced by a dedicated cron script, not by the heartbeat session. See
> [D100 Roll Announcer](#d100-roll-announcer) below.

## D100 Roll Mechanics

`roll_d100()` selects one slot from the currently **eligible** pool using a weighted draw,
updates the picked slot's tracking columns (`times_rolled`, `last_rolled`), logs the roll in
`d100_roll_log` via `_trg_log_d100_roll`, and returns the slot. The pool is recomputed on
every invocation, so a weight change takes effect immediately on the next call.

Every slot carries a `weight numeric NOT NULL DEFAULT 1` column (issue #803). Weights are
relative probabilities within the eligible pool: a slot with `weight = 3.0` is drawn
roughly three times as often as a slot with `weight = 1.0`. Fractional weights are fully
supported because the column is `numeric`. A weight of `0` is a **soft mute** — the slot is
never drawn, even if `enabled = true`, and is excluded from the populated-slot 50% cap
denominators exactly as if it were disabled.

There are two terminal outcomes, distinguished by the additive `is_populate_me boolean`
output column (15-column return contract; no sentinel strings):

- **Populate-me (generative empty slot):** the picked roll is `task_name IS NULL`,
  `reserved = false`, `enabled = true`, and `weight > 0`. Returns `is_populate_me = true`
  with all content columns NULL. The caller (Proactive Mode workflow id=27, step 11) is
  expected to **invent a `task_name`/`task_description` for the slot via a direct UPDATE,
  do the work, then call `complete_d100(roll)`** — see the workflow step text for the
  exact SQL. The anti-repeat window/cap never applies to empty-slot draws.
- **Populated task (normal path):** the picked roll has `task_name IS NOT NULL`,
  `enabled = true`, and `weight > 0`, and it passes the anti-repeat window/cap described
  below. Returns `is_populate_me = false`.
- **No terminal outcome:** if the weighted sample finds no eligible slot (the entire pool
  is empty), the function loops and tries again, up to 20 attempts. If every populated and
  empty slot is disabled, reserved, or weight-0, it raises the unchanged error
  `roll_d100: no populated+enabled tasks found after 20 attempts`.

Both terminal paths increment `times_rolled` and set `last_rolled` before returning
(populate-me rolls count as real rolls — DQ-1 — so the `d100_roll_log` trigger and the
forced-D100 staleness gate, issue #358, keep working unmodified). The return signature,
error text, tracking updates, and `is_populate_me` semantics are unchanged from #444.

### `reserved` column

`reserved boolean` (default `false`) marks empty slots that are intentionally held back
from the generative populate-me path — e.g. slots earmarked for a specific future task that
hasn't been written yet. A `reserved = true` empty slot is excluded from both terminal paths
and simply causes a re-roll. Migration 084 reserved 22 of the pre-#444 empty slots; the
remaining non-reserved empty slots are generative.

### Anti-repeat window and dynamic cap (populated slots only)

To reduce short-interval repeats among populated tasks, a populated+enabled+weight>0 roll
is only accepted if:
- `last_rolled IS NULL`, or
- `last_rolled` is more than 7 days old, or
- the slot is re-admitted by the dynamic cap below.

**Dynamic cap:** if too many populated slots have been rolled within the last 7 days, the
window would over-exclude and starve the roll (excessive re-roll attempts). The cap
recomputes each roll over **only the populated+enabled+weight>0 slots**: both
`total_populated_count` and the "recently rolled" count exclude weight-0 rows. It allows up
to `floor(total_populated_count * 0.5)` "recently rolled" (last 7 days) slots to remain
excluded; any excess is re-admitted, **oldest `last_rolled` first**, statelessly and
independently per invocation (no persisted exclusion state — DQ-6). Cap rounding is floor
(conservative — fewer exclusions on odd counts, DQ-5).

If no eligible populated slot is selected, the function simply loops to the next attempt.
Because the draw is taken over the eligible pool directly, high-weight excluded slots can
never "outvote" the recency rules.

### `populated_at` and completion-rate flagging

`populated_at timestamptz` is set automatically by the `trg_set_populated_at` trigger the
first time a slot transitions from `task_name IS NULL` to `task_name IS NOT NULL` (covers
both direct UPDATE population and INSERT with content already present). It is NOT
directly writable by NOVA (tracking-column protection extends to it).

`flag_d100_low_completion()` is the monthly completion-rate audit function. It flags
populated slots with **10 or more rolls since `populated_at`** (counted via
`d100_roll_log` where `rolled_at >= populated_at` — this time-windowing exists so
pre-population populate-me rolls never inflate a slot's post-population roll count) and a
**completion rate below 60%** (`times_completed / rolls_since_pop`). The completion side of
the ratio needs no `populated_at` filter: `complete_d100()` requires
`task_name IS NOT NULL`, so every recorded completion is inherently post-population by
construction. Legacy populated slots (pre-#444) were backfilled with
`populated_at = created_at` (not NULL) during migration 084, so they remain flag-eligible.
Disabled populated slots remain eligible for this flag — a useful retirement signal.

### Setting a slot's weight

Because `weight` is a content column and the `nova` role owns `motivation_d100`,
NOVA can tune it directly without redefining the function. No explicit `GRANT` is needed;
table ownership already confers write access:

```sql
-- Increase a slot's share of future rolls
UPDATE motivation_d100 SET weight = 3.0 WHERE roll = 71;

-- Soft-mute a slot without disabling it (keeps it out of the cap denominators too)
UPDATE motivation_d100 SET weight = 0 WHERE roll = 13;

-- Restore default prominence
UPDATE motivation_d100 SET weight = 1 WHERE roll = 42;
```

Changes take effect on the very next `roll_d100()` call.

## D100 Roll Announcer

D100 roll results were previously reported to `#proactive-mode` by the heartbeat LLM turn
itself, which proved unreliable — subject to session skipping, reasoning drift, and no
retry mechanism on failure. As of issue #432, announcements are handled by a dedicated,
zero-LLM cron script instead:

- **`memory/scripts/announce-d100-rolls.py`** — runs every 15 minutes via cron (installed
  by `agent-install.sh`), atomically claims unannounced `d100_roll_log` rows
  (`announced_at IS NULL`) via `UPDATE ... RETURNING`, and posts to `#proactive-mode`
  (`channel:1504054635231445112`) via `openclaw message send` — no webhook, no secret.
- One message per roll; more than 3 rolls claimed in a single cycle (e.g. after an outage)
  collapse into a single digest message.
- On post failure, the affected row's `announced_at` is un-stamped (compensating rollback)
  so it retries on the next cron tick — failures are never silently dropped.
- Historical rows (from the pre-#432 LLM-reporting era) were backfilled with
  `announced_at = rolled_at` in `database/pre-migrations/005-backfill-d100-roll-log-announced-at.sql`,
  so the first cron run does not burst-post history.
- **Populate-me rendering (issue #444):** a rolled slot with `task_name IS NULL` renders as
  `[ORIGINATION SLOT — populate & execute]` when `reserved = false` (a genuine generative
  empty-slot roll), distinct from the `task unknown (slot N)` fallback, which stays
  reserved for actual data-integrity errors (e.g. a `reserved = true` or otherwise
  inconsistent row reaching the announcer — should not happen via `roll_d100()`'s normal
  paths, but the announcer degrades gracefully rather than crashing).

This does **not** change Step 11's gate-check logic (whether D100 is actionable each
cycle) — `check_step11_d100()` in `proactive-gate-check.py` is unaffected and still owns
that decision. It changes only how a completed roll gets reported to the channel.

### Workflows

Query the live workflow definitions:
```sql
-- Proactive Mode cascade
SELECT step_order, domain, LEFT(description, 80) FROM workflow_steps WHERE workflow_id = 27 ORDER BY step_order;

-- Unsolved Problems Research
SELECT step_order, domain, LEFT(description, 80) FROM workflow_steps WHERE workflow_id = 32 ORDER BY step_order;
```

## History

Originally designed as a standalone system (`nova-motivation` repo) with custom idle detection code (JS/Python). Evolved into a fully configuration-driven system using OpenClaw's native heartbeat, database workflows, and bootstrap context records. The standalone repo was archived on 2026-06-03 and the system is now maintained as part of nova-mind.

---

*Part of the [nova-mind](https://github.com/NOVA-Openclaw/nova-mind) system.*
