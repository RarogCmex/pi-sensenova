import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  clampThinkingLevel,
  getSupportedThinkingLevels,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import { CATALOG, CATALOG_BY_ID, FULL_EFFORT, GLM_FORCED_EFFORT } from "../catalog.ts";
import {
  buildModels,
  CHAT_COMPAT,
  DEFAULT_BASE_URL,
  entryToModel,
  guessContext,
  guessMaxTokens,
  PROVIDER_ID,
  unknownModelToModel,
} from "../models.ts";

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

describe("catalog -> Model", () => {
  test("registers under sensenova on the chat-completions surface", () => {
    const models = buildModels(DEFAULT_BASE_URL);
    assert.equal(models.length, CATALOG.length);
    for (const model of models) {
      assert.equal(model.provider, PROVIDER_ID);
      assert.equal(model.id.includes("/"), false, "ids stay bare — pi prefixes the provider");
      assert.equal(model.api, "openai-completions");
      assert.equal(model.baseUrl, DEFAULT_BASE_URL);
      assert.equal(model.reasoning, true);
      assert.deepEqual(model.cost, ZERO);
      assert.equal(model.thinkingLevelMap, CATALOG_BY_ID.get(model.id)!.thinking.levels);
    }
  });

  test("pins every request-shape flag the gateway needs", () => {
    const model = entryToModel(CATALOG_BY_ID.get("glm-5.3")!, DEFAULT_BASE_URL);
    assert.equal(model.compat?.maxTokensField, "max_tokens");
    assert.equal(model.compat?.thinkingFormat, "openai");
    assert.equal(model.compat?.supportsReasoningEffort, true);
    assert.equal(model.compat?.supportsDeveloperRole, false);
    assert.equal(model.compat?.supportsStore, false);
    assert.equal(model.compat?.supportsLongCacheRetention, false);
    assert.equal(model.compat?.supportsStrictMode, false);
    assert.equal(model.compat?.supportsUsageInStreaming, true);
    assert.equal(model.compat?.supportsFinishReason, true);
    assert.equal(model.compat?.requiresNonNullAssistantContent, true);
    assert.equal(model.compat?.requiresReasoningContentOnAssistantMessages, false);
  });

  test("deepseek-flash alone carries the documented reverse-reasoning flag", () => {
    const deepseek = entryToModel(CATALOG_BY_ID.get("deepseek-flash")!, DEFAULT_BASE_URL);
    assert.equal(deepseek.compat?.requiresReasoningContentOnAssistantMessages, true);
    for (const id of ["sensenova-6.8-flash-lite", "sensenova-6.8-flash", "kimi-k3", "glm-5.3"]) {
      const model = entryToModel(CATALOG_BY_ID.get(id)!, DEFAULT_BASE_URL);
      assert.equal(model.compat?.requiresReasoningContentOnAssistantMessages, false, id);
    }
    // No other flag may drift per model.
    for (const entry of CATALOG) {
      const expected = { ...CHAT_COMPAT, ...entry.compat };
      assert.deepEqual(entryToModel(entry, DEFAULT_BASE_URL).compat, expected, entry.id);
    }
  });

  test("the full map keeps off selectable and maps it to the literal none", () => {
    const model = entryToModel(CATALOG_BY_ID.get("kimi-k3")!, DEFAULT_BASE_URL);
    assert.equal(model.thinkingLevelMap, FULL_EFFORT);
    assert.deepEqual(getSupportedThinkingLevels(model), [
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    assert.equal(clampThinkingLevel(model, "off" as ModelThinkingLevel), "off");
  });

  test("glm-5.3 exposes only low/high/max; a programmatic off clamps up to low", () => {
    const model = entryToModel(CATALOG_BY_ID.get("glm-5.3")!, DEFAULT_BASE_URL);
    assert.equal(model.thinkingLevelMap, GLM_FORCED_EFFORT);
    assert.deepEqual(getSupportedThinkingLevels(model), ["low", "high", "max"]);
    assert.equal(clampThinkingLevel(model, "off" as ModelThinkingLevel), "low");
    assert.equal(clampThinkingLevel(model, "minimal" as ModelThinkingLevel), "low");
    // clampThinkingLevel scans UPWARD first, so medium resolves to high.
    assert.equal(clampThinkingLevel(model, "medium" as ModelThinkingLevel), "high");
    assert.equal(clampThinkingLevel(model, "xhigh" as ModelThinkingLevel), "max");
  });
});

describe("unknown ids from discovery", () => {
  test("get zero cost, no thinking map, and text input by default", () => {
    const model = unknownModelToModel("mystery-model", DEFAULT_BASE_URL);
    assert.deepEqual(model.cost, ZERO);
    assert.equal(model.reasoning, false);
    assert.equal(model.thinkingLevelMap, undefined);
    assert.deepEqual(model.input, ["text"]);
    assert.equal(model.contextWindow, 32_768);
    assert.equal(model.maxTokens, 4_096);
  });

  test("inherit family windows but never a thinking map", () => {
    const cases: Array<[string, number, number]> = [
      ["glm-5.4", 1_048_576, 131_072],
      ["deepseek-flash-2", 1_048_576, 393_216],
      ["kimi-k4", 1_048_576, 65_536],
      ["sensenova-6.9-flash", 262_144, 65_536],
    ];
    for (const [id, contextWindow, maxTokens] of cases) {
      const model = unknownModelToModel(id, DEFAULT_BASE_URL);
      assert.equal(model.contextWindow, contextWindow, id);
      assert.equal(model.maxTokens, maxTokens, id);
      assert.equal(model.reasoning, false, id);
      assert.equal(model.thinkingLevelMap, undefined, id);
    }
  });

  test("a listing row can supply the vendor-stated window and modalities", () => {
    const model = unknownModelToModel("sensenova-next", DEFAULT_BASE_URL, {
      contextLength: 524_288,
      maxOutputLength: 32_768,
      input: ["text", "image"],
    });
    assert.equal(model.contextWindow, 524_288);
    assert.equal(model.maxTokens, 32_768);
    assert.deepEqual(model.input, ["text", "image"]);
  });

  test("guess helpers are total and never invent a positive price", () => {
    assert.equal(guessContext("anything"), 32_768);
    assert.equal(guessMaxTokens("anything"), 4_096);
    assert.ok(guessContext("glm-x") > 0 && guessMaxTokens("glm-x") > 0);
  });
});
