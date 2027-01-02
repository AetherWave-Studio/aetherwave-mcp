#!/usr/bin/env node
/**
 * PRICE DRIFT CHECK (0.7.2). Exits 1 when a music or mastering price in the tool text (dist/prices.js, built from
 * src/prices.ts) differs from what the live platform charges. Read only: two GETs, 0 credits.
 *
 *   GET /api/music-engines/models  -> aw-standard.pressCredits (Studio), aw-instrumental.pressCredits,
 *                                     oldEngineCard.priceText (the earlier engine, "20 cr · 2 songs")
 *   GET /api/mastering/price       -> credits and freePlans (while the holiday promo is open the list price is the
 *                                     pre-January-2 figure, so the mastering number is compared only once it closes)
 *
 * Run by scripts/audit-tools.mjs before every release and in the weekly audit; also `npm run check:prices`.
 * Key: AETHERWAVE_API_KEY, else STUDIO_ART_API_KEY from the platform .env (never printed).
 */
import fs from "node:fs";
import { PRICES, FREE_MASTERING_PLANS, ENGINE_NAMES } from "../dist/prices.js";

const BASE = process.env.AETHERWAVE_BASE_URL || "https://aetherwavestudio.com";
function envKey() {
  if (process.env.AETHERWAVE_API_KEY) return process.env.AETHERWAVE_API_KEY;
  try {
    const env = fs.readFileSync(process.env.PLATFORM_ENV || "E:/Gits/AI-Record-Label-Maker/.env", "utf8");
    const m = env.match(/^STUDIO_ART_API_KEY=(.*)$/m);
    return m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
  } catch {
    return "";
  }
}

/** Pure: compare the table with the two live answers. Returns a list of drift lines (empty = all match). */
export function priceDrift(prices, freePlans, models, mastering, now = new Date()) {
  const out = [];
  const list = Array.isArray(models?.models) ? models.models : [];
  const press = (id) => list.find((m) => m.id === id)?.pressCredits;
  const want = [["studio", "aw-standard"], ["instrumental", "aw-instrumental"]];
  for (const [k, id] of want) {
    const live = press(id);
    if (typeof live !== "number") out.push(`${id}: no pressCredits in the live model list (tool says ${prices[k]})`);
    else if (live !== prices[k]) out.push(`${id}: live ${live}, tool says ${prices[k]}`);
  }
  const old = Number.parseInt(String(models?.oldEngineCard?.priceText ?? ""), 10);
  if (!Number.isFinite(old)) out.push(`earlier engine: no price in oldEngineCard.priceText (tool says ${prices.earlier})`);
  else if (old !== prices.earlier) out.push(`earlier engine: live ${old}, tool says ${prices.earlier}`);
  if (typeof mastering?.credits !== "number") out.push("mastering: no credits in /api/mastering/price");
  else {
    const promoOpen = mastering.promo && Date.parse(mastering.promo.endsAt) >= now.getTime();
    if (!promoOpen && mastering.credits !== prices.mastering) out.push(`mastering: live ${mastering.credits}, tool says ${prices.mastering}`);
  }
  const livePlans = (Array.isArray(mastering?.freePlans) ? mastering.freePlans : []).map((p) => String(p).toLowerCase()).sort().join(",");
  const ourPlans = freePlans.map((p) => p.toLowerCase()).sort().join(",");
  if (livePlans !== ourPlans) out.push(`mastering free plans: live [${livePlans}], tool says [${ourPlans}]`);
  return out;
}

/** Pure (0.7.4): the engine names the tool text uses against each card's live `name`. Returns drift lines. */
export function nameDrift(names, models) {
  const out = [];
  const list = Array.isArray(models?.models) ? models.models : [];
  for (const [k, id] of [["studio", "aw-standard"], ["instrumental", "aw-instrumental"], ["premium", "aw-premium"]]) {
    const live = list.find((m) => m.id === id)?.name;
    if (typeof live !== "string") out.push(`${id}: no name in the live model list (tool says ${names[k]})`);
    else if (live !== names[k]) out.push(`${id}: card says ${live}, tool says ${names[k]}`);
  }
  return out;
}

async function main() {
  const key = envKey();
  if (!key) {
    console.error("check-prices: no API key (AETHERWAVE_API_KEY or STUDIO_ART_API_KEY); cannot check, failing");
    process.exit(1);
  }
  const get = async (p) => {
    const r = await fetch(BASE + p, { headers: { "X-AW-Key": key } });
    if (!r.ok) throw new Error(`${p} answered ${r.status}`);
    return r.json();
  };
  const [models, mastering] = await Promise.all([get("/api/music-engines/models"), get("/api/mastering/price")]);
  const drift = [...priceDrift(PRICES, FREE_MASTERING_PLANS, models, mastering), ...nameDrift(ENGINE_NAMES, models)];
  if (drift.length) {
    console.error("check-prices: DRIFT, fix src/prices.ts (and README.md):\n  " + drift.join("\n  "));
    process.exit(1);
  }
  console.log(`check-prices: OK (studio ${PRICES.studio}, instrumental ${PRICES.instrumental}, earlier ${PRICES.earlier}, mastering ${PRICES.mastering}${mastering.promo ? ", mastering promo open until " + mastering.promo.endsAt : ""})`);
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/check-prices.mjs")) {
  main().catch((e) => {
    console.error("check-prices: could not read the platform: " + e.message);
    process.exit(1);
  });
}
