# pi-sensenova

SenseNova (商汤日日新) provider for the [pi coding agent](https://docs.pi.dev).
Native `createProvider` plugin over `https://token.sensenova.cn/v1`, registered
as `sensenova`.

```bash
node scripts/link-pi.mjs     # once: link the installed pi's own packages
npm run check                # typecheck + offline tests
pi install <this-directory>  # or: pi install github:…/pi-sensenova
/login sensenova             # stores the key, or export SENSENOVA_API_KEY
```

Auth: `SENSENOVA_API_KEY`, or `/login sensenova`. The login probe is free by
construction — an impossible model id answers `404 model is not found` for a
valid key and `401 Forbidden` for a dead one, so a bad key is rejected before it
is stored. Override the endpoint with `SENSENOVA_BASE_URL` (a proxy or mirror;
the `.ai` host is a separate account plane and its `.cn` keys are rejected
there, measured 2026-11-26).

## Models

Generated from `catalog.ts` by `npm run readme:check` — do not hand-edit between
the markers.

<!-- MODELS:BEGIN -->
| Id | Name | Input | Context window | Max output | Reasoning levels | Price |
|---|---|---|---|---|---|---|
| `sensenova-6.8-flash-lite` | SenseNova 6.8 Flash Lite | text, image | 262,144 | 65,536 | off=none, minimal=minimal, low=low, medium=medium, high=high, xhigh=xhigh, max=max | $0 (credits) |
| `sensenova-6.8-flash` | SenseNova 6.8 Flash | text, image | 262,144 | 131,072 | off=none, minimal=minimal, low=low, medium=medium, high=high, xhigh=xhigh, max=max | $0 (credits) |
| `deepseek-flash` | DeepSeek Flash | text | 1,048,576 | 393,216 | off=none, minimal=minimal, low=low, medium=medium, high=high, xhigh=xhigh, max=max | $0 (credits) |
| `kimi-k3` | Kimi K3 | text | 1,048,576 | 1,048,576 | off=none, minimal=minimal, low=low, medium=medium, high=high, xhigh=xhigh, max=max | $0 (credits) |
| `glm-5.3` | GLM-5.3 | text | 1,048,576 | 131,072 | low=low, high=high, max=max (hidden: off, minimal, medium, xhigh) | $0 (credits) |
<!-- MODELS:END -->

**Reading the table.**

- `contextWindow` is the vendor listing's `context_length`
  (`GET /v1/models`, 2026-11-26). It was **not** verified by an oversized-prompt
  rejection (deliberately not run during research); see *Not verified*.
- `maxTokens` is the **measured** chat output ceiling from the free cap-oracle
  (`max_tokens=99999999` → 400 naming `[1, N]`, 2026-11-26). The listing's
  `max_output_length` understates flash / deepseek-flash / kimi-k3 by 2× / 6× /
  16× and is not used.
- Cost is `$0` for every row: the Token Plan is a public beta billed in credits
  (积分) with no published exchange rate. No credits are ever fed into
  `ModelCost`; a zero plus a caveat is the honest value.

## Thinking

`reasoning_effort` is real and per-model; the legal sets were measured with an
invalid enum (the 400 lists the accepted values) on 2026-11-26.

| Model | Vendor-legal `reasoning_effort` | pi `off` behaviour |
|---|---|---|
| sensenova-6.8-flash-lite | none, minimal, low, medium, high, xhigh, max | maps to `none` |
| sensenova-6.8-flash | none, minimal, low, medium, high, xhigh, max | maps to `none` |
| deepseek-flash | none, minimal, low, medium, high, xhigh, max, ultra | maps to `none` |
| kimi-k3 | none, minimal, low, medium, high, xhigh, max | maps to `none` |
| glm-5.3 | **low, high, max** (forced thinker) | hidden; a programmatic `off` clamps up to `low` |

`glm-5.3` rejects `none`/`minimal`/`medium`/`xhigh` with 400, so its map marks
those levels `null`: they disappear from pi's picker and `off` clamps upward to
`low` instead of sending an illegal token. A behavioural readout confirmed the
switch is honoured on glm-5.3 (reasoning tokens: low=2, default/max≈7, high=10
under an 8-token ceiling, 2026-11-26); the other models' level sets are measured
by enumeration, not by per-level behavioural comparison.

Unknown ids discovered from the live listing get `reasoning: false` and **no**
thinking map — an unmeasured id is never sent a thinking parameter.

## Surfaces

Three states, each dated.

| Surface | State | Evidence / reason |
|---|---|---|
| `POST /v1/chat/completions` | **registered** | All five ids' cap ranges measured free (2026-11-26); glm-5.3 streaming/tool round-trip re-verified by `live/check.ts` (2026-11-26). This is the surface the plugin registers. |
| `POST /v1/responses` | exists, deliberately not registered | Route proven by the impossible-id JSON envelope and by real-id 200s on glm-5.3 (reasoning item) and flash-lite (a cap probe that was unexpectedly accepted). Third-party reports say non-default effort levels are ignored; the 429 dialect differs (`type:"invalid_request_error"`). Tool/thinking matrix not measured. |
| `POST /v1/messages` | exists, deliberately not registered | Anthropic-shaped 200 for glm-5.3 (thinking block, `output_tokens_details.thinking_tokens`). pi's Anthropic adapter authenticates with `x-api-key`; this gateway was measured with `Authorization: Bearer` only, so header compatibility is unverified. |
| `POST /v1/images/generations`, `/images/edits` | exists, deliberately not added | Separate synchronous image API; `sensenova-u1.5-lite` outputs images and is not a chat model (404 on chat, 2026-11-26). Actual image generation was not run. |

House priority is Responses-first; this plugin pins chat because chat is the
only surface with a measured per-model capability matrix. The deviation is
recorded here, in `provider.ts`, and dated.

## Not registered

| Id | Reason |
|---|---|
| sensenova-u1.5-lite | image-output model; `/v1/chat/completions` answers `404 model is not found` (2026-11-26) |
| deepseek-v4-flash | present in the 2026-11-21 catalog, absent from `GET /v1/models` on 2026-11-26 |
| glm-5.2 | retired between 2026-11-17 and 2026-11-20 (`matched user group has no available model instance`) |
| sensenova-6.7-flash-lite | retired; absent from the live listing 2026-11-26 |
| sensenova-u1-fast | retired; absent from the live listing 2026-11-26 |
| deepseek-v4-pro | absent from the live listing 2026-11-26 |
| deepseek-v4.1-flash | absent from the live listing 2026-11-26 |

`EXCLUDED_MODELS` makes "known" mean registered ∪ excluded, so a live refresh
cannot re-add a decided id under a spelling variant. An unknown id from the
listing joins the overlay with zero cost, `reasoning: false`, family-guessed
windows and no price.

## Request-shape fixes (`before_provider_request`)

The reference plugins report stricter body validation than OpenAI. Measured
2026-11-26: an arbitrary unknown field, the `developer` role and
`response_format:{type:"json_object"}` were all **accepted** (200), so there is
no blanket field-stripping pass. Three narrow transforms ship:

1. flatten a text-only parts array in any message to a string;
2. drop `"content": null` on assistant turns;
3. merge consecutive system messages into their first member.

Every transform is asserted byte-for-byte in `test/wire-format.test.ts`, which
drives pi's real completions adapter with a throwing `fetch`.

## Compat flags

Pinned in `models.ts`, each backed by a measurement:

- `maxTokensField: "max_tokens"` — the cap-oracle 400 names `param:"max_tokens"`
  and the range; `max_completion_tokens` was never validated on kimi-k3 (the
  probe hit a 429 first), so it is not sent.
- `thinkingFormat: "openai"`, `supportsReasoningEffort: true` — top-level
  `reasoning_effort`.
- `supportsDeveloperRole: false` — accepted live but behavioural equivalence to
  `system` is unverified; `system` is certain.
- `supportsStore: false`, `supportsLongCacheRetention: false` — undocumented;
  the second suppresses a field pi would otherwise send.
- `requiresNonNullAssistantContent: true` — pi then emits `""` rather than
  `null` on tool-call-only assistant turns.
- `requiresReasoningContentOnAssistantMessages: true` **on deepseek-flash only**
  — documented requirement for DeepSeek history with tools (hu3rror ADR 0001
  pins the same); not behaviourally measured here, but the extra field is the
  low-risk side because unknown fields were accepted.

## Errors

- A 401 code-16 body is rewritten in `message_end` into a sentence naming the
  credential cause, the plan page, `/login sensenova` and the base-URL override,
  while preserving the original text. Tests run it through pi's real
  `isRetryableAssistantError` / `isContextOverflow` (it stays non-retryable and
  does not trigger compaction). In the TUI a deduped `turn_end` help entry adds
  the same hint; print mode (`pi -p`) gets only the rewritten bubble.
- Rate limits: the recorded body is `{"message":"inference exceeds tpm/rpm
  limit","type":"rate_limit_error",...}` with `type`/`code` varying by surface.
  pi's own retry catalog already matches `rate.?limit`, so no rewrite ships.
  **Entitlement exhaustion** (`FREE_QUOTA_EXHAUSTED` / `token plan entitlement
  exhausted`, seen in third-party analyses but not captured in the recorded
  ledger) is *not* rewritten — no measured body exists, so no classifier claim is
  made.

## Verification log

Offline, 2026-11-26: `npm run typecheck` clean against pi 1.6.1 / pi-ai 1.6.1;
`npm test` green (**86 tests**, wire-format across all five ids × every thinking
level, real pi classifiers, fake-pi entry). The no-network preload replaces
`globalThis.fetch` with a throwing stub for the whole suite.

Live, 2026-11-26 (`npm run live`, spend $0, key fingerprint `8efbcdacae92`):

| Check | Result |
|---|---|
| A listing vs catalog | PASS — six ids, no stale catalog id, no overlay candidate |
| B thinking off (`none`) | SKIP — wire field captured as `reasoning_effort:"none"`, but the gateway answered 429 before inference in every attempt |
| C thinking low | PASS — glm-5.3 streamed 11 reasoning chars, `usage.reasoning=8` under `max_tokens=8` |
| D tool round-trip | PASS — one `toolcall_end`, `stopReason=toolUse` |
| E1 user parts array | PASS — flattened to a string and accepted (200) |
| E2 two system messages | SKIP — both variants 429 before inference |
| E3 assistant null content | SKIP — both the raw `content:null` control and the fixed body (`null` dropped + reverse `reasoning_content:""`) were 429 before inference in the final run, so neither the gateway's rule nor the fix's acceptance is ledgered; an earlier run accepted the fixed body with 200, so the fix path is plausible but unproven here |
| F auth failure | PASS — garbage key → 401 `{"code":16,"message":"Forbidden"}`; rewrite stays non-retryable and non-overflow |
| G cap oracles | PASS — glm-5.3 `[1,131072]`, flash `[1,131072]`, deepseek-flash `[1,393216]`, kimi-k3 `[1,1048576]` all named by free 400s, matching the catalog |
| H oversized prompt | PASS (rejected) — ~375k-token prompt → HTTP 400 `{"error":{"message":"inference request is invalid","type":"invalid_request_error","code":"400"}}`: no ceiling and no context wording |

The account plane hit its TPM/RPM wall during the run (`inference exceeds
tpm/rpm limit`, no `Retry-After`), which is why the accepted-generation checks
are intermittent; the designed-to-reject probes (cap oracle, auth) kept
answering through the wall, matching the research finding that validation runs
before rate accounting. Every call is itemized in
`research/providers/sensenova/raw/build-ledger.json`; pricing fields are 0, so
the derived cost is $0.000000 (credits are not USD and no provider counter
exists).

Real-pi pass, 2026-11-26 (isolated `$HOME`, spend $0): `pi install <this dir>`
succeeds; with `SENSENOVA_API_KEY` set, `pi --list-models` shows all five
`sensenova` rows with the catalog's context/output/thinking/image metadata; a
print-mode run (`pi --model sensenova/glm-5.3 -p hi --no-session --no-tools`) with
a garbage key prints the rewritten auth sentence verbatim and exits 1, proving
the transient rewrite survives print mode (the trap a `turn_end` entry would
break). Without a credential the provider stays hidden, as expected for an
unauthenticated API-key provider.

Research probes, 2026-11-26 (free, recorded in
`research/providers/sensenova/raw/`): 18/20 keys alive and one entitlement
plane; six-id listing; per-model reasoning sets; per-model output caps; surface
existence envelopes; three bounded glm-5.3 generations proving the thinking
switch changes the reasoning budget; no accepted generation over 8 output tokens.

## Not verified

- **Context windows**: the listing's `context_length` values remain hypotheses.
  The one oversized-prompt probe (`live/check.ts` H, 2026-11-26) was rejected
  with an opaque `inference request is invalid` body that names neither a
  ceiling nor a token count, so it did not settle the window (and cannot tell
  token-count rejection from a request-size limit).
- **Overflow wording**: the measured oversized rejection is generic, so there
  is no identifiable pattern to normalize. pi's built-in overflow matcher does
  not recognise it, which means auto-compaction likely does not fire on this
  gateway until a future recording shows a specific wording. No speculative
  rewrite ships — rewriting every `inference request is invalid` into
  `context_length_exceeded` would compact on unrelated payload errors.
- **Shared prompt+output budget**: the free cap-oracle bounds `max_tokens` alone
  (`[1, N]`); whether the gateway also enforces `prompt_tokens + max_tokens ≤
  context_length` was not measured. pi omits `max_tokens` unless the caller sets
  one (agent default is 0), so ordinary turns are unaffected; a user-configured
  ceiling near the compaction boundary is the case to watch.
- **`reasoning_effort:"none"` behavioural effect**: legality is measured (the
  enum 400 lists `none`), and the bytes are asserted, but every live attempt to
  generate with it was throttled before inference; no `reasoning_tokens=0`
  readout exists outside glm-5.3's level sweep.
- **Multiple-system-message handling**: both raw and merged variants were
  throttled before inference; the merge ships on the reference plugins' report
  plus the offline wire assertion, not on a live acceptance.
- **`assistant.content:null` rule**: the fixed variant was accepted once; the
  raw null control was throttled, so the gateway's own rejection wording is
  unknown.
- **Streaming usage**: verified in check C (usage parsed from the SSE stream).
  Finish reasons are verified (`length`, `toolUse`).
- **Messages / Responses surfaces**, image generation, the `.ai` host, and
  per-level thinking behaviour beyond glm-5.3.

## Development

```bash
node scripts/link-pi.mjs       # link the installed pi's packages (gitignored)
npm run check                  # typecheck + offline suite
npm run live                   # explicit, key-gated, spend-$0 harness
npm run live -- --ledger path  # also write the machine-readable ledger
npm run readme:check           # fail if the model table drifted from catalog.ts
```

`secret.env` is gitignored from the first commit; the harness reads it only as a
dev convenience and prints `sha256[:12]` fingerprints, never key material.
