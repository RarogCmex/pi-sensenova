/**
 * Error-message clarification and payload fixes for the SenseNova gateway.
 *
 * Two jobs, both narrow and unit-testable without a network:
 *
 *  1. Auth clarification. A dead key answers HTTP 401 with
 *     `{"error":{"code":16,"message":"Forbidden"}}`, and a request with no key
 *     at all gets `{"code":16,"message":"Authorization Not Found"}`. pi flattens
 *     those into `401: {"code":16,"message":"Forbidden"}`. We prefix a sentence
 *     naming the credential cause, the plan page, the env var and the base-URL
 *     override, while preserving the original text so pi's non-retryable
 *     classification of a 401 is unchanged.
 *
 *  2. Request-shape fixes, because the reference plugins report that this
 *     gateway validates against a stricter body than OpenAI:
 *     (a) a user turn whose content is a text-only parts array becomes a plain
 *         string (the cn-free `cleanBody` fix);
 *     (b) an assistant turn with `content: null` loses the key (pi emits null
 *         for tool-call-only turns unless `requiresNonNullAssistantContent`);
 *     (c) a run of consecutive system messages is merged into one.
 *     Measured on 2026-11-26: an arbitrary unknown field, the `developer` role
 *     and `response_format:{type:"json_object"}` were all ACCEPTED (200) — so
 *     there is deliberately no blanket field-stripping pass.
 *
 * Overflow wording was measured once by `live/check.ts` H (2026-11-26): a
 * ~375k-token prompt is rejected with the opaque body
 * `{"error":{"message":"inference request is invalid","type":"invalid_request_error","code":"400"}}`.
 * It names neither a ceiling nor a token count, so there is no identifiable
 * pattern to normalize and no rewrite ships — rewriting every
 * `inference request is invalid` into `context_length_exceeded` would compact
 * on unrelated payload errors. See README § "Not verified".
 */

import { API_KEYS_URL, PROVIDER_ID } from "./models.ts";

/** Recorded 401 bodies, 2026-11-26 (raw/probe-results.json key_matrix). */
const AUTH_FAILURE_RE = /authorization not found|"code"\s*:\s*16\b|\b401\b[^"]{0,40}\bforbidden\b/i;

/** True when an assistant message is a SenseNova auth failure worth clarifying. */
export function shouldClarifyAuth(message: {
  role: string;
  stopReason?: string;
  provider?: string;
  errorMessage?: string;
}): boolean {
  return (
    message.role === "assistant" &&
    message.stopReason === "error" &&
    message.provider === PROVIDER_ID &&
    typeof message.errorMessage === "string" &&
    AUTH_FAILURE_RE.test(message.errorMessage.trim())
  );
}

/**
 * Return a clearer message for a SenseNova auth failure, or undefined when the
 * message should be left exactly as pi produced it. The rewrite keeps the raw
 * text and avoids every substring pi's retry classifier treats as transient.
 */
export function clarifyAuthError(errorMessage: string): string | undefined {
  const trimmed = errorMessage.trim();
  if (!AUTH_FAILURE_RE.test(trimmed)) return undefined;
  return (
    `${PROVIDER_ID}: authentication failed (HTTP 401). SenseNova answers a missing, ` +
    "revoked or expired key with 401 code 16; this is a credential problem, not a quota " +
    "problem. Check the key at " +
    `${API_KEYS_URL}, then run /login ${PROVIDER_ID} or update SENSENOVA_API_KEY. ` +
    "If you pointed SENSENOVA_BASE_URL at a mirror or the .ai host, the key may belong to " +
    "the .cn account plane. Original message: " +
    errorMessage
  );
}

/**
 * Collapse a text-only parts array into a string. Anything else (a plain
 * string, an empty array, an image-bearing array, a malformed value) is returned
 * unchanged, so images fail loudly at the gateway instead of being silently
 * dropped. Pure.
 */
export function flattenTextParts(content: unknown): unknown {
  if (!Array.isArray(content) || content.length === 0) return content;
  const textOnly = content.every(
    (part) =>
      part !== null &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string",
  );
  if (!textOnly) return content;
  return (content as { text: string }[]).map((part) => part.text).join("");
}

/** Rewrite every message whose `content` is a text-only parts array. */
export function flattenMessageContent(
  payload: Record<string, any>,
): Record<string, any> | undefined {
  const messages = payload.messages;
  if (!Array.isArray(messages)) return undefined;
  let changed = false;
  const next = messages.map((message) => {
    if (!message || typeof message !== "object" || Array.isArray(message.content) === false) {
      return message;
    }
    const flat = flattenTextParts(message.content);
    if (flat === message.content) return message;
    changed = true;
    return { ...message, content: flat };
  });
  return changed ? { ...payload, messages: next } : undefined;
}

/** Drop `"content": null` on assistant turns (the cn-free `cleanBody` fix). */
export function dropNullAssistantContent(
  payload: Record<string, any>,
): Record<string, any> | undefined {
  const messages = payload.messages;
  if (!Array.isArray(messages)) return undefined;
  let changed = false;
  const next = messages.map((message) => {
    if (!message || typeof message !== "object" || message.role !== "assistant") return message;
    if (message.content !== null) return message;
    const { content: _drop, ...rest } = message;
    changed = true;
    return rest;
  });
  return changed ? { ...payload, messages: next } : undefined;
}

/** Merge each run of consecutive system messages into its first member. */
export function mergeSystemRuns(
  payload: Record<string, any>,
): Record<string, any> | undefined {
  const messages = payload.messages;
  if (!Array.isArray(messages)) return undefined;
  let changed = false;
  const next: Record<string, any>[] = [];
  for (const message of messages) {
    const prev = next[next.length - 1];
    if (
      message &&
      typeof message === "object" &&
      message.role === "system" &&
      prev &&
      prev.__sensenovaMergedSystem === true &&
      typeof prev.content === "string" &&
      typeof message.content === "string"
    ) {
      prev.content = `${prev.content}\n\n${message.content}`;
      changed = true;
      continue;
    }
    if (message && typeof message === "object" && message.role === "system") {
      const merged = { ...message, __sensenovaMergedSystem: true };
      next.push(merged);
      continue;
    }
    next.push(message);
  }
  if (!changed) return undefined;
  // The marker is internal; strip it before the payload leaves the process.
  for (const message of next) delete message.__sensenovaMergedSystem;
  return { ...payload, messages: next };
}

/**
 * Chain a sequence of payload transforms. Each transform returns a new payload
 * when it changes anything, or undefined to leave the input untouched. The
 * helper threads the result through the chain and returns undefined when no
 * transform produced a change, so the caller can skip the copy.
 */
export function applyTransforms(
  payload: Record<string, any>,
  transforms: readonly ((payload: Record<string, any>) => Record<string, any> | undefined)[],
): Record<string, any> | undefined {
  let current = payload;
  for (const transform of transforms) {
    const next = transform(current);
    if (next !== undefined) current = next;
  }
  return current === payload ? undefined : current;
}

/**
 * The single `before_provider_request` transform. Returns a new payload when a
 * change was made, otherwise undefined so the caller leaves the original
 * untouched. Pure and non-mutating.
 *
 * Order matters: flattening can turn a parts array into the empty string, and
 * the null-content pass only looks at assistant turns, so they are independent;
 * system merging runs last and only touches system messages.
 */
export function fixSensenovaPayload(
  payload: Record<string, any>,
): Record<string, any> | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  return applyTransforms(payload, [flattenMessageContent, dropNullAssistantContent, mergeSystemRuns]);
}
