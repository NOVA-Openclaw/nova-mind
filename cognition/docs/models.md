# AI Model Reference

Model capabilities and selection guidance for agent deployment.

> **Authoritative Catalog & Standing Policy (`#1043989`):**
> - The live, authoritative model catalogs are **`shared_memory.ai_models`** (`SELECT model_id, context_window FROM ai_models` — `nova-mind#854`) and **`/opt/agents/shared-config/models-providers.json`** (project model IDs only via `jq`; never dump raw provider blocks containing `apiKey` values).
> - **Anthropic Removed Ecosystem-Wide (I)ruid directive, 2026-12-13, `#1043989`):** All direct `anthropic/*` and OpenRouter `openrouter/anthropic/*` slugs are removed across the fleet. Never assign or recommend `anthropic/*` or `openrouter/anthropic/*` models, and never set `thinking = 'adaptive'`.
> - For approved domain defaults, query `SELECT * FROM recommended_model_for_domain('<domain>');` (optional second parameter `p_tier DEFAULT 'primary'`) directly in **your own `<peer>_memory` database** (`nova-mind#858`, federated from `shared_memory` via `cognition/migrations/070_recommended_model_for_domain.sql` + `071_shared_domain_recommendation_grants.sql` and returning `0` rows cleanly on standalone non-FDW installs) or in `shared_memory`, and construct fallback chains per `UNIVERSAL/FALLBACK_CHAIN_POLICY` and `UNIVERSAL/MODEL_PARAM_VALIDATION`.

## Active Ecosystem Model Families (Illustrative Snapshot)

| Model ID | Provider | Display Name | Context | Tier | Typical Strengths |
|----------|----------|--------------|---------|------|-------------------|
| `google/gemini-4-carbon` | google | Gemini 4 Carbon | 1M | premium | orchestration, deep reasoning, long-context, multimodal |
| `openai/gpt-6.2-sol` | openai | GPT-6.2 Sol | 1M | premium | software engineering, structured reasoning, tool use |
| `google/gemini-4-neon` | google | Gemini 4 Neon | 1M | moderate | fast frontier reasoning, peer fallback rung |
| `xai/grok-4.7` | xai | Grok 4.7 | 1M | moderate | coding, analysis, real-time synthesis (`thinking`: `low..xhigh`) |
| `deepseek/deepseek-v4-pro` | deepseek | DeepSeek V4 Pro | 1M | moderate | code auditing, structured analysis, cost-effective reasoning |
| `moonshot/kimi-k3.1-pro-highspeed` | moonshot | Kimi K3.1 Pro Highspeed | 256K+ | moderate | fast long-context coding and synthesis (`thinking`: `off` or `low`) |
| `google/gemini-3.8-flash` | google | Gemini 3.8 Flash | 1M | cheap | high-volume research, triage, long-context sweeps |
| `deepseek/deepseek-v4-flash` | deepseek | DeepSeek V4 Flash | 1M (direct) / 131K (OR) | cheap | extraction (`extract_memories.py`), lightweight evaluation |
| `ollama/qwen2.5:32b` | ollama | Qwen 2.5 32B (Local) | 32K | local | emergency-only local tail (unpaired; note 32K context floor per Rule 6b) |
| `ollama/snowflake-arctic-embed2` | ollama | Snowflake Arctic Embed 2 | 1024-dim | local | pinned semantic embedding model (`nova-mind-memory`, `proactive-recall.py`) |

## Cost Tiers

| Tier | Description | Use Cases |
|------|-------------|-----------|
| **premium** | Highest capability and reasoning depth | Peer orchestrators, complex engineering, architecture, creative work |
| **moderate** | Balanced capability and latency/cost | Domain subagents, coding, technical writing, QA, version control |
| **cheap** | High-throughput, low token cost | Extraction pipelines, triage, bulk research sweeps |
| **local** | Zero API cost, offline-capable via Ollama | Semantic embeddings (`snowflake-arctic-embed2`) and emergency fallback tails |

## Model Selection by Task

| Task | Recommended Tier | Example Active Models |
|------|------------------|-----------------------|
| Peer orchestration & complex reasoning | premium | `google/gemini-4-carbon`, `openai/gpt-6.2-sol` |
| Software engineering & QA | premium / moderate | `openai/gpt-6.2-sol`, `google/gemini-4-carbon`, `deepseek/deepseek-v4-pro` |
| Technical & creative writing | premium / moderate | `google/gemini-4-carbon`, `google/gemini-4-neon` |
| Research & long-document sweeps | cheap / moderate (1M window) | `google/gemini-3.8-flash`, `google/gemini-4-neon` |
| Memory extraction & classification | cheap | `deepseek/deepseek-v4-flash` (via OpenRouter in `extract_memories.py`) |
| Semantic embeddings | local | `snowflake-arctic-embed2` (1024-dim, pinned — no mixed-model blending) |

## Model Selection by Agent Role

| Agent Role | Recommended Tier | Rationale |
|------------|------------------|-----------|
| Peer / Primary Orchestrator | premium | Uniform peer fallback chain (`google/gemini-4-carbon` → `openai/gpt-6.2-sol` → `google/gemini-4-neon` → local tail) |
| Coding / QA / Architecture | premium / moderate | High precision on multi-file edits, schema diffs, and adversarial verification |
| Research / Triage | cheap | High query volume with 1M-token context windows |
| Git Operations | moderate | Deterministic tool execution and branch hygiene |
| Creative / Technical Writing | premium / moderate | Nuance, structural rigor, and fidelity to source material |

## Notes

- Always verify exact wire slugs in `/opt/agents/shared-config/models-providers.json` and `context_window` values in `shared_memory.ai_models` before writing to `agents`.
- OpenRouter mirror vendor prefixes and context windows can differ from direct providers (e.g., `xai/grok-4.5` vs `openrouter/x-ai/grok-4.5`; direct `deepseek/deepseek-v4-flash` 1M vs `openrouter/deepseek/deepseek-v4-flash` 131,072).
- Re-validate `thinking` whenever changing `model` — reasoning tiers are model-coupled (`UNIVERSAL/MODEL_PARAM_VALIDATION`).
