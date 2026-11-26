/**
 * Wire-format tests.
 *
 * These drive pi's real `openai-completions` adapter — the same
 * `openAICompletionsApi()` `index.ts` registers — and capture the request body
 * through `onPayload`, applying the same `fixSensenovaPayload` transform the
 * extension's `before_provider_request` hook applies. Nothing touches the
 * network: `fetch` is replaced with a stub that records the URL and throws.
 *
 * This is the test that matters most, because every compat flag in `models.ts`
 * exists to change these bytes and a wrong guess fails only at runtime against a
 * paid API.
 */

import assert from "node:assert/strict";
import test, { describe, afterEach } from "node:test";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type {
  AssistantMessage,
  Context,
  Model,
  ThinkingLevel,
  Tool,
  ToolResultMessage,
  TranscriptContext,
  Usage,
} from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { CATALOG_BY_ID } from "../catalog.ts";
import { fixSensenovaPayload } from "../errors.ts";
import { DEFAULT_BASE_URL, entryToModel } from "../models.ts";

const api = openAICompletionsApi();

const weatherTool: Tool = {
  name: "get_weather",
  description: "Look up the weather for a city.",
  parameters: Type.Object({ city: Type.String({ description: "City name" }) }),
};

function model(id: string): Model<"openai-completions"> {
  const entry = CATALOG_BY_ID.get(id);
  assert.ok(entry, `${id} missing from catalog`);
  return entryToModel(entry, DEFAULT_BASE_URL) as Model<"openai-completions">;
}

function context(overrides: Partial<Context> = {}): TranscriptContext {
  return normalizeContext({
    systemPrompt: "You are pi, a coding agent.",
    messages: [{ role: "user", content: "Say hi.", timestamp: Date.now() }],
    ...overrides,
  });
}

let requestedUrl: string | undefined;

afterEach(() => {
  requestedUrl = undefined;
});

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * A transcript shaped like a real agent turn that ends in a tool result:
 * system + user + assistant(toolCall) + toolResult(text) + user. This is the
 * only way to see the bytes pi sends for a *tool* message.
 */
function toolTranscript(toolResultText: string, tools: Tool[]): TranscriptContext {
  const assistant: AssistantMessage = {
    role: "assistant",
    content: [{ type: "toolCall", id: "call_1", name: "get_weather", arguments: { city: "Paris" } }],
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
    toolName: "get_weather",
    content: [{ type: "text", text: toolResultText }],
    isError: false,
    timestamp: Date.now(),
  };
  return normalizeContext({
    systemPrompt: "You are pi, a coding agent.",
    tools,
    messages: [
      { role: "user", content: "Weather in Paris?", timestamp: Date.now() },
      assistant,
      toolResult,
      { role: "user", content: "Continue.", timestamp: Date.now() },
    ],
  });
}

/**
 * Run a stream to its (expected) failure and return the body it would have sent,
 * after the same transform pi applies at `before_provider_request`. The body is
 * JSON round-tripped on purpose: pi assigns several fields the literal value
 * `undefined`, so a `key in body` check would lie about the wire bytes.
 */
async function capture(
  target: Model<"openai-completions">,
  options: {
    reasoning?: ThinkingLevel;
    maxTokens?: number;
    tools?: Tool[];
    userContent?: unknown;
    toolResultText?: string;
    applyFixes?: boolean;
  } = {},
): Promise<Record<string, any>> {
  let payload: Record<string, any> | undefined;
  const blocked = new Error("network blocked by test");

  const transcript =
    options.toolResultText !== undefined
      ? toolTranscript(options.toolResultText, options.tools ?? [weatherTool])
      : options.userContent !== undefined
        ? normalizeContext({
            systemPrompt: "You are pi, a coding agent.",
            messages: [{ role: "user", content: options.userContent as any, timestamp: Date.now() }],
            tools: options.tools,
          })
        : context({ tools: options.tools });

  const stream = api.streamSimple(target, transcript, {
    apiKey: "sk_test",
    reasoning: options.reasoning,
    maxTokens: options.maxTokens ?? 2048,
    onPayload: (body) => {
      const fixed =
        options.applyFixes === false ? undefined : fixSensenovaPayload(body as Record<string, any>);
      payload = (fixed ?? body) as Record<string, any>;
      return fixed;
    },
    fetch: ((url: any) => {
      requestedUrl = String(url);
      throw blocked;
    }) as unknown as typeof fetch,
  });

  for await (const event of stream) {
    if (event.type === "error" || event.type === "done") break;
  }

  assert.ok(payload, "adapter never built a request payload");
  return JSON.parse(JSON.stringify(payload));
}

