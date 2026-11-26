/**
 * Curated SenseNova catalog (token.sensenova.cn).
 *
 * Provenance — every number below comes from a dated measurement recorded in
 * research/providers/sensenova/report.md and raw/probe-results.json. Nothing is
 * guessed from memory; where the vendor listing and a live probe disagreed, the
 * probe won and both are recorded here.
 *
 *   ids / modalities      GET /v1/models with a real key, 2026-11-26 (byte-identical
 *                         across all 18 working keys). Six ids; `deepseek-v4-flash`
 *                         disappeared since the 2026-11-21 listing, and
 *                         `deepseek-flash` / `kimi-k3` are now text-only (the
 *                         2026-11-15 modality drift reproduced live).
 *   contextWindow         the same listing's `context_length`. NOT verified by an
 *                         oversized-prompt rejection (deliberately not run: an
 *                         accepted overshoot would be billed in full). Treated as
 *                         a vendor-stated hypothesis, marked in README.
 *   maxTokens             free cap-oracle: POST /v1/chat/completions with
 *                         max_tokens=99999999, tiny body, 2026-11-26; the 400
 *                         names the enforced range. The listing's
 *                         `max_output_length` UNDERSTATES flash / deepseek-flash /
 *                         kimi-k3 by 2x / 6x / 16x and is not used.
 *   reasoning levels      free invalid-enum probe: an illegal reasoning_effort is
 *                         rejected with the legal set, 2026-11-26.
 *   pricing               the listing carries no price fields; the Token Plan is a
 *                         public beta billed in credits (积分) with no published
 *                         exchange rate. Zeros + priceNote by design; never feed
 *                         credits into ModelCost (a plausible dollar figure with
 *                         nothing failing is the C25 trap).
 *
 * Deliberately NOT here (see EXCLUDED_MODELS for the per-id reason):
 *   sensenova-u1.5-lite — image-output model, not a chat model;
 *   deepseek-v4-flash / glm-5.2 / sensenova-6.7-flash-lite / sensenova-u1-fast /
 *   deepseek-v4-pro / deepseek-v4.1-flash — retired or absent from the live list.
 */

import type { OpenAICompletionsCompat, ThinkingLevelMap } from "@earendil-works/pi-ai";

/** SenseNova is served through pi's OpenAI chat-completions adapter. */
export type GatewayApi = "openai-completions";

export interface ThinkingControl {
  kind: "effort";
  levels: ThinkingLevelMap;
}

export interface CatalogEntry {
  /** Exact gateway id — case-sensitive (an unknown id answers 404 "model is not found"). */
  id: string;
  name: string;
  /**
   * Total prompt+output window. Vendor-stated (`context_length`, 2026-11-26),
   * unverified by an overflow probe; see README "Not verified".
   */
  contextWindow: number;
  /** Measured chat output ceiling from the free cap-oracle (2026-11-26). */
  maxTokens: number;
  input: ("text" | "image")[];
  thinking: ThinkingControl;
  /** Per-id compat overrides layered over the shared CHAT_COMPAT table. */
  compat?: Partial<OpenAICompletionsCompat>;
  /** Human-readable pricing caveat; pi's Model has no notes field. */
  priceNote: string;
}

/**
 * The four text-chat models that accept the full measured vocabulary
 * (`none, minimal, low, medium, high, xhigh, max`; deepseek-flash additionally
 * accepts `ultra`, which pi cannot express). `off` maps to the literal `none`:
 * pi sends `reasoning_effort:"none"` for it, which the gateway enumerates as
 * legal. Behavioural proof that `none` disables reasoning was only measured on
 * glm-5.3's neighbours' enum, not per model — see README.
 */
