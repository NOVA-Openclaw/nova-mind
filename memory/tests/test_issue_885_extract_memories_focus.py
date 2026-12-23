"""Suite A (#885, SE Run #1680): extract_memories.py Focus-aware prompt &
attribution unit tests.

Covers TC-885-EXT-001..008 (TC-885-EXT-009 is the regression requirement that
the pre-existing hermetic suites pass unmodified — implemented as
test_tc885_ext_009_existing_suites_pass_unmodified below and satisfied by the
SE run's mandatory verification run of the same suites).

Runner note: like its sibling suites in memory/tests/, this file imports
psycopg2, so it runs under the system python3 (psycopg2 2.9.9) — the
nova-mind .venv (pglast/pytest, no psycopg2) cannot collect it. Everything
here is hermetic: pg_env/env_loader are stubbed, psycopg2.connect is mocked,
no network or database is ever reached.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

import psycopg2  # noqa: F401 — runner requirement: needs a psycopg2-capable interpreter

TESTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = TESTS_DIR.parent.parent
SCRIPTS_DIR = TESTS_DIR.parent / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))
sys.path.insert(0, str(REPO_ROOT / "tests"))

from retired_subagent_guard import (  # noqa: E402
    PEER_AGENTS,
    RETIRED_SUBAGENTS_STRICT,
    retired_subagent_matches,
)

# Prevent ~/.openclaw/lib env_loader/pg_env from touching the real
# environment or ~/.openclaw during import (mirrors the db-resolution suite).
sys.modules["pg_env"] = MagicMock()
if "env_loader" not in sys.modules:
    sys.modules["env_loader"] = MagicMock()
    sys.modules["env_loader"].load_openclaw_env = MagicMock()

import extract_memories as em  # noqa: E402

# Plain word-boundary regex over the strict set, per the #885 test design
# (EXT-002): applied to generated prompts carrying a neutral message body.
_EXT002_RE = re.compile(
    r"\b(" + "|".join(RETIRED_SUBAGENTS_STRICT) + r")\b", re.IGNORECASE
)

NEUTRAL_BODY = "Checking status of the migration."


def _make_mock_connect(exists_for: set[str] | None = None):
    """Mock psycopg2.connect recording dbname + answering pg_database probes."""
    exists_for = exists_for or set()

    def mock_connect(**kwargs):
        conn = MagicMock()
        cursor = conn.cursor.return_value.__enter__.return_value

        def fetchone_side_effect():
            call = cursor.execute.call_args
            if call is not None and call.args:
                params = call.args[1] if len(call.args) > 1 else call.kwargs.get("parameters")
                if params and len(params) == 1 and isinstance(params[0], str):
                    if params[0] in {f"{a}_memory" for a in exists_for}:
                        return (1,)
            return None

        cursor.fetchone.side_effect = fetchone_side_effect
        conn._connect_kwargs = kwargs
        return conn

    return mock_connect


class TestExtractionPromptFocusRoster(unittest.TestCase):
    """TC-885-EXT-001..004: prompt content under the post-#718 roster."""

    def _prompt(self, text, sender, sender_id, provider, is_group, default_vis):
        return em.build_extraction_prompt(text, sender, sender_id, provider, is_group, default_vis)

    def test_tc885_ext_001_prompt_lists_nova_focus_and_all_peers(self):
        prompt = self._prompt(
            "Focus[Research] finished the survey.", "I)ruid",
            "330189773371080716", "discord", False, "public",
        )
        self.assertIn("NOVA", prompt)
        self.assertIn("Focus[", prompt)
        for peer in PEER_AGENTS:
            self.assertIn(peer, prompt, f"peer {peer} missing from prompt")
        self.assertIn("DELEGATION CONTEXT", prompt)
        # Focus routes documented without "(as ...)" prefixes
        for route in ("focus-library", "focus-research", "focus-law"):
            self.assertIn(route, prompt)

    def test_tc885_ext_002_zero_retired_names_in_prompt(self):
        shapes = [
            ("I)ruid", "330189773371080716", "discord", False, "public"),
            ("Alice", "+15125550199", "signal", True, "private"),
            ("NOVA", "agent:nova:subagent:uuid-1", "openclaw", False, "public"),
            ("NOVA", "agent:focus-research:discord:channel:123", "openclaw", True, "public"),
        ]
        for sender, sender_id, provider, is_group, default_vis in shapes:
            with self.subTest(sender=sender, provider=provider):
                prompt = self._prompt(
                    NEUTRAL_BODY, sender, sender_id, provider, is_group, default_vis
                )
                self.assertEqual(_EXT002_RE.findall(prompt), [], f"retired names leaked: {prompt}")
                self.assertNotIn("Known agents: Coder", prompt)

    def test_tc885_ext_003_prompt_attributes_focus_work_to_nova(self):
        prompt = self._prompt(
            "NOVA spawned Focus[Software Development] to fix the bug.",
            "I)ruid", "330189773371080716", "discord", False, "public",
        )
        # Focus thread work belongs to subject="NOVA"
        self.assertIn('Extract agent delegation facts with subject="NOVA"', prompt)
        self.assertIn("Attribute NOVA's Focus[<Domain>] work to NOVA", prompt)
        # Explicit instruction not to mint entities/facts for retired names
        self.assertIn("never mint entities or facts for retired subagent names", prompt)

    def test_tc885_ext_004_prompt_contracts_preserved(self):
        human = self._prompt(NEUTRAL_BODY, "I)ruid", "330189773371080716", "discord", False, "public")
        agent = self._prompt(
            NEUTRAL_BODY, "NOVA", "agent:nova:subagent:uuid-1", "openclaw", False, "public"
        )
        for prompt in (human, agent):
            for section in (
                "DURABILITY GUIDANCE",
                "PRIVACY DETECTION",
                "ENTITY ID EXTRACTION",
                "PHONE NUMBER RULE",
                "SOURCE CITATION",
                "TEMPLATE",
                "TEMPORAL BOUNDARY RULE",
            ):
                self.assertIn(section, prompt)
            self.assertIn('The user\'s default visibility is "public"', prompt)
            self.assertIn('visibility="private" ALWAYS', prompt)
            for template_key in ("\"facts\"", "\"entities\"", "\"events\"", "\"vocabulary\""):
                self.assertIn(template_key, prompt)
            self.assertIn("Do NOT include source_person", prompt)
        self.assertIn(
            "IMPORTANT: The sender is an AI agent, not a human user.", agent
        )
        self.assertIn("SELF-REPORTED", agent)
        self.assertNotIn(
            "IMPORTANT: The sender is an AI agent, not a human user.", human
        )