describe("request shape common to every SenseNova model", () => {
  test("posts to the /v1 chat completions endpoint", async () => {
    await capture(model("glm-5.3"));
    assert.equal(requestedUrl, "https://token.sensenova.cn/v1/chat/completions");
  });

  test("uses max_tokens, not max_completion_tokens", async () => {
    const body = await capture(model("kimi-k3"), { maxTokens: 4096 });
    assert.equal(body.max_tokens, 4096);
    assert.equal("max_completion_tokens" in body, false);
  });

  test("never sends fields the gateway does not document", async () => {
    const body = await capture(model("glm-5.3"), { tools: [weatherTool] });
    for (const field of ["store", "prompt_cache_retention", "prompt_cache_key", "priority"]) {
      assert.equal(field in body, false, `${field} should not be sent`);
    }
  });

  test("asks for streaming usage so token accounting works", async () => {
    const body = await capture(model("glm-5.3"));
    assert.equal(body.stream, true);
    assert.deepEqual(body.stream_options, { include_usage: true });
  });

  test("uses the system role, not developer", async () => {
    const body = await capture(model("glm-5.3"));
    assert.equal(body.messages[0].role, "system");
    assert.equal(body.messages[0].content, "You are pi, a coding agent.");
    assert.equal(body.messages.some((m: any) => m.role === "developer"), false);
  });

  test("sends plain function tools without the strict flag", async () => {
    const body = await capture(model("glm-5.3"), { tools: [weatherTool] });
    assert.equal(body.tools.length, 1);
    const fn = body.tools[0].function;
    assert.equal(fn.name, "get_weather");
    assert.deepEqual(fn.parameters.properties.city, { type: "string", description: "City name" });
    assert.equal("strict" in fn, false, "strict JSON-schema tools are not documented");
  });
});

describe("user content flattening (pi sends a parts array)", () => {
  test("a text-only parts array becomes a plain string", async () => {
    const body = await capture(model("glm-5.3"), {
      userContent: [{ type: "text", text: "Say hi." }],
    });
    const user = body.messages.find((m: any) => m.role === "user");
    assert.equal(user.content, "Say hi.");
  });

  test("multiple text parts are concatenated", async () => {
    const body = await capture(model("glm-5.3"), {
      userContent: [
        { type: "text", text: "Hello " },
        { type: "text", text: "world" },
      ],
    });
    const user = body.messages.find((m: any) => m.role === "user");
    assert.equal(user.content, "Hello world");
  });

  test("an image-bearing array is left for the multimodal-capable model", async () => {
    const body = await capture(model("sensenova-6.8-flash"), {
      userContent: [
        { type: "text", text: "look" },
        { type: "image", mimeType: "image/png", data: "aGVsbG8=" },
      ],
    });
    const user = body.messages.find((m: any) => m.role === "user");
    assert.ok(Array.isArray(user.content), "mixed arrays must survive the flatten pass");
  });
});

describe("assistant tool turns", () => {
  test("replay carries tool_calls and a non-null assistant content", async () => {
    const body = await capture(model("glm-5.3"), {
      toolResultText: "Paris: sunny",
      tools: [weatherTool],
    });
    const assistant = body.messages.find((m: any) => m.role === "assistant");
    assert.ok(assistant, "the adapter sent no assistant message");
    assert.equal(assistant.content === null, false, "pi pins requiresNonNullAssistantContent");
    assert.equal(assistant.tool_calls.length, 1);
    assert.equal(assistant.tool_calls[0].id, "call_1");
    const tool = body.messages.find((m: any) => m.role === "tool");
    assert.equal(tool.tool_call_id, "call_1");
    assert.equal(tool.content, "Paris: sunny");
  });

  test("deepseek-flash carries the documented reverse reasoning_content", async () => {
    const body = await capture(model("deepseek-flash"), {
      toolResultText: "Paris: sunny",
      tools: [weatherTool],
    });
    const assistant = body.messages.find((m: any) => m.role === "assistant");
    assert.equal(assistant.reasoning_content, "");
    // Other models do not get the extra field.
    const other = await capture(model("kimi-k3"), {
      toolResultText: "Paris: sunny",
      tools: [weatherTool],
    });
    const otherAssistant = other.messages.find((m: any) => m.role === "assistant");
    assert.equal("reasoning_content" in otherAssistant, false);
  });
});

describe("reasoning_effort across the whole catalog", () => {
  const FULL_LEVELS: ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];
  const GLM_LEVELS: ThinkingLevel[] = ["low", "high", "max"];

  test("full-vocabulary models send exactly the mapped token", async () => {
    for (const id of ["sensenova-6.8-flash-lite", "sensenova-6.8-flash", "deepseek-flash", "kimi-k3"]) {
      for (const level of FULL_LEVELS) {
        const body = await capture(model(id), { reasoning: level });
        assert.equal(body.reasoning_effort, level, `${id} at ${level}`);
      }
    }
  });

  test("off maps to the literal none on full-vocabulary models", async () => {
    for (const id of ["sensenova-6.8-flash-lite", "sensenova-6.8-flash", "deepseek-flash", "kimi-k3"]) {
      const body = await capture(model(id));
      assert.equal(body.reasoning_effort, "none", `${id} off`);
    }
  });

  test("glm-5.3 is a forced thinker: legal levels map, off is absent", async () => {
    for (const level of GLM_LEVELS) {
      const body = await capture(model("glm-5.3"), { reasoning: level });
      assert.equal(body.reasoning_effort, level, `glm-5.3 at ${level}`);
    }
    const body = await capture(model("glm-5.3"));
    assert.equal(body.reasoning_effort, undefined, "glm-5.3 must not be sent none/minimal");
    assert.equal("reasoning_effort" in body, false);
  });

  test("a programmatic off request clamps up to low on glm-5.3, never to none", async () => {
    const body = await capture(model("glm-5.3"), { reasoning: "off" as ThinkingLevel });
    assert.equal(body.reasoning_effort, "low");
  });
});
