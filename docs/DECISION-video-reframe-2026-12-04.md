# Video reframe: pick a letter

For Andrew, from mcp-desk, 2026-12-04. Open since platform #1310 (2026-11-11). Reply with one letter (A to F). Nothing has been spent; every vendor price below is the price the vendor ADVERTISES on its page, read 2026-12-04, not a measured invoice.

## What it promised, and why it is off

- `aetherwave_reframe_video` (and the Reframe tool on Video Editing) took a video and changed its shape, for example 16:9 to 9:16 for Reels, by painting in new edges with AI ("outpainting"), optionally steered by a prompt. Price: **17 credits per second**.
- It ran on **Luma Ray 2 Flash on fal**. On 2026-11-11 fal deleted that whole app (`luma-dream-machine`; every endpoint answers 404). Platform #1310 now refuses the call up front, charges nothing, and hides the tool on Video Editing. Since 12-03 the MCP tool text says it is unavailable (aetherwave-mcp #26).
- Still advertising it: `static/developers.html` (tool list + the example "reframe the video to 9:16 for Reels"), `static/mcp-landing.html` (tool line), and three pages `static/mcp/luma-ray-2-flash-reframe-{claude-code,pricing,prompts}.html`.

Our price rule (the one that gave 17): credits per second = ceil(vendor $ per second x 1.4 / 0.005).

## The options

| | Engine | Advertised vendor price | Our price by the rule | Build | Risk |
|---|---|---|---|---|---|
| **A** (recommended) | Luma Ray 3.2 Reframe on fal, **540p** | $0.06 per started source second ([fal](https://fal.ai/models/luma/agent/ray/v3.2/reframe)) | **17 cr/s, the same as before** | Small: the platform already calls Ray 3.2 on fal for 8 s loops (`server/lumaClient.ts`); new endpoint id `luma/agent/ray/v3.2/reframe` | 540p output, lower than a 720p source |
| **B** | Same engine, **720p** | $0.12 per started source second (same page) | **34 cr/s** (double the old price) | Same as A | Members see the price double |
| **C** | Luma Ray 3.2 Reframe on **Atlas Cloud** (our existing Atlas account) | $0.03 per second ([Atlas](https://www.atlascloud.ai/models/luma/ray-3.2/reframe)) | **9 cr/s** | Small-medium: new Atlas model id | The page contradicts itself (billed per source vs generated second; 540p+720p vs 540p/720p/1080p) and caps input at 10 s. Needs one measured job before any price goes public |
| **D** | LTX-2.3 Quality outpaint on fal, 720p | $0.0024075 per megapixel of generated video; the page's own example is 121 frames at 1280x720 = $0.2696 ([fal](https://fal.ai/models/fal-ai/ltx-2.3-quality/outpaint)) | about **15 cr/s** (if 121 frames is about 5 s at 24 fps; fps is my assumption) | Medium: a new model family | New engine nobody here has tested; quality unknown |
| **E** | No AI: plain crop or blurred-edge pad on our own video service | about $0 per second (our compute) | your number; I suggest **2 cr/s**, the same as Remove BG video | Medium: new ffmpeg path on the Python service | Not outpainting: edges are cropped away or blurred, never invented |
| **F** | Retire it | none | none | MCP: remove the tool (35 -> 34 tools, the count changes in 5 docs). Platform: delete the 3 pages | We stop offering video reframe at all |

Not offered: Wan VACE 14B outpainting on fal ($0.08/s at 720p advertised): fal's page says the model is removed on 2027-01-04.

Whichever letter: a platform desk builds it behind the same gate #1310 added, measures one real job against the invoice before the price goes live, and mcp-desk updates the tool and the pages in the same release.

## Exact replacement wording, per letter

`developers.html` tool list line (`<code>aetherwave_reframe_video</code>`): **unchanged for A to E**; **F** deletes that line.

`developers.html` example sentence ("...animate it as a 6-second loop, reframe the video to 9:16 for Reels, and master..."): **unchanged for A to E**. **F**: "restart your client and ask it to "generate a synthwave album cover, animate it as a 6-second loop, and master a matching synthwave instrumental track for the soundtrack." The agent will chain `aetherwave_generate_image`, `aetherwave_generate_video`, `aetherwave_generate_music`, and `aetherwave_master_audio` in one back-to-back run, all on your credit pool."

`mcp-landing.html` tool line, now "Luma Ray 2 Flash reframe to a new aspect ratio.":
- **A**: "Luma Ray 3.2 reframe to a new aspect ratio, 540p."
- **B**: "Luma Ray 3.2 reframe to a new aspect ratio, 720p."
- **C**: "Luma Ray 3.2 reframe to a new aspect ratio."
- **D**: "LTX 2.3 outpaint to a new aspect ratio."
- **E**: "Crop or pad a video to a new aspect ratio."
- **F**: delete the line.

The three model pages are generated from one row in `scripts/seo/mcp-models.json`. For A to E the old three URLs are replaced by three new ones under the new slug (the old ones are deleted or redirected; your call, deleting pages needs your yes). The new row's public fields:

- **A** slug `luma-ray-3-2-reframe`, name "Luma Ray 3.2 Reframe", provider "Luma via fal.ai", credits "17 cr/sec", creditDescription "Per-second flat pricing. 17 cr/s for AI aspect ratio reframing of a source video at 540p. Optional reframePrompt steers the new edges.", description "Luma Ray 3.2 Reframe takes a source video and reframes it to a new aspect ratio by painting in new edges, so a 16:9 shot becomes a 9:16 Reels clip with the subject kept. Output is 540p. An optional prompt steers the new edge content."
- **B** as A with "720p" for "540p" and "34 cr/sec" / "34 cr/s" for 17.
- **C** as A with provider "Luma via Atlas Cloud", "9 cr/sec" / "9 cr/s", no resolution named until a measured job confirms it, and "Source videos up to 10 seconds." added to the description.
- **D** slug `ltx-2-3-outpaint`, name "LTX 2.3 Outpaint", provider "Lightricks via fal.ai", credits "15 cr/sec" (after a measured job), creditDescription "Per-second pricing at 720p. Paints in new edges to change a video's aspect ratio.", description "LTX 2.3 Outpaint changes a video's aspect ratio by painting in new edges, so a 16:9 shot becomes a 9:16 Reels clip. Output is 720p."
- **E** slug `video-crop-pad`, name "Video Crop and Pad", provider "AetherWave", credits "2 cr/sec" (or your number), creditDescription "Per-second pricing. Crops or pads a video to a new aspect ratio; no AI, nothing is invented.", description "Changes a video's aspect ratio by cropping to the subject or padding with blurred edges. Fast and cheap; it never paints in new content."
- **F** delete the row and the three pages; nothing replaces them.

For every letter the comparison line on those pages loses "No direct alternative; competitors require regenerating from scratch", which I cannot verify.

## My recommendation: A

It brings back what members had at the price they saw (17 cr/s), on the same vendor and the same client code the platform already runs for Ray 3.2 loops, with the smallest build. B is the same build at double the price for 720p. If you want 720p later, A to B is a one-line price change.
