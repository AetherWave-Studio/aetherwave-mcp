#!/usr/bin/env node
/**
 * @aetherwave/mcp - Model Context Protocol server for AetherWave Studio.
 *
 * Exposes the AetherWave creative-AI API surface as MCP tools so any compliant
 * agent (Claude Code, Cursor, Continue, Claude Desktop, custom MCP clients)
 * can generate music, images, videos, band identities, and more.
 *
 * Auth: requires AETHERWAVE_API_KEY in env. Get yours at
 * https://aetherwavestudio.com/profile (Developer tab).
 *
 * Transport: stdio (the standard for npx-launched MCP servers).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createRequire } from "node:module";
import { z } from "zod";
import {
  AetherwaveClient,
  DEFAULT_SOFT_DEADLINE_MS,
  DONE_STATES,
  FAILED_STATES,
  JOB_KINDS,
  jobStatusPath,
  runningResult,
  type JobKind,
} from "./api.js";
import { registerComicTools } from "./comic.js";
import { registerMerchTools } from "./merch.js";
import { fetchPublic, registerGalleryTools, referenceVideoToDataUrl, MAX_REFERENCE_VIDEO_TOTAL_BYTES } from "./gallery.js";
import { registerAudioTools } from "./audio.js";
import { MAX_IMAGE_COUNT, imageCountBody } from "./image-count.js";
import { musicRequestBody } from "./music-body.js";
import { ENGINE_NAMES, FREE_MASTERING_PLANS, PRICES } from "./prices.js";
import { neutralModelList, neutralPayload, upscaleEngineSchema, upscaleEngineToRoute } from "./neutral.js";
import { REFRAME_IMAGE_CREDITS, REFRAME_RATIOS, reframeImageBody } from "./reframe.js";
import { CHARACTER_DEFAULT_IMAGE_MODEL, IMAGE_MAX_REFERENCES, VIDEO_MAX_REFERENCES, applyCharacter, resolveCharacter, type ResolvedCharacter } from "./characters.js";

/* Read from package.json, never hand-maintained. This was pinned at "0.2.6"
 * while the package shipped 0.2.9, so every client was told the wrong version at
 * initialize - and a version you edit by hand is a version that silently drifts
 * the moment anyone forgets. `npm version` now moves it for free. */
const VERSION: string = (() => {
  try {
    return createRequire(import.meta.url)("../package.json").version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

function bootstrap(): AetherwaveClient {
  const apiKey = process.env.AETHERWAVE_API_KEY;
  if (!apiKey) {
    console.error(
      "AETHERWAVE_API_KEY environment variable is required.\n" +
        "Get a key at https://aetherwavestudio.com/profile (Developer tab),\n" +
        "then set AETHERWAVE_API_KEY in your MCP client's env config.",
    );
    process.exit(1);
  }
  if (!apiKey.startsWith("aw_")) {
    console.error(
      `AETHERWAVE_API_KEY looks malformed (got ${apiKey.slice(0, 10)}...). Keys start with "aw_live_".`,
    );
    process.exit(1);
  }
  return new AetherwaveClient({
    apiKey,
    baseUrl: process.env.AETHERWAVE_BASE_URL,
  });
}

function jsonResult(obj: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(obj, null, 2),
      },
    ],
  };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `Error: ${message}`,
      },
    ],
  };
}

/* EVERY LONG TOOL RETURNS WITHIN ~45 s.
 *
 * MCP clients abandon a tool call at about 60 s. A tool that blocks longer
 * "fails" on the client while the job succeeds and is charged, and the taskId
 * is lost with the abandoned call. So every tool that submits a job polls for
 * at most DEFAULT_SOFT_DEADLINE_MS and then hands back { state: "running",
 * taskId, kind } for aetherwave_get_job. Two escapes, both explicit:
 *   wait:  true -> the old long block (only for clients that allow it)
 *   async: true -> submit and return the id at once, no polling */
const RETURNS_NOTE =
  '\n\nReturns within ~45 s. If the result has state "running" the job is still rendering: poll aetherwave_get_job with the returned taskId and kind every ~10 s. Pass wait:true ONLY if your MCP client permits tool calls longer than 60 s (most do not). Pass async:true to get the taskId back immediately without waiting.';

const waitArgs = {
  wait: z
    .boolean()
    .optional()
    .describe(
      "Block until the job finishes (up to the tool's full budget, 6-15 minutes). ONLY if your MCP client permits tool calls longer than 60 s; most abandon the call at 60 s and lose the taskId. Default false: return within ~45 s and hand back a taskId if still running.",
    ),
  async: z
    .boolean()
    .optional()
    .describe(
      "Submit and return the taskId immediately without polling at all. Then poll aetherwave_get_job(taskId, kind).",
    ),
};

/** Soft deadline for a tool call: 0 for async, the full budget for wait, else the default. */
function softDeadlineFor(args: { wait?: boolean; async?: boolean }, fullTimeoutMs: number): number {
  if (args.async) return 0;
  if (args.wait) return fullTimeoutMs;
  return DEFAULT_SOFT_DEADLINE_MS;
}

/** Cap on a single fetched reference image. Nine of these go in one request
 *  body as base64, which inflates by ~33%, so keep each one sane. */
const MAX_REFERENCE_BYTES = 8 * 1024 * 1024;

/** The Seedance 2.x ids the platform prices a video reference on (credits.videoRefUnitKie in the platform's
 *  server/video-routes.ts). Any other model drops a video reference, so the tool refuses it before the charge. */
export const VIDEO_REFERENCE_MODELS = [
  "seedance-2", "seedance-2-t2v", "seedance-2-i2v",
  "seedance-2-fast", "seedance-2-fast-t2v", "seedance-2-fast-i2v",
  "seedance-2-mini", "seedance-2-mini-t2v", "seedance-2-mini-i2v",
  "seedance-2-5", "seedance-2-5-t2v", "seedance-2-5-i2v",
  "seedance-2-6-t2v", "seedance-2-6-i2v", "seedance-2-6-flash-t2v", "seedance-2-6-flash-i2v",
];
/** The platform's own limits (server/video-ref-seconds.ts): 3 videos, 15 s in total, measured on the server. */
export const MAX_REFERENCE_VIDEOS = 3;
/** Resolutions with a MEASURED reference-video price (videoRefUnitKie keys): 720p only on 2.6 and 2.6 Flash. */
export function referenceVideoResolutions(model: string): string[] {
  return model.startsWith("seedance-2-6") ? ["720p"] : ["480p", "720p"];
}
/** Video models that take text only (row 624). Any picture, reference or character on one is refused before sending. */
export const TEXT_ONLY_VIDEO_MODELS = ["magi-2-5-t2v"];
/** Resolutions each text-only model renders at (the platform catalogue: MAGI-2.5 is 1080p only). */
const TEXT_ONLY_VIDEO_RESOLUTIONS: Record<string, string[]> = { "magi-2-5-t2v": ["1080p"] };
/** Image models whose reference cap is below the tool's general cap (IMAGE_MAX_REFERENCES). */
export const IMAGE_MODEL_REFERENCE_CAP: Record<string, number> = { "muse-image-2-t2i": 10 };
/** Null when the call is fine for `model`; otherwise the refusal. Any model outside TEXT_ONLY_VIDEO_MODELS is fine here. */
export function textOnlyVideoProblem(
  model: string,
  a: { imageUrl?: string; endImageUrl?: string; referenceImages?: string[]; referenceVideos?: string[]; character?: string; resolution?: string },
): string | null {
  const id = model.trim().toLowerCase();
  if (!TEXT_ONLY_VIDEO_MODELS.includes(id)) return null;
  const res = TEXT_ONLY_VIDEO_RESOLUTIONS[id];
  if (a.resolution && res && !res.includes(a.resolution)) {
    return `${model} renders at ${res.join(" or ")} only; ${a.resolution} is not offered. Nothing was sent or charged.`;
  }
  const given = [
    a.imageUrl ? "imageUrl" : null,
    a.endImageUrl ? "endImageUrl" : null,
    a.referenceImages?.length ? "referenceImages" : null,
    a.referenceVideos?.length ? "referenceVideos" : null,
    a.character ? "character" : null,
  ].filter(Boolean);
  if (!given.length) return null;
  return `${model} makes video from text only; remove ${given.join(", ")}, or pick a model that takes one (see list_video_models). Nothing was sent or charged.`;
}
/** The whole JSON body: the platform route accepts 100 MB, the edge in front of it the same; keep a margin. */
const MAX_SUBMIT_BODY_BYTES = 95 * 1024 * 1024;

/**
 * Fetch an image URL and return it as a base64 data URL.
 *
 * `additionalImages` on /api/generate-video accepts data URLs only. Every image
 * the platform stores is served over https, so an agent handed a character's
 * referenceImages cannot pass them straight through - it gets
 * `Invalid or empty base64 image data`, which names the wrong problem. Doing the
 * conversion here means the caller passes the URLs it was given.
 *
 * A data URL passed in is returned untouched, so callers that already encoded
 * are unaffected.
 */
