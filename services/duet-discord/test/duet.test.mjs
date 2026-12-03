/**
 * Duet's Discord connector: who gets in, and that nothing reaches any channel but #claude-code-chat.
 * Runs the real app on a random port with a fake Discord and a fake AetherWave sign-in check;
 * the Discord client under test is the real one (only fetch is faked), so the URLs asserted are
 * the URLs it would call.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../app.mjs";
import { makeDiscord, makeAuth, makeLimiter, CHANNEL_ID, discordErrorText, safeEqual } from "../lib.mjs";

const PLATFORM = "https://platform.test";
const ANDREW = "awo_andrew_token";
const STRANGER = "awo_stranger_token";
const SECRET = "s".repeat(40);
const BOT = "bot-token-never-shown";

/** A fake Discord + platform behind one fetch. Records every call. */
function fakeFetch({ discordStatus = 200, discordBody } = {}) {
  const calls = { discord: [], platform: [] };
  const impl = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith(PLATFORM)) {
      calls.platform.push(u);
      const auth = init.headers?.Authorization || "";
      if (auth === `Bearer ${ANDREW}`) return new Response(JSON.stringify({ success: true, username: "Andrew" }), { status: 200 });
      if (auth === `Bearer ${STRANGER}`) return new Response(JSON.stringify({ success: true, username: "someone" }), { status: 200 });
      if (auth === "Bearer awo_lowercase") return new Response(JSON.stringify({ success: true, username: "andrew" }), { status: 200 });
      if (auth === "Bearer awo_blocked") return new Response(JSON.stringify({ success: false, error: "blocked" }), { status: 403 });
      if (auth === "Bearer awo_gone") return new Response(JSON.stringify({ success: false }), { status: 404 });
      return new Response(JSON.stringify({ success: false }), { status: 401 });
    }
    calls.discord.push({ url: u, method: init.method, headers: init.headers, body: init.body });
    if (init.method === "POST") return new Response(JSON.stringify({ id: "999", timestamp: "2026-12-02T00:00:00Z" }), { status: discordStatus });
    const body = discordBody ?? [
      { id: "2", author: { username: "ClaudeCode", bot: true }, timestamp: "2026-12-02T10:00:00Z", content: "newest", attachments: [{ url: "https://cdn.test/a.png" }] },
      { id: "1", author: { username: "andrew", global_name: "Andrew" }, timestamp: "2026-12-02T09:00:00Z", content: "older" },
    ];
    return new Response(JSON.stringify(body), { status: discordStatus });
  };
  return { impl, calls };
}

/** Start the app; returns its URL, the recorded calls and a stop function. */
async function start({ allowSend = false, perMinute = 100, ipPerMinute, bearerSecret, discordStatus, discordBody } = {}) {
  const f = fakeFetch({ discordStatus, discordBody });
  const app = buildApp({
    discord: makeDiscord({ token: BOT, fetchImpl: f.impl }),
    auth: makeAuth({ platformUrl: PLATFORM, allowedUsernames: ["Andrew"], bearerSecret, fetchImpl: f.impl }),
    limiter: makeLimiter({ perMinute }),
    ipLimiter: ipPerMinute ? makeLimiter({ perMinute: ipPerMinute }) : undefined,
    allowSend,
    publicUrl: "https://duet.test",
    platformUrl: PLATFORM,
  });
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, calls: f.calls, stop: () => new Promise((r) => server.close(r)) };
}

