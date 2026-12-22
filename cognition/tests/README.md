# cognition/tests/

Point-in-time test-design docs, fix summaries, and pytest suites for `cognition/` bug fixes and features. These are historical/audit artifacts (out of scope for documentation-accuracy edits — see `cognition/CHANGELOG.md` for the current, maintained record of fixes) except where noted.

## Active test scripts in `cognition/tests/`

- `test-issue-64.ts` / `verify-issue-64-fix.sh` — verification script and TypeScript test for the #64 fallback-directory fix.

> **Relocated suites (`nova-mind#612`):** `test_pg_notify_listener_issue_{399,506,508,624}.py` and `conftest.py` were removed from `nova-mind` and relocated alongside `pg-notify-listener.py` to `nova-workspace` (see `ARCHITECTURE.md#postmortem-2026-08-17-schema-sync-listener-breach-nova-mind612`). Active repository-level Python pytest suites live under repo-root `tests/` (including the 6 `tests/test_plan_reorder*.py` suites [`189 passed, 1 skipped`] + `tests/install/test_plan_reorder_exit_codes.bats` [`19/19`], `tests/test_issue_838_plan_gate.py`, `tests/test_strip_destructive.py`, `tests/test_focus_bootstrap.py`, `tests/test_issue_718_foundation_db.py`, `tests/test_completion_log_reconcile.py`, and `database/tests/test_check_schema_manifest.py`).

## Historical/point-in-time artifacts (not maintained, kept for audit trail)

- `FIX-SUMMARY-BATCH-40-41-42.md` — fix summary for issues #40/#41/#42.
- `ISSUE-64-CODE-CHANGES.md`, `ISSUE-64-FIX-SUMMARY.md`, `ISSUE-64-STATUS.txt` — design/fix/status docs for issue #64.
- `TEST-CASES-BATCH-23-25-29.md`, `TEST-CASES-BUGS-23-24-25.md` — test-case designs for the nova-cognition-era issues #23/#24/#25/#29.
- `TEST-CASES-ISSUE-22.md` — test cases for the original agent_chat schema installer step (issue #22).
- `TEST-CASES-ISSUE-83.md` — test cases for shell-aliases.sh/.bash_env installation (issue #83).
- `TEST-CASES-ISSUE-84.md` — test cases for shell-environment documentation accuracy (issue #84).
- `TEST-CASES-ISSUE-97.md` — test cases for the `orchestrator_agent_id` workflows-table addition (issue #97). Carries its own staleness banner: several assertions predate the PR #244 uppercase `source` label change and would need re-casing to run today.
- `TEST-RESULTS-ISSUE-97.md` — recorded test run results for issue #97.

These predate the current `nova-mind` repo structure (several reference the deprecated `nova-cognition` repo) and are not updated when the underlying code changes. Do not treat them as current specs — check `cognition/CHANGELOG.md` and the live source for present-day behavior.
