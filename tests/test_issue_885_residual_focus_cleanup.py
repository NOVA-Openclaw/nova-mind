"""Suites B1, C and E (#885, SE Run #1680): residual retired-subagent cleanup
content tests for the emergency fallback bootstrap files, the dual-copy
agent-ecosystem skill, and the cross-cutting guard calibration.

Covers:
  * TC-885-FB-001..003  (fallback/AGENTS.md + all 8 fallback sibling files)
  * TC-885-SKILL-001..007 (agent-ecosystem SKILL.md dual-copy parity)
  * TC-885-GUARD-001..004 (guard calibration + scope hygiene)

Offline-only: pure file reads, regex work and git inspection. The installer
behavior tests for #881 live in tests/install/test_issue_881_immutable_fallback_sync.bats.
Runs under the nova-mind .venv pytest (pglast/pytest) or any pytest >= 8.
"""

from __future__ import annotations

import hashlib
import re
import subprocess
import sys
from pathlib import Path

import pytest

TESTS_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(TESTS_DIR))

from retired_subagent_guard import (  # noqa: E402
    CHANNEL_FOCUS_AGENTS,
    PEER_AGENTS,
    RETIRED_SUBAGENTS_STRICT,
    all_peers_present,
    retired_agent_context_matches,
    retired_subagent_matches,
    strict_retired_name_regex,
)

REPO_ROOT = TESTS_DIR.parent
FALLBACK_DIR = REPO_ROOT / "cognition" / "focus" / "bootstrap-context" / "fallback"
SKILL_MAIN = REPO_ROOT / "skills" / "agent-ecosystem" / "SKILL.md"
SKILL_FOCUS = REPO_ROOT / "cognition" / "focus" / "skills" / "agent-ecosystem" / "SKILL.md"
EXTRACT_MEMORIES = REPO_ROOT / "memory" / "scripts" / "extract_memories.py"
SCHEMA_SQL = REPO_ROOT / "database" / "schema.sql"

_WORD_BOUNDARY_RE = strict_retired_name_regex()
_AS_PREFIX_RE = re.compile(r"\(\s*as\s+[^)]+\)", re.IGNORECASE)


# ─── Suite B1: fallback bootstrap content ─────────────────────────────────────

def _fallback_md_files() -> list[Path]:
    files = sorted(FALLBACK_DIR.glob("*.md"))
    assert files, "fallback directory unexpectedly empty"
    return files


class TestFallbackAgentsMd:
    def test_tc885_fb_001_focus_indicators_and_no_retired_names(self):
        text = (FALLBACK_DIR / "AGENTS.md").read_text(encoding="utf-8")
        assert "Focus[" in text
        # Peer agent entries preserved (NOVA + Newhart minimum; this
        # revision documents all four peers).
        assert all_peers_present(text) == []
        hits = _WORD_BOUNDARY_RE.findall(text)
        assert hits == [], f"retired subagent names in fallback/AGENTS.md: {hits}"

    def test_tc885_fb_002_emergency_recovery_machinery_intact(self):
        text = (FALLBACK_DIR / "AGENTS.md").read_text(encoding="utf-8")
        assert "Fallback Context Active" in text
        # 3-argument send_agent_message targeting newhart on agent_chat —
        # NOT the legacy 4-arg signature with a 'system' third argument.
        assert re.search(
            r"send_agent_message\(\s*'[^']*',\s*[\s\S]*ARRAY\['newhart'\]\s*\)", text
        ), "3-arg send_agent_message(..., ARRAY['newhart']) recovery call missing"
        legacy = re.search(r"send_agent_message\(\s*'[^']*',\s*'[^']*',\s*'system'", text)
        assert legacy is None, f"legacy 4-arg send_agent_message signature present: {legacy.group(0)}"
        assert re.search(
            r"SELECT\s+content\s+FROM\s+agent_bootstrap_context\s+WHERE\s+context_type\s*=\s*'UNIVERSAL'"
            r"\s+AND\s+file_key\s*=\s*'AGENTS'",
            text,
        ), "recovery query for UNIVERSAL/AGENTS context missing"

    def test_tc885_fb_003_all_fallback_files_clean(self):
        expected = {
            "AGENTS.md", "BOOTSTRAP.md", "HEARTBEAT.md", "IDENTITY.md",
            "SOUL.md", "TOOLS.md", "UNIVERSAL_SEED.md", "USER.md",
        }
        files = _fallback_md_files()
        assert {f.name for f in files} == expected, "fallback file set drifted"
        for f in files:
            text = f.read_text(encoding="utf-8")
            hits = _WORD_BOUNDARY_RE.findall(text)
            assert hits == [], f"retired subagent names in {f.name}: {hits}"