class TestGetDbConnectionFocusRouting(unittest.TestCase):
    """TC-885-EXT-005: session-key routing + cross-peer guard matrix."""

    def setUp(self):
        self._orig = {k: os.environ.get(k) for k in ("PGDATABASE", "SOURCE_SESSION_ID", "HOME")}
        self._tmp_dir = tempfile.TemporaryDirectory()
        os.environ["HOME"] = self._tmp_dir.name
        os.environ["PGDATABASE"] = "nova_memory"
        self._expanduser_patcher = patch(
            "os.path.expanduser",
            side_effect=lambda p: p.replace("~", self._tmp_dir.name),
        )
        self._expanduser_patcher.start()

    def tearDown(self):
        self._expanduser_patcher.stop()
        for key, value in self._orig.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self._tmp_dir.cleanup()

    def _import_fresh(self):
        if "extract_memories" in sys.modules:
            del sys.modules["extract_memories"]
        import extract_memories as mod
        mod._PEER_DB_CACHE.clear()
        return mod

    _PEERS = {"nova", "newhart", "graybeard", "victoria"}

    def test_tc885_ext_005_session_key_routing_matrix(self):
        cases = [
            # (session key, expected agent from parser, allowed?)
            ("agent:nova:subagent:b46ab3f8-716a-4e56-850c-4a5c12d063e4", "nova", True),
            ("agent:focus-library:discord:channel:1500000000000000001", "focus-library", True),
            ("agent:focus-research:discord:channel:1500000000000000002", "focus-research", True),
            ("agent:focus-law:discord:channel:1500000000000000003", "focus-law", True),
            ("agent:newhart:discord:channel:1500000000000000004", "newhart", False),
            ("agent:graybeard:discord:channel:1500000000000000005", "graybeard", False),
            ("agent:victoria:discord:channel:1500000000000000006", "victoria", False),
        ]
        for session_key, expected_agent, allowed in cases:
            with self.subTest(session_key=session_key):
                os.environ["SOURCE_SESSION_ID"] = session_key
                mod = self._import_fresh()
                self.assertEqual(mod._parse_agent_from_session_key(session_key), expected_agent)
                with patch(
                    "psycopg2.connect",
                    side_effect=_make_mock_connect(exists_for=self._PEERS),
                ) as mock_connect:
                    if allowed:
                        conn = mod.get_db_connection()
                        self.assertEqual(conn._connect_kwargs.get("dbname"), "nova_memory")
                    else:
                        with self.assertRaisesRegex(RuntimeError, "Cross-peer guard"):
                            mod.get_db_connection()
                mock_connect.assert_called_once()


