/**
 * Catalog → pi `Model` conversion.
 *
 * The gateway matches none of pi's URL auto-detection branches, so every compat
 * flag below is pinned deliberately. Each line is backed by a dated measurement
 * in README § "Compat flags"; the two that are not directly measured (developer
 * role behavioural equivalence, max_completion_tokens on kimi-k3) are pinned to
 * the side that cannot produce an invalid request.
 */

import type { Model, ModelCost, OpenAICompletionsCompat } from "@earendil-works/pi-ai";
import { CATALOG, type CatalogEntry, type GatewayApi } from "./catalog.ts";

export type { GatewayApi } from "./catalog.ts";

export const PROVIDER_ID = "sensenova";
export const DEFAULT_BASE_URL = "https://token.sensenova.cn/v1";

/**
 * Key / plan page. The dashboard itself needs a browser session and exposes no
 * API-key route (all /v1 quota/key routes 404), so this is the page that
 * explains the Token Plan rather than a key-list URL.
 */
export const API_KEYS_URL = "https://www.sensenova.ai/token-plan";

export const CHAT_COMPAT: OpenAICompletionsCompat = {
  // Measured: the chat cap-oracle answers with `param":"max_tokens"` and the
  // range [1, N]. max_completion_tokens was never validated (the only probe hit
  // a 429 first), so do not send it.
  maxTokensField: "max_tokens",
  // Top-level `reasoning_effort` string — exactly the gateway's knob, measured
  // legal per model via the invalid-enum 400.
  thinkingFormat: "openai",
  supportsReasoningEffort: true,
  // Live: a developer-role message was accepted (200) on glm-5.3, but whether it
  // behaves as system is unverified. `system` is certain; hu3rror's ADR pins
  // false for this host too.
  supportsDeveloperRole: false,
  // Not documented; pi would send store:false by default on unknown hosts.
  supportsStore: false,
  // Detected default is true; the gateway documents no cache retention and the
  // listing reports no cache pricing. Never claim a TTL.
  supportsLongCacheRetention: false,
  supportsStrictMode: false,
  // Leave both on: usage and stop reasons are how the live harness accounts
  // tokens and proves a generation completed.
  supportsUsageInStreaming: true,
  supportsFinishReason: true,
  requiresToolResultName: false,
  requiresAssistantAfterToolResult: false,
  // pi would otherwise emit `"content": null` on tool-call-only assistant turns;
  // the payload hook also drops a literal null as defence-in-depth.
  requiresNonNullAssistantContent: true,
  requiresThinkingAsText: false,
  requiresReasoningContentOnAssistantMessages: false,
  supportsOpenAIGrammarTools: false,
};

const ZERO_COST: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export type SensenovaModel = Model<GatewayApi>;

export function entryToModel(entry: CatalogEntry, baseUrl: string): SensenovaModel {
  const model: Model<"openai-completions"> = {
    id: entry.id,
    name: entry.name,
    api: "openai-completions",
    provider: PROVIDER_ID,
    baseUrl,
    reasoning: true,
    thinkingLevelMap: entry.thinking.levels,
    input: entry.input,
    cost: { ...ZERO_COST },
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    compat: { ...CHAT_COMPAT, ...entry.compat },
  };
  return model;
}

export function buildModels(baseUrl: string): SensenovaModel[] {
  return CATALOG.map((entry) => entryToModel(entry, baseUrl));
}

/** Shape of one `GET /v1/models` row, used by discovery for unseen ids. */
export interface DiscoveredLimits {
  contextLength?: number;
  maxOutputLength?: number;
  input?: ("text" | "image")[];
}

export const UNKNOWN_MODEL_DEFAULTS = {
  contextWindow: 32_768,
  maxTokens: 4_096,
} as const;

/**
 * Family defaults for an id this build has never measured. They only fill the
 * window/output fields; an unseen model gets `reasoning: false` and therefore no
 * thinking map at all (an unmeasured id must not be sent a thinking parameter —
 * pitfalls T27). Zero cost, because no price exists for an unlisted id.
 *
 * A single table drives both guesses so a new family is added in one place.
 */
const FAMILY_DEFAULTS = [
  { re: /^glm-/i, contextWindow: 1_048_576, maxTokens: 131_072 },
  { re: /^deepseek-/i, contextWindow: 1_048_576, maxTokens: 393_216 },
  { re: /^kimi-/i, contextWindow: 1_048_576, maxTokens: 65_536 },
  { re: /^sensenova-/i, contextWindow: 262_144, maxTokens: 65_536 },
] as const;

function guessFamily(id: string): (typeof FAMILY_DEFAULTS)[number] | undefined {
  return FAMILY_DEFAULTS.find((family) => family.re.test(id));
}

export function guessContext(id: string, discovered?: DiscoveredLimits): number {
  if (discovered?.contextLength && discovered.contextLength > 0) return discovered.contextLength;
  return guessFamily(id)?.contextWindow ?? UNKNOWN_MODEL_DEFAULTS.contextWindow;
}

export function guessMaxTokens(id: string, discovered?: DiscoveredLimits): number {
  if (discovered?.maxOutputLength && discovered.maxOutputLength > 0) {
    return discovered.maxOutputLength;
  }
  return guessFamily(id)?.maxTokens ?? UNKNOWN_MODEL_DEFAULTS.maxTokens;
}

export function unknownModelToModel(
  id: string,
  baseUrl: string,
  discovered: DiscoveredLimits = {},
): SensenovaModel {
  const model: Model<"openai-completions"> = {
    id,
    name: id,
    api: "openai-completions",
    provider: PROVIDER_ID,
    baseUrl,
    // Unmeasured reasoning: off, with no map. A later catalog entry promotes the
    // id to its real levels.
    reasoning: false,
    input: discovered.input?.length ? discovered.input : ["text"],
    cost: { ...ZERO_COST },
    contextWindow: guessContext(id, discovered),
    maxTokens: guessMaxTokens(id, discovered),
    compat: { ...CHAT_COMPAT },
  };
  return model;
}
