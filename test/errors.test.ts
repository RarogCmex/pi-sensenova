import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import {
  clarifyAuthError,
  dropNullAssistantContent,
  fixSensenovaPayload,
  flattenMessageContent,
  flattenTextParts,
  mergeSystemRuns,
  shouldClarifyAuth,
} from "../errors.ts";

/**
 * The exact flattened strings pi composes from the recorded 401 bodies
 * (raw/live_raw.jsonl, 2026-11-26): pi-ai formats a non-OK response as
 * `<status>: <body>` when the SDK could not fold the body into `error.message`.
 */
const AUTH_FORBIDDEN_RAW = '401: {"error": {"code": 16,"message": "Forbidden"}}';
const AUTH_MISSING_RAW = '401: {"error": {"code": 16,"message": "Authorization Not Found"}}';
const RATE_LIMIT_RAW =
  '429: {"error":{"message":"inference exceeds tpm/rpm limit","type":"rate_limit_error","code":"RateLimitExceeded.EndpointTPMExceeded"}}';
const MODEL_NOT_FOUND_RAW =
  '404: {"error":{"message":"model is not found","type":"not_found_error","code":"5"}}';

function assistant(errorMessage: string) {
  return {
    role: "assistant" as const,
    stopReason: "error" as const,
    provider: "sensenova",
    errorMessage,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    content: [],
    timestamp: 0,
  } as any;
}

describe("auth clarification", () => {
  test("turns both recorded 401 bodies into an actionable sentence", () => {
    for (const raw of [AUTH_FORBIDDEN_RAW, AUTH_MISSING_RAW]) {
      const clarified = clarifyAuthError(raw)!;
      assert.ok(clarified.includes("401"));
      assert.ok(clarified.includes("https://www.sensenova.ai/token-plan"));
      assert.ok(clarified.includes("/login sensenova"));
      assert.ok(clarified.includes("SENSENOVA_API_KEY"));
      assert.ok(clarified.includes(raw), "the original text must be preserved");
    }
  });

  test("is neither retryable nor an overflow trigger, before or after", () => {
    for (const raw of [AUTH_FORBIDDEN_RAW, AUTH_MISSING_RAW]) {
      assert.equal(isRetryableAssistantError(assistant(raw)), false);
      assert.equal(isContextOverflow(assistant(raw)), false);
      const clarified = clarifyAuthError(raw)!;
      assert.equal(isRetryableAssistantError(assistant(clarified)), false);
      assert.equal(isContextOverflow(assistant(clarified)), false);
    }
  });

  test("leaves unrelated errors untouched", () => {
    assert.equal(clarifyAuthError(RATE_LIMIT_RAW), undefined);
    assert.equal(clarifyAuthError(MODEL_NOT_FOUND_RAW), undefined);
    assert.equal(clarifyAuthError("500 internal error"), undefined);
    assert.equal(clarifyAuthError(""), undefined);
  });

  test("shouldClarifyAuth is guarded to this provider and error stops", () => {
    assert.equal(shouldClarifyAuth(assistant(AUTH_FORBIDDEN_RAW)), true);
    assert.equal(
      shouldClarifyAuth({ ...assistant(AUTH_FORBIDDEN_RAW), provider: "openai" }),
      false,
    );
    assert.equal(
      shouldClarifyAuth({ ...assistant(AUTH_FORBIDDEN_RAW), stopReason: "stop" }),
      false,
    );
    assert.equal(shouldClarifyAuth({ ...assistant(AUTH_FORBIDDEN_RAW), role: "user" }), false);
    assert.equal(shouldClarifyAuth(assistant(RATE_LIMIT_RAW)), false);
  });

  test("a rate-limit body keeps its natural retryable classification (no rewrite)", () => {
    assert.equal(isRetryableAssistantError(assistant(RATE_LIMIT_RAW)), true);
  });
});

