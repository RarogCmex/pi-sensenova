import assert from "node:assert/strict";
import test, { describe, afterEach } from "node:test";
import type {
  AuthContext,
  ProviderAuthInteraction,
  ProviderStreams,
} from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai";
import {
  API_KEY_AUTH_NAME,
  API_KEYS_URL,
  API_KEY_ENV_VAR,
  BASE_URL_ENV_VAR,
  buildSensenovaProvider,
  classifyProbeResponse,
  probeKey,
  resolveBaseUrl,
  sensenovaApiKeyAuth,
} from "../provider.ts";
import { DEFAULT_BASE_URL, PROVIDER_ID } from "../models.ts";

const unused: ProviderStreams = {
  stream: () => {
    throw new Error("not used");
  },
  streamSimple: () => {
    throw new Error("not used");
  },
};

function authContext(env: Record<string, string>): AuthContext {
  return {
    env: async (name: string) => env[name],
    fileExists: async () => false,
  };
}

interface Notification {
  message: string;
  links?: readonly { url: string; label?: string }[];
}

function interaction(entered: string): ProviderAuthInteraction & { notifications: Notification[] } {
  const notifications: Notification[] = [];
  return {
    signal: new AbortController().signal,
    notifications,
    notify: (event) => {
      if (event.type === "info") notifications.push({ message: event.message, links: event.links });
    },
    prompt: async () => entered,
  };
}

function response(status: number, body: string): Response {
  return new Response(body, { status, headers: { "content-type": "application/json" } });
}

describe("resolveBaseUrl", () => {
  const realEnv = process.env[BASE_URL_ENV_VAR];
  afterEach(() => {
    if (realEnv === undefined) delete process.env[BASE_URL_ENV_VAR];
    else process.env[BASE_URL_ENV_VAR] = realEnv;
  });

  test("defaults to the token.sensenova.cn v1 endpoint", () => {
    assert.equal(resolveBaseUrl(() => undefined), DEFAULT_BASE_URL);
    assert.equal(DEFAULT_BASE_URL, "https://token.sensenova.cn/v1");
  });

  test("honours an override, trimmed and without a trailing slash", () => {
    assert.equal(
      resolveBaseUrl(() => "  https://proxy.example.com/sensenova/v1///  "),
      "https://proxy.example.com/sensenova/v1",
    );
  });

  test("ignores a blank override", () => {
    assert.equal(resolveBaseUrl(() => "   "), DEFAULT_BASE_URL);
  });
});

describe("classifyProbeResponse", () => {
  test("404 model-not-found means the key was accepted pre-inference", () => {
    const result = classifyProbeResponse(
      404,
      '{"error":{"message":"model is not found","type":"not_found_error","code":"5"}}',
    );
    assert.equal(result.accepted, true);
    assert.equal(result.rejected, false);
  });

  test("401/403 means the credential itself was rejected", () => {
    for (const status of [401, 403]) {
      const result = classifyProbeResponse(status, '{"error":{"code":16,"message":"Forbidden"}}');
      assert.equal(result.accepted, false, String(status));
      assert.equal(result.rejected, true, String(status));
    }
  });

  test("anything else (429, 400, 500) is inconclusive, never a rejection", () => {
    assert.deepEqual(
      { accepted: classifyProbeResponse(429, "slow down").accepted, rejected: classifyProbeResponse(429, "slow down").rejected },
      { accepted: false, rejected: false },
    );
    assert.equal(classifyProbeResponse(400, "bad body").rejected, false);
    assert.equal(classifyProbeResponse(500, "boom").rejected, false);
  });
});

describe("probeKey", () => {
  test("posts the impossible id, bounded, and reads the gateway verdict", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const fetchImpl = (async (input: any, init: any) => {
      seen = { url: String(input), init };
      return response(404, '{"error":{"message":"model is not found"}}');
    }) as unknown as typeof fetch;
    const result = await probeKey(DEFAULT_BASE_URL, "sk_test", fetchImpl, 1000);
    assert.equal(result.accepted, true);
    assert.equal(seen?.url, `${DEFAULT_BASE_URL}/chat/completions`);
    assert.match(String((seen?.init.headers as any)?.authorization), /Bearer sk_test/);
    const body = JSON.parse(String(seen?.init.body));
    assert.equal(body.model, "__pi_sensenova_probe_nonexistent__");
    assert.equal(body.max_tokens, 1);
  });

  test("a network failure is inconclusive instead of blocking login", async () => {
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const result = await probeKey(DEFAULT_BASE_URL, "sk_test", fetchImpl, 1000);
    assert.equal(result.accepted, false);
    assert.equal(result.rejected, false);
    assert.equal(result.status, 0);
  });
});