class TestIsPlausibleEntityPreservation(unittest.TestCase):
    """TC-885-EXT-006: peers and English-word entities survive the filter."""

    def test_tc885_ext_006_plausibility_matrix(self):
        for peer in PEER_AGENTS:
            self.assertTrue(em.is_plausible_entity(peer), f"peer {peer} must stay plausible")
        for name in (
            "Cadence Design Systems", "Pixel 9 Pro", "Ruby Gem",
            "Iris Murdoch", "Oracle", "SentinelOne", "Echo Dot", "Mason Jar",
        ):
            self.assertTrue(em.is_plausible_entity(name), f"{name} must stay plausible")
        for artifact in (
            "OPENROUTER_API_KEY", "foo_bar_baz", "sender",
            "123456789", "path/to/file.py",
        ):
            self.assertFalse(em.is_plausible_entity(artifact), f"{artifact} must stay rejected")


class TestStoreExtractedFocusAttribution(unittest.TestCase):
    """TC-885-EXT-007: Focus work is attributed to NOVA, never minted."""

    def test_tc885_ext_007_store_extracted_attributes_focus_fact_to_nova(self):
        conn = MagicMock()
        data = {
            "facts": [{
                "subject": "NOVA",
                "key": "focus_research_finding",
                "value": "Focus[Research] completed the archival audit",
                "category": "observation",
                "durability": "long_term",
                "visibility": "public",
            }],
        }
        recorded_store = {}
        recorded_ensure: list[str] = []

        def fake_store_or_reinforce_fact(**kwargs):
            recorded_store.update(kwargs)
            return "created"

        def fake_ensure_entity(name, *args, **kwargs):
            recorded_ensure.append(name)
            return None

        with patch.object(em, "resolve_source_entity_id", return_value=2), \
             patch.object(em, "find_entity_id", return_value=1), \
             patch.object(em, "store_or_reinforce_fact", side_effect=fake_store_or_reinforce_fact), \
             patch.object(em, "ensure_entity", side_effect=fake_ensure_entity):
            em.store_extracted(
                data, "I)ruid", "330189773371080716", "discord",
                "2026-12-23T00:00:00Z", "1500000000000000001",
                "agent:nova:discord:channel:1505455671452369066", conn,
            )

        # Fact lands under NOVA's entity_id=1; source attribution is the
        # sender (I)ruid, entity_id=2.
        self.assertEqual(recorded_store.get("entity_id"), 1)
        self.assertEqual(recorded_store.get("source_entity_id"), 2)
        self.assertEqual(recorded_store.get("key"), "focus_research_finding")
        # No entity minting at all (and none for retired names / Focus labels).
        self.assertEqual(recorded_ensure, [])
        conn.commit.assert_called_once()


class TestStaticSourceGuard(unittest.TestCase):
    """TC-885-EXT-008: zero retired subagent names in the source file."""

    def test_tc885_ext_008_source_file_clean_of_retired_names(self):
        source = (SCRIPTS_DIR / "extract_memories.py").read_text(encoding="utf-8")
        hits = retired_subagent_matches(source)
        self.assertEqual(hits, [], f"retired subagent references remain: {hits}")


class TestExistingSuitesRegression(unittest.TestCase):
    """TC-885-EXT-009: pre-existing hermetic suites pass unmodified."""

    def test_tc885_ext_009_existing_suites_pass_unmodified(self):
        try:
            subprocess.run(
                [sys.executable, "-c", "import psycopg2"],
                capture_output=True, timeout=15, check=True,
            )
        except Exception:
            self.skipTest("no psycopg2-capable interpreter available")
        r = subprocess.run(
            [
                sys.executable, "-m", "pytest", "-q",
                str(TESTS_DIR / "test_extract_memories_db_resolution.py"),
                str(TESTS_DIR / "test_ghost_entity_prevention.py"),
            ],
            capture_output=True, text=True, timeout=300,
            cwd=str(REPO_ROOT),
        )
        self.assertEqual(
            r.returncode, 0,
            f"pre-existing suites regressed:\n{r.stdout[-2000:]}\n{r.stderr[-2000:]}",
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