export const FULL_EFFORT: ThinkingLevelMap = {
  off: "none",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

/**
 * glm-5.3 is a forced thinker: the measured legal set is exactly
 * `low, high, max`, so `none`/`minimal`/`medium`/`xhigh` are rejected with 400.
 * Mapping `off` to `null` hides the off switch from pi's picker; a request for
 * `off` then clamps up to `low` (pi scans upward first). This is deliberate:
 * the alternative, sending `none`, is a guaranteed 400.
 */
export const GLM_FORCED_EFFORT: ThinkingLevelMap = {
  off: null,
  minimal: null,
  low: "low",
  medium: null,
  high: "high",
  xhigh: null,
  max: "max",
};

export const PRICE_NOTE =
  "public-beta Token Plan, billed in credits (积分); no USD price is published — cost shows $0 by design";

export const CATALOG: readonly CatalogEntry[] = [
  {
    id: "sensenova-6.8-flash-lite",
    name: "SenseNova 6.8 Flash Lite",
    // listing context_length 262144 (unverified); cap-oracle chat [1, 65536]
    contextWindow: 262_144,
    maxTokens: 65_536,
    input: ["text", "image"],
    thinking: { kind: "effort", levels: FULL_EFFORT },
    priceNote: PRICE_NOTE,
  },
  {
    id: "sensenova-6.8-flash",
    name: "SenseNova 6.8 Flash",
    // listing context_length 262144 (unverified); cap-oracle chat [1, 131072]
    // while the listing claims max_output_length 65536 — trust the probe.
    contextWindow: 262_144,
    maxTokens: 131_072,
    input: ["text", "image"],
    thinking: { kind: "effort", levels: FULL_EFFORT },
    priceNote: PRICE_NOTE,
  },
  {
    id: "deepseek-flash",
    name: "DeepSeek Flash",
    // listing context_length 1048576 (unverified); cap-oracle chat [1, 393216].
    // Live 2026-11-26: text-only (the docs' image input is stale).
    contextWindow: 1_048_576,
    maxTokens: 393_216,
    input: ["text"],
    thinking: { kind: "effort", levels: FULL_EFFORT },
    // officdocs: DeepSeek models require the reverse `reasoning_content` field
    // on assistant history when tools are used (hu3rror ADR 0001 pins the same).
    // Not behaviourally measured on this gateway; sending an extra field is the
    // low-risk side because an arbitrary unknown field was accepted with 200.
    compat: { requiresReasoningContentOnAssistantMessages: true },
    priceNote: PRICE_NOTE,
  },
  {
    id: "kimi-k3",
    name: "Kimi K3",
    // listing context_length 1048576 (unverified); cap-oracle chat [1, 1048576].
    // Docs claim a max_completion_tokens field for this id; the probe hit a 429
    // before validation, so max_tokens is used (its range IS measured).
    contextWindow: 1_048_576,
    maxTokens: 1_048_576,
    input: ["text"],
    thinking: { kind: "effort", levels: FULL_EFFORT },
    priceNote: PRICE_NOTE,
  },
  {
    id: "glm-5.3",
    name: "GLM-5.3",
    // listing context_length 1048576 (unverified); cap-oracle chat [1, 131072].
    // Forced thinker: measured legal efforts are low/high/max only.
    contextWindow: 1_048_576,
    maxTokens: 131_072,
    input: ["text"],
    thinking: { kind: "effort", levels: GLM_FORCED_EFFORT },
    priceNote: PRICE_NOTE,
  },
];

export const CATALOG_BY_ID: ReadonlyMap<string, CatalogEntry> = new Map(
  CATALOG.map((entry) => [entry.id, entry]),
);

/**
 * Ids deliberately kept out of the picker. The discovery overlay treats
 * "known" as registered ∪ excluded, so a refresh can never re-add one of these
 * under a spelling change.
 */
export const EXCLUDED_MODELS: Readonly<Record<string, string>> = {
  "sensenova-u1.5-lite":
    "image-output model (output_modalities=[image]); /v1/chat/completions answers 404 model is not found, 2026-11-26 — served by /v1/images/* only, which this plugin does not register",
  "deepseek-v4-flash":
    "present in the 2026-11-21 third-party catalog, absent from GET /v1/models on 2026-11-26",
  "glm-5.2":
    "retired between 2026-11-17 and 2026-11-20; direct request answered 'matched user group has no available model instance'",
  "sensenova-6.7-flash-lite": "retired; absent from the live listing 2026-11-26",
  "sensenova-u1-fast": "retired; absent from the live listing 2026-11-26",
  "deepseek-v4-pro": "absent from the live listing 2026-11-26",
  "deepseek-v4.1-flash": "absent from the live listing 2026-11-26",
};

/** Discovery-side filter for non-chat families the listing may start carrying. */
export const EXCLUDED_ID_RE =
  /(embed|rerank|bge|vector|whisper|stt|tts|asr|speech|audio|image|video|vision|ocr|translate|transliter|diariz|doc)/i;