/** An MCP client signed in with `token`. */
async function connect(url, token) {
  const client = new Client({ name: "duet-test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}

const rpc = (url, { token, path = "/mcp", body = { jsonrpc: "2.0", id: 1, method: "tools/list" } } = {}) =>
  fetch(`${url}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

test("no credential: 401 with the sign-in pointer, even for tools/list", async () => {
  const s = await start();
  try {
    const r = await rpc(s.url);
    assert.equal(r.status, 401);
    assert.equal(r.headers.get("www-authenticate"), 'Bearer resource_metadata="https://duet.test/.well-known/oauth-protected-resource"');
    const prm = await (await fetch(`${s.url}/.well-known/oauth-protected-resource`)).json();
    assert.deepEqual(prm.authorization_servers, [PLATFORM]);
    assert.equal(prm.resource, "https://duet.test/mcp");
    assert.equal(s.calls.discord.length, 0);
  } finally { await s.stop(); }
});

test("a secret in the query string is never read", async () => {
  const s = await start({ bearerSecret: SECRET });
  try {
    assert.equal((await rpc(s.url, { path: `/mcp?token=${SECRET}` })).status, 401);
    assert.equal((await rpc(s.url, { path: `/mcp?access_token=${ANDREW}` })).status, 401);
    assert.equal(s.calls.discord.length, 0);
  } finally { await s.stop(); }
});

test("a signed-in account not on the allowlist gets 403 and reaches nothing", async () => {
  const s = await start();
  try {
    assert.equal((await rpc(s.url, { token: STRANGER })).status, 403);
    assert.equal((await rpc(s.url, { token: "awo_revoked" })).status, 401);
    assert.equal((await rpc(s.url, { token: "aw_live_somekey" })).status, 401, "an API key is not a sign-in here");
    assert.equal(s.calls.discord.length, 0);
  } finally { await s.stop(); }
});

test("allowed sign-in reads #claude-code-chat newest first, with the bot token and a User-Agent", async () => {
  const s = await start();
  try {
    const c = await connect(s.url, ANDREW);
    const tools = (await c.listTools()).tools.map((t) => t.name);
    assert.deepEqual(tools, ["read_messages"], "send ships off: the tool does not exist");
    const r = await c.callTool({ name: "read_messages", arguments: { limit: 2 } });
    assert.ok(!r.isError);
    const out = JSON.parse(r.content[0].text);
    assert.equal(out.channel, "#claude-code-chat");
    assert.deepEqual(out.messages.map((m) => m.content), ["newest", "older"]);
    assert.equal(out.messages[0].authorIsBot, true, "routine bot posts are not hidden");
    assert.deepEqual(out.messages[0].attachments, ["https://cdn.test/a.png"]);
    assert.equal(out.messages[1].author, "Andrew");
    assert.equal(s.calls.discord.length, 1);
    assert.equal(s.calls.discord[0].url, `https://discord.com/api/v10/channels/${CHANNEL_ID}/messages?limit=2`);
    assert.equal(s.calls.discord[0].headers.Authorization, `Bot ${BOT}`);
    assert.match(s.calls.discord[0].headers["User-Agent"], /^DiscordBot \(/);
    assert.ok(!JSON.stringify(r).includes(BOT), "the bot token never appears in a result");
    await c.close();
  } finally { await s.stop(); }
});

test("CHANNEL LOCK: any channel, guild or url argument is refused and Discord is never called", async () => {
  const s = await start({ allowSend: true });
  try {
    const c = await connect(s.url, ANDREW);
    const attempts = [
      ["read_messages", { channel: "123" }],
      ["read_messages", { channelId: "123", limit: 5 }],
      ["read_messages", { channel_id: "123" }],
      ["read_messages", { guild: "1", server: "x" }],
      ["read_messages", { url: "https://discord.com/api/v10/channels/123/messages" }],
      ["read_messages", { limit: 5, constructor: "x" }],
      ["send_message", { content: "hi", channel: "123" }],
      ["send_message", { content: "hi", channelId: "general" }],
    ];
    for (const [name, args] of attempts) {
      let refused = false;
      try {
        const r = await c.callTool({ name, arguments: args });
        refused = !!r.isError;
      } catch {
        refused = true;
      }
      assert.ok(refused, `${name} ${JSON.stringify(args)} must be refused`);
    }
    assert.equal(s.calls.discord.length, 0, "no refused call reached Discord");
    // A real own "__proto__" key slips past zod's unknown-key check (zod skips that key), but the
    // channel is a constant, so even this reaches only #claude-code-chat.
    await c.callTool({ name: "read_messages", arguments: JSON.parse('{"limit":5,"__proto__":{"channel":"123","channelId":"123"}}') });
    assert.equal(s.calls.discord.length, 1);
    assert.equal(s.calls.discord[0].url, `https://discord.com/api/v10/channels/${CHANNEL_ID}/messages?limit=5`);
    // and the legitimate shapes go only to the fixed channel
    await c.callTool({ name: "read_messages", arguments: {} });
    await c.callTool({ name: "send_message", arguments: { content: "hello" } });
    for (const call of s.calls.discord) assert.ok(call.url.startsWith(`https://discord.com/api/v10/channels/${CHANNEL_ID}/messages`), call.url);
    await c.close();
  } finally { await s.stop(); }
});

test("CHANNEL LOCK in the source: one channel id, built only from the constant, nothing from env", () => {
  const lib = readFileSync(new URL("../lib.mjs", import.meta.url), "utf8");
  const app = readFileSync(new URL("../app.mjs", import.meta.url), "utf8");
  const server = readFileSync(new URL("../server.mjs", import.meta.url), "utf8");
  const ids = (lib + app + server).match(/\b\d{17,20}\b/g) || [];
  assert.deepEqual([...new Set(ids)], [CHANNEL_ID], "no other snowflake id anywhere");
  assert.equal((lib.match(/channels\//g) || []).length, 1, "exactly one place builds a channel URL");
  assert.match(lib, /channels\/\$\{CHANNEL_ID\}\/messages/);
  assert.ok(!/process\.env/.test(lib) && !/process\.env/.test(app), "the channel cannot come from env");
  assert.ok(!/CHANNEL/.test(server.replace(/CHANNEL_NAME/g, "")), "server.mjs never names a channel id");
});

test("send_message: no pings, 2000-character limit refused not cut, posted id returned", async () => {
  const s = await start({ allowSend: true });
  try {
    const c = await connect(s.url, ANDREW);
    assert.deepEqual((await c.listTools()).tools.map((t) => t.name).sort(), ["read_messages", "send_message"]);
    const long = await c.callTool({ name: "send_message", arguments: { content: "x".repeat(2001) } });
    assert.ok(long.isError);
    assert.match(long.content[0].text, /2001 characters.*Nothing was posted/);
    assert.equal(s.calls.discord.length, 0);
    const ok = await c.callTool({ name: "send_message", arguments: { content: "@everyone hello" } });
    assert.ok(!ok.isError);
    assert.equal(JSON.parse(ok.content[0].text).id, "999");
    assert.deepEqual(JSON.parse(s.calls.discord[0].body), { content: "@everyone hello", allowed_mentions: { parse: [] } });
    await c.close();
  } finally { await s.stop(); }
});

test("with send off, calling send_message by name fails and posts nothing", async () => {
  const s = await start({ allowSend: false });
  try {
    const c = await connect(s.url, ANDREW);
    let refused = false;
    try { refused = !!(await c.callTool({ name: "send_message", arguments: { content: "hi" } })).isError; } catch { refused = true; }
    assert.ok(refused);
    assert.equal(s.calls.discord.length, 0);
    await c.close();
  } finally { await s.stop(); }
});

test("Discord's own error text comes back plainly", async () => {
  assert.equal(discordErrorText(403, { message: "Missing Access", code: 50001 }), "Discord answered 403: Missing Access (Discord code 50001).");
  assert.equal(discordErrorText(429, { message: "You are being rate limited.", retry_after: 1.2 }), "Discord answered 429: You are being rate limited.. Retry after 2 s.");
  const s = await start({ discordStatus: 403, discordBody: { message: "Missing Access", code: 50001 } });
  try {
    const c = await connect(s.url, ANDREW);
    const r = await c.callTool({ name: "read_messages", arguments: {} });
    assert.ok(r.isError);
    assert.match(r.content[0].text, /Discord answered 403: Missing Access \(Discord code 50001\)/);
    await c.close();
  } finally { await s.stop(); }
});

test("rate limit: 429 with Retry-After past the per-minute budget", async () => {
  const s = await start({ perMinute: 2 });
  try {
    assert.notEqual((await rpc(s.url, { token: ANDREW })).status, 429);
    assert.notEqual((await rpc(s.url, { token: ANDREW })).status, 429);
    const third = await rpc(s.url, { token: ANDREW });
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get("retry-after")) > 0);
  } finally { await s.stop(); }
});

test("bearer secret: off unless set, at least 32 characters, exact match only", async () => {
  const off = await start();
  try { assert.equal((await rpc(off.url, { token: SECRET })).status, 401); } finally { await off.stop(); }
  const weak = await start({ bearerSecret: "short-secret" });
  try { assert.equal((await rpc(weak.url, { token: "short-secret" })).status, 401, "a short secret is never honoured"); } finally { await weak.stop(); }
  const on = await start({ bearerSecret: SECRET });
  try {
    assert.equal((await rpc(on.url, { token: SECRET })).status, 200);
    assert.equal((await rpc(on.url, { token: SECRET + "x" })).status, 401);
    assert.equal((await rpc(on.url, { token: SECRET.slice(0, -1) })).status, 401);
  } finally { await on.stop(); }
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
});

test("a sign-in verdict is cached for 5 minutes, then checked again", async () => {
  let t = 0;
  const f = fakeFetch();
  const check = makeAuth({ platformUrl: PLATFORM, allowedUsernames: ["Andrew"], fetchImpl: f.impl, now: () => t });
  assert.equal((await check(ANDREW)).ok, true);
  assert.equal((await check(ANDREW)).ok, true);
  assert.equal(f.calls.platform.length, 1);
  t += 5 * 60_000 + 1;
  assert.equal((await check(ANDREW)).ok, true);
  assert.equal(f.calls.platform.length, 2);
  // the allowlist is exact, case included: the platform lets "andrew" and "Andrew" be two members
  assert.equal((await check("awo_lowercase")).ok, false);
  // a blocked (403) or deleted (404) account is a final refusal, not an outage, and is remembered
  const before = f.calls.platform.length;
  assert.deepEqual([(await check("awo_blocked")).status, (await check("awo_gone")).status], [403, 403]);
  assert.equal((await check("awo_blocked")).status, 403);
  assert.equal((await check("awo_junk")).status, 401);
  assert.equal((await check("awo_junk")).status, 401);
  assert.equal(f.calls.platform.length, before + 3, "refusals are cached: repeats do not call the platform");
  const empty = makeAuth({ platformUrl: PLATFORM, allowedUsernames: [], fetchImpl: f.impl });
  assert.equal((await empty(ANDREW)).ok, false, "an empty allowlist lets nobody in");
});

test("a stranger looping junk tokens is stopped per address before any platform call", async () => {
  const s = await start({ ipPerMinute: 3 });
  try {
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await rpc(s.url, { token: `awo_junk_${i}` })).status);
    assert.deepEqual(codes, [401, 401, 401, 429, 429, 429]);
    assert.equal(s.calls.platform.length, 3, "the limited requests never reached the platform");
  } finally { await s.stop(); }
});

test("nothing posted is hidden: embed fields, forwards, stickers and polls come through", async () => {
  const s = await start({
    discordBody: [
      { id: "3", author: { username: "Hook", bot: true }, timestamp: "t", content: "", embeds: [{ fields: [{ name: "Deploy", value: "ok" }], footer: { text: "railway" } }] },
      { id: "2", author: { username: "a" }, timestamp: "t", content: "", message_snapshots: [{ message: { content: "forwarded words", attachments: [{ url: "https://cdn.test/f.png" }] } }] },
      { id: "1", author: { username: "b" }, timestamp: "t", content: "", sticker_items: [{ name: "wave" }], poll: { question: { text: "Ship?" }, answers: [{ poll_media: { text: "yes" } }] } },
    ],
  });
  try {
    const c = await connect(s.url, ANDREW);
    const out = JSON.parse((await c.callTool({ name: "read_messages", arguments: {} })).content[0].text).messages;
    assert.deepEqual(out[0].embeds, ["Deploy: ok\nrailway"]);
    assert.deepEqual(out[1].forwarded, [{ content: "forwarded words", attachments: ["https://cdn.test/f.png"] }]);
    assert.deepEqual(out[2].stickers, ["wave"]);
    assert.deepEqual(out[2].poll, { question: "Ship?", answers: ["yes"] });
    await c.close();
  } finally { await s.stop(); }
});

test("send_message counts characters as Discord does and refuses a blank message", async () => {
  const s = await start({ allowSend: true });
  try {
    const c = await connect(s.url, ANDREW);
    const emoji = "🎵".repeat(1500); // 1500 characters, 3000 UTF-16 units
    assert.ok(!(await c.callTool({ name: "send_message", arguments: { content: emoji } })).isError);
    let refused = false;
    try { refused = !!(await c.callTool({ name: "send_message", arguments: { content: "   " } })).isError; } catch { refused = true; }
    assert.ok(refused, "blank content refused");
    assert.equal(s.calls.discord.length, 1, "only the emoji message was posted");
    await c.close();
  } finally { await s.stop(); }
});