# ─── Suite C: agent-ecosystem skill dual-copy parity & content ─────────────────

class TestAgentEcosystemSkill:
    def test_tc885_skill_001_dual_copy_byte_parity(self):
        a = SKILL_MAIN.read_bytes()
        b = SKILL_FOCUS.read_bytes()
        assert hashlib.sha256(a).hexdigest() == hashlib.sha256(b).hexdigest(), (
            "skills/agent-ecosystem/SKILL.md and cognition copy must be byte-identical"
        )

    def test_tc885_skill_002_zero_retired_names_frontmatter_and_body(self):
        text = SKILL_MAIN.read_text(encoding="utf-8")
        hits = _WORD_BOUNDARY_RE.findall(text)
        assert hits == [], f"retired subagent names in agent-ecosystem SKILL.md: {hits}"
        # The specific historical residues called out by the design.
        for stale in ("(Coder, Scribe, Gidget, Gem", "or Coder", "or Gidget", "or Scribe", "or Gem"):
            assert stale not in text, f"stale routing fragment {stale!r} still present"

    def test_tc885_skill_003_focus_spawning_contract(self):
        text = SKILL_MAIN.read_text(encoding="utf-8")
        assert "omitting `agentId`" in text
        assert 'label="Focus[<domain>]"' in text
        assert "Focus[Domain A, Domain B]" in text
        assert "recommended_model_for_domain" in text
        assert re.search(
            r"SELECT model_id, thinking(, fallback_models)?\s*\n?FROM recommended_model_for_domain",
            text,
        ), "recommended_model_for_domain() lookup query missing"
        assert "minus `HEARTBEAT`" in text
        assert "FOCUS_SCOPE" in text

    def test_tc885_skill_004_channel_bound_focus_routes_no_as_prefixes(self):
        text = SKILL_MAIN.read_text(encoding="utf-8")
        for route in CHANNEL_FOCUS_AGENTS:
            assert route in text, f"channel-bound route {route} missing from skill"
        as_prefixes = _AS_PREFIX_RE.findall(text)
        assert as_prefixes == [], f'"(as ...)" prefixes present: {as_prefixes}'

    def test_tc885_skill_005_peers_and_standing_policies_preserved(self):
        text = SKILL_MAIN.read_text(encoding="utf-8")
        assert all_peers_present(text) == []
        assert "agent_chat" in text
        assert "send_agent_message" in text
        assert "Never spawn a peer agent" in text
        assert "Never message yourself" in text or "never self-address" in text.lower() or "self-addressing" in text.lower()
        assert "fully-qualified `provider/model`" in text
        assert "anthropic/*" in text
        assert "thinking = 'adaptive'" in text
        assert "channel:" in text and "user:" in text
        assert "Discord numeric IDs" in text

    def test_tc885_skill_006_domain_routing_completeness(self):
        text = SKILL_MAIN.read_text(encoding="utf-8")
        match = re.search(r"## Domain Routing([\s\S]*?)(?=\n## |\Z)", text)
        assert match, "Domain Routing section missing"
        section = match.group(1)
        assert "Systems administration** → Graybeard" in section
        assert "Newhart (peer, `agent_chat`)" in section
        for stale in ("Coder", "Gidget", "Scribe", "Gem"):
            assert not re.search(rf"\b{stale}\b", section), f"retired fallback {stale} in Domain Routing"
        for domain in ("Software Development", "Version Control", "Technical Writing",
                       "Quality Assurance", "Library / Research / Law"):
            assert domain in section, f"domain {domain} missing from routing table"
        for route in CHANNEL_FOCUS_AGENTS:
            assert route in section

    def test_tc885_skill_007_frontmatter_and_markdown_integrity(self):
        text = SKILL_MAIN.read_text(encoding="utf-8")
        assert text.startswith("---\n")
        end = text.index("\n---\n", 3)
        frontmatter = text[4:end]
        assert re.search(r"^name:\s*agent-ecosystem\s*$", frontmatter, re.MULTILINE)
        assert re.search(r"^description:\s*\S", frontmatter, re.MULTILINE)
        fence_count = len(re.findall(r"^```", text, re.MULTILINE))
        assert fence_count % 2 == 0, f"unbalanced code fences: {fence_count}"


# ─── Suite E: guard calibration & scope hygiene ────────────────────────────────

