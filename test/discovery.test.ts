import assert from "node:assert/strict";
import test, { describe, afterEach } from "node:test";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import {
  buildOverlay,
  fetchSensenovaModels,
  isKnownId,
  parseListing,
  resolveKey,
  selectOverlayIds,
} from "../discovery.ts";
import { CATALOG_BY_ID, EXCLUDED_MODELS } from "../catalog.ts";
import { DEFAULT_BASE_URL } from "../models.ts";

const realFetch = globalThis.fetch;
const realEnv = process.env.SENSENOVA_API_KEY;

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realEnv === undefined) delete process.env.SENSENOVA_API_KEY;
  else process.env.SENSENOVA_API_KEY = realEnv;
});

function makeContext(overrides: Partial<RefreshModelsContext> = {}): RefreshModelsContext {
  return {
    allowNetwork: true,
    signal: new AbortController().signal,
    publish: async () => true,
    ...overrides,
  } as RefreshModelsContext;
}

/** The recorded GET /v1/models body (raw/live_models_KEY1.json, 2026-11-26). */
const LIVE_LISTING = {
  data: [
    {
      id: "sensenova-6.8-flash-lite",
      created: 1777392000,
      input_modalities: ["text", "image"],
      output_modalities: ["text"],
      context_length: 262144,
      max_output_length: 65536,
      businesses: ["tokenplan", "metered"],
    },
    {
      id: "sensenova-u1.5-lite",
      created: 1777392000,
      input_modalities: ["text"],
      output_modalities: ["image"],
      context_length: 262144,
      max_output_length: 65536,
      businesses: ["tokenplan", "metered"],
    },
    {
      id: "kimi-k3",
      created: 1777392000,
      input_modalities: ["text"],
      output_modalities: ["text"],
      context_length: 1048576,
      max_output_length: 65536,
      businesses: ["tokenplan", "metered"],
    },
    {
      id: "deepseek-flash",
      created: 1777392000,
      input_modalities: ["text"],
      output_modalities: ["text"],
      context_length: 1048576,
      max_output_length: 65536,
      businesses: ["tokenplan", "metered"],
    },
    {
      id: "sensenova-6.8-flash",
      created: 1777392000,
      input_modalities: ["text", "image"],
      output_modalities: ["text"],
      context_length: 262144,
      max_output_length: 65536,
      businesses: ["tokenplan", "metered"],
    },
    {
      id: "glm-5.3",
      created: 1777392000,
      input_modalities: ["text"],
      output_modalities: ["text"],
      context_length: 1048576,
      max_output_length: 131072,
      businesses: ["tokenplan", "metered"],
    },
  ],
};

describe("parseListing", () => {
  test("reads the recorded six-id listing", () => {
    const rows = parseListing(LIVE_LISTING);
    assert.equal(rows.length, 6);
    const glm = rows.find((row) => row.id === "glm-5.3")!;
    assert.equal(glm.contextLength, 1_048_576);
    assert.equal(glm.maxOutputLength, 131_072);
    assert.deepEqual(glm.input, ["text"]);
    assert.deepEqual(glm.output, ["text"]);
  });

  test("survives malformed payloads", () => {
    assert.deepEqual(parseListing(null), []);
    assert.deepEqual(parseListing({}), []);
    assert.deepEqual(parseListing({ data: "nope" }), []);
    assert.deepEqual(parseListing({ data: [null, 1, {}, { id: "" }] }), []);
  });
});

describe("isKnownId / selectOverlayIds", () => {
  test("known means registered or deliberately excluded, alias-normalised", () => {
    assert.equal(isKnownId("glm-5.3"), true);
    assert.equal(isKnownId("GLM-5.3"), true);
    assert.equal(isKnownId("sensenova-u1.5-lite"), true);
    assert.equal(isKnownId("Sensenova-U1.5-Lite"), true);
    assert.equal(isKnownId("brand-new-model"), false);
  });

  test("the live listing produces no overlay ids", () => {
    assert.deepEqual(selectOverlayIds(parseListing(LIVE_LISTING)), []);
  });

  test("drops image-output rows, non-chat families and decided ids", () => {
    const rows = [
      { id: "glm-5.3", output: ["text"] },
      { id: "sensenova-next-chat", output: ["text"], contextLength: 262144, maxOutputLength: 65536 },
      { id: "sensenova-next-vision", output: ["image"] },
      { id: "some-embedding-model", output: ["text"] },
      { id: "sensenova-u1.5-lite", output: ["image"] },
    ];
    assert.deepEqual(
      selectOverlayIds(rows).map((row) => row.id),
      ["sensenova-next-chat"],
    );
  });
});

