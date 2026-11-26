/**
 * Provider assembly.
 *
 * Split out from `index.ts` so it loads under plain Node (and `node --test`):
 * everything here resolves through pi-ai's core entrypoint. The one symbol that
 * does not — `openAICompletionsApi`, which pi's loader serves from the compat
 * entrypoint — is injected by `index.ts` instead of imported here.
 */

import {
  createProvider,
  envApiKeyAuth,
  type ApiKeyAuth,
  type Provider,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import { fetchSensenovaModels } from "./discovery.ts";
import {
  API_KEYS_URL,
  buildModels,
  DEFAULT_BASE_URL,
  PROVIDER_ID,
  type GatewayApi,
} from "./models.ts";

export { API_KEYS_URL };
export const API_KEY_AUTH_NAME = "SenseNova API key";
export const API_KEY_ENV_VAR = "SENSENOVA_API_KEY";
export const BASE_URL_ENV_VAR = "SENSENOVA_BASE_URL";

type EnvReader = (name: string) => string | undefined;

const processEnv: EnvReader = (name) =>
  typeof process !== "undefined" ? process.env?.[name] : undefined;

/** Endpoint override for a proxy or a mirror (e.g. the unverified .ai host). */
export function resolveBaseUrl(env: EnvReader = processEnv): string {
  const trimmed = env(BASE_URL_ENV_VAR)?.trim().replace(/\/+$/, "");
  return trimmed ? trimmed : DEFAULT_BASE_URL;
}

/** An id that cannot exist; a valid key gets a pre-inference 404, a dead one 401. */
export const PROBE_MODEL_ID = "__pi_sensenova_probe_nonexistent__";

export interface ProbeResult {
  /** True only when the gateway answered the impossible-id 404 (key accepted). */
  accepted: boolean;
  /** True when the gateway rejected the credential itself (401/403). */
  rejected: boolean;
  status: number;
  detail: string;
}

/**
 * Interpret the impossible-model response. Pure so the table is unit-testable
 * without a network. Measured 2026-11-26:
 *   404 {"error":{"message":"model is not found",...}} -> key accepted
 *   401 {"error":{"code":16,"message":"Forbidden"}}     -> key rejected
 */
export function classifyProbeResponse(status: number, body: string): ProbeResult {
  const detail = body.trim().slice(0, 300);
  if (status === 404 && /model is not found/i.test(body)) {
    return { accepted: true, rejected: false, status, detail };
  }
  if (status === 401 || status === 403) {
    return { accepted: false, rejected: true, status, detail };
  }
  return { accepted: false, rejected: false, status, detail };
}

/**
 * Zero-inference key validation. Never throws: a network failure or an
 * unexpected status leaves the credential usable rather than blocking login.
 */
export async function probeKey(
  baseUrl: string,
  key: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  timeoutMs = 8_000,
): Promise<ProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: PROBE_MODEL_ID,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
      }),
      signal: controller.signal,
    });
    return classifyProbeResponse(response.status, await response.text());
  } catch {
    return { accepted: false, rejected: false, status: 0, detail: "network/timeout during probe" };
  } finally {
    clearTimeout(timer);
  }
}

export interface AuthDeps {
  fetchImpl?: typeof fetch;
}

/**
 * Standard stored-key-then-env resolution with three SenseNova touches: the plan
 * page during `/login`, whitespace trimming on both paths, and a free
 * impossible-model probe that rejects a dead key before it is saved.
 */
export function sensenovaApiKeyAuth(deps: AuthDeps = {}): ApiKeyAuth {
  const base = envApiKeyAuth(API_KEY_AUTH_NAME, [API_KEY_ENV_VAR]);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  return {
    ...base,

    async login(interaction) {
      interaction.signal.throwIfAborted();
      interaction.notify({
        type: "info",
        message: "Create or copy a SenseNova Token Plan API key:",
        links: [{ url: API_KEYS_URL, label: "SenseNova Token Plan" }],
      });
      const entered = await interaction.prompt({
        type: "secret",
        message: API_KEY_AUTH_NAME,
        placeholder: "sk-…",
      });
      interaction.signal.throwIfAborted();
      const key = entered.trim();
      if (!key) throw new Error("No API key entered.");
      if (!key.startsWith("sk-")) {
        // Accept it anyway — rejecting on shape would lock users out the moment
        // SenseNova changes its key format.
        interaction.notify({
          type: "info",
          message: "That does not look like a SenseNova key (expected sk-…). Saving it regardless.",
        });
      }

      const probe = await probeKey(resolveBaseUrl(), key, fetchImpl);
      if (probe.rejected) {
        throw new Error(
          `SenseNova rejected this key (HTTP ${probe.status}: ${probe.detail}). ` +
            "Check the key at https://www.sensenova.ai/token-plan and try again.",
        );
      }
      if (!probe.accepted) {
        interaction.notify({
          type: "info",
          message:
            `Could not verify the key online (HTTP ${probe.status}: ${probe.detail}). ` +
            "Saving it anyway — remove it with /logout if requests fail.",
        });
      }
      return { type: "api_key", key };
    },

    async resolve(input) {
      const resolved = await base.resolve(input);
      const key = resolved?.auth.apiKey?.trim();
      if (!resolved || !key) return undefined;
      return { ...resolved, auth: { ...resolved.auth, apiKey: key } };
    },
  };
}

/**
 * Build the `sensenova` provider.
 *
 * `models` is the curated baseline, always present and never network-dependent.
 * `fetchModels` layers live discovery on top: pi merges the overlay per id,
 * persists it through its own ModelsStore and restores it offline, so a new
 * chat id shows up without a catalog edit while a failed listing degrades to the
 * baseline. The listing requires a key, so discovery reads the stored
 * credential or SENSENOVA_API_KEY itself (see discovery.ts).
 *
 * Only the chat-completions surface is registered. `/v1/messages` and
 * `/v1/responses` exist and answered glm-5.3 once, but their thinking/error
 * behaviour is far less measured (README § Surfaces); a model whose `api` has no
 * map entry fails closed rather than silently using the wrong surface.
 */
export function buildSensenovaProvider(
  api: ProviderStreams,
  baseUrl: string = resolveBaseUrl(),
): Provider<GatewayApi> {
  return createProvider<GatewayApi>({
    id: PROVIDER_ID,
    name: "SenseNova",
    baseUrl,
    auth: { apiKey: sensenovaApiKeyAuth() },
    models: buildModels(baseUrl),
    fetchModels: (context) => fetchSensenovaModels(baseUrl, context),
    api: { "openai-completions": api },
  });
}
