// Row 624: Muse Image 2.0 and MAGI-2.5 are live on the platform. The tool text must name both with their
// measured prices, and generate_video must refuse a picture, reference or character on MAGI-2.5 (text only)
// before any network call. Run: npm test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer, AetherwaveClient } from "../dist/embed.js";

async function connect() {
  const client = new AetherwaveClient({ apiKey: "aw_live_test", baseUrl: "http://127.0.0.1:9" });
  const server = buildServer(client, { local: false });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), c.connect(b)]);
  return c;
}

async function tools() {
  const c = await connect();
  const { tools } = await c.listTools();
  await c.close();
  return Object.fromEntries(tools.map((t) => [t.name, t]));
}

test("generate_image and edit_image name Muse Image 2.0 at 2 credits, and the current Z-Image price", async () => {
  const all = await tools();
  const gen = all.aetherwave_generate_image.description;
  assert.match(gen, /`muse-image-2-t2i`[^\n]*2 cr/);
  assert.match(gen, /up to 10[^\n]*@Image1/);
  assert.match(gen, /`z-image-turbo` \(5 cr/);
  assert.ok(!/z-image-turbo\\?` \(2 cr/.test(gen), "generate_image still prices z-image-turbo at 2");
  assert.match(all.aetherwave_edit_image.description, /`muse-image-2-t2i` \(Muse Image 2\.0, 2 cr/);
  for (const d of [gen, all.aetherwave_edit_image.description]) assert.ok(!/[–—]/.test(d), "en or em dash in tool text");
});

test("generate_video names MAGI-2.5: text only, 1080p, 23 cr/s, sound on by default", async () => {
  const gen = (await tools()).aetherwave_generate_video;
  const d = gen.description;
  assert.match(d, /`magi-2-5-t2v`/);
  assert.match(d, /MAGI-2\.5[^\n]*text to video only/);
  assert.match(d, /23 cr(edits)? a second|23 cr\/s/);
  assert.match(d, /generateAudio: false/);
  assert.match(gen.inputSchema.properties.generateAudio.description, /MAGI-2\.5 is the exception/);
  assert.ok(!/[–—]/.test(d), "en or em dash in generate_video text");
});

test("generate_video refuses an image, reference or character on MAGI-2.5 before any network call", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (...args) => { calls++; return realFetch(...args); };
  try {
    const c = await connect();
    const cases = [
      { imageUrl: "https://example.com/a.png" },
      { referenceImages: ["https://example.com/a.png"] },
      { referenceVideos: ["https://example.com/a.mp4"] },
      { character: "Amy" },
    ];
    for (const extra of cases) {
      const r = await c.callTool({ name: "aetherwave_generate_video", arguments: { prompt: "a city at dawn", model: "magi-2-5-t2v", ...extra } });
      assert.equal(r.isError, true, `expected a refusal for ${Object.keys(extra)[0]}`);
      const text = r.content.map((x) => x.text).join(" ");
      assert.match(text, /text only/);
      assert.match(text, new RegExp(Object.keys(extra)[0]));
    }
    await c.close();
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(calls, 0, "a refused MAGI call reached the network");
});

test("get_job's raw payload drops supplier-named keys such as kieInput and kieTaskId, and keeps the rest", async () => {
  const { neutralPayload } = await import("../dist/neutral.js");
  const out = neutralPayload({
    taskId: "task_1", state: "success", model: "magi-2-5-t2v", creditCost: 92,
    kieInput: { prompt: "x", duration: 4 }, kieTaskId: "81a6", atlasJobId: "j", falseStart: false,
    kie_task_id: "s", KieOutput: "p", trebloTrackId: "t", sunoish: "kept",
    models: { "atlas-upscale": { name: "Image Upscale" } },
  });
  for (const k of ["kie_task_id", "KieOutput", "trebloTrackId"]) assert.equal(out[k], undefined, `${k} kept`);
  assert.equal(out.sunoish, "kept");
  assert.equal(out.kieInput, undefined);
  assert.equal(out.kieTaskId, undefined);
  assert.equal(out.atlasJobId, undefined);
  assert.equal(out.falseStart, false);
  assert.equal(out.creditCost, 92);
  assert.ok(out.models["atlas-upscale"], "a model id key was dropped");
});

test("MAGI-2.5 refuses a resolution other than 1080p, and Muse refuses more than 10 references, before sending", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (...args) => { calls++; return realFetch(...args); };
  try {
    const c = await connect();
    const v = await c.callTool({ name: "aetherwave_generate_video", arguments: { prompt: "x", model: "magi-2-5-t2v", resolution: "720p" } });
    assert.equal(v.isError, true);
    assert.match(v.content[0].text, /1080p only/);
    const refs = Array.from({ length: 11 }, (_, i) => `https://example.com/${i}.png`);
    const m = await c.callTool({ name: "aetherwave_generate_image", arguments: { prompt: "x", model: "muse-image-2-t2i", referenceImages: refs } });
    assert.equal(m.isError, true);
    assert.match(m.content[0].text, /at most 10 reference images/);
    await c.close();
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(calls, 0, "a refused call reached the network");
});
