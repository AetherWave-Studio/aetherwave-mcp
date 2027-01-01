// 0.7.2 (2027-01-01): the music and mastering prices in the tool text come from ONE table (src/prices.ts) and a
// live check (scripts/check-prices.mjs, run inside the audit) fails when the platform charges something else.
// Measured on prod 2027-01-01 ~14:10Z with the audit key (read only, 0 credits): aw-standard pressCredits 15,
// aw-instrumental 10 (minAge 18; the key's account has not confirmed 18+, so its instrumental goes to Studio),
// oldEngineCard.priceText "20 cr · 2 songs"; /api/mastering/price credits 20 with the holiday promo open until
// 2027-01-02T06:59:59Z, and server/mastering-promo.ts makes it 80 from 07:00:00Z. On master the tool said Standard
// 14, Instrumental 11 and mastering 20.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PRICES, FREE_MASTERING_PLANS } from "../dist/prices.js";
import { priceDrift } from "../scripts/check-prices.mjs";

const dist = readFileSync(new URL("../dist/index.js", import.meta.url), "utf8");
const slice = (name) => {
  const at = dist.indexOf(`"${name}"`);
  assert.ok(at > 0, name + " not registered");
  return dist.slice(at, dist.indexOf("async (args)", at));
};

test("the table holds the prices the platform charges on 2027-01-02", () => {
  assert.deepEqual({ ...PRICES }, { studio: 12, instrumental: 9, earlier: 20, mastering: 80 }); // 0.7.3: platform #3166
  assert.deepEqual([...FREE_MASTERING_PLANS], ["Artist", "Producer", "Mogul", "Ultimate"]);
});

test("generate_music reads its prices from the table and says Studio, not Standard", () => {
  const t = slice("aetherwave_generate_music");
  assert.ok(!/\b14 credits|\b11 credits/.test(t), "old Standard/Instrumental prices still in the text");
  assert.ok(!/\bStandard\b/.test(t), "still calls the Studio engine Standard");
  assert.ok(t.includes("PRICES.studio") && t.includes("PRICES.instrumental") && t.includes("PRICES.earlier"), "a price is typed, not read from the table");
  assert.ok(!/\(20 credits/.test(t), "an earlier-engine 20 is typed, not read from the table");
  assert.ok(t.includes("confirmed it is 18 or over"), "does not say Instrumental needs the 18+ confirmation");
});

test("master_audio says 80 from January 2 and names the free plans from the table", () => {
  const t = slice("aetherwave_master_audio");
  assert.ok(!t.includes("Cost: 20 credits per track"), "still quotes 20 credits");
  assert.ok(t.includes("PRICES.mastering") && t.includes("January 2, 2027"), "mastering price not from the table or no date");
  assert.ok(t.includes("FREE_MASTERING_PLANS"), "free plans typed, not read from the table");
});

const live = (over = {}) => ({
  models: {
    models: [{ id: "aw-standard", pressCredits: PRICES.studio }, { id: "aw-instrumental", pressCredits: PRICES.instrumental }],
    oldEngineCard: { priceText: "20 cr · 2 songs" },
    ...(over.models || {}),
  },
  mastering: { credits: 80, freePlans: ["artist", "producer", "mogul", "ultimate"], promo: null, ...(over.mastering || {}) },
});

test("priceDrift: all match -> no lines", () => {
  const l = live();
  assert.deepEqual(priceDrift(PRICES, FREE_MASTERING_PLANS, l.models, l.mastering), []);
});

test("priceDrift: a changed music price is reported", () => {
  const l = live({ models: { models: [{ id: "aw-standard", pressCredits: 15 }, { id: "aw-instrumental", pressCredits: PRICES.instrumental }] } });
  const d = priceDrift(PRICES, FREE_MASTERING_PLANS, l.models, l.mastering);
  assert.equal(d.length, 1);
  assert.match(d[0], /aw-standard: live 15, tool says 12/);
});

test("priceDrift: earlier engine, missing card and free-plan changes are reported", () => {
  const l = live({ models: { models: [{ id: "aw-standard", pressCredits: PRICES.studio }], oldEngineCard: { priceText: "25 cr · 2 songs" } }, mastering: { freePlans: ["producer"] } });
  const d = priceDrift(PRICES, FREE_MASTERING_PLANS, l.models, l.mastering).join("\n");
  assert.match(d, /aw-instrumental: no pressCredits/);
  assert.match(d, /earlier engine: live 25/);
  assert.match(d, /free plans/);
});

test("priceDrift: mastering is compared only once the promo has closed", () => {
  const open = live({ mastering: { credits: 20, promo: { endsAt: "2027-01-02T06:59:59Z" } } });
  assert.deepEqual(priceDrift(PRICES, FREE_MASTERING_PLANS, open.models, open.mastering, new Date("2027-01-01T14:00:00Z")), []);
  const stale = live({ mastering: { credits: 20, promo: null } });
  assert.match(priceDrift(PRICES, FREE_MASTERING_PLANS, stale.models, stale.mastering).join(), /mastering: live 20, tool says 80/);
});
