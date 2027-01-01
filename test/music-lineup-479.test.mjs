// Row 479 / 383: since 2026-12-23 18:54Z a new song sent to /api/generate-music runs on the AetherWave Audio
// line-up (server/music-lineup-bridge.ts): Standard 14 credits or Instrumental 11, ONE track, the model id ignored,
// unless a tuning option is set (then the earlier engine: 20 credits, two tracks). Measured on prod 12-23 19:5xZ:
// job awl.318babd43bebb8a3acf0991b returned 1 track, engineModel aw-standard. Fails if the tool text goes back
// to promising two tracks at 20 credits for every call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const dist = readFileSync(new URL("../dist/index.js", import.meta.url), "utf8");
const at = dist.indexOf('"aetherwave_generate_music"');
const tool = dist.slice(at, dist.indexOf("async (args)", at));

test("generate_music text states the line-up prices and one track", () => {
  assert.ok(at > 0, "generate_music not registered");
  // 0.7.2: the figures come from src/prices.ts (test/prices-072 pins them); Standard is called Studio since 12-23
  assert.ok(/AetherWave Audio Studio: " \+ \w+\.studio \+ " credits, ONE track|AetherWave Audio Studio: \d+ credits, ONE track/.test(tool), "Studio price/track count missing");
  assert.ok(/AetherWave Audio Instrumental \(" \+ \w+\.instrumental \+ " credits, ONE track|AetherWave Audio Instrumental \(\d+ credits, ONE track/.test(tool), "Instrumental price/track count missing");
  assert.ok(!tool.includes("Returns two tracks per submission"), "still promises two tracks on every call");
  assert.ok(!tool.includes("All cost the same 20 credits"), "still says every call costs 20");
});

test("each tuning option says it switches to the earlier engine", () => {
  for (const k of ["styleWeight", "weirdnessConstraint", "audioWeight", "negativeTags"]) {
    const i = tool.indexOf(k + ":");
    assert.ok(i > 0, k + " missing");
    assert.ok(tool.slice(i, i + 700).includes("earlier engine"), k + " does not say it switches engine");
  }
});
