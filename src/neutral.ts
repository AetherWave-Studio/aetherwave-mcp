/**
 * Supplier-neutral wording for what the tools show (row 359, 2026-12-13).
 *
 * House rule: no supplier names reach a member, a model or a page. The platform strips the
 * supplier fields from its public model lists at the server (row 359, platform side); this
 * module is the package's own guard, so an older or misconfigured server still cannot leak
 * them through list_image_models, list_video_models or a job result.
 *
 * Model ids (the `model` keys members pass) are NOT touched: renaming them would break every
 * saved call. Only descriptive fields are removed or reworded.
 */
import { z } from "zod";

/** Upscale engines as the tools name them, mapped to the value the platform route expects. */
export const UPSCALE_ENGINES = ["standard", "extended"] as const;
export type UpscaleEngine = (typeof UPSCALE_ENGINES)[number];

const ENGINE_TO_ROUTE: Record<UpscaleEngine, string> = {
  standard: "atlas",
  extended: "byteplus",
};

/** Old values from 0.5.6 and earlier are still accepted, so no saved call breaks. */
const LEGACY_ENGINE: Record<string, UpscaleEngine> = {
  atlas: "standard",
  byteplus: "extended",
};

/** Zod schema for the upscale engine: shows only the neutral names, accepts the old ones. */
export const upscaleEngineSchema = z.preprocess(
  (v) => (typeof v === "string" ? LEGACY_ENGINE[v.trim().toLowerCase()] ?? v.trim().toLowerCase() : v),
  z.enum(UPSCALE_ENGINES),
);

/** The value the /api/video/edit route takes for an engine the tool accepted. */
export function upscaleEngineToRoute(engine: UpscaleEngine): string {
  return ENGINE_TO_ROUTE[engine];
}

/** Fields of a model-list entry that only name a supplier or its internal model id. */
const SUPPLIER_FIELDS = new Set([
  "provider",
  "apiProvider",
  "fallbackProvider",
  "hasNonKieFallback",
  "fallbackPriceNote",
  "kieModel",
  "kieModelI2I",
  "atlasModel",
  "atlasModelI2I",
  "falModel",
  "qwenModel",
  "alibabaModel",
  "muleRouterModel",
]);

/** Any camelCase key named after a supplier (row 624, 12-30: a video job's `raw` carried `kieInput` and
 *  `kieTaskId`). The prefix must be followed by an upper-case letter, so a key such as "falseStart" or a model id
 *  such as "atlas-upscale" is kept, and keys like kieInput, atlasJobId, falRequestId, byteplusTaskId are dropped. */
const SUPPLIER_KEY_PREFIX_RE = /^(?:kie|atlas|fal|byteplus|muleRouter|qwen|alibaba|suno|mureka|minimax|treblo|mozart|stableAudio)(?:[A-Z]|_)/;
/** camelCase, PascalCase (KieInput) and snake_case (kie_task_id) keys alike: the first letter is lowered first. */
const SUPPLIER_KEY_PREFIX = { test: (k: string) => SUPPLIER_KEY_PREFIX_RE.test(k.charAt(0).toLowerCase() + k.slice(1)) };

/** Supplier names as they appear in text (music engines added for row 379, 2026-12-14). Word-bounded so "fall", "atlas-..." ids and "Kiev" are safe where it matters. */
export const SUPPLIER_TEXT = /\b(?:kie(?:\.ai)?|fal(?:\.ai|-ai)?|atlas ?cloud|atlas|byteplus|mule ?router|suno|treblo|mureka|minimax|stable ?audio|mozart)\b/i;

/** Descriptive text fields that are dropped outright when they name a supplier (they read wrong once cut). */
const NOTE_FIELDS = new Set(["modelNote", "fallbackPriceNote", "priceNote", "note", "notes"]);

/** Display-name fields that keep their meaning with the supplier word removed ("Atlas Image Upscale" -> "Image Upscale"). */
const NAME_FIELDS = new Set(["name", "label", "displayName"]);

function stripName(s: string): string {
  return s
    .replace(new RegExp(SUPPLIER_TEXT.source, "gi"), "")
    .replace(/\s{2,}/g, " ")
    .replace(/\(\s*\)/g, "")
    .trim();
}

function scrub(value: unknown, key: string | null): unknown {
  if (Array.isArray(value)) return value.map((v) => scrub(v, null));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SUPPLIER_FIELDS.has(k) || SUPPLIER_KEY_PREFIX.test(k)) continue;
      if (typeof v === "string" && SUPPLIER_TEXT.test(v)) {
        if (NOTE_FIELDS.has(k)) continue;
        if (NAME_FIELDS.has(k)) {
          out[k] = stripName(v);
          continue;
        }
      }
      out[k] = scrub(v, k);
    }
    return out;
  }
  return value;
}

/**
 * The model list as members and models should see it: supplier fields removed, supplier
 * words cut from display names, supplier-naming notes dropped. The top-level shape
 * ({ success, models: { <id>: {...} } }) and every model id are kept.
 */
export function neutralModelList<T>(data: T): T {
  return scrub(data, null) as T;
}

/** The same guard for any server payload passed through to the caller (get_job's `raw`). */
export const neutralPayload = neutralModelList;
