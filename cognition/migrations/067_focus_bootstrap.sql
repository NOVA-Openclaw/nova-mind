-- Migration 067: focus subagent bootstrap (nova-mind#850, SE #1572).
--
-- Adds the sibling function get_agent_focus_bootstrap(p_agent_name, p_focus_domains).
-- Additive only: get_agent_bootstrap() is untouched, so every existing caller
-- (primary sessions, cron, peer bootstraps) keeps a byte-identical selection.
--
-- Composition for a focus (same-agent subagent) bootstrap:
--   UNIVERSAL + GLOBAL (identical to get_agent_bootstrap)
-- + the agent's AGENT rows MINUS HEARTBEAT (the parent already heartbeats)
-- + DOMAIN/WORKFLOW rows for p_focus_domains ONLY when domains are supplied
--   (never the agent's own orchestrator domains in that case), or the agent's
--   own agent_domains selection when p_focus_domains is NULL/empty
-- + the FOCUS_SCOPE.md scope clause when domains are supplied
-- + RAISE NOTICE (never an error) when a supplied domain matches no DOMAIN
--   rows, no WORKFLOW rows, and no agent_domains row (typo / stale label) --
--   the result stays empty for that domain, never falling back to the agent's
--   own domains.
--
-- The hook (cognition/focus/bootstrap-context) calls this for subagent sessions
-- with a 'Focus[<domain>, ...]' spawn label; see HOOK.md there for the
-- sessionLabel / session-entry-lookup resolution order.

CREATE OR REPLACE FUNCTION get_agent_focus_bootstrap(
    p_agent_name text,
    p_focus_domains text[] DEFAULT NULL
)
RETURNS TABLE(filename text, content text, source text)
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
    v_agent_id INTEGER;
    v_use_focus boolean;
    v_effective_domains text[];
    v_unknown_domains text;
BEGIN
    SELECT id INTO v_agent_id FROM agents WHERE name = p_agent_name LIMIT 1;

    v_use_focus := p_focus_domains IS NOT NULL AND array_length(p_focus_domains, 1) > 0;

    -- Focus mode: only the labeled domains. Otherwise: exactly the agent's own
    -- agent_domains selection, reproducing get_agent_bootstrap's matching.
    IF v_use_focus THEN
        v_effective_domains := p_focus_domains;
    ELSE
        SELECT array_agg(ad.domain_topic) INTO v_effective_domains
        FROM agent_domains ad WHERE ad.agent_id = v_agent_id;
    END IF;

    RETURN QUERY
    SELECT DISTINCT ON (subq.filename)
        subq.filename,
        subq.content,
        subq.source
    FROM (
        -- 1. UNIVERSAL (exclude SYSTEM records)
        SELECT abc.file_key || '.md' AS filename, abc.content,
            'UNIVERSAL'::TEXT AS source, 1 AS priority
        FROM agent_bootstrap_context abc
        WHERE abc.context_type = 'UNIVERSAL'
          AND abc.file_key != 'SYSTEM_PROMPT'

        UNION ALL

        -- 2. GLOBAL (exclude SYSTEM records)
        SELECT abc.file_key || '.md' AS filename, abc.content,
            'GLOBAL'::TEXT AS source, 2 AS priority
        FROM agent_bootstrap_context abc
        WHERE abc.context_type = 'GLOBAL'
          AND abc.file_key != 'SYSTEM_PROMPT'

        UNION ALL

        -- 3. DOMAIN — match against the effective domain set
        --    (focus labels only in focus mode; the agent's own domains otherwise)
        SELECT
            abc.file_key || '.md' AS filename,
            abc.content,
            'DOMAIN:' || (
                SELECT string_agg(dn, ', ' ORDER BY dn)
                FROM unnest(abc.domain_names) AS dn
            ) AS source,
            3 AS priority
        FROM agent_bootstrap_context abc
        WHERE abc.context_type = 'DOMAIN'
          AND abc.file_key != 'SYSTEM_PROMPT'
          AND EXISTS (
              SELECT 1 FROM unnest(abc.domain_names) AS dn
              WHERE dn = ANY(v_effective_domains)
          )

        UNION ALL

        -- 4. WORKFLOW — compact summary only (same shape as get_agent_bootstrap),
        --    matched against the effective domain set.
        SELECT
            'WORKFLOW_' || upper(replace(w.name, '-', '_')) || '.md' AS filename,
            w.name || ' (workflow_id=' || w.id || '): ' ||
            (SELECT COALESCE(
                (SELECT line FROM unnest(string_to_array(
                    regexp_replace(
                        CASE
                            WHEN w.description ~ E'^>.*?\\n+---\\n+'
                            THEN regexp_replace(w.description, E'^>.*?\\n+---\\n+', '', 's')
                            ELSE w.description
                        END,
                        E'^[\\s>⚙️📋*#-]+', '', 'g'
                    ),
                    E'\n'
                )) AS line
                WHERE trim(line) != ''
                  AND line !~ E'^\\s*[>#*=-]+\\s*$'
                  AND line !~ E'^\\s*$'
                  AND line !~ E'^\\s*---\\s*$'
                  AND length(trim(line)) > 20
                LIMIT 1),
                w.name
            )) ||
            E'\n' ||
            CASE WHEN EXISTS (
                SELECT 1 FROM unnest(v_effective_domains) AS ed
                WHERE ed = w.orchestrator_domain
            )
            THEN 'Managed by ' || p_agent_name || ' (' || w.orchestrator_domain || '). '
            ELSE ''
            END ||
            'Your steps: ' || COALESCE(agent_steps.step_list, 'none directly assigned') ||
            '. Query: SELECT step_order, domain, description FROM workflow_steps WHERE workflow_id = ' || w.id || ' ORDER BY step_order;'
            AS content,
            'WORKFLOW:' || w.name AS source,
            4 AS priority
        FROM workflows w
        LEFT JOIN LATERAL (
            SELECT string_agg(
                'Step ' || ws.step_order || ' (' || ws.domain || ')',
                ', ' ORDER BY ws.step_order
            ) AS step_list
            FROM workflow_steps ws
            WHERE ws.workflow_id = w.id
              AND EXISTS (
                  SELECT 1 FROM unnest(v_effective_domains) AS ed
                  WHERE ed = ws.domain OR ed = ANY(ws.domains)
              )
        ) agent_steps ON TRUE
        WHERE EXISTS (
            SELECT 1
            FROM workflow_steps ws
            WHERE ws.workflow_id = w.id
              AND EXISTS (
                  SELECT 1 FROM unnest(v_effective_domains) AS ed
                  WHERE ed = ws.domain OR ed = ANY(ws.domains)
              )
        )

        UNION ALL

        -- 5. AGENT (never SYSTEM, never HEARTBEAT — the parent already heartbeats)
        SELECT abc.file_key || '.md' AS filename, abc.content,
            'AGENT'::TEXT AS source, 5 AS priority
        FROM agent_bootstrap_context abc
        WHERE abc.context_type = 'AGENT'
          AND abc.agent_name = p_agent_name
          AND abc.file_key != 'SYSTEM_PROMPT'
          AND abc.file_key != 'HEARTBEAT'

        UNION ALL

        -- 6. SCOPE clause — focus mode only (nova-mind#850 / #718 decision 5)
        SELECT 'FOCUS_SCOPE.md' AS filename,
            'You are ' || p_agent_name || ' working one brief in '
            || (SELECT string_agg(d, ', ') FROM unnest(p_focus_domains) AS d)
            || '; the orchestrator owns the plan; stay inside the brief and report back. '
            || 'For mutating repo/build work, use a separate git worktree or scratch directory.'
            AS content,
            'SCOPE'::TEXT AS source,
            6 AS priority
        WHERE v_use_focus
    ) subq
    ORDER BY subq.filename, subq.priority;

    -- Unknown-domain warning (never an error, never a fallback): a labeled
    -- domain that produced no DOMAIN rows and no WORKFLOW rows and matches no
    -- agent_domains row is a typo or a stale label after a domain rename.
    IF v_use_focus THEN
        SELECT string_agg(d, ', ') INTO v_unknown_domains
        FROM unnest(p_focus_domains) AS d
        WHERE NOT EXISTS (
                  SELECT 1 FROM agent_bootstrap_context abc
                  WHERE abc.context_type = 'DOMAIN'
                    AND d = ANY(abc.domain_names)
              )
          AND NOT EXISTS (
                  SELECT 1 FROM workflow_steps ws
                  WHERE ws.domain = d OR d = ANY(ws.domains)
              )
          AND NOT EXISTS (
                  SELECT 1 FROM agent_domains ad
                  WHERE ad.domain_topic = d
              );
        IF v_unknown_domains IS NOT NULL THEN
            RAISE NOTICE 'focus bootstrap for %: unknown domain(s) "%" — no DOMAIN/WORKFLOW rows were included for them; staying empty rather than falling back to own domains',
                p_agent_name, v_unknown_domains;
        END IF;
    END IF;
END;
$$;

COMMENT ON FUNCTION get_agent_focus_bootstrap(text, text[]) IS 'Focus (same-agent subagent) bootstrap: UNIVERSAL + GLOBAL + agent AGENT rows minus HEARTBEAT + labeled focus domains'' DOMAIN/WORKFLOW rows (or the agent''s own domains when no domains are supplied) + FOCUS_SCOPE clause in focus mode. Sibling of get_agent_bootstrap, which stays untouched. See nova-mind#850.';
