/**
 * SenseNova provider for pi.
 *
 * Registers `sensenova` as a first-class pi-ai provider: the curated
 * token.sensenova.cn chat catalog (five text-chat ids, measured output caps),
 * per-model `reasoning_effort` thinking maps (glm-5.3 is a forced thinker),
 * `/login` support, a live `GET /v1/models` overlay, and an auth-error rewrite
 * that names the credential cause instead of surfacing a bare `401 Forbidden`.
 *
 * pi boundaries, verified against installed pi 1.6.1 / pi-ai 1.6.1: the payload
 * hook runs through `before_provider_request`, the transient error rewrite
 * through `message_end`, and the persistent help entry through `turn_end`
 * (gated on `ctx.hasUI`, because appending after the errored assistant message
 * makes `pi -p` print nothing).
 */

// NOTE on this import: pi's extension loader aliases the bare
// "@earendil-works/pi-ai" specifier to pi-ai's compat entrypoint, a strict
// superset of the core one that re-exports `openAICompletionsApi`. Subpaths
// other than /compat, /oauth and /providers/all are NOT aliased. tsconfig.json
// mirrors the loader's alias so `npm run typecheck` sees what pi sees. This is
// the only pi-runtime-only import in the package; everything else lives in
// modules plain Node can load, which is what makes them testable.
import { openAICompletionsApi } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { clarifyAuthError, fixSensenovaPayload, shouldClarifyAuth } from "./errors.ts";
import { API_KEYS_URL, PROVIDER_ID } from "./models.ts";
import { buildSensenovaProvider } from "./provider.ts";

interface ErrorStopMessage {
  role: string;
  stopReason?: string;
  provider?: string;
  errorMessage?: string;
}

export default function (pi: ExtensionAPI) {
  // Transient rewrite only: turn the flattened 401 code-16 body into a sentence
  // naming the key page, the env var and the base-URL override. No overflow or
  // throttle rewrite ships — their wording was not measured (README § "Not
  // verified"), and a speculative rewrite can change pi's classification in the
  // wrong direction.
  pi.on("message_end", (event) => {
    const message = event.message as unknown as ErrorStopMessage;
    if (message.role !== "assistant") return;
    if (message.stopReason !== "error") return;
    if (message.provider !== PROVIDER_ID) return;
    if (!shouldClarifyAuth(message)) return;
    const clarified = clarifyAuthError(message.errorMessage ?? "");
    if (!clarified) return;
    return { message: { ...event.message, errorMessage: clarified } };
  });

  // Persistent help in the TUI only; deduped via a customType sentinel so a
  // re-emitted turn cannot stack entries. Print mode keeps only the rewritten
  // error bubble.
  pi.on("turn_end", (event, ctx) => {
    if (!ctx.hasUI) return;
    if (event.outcome !== "error") return;
    const message = event.message as unknown as ErrorStopMessage;
    if (!shouldClarifyAuth(message)) return;
    const customType = "sensenova-auth-help";
    if (event.entries.some((entry) => (entry as { customType?: string }).customType === customType)) {
      return;
    }
    const content =
      "SenseNova: authentication failed (HTTP 401, code 16). The key is missing, revoked or " +
      `expired — this is a credential problem, not a quota problem. Check ${API_KEYS_URL}, ` +
      `then run \`/login ${PROVIDER_ID}\` or update \`SENSENOVA_API_KEY\`. If you set ` +
      "`SENSENOVA_BASE_URL` to a mirror or the .ai host, the key may belong to the .cn account plane.";
    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message",
          customType,
          content,
          display: true,
        },
      ],
    };
  });

  // Request-shape fixes for the strict body validation reported by the
  // reference plugins: flatten text-only parts arrays, drop null assistant
  // content, merge consecutive system messages. Guarded to this provider.
  pi.on("before_provider_request", (event, ctx) => {
    if (ctx?.model?.provider !== PROVIDER_ID) return;
    const payload = event.payload as Record<string, unknown> | undefined;
    if (!payload || typeof payload !== "object") return;
    const fixed = fixSensenovaPayload(payload as Record<string, any>);
    if (fixed) return fixed;
  });

  pi.registerProvider(buildSensenovaProvider(openAICompletionsApi()));
}
