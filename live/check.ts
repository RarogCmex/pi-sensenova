/**
 * Live checks against the real SenseNova gateway — the items the offline suite
 * cannot cover (README § "What is verified live, and how"). Not part of
 * `npm test`: run explicitly with `npm run live`.
 *
 * Cost discipline (the whole point). Every check is in one of three classes,
 * named here so the ledger can prove it:
 *
 *   1. free by construction — a pre-inference rejection (auth 401, cap-oracle
 *      400, listing GET). No inference happens; nothing is billed.
 *   2. free by price table — an accepted, generated call on a public-beta id
 *      whose pricing fields are 0. Still an inference call; bounded
 *      `max_tokens <= 8` except the tool round-trip (<= 32) and every row is
 *      itemized below. This class stops being free the day the id is repriced.
 *   3. deliberately oversized prompt — expected to be REJECTED (class 1). An
 *      acceptance is ledgered and fails the check: it would consume input
 *      credits and invalidate the "designed to reject" claim.
 *
 * Pacing is 1.2 s between calls with one retry on a 429; the measured TPM/RPM
 * wall arrives after ~40 rapid requests on this account plane. Key material is
 * never printed — only sha256[:12].
 *
 * Prints [PASS]/[FAIL] per item plus a ledger table; exit code 1 on any failure.
 * `--ledger <path>` writes the machine-readable ledger as JSON.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import {
  isContextOverflow,
  isRetryableAssistantError,
  normalizeContext,
  type AssistantMessage,
  type Context,
  type Model,
  type ThinkingLevel,
  type Tool,
  type ToolResultMessage,
  type Usage,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { CATALOG_BY_ID, EXCLUDED_MODELS } from "../catalog.ts";
import { clarifyAuthError, fixSensenovaPayload } from "../errors.ts";
import { parseListing } from "../discovery.ts";
import { DEFAULT_BASE_URL, entryToModel } from "../models.ts";

const api = openAICompletionsApi();
let failures = 0;
let skips = 0;

function report(name: string, ok: boolean, detail: string): void {
  const tag = ok ? "PASS" : "FAIL";
  if (!ok) failures++;
  console.log(`\n[${tag}] ${name}\n${detail.replace(/^/gm, "  ")}`);
}

/** Throttled before inference: an honest gap, not a plugin failure. */
function reportSkip(name: string, detail: string): void {
  skips++;
  console.log(`\n[SKIP] ${name}\n${detail.replace(/^/gm, "  ")}`);
}

function info(name: string, detail: string): void {
  console.log(`\n[INFO] ${name}\n${detail.replace(/^/gm, "  ")}`);
}

// --- key ---------------------------------------------------------------------

function loadKey(): string {
  const env = process.env.SENSENOVA_API_KEY?.trim();
  if (env) return env;
  try {
    const auth = JSON.parse(readFileSync(join(getAgentDir(), "auth.json"), "utf8")) as Record<
      string,
      { type?: string; key?: string }
    >;
    const stored = auth["sensenova"]?.key?.trim();
    if (stored) return stored;
  } catch {
    /* no stored credential */
  }
  // Dev convenience only: the plugin itself never reads secret.env.
  try {
    const text = readFileSync(join(process.cwd(), "secret.env"), "utf8");
    const match = text.match(/^\s*KEY\d*=(sk-\S+)/m);
    if (match) return match[1];
  } catch {
    /* no secret.env */
  }
  throw new Error("no key: set SENSENOVA_API_KEY, run /login sensenova, or add KEY1=sk-... to secret.env");
}

const KEY = loadKey();
const KEY_SHA12 = createHash("sha256").update(KEY).digest("hex").slice(0, 12);

// --- ledger ------------------------------------------------------------------

interface LedgerRow {
  id: string;
  model: string;
  surface: string;
  status: number;
  promptTokens: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
  costUsd: number;
  keySha12: string;
  class: "free-rejection" | "free-tier-generation" | "oversized-probe";
  note: string;
}

const ledger: LedgerRow[] = [];

function addRow(row: Omit<LedgerRow, "costUsd" | "keySha12">): void {
  ledger.push({ ...row, costUsd: 0, keySha12: KEY_SHA12 });
}