describe("text-part flattening", () => {
  test("collapses a text-only parts array to a string", () => {
    assert.equal(
      flattenTextParts([
        { type: "text", text: "Hello " },
        { type: "text", text: "world" },
      ]),
      "Hello world",
    );
  });

  test("passes through strings, empty arrays and non-text parts", () => {
    assert.equal(flattenTextParts("already a string"), "already a string");
    assert.deepEqual(flattenTextParts([]), []);
    const withImage = [
      { type: "text", text: "x" },
      { type: "image", mimeType: "image/png", data: "y" },
    ];
    assert.equal(flattenTextParts(withImage), withImage, "image arrays must not be dropped");
    const malformed = [{ type: "text" }];
    assert.equal(flattenTextParts(malformed), malformed);
  });

  test("rewrites only array-valued messages", () => {
    const payload = {
      model: "glm-5.3",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: [{ type: "text", text: "hi" }] },
        { role: "user", content: "plain" },
      ],
    };
    const fixed = flattenMessageContent(payload)!;
    assert.equal(fixed.messages[0].content, "sys");
    assert.equal(fixed.messages[1].content, "hi");
    assert.equal(fixed.messages[2].content, "plain");
    assert.equal(flattenMessageContent({ messages: [{ role: "user", content: "x" }] }), undefined);
  });
});

describe("null assistant content", () => {
  test("drops the key instead of sending null", () => {
    const payload = {
      model: "glm-5.3",
      messages: [
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }],
        },
      ],
    };
    const fixed = dropNullAssistantContent(payload)!;
    assert.equal("content" in fixed.messages[0], false);
    assert.ok(fixed.messages[0].tool_calls);
    // Non-assistant roles and non-null values are untouched.
    assert.equal(dropNullAssistantContent({ messages: [{ role: "user", content: null }] }), undefined);
    assert.equal(
      dropNullAssistantContent({ messages: [{ role: "assistant", content: "" }] }),
      undefined,
    );
  });
});

describe("system-run merging", () => {
  test("merges consecutive string system messages and strips the internal marker", () => {
    const payload = {
      model: "glm-5.3",
      messages: [
        { role: "system", content: "one" },
        { role: "system", content: "two" },
        { role: "user", content: "hi" },
      ],
    };
    const fixed = mergeSystemRuns(payload)!;
    assert.equal(fixed.messages.length, 2);
    assert.equal(fixed.messages[0].role, "system");
    assert.equal(fixed.messages[0].content, "one\n\ntwo");
    assert.equal("__sensenovaMergedSystem" in fixed.messages[0], false);
    assert.equal(fixed.messages[1].content, "hi");
  });

  test("does not merge across a user turn or over a non-string body", () => {
    const separated = {
      messages: [
        { role: "system", content: "one" },
        { role: "user", content: "x" },
        { role: "system", content: "two" },
      ],
    };
    assert.equal(mergeSystemRuns(separated), undefined);
    const nonString = {
      messages: [
        { role: "system", content: "one" },
        { role: "system", content: [{ type: "text", text: "two" }] },
      ],
    };
    assert.equal(mergeSystemRuns(nonString), undefined);
  });
});

describe("fixSensenovaPayload", () => {
  test("applies all three fixes in one pass without mutating the input", () => {
    const payload = {
      model: "glm-5.3",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: [{ type: "text", text: "hi" }] },
        { role: "assistant", content: null, tool_calls: [] },
      ],
    };
    const snapshot = JSON.parse(JSON.stringify(payload));
    const fixed = fixSensenovaPayload(payload)!;
    assert.deepEqual(payload, snapshot, "the input payload must not be mutated");
    assert.equal(fixed.messages[0].content, "sys");
    assert.equal(fixed.messages[1].content, "hi");
    assert.equal("content" in fixed.messages[2], false);
  });

  test("returns undefined when nothing needs changing", () => {
    assert.equal(
      fixSensenovaPayload({
        model: "glm-5.3",
        messages: [{ role: "user", content: "hi" }],
      }),
      undefined,
    );
    assert.equal(fixSensenovaPayload({}), undefined);
    assert.equal(fixSensenovaPayload(null as any), undefined);
  });

  test("keeps image-bearing content arrays for the gateway to judge", () => {
    const payload = {
      model: "sensenova-6.8-flash",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "image", mimeType: "image/png", data: "aGVsbG8=" },
          ],
        },
      ],
    };
    assert.equal(fixSensenovaPayload(payload), undefined);
  });
});
