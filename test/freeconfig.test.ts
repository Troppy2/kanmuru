import assert from "node:assert/strict";
import { DEFAULTS, merge, isFreeModel, resolveFreeModels, validateConfig, type Config } from "../src/config.ts";

function freeConfig(over: Record<string, unknown> = {}): Config {
  return merge(DEFAULTS, { freeOnly: true, ...over } as Config);
}

// -- isFreeModel -----------------------------------------------------------

{
  // OpenRouter models are free
  assert.strictEqual(isFreeModel("opencode:openrouter/google/gemma-4-31b-it:free", ["openrouter"]), true);
  assert.strictEqual(isFreeModel("opencode:openrouter/meta-llama/llama-3.3-70b-instruct:free", ["openrouter"]), true);
}

// Groq models are free
{
  assert.strictEqual(isFreeModel("opencode:groq/gpt-oss-120b", ["groq"]), true);
  assert.strictEqual(isFreeModel("opencode:groq/qwen3.8-27b", ["groq"]), true);
}

// Ollama models are free
{
  assert.strictEqual(isFreeModel("opencode:ollama/llama3.2", ["ollama"]), true);
}

// Claude models are NOT free
{
  assert.strictEqual(isFreeModel("claude:opus", ["openrouter", "groq", "ollama"]), false);
  assert.strictEqual(isFreeModel("claude:sonnet", ["openrouter", "groq", "ollama"]), false);
}

// Unknown providers are NOT free
{
  assert.strictEqual(isFreeModel("opencode:unknown-provider/model", ["openrouter", "groq"]), false);
}

// Empty freeProviders means nothing is free
{
  assert.strictEqual(isFreeModel("opencode:openrouter/model", []), false);
}

// -- resolveFreeModels -----------------------------------------------------

{
  // When freeOnly is off, models pass through unchanged
  const cfg = merge(DEFAULTS, { freeOnly: false });
  const resolved = resolveFreeModels(cfg);
  assert.strictEqual(resolved.planner, "claude:opus");
  assert.strictEqual(resolved.reviewer, "claude:sonnet");
}

// When freeOnly is on, non-free models fall back to freeFallback
{
  const cfg = freeConfig({
    planner: "claude:opus",
    reviewer: "claude:sonnet",
    workers: ["opencode:groq/gpt-oss-120b", "claude:haiku"],
  });
  const resolved = resolveFreeModels(cfg);
  assert.strictEqual(resolved.planner, DEFAULTS.freeFallback);
  assert.strictEqual(resolved.reviewer, DEFAULTS.freeFallback);
  // Free workers pass through unchanged
  assert.strictEqual(resolved.workers[0], "opencode:groq/gpt-oss-120b");
  assert.strictEqual(resolved.workers[1], DEFAULTS.freeFallback);
}

// Custom freeFallback is used
{
  const cfg = freeConfig({
    planner: "claude:opus",
    freeFallback: "opencode:groq/gpt-oss-120b",
  });
  const resolved = resolveFreeModels(cfg);
  assert.strictEqual(resolved.planner, "opencode:groq/gpt-oss-120b");
}

// -- validateConfig with freeOnly ------------------------------------------

{
  // freeOnly on with freeFallback set: all models resolve fine
  const cfg = freeConfig({
    planner: "claude:opus",
    freeFallback: DEFAULTS.freeFallback,
  });
  assert.doesNotThrow(() => validateConfig(cfg));
}

// freeOnly on with NO freeFallback and non-free models: throws
{
  const cfg = merge(DEFAULTS, { freeOnly: true, freeFallback: undefined } as Config);
  assert.throws(() => validateConfig(cfg), /freeFallback is set/);
}

// freeOnly on with only free models: no error even without freeFallback
{
  const cfg = merge(DEFAULTS, {
    freeOnly: true,
    planner: "opencode:openrouter/google/gemma-4-31b-it:free",
    reviewer: "opencode:groq/gpt-oss-120b",
    workers: ["opencode:ollama/llama3.2"],
  } as Config);
  assert.doesNotThrow(() => validateConfig(cfg));
}