// --- pacing / retry -----------------------------------------------------------

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function paced<T>(fn: () => Promise<T>): Promise<T> {
  await sleep(1_200);
  try {
    return await fn();
  } catch (error) {
    const message = String(error);
    if (/429|rate.?limit|tpm|rpm/i.test(message)) {
      console.log("  …429, backing off 8 s");
      await sleep(8_000);
      return fn();
    }
    throw error;
  }
}

// --- adapter runner ----------------------------------------------------------

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function model(id: string): Model<"openai-completions"> {
  const entry = CATALOG_BY_ID.get(id);
  if (!entry) throw new Error(`${id} not in catalog`);
  return entryToModel(entry, DEFAULT_BASE_URL) as Model<"openai-completions">;
}

interface LiveResult {
  status: number;
  raw: string;
  text: string;
  reasoning: string;
  toolCalls: number;
  errorMessage: string | undefined;
  stopReason: string | undefined;
  usage: Usage;
  sent: Record<string, any>;
}

function toolTranscript(toolResultText: string, toolName: string): Context["messages"] {
  const assistant: AssistantMessage = {
    role: "assistant",
    content: [{ type: "toolCall", id: "call_1", name: toolName, arguments: { city: "Paris" } }],
    api: "openai-completions",
    provider: "sensenova",
    model: "glm-5.3",
    usage: ZERO_USAGE,
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
  const toolResult: ToolResultMessage = {
    role: "toolResult",
    toolCallId: "call_1",
    toolName,
    content: [{ type: "text", text: toolResultText }],
    isError: false,
    timestamp: Date.now(),
  };
  return [
    { role: "user", content: "Weather in Paris?", timestamp: Date.now() },
    assistant,
    toolResult,
    { role: "user", content: "Continue.", timestamp: Date.now() },
  ];
}

async function run(
  target: Model<"openai-completions">,
  options: {
    prompt: string;
    reasoning?: ThinkingLevel;
    maxTokens?: number;
    tools?: Tool[];
    apiKey?: string;
    userContent?: unknown;
    toolResultText?: string;
    applyFixes?: boolean;
  },
): Promise<LiveResult> {
  const ctx = normalizeContext({
    systemPrompt: "You are concise. Answer briefly.",
    messages:
      options.toolResultText !== undefined
        ? toolTranscript(options.toolResultText, options.tools?.[0]?.name ?? "get_weather")
        : [
            {
              role: "user",
              content: (options.userContent ?? options.prompt) as any,
              timestamp: Date.now(),
            },
          ],
    tools: options.tools,
  });

  let status = 0;
  let raw = "";
  let text = "";
  let reasoning = "";
  let toolCalls = 0;
  let errorMessage: string | undefined;
  let stopReason: string | undefined;
  let final: AssistantMessage | undefined;
  let sent: Record<string, any> = {};

  const tee: typeof fetch = (async (input: any, init: any) => {
    const res = await fetch(input, init);
    status = res.status;
    void res.clone().text().then((value) => { raw = value; }).catch(() => {});
    return res;
  }) as typeof fetch;

  const stream = api.streamSimple(target, ctx, {
    apiKey: options.apiKey ?? KEY,
    reasoning: options.reasoning,
    maxTokens: options.maxTokens ?? 16,
    onPayload: (body) => {
      const fixed =
        options.applyFixes === false ? undefined : fixSensenovaPayload(body as Record<string, any>);
      sent = (fixed ?? body) as Record<string, any>;
      return fixed;
    },
    fetch: tee,
  });

  for await (const event of stream) {
    if (event.type === "done") { final = event.message; stopReason = `done:${event.reason}`; }
    if (event.type === "error") { errorMessage = event.error.errorMessage; final = event.error; stopReason = `error:${event.reason}`; }
    if (event.type === "text_delta") text += event.delta;
    if (event.type === "thinking_delta") reasoning += event.delta;
    if (event.type === "toolcall_end") toolCalls++;
  }

  await sleep(300);
  return {
    status,
    raw,
    text,
    reasoning,
    toolCalls,
    errorMessage,
    stopReason,
    usage: final?.usage ?? ZERO_USAGE,
    sent,
  };
}

/** One raw chat call used by the shape/cap/overflow probes. */
async function rawChat(body: Record<string, unknown>): Promise<{ status: number; text: string }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await paced(async () => {
      const response = await fetch(`${DEFAULT_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
        body: JSON.stringify({ model: "glm-5.3", messages: [{ role: "user", content: "ping" }], ...body }),
      });
      return { status: response.status, text: await response.text() };
    });
    if (result.status !== 429) return result;
    console.log("  …429 on a raw probe, backing off 10 s");
    await sleep(10_000);
  }
  return { status: 429, text: "rate limited after retry" };
}

// --- checks ------------------------------------------------------------------

async function checkListing(): Promise<void> {
  const response = await paced(async () =>
    fetch(`${DEFAULT_BASE_URL}/models`, { headers: { authorization: `Bearer ${KEY}` } })
  );
  const body = await response.text();
  if (response.status !== 200) {
    addRow({ id: "listing", model: "-", surface: "GET /v1/models", status: response.status, promptTokens: null, completionTokens: null, reasoningTokens: null, class: "free-rejection", note: body.slice(0, 160) });
    report("A: GET /v1/models (free)", false, `status ${response.status}: ${body.slice(0, 200)}`);
    return;
  }
  const rows = parseListing(JSON.parse(body));
  const listed = new Set(rows.map((row) => row.id));
  const catalogIds = [...CATALOG_BY_ID.keys()];
  const stale = catalogIds.filter((id) => !listed.has(id));
  const overlay = rows
    .filter((row) => !CATALOG_BY_ID.has(row.id) && !(row.id in EXCLUDED_MODELS))
    .map((row) => row.id);
  addRow({ id: "listing", model: "-", surface: "GET /v1/models", status: 200, promptTokens: null, completionTokens: null, reasoningTokens: null, class: "free-rejection", note: `${rows.length} ids` });
  report(
    "A: GET /v1/models vs catalog (free)",
    stale.length === 0,
    [
      `${rows.length} ids listed: ${[...listed].join(", ")}`,
      `catalog ids no longer served (stale): ${stale.join(", ") || "none"}`,
      `gateway ids not in catalog (overlay candidates): ${overlay.join(", ") || "none"}`,
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  console.log(`SenseNova live checks — base ${DEFAULT_BASE_URL}, key sha256:${KEY_SHA12}`);
  await checkListing();

  // B: thinking off — a full-vocabulary model, since glm-5.3 is a forced
  // thinker (its off level is hidden and it keeps reasoning).
  {
    const r = await run(model("deepseek-flash"), {
      prompt: "Say ok and nothing else.",
      maxTokens: 8,
    });
    const u = r.usage;
    addRow({ id: "gen-off-deepseek-flash", model: "deepseek-flash", surface: "/v1/chat/completions", status: r.status, promptTokens: u.input, completionTokens: u.output, reasoningTokens: u.reasoning ?? null, class: r.status === 200 ? "free-tier-generation" : "free-rejection", note: `effort=${JSON.stringify(r.sent.reasoning_effort)}` });
    const detail = [
      `sent: max_tokens=${r.sent.max_tokens} reasoning_effort=${JSON.stringify(r.sent.reasoning_effort)} stream_options=${JSON.stringify(r.sent.stream_options)}`,
      `usage: input=${u.input} output=${u.output} reasoning=${u.reasoning ?? "n/a"}; finish: ${r.stopReason}`,
      `answer: ${JSON.stringify(r.text.slice(0, 40))}; usage in SSE: ${/"usage"\s*:/.test(r.raw)}`,
      `raw: ${(r.errorMessage ?? "").slice(0, 160)}`,
    ].join("\n");
    if (r.status === 429) reportSkip("B: thinking off — rate limited before inference", detail);
    else {
      report(
        "B: thinking off (reasoning_effort=none) — streaming turn + usage (free-tier id)",
        r.status === 200 && !r.errorMessage && u.input > 0 && u.output > 0 && r.sent.reasoning_effort === "none",
        detail,
      );
    }
  }

  // C: thinking low — reasoning must actually be produced.
  {
    const r = await run(model("glm-5.3"), {
      prompt: "What is 17*23? Answer with the number only.",
      reasoning: "low" as ThinkingLevel,
      maxTokens: 8,
    });
    const u = r.usage;
    addRow({ id: "gen-low-glm53", model: "glm-5.3", surface: "/v1/chat/completions", status: r.status, promptTokens: u.input, completionTokens: u.output, reasoningTokens: u.reasoning ?? null, class: r.status === 200 ? "free-tier-generation" : "free-rejection", note: `effort=${r.sent.reasoning_effort}` });
    const detail = [
      `sent reasoning_effort=${r.sent.reasoning_effort}`,
      `reasoning chars=${r.reasoning.length}; usage reasoning=${u.reasoning ?? "n/a"}; output=${u.output}`,
      `answer: ${JSON.stringify(r.text.slice(0, 40))}; finish: ${r.stopReason}`,
      `raw: ${(r.errorMessage ?? "").slice(0, 160)}`,
    ].join("\n");
    if (r.status === 429) reportSkip("C: thinking low — rate limited before inference", detail);
    else {
      report(
        "C: thinking low — reasoning readout (free-tier id)",
        r.status === 200 && !r.errorMessage && (r.reasoning.length > 0 || (u.reasoning ?? 0) > 0 || /reasoning_content/.test(r.raw)),
        detail,
      );
    }
  }

  // D: tool round-trip (free-tier id; slightly larger ceiling for the call args).
  {
    const weatherTool: Tool = {
      name: "get_weather",
      description: "Look up the weather for a city.",
      parameters: Type.Object({ city: Type.String({ description: "City" }) }),
    };
    const r = await run(model("glm-5.3"), {
      prompt: "What is the weather in Paris? Use the tool.",
      maxTokens: 32,
      tools: [weatherTool],
    });
    const u = r.usage;
    addRow({ id: "tool-glm53", model: "glm-5.3", surface: "/v1/chat/completions", status: r.status, promptTokens: u.input, completionTokens: u.output, reasoningTokens: u.reasoning ?? null, class: r.status === 200 ? "free-tier-generation" : "free-rejection", note: `toolcalls=${r.toolCalls}` });
    const detail = [
      `toolcall_end events: ${r.toolCalls}; finish: ${r.stopReason}`,
      `sent tools: ${Array.isArray(r.sent.tools) ? r.sent.tools.length : 0}`,
      `answer: ${JSON.stringify(r.text.slice(0, 60))}`,
      `raw: ${(r.errorMessage ?? "").slice(0, 160)}`,
    ].join("\n");
    if (r.status === 429) reportSkip("D: tool round-trip — rate limited before inference", detail);
    else {
      report(
        "D: function tool round-trip (free-tier id)",
        r.status === 200 && !r.errorMessage && r.toolCalls >= 1 && r.stopReason?.startsWith("done:") === true,
        detail,
      );
    }
  }

  // E: request shapes pi produces, with the hook applied (free-tier ids).
  {
    const flat = await run(model("glm-5.3"), {
      prompt: "ignored",
      userContent: [{ type: "text", text: "Reply with exactly: ok" }],
      maxTokens: 8,
    });
    addRow({ id: "shape-parts-array", model: "glm-5.3", surface: "/v1/chat/completions", status: flat.status, promptTokens: flat.usage.input, completionTokens: flat.usage.output, reasoningTokens: flat.usage.reasoning ?? null, class: flat.status === 200 ? "free-tier-generation" : "free-rejection", note: `user.content=${typeof (flat.sent.messages ?? []).find((m: any) => m?.role === "user")?.content}` });
    const userMsg = (flat.sent.messages ?? []).find((m: any) => m?.role === "user");
    const detail = [`wire user.content type: ${Array.isArray(userMsg?.content) ? "array (BUG)" : typeof userMsg?.content}`, `answer: ${JSON.stringify(flat.text.slice(0, 40))}`, `raw: ${(flat.errorMessage ?? "").slice(0, 160)}`].join("\n");
    if (flat.status === 429) reportSkip("E1: user parts array — rate limited before inference", detail);
    else {
      report(
        "E1: user parts array flattened then accepted (free-tier id)",
        flat.status === 200 && !flat.errorMessage && typeof userMsg?.content === "string",
        detail,
      );
    }
  }
  {
    // Two consecutive system messages, unmerged vs the plugin's merged form.
    const twoSystem = await rawChat({
      model: "deepseek-flash",
      messages: [
        { role: "system", content: "You are concise." },
        { role: "system", content: "Answer with one word." },
        { role: "user", content: "Say ok." },
      ],
      max_tokens: 8,
      reasoning_effort: "none",
    });
    addRow({ id: "shape-two-system-raw", model: "deepseek-flash", surface: "/v1/chat/completions", status: twoSystem.status, promptTokens: null, completionTokens: null, reasoningTokens: null, class: twoSystem.status === 200 ? "free-tier-generation" : "free-rejection", note: `two unmerged system messages; status ${twoSystem.status}` });
    // The plugin's own path merges them before the wire.
    const merged = await rawChat({
      model: "deepseek-flash",
      messages: [
        { role: "system", content: "You are concise.\n\nAnswer with one word." },
        { role: "user", content: "Say ok." },
      ],
      max_tokens: 8,
      reasoning_effort: "none",
    });
    addRow({ id: "shape-merged-system", model: "deepseek-flash", surface: "/v1/chat/completions", status: merged.status, promptTokens: null, completionTokens: null, reasoningTokens: null, class: merged.status === 200 ? "free-tier-generation" : "free-rejection", note: `merged system message; status ${merged.status}` });
    const detail = [
      `unmerged two-system: HTTP ${twoSystem.status} ${twoSystem.text.slice(0, 120)}`,
      `merged single system: HTTP ${merged.status} ${merged.text.slice(0, 120)}`,
    ].join("\n");
    if (twoSystem.status === 429 && merged.status === 429) {
      reportSkip("E2: consecutive system messages — rate limited before either request", detail);
    } else {
      report(
        "E2: consecutive system messages — raw vs merged (free-tier id)",
        merged.status === 200 && !/error/i.test(merged.text),
        detail,
      );
    }
  }
  {
    // Assistant tool-call history with content null, then a tool result.
    const nullContentBody = {
      model: "deepseek-flash",
      messages: [
        { role: "user", content: "Weather in Paris?" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"Paris\"}" } }],
        },
        { role: "tool", tool_call_id: "call_1", content: "sunny" },
        { role: "user", content: "Thanks." },
      ],
      max_tokens: 8,
      reasoning_effort: "none",
    };
    const rawNull = await rawChat(nullContentBody);
    addRow({ id: "shape-assistant-null-raw", model: "deepseek-flash", surface: "/v1/chat/completions", status: rawNull.status, promptTokens: null, completionTokens: null, reasoningTokens: null, class: rawNull.status === 200 ? "free-tier-generation" : "free-rejection", note: `assistant.content=null raw; status ${rawNull.status}` });
    const fixedBody = fixSensenovaPayload(nullContentBody as Record<string, any>);
    const fixedMessages = (fixedBody?.messages ?? nullContentBody.messages).map((message: any) =>
      message.role === "assistant" && message.content === undefined
        ? { ...message, reasoning_content: "" }
        : message,
    );
    const fixedWithReasoning = await rawChat({
      model: "deepseek-flash",
      messages: fixedMessages,
      max_tokens: 8,
      reasoning_effort: "none",
    });
    addRow({ id: "shape-assistant-null-fixed", model: "deepseek-flash", surface: "/v1/chat/completions", status: fixedWithReasoning.status, promptTokens: null, completionTokens: null, reasoningTokens: null, class: fixedWithReasoning.status === 200 ? "free-tier-generation" : "free-rejection", note: `null dropped + reasoning_content=""; status ${fixedWithReasoning.status}` });
    const detail = [
      `raw content=null: HTTP ${rawNull.status} ${rawNull.text.slice(0, 140)}`,
      `fixed (null dropped + reasoning_content=""): HTTP ${fixedWithReasoning.status} ${fixedWithReasoning.text.slice(0, 140)}`,
    ].join("\n");
    if (rawNull.status === 429 && fixedWithReasoning.status === 429) {
      reportSkip("E3: assistant null-content history — rate limited before either request", detail);
    } else {
      report(
        "E3: assistant null-content history, raw vs fixed (free-tier id)",
        fixedWithReasoning.status === 200 && !/error/i.test(fixedWithReasoning.text),
        detail,
      );
    }
  }

  // F: auth failure path with a garbage key (free rejection) + rewrite safety.
  {
    const r = await run(model("glm-5.3"), {
      prompt: "hi",
      maxTokens: 8,
      apiKey: "sk-invalid-key-for-the-auth-check",
    });
    const raw = r.errorMessage ?? "";
    const clarified = clarifyAuthError(raw);
    const asMsg = (message: string) => ({ role: "assistant", stopReason: "error", errorMessage: message }) as any;
    addRow({ id: "auth-garbage-key", model: "glm-5.3", surface: "/v1/chat/completions", status: r.status, promptTokens: null, completionTokens: null, reasoningTokens: null, class: "free-rejection", note: raw.slice(0, 120) });
    report(
      "F: invalid key rejected and clarified (free rejection)",
      r.status === 401 && !!clarified && !isContextOverflow(asMsg(clarified)) && !isRetryableAssistantError(asMsg(clarified)),
      [`http status: ${r.status}`, `raw: ${raw.slice(0, 200)}`, `clarified: ${(clarified ?? "(none)").slice(0, 200)}`].join("\n"),
    );
  }

  // G: free cap-oracle re-verification. flash-lite's oracle is dead (it accepted
  // max_tokens=99999999), so it is deliberately not probed again.
  for (const id of ["glm-5.3", "sensenova-6.8-flash", "deepseek-flash", "kimi-k3"]) {
    const entry = CATALOG_BY_ID.get(id)!;
    const result = await rawChat({ model: id, max_tokens: 99_999_999 });
    addRow({ id: `cap-${id}`, model: id, surface: "/v1/chat/completions", status: result.status, promptTokens: null, completionTokens: null, reasoningTokens: null, class: result.status === 200 ? "free-tier-generation" : "free-rejection", note: result.text.slice(0, 160) });
    const namesRange = result.status === 400 && result.text.includes(String(entry.maxTokens));
    report(
      `G: cap oracle ${id} (free rejection)`,
      namesRange,
      [`asked max_tokens=99999999; HTTP ${result.status}`, result.text.slice(0, 220), `catalog maxTokens=${entry.maxTokens}`].join("\n"),
    );
  }

  // H: deliberately oversized prompt — expected to be REJECTED (free). Runs
  // last because an unexpected acceptance consumes input credits.
  {
    const filler = "word ".repeat(300_000); // ≈ 375k tokens, above the 262144 listing window
    const response = await paced(async () =>
      fetch(`${DEFAULT_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
        body: JSON.stringify({
          model: "sensenova-6.8-flash-lite",
          messages: [{ role: "user", content: filler }],
          max_tokens: 8,
          reasoning_effort: "none",
        }),
      })
    );
    const text = await response.text();
    const rejected = response.status >= 400;
    addRow({ id: "overflow-probe", model: "sensenova-6.8-flash-lite", surface: "/v1/chat/completions", status: response.status, promptTokens: null, completionTokens: null, reasoningTokens: null, class: rejected ? "free-rejection" : "oversized-probe", note: `~375k-token prompt; ${text.slice(0, 200)}` });
    report(
      "H: oversized prompt rejected (free) — overflow wording capture",
      rejected,
      [
        `HTTP ${response.status}`,
        `body: ${text.slice(0, 400)}`,
        rejected ? "record this wording in README/errors.ts if it differs from pi's built-in patterns." : "ACCEPTED — ledgered; context window is larger than advertised.",
      ].join("\n"),
    );
  }

  // --- ledger -----------------------------------------------------------------
  console.log("\n--- ledger (spend $0: pricing fields are 0; credits are not USD) ---");
  for (const row of ledger) {
    console.log(
      `${row.id.padEnd(26)} ${String(row.status).padEnd(4)} ${row.class.padEnd(20)} p=${row.promptTokens ?? "-"} c=${row.completionTokens ?? "-"} r=${row.reasoningTokens ?? "-"} ${row.note}`,
    );
  }
  const accepted = ledger.filter((row) => row.promptTokens !== null && row.promptTokens > 0);
  const promptTokens = accepted.reduce((sum, row) => sum + (row.promptTokens ?? 0), 0);
  const completionTokens = accepted.reduce((sum, row) => sum + (row.completionTokens ?? 0), 0);
  console.log(`accepted-generation rows: ${accepted.length}; prompt=${promptTokens} completion=${completionTokens}; derived USD=$0.000000`);

  const ledgerFlag = process.argv.indexOf("--ledger");
  if (ledgerFlag !== -1 && process.argv[ledgerFlag + 1]) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(
      process.argv[ledgerFlag + 1],
      JSON.stringify({ provider: "sensenova", base: DEFAULT_BASE_URL, keySha12: KEY_SHA12, spendUsd: 0, rows: ledger }, null, 2),
    );
    console.log(`ledger written to ${process.argv[ledgerFlag + 1]}`);
  }

  if (failures > 0) {
    console.log(`\n${failures} check(s) FAILED, ${skips} skipped (rate limited)`);
    process.exitCode = 1;
  } else {
    console.log(`\nall live checks passed (${skips} skipped: rate limited)`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
