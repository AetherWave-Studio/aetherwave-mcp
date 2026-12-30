// Row 628 part 2: generate_video takes the user's own video as a reference ("put my character Cade in this
// video"). The platform reads it from videoRefs as base64 and measures its length itself (it refuses a URL),
// only on the Seedance 2.x ids that price a reference (credits.videoRefUnitKie), at most 3, 15 s in total.
// Fails if the field goes missing, if a URL is passed through instead of bytes, or if a model that drops the
// reference is allowed. Run: npm test.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer, AetherwaveClient } from "../dist/embed.js";

const CLIP = Buffer.from("fake-mp4-bytes-for-the-test");
const CLIP_DATA_URL = `data:video/mp4;base64,${CLIP.toString("base64")}`;

let platform, base, calls;
before(async () => {
  platform = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
      calls.push({ method: req.method, url: req.url, body });
      const send = (s, o) => { res.writeHead(s, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
      if (req.method === "POST" && req.url === "/api/generate-video") return send(200, { success: true, taskId: "t628" });
      if (req.method === "GET" && req.url.startsWith("/api/generate-video/status/")) {
        return send(200, { success: true, state: "success", data: { video: { url: "https://media.example/v.mp4" } } });
      }
      send(404, { error: "no route" });
    });
  });
  await new Promise((r) => platform.listen(0, r));
  base = `http://127.0.0.1:${platform.address().port}`;
});
after(() => platform.close());

async function connect() {
  calls = [];
  const server = buildServer(new AetherwaveClient({ apiKey: "aw_live_test", baseUrl: base }), { local: false });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), c.connect(b)]);
  return c;
}
const call = async (c, args) => {
  const r = await c.callTool({ name: "aetherwave_generate_video", arguments: args });
  return { isError: !!r.isError, text: r.content[0].text };
};

test("schema has referenceVideos (max 3) and the text says how to swap a character into a video", async () => {
  const c = await connect();
  const { tools } = await c.listTools();
  const t = tools.find((x) => x.name === "aetherwave_generate_video");
  const p = t.inputSchema.properties.referenceVideos;
  assert.ok(p, "generate_video has no referenceVideos field");
  assert.equal(p.maxItems, 3);
  assert.match(t.description, /reference video/i);
  assert.match(t.description, /15 s in total/);
  assert.ok(t.description.includes("seedance-2-mini"), "text does not name a model that takes a reference video");
  assert.ok(!/[\u2013\u2014]/.test(t.description + p.description), "en or em dash in the tool text");
});

test("a reference video goes to the platform as base64 in videoRefs on a Seedance 2.x model", async () => {
  const c = await connect();
  const r = await call(c, {
    prompt: "Replace the person in the reference video with the character in the reference images.",
    model: "seedance-2-mini", duration: 15, resolution: "480p", referenceVideos: [CLIP_DATA_URL],
  });
  assert.equal(r.isError, false, r.text);
  const submit = calls.find((x) => x.method === "POST" && x.url === "/api/generate-video");
  assert.ok(submit, "nothing was submitted");
  assert.deepEqual(submit.body.videoRefs, [CLIP_DATA_URL]);
  assert.equal(submit.body.model, "seedance-2-mini");
});

test("a model that takes no reference video is refused before anything is sent", async () => {
  const c = await connect();
  const r = await call(c, { prompt: "x", model: "grok-imagine-1-5-preview", referenceVideos: [CLIP_DATA_URL] });
  assert.equal(r.isError, true);
  assert.match(r.text, /Seedance 2\.x/);
  assert.equal(calls.length, 0, "the platform was called");
});

test("a first frame with a reference video is refused", async () => {
  const c = await connect();
  const r = await call(c, { prompt: "x", model: "seedance-2-mini", imageUrl: "https://media.example/f.png", referenceVideos: [CLIP_DATA_URL] });
  assert.equal(r.isError, true);
  assert.match(r.text, /imageUrl/);
  assert.equal(calls.length, 0);
});

test("a non-video data URL and a file path on the remote host are refused", async () => {
  const c = await connect();
  const img = await call(c, { prompt: "x", model: "seedance-2-mini", referenceVideos: ["data:image/png;base64,iVBORw0KGgo="] });
  assert.equal(img.isError, true);
  assert.match(img.text, /must be a video/);
  const path = await call(c, { prompt: "x", model: "seedance-2-mini", referenceVideos: ["C:/Users/me/gym.mp4"] });
  assert.equal(path.isError, true);
  assert.match(path.text, /npx server/);
  assert.equal(calls.length, 0);
});

test("more than 3 reference videos is refused by the schema", async () => {
  const c = await connect();
  const r = await call(c, { prompt: "x", model: "seedance-2-mini", referenceVideos: [CLIP_DATA_URL, CLIP_DATA_URL, CLIP_DATA_URL, CLIP_DATA_URL] });
  assert.equal(r.isError, true);
  assert.equal(calls.length, 0);
});

test("a dropped submit is NOT re-sent (the platform's duplicate guard is per process; a re-send could charge twice)", async () => {
  let n = 0;
  const flaky = http.createServer((req) => { n++; req.socket.destroy(); });
  await new Promise((r) => flaky.listen(0, r));
  try {
    const server = buildServer(new AetherwaveClient({ apiKey: "aw_live_test", baseUrl: `http://127.0.0.1:${flaky.address().port}` }), { local: false });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "t", version: "0" });
    await Promise.all([server.connect(a), c.connect(b)]);
    const r = await call(c, { prompt: "x", model: "seedance-2-mini", referenceVideos: [CLIP_DATA_URL] });
    assert.equal(r.isError, true);
    assert.equal(n, 1, "the submit was sent more than once");
  } finally {
    flaky.close();
  }
});

test("a resolution with no measured reference price is refused before sending", async () => {
  const c = await connect();
  const r26 = await call(c, { prompt: "x", model: "seedance-2-6-t2v", resolution: "4K", referenceVideos: [CLIP_DATA_URL] });
  assert.equal(r26.isError, true);
  assert.match(r26.text, /720p/);
  const rMini = await call(c, { prompt: "x", model: "seedance-2-mini", resolution: "1080p", referenceVideos: [CLIP_DATA_URL] });
  assert.equal(rMini.isError, true);
  assert.equal(calls.length, 0);
});

test("a data URL with parameters goes through unchanged; a model check needs no network", async () => {
  const c = await connect();
  const withParams = `data:video/mp4;codecs=avc1;base64,${CLIP.toString("base64")}`;
  const r = await call(c, { prompt: "x", model: "seedance-2-mini", resolution: "480p", referenceVideos: [withParams] });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(calls.find((x) => x.method === "POST").body.videoRefs, [withParams]);
  calls.length = 0;
  const bad = await call(c, { prompt: "x", character: "Nobody", referenceVideos: [CLIP_DATA_URL] });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /Seedance 2\.x/);
  assert.equal(calls.length, 0, "the character was looked up before the model was refused");
});

test("an oversized reference video is refused with a reference-video message, not a gallery one", async () => {
  const c = await connect();
  const big = "data:video/mp4;base64," + "A".repeat(100 * 1024 * 1024);
  const r = await call(c, { prompt: "x", model: "seedance-2-mini", referenceVideos: [big] });
  assert.equal(r.isError, true);
  assert.match(r.text, /reference video/i);
  assert.ok(!/gallery/i.test(r.text), r.text);
  assert.equal(calls.length, 0);
});
