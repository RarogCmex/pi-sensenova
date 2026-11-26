import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  CATALOG,
  CATALOG_BY_ID,
  EXCLUDED_ID_RE,
  EXCLUDED_MODELS,
  FULL_EFFORT,
  GLM_FORCED_EFFORT,
} from "../catalog.ts";

/** Measured legal `reasoning_effort` sets, 2026-11-26 (invalid-enum 400). */
const LEGAL: Record<string, readonly string[]> = {
  "sensenova-6.8-flash-lite": ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  "sensenova-6.8-flash": ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  "deepseek-flash": ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
  "kimi-k3": ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  "glm-5.3": ["low", "high", "max"],
};

describe("catalog invariants", () => {
  test("has the five live chat ids and unique ids", () => {
    assert.equal(CATALOG.length, 5);
    assert.equal(CATALOG_BY_ID.size, CATALOG.length, "duplicate model id in catalog");
    for (const id of Object.keys(LEGAL)) assert.ok(CATALOG_BY_ID.has(id), `${id} missing`);
  });

  test("windows and output caps are positive and ordered", () => {
    for (const entry of CATALOG) {
      assert.ok(entry.contextWindow > 0, `${entry.id} contextWindow`);
      assert.ok(entry.maxTokens > 0, `${entry.id} maxTokens`);
      assert.ok(
        entry.maxTokens <= entry.contextWindow,
        `${entry.id} maxTokens ${entry.maxTokens} exceeds contextWindow ${entry.contextWindow}`,
      );
      assert.ok(entry.name.length > 0, `${entry.id} has no display name`);
      assert.ok(entry.input.includes("text"), `${entry.id} must accept text`);
      assert.ok(entry.priceNote.length > 0, `${entry.id} has no pricing caveat`);
    }
  });

  test("documents the measured chat output caps (free cap-oracle, 2026-11-26)", () => {
    assert.equal(CATALOG_BY_ID.get("sensenova-6.8-flash-lite")!.maxTokens, 65_536);
    assert.equal(CATALOG_BY_ID.get("sensenova-6.8-flash")!.maxTokens, 131_072);
    assert.equal(CATALOG_BY_ID.get("deepseek-flash")!.maxTokens, 393_216);
    assert.equal(CATALOG_BY_ID.get("kimi-k3")!.maxTokens, 1_048_576);
    assert.equal(CATALOG_BY_ID.get("glm-5.3")!.maxTokens, 131_072);
  });

  test("context windows are the vendor-stated listing values, marked unverified in README", () => {
    // GET /v1/models context_length on 2026-11-26; the oversized-prompt probe was
    // deliberately not run. These numbers are hypotheses, not measurements.
    assert.equal(CATALOG_BY_ID.get("sensenova-6.8-flash-lite")!.contextWindow, 262_144);
    assert.equal(CATALOG_BY_ID.get("sensenova-6.8-flash")!.contextWindow, 262_144);
    assert.equal(CATALOG_BY_ID.get("deepseek-flash")!.contextWindow, 1_048_576);
    assert.equal(CATALOG_BY_ID.get("kimi-k3")!.contextWindow, 1_048_576);
    assert.equal(CATALOG_BY_ID.get("glm-5.3")!.contextWindow, 1_048_576);
  });

  test("every mapped effort is inside that model's measured legal set", () => {
    for (const entry of CATALOG) {
      const legal = new Set(LEGAL[entry.id]);
      for (const [level, value] of Object.entries(entry.thinking.levels)) {
        if (value === null) continue;
        assert.ok(legal.has(value as string), `${entry.id}.${level} -> illegal ${value}`);
      }
      // A level absent from the map but present in the vendor vocabulary is a
      // silent leak only for non-xhigh/max levels; every vendor-legal level must
      // be represented (null when pi cannot select it).
      for (const allowed of legal) {
        if (allowed === "ultra") continue; // pi has no such level
        const covered = Object.values(entry.thinking.levels).includes(allowed);
        assert.ok(covered, `${entry.id}: vendor-legal ${allowed} is not reachable`);
      }
    }
  });

  test("glm-5.3 hides the unsupported levels, including off", () => {
    const levels = GLM_FORCED_EFFORT;
    assert.equal(levels.off, null);
    assert.equal(levels.minimal, null);
    assert.equal(levels.medium, null);
    assert.equal(levels.xhigh, null);
    assert.equal(levels.low, "low");
    assert.equal(levels.high, "high");
    assert.equal(levels.max, "max");
    // The full map maps off to the literal `none`, which glm-5.3 rejects.
    assert.equal(FULL_EFFORT.off, "none");
    assert.notEqual(CATALOG_BY_ID.get("glm-5.3")!.thinking.levels.off, "none");
  });

  test("excluded ids are disjoint from the catalog and carry a reason", () => {
    for (const [id, reason] of Object.entries(EXCLUDED_MODELS)) {
      assert.equal(CATALOG_BY_ID.has(id), false, `${id} both registered and excluded`);
      assert.ok(reason.trim().length > 0, `${id} has no exclusion reason`);
    }
    assert.ok(EXCLUDED_MODELS["sensenova-u1.5-lite"].includes("image"));
    // The regex backstop covers families the exact-id list cannot name.
    assert.match("some-image-model", EXCLUDED_ID_RE);
    assert.doesNotMatch("glm-5.4", EXCLUDED_ID_RE);
  });
});