describe("buildOverlay", () => {
  test("adds unknown chat ids with the listing's limits and zero cost", () => {
    const overlay = buildOverlay(
      [{ id: "sensenova-next-chat", contextLength: 262_144, maxOutputLength: 65_536 }],
      DEFAULT_BASE_URL,
    );
    assert.equal(overlay.length, 1);
    assert.equal(overlay[0].id, "sensenova-next-chat");
    assert.equal(overlay[0].provider, "sensenova");
    assert.equal(overlay[0].contextWindow, 262_144);
    assert.equal(overlay[0].maxTokens, 65_536);
    assert.equal(overlay[0].reasoning, false);
    assert.equal(overlay[0].thinkingLevelMap, undefined);
    assert.deepEqual(overlay[0].cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  test("every catalog id is absent from an overlay built from the live listing", () => {
    const overlay = buildOverlay(parseListing(LIVE_LISTING), DEFAULT_BASE_URL);
    for (const model of overlay) assert.equal(CATALOG_BY_ID.has(model.id), false);
    for (const id of Object.keys(EXCLUDED_MODELS)) {
      assert.equal(overlay.some((model) => model.id === id), false, id);
    }
  });
});

describe("resolveKey", () => {
  test("prefers the stored credential over the environment", () => {
    assert.equal(
      resolveKey(
        makeContext({ credential: { type: "api_key", key: "  sk_stored \n" } }),
      ),
      "sk_stored",
    );
  });

  test("falls back to SENSENOVA_API_KEY", () => {
    process.env.SENSENOVA_API_KEY = "  sk_env\n";
    assert.equal(resolveKey(makeContext()), "sk_env");
  });

  test("returns undefined when neither is set", () => {
    delete process.env.SENSENOVA_API_KEY;
    assert.equal(resolveKey(makeContext()), undefined);
  });
});

describe("fetchSensenovaModels", () => {
  test("returns an overlay from the authenticated listing", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    globalThis.fetch = (async (input: any, init: any) => {
      seen = { url: String(input), init };
      return new Response(JSON.stringify(LIVE_LISTING), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    process.env.SENSENOVA_API_KEY = "sk_env";
    const models = await fetchSensenovaModels(DEFAULT_BASE_URL, makeContext());
    assert.deepEqual(models, []);
    assert.equal(seen?.url, `${DEFAULT_BASE_URL}/models`);
    assert.match(String((seen?.init.headers as any)?.authorization), /Bearer sk_env/);
  });

  test("never throws — failures degrade to the curated baseline", async () => {
    globalThis.fetch = (async () => new Response("nope", { status: 401 })) as unknown as typeof fetch;
    process.env.SENSENOVA_API_KEY = "sk_env";
    assert.deepEqual(await fetchSensenovaModels(DEFAULT_BASE_URL, makeContext()), []);

    globalThis.fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    assert.deepEqual(await fetchSensenovaModels(DEFAULT_BASE_URL, makeContext()), []);
  });

  test("is inert without network permission, an aborted signal, or a key", async () => {
    globalThis.fetch = (async () => {
      throw new Error("must not be called");
    }) as unknown as typeof fetch;
    assert.deepEqual(
      await fetchSensenovaModels(DEFAULT_BASE_URL, makeContext({ allowNetwork: false })),
      [],
    );
    const aborted = new AbortController();
    aborted.abort();
    assert.deepEqual(
      await fetchSensenovaModels(DEFAULT_BASE_URL, makeContext({ signal: aborted.signal })),
      [],
    );
    delete process.env.SENSENOVA_API_KEY;
    assert.deepEqual(await fetchSensenovaModels(DEFAULT_BASE_URL, makeContext()), []);
  });
});
