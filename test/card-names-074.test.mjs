// 0.7.4 (2027-01-01, row 650): the music engines carry the names their Music Studio cards show. Read on prod
// 2027-01-01 with the audit key (GET /api/music-engines/models, 0 credits): aw-premium "AetherWave Audio" (40 credits,
// 2 songs), aw-standard "Treblo" (12, 1 song), aw-instrumental "Stable Audio" (9, 1 song, minAge 18). 0.7.3 called the
// 12 and 9 credit engines "AetherWave Audio Studio" and "AetherWave Audio Instrumental", names no card has, so during
// the AetherWave Audio launch a model reading the tool would tell a user the premium engine runs over the MCP. It
// does not (platform API-key guard #2726). The README also still quoted 15 and 10 after 0.7.3 moved the table to 12
// and 9; the README checks below fail on that.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PRICES, ENGINE_NAMES } from "../dist/prices.js";
import { nameDrift } from "../scripts/check-prices.mjs";

const dist = readFileSync(new URL("../dist/index.js", import.meta.url), "utf8");
const at = dist.indexOf('"aetherwave_generate_music"');
const tool = dist.slice(at, dist.indexOf("async (args)", at));
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const head = readme.split("## Versioning")[0];

test("the names are the cards' names", () => {
  assert.deepEqual({ ...ENGINE_NAMES }, { studio: "Treblo", instrumental: "Stable Audio", premium: "AetherWave Audio" });
});

test("generate_music never calls the engines AetherWave Audio Studio or Instrumental, and says the premium engine is site only", () => {
  assert.ok(at > 0, "generate_music not registered");
  assert.ok(!/AetherWave Audio (Studio|Instrumental)/.test(tool), "old engine names still in the tool text");
  assert.ok(!/\bon Studio\b|\bStudio or Instrumental\b|Studio\/Instrumental/.test(tool), "a bare Studio / Instrumental engine name is left");
  assert.ok(tool.includes("ENGINE_NAMES.studio") && tool.includes("ENGINE_NAMES.instrumental") && tool.includes("ENGINE_NAMES.premium"), "a name is typed, not read from the table");
  assert.ok(tool.includes("cannot be reached through this tool") && tool.includes("music-studio.html"), "does not say the premium engine is Music Studio only");
});

test("README music lines quote the table's prices and the card names", () => {
  assert.ok(!/AetherWave Audio (Studio|Instrumental)/.test(head), "README still says AetherWave Audio Studio / Instrumental");
  const row = head.split("\n").find((l) => l.startsWith("| `aetherwave_generate_music`"));
  assert.ok(row, "no generate_music row in the tool table");
  assert.ok(row.includes(`${ENGINE_NAMES.studio} (${PRICES.studio} cr)`) && row.includes(`${ENGINE_NAMES.instrumental} (${PRICES.instrumental} cr`), "tool table row: " + row);
  assert.ok(row.includes(`(${PRICES.earlier} cr, two tracks)`), "tool table row: earlier engine price");
  const sec = head.slice(head.indexOf("### `aetherwave_generate_music`"));
  const para = sec.split("\n").find((l) => l.startsWith("Music generation"));
  assert.ok(para.includes(`${ENGINE_NAMES.studio} (${PRICES.studio} credits, one track)`) && para.includes(`${ENGINE_NAMES.instrumental} (${PRICES.instrumental} credits, one track)`), "section paragraph: " + para.slice(0, 200));
  assert.ok(para.includes(`(${PRICES.earlier} credits, two tracks`), "section paragraph: earlier engine price");
});

test("nameDrift: all match -> none; a renamed card and a missing card are reported", () => {
  const models = (over = {}) => ({ models: [{ id: "aw-standard", name: "Treblo" }, { id: "aw-instrumental", name: "Stable Audio" }, { id: "aw-premium", name: "AetherWave Audio" }].map((m) => ({ ...m, ...(over[m.id] || {}) })) });
  assert.deepEqual(nameDrift(ENGINE_NAMES, models()), []);
  assert.match(nameDrift(ENGINE_NAMES, models({ "aw-standard": { name: "Studio" } })).join(), /aw-standard: card says Studio, tool says Treblo/);
  assert.match(nameDrift(ENGINE_NAMES, { models: [] }).join("\n"), /aw-premium: no name/);
});
