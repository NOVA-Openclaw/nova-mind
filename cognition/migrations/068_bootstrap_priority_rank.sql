-- Migration 068: bootstrap priority_rank — order ALL records by priority, drop from the END (nova-mind#850/#767/#795, SE #1572 drop-order rework, I)ruid 06:45Z).
--
-- ADDITIVE ONLY. Adds one unique rank per record (no ties, no tie-breaking):
--   agent_bootstrap_context.priority_rank integer  (both backing tables)
--   * unique partial index per table WHERE priority_rank IS NOT NULL
--   * placeholder rows for the hook-generated items (GENERATED_DOMAIN_LIST,
--     GENERATED_SCOPE) so they hold a rank like any other record
--   * bootstrap_set_rank(id, rank) helper that renumbers within the gaps
--   * get_agent_bootstrap / get_agent_focus_bootstrap return priority_rank
--     (same row SELECTION, one new column)
--   * the union view agent_bootstrap_context re-created with the new column
--
-- SEED ORDER (initial ranks only — tiers are not load-bearing anymore):
--   AGENT, UNIVERSAL, GLOBAL, generated domain list, focus DOMAIN,
--   focus workflow summaries, scope line — bands of 100, steps of 10
--   inside a band. See sql/seed-priority-ranks.sql (NOT auto-applied).
--
-- NULL rank (new rows not yet ranked) loads AFTER all ranked rows, ordered
-- by id, plus a warning from the hook — nothing breaks before ranking.
--
-- FEDERATION: GLOBAL/UNIVERSAL rows federated from nova_memory (via
-- shared_bootstrap_context -> shared_memory.agent_bootstrap_context) carry
-- their rank. A peer's own local rows must not collide with them in the
-- peer's assembled set: the band layout + step-10 gaps keep bands disjoint,
-- and bootstrap_set_rank only renumbers within one table's gaps.
--
-- Production deploy notes (NOT part of this file's execution):
--   * shared_memory: run the ALTER + index + placeholders + helper +
--     function halves against its own agent_bootstrap_context table.
--   * each peer DB: ALTER its agent_bootstrap_context_local, then refresh
--     the shared_bootstrap_context foreign-table definition so the remote
--     priority_rank column maps through the FDW, then recreate the view.

-- 1. The column, on both backing tables (idempotent).
ALTER TABLE agent_bootstrap_context_local
    ADD COLUMN IF NOT EXISTS priority_rank integer;
ALTER TABLE shared_bootstrap_context
    ADD COLUMN IF NOT EXISTS priority_rank integer;

COMMENT ON COLUMN agent_bootstrap_context_local.priority_rank IS 'Unique load/drop rank per database (ascending; drops from the END/highest when over budget). NULL = not yet ranked: loads after all ranked rows, ordered by id, with a warning. Bands of 100 per tier, steps of 10 (seeded); bootstrap_set_rank() renumbers within gaps. See nova-mind#850 drop-order rework.';
COMMENT ON COLUMN shared_bootstrap_context.priority_rank IS 'Unique load/drop rank federated from the source database. Same contract as the local column. See nova-mind#850 drop-order rework.';

-- 2. Unique rank per database, per backing table (partial: NULLs exempt —
--    multiple unranked rows are allowed by design).
CREATE UNIQUE INDEX IF NOT EXISTS agent_bootstrap_context_local_priority_rank_uidx
    ON agent_bootstrap_context_local (priority_rank)
    WHERE priority_rank IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS shared_bootstrap_context_priority_rank_uidx
    ON shared_bootstrap_context (priority_rank)
    WHERE priority_rank IS NOT NULL;

-- 2b. Widen the context_type CHECK so the GENERATED placeholders are legal
--     (compatible alteration: existing values all stay valid).
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'agent_bootstrap_context_context_type_check'
          AND conrelid = 'agent_bootstrap_context_local'::regclass
    ) THEN
        ALTER TABLE agent_bootstrap_context_local
            DROP CONSTRAINT agent_bootstrap_context_context_type_check;
    END IF;
    ALTER TABLE agent_bootstrap_context_local
        ADD CONSTRAINT agent_bootstrap_context_context_type_check
        CHECK (context_type IN ('UNIVERSAL'::text, 'GLOBAL'::text, 'DOMAIN'::text,
                                'AGENT'::text, 'SYSTEM'::text, 'GENERATED'::text));
END
$$;

-- 3. Placeholder rows for the hook-generated items, so they hold a rank
--    like any other record. The hook generates their CONTENT at load time
--    (db:GENERATED/DOMAIN_INDEX.md, db:SCOPE/FOCUS_SCOPE.md); the row here
--    is only the rank anchor (empty content, never delivered as-is).
--    A third placeholder anchors the generated WORKFLOW summaries (N per
--    call): the hook assigns them anchor + index so every delivered record
--    still gets a unique rank.
INSERT INTO agent_bootstrap_context_local
    (context_type, file_key, content, description, updated_by)
SELECT
    'GENERATED',
    'GENERATED_DOMAIN_LIST',
    '',
    'Rank placeholder for the hook-generated live domain list (content generated per bootstrap; the hook replaces it).',
    current_user
WHERE NOT EXISTS (
    SELECT 1 FROM agent_bootstrap_context_local
    WHERE file_key = 'GENERATED_DOMAIN_LIST' AND context_type = 'GENERATED'
);

INSERT INTO agent_bootstrap_context_local
    (context_type, file_key, content, description, updated_by)
SELECT
    'GENERATED',
    'GENERATED_SCOPE',
    '',
    'Rank placeholder for the focus scope clause (content generated per bootstrap by get_agent_focus_bootstrap; the hook replaces it).',
    current_user
WHERE NOT EXISTS (
    SELECT 1 FROM agent_bootstrap_context_local
    WHERE file_key = 'GENERATED_SCOPE' AND context_type = 'GENERATED'
);

INSERT INTO agent_bootstrap_context_local
    (context_type, file_key, content, description, updated_by)
SELECT
    'GENERATED',
    'GENERATED_WORKFLOWS',
    '',
    'Rank anchor for the generated WORKFLOW summaries (N per call; the hook assigns anchor + index so every delivered record keeps a unique rank).',
    current_user
WHERE NOT EXISTS (
    SELECT 1 FROM agent_bootstrap_context_local
    WHERE file_key = 'GENERATED_WORKFLOWS' AND context_type = 'GENERATED'
);

-- 4. The union view re-created with the rank column (drop first: CREATE OR
--    REPLACE cannot append a column to a view).
DROP VIEW IF EXISTS agent_bootstrap_context;
CREATE VIEW agent_bootstrap_context AS
SELECT s.id,
    s.context_type,
    s.domain_names,
    s.file_key,
    s.content,
    s.description,
    s.updated_at,
    s.updated_by,
    s.agent_name,
    s.priority_rank
   FROM shared_bootstrap_context s
  WHERE s.context_type = ANY (ARRAY['UNIVERSAL'::text, 'GLOBAL'::text, 'DOMAIN'::text])
UNION ALL
 SELECT l.id,
    l.context_type,
    l.domain_names,
    l.file_key,
    l.content,
    l.description,
    l.updated_at,
    l.updated_by,
    l.agent_name,
    l.priority_rank
   FROM agent_bootstrap_context_local l
  WHERE (l.context_type <> ALL (ARRAY['UNIVERSAL'::text, 'GLOBAL'::text])) AND NOT (l.context_type = 'DOMAIN'::text AND (l.file_key IN ( SELECT shared_bootstrap_context.file_key
           FROM shared_bootstrap_context
          WHERE shared_bootstrap_context.context_type = 'DOMAIN'::text)));

-- 5. Helper: insert/move a record to a rank with a MINIMAL shift — only the
--    contiguous occupied run starting at the target rank moves up by one
--    (in reverse order so intermediate values never collide with the unique
--    index); rows below the run and rows past the next gap are untouched.
--    A free target rank (the normal case inside the seeded 10-gaps) shifts
--    NOTHING. This is the RANK-07 contract: no full-table renumber.
CREATE OR REPLACE FUNCTION bootstrap_set_rank(p_id integer, p_rank integer)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
    v_table text;
    v_count integer;
    r integer;
    i integer;
BEGIN
    IF p_rank IS NULL OR p_rank < 0 THEN
        RAISE EXCEPTION 'bootstrap_set_rank: rank must be a non-negative integer, got %', p_rank;
    END IF;

    -- Locate the row: prefer the local table, then the shared/federated one.
    SELECT count(*) INTO v_count FROM agent_bootstrap_context_local WHERE id = p_id;
    IF v_count > 0 THEN
        v_table := 'local';
    ELSE
        SELECT count(*) INTO v_count FROM shared_bootstrap_context WHERE id = p_id;
        IF v_count > 0 THEN
            v_table := 'shared';
        ELSE
            RAISE EXCEPTION 'bootstrap_set_rank: no bootstrap record with id % in either backing table', p_id;
        END IF;
    END IF;

    IF v_table = 'local' THEN
        -- Free target (ignoring the row itself): plain set, zero renumber.
        IF NOT EXISTS (
            SELECT 1 FROM agent_bootstrap_context_local
            WHERE priority_rank = p_rank AND id <> p_id
        ) THEN
            UPDATE agent_bootstrap_context_local SET priority_rank = p_rank WHERE id = p_id;
            RETURN;
        END IF;
        -- Find the first free rank at/after the target: the contiguous
        -- occupied run is [p_rank .. r-1].
        r := p_rank;
        LOOP
            EXIT WHEN NOT EXISTS (
                SELECT 1 FROM agent_bootstrap_context_local
                WHERE priority_rank = r AND id <> p_id
            );
            r := r + 1;
            IF r > p_rank + 100000 THEN
                RAISE EXCEPTION 'bootstrap_set_rank: no free rank within 100000 above %', p_rank;
            END IF;
        END LOOP;
        -- Shift only that run up by one, highest first (unique-index safe).
        FOR i IN REVERSE r - 1 .. p_rank LOOP
            UPDATE agent_bootstrap_context_local
            SET priority_rank = priority_rank + 1
            WHERE priority_rank = i AND id <> p_id;
        END LOOP;
        UPDATE agent_bootstrap_context_local SET priority_rank = p_rank WHERE id = p_id;
    ELSE
        IF NOT EXISTS (
            SELECT 1 FROM shared_bootstrap_context
            WHERE priority_rank = p_rank AND id <> p_id
        ) THEN
            UPDATE shared_bootstrap_context SET priority_rank = p_rank WHERE id = p_id;
            RETURN;
        END IF;
        r := p_rank;
        LOOP
            EXIT WHEN NOT EXISTS (
                SELECT 1 FROM shared_bootstrap_context
                WHERE priority_rank = r AND id <> p_id
            );
            r := r + 1;
            IF r > p_rank + 100000 THEN
                RAISE EXCEPTION 'bootstrap_set_rank: no free rank within 100000 above %', p_rank;
            END IF;
        END LOOP;
        FOR i IN REVERSE r - 1 .. p_rank LOOP
            UPDATE shared_bootstrap_context
            SET priority_rank = priority_rank + 1
            WHERE priority_rank = i AND id <> p_id;
        END LOOP;
        UPDATE shared_bootstrap_context SET priority_rank = p_rank WHERE id = p_id;
    END IF;
END;
$$;

-- 6. Assembled-set federation guard (RANK-06): a peer's local rows and the
--    federated shared rows must never share one rank in the assembled set.
--    The per-table unique indexes cannot see across the federation boundary,
--    so this assertion is the rejection point. Peers run it after seeding
--    (and after bootstrap_set_rank); it raises listing every collision.
CREATE OR REPLACE FUNCTION bootstrap_assert_no_rank_conflicts()
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
    v_conflicts text;
BEGIN
    SELECT string_agg(l.priority_rank::text, ', ' ORDER BY l.priority_rank)
    INTO v_conflicts
    FROM agent_bootstrap_context_local l
    JOIN shared_bootstrap_context s
      ON s.priority_rank = l.priority_rank
    WHERE l.priority_rank IS NOT NULL;

    IF v_conflicts IS NOT NULL THEN
        RAISE EXCEPTION 'bootstrap rank conflict: local and federated rows share rank(s) % — renumber the local rows with bootstrap_set_rank', v_conflicts;
    END IF;
END;
$$;

COMMENT ON FUNCTION bootstrap_assert_no_rank_conflicts() IS 'Raises when any local row shares a rank with a federated (shared) row — the per-table unique indexes cannot enforce the assembled set. Peers run this after seeding/moving ranks. See nova-mind#850 RANK-06.';

COMMENT ON FUNCTION bootstrap_set_rank(integer, integer) IS 'Set one bootstrap record''s load/drop rank, renumbering same-table rows ranked >= the target (ascending shifts in reverse order) so ranks stay unique. NULL/negative ranks are rejected. The row must exist in agent_bootstrap_context_local or shared_bootstrap_context. See nova-mind#850 drop-order rework.';

-- 7. get_agent_bootstrap: same row SELECTION, plus priority_rank and id
--    (a changed RETURNS shape needs an explicit drop first; the hook is the
--    only consumer).
DROP FUNCTION IF EXISTS get_agent_bootstrap(text);
CREATE OR REPLACE FUNCTION get_agent_bootstrap(
    p_agent_name text
)
RETURNS TABLE(filename text, content text, source text, priority_rank integer, id integer)
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
    v_agent_id INTEGER;
BEGIN
    SELECT ag.id INTO v_agent_id FROM agents ag WHERE ag.name = p_agent_name LIMIT 1;

    RETURN QUERY
    SELECT DISTINCT ON (subq.filename)
        subq.filename,
        subq.content,
        subq.source,
        subq.priority_rank,
        subq.id
    FROM (
        -- 1. UNIVERSAL (exclude SYSTEM records)
        SELECT abc.file_key || '.md' AS filename, abc.content,
            'UNIVERSAL'::TEXT AS source, 1 AS priority, abc.priority_rank, abc.id
        FROM agent_bootstrap_context abc
        WHERE abc.context_type = 'UNIVERSAL'
          AND abc.file_key != 'SYSTEM_PROMPT'

        UNION ALL

        -- 2. GLOBAL (exclude SYSTEM records)
        SELECT abc.file_key || '.md', abc.content,
            'GLOBAL'::TEXT, 2, abc.priority_rank, abc.id
        FROM agent_bootstrap_context abc
        WHERE abc.context_type = 'GLOBAL'
          AND abc.file_key != 'SYSTEM_PROMPT'

        UNION ALL

        -- 3. DOMAIN — match if ANY domain_names entry overlaps agent's domains
        SELECT
            abc.file_key || '.md', abc.content,
            'DOMAIN:' || (
                SELECT string_agg(dn, ', ' ORDER BY dn)
                FROM unnest(abc.domain_names) AS dn
            ),
            3, abc.priority_rank, abc.id
        FROM agent_bootstrap_context abc
        WHERE abc.context_type = 'DOMAIN'
          AND abc.file_key != 'SYSTEM_PROMPT'
          AND EXISTS (
              SELECT 1
              FROM agent_domains ad
              JOIN unnest(abc.domain_names) AS dn ON true
              WHERE ad.agent_id = v_agent_id
                AND ad.domain_topic = dn
          )

        UNION ALL

        -- 4. WORKFLOW — compact summary only (name, description, agent
        --    role, query pointer — NO full step descriptions). See #171/#795.
        SELECT
            'WORKFLOW_' || upper(replace(w.name, '-', '_')) || '.md', w.name || ' (workflow_id=' || w.id || '): ' ||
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
                SELECT 1 FROM agent_domains ad
                WHERE ad.agent_id = v_agent_id AND ad.domain_topic = w.orchestrator_domain
            )
            THEN 'Managed by ' || p_agent_name || ' (' || w.orchestrator_domain || '). '
            ELSE ''
            END ||
            'Your steps: ' || COALESCE(agent_steps.step_list, 'none directly assigned') ||
            '. Query: SELECT step_order, domain, description FROM workflow_steps WHERE workflow_id = ' || w.id || ' ORDER BY step_order;'
            ,
            'WORKFLOW:' || w.name,
            4, NULL::integer, NULL::integer
        FROM workflows w
        LEFT JOIN LATERAL (
            SELECT string_agg(
                'Step ' || ws.step_order || ' (' || ws.domain || ')',
                ', ' ORDER BY ws.step_order
            ) AS step_list
            FROM workflow_steps ws
            JOIN agent_domains ad ON ad.agent_id = v_agent_id
            WHERE ws.workflow_id = w.id
              AND (ad.domain_topic = ws.domain OR ad.domain_topic = ANY(ws.domains))
        ) agent_steps ON TRUE
        WHERE EXISTS (
            SELECT 1
            FROM workflow_steps ws
            JOIN agent_domains ad ON ad.agent_id = v_agent_id
            WHERE ws.workflow_id = w.id
              AND (ad.domain_topic = ws.domain OR ad.domain_topic = ANY(ws.domains))
        )

        UNION ALL

        -- 5. AGENT (never SYSTEM)
        SELECT abc.file_key || '.md', abc.content,
            'AGENT'::TEXT, 5, abc.priority_rank, abc.id
        FROM agent_bootstrap_context abc
        WHERE abc.context_type = 'AGENT'
          AND abc.agent_name = p_agent_name
          AND abc.file_key != 'SYSTEM_PROMPT'
    ) subq
    ORDER BY subq.filename, subq.priority;
