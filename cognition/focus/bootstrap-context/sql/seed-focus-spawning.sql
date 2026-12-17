-- SEED: FOCUS_SPAWNING GLOBAL record (nova-mind#850 v3, SE #1572).
--
-- FOR NOVA'S REVIEW — do NOT auto-apply. This file inserts an editable
-- GLOBAL bootstrap record that every agent (and every peer, via the shared
-- bootstrap rows) receives alongside the hook's generated domain list.
-- Run on shared_memory (GLOBAL rows live there; peers receive them via
-- their shared_bootstrap_context FDW view):
--
--   psql -d shared_memory -f cognition/focus/bootstrap-context/sql/seed-focus-spawning.sql
--
-- Idempotent: safe to re-run (guarded by file_key). The record is ordinary
-- shared bootstrap content — edit it in the DB after seeding; this file is
-- only the seed.

INSERT INTO public.agent_bootstrap_context
    (context_type, file_key, content, description, updated_by, agent_name, domain_names)
SELECT
    'GLOBAL',
    'FOCUS_SPAWNING',
    $seed$# Spawning a focus thread

A focus is a same-agent subagent spawn that works one brief in one or more domains,
keeping your identity and tools while staying inside the brief. Spawn one
with the `sessions_spawn` tool:

- **Omit `agentId`** — the focus runs as you.
- **`label`**: `Focus[<domain>]` for one or more domains, comma-separated
  (`Focus[Domain A, Domain B]`). The label names the domain(s) whose DOMAIN
  and WORKFLOW records the focus receives. Check the live domain list
  (delivered next to this record, regenerated on every bootstrap) for the
  valid spellings; casing and hyphen/space variants are matched.
- **`task`**: the brief, and nothing more. The orchestrator owns the plan;
  the focus stays inside the brief and reports back. For mutating repo or
  build work, have the focus use a separate git worktree or scratch
  directory.

A focus receives your AGENT records (minus HEARTBEAT — you already
heartbeat), the labeled domain(s)' DOMAIN and WORKFLOW records, and a scope
clause. A subagent spawned without a `Focus[...]` label gets your normal
selection minus HEARTBEAT and no scope clause.

**Model and thinking for a domain** come from the shared per-domain
recommendations:

    SELECT model_id, thinking, fallback_models
    FROM recommended_model_for_domain('<domain>');

Pass the returned `model_id` to `sessions_spawn`'s `model` parameter (and
`thinking` if set). A focus can itself spawn a further focus when its brief
needs one.$seed$,
    'How to spawn a focus subagent thread (label convention, model/thinking recommendations, scope rules)',
    'nova',
    NULL,
    NULL
WHERE NOT EXISTS (
    SELECT 1 FROM public.agent_bootstrap_context
    WHERE context_type = 'GLOBAL' AND file_key = 'FOCUS_SPAWNING'
);
