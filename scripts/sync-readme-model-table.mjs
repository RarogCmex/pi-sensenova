#!/usr/bin/env node
/**
 * Regenerate the model table in README.md from catalog.ts.
 *
 * The README never hand-maintains counts: `npm run readme:check` fails when the
 * marker region differs from the catalog, so a catalog edit cannot ship with a
 * stale table.
 *
 *   node scripts/sync-readme-model-table.mjs          # rewrite the region
 *   node scripts/sync-readme-model-table.mjs --check  # exit 1 when stale
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const README = join(PKG_ROOT, "README.md");
const BEGIN = "<!-- MODELS:BEGIN -->";
const END = "<!-- MODELS:END -->";

const { CATALOG } = await import(join(PKG_ROOT, "catalog.ts"));

function effortCell(levels) {
  const mapped = Object.entries(levels)
    .filter(([, value]) => value !== null && value !== undefined)
    .map(([level, value]) => `${level}=${value}`);
  const hidden = Object.entries(levels)
    .filter(([, value]) => value === null)
    .map(([level]) => level);
  return mapped.join(", ") + (hidden.length > 0 ? ` (hidden: ${hidden.join(", ")})` : "");
}

function render() {
  const header =
    "| Id | Name | Input | Context window | Max output | Reasoning levels | Price |\n" +
    "|---|---|---|---|---|---|---|";
  const rows = CATALOG.map((entry) =>
    `| ${[
      `\`${entry.id}\``,
      entry.name,
      entry.input.join(", "),
      entry.contextWindow.toLocaleString("en-US"),
      entry.maxTokens.toLocaleString("en-US"),
      effortCell(entry.thinking.levels),
      "$0 (credits)",
    ].join(" | ")} |`,
  );
  return [header, ...rows].join("\n");
}

const current = readFileSync(README, "utf8");
const beginAt = current.indexOf(BEGIN);
const endAt = current.indexOf(END);
if (beginAt === -1 || endAt === -1 || endAt < beginAt) {
  console.error("sync-readme: MODELS markers not found in README.md");
  process.exit(1);
}

const next = `${BEGIN}\n${render()}\n${END}`;
const updated = current.slice(0, beginAt) + next + current.slice(endAt + END.length);

if (process.argv.includes("--check")) {
  if (updated === current) {
    console.log("readme: model table is in sync with catalog.ts");
    process.exit(0);
  }
  console.error("readme: model table is STALE — run `node scripts/sync-readme-model-table.mjs`");
  process.exit(1);
}

writeFileSync(README, updated);
console.log(`readme: wrote ${CATALOG.length} model rows`);
