// Row 359 (2026-12-13): no supplier name reaches a member or a model through this package.
// The fixtures are the live public /api/image/models and /api/video/models responses read
// 2026-12-13, which still carried apiProvider / kieModel / atlasModel and supplier text.
// Run: npm test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { SUPPLIER_TEXT, neutralModelList, neutralPayload, upscaleEngineSchema, upscaleEngineToRoute } from "../dist/neutral.js";

const load = async (name) => JSON.parse(await readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const FIXTURES = ["image-models-2026-12-13.json", "video-models-2026-12-13.json"];

/** Fields that only describe price or capability: they must come through byte for byte. */
const KEPT = [
  "credits", "editCredits", "i2iCredits", "fallbackCredits", "duration", "aspectRatio", "resolution",
  "imageSupport", "requiresImage", "requiresVideo", "requiresAudio", "maxReferenceImages", "outputCount",
  "outputCountI2I", "outputCountByQuality", "supportsImageEdit", "aspectRatioOptions", "resolutionOptions",
  "qualityOptions", "fallbackCapabilities", "fallbackMaxDuration", "audioOption", "audioOutput", "estimatedTime",
];

/** Every string in a value, with model ids (the object keys under `models`) left out on purpose. */
function strings(o, out = []) {
  if (typeof o === "string") out.push(o);
  else if (Array.isArray(o)) o.forEach((v) => strings(v, out));
  else if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) { out.push(k); strings(v, out); }
  return out;
}

for (const name of FIXTURES) {
  test(`${name}: the live response named suppliers (the guard is not testing an empty case)`, async () => {
    const raw = await load(name);
    const leaks = strings(raw.models ? Object.values(raw.models) : raw).filter((s) => SUPPLIER_TEXT.test(s));
    assert.ok(leaks.length > 10, `expected supplier text in the fixture, found ${leaks.length}`);
  });

  test(`${name}: after the guard, no field or text names a supplier`, async () => {
    const out = neutralModelList(await load(name));
    const leaks = strings(Object.values(out.models)).filter((s) => SUPPLIER_TEXT.test(s));
    assert.deepEqual(leaks, []);
  });

  test(`${name}: every model id, price and capability is unchanged`, async () => {
    const raw = await load(name);
    const out = neutralModelList(await load(name));
    assert.equal(out.success, raw.success);
    assert.deepEqual(Object.keys(out.models), Object.keys(raw.models));
    let compared = 0;
    for (const [id, m] of Object.entries(raw.models)) {
      for (const f of KEPT) {
        if (f in m) {
          assert.deepEqual(out.models[id][f], m[f], `${id}.${f} changed`);
          compared++;
        }
      }
    }
    console.log(`# ${name}: ${Object.keys(raw.models).length} models, ${compared} price/capability fields compared, 0 changed`);
    assert.ok(compared > 100);
  });
}

test("display names keep their meaning with the supplier word removed", () => {
  const out = neutralModelList({ models: { a: { name: "Atlas Image Upscale" }, b: { name: "BytePlus Video Upscale (4K)" }, c: { name: "Seedance 2.0" } } });
  assert.deepEqual(out.models, { a: { name: "Image Upscale" }, b: { name: "Video Upscale (4K)" }, c: { name: "Seedance 2.0" } });
});

test("get_job raw: supplier fields dropped, result urls and state kept", () => {
  const out = neutralPayload({ state: "success", kieTaskId: "k1", data: { fallbackProvider: "fal", video: { url: "https://media.example/v.mp4" } }, apiProvider: "kie" });
  assert.equal(out.state, "success");
  assert.equal(out.data.video.url, "https://media.example/v.mp4");
  assert.ok(!("apiProvider" in out) && !("fallbackProvider" in out.data));
});

test("upscale engine: neutral names shown, old names still accepted", () => {
  assert.equal(upscaleEngineSchema.parse("standard"), "standard");
  assert.equal(upscaleEngineSchema.parse("extended"), "extended");
  assert.equal(upscaleEngineSchema.parse("atlas"), "standard");
  assert.equal(upscaleEngineSchema.parse("BytePlus"), "extended");
  assert.throws(() => upscaleEngineSchema.parse("turbo"));
  assert.equal(upscaleEngineToRoute("standard"), "atlas");
  assert.equal(upscaleEngineToRoute("extended"), "byteplus");
});

/* 0.7.4: the two Music Studio card names the MCP's engines carry (Andrew 12-31 row 632 answer 5, card names kept;
 * 01-01 row 650, the card names approved; platform #3179 lifts the same exact names in its row 379 guard). Tracks
 * already return them in engineName. ONLY the exact names are lifted: a version ("Treblo v3"), a route ("via fal") and
 * every other supplier, the premium engine's maker included, are still caught. */
const CARD_NAMES = /(?<![\w/.:-])(?:Treblo|Stable Audio)(?![\w-]|\s+v?\d)/g;

test("the card-name lift is exact", () => {
  assert.ok(!SUPPLIER_TEXT.test("Treblo and Stable Audio".replace(CARD_NAMES, "X")));
  for (const s of ["Treblo v3", "Stable Audio via fal", "mozart", "suno.com"]) assert.ok(SUPPLIER_TEXT.test(s.replace(CARD_NAMES, "X")), s);
});

test("what ships (dist, README) names no supplier outside the guard itself", async () => {
  const files = (await readdir(new URL("../dist/", import.meta.url))).filter((f) => f.endsWith(".js") && f !== "neutral.js");
  const hits = [];
  for (const f of [...files.map((f) => `../dist/${f}`), "../README.md"]) {
    const text = await readFile(new URL(f, import.meta.url), "utf8");
    text.split("\n").forEach((line, i) => { if (SUPPLIER_TEXT.test(line.replace(CARD_NAMES, "X"))) hits.push(`${f}:${i + 1}: ${line.trim().slice(0, 120)}`); });
  }
  assert.deepEqual(hits, []);
});

test("row 379: music engine names are cut from names and notes", () => {
  const out = neutralModelList({ models: { V6: { name: "Suno V6", note: "served by Suno", credits: 20 }, h: { name: "MiniMax Hailuo 2.3" } } });
  assert.deepEqual(out.models, { V6: { name: "V6", credits: 20 }, h: { name: "Hailuo 2.3" } });
  for (const w of ["Suno", "Treblo", "Mureka", "MiniMax", "Stable Audio", "Mozart"]) assert.ok(SUPPLIER_TEXT.test(w), w);
});