describe("api key auth", () => {
  const auth = sensenovaApiKeyAuth({
    fetchImpl: (async () => response(404, '{"error":{"message":"model is not found"}}')) as unknown as typeof fetch,
  });

  test("is named for the /login list", () => {
    assert.equal(auth.name, API_KEY_AUTH_NAME);
  });

  test("login points at the plan page before prompting", async () => {
    const ui = interaction("sk-abc123");
    const credential = await auth.login!(ui);
    assert.deepEqual(credential, { type: "api_key", key: "sk-abc123" });
    assert.equal(ui.notifications.length, 1);
    assert.deepEqual(ui.notifications[0].links, [{ url: API_KEYS_URL, label: "SenseNova Token Plan" }]);
  });

  test("login trims whitespace from a pasted key", async () => {
    const credential = await auth.login!(interaction("  sk-abc123\n"));
    assert.equal(credential.key, "sk-abc123");
  });

  test("login refuses an empty key", async () => {
    await assert.rejects(() => auth.login!(interaction("   \n")), /No API key entered/);
  });

  test("login warns about an unexpected shape but still saves it", async () => {
    const ui = interaction("some-other-format");
    const credential = await auth.login!(ui);
    assert.equal(credential.key, "some-other-format");
    assert.equal(ui.notifications.length, 2, "plan link plus the shape warning");
    assert.match(ui.notifications[1].message, /does not look like a SenseNova key/);
  });

  test("login rejects a key the gateway refuses (free impossible-id probe)", async () => {
    const rejecting = sensenovaApiKeyAuth({
      fetchImpl: (async () => response(401, '{"error":{"code":16,"message":"Forbidden"}}')) as unknown as typeof fetch,
    });
    await assert.rejects(() => rejecting.login!(interaction("sk_dead")), /HTTP 401/);
  });

  test("login saves with a notice when verification is inconclusive", async () => {
    const flaky = sensenovaApiKeyAuth({
      fetchImpl: (async () => response(429, '{"error":{"message":"inference exceeds tpm/rpm limit"}}')) as unknown as typeof fetch,
    });
    const ui = interaction("sk-maybe");
    const credential = await flaky.login!(ui);
    assert.equal(credential.key, "sk-maybe");
    assert.equal(ui.notifications.length, 2, "plan link plus the inconclusive notice");
    assert.match(ui.notifications[1].message, /Could not verify the key online/);
  });

  test("resolve prefers the stored credential and trims it", async () => {
    const result = await auth.resolve({
      ctx: authContext({ [API_KEY_ENV_VAR]: "sk-from-env" }),
      credential: { type: "api_key", key: "  sk-stored \n" },
      signal: new AbortController().signal,
    });
    assert.equal(result?.auth.apiKey, "sk-stored");
  });

  test("resolve falls back to the environment variable and names it", async () => {
    const result = await auth.resolve({
      ctx: authContext({ [API_KEY_ENV_VAR]: "  sk-from-env\n" }),
      signal: new AbortController().signal,
    });
    assert.equal(result?.auth.apiKey, "sk-from-env");
    assert.equal(result?.source, API_KEY_ENV_VAR);
  });

  test("resolve reports unconfigured when neither source has a key", async () => {
    assert.equal(
      await auth.resolve({ ctx: authContext({}), signal: new AbortController().signal }),
      undefined,
    );
    assert.equal(
      await auth.resolve({
        ctx: authContext({}),
        credential: { type: "api_key", key: "   " },
        signal: new AbortController().signal,
      }),
      undefined,
    );
  });
});

describe("buildSensenovaProvider", () => {
  test("registers under the expected identity with api-key auth", () => {
    const provider = buildSensenovaProvider(unused);
    assert.equal(provider.id, PROVIDER_ID);
    assert.equal(provider.name, "SenseNova");
    assert.equal(provider.baseUrl, DEFAULT_BASE_URL);
    assert.ok(provider.auth.apiKey, "api-key auth must be present");
    assert.equal(provider.auth.oauth, undefined);
    assert.equal(typeof provider.auth.apiKey!.login, "function");
    assert.equal(typeof provider.auth.apiKey!.resolve, "function");
  });

  test("serves the curated catalog synchronously, on completions only", () => {
    const provider = buildSensenovaProvider(unused);
    const models = provider.getModels();
    assert.equal(models.length, 5);
    for (const model of models) {
      assert.equal(model.provider, PROVIDER_ID);
      assert.equal(model.api, "openai-completions");
      assert.equal(model.baseUrl, DEFAULT_BASE_URL);
    }
  });

  test("opts into dynamic refresh so new chat ids appear", () => {
    assert.equal(typeof buildSensenovaProvider(unused).refreshModels, "function");
  });

  test("propagates a custom base url to every model", () => {
    const provider = buildSensenovaProvider(unused, "https://proxy.example.com/sensenova/v1");
    assert.equal(provider.baseUrl, "https://proxy.example.com/sensenova/v1");
    for (const model of provider.getModels()) {
      assert.equal(model.baseUrl, "https://proxy.example.com/sensenova/v1");
    }
  });

  test("sends chat models through the injected completions adapter", () => {
    let calls = 0;
    const counting: ProviderStreams = {
      stream: () => {
        calls++;
        throw new Error("completions");
      },
      streamSimple: unused.streamSimple,
    };
    const provider = buildSensenovaProvider(counting);
    const model = provider.getModels()[0];
    assert.equal(model.api, "openai-completions");
    assert.throws(() => provider.stream(model, normalizeContext({ messages: [] })), /completions/);
    assert.equal(calls, 1);
  });
});
