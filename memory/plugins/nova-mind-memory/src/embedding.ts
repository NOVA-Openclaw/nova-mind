/**
 * Query-embedding client for nova-mind-memory (C5).
 *
 * No TypeScript snowflake client existed (turn-context's recall shells out to
 * a Python handler), so this is the canonical TS client, following the
 * established embedding-config convention (nova-mind #781 /
 * memory/lib/embedding-config.ts): config lives at
 * ~/.openclaw/scripts/embedding-config.json, overridable via
 * EMBEDDING_CONFIG_PATH_OVERRIDE, and an invalid/missing config is a LOUD
 * failure — there is no silent default model.
 *
 * AC1 invariants (TC-430-034):
 *   * The only supported model is snowflake-arctic-embed2.  A config naming
 *     any other model is a hard error — there is NO fallback branch and no
 *     alternate-model selection anywhere in this module.
 *   * The only states are "embed with snowflake-arctic-embed2" or "fail".
 */

import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { SUPPORTED_EMBEDDING_MODEL } from "./config.js";

/** Resolve the config path at CALL time so per-test env overrides apply. */
function embeddingConfigPath(): string {
  return (
    process.env.EMBEDDING_CONFIG_PATH_OVERRIDE ||
    join(homedir(), ".openclaw", "scripts", "embedding-config.json")
  );
}

/** Shape of embedding-config.json (issue #781 convention). */
interface EmbeddingServiceConfig {
  provider: string;
  model: string;
  base_url: string;
  dimensions: number;
}

/** Thrown when the configured model is not the single supported one. */
export class EmbeddingModelMismatchError extends Error {
  constructor(found: string) {
    super(
      `[nova-mind-memory] embedding model must be "${SUPPORTED_EMBEDDING_MODEL}", ` +
        `config says "${found}" — there is no fallback model (AC1)`
    );
    this.name = "EmbeddingModelMismatchError";
  }
}

/** Thrown when the embedding service is unreachable or errors (TC-430-036). */
export class EmbeddingUnavailableError extends Error {
  constructor(detail: string) {
    super(`[nova-mind-memory] embedding service unavailable: ${detail}`);
    this.name = "EmbeddingUnavailableError";
  }
}

/**
 * Load and validate the embedding service config.  Wrong model or wrong
 * dimensions are loud failures — never a downgrade to another model.
 */
export function loadEmbeddingServiceConfig(): EmbeddingServiceConfig {
  const configPath = embeddingConfigPath();
  if (!existsSync(configPath)) {
    throw new EmbeddingUnavailableError(
      `embedding config not found at ${configPath}`
    );
  }
  let parsed: Partial<EmbeddingServiceConfig>;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (err) {
    throw new EmbeddingUnavailableError(
      `embedding config is not valid JSON: ${(err as Error).message}`
    );
  }
  if (parsed.model !== SUPPORTED_EMBEDDING_MODEL) {
    throw new EmbeddingModelMismatchError(String(parsed.model));
  }
  // 1024 is the model's fixed output width; a config disagreeing with it
  // means the store and the query vectors cannot be compared.
  if (parsed.dimensions !== 1024) {
    throw new EmbeddingModelMismatchError(
      `dimensions=${String(parsed.dimensions)} (expected 1024)`
    );
  }
  if (typeof parsed.base_url !== "string" || !parsed.base_url.startsWith("http")) {
    throw new EmbeddingUnavailableError("embedding config has no usable base_url");
  }
  return {
    provider: String(parsed.provider ?? "ollama"),
    model: parsed.model,
    base_url: parsed.base_url,
    dimensions: parsed.dimensions,
  };
}

/**
 * Embed one query string with snowflake-arctic-embed2 via the configured
 * Ollama endpoint (POST {base_url}/api/embed — a read-only compute request).
 *
 * Injectable fetch keeps unit tests hermetic; production uses global fetch.
 */
export async function embedQuery(
  text: string,
  deps: { fetchFn?: typeof fetch } = {}
): Promise<number[]> {
  const config = loadEmbeddingServiceConfig();
  const fetchFn = deps.fetchFn ?? fetch;
  let response: Response;
  try {
    response = await fetchFn(`${config.base_url}/api/embed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: config.model, input: text }),
    });
  } catch (err) {
    throw new EmbeddingUnavailableError((err as Error).message);
  }
  if (!response.ok) {
    throw new EmbeddingUnavailableError(`HTTP ${response.status}`);
  }
  const payload = (await response.json()) as { embeddings?: number[][] };
  const vector = payload.embeddings?.[0];
  if (!Array.isArray(vector) || vector.length !== config.dimensions) {
    throw new EmbeddingUnavailableError(
      `service returned ${vector?.length ?? "no"} dimensions (expected ${config.dimensions})`
    );
  }
  return vector;
}
