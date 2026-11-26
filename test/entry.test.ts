/**
 * Fake-pi entry test: import the real extension default export with a stubbed
 * `ExtensionAPI` and assert the wiring (provider + three hooks), then drive the
 * hooks with the message shapes pi passes them. The preload aliases
 * "@earendil-works/pi-ai" to the compat entrypoint so `index.ts` imports.
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import sensenovaExtension from "../index.ts";

type Handler = (event: any, context?: any) => any;

function fakePi(): { pi: ExtensionAPI; handlers: Map<string, Handler[]>; providers: any[] } {
  const handlers = new Map<string, Handler[]>();
  const providers: any[] = [];
  const pi = {
    on: (event: string, handler: Handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerProvider: (provider: any) => {
      providers.push(provider);
    },
    registerCommand: () => {},
  } as unknown as ExtensionAPI;
  return { pi, handlers, providers };
}

function run(handlers: Map<string, Handler[]>, event: string, payload: any, context?: any): any {
  const list = handlers.get(event) ?? [];
  let result: any;
  for (const handler of list) result = handler(payload, context);
  return result;
}

/** pi's `_replaceMessageInPlace`: mutate the stored object, keep its identity. */
function replaceInPlace(target: Record<string, any>, replacement: Record<string, any>): void {
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, replacement);
}

/**
 * Run a full turn: message_end → in-place replacement → turn_end.
 * Mirrors pi's actual sequence so the test proves the handlers cooperate
 * correctly (the P51 trap: turn_end must see the rewrite, not the raw text).
 */
function runTurn(
  handlers: Map<string, Handler[]>,
  message: Record<string, any>,
  options: { hasUI?: boolean; entries?: any[] } = {},
): { message: Record<string, any>; endResult: any; turnResult: any } {
  const { hasUI = true, entries = [] } = options;
  const endResult = run(handlers, "message_end", { message });
  if (endResult?.message) replaceInPlace(message, endResult.message);
  const turnResult = run(handlers, "turn_end", { outcome: "error", message, entries }, { hasUI });
  return { message, endResult, turnResult };
}

const AUTH_RAW = '401: {"error": {"code": 16,"message": "Forbidden"}}';

describe("extension wiring", () => {
  test("registers the sensenova provider and the three hooks", () => {
    const { pi, handlers, providers } = fakePi();
    sensenovaExtension(pi);
    assert.equal(providers.length, 1);
    assert.equal(providers[0].id, "sensenova");
    assert.equal(providers[0].name, "SenseNova");
    assert.deepEqual([...handlers.keys()].sort(), [
      "before_provider_request",
      "message_end",
      "turn_end",
    ]);
  });

  test("message_end rewrites an auth failure and leaves other providers alone", () => {
    const { pi, handlers } = fakePi();
    sensenovaExtension(pi);
    const auth = run(handlers, "message_end", {
      message: { role: "assistant", stopReason: "error", provider: "sensenova", errorMessage: AUTH_RAW },
    });
    assert.match(auth.message.errorMessage, /authentication failed \(HTTP 401\)/);
    assert.ok(auth.message.errorMessage.includes("token.sensenova.cn") === false);
    assert.ok(auth.message.errorMessage.includes("sensenova.ai/token-plan"));

    const other = run(handlers, "message_end", {
      message: { role: "assistant", stopReason: "error", provider: "openai", errorMessage: AUTH_RAW },
    });
    assert.equal(other, undefined);

    const ok = run(handlers, "message_end", {
      message: { role: "assistant", stopReason: "stop", provider: "sensenova", errorMessage: AUTH_RAW },
    });
    assert.equal(ok, undefined);
  });

  test("before_provider_request applies the shape fixes for sensenova only", () => {
    const { pi, handlers } = fakePi();
    sensenovaExtension(pi);
    const fixed = run(
      handlers,
      "before_provider_request",
      {
        payload: {
          model: "glm-5.3",
          messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        },
      },
      { model: { provider: "sensenova", id: "glm-5.3" } },
    );
    assert.deepEqual(fixed, {
      model: "glm-5.3",
      messages: [{ role: "user", content: "hi" }],
    });

    const untouched = run(
      handlers,
      "before_provider_request",
      { payload: { model: "gpt-5", messages: [] } },
      { model: { provider: "openai", id: "gpt-5" } },
    );
    assert.equal(untouched, undefined);

    // No model context (background request): skip rather than guess.
    const noCtx = run(handlers, "before_provider_request", {
      payload: { model: "glm-5.3", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] },
    });
    assert.equal(noCtx, undefined);
  });

  test("turn_end appends a deduped auth hint in the TUI only", () => {
    const { pi, handlers } = fakePi();
    sensenovaExtension(pi);
    const message = {
      role: "assistant",
      stopReason: "error",
      provider: "sensenova",
      errorMessage: AUTH_RAW,
    };
    const result = run(handlers, "turn_end", { outcome: "error", message, entries: [] }, { hasUI: true });
    assert.equal(result.entries.length, 1);
    assert.equal(result.entries[0].customType, "sensenova-auth-help");

    const deduped = run(
      handlers,
      "turn_end",
      { outcome: "error", message, entries: [{ customType: "sensenova-auth-help" }] },
      { hasUI: true },
    );
    assert.equal(deduped, undefined);

    const printMode = run(handlers, "turn_end", { outcome: "error", message, entries: [] }, { hasUI: false });
    assert.equal(printMode, undefined);
  });

  test("turn_end stays silent for non-error outcomes", () => {
    const { pi, handlers } = fakePi();
    sensenovaExtension(pi);
    const result = run(
      handlers,
      "turn_end",
      {
        outcome: "success",
        message: { role: "assistant", stopReason: "stop", provider: "sensenova" },
        entries: [],
      },
      { hasUI: true },
    );
    assert.equal(result, undefined);
  });

  test("turn_end sees the message_end rewrite, not the raw text (P51 trap)", () => {
    const { pi, handlers } = fakePi();
    sensenovaExtension(pi);
    const message: Record<string, any> = {
      role: "assistant",
      stopReason: "error",
      provider: "sensenova",
      errorMessage: AUTH_RAW,
    };
    const { message: finalMessage, turnResult } = runTurn(handlers, message);

    // The message was rewritten in-place by message_end
    assert.match(finalMessage.errorMessage, /authentication failed \(HTTP 401\)/);
    assert.ok(finalMessage.errorMessage.includes("sensenova.ai/token-plan"));

    // turn_end still fires on the rewritten text and appends the help entry
    assert.equal(turnResult?.entries?.length, 1);
    assert.equal(turnResult?.entries[0].customType, "sensenova-auth-help");
  });
});
