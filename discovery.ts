/**
 * Live model discovery — the dynamic half of a semi-dynamic catalog.
 *
 * `GET /v1/models` requires a key (unauthenticated: 401 code 16, measured
 * 2026-11-26) and currently returns exactly the five chat ids in the catalog
 * plus the image-only `sensenova-u1.5-lite`. The overlay is deliberately
 * **additive** and **unknowns-only**: known ids keep their curated windows,
 * caps and prices, and a failed or empty listing leaves the baseline untouched
 * instead of emptying the picker.
 */

import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { CATALOG_BY_ID, EXCLUDED_ID_RE, EXCLUDED_MODELS } from "./catalog.ts";
import {
  unknownModelToModel,
  type DiscoveredLimits,
  type SensenovaModel,
} from "./models.ts";

/** One `GET /v1/models` row (live shape, 2026-11-26). */
export interface DiscoveredModel extends DiscoveredLimits {
  id: string;
  output?: string[];
}

interface ModelsResponse {
  data?: unknown[];
}

function modalityList(value: unknown): ("text" | "image")[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: ("text" | "image")[] = [];
  for (const item of value) {
    if (item === "text" || item === "image") out.push(item);
  }
  return out.length > 0 ? out : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

/** Pull the useful fields out of a `/v1/models` body. Pure, testable offline. */
export function parseListing(payload: unknown): DiscoveredModel[] {
  if (typeof payload !== "object" || payload === null) return [];
  const data = (payload as ModelsResponse).data;
  if (!Array.isArray(data)) return [];
  const out: DiscoveredModel[] = [];
  for (const raw of data) {
    if (typeof raw !== "object" || raw === null) continue;
    const row = raw as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id.trim() : "";
    if (!id) continue;
    out.push({
      id,
      contextLength: positiveInt(row.context_length),
      maxOutputLength: positiveInt(row.max_output_length),
      input: modalityList(row.input_modalities),
      output: Array.isArray(row.output_modalities)
        ? row.output_modalities.filter((m): m is string => typeof m === "string")
        : undefined,
    });
  }
  return out;
}

/**
 * "Known" means decided: registered OR deliberately excluded. Alias-normalised
 * by lowercase trim so a refresh cannot re-add an excluded id under a spelling
 * variant.
 */
export function isKnownId(id: string): boolean {
  const normalised = id.trim().toLowerCase();
  if (CATALOG_BY_ID.has(id) || Object.hasOwn(EXCLUDED_MODELS, id)) return true;
  for (const known of CATALOG_BY_ID.keys()) {
    if (known.toLowerCase() === normalised) return true;
  }
  for (const known of Object.keys(EXCLUDED_MODELS)) {
    if (known.toLowerCase() === normalised) return true;
  }
  return false;
}

/**
 * Keep only ids that can serve a coding agent: not already decided, not a
 * non-chat family by name, and with text output (an image-output row such as
 * `sensenova-u1.5-lite` is never a chat model).
 */
export function selectOverlayIds(rows: readonly DiscoveredModel[]): DiscoveredModel[] {
  return rows.filter(
    (row) =>
      !isKnownId(row.id) &&
      !EXCLUDED_ID_RE.test(row.id) &&
      (!row.output || row.output.includes("text")),
  );
}

export function buildOverlay(
  rows: readonly DiscoveredModel[],
  baseUrl: string,
): SensenovaModel[] {
  return selectOverlayIds(rows).map((row) => {
    const limits: DiscoveredLimits = {
      contextLength: row.contextLength,
      maxOutputLength: row.maxOutputLength,
      input: row.input,
    };
    return unknownModelToModel(row.id, baseUrl, limits);
  });
}

/** The effective key: stored credential first, then the env var (both trimmed). */
export function resolveKey(context: RefreshModelsContext): string | undefined {
  const stored = context.credential?.type === "api_key" ? context.credential.key?.trim() : undefined;
  if (stored) return stored;
  const env = process.env.SENSENOVA_API_KEY?.trim();
  return env || undefined;
}

/**
 * `fetchModels` implementation. Never throws: returning `[]` leaves the curated
 * baseline (and any previously persisted overlay) untouched, so an offline start
 * degrades to "static catalog" instead of "broken provider". The listing needs a
 * credential; without one there is nothing to fetch.
 */
export async function fetchSensenovaModels(
  baseUrl: string,
  context: RefreshModelsContext,
  timeoutMs = 8_000,
): Promise<SensenovaModel[]> {
  if (!context.allowNetwork || context.signal.aborted) return [];
  const key = resolveKey(context);
  if (!key) return [];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  context.signal.addEventListener("abort", onAbort, { once: true });

  try {
    const url = `${baseUrl.replace(/\/+$/, "")}/models`;
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${key}` },
      signal: controller.signal,
    });
    if (!response.ok) return [];
    return buildOverlay(parseListing(await response.json()), baseUrl);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    context.signal.removeEventListener("abort", onAbort);
  }
}