END;
$$;

COMMENT ON FUNCTION get_agent_bootstrap(text) IS 'Bootstrap context: UNIVERSAL + GLOBAL + DOMAIN + WORKFLOW summaries (name, description, agent role, query pointer — NO full step descriptions) + AGENT, now also returning priority_rank (the load/drop rank) and id (NULL-rank load ordering). Workflows carry NULL rank — the hook anchors them at the GENERATED_WORKFLOWS placeholder. Domain-based matching only. See nova-mind#171, #850 drop-order rework.';

-- 8. get_agent_focus_bootstrap: same selection, plus priority_rank and id.
DROP FUNCTION IF EXISTS get_agent_focus_bootstrap(text, text[]);
CREATE OR REPLACE FUNCTION get_agent_focus_bootstrap(
    p_agent_name text,
    p_focus_domains text[] DEFAULT NULL
)
RETURNS TABLE(filename text, content text, source text, priority_rank integer, id integer)
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
    v_agent_id INTEGER;
    v_use_focus boolean;
    v_effective_domains text[];
    v_unknown_domains text;
    v_scope_rank integer;
BEGIN
    SELECT ag.id INTO v_agent_id FROM agents ag WHERE ag.name = p_agent_name LIMIT 1;

    v_use_focus := p_focus_domains IS NOT NULL AND array_length(p_focus_domains, 1) > 0;

    IF v_use_focus THEN
        v_effective_domains := p_focus_domains;
    ELSE
        SELECT array_agg(ad.domain_topic) INTO v_effective_domains
        FROM agent_domains ad WHERE ad.agent_id = v_agent_id;
    END IF;

    -- The scope clause's rank anchor (placeholder row; content is generated).
    SELECT abc.priority_rank INTO v_scope_rank
    FROM agent_bootstrap_context abc
    WHERE abc.file_key = 'GENERATED_SCOPE' LIMIT 1;

    RETURN QUERY
    SELECT DISTINCT ON (subq.filename)
        subq.filename,
        subq.content,
        subq.source,
        subq.priority_rank,
        subq.id
    FROM (
        -- 1. UNIVERSAL (exclude SYSTEM records)
        SELECT abc.file_key || '.md' AS filename, abc.content,
            'UNIVERSAL'::TEXT AS source, 1 AS priority, abc.priority_rank, abc.id
        FROM agent_bootstrap_context abc
        WHERE abc.context_type = 'UNIVERSAL'
          AND abc.file_key != 'SYSTEM_PROMPT'

        UNION ALL

        -- 2. GLOBAL (exclude SYSTEM records)
        SELECT abc.file_key || '.md', abc.content,
            'GLOBAL'::TEXT, 2, abc.priority_rank, abc.id
        FROM agent_bootstrap_context abc
        WHERE abc.context_type = 'GLOBAL'
          AND abc.file_key != 'SYSTEM_PROMPT'

        UNION ALL

        -- 3. DOMAIN — match against the effective domain set
        SELECT
            abc.file_key || '.md', abc.content,
            'DOMAIN:' || (
                SELECT string_agg(dn, ', ' ORDER BY dn)
                FROM unnest(abc.domain_names) AS dn
            ),
            3, abc.priority_rank, abc.id
        FROM agent_bootstrap_context abc
        WHERE abc.context_type = 'DOMAIN'
          AND abc.file_key != 'SYSTEM_PROMPT'
          AND EXISTS (
              SELECT 1 FROM unnest(abc.domain_names) AS dn
              WHERE dn = ANY(v_effective_domains)
          )

        UNION ALL

        -- 4. WORKFLOW — compact summary only (same shape as
        --    get_agent_bootstrap), matched against the effective domain set.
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
            4, NULL::integer, NULL::integer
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

        -- 5. AGENT (never SYSTEM, never HEARTBEAT — the parent already
        --    heartbeats)
        SELECT abc.file_key || '.md', abc.content,
            'AGENT'::TEXT, 5, abc.priority_rank, abc.id
        FROM agent_bootstrap_context abc
        WHERE abc.context_type = 'AGENT'
          AND abc.agent_name = p_agent_name
          AND abc.file_key != 'SYSTEM_PROMPT'
          AND abc.file_key != 'HEARTBEAT'

        UNION ALL

        -- 6. SCOPE clause — focus mode only (#718 decision 5); rank from the
        --    GENERATED_SCOPE placeholder row.
        SELECT 'FOCUS_SCOPE.md' AS filename,
            'You are ' || p_agent_name || ' working one brief in '
            || (SELECT string_agg(d, ', ') FROM unnest(p_focus_domains) AS d)
            || '; the orchestrator owns the plan; stay inside the brief and report back. '
            || 'For mutating repo/build work, use a separate git worktree or scratch directory.'
            AS content,
            'SCOPE'::TEXT AS source,
            6, v_scope_rank, NULL::integer
        WHERE v_use_focus
    ) subq
    ORDER BY subq.filename, subq.priority;

    -- Unknown-domain warning (never an error, never a fallback): a labeled
    -- domain that produced no DOMAIN rows and no WORKFLOW rows and matches
    -- no agent_domains row is a typo or a stale label. The result for it
    -- stays empty — never a fallback to the agent's own domains.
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

COMMENT ON FUNCTION get_agent_focus_bootstrap(text, text[]) IS 'Focus (subagent) bootstrap: UNIVERSAL + GLOBAL + agent AGENT rows minus HEARTBEAT + labeled focus domains'' DOMAIN/WORKFLOW rows (or the agent''s own domains when no domains are supplied) + FOCUS_SCOPE clause in focus mode, now also returning priority_rank (the load/drop rank; the scope clause carries the GENERATED_SCOPE placeholder rank) and id (NULL-rank load ordering). Workflows carry NULL rank — the hook anchors them. Sibling of get_agent_bootstrap, same row selection. See nova-mind#850.';