async function toDataUrl(url: string): Promise<string> {
  if (url.startsWith("data:")) return url;
  if (!/^https?:\/\//i.test(url)) {
    throw new Error(`referenceImages must be http(s) or data URLs (got: ${url.slice(0, 40)})`);
  }
  const res = await fetchPublic(url);
  if (!res.ok) {
    throw new Error(`Could not fetch reference image (${res.status}): ${url}`);
  }
  const type = res.headers.get("content-type") || "image/png";
  if (!type.startsWith("image/")) {
    throw new Error(`Reference URL is not an image (content-type: ${type}): ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > MAX_REFERENCE_BYTES) {
    throw new Error(
      `Reference image is ${(buf.byteLength / 1e6).toFixed(1)}MB, over the ${
        MAX_REFERENCE_BYTES / 1e6
      }MB limit: ${url}`,
    );
  }
  return `data:${type};base64,${buf.toString("base64")}`;
}

/**
 * Build a fully-configured AetherWave MCP server bound to a given API client.
 * Exported so both the stdio entry point (below) and the remote HTTP host
 * (src/http.ts) can construct a server - the HTTP host builds one per session
 * with that user's own API key.
 */
export function buildServer(
  client: AetherwaveClient,
  /** local: true = the npx stdio server on the user's own machine (local file
   *  paths, operator tools when their env is set). Remote hosts and embedders
   *  pass false. Defaults to "not the remote HTTP host". */
  opts: { local?: boolean } = {},
): McpServer {
  // Loaded through ./embed.js, the default is REMOTE: a host that forgets the
  // option must never let a member read the server's own files.
  const local = opts.local ?? (!process.env.AETHERWAVE_MCP_HTTP && !(globalThis as any).__aetherwaveMcpEmbedded);
  const server = new McpServer({
    name: "aetherwave",
    version: VERSION,
  });

  // ─── list UGC characters (identity anchors for consistent-character work) ─
  server.registerTool(
    "aetherwave_list_characters",
    {
      annotations: { readOnlyHint: true, openWorldHint: true },
      title: "List my UGC characters (recurring on-screen people)",
      description:
        `Returns the caller's saved UGC characters - the recurring, named people they shoot with - with everything needed to keep one consistent across a whole production.

CALL THIS FIRST whenever the request names a person the user already has ("use my Amy character", "shoot this with Katie"). There is no other way to discover that a character exists, and guessing their appearance produces a different face in every clip.

Per character you get:
- \`identityBlock\` - the locked CORE IDENTITY string. Append it VERBATIM to every prompt in the production. Identical text is identical conditioning; that is the whole consistency mechanism, and paraphrasing it breaks it.
- \`referenceImages\` - the approved image pack. Pass these as \`referenceImages\` on aetherwave_generate_video. ⚠️ When a pack exists it REPLACES the hero image, it does not ride alongside it (measured A/B, 2026-09-22): mixing them pulls the face two ways.
- \`heroImageUrl\` - single fallback anchor, for characters with no pack.
- \`voiceId\` / \`voiceSpec\` - the engineered voice description. Append it to the prompt for any talking clip, byte-identical every time, for the same reason as identityBlock.
- \`personality\` - tones, quirks and speechStyle. This is the comic/tonal direction the user wrote for this character; fold it into the prompt rather than inventing a manner.
- \`negativeLock\` - the character's negative prompt.
- \`hasApprovedPack\` - true when referenceImages is non-empty; tells you to prefer the pack over the hero.`,
      inputSchema: {
        name: z
          .string()
          .optional()
          .describe(
            "Optional case-insensitive substring filter on character name or handle (e.g. 'amy'). Omit to list every character.",
          ),
      },
    },
    async (args) => {
      try {
        const data = await client.get<any>("/api/ugc/teams");
        const voices = await client
          .get<any>("/api/ugc/voices", "public")
          .catch(() => null);
        const voiceById = new Map<string, any>();
        for (const v of voices?.voices ?? voices ?? []) {
          if (v?.key) voiceById.set(String(v.key), v);
        }

        const q = args.name?.trim().toLowerCase();
        const characters = (data?.teams ?? [])
          .flatMap((team: any) =>
            (team?.characters ?? []).map((c: any) => ({ team, c })),
          )
          .filter(({ c }: any) =>
            !q ||
            String(c?.name ?? "").toLowerCase().includes(q) ||
            String(c?.handle ?? "").toLowerCase().includes(q),
          )
          .map(({ team, c }: any) => {
            const refs: string[] = Array.isArray(c?.referenceImages)
              ? c.referenceImages
              : [];
            const voice = c?.voiceId ? voiceById.get(String(c.voiceId)) : null;
            return {
              id: c?.id,
              name: c?.name,
              handle: c?.handle,
              teamName: team?.name,
              status: c?.status,
              identityBlock: c?.identityBlock ?? null,
              negativeLock: c?.negativeLock ?? null,
              referenceImages: refs,
              hasApprovedPack: refs.length > 0,
              heroImageUrl: c?.heroImageUrl ?? null,
              voiceId: c?.voiceId ?? null,
              /* The engineered spec lives client-side today, so this is null
               * until /api/ugc/voices serves it. The descriptor is still worth
               * returning - it is better than inventing a voice from scratch. */
              voiceSpec: voice?.spec ?? null,
              voiceDescriptor: voice
                ? [voice.name, voice.gender, voice.accent, voice.style]
                    .filter(Boolean)
                    .join(", ")
                : null,
              personality: c?.personality ?? null,
              engineParams: c?.engineParams ?? null,
            };
          });

        return jsonResult({
          count: characters.length,
          characters,
          usage:
            "Append identityBlock verbatim to every prompt, pass referenceImages to generate_video (NOT imageUrl), and keep the voice text byte-identical across clips.",
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ─── poll a job submitted asynchronously ─────────────────────────────────
  server.registerTool(
    "aetherwave_get_job",
    {
      annotations: { readOnlyHint: true, openWorldHint: true },
      title: "Check a generation job by taskId",
      description:
        `Returns the current state and, once finished, the output URL(s) for any job a tool handed back as state "running" (or submitted with async:true). Poll every ~10 s. Use it whenever a generation call timed out too: the job keeps running server-side and is saved to the gallery regardless of what happened to the client, so a taskId is enough to recover a render you already paid for.

kind picks the pipeline, and every tool names the kind it returns:
- "image": generate_image, edit_image, upscale_image, reframe_image, remove_background
- "video": generate_video
- "video-edit": upscale_video, reframe_video, remove_background_video
- "music": generate_music
- "merch-mockup": merch_mockup (taskId = its taskKey)
- "comic-export": comic_export (taskId = its exportId; projectId required)
Comic script/draw/assemble progress is per project, not per task: use aetherwave_comic_status. master_audio and generate_speech have no job id (the call itself is the job); a track or voiceover that outlived the call is in aetherwave_list_my_creations type "audio".`,
      inputSchema: {
        taskId: z.string().describe("The taskId (or taskKey / exportId) a tool returned."),
        kind: z
          .enum(JOB_KINDS)
          .describe("Which pipeline produced the job, exactly as the tool's result named it. Picks the status endpoint."),
        projectId: z
          .string()
          .optional()
          .describe("Comic project id. Required for kind 'comic-export' only."),
      },
    },
    async (args) => {
      try {
        const kind = args.kind as JobKind;
        const status = await client.get<any>(jobStatusPath(kind, args.taskId, args.projectId));
        const state = String(status?.state || status?.status || "unknown");
        const lc = state.toLowerCase();
        const videoUrl =
          status?.data?.video?.url ||
          status?.video?.url ||
          status?.data?.video_url ||
          status?.resultUrl ||
          null;
        const imageUrls =
          status?.data?.images?.map?.((i: any) => i?.url ?? i) ??
          status?.images?.map?.((i: any) => i?.url ?? i) ??
          null;
        /* Music reports FIRST_SUCCESS (streamable, still rendering) before
         * SUCCESS; only SUCCESS is done and billed. */
        const done = DONE_STATES.includes(lc);
        const failed = FAILED_STATES.includes(lc);
        return jsonResult({
          taskId: args.taskId,
          kind,
          state,
          done,
          failed,
          videoUrl,
          imageUrls,
          tracks: kind === "music" ? status?.tracks ?? [] : undefined,
          mockups: kind === "merch-mockup" ? status?.mockups ?? [] : undefined,
          downloadUrl: kind === "comic-export" ? status?.url ?? null : undefined,
          autoSaved: status?.autoSaved ?? null,
          creationIds: status?.creationIds ?? (status?.creationId ? [status.creationId] : undefined),
          error: status?.error ?? null,
          next: done
            ? undefined
            : failed
              ? "The job failed; see error. A failed job is refunded server-side."
              : "Still running. Poll again in ~10 s.",
          raw: neutralPayload(status),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ─── balance ─────────────────────────────────────────────────────────────
  server.registerTool(
    "aetherwave_balance",
    {
      annotations: { readOnlyHint: true, openWorldHint: true },
      title: "Check credit balance",
      description:
        "Returns the current AetherWave credit balance for the API key. Use this BEFORE a generation to confirm sufficient credits, especially for video which can cost 30-300+ credits depending on model/duration/resolution.",
      inputSchema: {},
    },
    async () => {
      try {
        const data = await client.get<any>("/api/quickstart/balance");
        return jsonResult(data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ─── list image models ───────────────────────────────────────────────────
  server.registerTool(
    "aetherwave_list_image_models",
    {
      annotations: { readOnlyHint: true, openWorldHint: true },
      title: "List available image models",
      description:
        "Returns every image-generation model AetherWave supports, with its credit cost, default aspect ratio, supported inputs (T2I vs I2I), and any model-specific options. Call this before generate_image when you don't know the right model ID. The model key (e.g. 'grok-imagine-t2i') is what you pass as `model` to generate_image.",
      inputSchema: {},
    },
    async () => {
      try {
        const data = await client.get<any>("/api/image/models", "public");
        return jsonResult(neutralModelList(data));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ─── list master presets ─────────────────────────────────────────────────
  server.registerTool(
    "aetherwave_list_master_presets",
    {
      annotations: { readOnlyHint: true, openWorldHint: true },
      title: "List available audio mastering presets",
      description:
        "Returns every AI mastering preset AetherWave supports, with target LUFS, tags, descriptions, and difficulty level. Call this before master_audio when you don't know which preset fits the track. 12 presets total covering streaming, hip hop, EDM, pop, rock, lo-fi, R&B, acoustic, cinematic, podcast, gentle, and loud-and-punchy mastering styles. Each preset has a target LUFS value (e.g. -14 for streaming, -9 for loud) so you can match the user's distribution target.",
      inputSchema: {},
    },
    async () => {
      try {
        const data = await client.get<any>("/api/master-presets", "public");
        return jsonResult(data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ─── list video models ───────────────────────────────────────────────────
  server.registerTool(
    "aetherwave_list_video_models",
    {
      annotations: { readOnlyHint: true, openWorldHint: true },
      title: "List available video models",
      description:
        "Returns every video-generation model AetherWave supports (Grok Imagine 1.5, Seedance 2.0 / 2.5 / 2.6, Hailuo 2.3, Kling 2.6 to 4.0, VEO 3.1, Wan 2.7, Happy Horse, etc.) with per-second credit cost, supported durations, resolutions, aspect ratios, and whether the model needs an input image (I2V). Call this before generate_video when you don't know the right model ID.",
      inputSchema: {},
    },
    async () => {
      try {
        const data = await client.get<any>("/api/video/models", "public");
        return jsonResult(neutralModelList(data));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ─── generate image (submit + poll + return URLs) ────────────────────────
  server.registerTool(
    "aetherwave_generate_image",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      title: "Generate image (Grok Imagine, GPT Image 2, Seedream V4, Wan, Nano Banana, Flux, Z-Image Turbo)",
      description:
        `Generates one or more images from a text prompt (T2I) or a text prompt + reference image(s) (I2I). Submits the job, polls until terminal, and returns the final image URLs. Default model is 'grok-imagine-t2i' (fast, 2 images per generation, 6 credits). Use list_image_models to see the full lineup with pricing. For I2I, pass \`referenceImages\` as an array of public image URLs and pick a model with I2I support (e.g. 'grok-imagine-i2i', 'wan-2.5-spicy-i2i').

## Putting a UGC character in the image

When the user names one of their characters ("put Amy in this T-shirt", "Cade Ellison from behind"), pass \`character\` with the name. The tool attaches that character's approved reference pack and identity text for you, and defaults the model to \`gpt-image-2-t2i\`. Put the product, garment or location in \`referenceImages\` as usual; describe the pose and framing in the prompt. Characters are the member's own creations, not third parties. Call \`aetherwave_list_characters\` if you need the names.

## Model selection guide (when the user does not specify a model)

Default: \`grok-imagine-t2i\` (6 cr, 2 outputs per call, fast, general purpose).

**Strong recommendation: when a single high-quality output is what's wanted** (most agent / one-shot workflows), prefer \`gpt-image-2-t2i\` (9 cr @ 1K / 14 cr @ 2K, single deterministic image, best general quality across realism, illustration, typography, and composition; supports up to 2K resolution and most aspect ratios including auto). This is the front-runner for serious creative output where you don't need to pick from 6 variations.

Pick a different model when the prompt has these signals:

- "single best result" / "one image" / production / no time to pick from variations -> \`gpt-image-2-t2i\` (9 cr, 1 output, top general quality)
- "photoreal" / "photo of" / "realistic"     -> \`gpt-image-2-t2i\` (9 cr, best general realism), \`nano-banana-2\` (12 cr @ 1K), or \`z-image-turbo\` (5 cr, fastest)
- "highest quality" / "premium" / no budget  -> \`gpt-image-2-t2i\` at 2K (14 cr), or \`grok-imagine-quality-t2i\` (14 cr)
- Text inside the image (signs, posters, typography) -> \`gpt-image-2-t2i\` (strongest lettering of the live models)
- Album art / cover art                      -> \`gpt-image-2-t2i\` for one strong image; \`grok-imagine-t2i\` for 2 variations to choose from; \`seedream-v4-t2i\` if 4K wanted
- Logo or design with embedded text          -> \`gpt-image-2-t2i\`
- NSFW / adult / explicit                    -> \`wan-2.5-spicy-t2i\` (auto-tags creation as 18+; routes to adult gallery)
- Cheapest possible / quick test / budget    -> \`muse-image-2-t2i\` (Muse Image 2.0, 2 cr an image at 1K or 2K, one image, 30-90 s)
- Combine several pictures into one (product + person + place) -> \`muse-image-2-t2i\` with up to 10 \`referenceImages\`, named @Image1, @Image2 ... in the prompt in the order sent (still 2 cr). With \`character\`, the character's pictures are sent first and yours follow them, so number yours after the character's
- Multiple variations to compare             -> keep \`grok-imagine-t2i\` (2 outputs per call) or \`seedream-v4-t2i\` with \`maxImages\` up to 6

For I2I (reference image provided): prefer the dedicated \`aetherwave_edit_image\` tool for "change something in this image" intent. Use \`aetherwave_generate_image\` with I2I models only when you specifically want style transfer, premium quality (\`grok-imagine-quality-i2i\`), adult content (\`wan-2.5-spicy-i2i\`), or several references combined in one picture (\`muse-image-2-t2i\`, up to 10).

**Muse Image 2.0** (\`muse-image-2-t2i\`): 1K or 2K (default 2K), aspect ratios 1:1, 16:9, 9:16, 3:2, 2:3, 4:3, 3:4, 5:4, 4:5, 21:9, 4:1, 1:4. Text only, or up to 10 reference images (public URLs) to edit or combine; it takes no seed, no negative prompt and no count.

Always pass an explicit \`aspectRatio\` (e.g. "1:1" for square album art, "16:9" for video thumbnails, "9:16" for shorts/reels). Some upstream providers reject submissions with no aspect ratio.

Ask the user only when:
- The prompt contradicts itself (e.g., "highest quality but cheapest")
- The user requested "the best model" with no context, surface 2-3 options with tradeoffs
- A single generation would cost more than 20 credits and the user has not confirmed` + RETURNS_NOTE,
      inputSchema: {
        prompt: z.string().describe("Text description of the image to generate."),
        character: z
          .string()
          .optional()
          .describe(
            "Name (or handle) of one of the caller's UGC characters, e.g. 'Amy' or 'Cade Ellison'. Attaches the character's reference pack and identity text, and defaults the model to gpt-image-2-t2i.",
          ),
        model: z
          .string()
          .optional()
          .describe(
            "Model ID. Defaults to 'grok-imagine-t2i'. Use list_image_models for the full list.",
          ),
        aspectRatio: z
          .string()
          .optional()
          .describe("Aspect ratio (e.g. '1:1', '16:9', '9:16'). Pass this explicitly when possible; some upstream providers reject submissions without an aspect ratio. Default ratios vary by model."),
        resolution: z
          .string()
          .optional()
          .describe("Output resolution. Most models accept '1K' or '2K'; some accept '480p'/'720p'."),
        referenceImages: z
          .preprocess(
            (v) => {
              // Some MCP clients serialize arrays as JSON strings on the wire.
              // Accept both: real arrays, JSON-encoded arrays, and a single URL
              // string (which gets wrapped as a one-element array).
              if (typeof v === "string") {
                const trimmed = v.trim();
                if (trimmed.startsWith("[")) {
                  try { return JSON.parse(trimmed); } catch { /* fall through */ }
                }
                return [trimmed];
              }
              return v;
            },
            z.array(z.string().url()),
          )
          .optional()
          .describe(
            "Array of public image URLs for image-to-image generation. Required when using an I2I model; optional on models that take both, such as muse-image-2-t2i (up to 10). A single URL string is also accepted (wrapped as a one-element array).",
          ),
        maxImages: z.coerce
          .number()
          .int()
          .min(1)
          .max(MAX_IMAGE_COUNT)
          .optional()
          .describe(
            "Number of images to return, billed per image. Only `seedream-v4-t2i` (1-6) and `wan-2-7-image` (1-4) take a count; every other model returns its fixed output and ignores it.",
          ),
        numImages: z.coerce
          .number()
          .int()
          .min(1)
          .max(MAX_IMAGE_COUNT)
          .optional()
          .describe("Old name for `maxImages`, still accepted. Use `maxImages`."),
        negative_prompt: z
          .string()
          .optional()
          .describe("What to avoid in the output (supported by some models)."),
        seed: z.coerce
          .number()
          .int()
          .optional()
          .describe("Seed for deterministic generation (supported by some models)."),
        ...waitArgs,
      },
    },
    async (args) => {
      try {
        let prompt = args.prompt;
        let referenceImages = args.referenceImages;
        let character: ResolvedCharacter | null = null;
        const imageModel = args.model || (args.character ? CHARACTER_DEFAULT_IMAGE_MODEL : "grok-imagine-t2i");
        const refCap = IMAGE_MODEL_REFERENCE_CAP[imageModel] ?? IMAGE_MAX_REFERENCES;
        if (args.character) {
          character = await resolveCharacter(client, args.character);
          ({ prompt, referenceImages } = applyCharacter(prompt, referenceImages, character, refCap));
        }
        if ((referenceImages?.length ?? 0) > refCap) {
          return errorResult(new Error(`${imageModel} takes at most ${refCap} reference images; got ${referenceImages!.length}. Nothing was sent or charged.`));
        }
        const { status, taskId, running } = await client.submitAndPoll<any>({
          submitPath: "/api/generate-image",
          submitBody: {
            prompt,
            model: args.model || (character ? CHARACTER_DEFAULT_IMAGE_MODEL : "grok-imagine-t2i"),
            aspectRatio: args.aspectRatio,
            resolution: args.resolution,
            referenceImages,
            ...imageCountBody(args),
            negative_prompt: args.negative_prompt,
            seed: args.seed,
          },
          statusPath: (id) => `/api/generate-image/status/${id}`,
          timeoutMs: 6 * 60_000,
          softDeadlineMs: softDeadlineFor(args, 6 * 60_000),
          pollIntervalMs: 2_500,
          successStates: ["success", "complete", "completed", "succeeded", "done"],
        });
        if (running) {
          return jsonResult(runningResult(taskId, "image", { lastState: status?.state || status?.status || null, ...(character ? { character: character.name } : {}) }));
        }
        return jsonResult({
          taskId,
          state: status.state || status.status,
          images: status.images || [],
          autoSaved: status.autoSaved ?? null,
          creationIds: status.creationIds || [],
          ...(character ? { character: character.name } : {}),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ─── edit image (I2I via Wan 2.5 Spicy, GPT Image 2, Seedream V4 Edit, Flux Kontext, etc.) ─
  server.registerTool(
    "aetherwave_edit_image",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      title: "Edit image with AI (I2I)",
      description:
        `Edits an existing image guided by a text prompt. Pass a public \`imageUrl\` plus a \`prompt\` describing the change ("add a moon to the sky", "swap the background for a neon city", "make it look like a comic panel"). Submits, polls, and returns the edited image URL(s). Default model is 'grok-imagine-i2i' (10 cr, one image, ~15-30s, best cost-to-quality on standard edits). Other I2I-capable models: 'seedream-v4-edit', 'wan-2.5-spicy-i2i', 'flux-kontext-pro', 'gpt-image-1.5-i2i' (slow, ~5min). Use list_image_models for full lineup. Note: source URLs with spaces or parentheses may fail upstream; prefer clean URLs.

## Model selection guide for edits

Default: \`grok-imagine-i2i\` (10 cr, one image, fast ~15-30s, strong general-purpose edit quality).

Pick a different model when:

- Need a single deterministic output, or 4K resolution           -> \`seedream-v4-edit\` (7 cr per image, supports 1K/2K/4K, multi-image up to 6)
- Subtle edits / preserve composition / character consistency   -> \`flux-kontext-pro\` or \`flux-kontext-max\`
- NSFW edits                                                    -> \`wan-2.5-spicy-i2i\`
- Highest quality, time is not a concern (~5 min OK)            -> \`gpt-image-1.5-i2i\` (6 cr medium, 31 cr high) or \`grok-imagine-quality-i2i\` (14 cr)
- Cheapest edit / budget                                        -> \`muse-image-2-t2i\` (Muse Image 2.0, 2 cr, one image at 1K or 2K, 30-90 s; keeps the source shape unless you pass \`aspectRatio\`)

If the user simply says "edit this image" with no other signal, default to \`grok-imagine-i2i\`.` + RETURNS_NOTE,
      inputSchema: {
        prompt: z.string().describe("Text description of the edit (e.g. 'replace the sky with sunset clouds')."),
        imageUrl: z
          .string()
          .url()
          .describe("Public URL of the source image to edit. Must be a real, fetchable URL."),
        model: z
          .string()
          .optional()
          .describe(
            "Model ID. Defaults to 'grok-imagine-i2i' (10 cr, one image). Other options: 'seedream-v4-edit', 'wan-2.5-spicy-i2i', 'flux-kontext-pro', 'gpt-image-1.5-i2i', 'grok-imagine-quality-i2i', 'muse-image-2-t2i' (2 cr). Use list_image_models for the full list.",
          ),
        aspectRatio: z
          .string()
          .optional()
          .describe("Output aspect ratio (e.g. '1:1', '16:9'). Defaults to the source ratio for most models."),
        resolution: z
          .string()
          .optional()
          .describe("Output resolution. Tiered-pricing models accept '1K' / '2K'."),
        quality: z
          .enum(["low", "medium", "high"])
          .optional()
          .describe("Quality preset for models that support it (e.g. GPT Image 2)."),
        maxImages: z.coerce
          .number()
          .int()
          .min(1)
          .max(MAX_IMAGE_COUNT)
          .optional()
          .describe(
            "Number of variations to return, billed per image. Only `seedream-v4-edit` (1-6) takes a count; every other model ignores it.",
          ),
        renderingSpeed: z
          .enum(["turbo", "balanced", "quality"])
          .optional()
          .describe("Rendering speed preset for models that support it."),
        negative_prompt: z
          .string()
          .optional()
          .describe("What to avoid in the output (supported by some models)."),
        ...waitArgs,
      },
    },
    async (args) => {
      try {
        const { status, taskId, running } = await client.submitAndPoll<any>({
          submitPath: "/api/edit-image",
          submitBody: {
            prompt: args.prompt,
            imageUrl: args.imageUrl,
            model: args.model || "grok-imagine-i2i",
            aspectRatio: args.aspectRatio,
            resolution: args.resolution,
            quality: args.quality,
            maxImages: args.maxImages,
            renderingSpeed: args.renderingSpeed,
            negative_prompt: args.negative_prompt,
          },
          statusPath: (id) => `/api/generate-image/status/${id}`,
          timeoutMs: 10 * 60_000,
          softDeadlineMs: softDeadlineFor(args, 10 * 60_000),
          pollIntervalMs: 2_500,
          successStates: ["success", "complete", "completed", "succeeded", "done"],
        });
        if (running) {
          return jsonResult(runningResult(taskId, "image", { lastState: status?.state || status?.status || null }));
        }
        return jsonResult({
          taskId,
          state: status.state || status.status,
          images: status.images || [],
          autoSaved: status.autoSaved ?? null,
          creationIds: status.creationIds || [],
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ─── upscale image ───────────────────────────────────────────────────────
  server.registerTool(
    "aetherwave_upscale_image",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      title: "Upscale image",
      description:
        "Upscales a source image 2x or 4x. Pass a public `imageUrl` and an `upscaleFactor`. Flat 4 credits. Returns the upscaled image URL." + RETURNS_NOTE,
      inputSchema: {
        imageUrl: z
          .string()
          .url()
          .describe("Public URL of the source image."),
        upscaleFactor: z
          .enum(["2x", "4x"])
          .optional()
          .describe("Upscale multiplier, '2x' or '4x'. Defaults to '2x'."),
        ...waitArgs,
      },
    },
    async (args) => {
      try {
        const { status, taskId, running } = await client.submitAndPoll<any>({
          submitPath: "/api/upscale-image",
          submitBody: {
            imageUrl: args.imageUrl,
            upscaleFactor: args.upscaleFactor || "2x",
          },
          statusPath: (id) => `/api/generate-image/status/${id}`,
          timeoutMs: 6 * 60_000,
          softDeadlineMs: softDeadlineFor(args, 6 * 60_000),
          pollIntervalMs: 2_500,
          successStates: ["success", "complete", "completed", "succeeded", "done"],
        });
        if (running) {
          return jsonResult(runningResult(taskId, "image", { lastState: status?.state || status?.status || null }));
        }
        return jsonResult({
          taskId,
          state: status.state || status.status,
          images: status.images || [],
          autoSaved: status.autoSaved ?? null,
          creationIds: status.creationIds || [],
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ─── remove background ───────────────────────────────────────────────────
  server.registerTool(
    "aetherwave_remove_background",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      title: "Remove background from image",
      description:
        "Strips the background from an image, returning a PNG with transparent alpha. Pass a public `imageUrl`. Useful for product shots, character cutouts, logo isolation, or compositing onto a new background. ~5 credits per image. Runs on Recraft background removal; if that is unavailable the platform fails over to a second engine (BiRefNet v2) on its own, so single-image calls never silently fail. Works best on photographic subjects (people, products, animals); transparent-PNG inputs have no foreground to segment." + RETURNS_NOTE,
      inputSchema: {
        imageUrl: z
          .string()
          .url()
          .describe("Public URL of the source image."),
        ...waitArgs,
      },
    },
    async (args) => {
      try {
        const { status, taskId, running } = await client.submitAndPoll<any>({
          submitPath: "/api/remove-background",
          submitBody: {
            imageUrl: args.imageUrl,
          },
          statusPath: (id) => `/api/generate-image/status/${id}`,
          timeoutMs: 6 * 60_000,
          softDeadlineMs: softDeadlineFor(args, 6 * 60_000),
          pollIntervalMs: 2_500,
          successStates: ["success", "complete", "completed", "succeeded", "done"],
        });
        if (running) {
          return jsonResult(runningResult(taskId, "image", { lastState: status?.state || status?.status || null }));
        }
        return jsonResult({
          taskId,
          state: status.state || status.status,
          images: status.data?.images || status.images || [],
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ─── reframe image (Bria Expand, flat price) ─────────────────────────────
  server.registerTool(
    "aetherwave_reframe_image",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      title: "Reframe image to a new aspect ratio",
      description:
        `Reframes an image to a new aspect ratio by painting new picture onto the edges. ${REFRAME_IMAGE_CREDITS} credits per image, one flat price. Pass a public https \`imageUrl\` and the target \`aspectRatio\`. ` +
        "The source is kept whole and centred and nothing is cropped: new picture is added on the two sides that grow. The output size follows the source (a 2048 px wide source comes back 2048 px wide), capped at 4096 px on the long edge, so resize afterwards if you need exact pixels. Returns the reframed image URL." + RETURNS_NOTE,
      inputSchema: {
        imageUrl: z
          .string()
          .url()
          .describe("Public https URL of the source image."),
        aspectRatio: z
          .enum(REFRAME_RATIOS)
          .describe("Target aspect ratio. Each of these is delivered exactly."),
        speed: z
          .enum(["turbo", "balanced", "quality"])
          .optional()
          .describe(`Ignored. Kept so older calls still work; every reframe costs ${REFRAME_IMAGE_CREDITS} credits.`),
        ...waitArgs,
      },
    },
    async (args) => {
      try {
        const { status, taskId, running } = await client.submitAndPoll<any>({
          submitPath: "/api/reframe-image",
          submitBody: reframeImageBody(args),
          statusPath: (id) => `/api/generate-image/status/${id}`,
          timeoutMs: 6 * 60_000,
          softDeadlineMs: softDeadlineFor(args, 6 * 60_000),
          pollIntervalMs: 2_500,
          successStates: ["success", "complete", "completed", "succeeded", "done"],
        });
        if (running) {
          return jsonResult(runningResult(taskId, "image", { lastState: status?.state || status?.status || null }));
        }
        return jsonResult({
          taskId,
          state: status.state || status.status,
          images: status.images || [],
          autoSaved: status.autoSaved ?? null,
          creationIds: status.creationIds || [],
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ─── upscale video (standard / extended engine) ──────────────────────────
  server.registerTool(
    "aetherwave_upscale_video",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      title: "Upscale video",
      description:
        "Upscales a source video. Pass a public `videoUrl` and a target tier. Two engines: 'standard' reaches 1080p and 2k only (7 and 10 cr/s; clips up to 53s at 1080p and 23s at 2k, source <=30fps); 'extended' also reaches 4k and 8k (4/8/16/62 cr/s at 1080p/2k/4k/8k) and is selected automatically for 4k and 8k. " +
        "IMPORTANT, A TIER IS NOT A DIMENSION. These names are 16:9 standards, so '4k' means the 3840x2160 BOX and the source is fitted inside it, which means the SMALLER dimension wins. A square source at '4k' returns 2160x2160, NOT 3840x3840. Measured. A 3:4 source at '2k' on the standard engine returned 1664x2216. " +
        "So never assume a tier lands on an exact pixel target: pick the highest sensible tier, then resize to exact dimensions in ffmpeg. Do NOT escalate to 8k to compensate, it is 62 cr/s to buy reconstruction a free lanczos resize gets you. " +
        "For reference, Apple Music Album Motion Artwork requires exactly 3840x3840 and 2048x2732, and no tier produces either directly. Returns the upscaled video URL (R2-hosted)." + RETURNS_NOTE,
      inputSchema: {
        videoUrl: z
          .string()
          .url()
          .describe("Public URL of the source video (MP4)."),
        targetResolution: z
          .enum(["1080p", "2k", "4k", "8k"])
          .optional()
          .describe(
            "Target TIER, not exact dimensions. Defaults to '1080p'. The source is fitted inside a 16:9 box, so the smaller dimension wins: a square at '4k' yields 2160x2160. '4k' and '8k' need the extended engine and route there automatically.",
          ),
        upscaleProvider: upscaleEngineSchema
          .optional()
          .describe(
            "Which engine: 'standard' or 'extended'. Defaults to 'standard' at 1080p/2k. 'extended' is cheaper at both shared tiers and is forced for 4k/8k, which 'standard' cannot produce.",
          ),
        ...waitArgs,
      },
    },
    async (args) => {
      try {
        const { status, taskId, running } = await client.submitAndPoll<any>({
          submitPath: "/api/video/edit",
          submitBody: {
            tool: "upscale",
            videoUrl: args.videoUrl,
            targetResolution: args.targetResolution || "1080p",
            ...(args.upscaleProvider ? { upscaleProvider: upscaleEngineToRoute(args.upscaleProvider) } : {}),
          },
          statusPath: (id) => `/api/video/edit/status/${id}`,
          timeoutMs: 10 * 60_000,
          softDeadlineMs: softDeadlineFor(args, 10 * 60_000),
          pollIntervalMs: 3_000,
          successStates: ["completed", "success", "complete", "succeeded", "done"],
        });
        if (running) {
          return jsonResult(runningResult(taskId, "video-edit", { lastState: status?.state || status?.status || null }));
        }
        return jsonResult({
          taskId,
          status: status.status,
          videoUrl: status.resultUrl || null,
          autoSaved: status.autoSaved ?? null,
          creationId: status.creationId || null,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ─── remove background video (Python service rembg u2netp) ───────────────
  server.registerTool(
    "aetherwave_remove_background_video",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      title: "Remove background from video",
      description:
        "Strips the background from a video frame-by-frame using rembg (u2netp) on AetherWave's Python service. Pass a public `videoUrl`. Choose `bgType: \"transparent\"` for an alpha-channel WebM output (compositing) or `bgType: \"color\"` with a `customColor` hex for a solid replacement. 2 credits per second. Slowest tool in the surface (per-frame processing); a 6s clip takes ~4 min, a 30s clip ~15-20 min. Works best on subjects with clear edges (people, products). Returns the processed video URL (R2-hosted)." + RETURNS_NOTE,
      inputSchema: {
        videoUrl: z
          .string()
          .url()
          .describe("Public URL of the source video (MP4)."),
        bgType: z
          .enum(["transparent", "color"])
          .optional()
          .describe("'transparent' = alpha WebM output (default). 'color' = solid replacement using customColor."),
        customColor: z
          .string()
          .optional()
          .describe("Hex color for solid background when bgType='color' (e.g. '#00ff00'). Default green."),
        ...waitArgs,
      },
    },
    async (args) => {
      try {
        const { status, taskId, running } = await client.submitAndPoll<any>({
          submitPath: "/api/video/edit",
          submitBody: {
            tool: "background",
            videoUrl: args.videoUrl,
            bgType: args.bgType || "transparent",
            customColor: args.customColor || "#00ff00",
          },
          statusPath: (id) => `/api/video/edit/status/${id}`,
          timeoutMs: 15 * 60_000,
          softDeadlineMs: softDeadlineFor(args, 15 * 60_000),
          pollIntervalMs: 3_000,
          successStates: ["completed", "success", "complete", "succeeded", "done"],
        });
        if (running) {
          return jsonResult(runningResult(taskId, "video-edit", { lastState: status?.state || status?.status || null }));
        }
        return jsonResult({
          taskId,
          status: status.status,
          videoUrl: status.resultUrl || null,
          autoSaved: status.autoSaved ?? null,
          creationId: status.creationId || null,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ─── reframe video (Luma Ray 2 Flash) ────────────────────────────────────
  server.registerTool(
    "aetherwave_reframe_video",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      title: "Reframe video to a new aspect ratio (Luma Ray 3.2)",
      description:
        "Reframes a video to a new aspect ratio with Luma Ray 3.2: it paints in the newly exposed edges, so a 16:9 shot becomes a 9:16 Reels clip with the subject kept. Pass a public `videoUrl` (a clip of 10 seconds or less) and a target `reframeAspectRatio`. Output is 540p and as long as the source. Cost: 17 credits per started second of source (5 s = 85, 5.2 s = 102, 10 s = 170), charged only when the video is delivered. A longer clip or another ratio is refused up front with 0 credits. Optional `reframePrompt` steers the new edge content (e.g. 'extend the sky with sunset clouds'); without one the scene is extended to match. Returns the reframed video URL (R2-hosted)." + RETURNS_NOTE,
      inputSchema: {
        videoUrl: z
          .string()
          .url()
          .describe("Public URL of the source video (MP4), 10 seconds or less."),
        reframeAspectRatio: z
          .enum(["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"])
          .describe("Target aspect ratio."),
        reframePrompt: z
          .string()
          .optional()
          .describe("Optional prompt to steer the new edge content."),
        ...waitArgs,
      },
    },
    async (args) => {
      try {
        const { status, taskId, running } = await client.submitAndPoll<any>({
          submitPath: "/api/video/edit",
          submitBody: {
            tool: "reframe",
            videoUrl: args.videoUrl,
            reframeAspectRatio: args.reframeAspectRatio,
            reframePrompt: args.reframePrompt || "",
          },
          statusPath: (id) => `/api/video/edit/status/${id}`,
          timeoutMs: 15 * 60_000,
          softDeadlineMs: softDeadlineFor(args, 15 * 60_000),
          pollIntervalMs: 3_000,
          successStates: ["completed", "success", "complete", "succeeded", "done"],
        });
        if (running) {
          return jsonResult(runningResult(taskId, "video-edit", { lastState: status?.state || status?.status || null }));
        }
        return jsonResult({
          taskId,
          status: status.status,
          videoUrl: status.resultUrl || null,
          autoSaved: status.autoSaved ?? null,
          creationId: status.creationId || null,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ─── generate video (submit + poll + return URL) ─────────────────────────
  server.registerTool(
    "aetherwave_generate_video",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      title: "Generate video (Grok Imagine 1.5, Seedance 2.x, Hailuo 2.3, Kling, VEO 3.1, Wan 2.7, Happy Horse)",
      description:
        `Generates a short-form video from a text prompt (T2V) or a text prompt + starting image (I2V). Submits, polls, and returns the final video URL. Default model is 'grok-imagine-1-5-preview' (Grok Imagine 1.5: fast, 4 cr/s at 480p and 7 at 720p, takes text or text + an image, 6-15 s). The retired ids 'grok-imagine-t2v' and 'grok-imagine-i2v' still work and run on 1.5. Use list_video_models for the full lineup with credit cost per second. I2V models (e.g. 'seedance-2-i2v', 'seedance-pro-i2v') require a public \`imageUrl\`. Video generation takes 1-8 minutes, so this tool almost always returns state "running" with a taskId: poll aetherwave_get_job with kind "video".

## Model selection guide for videos (when the user does not specify a model)

Default: \`grok-imagine-1-5-preview\` (Grok Imagine 1.5, 4 cr/s at 480p, 7 at 720p, fast. Best general-purpose).

Pick a different model when the prompt has these signals:

- "highest quality" / "premium" / broadcast / commercial    -> \`veo3-quality\` (Google VEO 3.1 Quality, fixed 350 cr for 8s, 3-5 min)
- "fast premium" / quick high-quality                       -> \`veo3-fast\` (VEO 3.1 Fast, 84 cr fixed for 8s) or \`veo3-lite\` (42 cr)
- Cinematic camera moves / dolly / pan                      -> \`seedance-pro-t2v\` (3-10 cr/s) or \`kling-3.0-pro-t2v\` (26 cr/s)
- Realistic human motion / faces                            -> \`hailuo-2.3-pro\` (I2V, supply imageUrl)
- Talking head / lip sync                                   -> \`kling-avatar-pro\` (23 cr/s) or \`infinitalk\` (5-17 cr/s)
- Anime / stylized / fantasy                                -> \`wan-2-7-t2v\`
- NSFW / adult                                              -> \`wan-22-nsfw-i2v\` (I2V only; auto-tags adult)
- Animate this exact image                                  -> \`grok-imagine-1-5-preview\` with \`imageUrl\`, or an I2V variant (\`seedance-pro-i2v\`, \`hailuo-2.3-pro\`)
- First + last frame interpolation                          -> \`seedance-pro-i2v\` with both \`imageUrl\` + \`endImageUrl\`
- Cheapest test                                             -> \`hailuo-2.0-standard\` @ 512p (3 cr/s, ~18 cr for 6s) or \`grok-imagine-1-5-preview\` @ 480p (4 cr/s, ~24 cr for 6s)
- Clip 12-15s                                               -> \`grok-imagine-1-5-preview\` (accepts up to 15s)
- True 4K                                                   -> \`kling-3.0-4k-t2v\` (94 cr/s, native 4K) or \`seedance-2-6-t2v\` at \`resolution: "4K"\` (334 cr/s, sound included)
- Long clip up to 30 s with sound                           -> \`seedance-2-6-flash-t2v\` (35 cr/s at 720p, 71 at 1080p) or \`seedance-2-6-t2v\` (84 cr/s at 720p, 210 at 1080p, 334 at 4K)
- 1080p from text only, up to 30 s, sound included       -> \`magi-2-5-t2v\` (MAGI-2.5, 23 cr/s, so a 30 s clip is 690 cr)

**Audio in generated video:** \`grok-imagine-1-5-preview\`, \`seedance-pro-t2v\`, and the VEO 3.x family include audio at base cost (no surcharge). Kling 2.6 and Kling 3.0 are the outliers - they price audio as a +50-100% surcharge (Kling 2.6 doubles the cost, Kling 3.0 Pro adds ~46%). Default to Grok / Seedance / VEO when sound matters and you don't want to think about audio pricing.

**Cost framing:** resolution and duration drive cost more than model choice. A 6-second 480p Grok generation costs ~24 cr; the same prompt at 1080p Seedance 2 is ~858 cr (35x more). Pick the lowest acceptable resolution + duration first.

**For I2V models:** \`imageUrl\` is required. For first+last-frame models, pass \`endImageUrl\` too.

**Seedance 2.6 and 2.6 Flash** (\`seedance-2-6-t2v\`, \`seedance-2-6-i2v\`, \`seedance-2-6-flash-t2v\`, \`seedance-2-6-flash-i2v\`): 4 to 30 s; 720p and 1080p on both, 4K on 2.6 only; no 480p. Aspect ratios adaptive, 16:9, 9:16, 1:1, 4:3, 3:4, 21:9. Pass \`generateAudio: true\` for sound; the price is the same with or without it. Give a first frame (\`imageUrl\`, optionally \`endImageUrl\`) OR reference images (\`referenceImages\`), never both; a last frame never goes alone. The platform refuses any other combination before it charges.

**MAGI-2.5** (\`magi-2-5-t2v\`): text to video only, no image, reference or character. 1080p only; durations 4, 5, 6, 8, 10, 12, 15, 20, 25 or 30 s (default 5); aspect ratios 16:9, 9:16, 1:1, 4:3, 3:4, 21:9. 23 credits a second (a 5 s clip is 115 cr, 30 s is 690 cr). Sound is ON unless you pass \`generateAudio: false\`; the price is the same either way. The tool refuses an image, reference or character on it before sending.

## Consistent characters

If the user names a person they already have ("my Amy character"), pass \`character: "Amy"\`: the tool attaches that character's reference pack and appends its \`identityBlock\` verbatim (or do it by hand: call \`aetherwave_list_characters\`, append \`identityBlock\`, pass \`referenceImages\`). Do NOT use \`imageUrl\` for this - a starting frame switches the engine to first-frame mode and drops the reference images, which is the opposite of what a consistent character needs.

## Putting a character into the user's own video (reference video)

When the user wants their character in a video they already have ("put Cade in my gym video", "replace me with Amy in this clip"), pass \`referenceVideos\` with that video, \`character\` with the name, a Seedance 2.x model (\`seedance-2-mini\` is the cheapest), and a prompt such as "Replace the person in the reference video with the character in the reference images. Follow the movement and camera of the reference video, not the people in it." The engine follows the reference's motion and framing and swaps in the character.
- Up to 3 reference videos, 15 s in total. Each is a public https URL or a data URL (on the npx server, also a file path on the user's computer).
- Only the Seedance 2.x families take one: 2.0 (\`seedance-2\`), Fast (\`seedance-2-fast\`), Mini (\`seedance-2-mini\`) and 2.5 (\`seedance-2-5\`), each with its -t2v and -i2v ids, at 480p or 720p; 2.6 and 2.6 Flash (\`seedance-2-6-t2v\`, \`seedance-2-6-i2v\`, \`seedance-2-6-flash-t2v\`, \`seedance-2-6-flash-i2v\`) at 720p only.
- A reference video is billed on its own length too: credits grow with reference seconds plus output seconds. The platform measures the length itself; it refuses a reference it cannot read, or over 15 s in total, before any charge. Tell the user the price and get a yes before a render over 100 credits.
- No \`imageUrl\` with it: the character goes in as reference images.
- Use only the user's own videos, of themselves or of someone who agreed. It is one take and may need a retry.

## Writing dialogue

\`duration\` is authoritative: the engine honours the seconds you ask for to within ~0.1s and then **fits the line to that length by changing pace**, rather than finishing early. So write the line to the clip length - do NOT estimate the clip length from the line. Measured on a 22-clip production: ~2 words per second of clip. A words-per-minute figure from a voice description describes the character, not the engine, and budgeting by it overran by 35%.

Pass \`generateAudio: true\` for any clip with dialogue, and spell hard words the way they should be *spoken* ("super intelligence" rather than "superintelligence") - the engine reads the text literally and mangles unfamiliar compounds.

⚠️ A take can come back saying the WRONG WORDS and still report success. Re-rendering the identical prompt produced one clean take and one that dropped a whole sentence. For anything that will be assembled unattended, verify the rendered speech against the script before using the clip.

Ask the user only when:
- Single generation would cost more than 100 credits and they haven't confirmed
- They asked for "the best" with no other signal; surface 2-3 options with cost ranges` + RETURNS_NOTE,
      inputSchema: {
        prompt: z.string().describe("Text description of the video scene."),
        character: z
          .string()
          .optional()
          .describe(
            "Name (or handle) of one of the caller's UGC characters, e.g. 'Amy'. Attaches the character's reference pack as referenceImages and appends its identity text. Cannot be combined with imageUrl.",
          ),
        model: z
          .string()
          .optional()
          .describe(
            "Model ID. Defaults to 'grok-imagine-1-5-preview' (Grok Imagine 1.5). Use list_video_models for the full list.",
          ),
        duration: z.coerce
          .number()
          .int()
          .min(2)
          .max(30)
          .optional()
          .describe(
            "Duration in seconds. Grok Imagine accepts 6-15; other models have their own ranges (see list_video_models).",
          ),
        resolution: z
          .enum(["480p", "720p", "1080p", "2K", "4K"])
          .optional()
          .describe("Output resolution. Default depends on model. 4K is for Seedance 2.6 (seedance-2-6-t2v / -i2v); see list_video_models for what each model offers."),
        aspectRatio: z
          .string()
          .optional()
          .describe("Aspect ratio (e.g. '16:9', '9:16', '1:1')."),
        imageUrl: z
          .string()
          .url()
          .optional()
          .describe("Public URL of starting image. Required for I2V models."),
        endImageUrl: z
          .string()
          .url()
          .optional()
          .describe("Public URL of ending image. Supported by some I2V models (first+last frame)."),
        mode: z
          .enum(["fun", "normal", "spicy"])
          .optional()
          .describe("Moderation mode for Grok Imagine. Defaults to 'normal'."),
        generateAudio: z
          .boolean()
          .optional()
          .describe(
            "Render native speech and sound WITH the video. Off by default on most models, so a clip is SILENT unless you pass true (MAGI-2.5 is the exception: sound on unless you pass false). Free on Seedance 2.x at every resolution (measured: the sounded and silent runs bill identically) and included at base cost on Grok Imagine and VEO 3.x; Kling 2.6/3.0 surcharge for it. Pass true whenever the prompt contains dialogue - a talking head with no audio is not what the caller asked for.",
          ),
        referenceImages: z
          .array(z.string().url())
          .max(9)
          .optional()
          .describe(
            "Up to 9 image URLs used as identity anchors held consistent ACROSS the whole clip. THIS is the parameter for a consistent character - pass the character's referenceImages from aetherwave_list_characters. Mutually exclusive with imageUrl: a supplied first frame switches the engine to first-frame mode and DROPS these, disabling the only no-drift mechanism there is. Platform https URLs are fetched and encoded for you.",
          ),
        referenceVideos: z
          .array(z.string().min(1))
          .max(MAX_REFERENCE_VIDEOS)
          .optional()
          .describe(
            "Up to 3 of the user's own videos, 15 s in total, whose motion and framing the clip follows: the way to put a character into a video the user already has (pair with character). Each a public https URL or a data URL; a file path works only on the npx server. Seedance 2.x only (see the description); billed on reference seconds plus output seconds. Cannot be combined with imageUrl.",
          ),
        ...waitArgs,
      },
    },
    async (args) => {
      try {
        /* imageUrl and referenceImages are not additive. A user-supplied first
         * frame puts the engine in first-frame mode EXCLUSIVELY and the
         * reference images are dropped. Silently honouring one and discarding
         * the other is how a "keep this character consistent" request quietly
         * returns a drifting face, so refuse the ambiguous call. */
        const model = args.model || "grok-imagine-1-5-preview";
        /* Row 624: MAGI-2.5 is text to video only. The platform refuses any picture or video on it before pricing;
         * refusing here too names the reason without a network call, and stops a character lookup that would
         * only attach references the model cannot take. */
        const textOnly = textOnlyVideoProblem(model, args);
        if (textOnly) return errorResult(new Error(textOnly));
        /* Reference videos (row 628): refused here, before any network call, when the model would drop them
         * (only the Seedance 2.x ids priced for one take them), with a first frame, or at a resolution with no
         * measured reference price. */
        if (args.referenceVideos?.length) {
          if (!VIDEO_REFERENCE_MODELS.includes(model)) {
            return errorResult(new Error(`referenceVideos needs a Seedance 2.x model; ${model} does not take a reference video. seedance-2-mini is the cheapest (see the tool description for the list).`));
          }
          if (args.imageUrl || args.endImageUrl) {
            return errorResult(new Error("referenceVideos cannot be combined with imageUrl or endImageUrl: a first frame switches the engine out of reference mode. Pass the character (or referenceImages) with the reference video instead."));
          }
          const allowed = referenceVideoResolutions(model);
          if (args.resolution && !allowed.includes(args.resolution)) {
            return errorResult(new Error(`With a reference video, ${model} runs at ${allowed.join(" or ")}; ${args.resolution} is not offered.`));
          }
        }
        let prompt = args.prompt;
        let referenceImages = args.referenceImages;
        let character: ResolvedCharacter | null = null;
        if (args.character) {
          if (args.imageUrl) {
            return errorResult(new Error("character and imageUrl cannot be combined: a starting frame drops the character's reference images. Pass character alone (plus referenceImages if you need more anchors)."));
          }
          character = await resolveCharacter(client, args.character);
          ({ prompt, referenceImages } = applyCharacter(prompt, referenceImages, character, VIDEO_MAX_REFERENCES));
        }
        if (args.imageUrl && args.referenceImages?.length) {
          return errorResult(
            new Error(
              "imageUrl and referenceImages cannot be combined: a starting frame switches the engine to first-frame mode and drops reference images. " +
                "For a consistent character pass referenceImages only; to animate one exact image pass imageUrl only.",
            ),
          );
        }

        /* The API accepts base64 data URLs here, not https - and every asset the
         * platform stores IS an https URL. Without this the caller must download
         * and re-encode every reference for every call, and the error it gets
         * otherwise is `Invalid or empty base64 image data`, which reads like a
         * corrupt payload rather than an unsupported scheme. */
        const additionalImages = referenceImages?.length
          ? await Promise.all(referenceImages.map((u) => toDataUrl(u)))
          : undefined;

        /* The platform reads reference videos from videoRefs as base64 and measures each length itself to
         * price it (it refuses a URL). One running total over the WHOLE body, checked as each file arrives,
         * so an oversized set is refused before the next download rather than after all of them. */
        let videoRefs: string[] | undefined;
        if (args.referenceVideos?.length) {
          let bodyBytes = Buffer.byteLength(prompt) + (additionalImages ?? []).reduce((n, d) => n + d.length, 0);
          videoRefs = [];
          for (const ref of args.referenceVideos) {
            const remaining = Math.floor(((MAX_SUBMIT_BODY_BYTES - bodyBytes) * 3) / 4);
            if (remaining <= 0) break;
            const { dataUrl } = await referenceVideoToDataUrl(ref, { local, maxBytes: Math.min(remaining, MAX_REFERENCE_VIDEO_TOTAL_BYTES) });
            bodyBytes += dataUrl.length;
            videoRefs.push(dataUrl);
          }
          if (videoRefs.length < args.referenceVideos.length || bodyBytes > MAX_SUBMIT_BODY_BYTES) {
            return errorResult(new Error(`The reference videos and images together are too large to send (the limit is about ${Math.round(MAX_REFERENCE_VIDEO_TOTAL_BYTES / 1048576)} MB of video). Trim or compress the videos: 15 s at 480p or 720p is usually a few MB.`));
          }
        }

        const { status, taskId, running } = await client.submitAndPoll<any>({
          submitPath: "/api/generate-video",
          submitBody: {
            prompt,
            model,
            duration: args.duration,
            resolution: args.resolution,
            aspectRatio: args.aspectRatio,
            imageUrl: args.imageUrl,
            endImageUrl: args.endImageUrl,
            mode: args.mode,
            generateAudio: args.generateAudio,
            additionalImages,
            videoRefs,
          },
          statusPath: (id) => `/api/generate-video/status/${id}`,
          timeoutMs: 8 * 60_000,
          softDeadlineMs: softDeadlineFor(args, 8 * 60_000),
          pollIntervalMs: 3_000,
          successStates: ["success", "complete", "completed", "succeeded", "done"],
        });
        if (running) {
          return jsonResult(runningResult(taskId, "video", { lastState: status?.state || status?.status || null, ...(character ? { character: character.name } : {}) }));
        }
        const videoUrl =
          status?.data?.video?.url ||
          status?.video?.url ||
          status?.data?.video_url ||
          null;
        return jsonResult({
          taskId,
          state: status.state || status.status,
          videoUrl,
          usedFallback: status?.data?.fallbackProvider ? true : false,
          autoSaved: status?.autoSaved ?? null,
          creationId: status?.creationId ?? null,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ─── generate music (submit + poll + return tracks) ──────────────────────
  server.registerTool(
    "aetherwave_generate_music",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      title: "Generate music",
      description:
        "Generates AI music. A new song from a description (optionally with lyrics) runs on the " + ENGINE_NAMES.studio + " engine: " + PRICES.studio + " credits, ONE track. With `instrumental: true` it runs on the " + ENGINE_NAMES.instrumental + " engine (" + PRICES.instrumental + " credits, ONE track) when the account has confirmed it is 18 or over in Music Studio, and otherwise on " + ENGINE_NAMES.studio + " with no vocals (" + PRICES.studio + " credits, ONE track). These are the names the Music Studio cards use; each track names its engine in `engineName`. " + ENGINE_NAMES.premium + ", our premium song engine (two songs a press), is in Music Studio on the website only and cannot be reached through this tool: if the user asks for it, say so and point them to aetherwavestudio.com/studio-pages/music-studio.html. The `model` version list and the four tuning options (styleWeight, weirdnessConstraint, audioWeight, negativeTags) belong to the earlier engine: setting any tuning option sends the request there instead (" + PRICES.earlier + " credits, TWO tracks, `model` honoured, V6 by default), and the earlier engine also runs if " + ENGINE_NAMES.studio + " or " + ENGINE_NAMES.instrumental + " is unavailable. Music gen typically takes 30-90s - this tool polls with up to a 6-minute budget. A `title` is honoured with lyrics, and on an instrumental whose description fits the model style cap (200 chars on V3_5/V4, 1000 otherwise); a vocal song without lyrics is named by the engine. Transient `GENERATE_AUDIO_FAILED` errors are common; retry once before degrading the model version." + RETURNS_NOTE,
      inputSchema: {
        prompt: z
          .string()
          .describe(
            "Style/mood/topic description. E.g. 'Lo-fi ambient track, rain sounds, warm pads' or 'High-energy synthwave with driving bass'.",
          ),
        instrumental: z.coerce
          .boolean()
          .optional()
          .describe("If true, no vocals. Default false."),
        model: z
          .enum(["V3_5", "V4", "V4_5", "V5", "V5_5", "V6"])
          .optional()
          .describe("Earlier-engine version, used only when a tuning option is set or " + ENGINE_NAMES.studio + "/" + ENGINE_NAMES.instrumental + " is unavailable (otherwise ignored): V6 Newest (default), V5_5 Tailored, V5 Expressive, V4_5 Long, V4 Classic, V3_5 Original. " + PRICES.earlier + " credits for two tracks on any version."),
        title: z
          .string()
          .optional()
          .describe(
            "Optional title for the generated tracks. Used with lyrics (defaults to the start of the description) and on instrumentals. A vocal song without lyrics gets a title from the engine instead.",
          ),
        lyrics: z
          .string()
          .optional()
          .describe(
            "Custom lyrics. If omitted, the engine will generate lyrics from the prompt (unless instrumental=true).",
          ),
        vocalGender: z
          .enum(["m", "f"])
          .optional()
          .describe("Vocal gender, 'm' or 'f'. Only applies when lyrics are supplied. Default 'm'."),
        /* THESE DESCRIPTIONS ARE THE USER INTERFACE.
         * Nobody writing to this tool sees JSON. They say "make it weirder" or
         * "stick closer to that style", and the model picks a parameter based on
         * nothing but the sentence below. So each one is phrased in the language
         * a person actually uses, not in the vendor's terms.
         * All four apply only in custom mode (lyrics supplied, or a titled
         * instrumental, which takes all but audioWeight); the API ignores them
         * otherwise. */
        styleWeight: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe(
            "0 to 1. How closely to follow the style description. Higher sticks to it, lower lets the model roam. Use when someone asks to stay closer to, or further from, a described sound. Only applies with lyrics or on a titled instrumental. Setting it sends the request to the earlier engine (" + PRICES.earlier + " credits, two tracks) instead of " + ENGINE_NAMES.studio + " or " + ENGINE_NAMES.instrumental + ".",
          ),
        weirdnessConstraint: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe(
            "0 to 1. How experimental the result is. Higher is stranger and more unexpected, lower is safer and more conventional. Use when someone asks to make it weirder or more normal. Only applies with lyrics or on a titled instrumental. Setting it sends the request to the earlier engine (" + PRICES.earlier + " credits, two tracks) instead of " + ENGINE_NAMES.studio + " or " + ENGINE_NAMES.instrumental + ".",
          ),
        audioWeight: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe(
            "0 to 1. Weighting on the audio character of the generation. Only applies with lyrics. Setting it sends the request to the earlier engine (" + PRICES.earlier + " credits, two tracks) instead of " + ENGINE_NAMES.studio + " or " + ENGINE_NAMES.instrumental + ".",
          ),
        negativeTags: z
          .string()
          .optional()
          .describe(
            "Comma-separated things to AVOID, e.g. 'heavy metal, screaming, distorted guitar'. Use when someone says they do not want a particular sound. Only applies with lyrics or on a titled instrumental. Setting it sends the request to the earlier engine (" + PRICES.earlier + " credits, two tracks) instead of " + ENGINE_NAMES.studio + " or " + ENGINE_NAMES.instrumental + ".",
          ),
        ...waitArgs,
      },
    },
    async (args) => {
      try {
        /* The API overloads `prompt` and reads `title` only in custom mode;
         * musicRequestBody (src/music-body.ts) owns that translation. */
        const submitBody = musicRequestBody(args);

        const { status, taskId, running } = await client.submitAndPoll<any>({
          submitPath: "/api/generate-music",
          submitBody,
          statusPath: (id) => `/api/music-status/${id}`,
          timeoutMs: 6 * 60_000,
          softDeadlineMs: softDeadlineFor(args, 6 * 60_000),
          pollIntervalMs: 4_000,
          successStates: ["complete", "success", "completed", "succeeded", "done"],
        });
        if (running) {
          return jsonResult(runningResult(taskId, "music", { lastState: status?.state || status?.status || null }));
        }
        return jsonResult({
          taskId,
          status: status.status || status.state,
          tracks: status.tracks || [],
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ─── master audio ────────────────────────────────────────────────────────
  server.registerTool(
    "aetherwave_master_audio",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      title: "Master an audio track (AI mastering)",
      description:
        "Submits an audio file for AI mastering and returns the mastered URL (the route polls the Python service internally; a typical track takes 30-90 s, a long one up to 5 min). Useful as a final polish step after music generation. Cost: " + PRICES.mastering + " credits per track from January 2, 2027 (free for everyone through January 1). " + FREE_MASTERING_PLANS.join(", ") + " plans get mastering free. Output is WAV (~50MB per 3-minute track, lossless for redistribution). Pick a `preset` to steer the mastering style; call `aetherwave_list_master_presets` for the full live list (12 presets including streaming, loud, gentle, hip_hop, edm, pop, rock, lofi, rnb, acoustic, cinematic, podcast). Each preset has a target LUFS value so you can match the distribution target.\n\nReturns within ~45 s. This pipeline has NO job id (the request itself is the job), so if the result has state \"running\" the master is still finishing server-side and will be saved to the gallery: find it with aetherwave_list_my_creations type \"audio\" (newest first) rather than resubmitting, which would master and charge it again. Pass wait:true ONLY if your MCP client permits tool calls longer than 60 s.",
      inputSchema: {
        wait: waitArgs.wait,
        audioUrl: z
          .string()
          .url()
          .describe("Public URL to the source audio file (MP3 or WAV)."),
        preset: z
          .string()
          .describe(
            "Mastering preset name. Must be one of: 'streaming', 'loud', 'gentle', 'hip_hop', 'edm', 'pop', 'rock', 'lofi', 'rnb', 'acoustic', 'cinematic', 'podcast'. Call aetherwave_list_master_presets for full metadata (target LUFS, description, tags).",
          ),
        trackTitle: z
          .string()
          .optional()
          .describe("Optional title for the mastered output (used in gallery row label)."),
      },
    },
    async (args) => {
      try {
        /* /api/master-audio is SYNCHRONOUS: it returns no taskId and has no
         * status route (verified server/routes.ts, 2026-09-30), so the only
         * soft deadline possible here is on the request itself. Aborting our
         * wait does not stop the server: the master finishes, is charged, and
         * lands in the gallery. Say that, and say where to find it, rather
         * than reporting a failure that would invite a second (charged) run. */
        let data: any;
        try {
          data = (
            await client.request<any>(
              "POST",
              "/api/master-audio",
              { audioUrl: args.audioUrl, preset: args.preset, trackTitle: args.trackTitle },
              { timeoutMs: args.wait ? 6 * 60_000 : DEFAULT_SOFT_DEADLINE_MS },
            )
          ).data;
        } catch (err: any) {
          if (err?.timedOut) {
            return jsonResult({
              state: "running",
              taskId: null,
              kind: "master",
              checkWith: "aetherwave_list_my_creations",
              pollEverySeconds: 15,
              next: `Mastering is still finishing server-side; it is charged once and saved to the gallery when done. Do NOT resubmit. Call aetherwave_list_my_creations with type "audio" (limit 5) in ~15 s and look for the newest item${args.trackTitle ? ` titled "${args.trackTitle}"` : ""}.`,
            });
          }
          throw err;
        }
        return jsonResult({
          success: data.success,
          masteredUrl: data.masteredUrl,
          preset: data.preset,
          trackTitle: data.trackTitle,
          creditsCharged: data.creditsCharged,
          isFree: data.isFree,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ─── list user creations (gallery read) ──────────────────────────────────
  server.registerTool(
    "aetherwave_list_my_creations",
    {
      annotations: { readOnlyHint: true, openWorldHint: true },
      title: "List my AetherWave gallery items",
      description:
        "Returns items from the authenticated user's gallery - images, videos, audio tracks they've generated on AetherWave. Useful for agent workflows like 'find my last 5 images and reframe them all to 9:16' or 'list my recent songs and master each one'. Supports pagination and type filtering. Each item includes id, type, prompt, model, contentUrl, thumbnailUrl, createdAt, isFavorite, visibility, rating, and type-specific fields (duration for audio/video, width/height for images).",
      inputSchema: {
        type: z
          .enum(["image", "video", "audio"])
          .optional()
          .describe("Filter to a single media type. Omit for all types."),
        limit: z.coerce
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe("Max items to return. Defaults to 100, max 500."),
        offset: z.coerce
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Pagination offset. Defaults to 0."),
        favoritesOnly: z.coerce
          .boolean()
          .optional()
          .describe("If true, only return items marked as favorite."),
      },
    },
    async (args) => {
      try {
        const params = new URLSearchParams();
        if (args.type) params.set("type", args.type);
        if (args.limit) params.set("limit", String(args.limit));
        if (args.offset) params.set("offset", String(args.offset));
        if (args.favoritesOnly) params.set("favorites", "true");
        const qs = params.toString();
        const path = qs ? `/api/user/gallery?${qs}` : "/api/user/gallery";
        const data = await client.get<any>(path);
        return jsonResult({
          items: data.items || [],
          total: data.total,
          offset: data.offset,
          limit: data.limit,
          hasMore: data.hasMore,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ─── comic books (Graphic Novel Engine) ─────────────────────────────────
  registerComicTools(server, client);

  // ─── merch (print-on-demand; printful_* tools only locally, with the user's own token) ──
  registerMerchTools(server, client, { local });

  // ─── gallery upload + user manuals (local file paths and saving to disk only on npx) ──
  registerGalleryTools(server, client, { local });

  // ─── voiceover on Fish Audio (0.5.0) ──
  registerAudioTools(server, client);

  return server;
}

// ── stdio entry point (npx-launched local server) ──────────────────────────
async function mainStdio() {
  const client = bootstrap();
  const server = buildServer(client);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Server now reads from stdin and writes to stdout. Lifetime is the parent
  // process; no explicit shutdown needed.
}

// Auto-run the stdio server UNLESS the remote HTTP host (src/http.ts) has
// claimed the process by setting AETHERWAVE_MCP_HTTP before dynamically
// importing this module. This keeps the published npx bin behaving exactly as
// before while letting http.ts reuse buildServer() without spawning stdio.
// src/embed.ts claims it the same way through a global, so a platform that
// imports the package never touches the process environment.
if (!process.env.AETHERWAVE_MCP_HTTP && !(globalThis as any).__aetherwaveMcpEmbedded) {
  mainStdio().catch((err) => {
    console.error("Fatal error in @aetherwave/mcp:", err);
    process.exit(1);
  });
}
