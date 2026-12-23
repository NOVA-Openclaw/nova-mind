"""Shared retired-subagent reference guard for nova-mind#885 (SE Run #1680).

Canonical rosters and detector helpers used by the #885 test suites
(Suites A-E of tests/…/se-1680-test-cases.md).  Importable both as a pytest
helper and as a plain module: it has zero third-party dependencies.

Two detectors, two jobs:

* ``retired_subagent_matches(text)`` — STRICT, zero-tolerance scan used on
  content we author (prompts we generate, fallback bootstrap files, skill
  docs, schema.sql COMMENT ON statements).  Uses identifier-aware word
  boundaries so a name inside a snake_case identifier
  (nova_reset_hermes_password) is caught while ordinary English words
  (encoder, rubygems, pixels, subpixel) are not.

* ``retired_agent_context_matches(text)`` — CALIBRATED detector used on
  free prose (Suite E true-positive/false-positive corpora).  Names that
  are common English words (cadence, pixel, gem, iris, …) only count as
  retired-agent references when used as proper nouns (capitalized) or in
  an explicit agent-ownership context ("DB user scout", "Managed by …").
  Invented agent names (hermes, athena, erato, gidget) always count.
"""

from __future__ import annotations

import re
from typing import Iterable

# ── Canonical rosters (se-1680-test-cases.md §0.5) ───────────────────────────

# Preserved peer agents — MUST NEVER be removed or flagged by any #885 sweep.
PEER_AGENTS: tuple[str, ...] = ("NOVA", "Newhart", "Graybeard", "Victoria")

# NOVA channel-bound Focus route agents — documented WITHOUT "(as ...)" prefixes.
CHANNEL_FOCUS_AGENTS: tuple[str, ...] = ("focus-library", "focus-research", "focus-law")

# Retired named subagents — the strict guard set.
RETIRED_SUBAGENTS_STRICT: tuple[str, ...] = (
    "coder", "gidget", "scout", "iris", "hermes", "scribe", "ticker",
    "athena", "gem", "erato", "mason", "quinn", "vanguard", "chronicle",
    "cadence", "pixel",
)

# Retired names that are also ordinary English words: lowercase bare use in
# non-agent prose (\"release cadence\", \"ruby gem\", \"iris diaphragm\") is
# legitimate and must NOT be flagged by the calibrated detector.
_AMBIGUOUS_ENGLISH: frozenset[str] = frozenset({
    "coder", "scout", "iris", "scribe", "ticker", "gem", "mason",
    "quinn", "cadence", "pixel", "vanguard", "chronicle",
})

# Context tokens that mark a lowercase ambiguous name as an agent reference.
_AGENT_CONTEXT_RE = re.compile(
    r"\b(agent|subagent|domain|gateway|roster|peer|spawn(?:ed|ing)?)\b"
    r"|\bdb\s+user\b|\bmanaged\s+by\b|\bowner\s*:|\bknown\s+agents\b",
    re.IGNORECASE,
)


def _segment_regex(name: str) -> re.Pattern[str]:
    """Identifier-aware word boundary: 'hermes' matches both ``hermes`` and
    ``nova_reset_hermes_password`` but never ``rubygems``/``encoder``."""
    return re.compile(
        r"(?<![A-Za-z0-9])" + re.escape(name) + r"(?![A-Za-z0-9])",
        re.IGNORECASE,
    )


_STRICT_RES: dict[str, re.Pattern[str]] = {n: _segment_regex(n) for n in RETIRED_SUBAGENTS_STRICT}


def retired_subagent_matches(text: str) -> list[tuple[str, str]]:
    """Strict zero-tolerance scan. Returns [(name, matched_span), ...].

    Used ONLY on content the repo authors (generated prompts, bootstrap
    fallback files, skill docs, schema.sql COMMENT ON statements).
    """
    hits: list[tuple[str, str]] = []
    for name, rx in _STRICT_RES.items():
        for m in rx.finditer(text):
            hits.append((name, m.group(0)))
    return hits


def retired_agent_context_matches(text: str) -> list[tuple[str, str]]:
    """Calibrated scan for free prose (Suite E corpora).

    Rules per match of an ambiguous name:
      * capitalized use (proper noun: \"Gem skips\", \"Cadence composed\") → hit
      * lowercase use in an agent-ownership context
        (\"only DB user scout can INSERT\") → hit
      * lowercase bare English use (\"release cadence\", \"ruby gem\") → no hit
    Unambiguous invented names (hermes, athena, erato, gidget) always hit.
    """
    hits: list[tuple[str, str]] = []
    for name, rx in _STRICT_RES.items():
        for m in rx.finditer(text):
            token = m.group(0)
            if name not in _AMBIGUOUS_ENGLISH:
                hits.append((name, token))
                continue
            if token[:1].isupper():
                hits.append((name, token))
                continue
            # lowercase ambiguous name: require agent-ownership context nearby
            window_start = max(0, m.start() - 80)
            window = text[window_start:m.end() + 80]
            if _AGENT_CONTEXT_RE.search(window):
                hits.append((name, token))
    return hits


def strict_retired_name_regex() -> re.Pattern[str]:
    """Plain word-boundary regex over the strict set (SQL/prose guards).

    Used where the checked content is fully authored (schema comments,
    prompts with neutral bodies): word boundaries only, no identifier
    segments — mirrors the regex spelled out in the #885 test design.
    """
    alternation = "|".join(re.escape(n) for n in RETIRED_SUBAGENTS_STRICT)
    return re.compile(r"\b(" + alternation + r")\b", re.IGNORECASE)


def all_peers_present(text: str, peers: Iterable[str] = PEER_AGENTS) -> list[str]:
    """Names from ``peers`` NOT present in ``text`` (word-boundary match)."""
    missing: list[str] = []
    for p in peers:
        if not re.search(r"(?<![A-Za-z0-9])" + re.escape(p) + r"(?![A-Za-z0-9])", text, re.IGNORECASE):
            missing.append(p)
    return missing
