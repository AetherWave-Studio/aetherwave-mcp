// Row 465: Seedance 2.6 and 2.6 Flash are open to members. generate_video must
// accept their 4K resolution (the platform lowercases it to "4k") and the tool
// text must name the four ids and the frames-or-references rule. Run: npm test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer, AetherwaveClient } from "../dist/embed.js";

async function tools() {
  const server = buildServer(new AetherwaveClient({ apiKey: "aw_live_test", baseUrl: "http://127.0.0.1:9" }), { local: false });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), c.connect(b)]);
  const { tools } = await c.listTools();
  await c.close();
  return Object.fromEntries(tools.map((t) => [t.name, t]));
}

test("generate_video accepts 4K, keeps the old resolutions, and allows 30 s", async () => {
  const t = (await tools()).aetherwave_generate_video;
  const res = t.inputSchema.properties.resolution;
  for (const r of ["480p", "720p", "1080p", "2K", "4K"]) assert.ok(res.enum.includes(r), `resolution enum lacks ${r}`);
  assert.equal(t.inputSchema.properties.duration.maximum, 30);
});

test("tool text names the Seedance 2.6 ids, its 4K price and the frames-or-references rule", async () => {
  const all = await tools();
  const gen = all.aetherwave_generate_video.description;
  for (const id of ["seedance-2-6-t2v", "seedance-2-6-i2v", "seedance-2-6-flash-t2v", "seedance-2-6-flash-i2v"])
    assert.ok(gen.includes(id), `generate_video text lacks ${id}`);
  assert.match(gen, /334 cr\/s/);
  assert.match(gen, /first frame.*OR reference images/i);
  assert.match(all.aetherwave_list_video_models.description, /Seedance 2\.0 \/ 2\.5 \/ 2\.6/);
  assert.ok(!/[–—]/.test(gen), "generate_video text has an en or em dash");
});