class TestGuardCalibration:
    TRUE_POSITIVE_CORPUS = [
        "Known agents: Coder (coding), Gidget (git-ops)",
        "Owner: Communications domain (hermes).",
        "surfaced in Hermes->NOVA report",
        "Managed by Athena (librarian agent).",
        "Managed by Erato.",
        "Gem skips issues with paused label",
        "only DB user scout can INSERT",
        "IRIS generated artwork",
        "Scribe drafted docs",
        "Ticker checked portfolio",
        "Mason built UI",
        "Quinn reviewed",
        "Cadence composed track",
        "Pixel edited sprite",
        "CREATE FUNCTION nova_reset_hermes_password()",
    ]

    FALSE_POSITIVE_CORPUS = [
        "release cadence",
        "weekly cadence",
        "harmonic cadence",
        "Image width in pixels",
        "pixel density",
        "subpixel rendering",
        "encoder",
        "decoder",
        "unicode",
        "transcoder",
        "ruby gem",
        "rubygems.org",
        "gemfile",
        "Sentinel \"unknown:pre-tracking\"",
        "embedding vector(1024)",
        "search_vector",
        "pgvector",
        "echo \"hello world\"",
        "Neural Oracle, Velvet Attitude",
        "athenaeum",
        "iris diaphragm",
        "unscrupulous",
        "scouted",
        "masonry",
        "subscribing",
        "tickering",
    ]

    def test_tc885_guard_001_true_positives_all_caught(self):
        for sample in self.TRUE_POSITIVE_CORPUS:
            hits = retired_agent_context_matches(sample)
            assert hits, f"false negative: {sample!r} not detected ({hits})"

    def test_tc885_guard_002_no_english_word_false_positives(self):
        for sample in self.FALSE_POSITIVE_CORPUS:
            hits = retired_agent_context_matches(sample)
            assert hits == [], f"false positive: {sample!r} flagged ({hits})"

    def test_tc885_guard_002b_strict_detector_also_safe_on_english_corpus(self):
        # The strict detector is used only on repo-authored content; it must
        # still never flag the pure-English corpus that legitimately appears
        # alongside our docs (pixels, rubygems, vector, sentinel...).
        for sample in ("Image width in pixels", "encoder", "rubygems.org",
                       "gemfile", "subpixel", "athenaeum", "masonry",
                       "scouted", "tickering", "subscribing"):
            hits = retired_subagent_matches(sample)
            assert hits == [], f"strict detector false positive on {sample!r}: {hits}"

    def test_tc885_guard_003_peer_preservation_across_deliverables(self):
        # extract_memories.py prompt: all 4 peers (checked via the prompt).
        # Runs under BOTH runners: the .venv (pglast/pytest, no psycopg2) and
        # system python3. extract_memories imports psycopg2/requests at module
        # level but never touches them at prompt-build time, so absent/external
        # deps are stubbed for the import only, and every stub plus the cached
        # module itself is restored in finally — no cross-test contamination.
        sys.path.insert(0, str(REPO_ROOT / "memory" / "scripts"))
        from unittest.mock import MagicMock
        _stub_names = ("pg_env", "env_loader", "psycopg2", "psycopg2.extras", "requests")
        _saved = {name: sys.modules.get(name) for name in _stub_names}
        for name in _stub_names:
            sys.modules.setdefault(name, MagicMock())
        try:
            sys.modules.pop("extract_memories", None)
            import extract_memories as em  # noqa: F401
            prompt = em.build_extraction_prompt(
                "Focus[Research] finished the survey.", "I)ruid",
                "330189773371080716", "discord", False, "public",
            )
            assert all_peers_present(prompt) == []
        finally:
            sys.modules.pop("extract_memories", None)
            for name, mod in _saved.items():
                if mod is None:
                    sys.modules.pop(name, None)
                else:
                    sys.modules[name] = mod
            sys.path.remove(str(REPO_ROOT / "memory" / "scripts"))
        # Both skill copies: all 4 peers.
        for path in (SKILL_MAIN, SKILL_FOCUS):
            assert all_peers_present(path.read_text(encoding="utf-8")) == [], f"peers missing in {path}"
        # fallback/AGENTS.md: NOVA + Newhart minimum.
        fb = (FALLBACK_DIR / "AGENTS.md").read_text(encoding="utf-8")
        assert all_peers_present(fb, peers=("NOVA", "Newhart")) == []
        # schema.sql: NOVA and Newhart preserved in comments.
        assert all_peers_present(SCHEMA_SQL.read_text(encoding="utf-8"),
                                 peers=("NOVA", "Newhart")) == []

    def test_tc885_guard_004_scope_and_artifact_hygiene(self):
        # Modified files strictly bounded to #885/#881 deliverables, new
        # tests, and the disclosed TC-866-030 floor update.
        allowed_modified = {
            "CHANGELOG.md",
            "README.md",
            "agent-install.sh",
            "cognition/README.md",
            "cognition/docs/agent-workflow-language.md",
            "cognition/docs/awl-getting-started.md",
            "cognition/docs/awl-quick-reference.md",
            "cognition/docs/delegation-context.md",
            "cognition/docs/installation.md",
            "cognition/docs/multi-agent-addressing.md",
            "cognition/docs/philosophy.md",
            "cognition/docs/pitfalls.md",
            "cognition/docs/quickstart.md",
            "cognition/docs/system-level-controls.md",
            "cognition/focus/agent-config-sync/README.md",
            "cognition/focus/bootstrap-context/README.md",
            "cognition/focus/bootstrap-context/docs/MANAGEMENT.md",
            "cognition/focus/bootstrap-context/fallback/AGENTS.md",
            "cognition/focus/bootstrap-context/install.sh",
            "cognition/focus/protocols/agent-chat.md",
            "cognition/focus/protocols/code-docs-git-workflow.md",
            "cognition/focus/protocols/jobs-system.md",
            "cognition/focus/protocols/workflows/README.md",
            "cognition/focus/protocols/workflows/getting-started/README.md",
            "cognition/focus/skills/agent-ecosystem/SKILL.md",
            "cognition/focus/templates/context-seed.md",
            "cognition/skills/introspect/SKILL.md",
            "database/schema-reference.md",
            "database/schema.sql",
            "memory/INSTALLATION.md",
            "memory/README.md",
            "memory/docs/DATABASE-ALIASING.md",
            "memory/docs/agent-delegation-memory.md",
            "memory/docs/database-schema-guide.md",
            "memory/docs/fact-judgement-model.md",
            "memory/docs/integration-overview.md",
            "memory/scripts/extract_memories.py",
            "memory/skills/semantic-memory/SKILL.md",
            "motivation/ARCHITECTURE.md",
            "motivation/README.md",
            "psyche/README.md",
            "relationships/docs/web-of-trust.md",
            "skills/agent-ecosystem/SKILL.md",
            "tests/test_plan_reorder_issue_864.py",
            "tests/test_plan_reorder_issue_866.py",
        }
        allowed_new = {
            "tests/retired_subagent_guard.py",
            "tests/test_issue_885_residual_focus_cleanup.py",
            "tests/test_issue_885_schema_comments_and_cleanup.py",
            "tests/install/test_issue_881_immutable_fallback_sync.bats",
            "memory/tests/test_issue_885_extract_memories_focus.py",
        }
        r = subprocess.run(
            ["git", "diff", "--name-only", "main"],
            capture_output=True, text=True, cwd=str(REPO_ROOT), check=True,
        )
        changed = {ln for ln in r.stdout.splitlines() if ln.strip()}
        if changed:
            # Feature branch: every changed file must be a sanctioned
            # deliverable, and every modified production file must appear.
            assert changed <= (allowed_modified | allowed_new), (
                f"out-of-scope changed files: {changed - (allowed_modified | allowed_new)}"
            )
            assert allowed_modified <= changed, (
                f"expected deliverables missing from diff: {allowed_modified - changed}"
            )
        # else: post-merge on main — `git diff main` is empty and the
        # branch-diff scope check does not apply; nothing to assert here.

        # Working-tree artifact hygiene is UNCONDITIONAL (both on the
        # feature branch and post-merge on main).
        r = subprocess.run(
            ["git", "status", "--porcelain"],
            capture_output=True, text=True, cwd=str(REPO_ROOT), check=True,
        )
        untracked = {
            ln[3:].strip() for ln in r.stdout.splitlines()
            if ln.startswith("??") and ln.strip()
            and not re.search(r"(\.pytest_cache|__pycache__|\.openclaw/tmp)", ln)
        }
        assert untracked == set(), f"untracked artifacts leaked: {untracked}"
        # Zero secrets-bearing or temp artifacts anywhere in the diff/status.
        for entry in list(changed) + list(untracked):
            assert not re.search(r"\.(bak|tmp|orig|rej)$|secrets|\.pgpass", entry), entry


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-v"]))
