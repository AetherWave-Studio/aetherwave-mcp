// Row 383: the music engine family is called AetherWave Audio (was AetherWave Music, row 379).
// Fails if the old name comes back anywhere a model or a user reads it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("tool text names the music engine AetherWave Audio", () => {
  const dist = readFileSync(new URL("../dist/index.js", import.meta.url), "utf8");
  assert.ok(dist.includes("AetherWave Audio"), "dist/index.js should name AetherWave Audio");
  assert.ok(!dist.includes("AetherWave Music"), "dist/index.js still says AetherWave Music");
});

test("README uses the new name outside the version history", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const head = readme.split("## Versioning")[0];
  assert.ok(!head.includes("AetherWave Music"), "README still says AetherWave Music above Versioning");
});
