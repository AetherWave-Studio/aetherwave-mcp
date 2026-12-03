/**
 * Duet's Discord connector: the parts that decide who gets in and what reaches Discord.
 * Kept free of Express so the tests drive them directly.
 *
 * SECURITY SHAPE (row 87, 2026-12-02):
 *   - ONE channel, fixed in code below. No tool takes a channel, guild or URL argument, no env var
 *     names a channel, and every Discord URL is built from CHANNEL_ID. Extra arguments a caller
 *     sends are refused, not ignored.
 *   - Posting is a separate tool that is only REGISTERED when DUET_ALLOW_SEND is exactly "true".
 *     With it off, the tool does not exist, so no prompt can call it.
 *   - Every request needs a credential: an AetherWave OAuth token (awo_) whose account username is
 *     on DUET_ALLOWED_USERNAMES, or, only if DUET_BEARER_SECRET is set, that exact secret.
 *   - The bot token lives only in DUET_DISCORD_BOT_TOKEN on the host. It is never logged, never
 *     returned, never put in a URL.
 */
import crypto from "node:crypto";
import { z } from "zod";

/** #claude-code-chat. The only channel this connector can read or post to. */
export const CHANNEL_ID = "1476688247991042069";
export const CHANNEL_NAME = "#claude-code-chat";
const DISCORD_API = "https://discord.com/api/v10";
/* Discord's documented bot User-Agent form. A request without one is answered 401/403 in ways that
 * look like a dead token (platform CLAUDE.md gotcha), so it is always sent. */
const USER_AGENT = "DiscordBot (https://aetherwavestudio.com, 1.0) duet-connector";
const MAX_POST = 2000;

/* ------------------------------------------------------------------------------------------------
 * Discord
 * ---------------------------------------------------------------------------------------------- */

/**
 * Build the one Discord URL this connector may call. Takes no channel: there is nothing to pass.
 * @param {"read"|"send"} op
 * @param {number} [limit] messages to read, already clamped
 * @returns {string}
 */
export function channelUrl(op, limit) {
  const base = `${DISCORD_API}/channels/${CHANNEL_ID}/messages`;
  return op === "read" ? `${base}?limit=${limit}` : base;
}

/**
 * Turn a Discord error response into plain text the assistant can repeat. Never includes the token.
 * @param {number} status
 * @param {any} body parsed JSON body, or text
 * @returns {string}
 */
export function discordErrorText(status, body) {
  if (body && typeof body === "object") {
    const msg = typeof body.message === "string" ? body.message : "no message";
    const code = body.code !== undefined ? ` (Discord code ${body.code})` : "";
    const retry = typeof body.retry_after === "number" ? ` Retry after ${Math.ceil(body.retry_after)} s.` : "";
    return `Discord answered ${status}: ${msg}${code}.${retry}`;
  }
  const text = typeof body === "string" && body.trim() ? body.trim().slice(0, 300) : "no body";
  return `Discord answered ${status}: ${text}`;
}

/**
 * Shape one Discord message for the assistant: who, when, what. Everything a reader would see is
 * kept as text or links: attachments, every part of an embed (author, title, description, fields,
 * footer, image), forwarded messages, stickers and polls, so nothing posted is hidden.
 * @param {any} m a Discord message object
 */
export function shapeMessage(m) {
  const out = {
    id: String(m?.id ?? ""),
    author: m?.author?.global_name || m?.author?.username || "unknown",
    authorIsBot: !!m?.author?.bot,
    time: m?.timestamp ?? null,
    content: typeof m?.content === "string" ? m.content : "",
  };
  if (m?.edited_timestamp) out.edited = m.edited_timestamp;
  if (Array.isArray(m?.attachments) && m.attachments.length) out.attachments = m.attachments.map((a) => a?.url).filter(Boolean);
  if (Array.isArray(m?.embeds) && m.embeds.length) {
    const embeds = m.embeds.map(embedText).filter(Boolean);
    if (embeds.length) out.embeds = embeds;
  }
  if (Array.isArray(m?.message_snapshots) && m.message_snapshots.length) {
    out.forwarded = m.message_snapshots.map((snap) => shapeMessage({ ...snap?.message, author: m.author, id: m.id, timestamp: snap?.message?.timestamp }))
      .map(({ content, attachments, embeds }) => ({ content, ...(attachments ? { attachments } : {}), ...(embeds ? { embeds } : {}) }));
  }
  if (Array.isArray(m?.sticker_items) && m.sticker_items.length) out.stickers = m.sticker_items.map((x) => x?.name).filter(Boolean);
  if (m?.poll?.question?.text) {
    out.poll = { question: m.poll.question.text, answers: (m.poll.answers || []).map((a) => a?.poll_media?.text).filter(Boolean) };
  }
  if (m?.message_reference?.message_id) out.replyTo = String(m.message_reference.message_id);
  return out;
}

/**
 * One embed as plain text: author, title, description, each field as "name: value", footer, and
 * image/thumbnail/link URLs. Capped at 4000 characters.
 * @param {any} e a Discord embed
 */
function embedText(e) {
  if (!e || typeof e !== "object") return "";
  const parts = [
    e.author?.name,
    e.title,
    e.description,
    ...(Array.isArray(e.fields) ? e.fields.map((f) => [f?.name, f?.value].filter(Boolean).join(": ")) : []),
    e.footer?.text,
    e.url,
    e.image?.url,
    e.thumbnail?.url,
    e.video?.url,
  ].filter((p) => typeof p === "string" && p.trim());
  return parts.join("\n").slice(0, 4000);
}

/**
 * A minimal Discord REST client bound to the one channel.
 * @param {{ token: string, fetchImpl?: typeof fetch }} opts
 */
export function makeDiscord({ token, fetchImpl = fetch }) {
  if (!token) throw new Error("DUET_DISCORD_BOT_TOKEN is not set");
  const headers = { Authorization: `Bot ${token}`, "User-Agent": USER_AGENT };

  async function call(url, init) {
    let res;
    try {
      res = await fetchImpl(url, { ...init, headers: { ...headers, ...(init?.headers || {}) }, signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      throw new Error(`Could not reach Discord: ${e?.name === "TimeoutError" ? "timed out after 15 s" : String(e?.message || e).slice(0, 200)}`);
    }
    const raw = await res.text();
    let body = raw;
    try { body = raw ? JSON.parse(raw) : null; } catch { /* keep text */ }
    if (!res.ok) throw new Error(discordErrorText(res.status, body));
    return body;
  }

  return {
    /**
     * Newest first, as Discord returns them.
     * @param {number} limit 1..100
     */
    async read(limit) {
      const n = Math.max(1, Math.min(100, Math.floor(Number(limit) || 50)));
      const list = await call(channelUrl("read", n), { method: "GET" });
      return Array.isArray(list) ? list.map(shapeMessage) : [];
    },
    /**
     * Post as the Duet bot. Mentions are never parsed, so a post cannot ping @everyone or a role.
     * @param {string} content 1..2000 characters
     */
    async send(content) {
      const m = await call(channelUrl("send"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
      });
      return { id: String(m?.id ?? ""), time: m?.timestamp ?? null };
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Who gets in
 * ---------------------------------------------------------------------------------------------- */

/**
 * Constant-time string compare (lengths differ = false, without leaking where).
 * @param {string} a
 * @param {string} b
 */
export function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb) && String(a).length === String(b).length;
}

/**
 * Read the credential from the Authorization header only. A secret in a URL is never accepted.
 * @param {string|undefined} header
 * @returns {string|null}
 */
export function bearerFrom(header) {
  if (!header || !/^Bearer\s+/i.test(header)) return null;
  const t = header.replace(/^Bearer\s+/i, "").trim();
  return t || null;
}

/**
 * Decide whether a credential may use the connector.
 *
 * awo_ tokens are checked against the platform (GET /api/quickstart/balance resolves the token to
 * its account) and the username must be on the allowlist EXACTLY, case included: the platform keeps
 * usernames unique only case-sensitively, so "andrew" may be a different member from "Andrew".
 * An allowed verdict is cached 5 minutes (a revoked token stops within 5 minutes); a refusal is
 * cached 1 minute, so a flood of junk tokens does not become a flood of platform calls.
 *
 * @param {{ platformUrl: string, allowedUsernames: string[], bearerSecret?: string, fetchImpl?: typeof fetch, now?: () => number }} opts
 */
export function makeAuth({ platformUrl, allowedUsernames, bearerSecret, fetchImpl = fetch, now = Date.now }) {
  const allowed = new Set(allowedUsernames.map((u) => u.trim()).filter(Boolean));
  const cache = new Map(); // sha256(token) -> { ok, who, status, reason, until }
  const TTL = 5 * 60_000;
  const DENY_TTL = 60_000;
  const remember = (key, v) => {
    cache.set(key, v);
    if (cache.size > 1000) cache.delete(cache.keys().next().value);
    return v.ok ? { ok: true, who: v.who } : { ok: false, status: v.status, reason: v.reason };
  };

  /**
   * @param {string|null} token
   * @returns {Promise<{ ok: true, who: string } | { ok: false, status: 401|403|503, reason: string }>}
   */
  return async function check(token) {
    if (!token) return { ok: false, status: 401, reason: "no credential" };
    if (bearerSecret && bearerSecret.length >= 32 && safeEqual(token, bearerSecret)) return { ok: true, who: "bearer-secret" };
    if (!token.startsWith("awo_")) return { ok: false, status: 401, reason: "unrecognised credential" };
    if (allowed.size === 0) return { ok: false, status: 403, reason: "no account is allowed (DUET_ALLOWED_USERNAMES is empty)" };

    const key = crypto.createHash("sha256").update(token).digest("hex");
    const hit = cache.get(key);
    if (hit && hit.until > now()) return hit.ok ? { ok: true, who: hit.who } : { ok: false, status: hit.status, reason: hit.reason };

    let res;
    try {
      res = await fetchImpl(`${platformUrl}/api/quickstart/balance`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return { ok: false, status: 503, reason: "could not verify the sign-in with AetherWave" };
    }
    if (res.status === 401) return remember(key, { ok: false, status: 401, reason: "sign-in expired or revoked", until: now() + DENY_TTL });
    // 403 (blocked account) and 404 (deleted account) are final answers, not outages.
    if (res.status === 403 || res.status === 404) return remember(key, { ok: false, status: 403, reason: "account blocked or gone", until: now() + DENY_TTL });
    if (!res.ok) return { ok: false, status: 503, reason: `AetherWave answered ${res.status} while verifying the sign-in` };
    const body = await res.json().catch(() => null);
    const username = typeof body?.username === "string" ? body.username : "";
    const ok = !!username && allowed.has(username);
    return ok
      ? remember(key, { ok: true, who: username, until: now() + TTL })
      : remember(key, { ok: false, status: 403, reason: "account not allowed", until: now() + DENY_TTL });
  };
}

/**
 * Fixed-window limiter per caller.
 * @param {{ perMinute: number, now?: () => number }} opts
 */
export function makeLimiter({ perMinute, now = Date.now }) {
  const windows = new Map(); // who -> { start, count }
  return function take(who) {
    const t = now();
    const w = windows.get(who);
    if (!w || t - w.start >= 60_000) {
      windows.set(who, { start: t, count: 1 });
      return { ok: true };
    }
    if (w.count >= perMinute) return { ok: false, retryAfter: Math.ceil((w.start + 60_000 - t) / 1000) };
    w.count++;
    return { ok: true };
  };
}

/* ------------------------------------------------------------------------------------------------
 * Tools
 * ---------------------------------------------------------------------------------------------- */

const text = (obj) => ({ content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }] });
const fail = (msg) => ({ isError: true, content: [{ type: "text", text: `Error: ${msg}` }] });

/** Arguments are strict: an unknown key (channel, channelId, guild, url...) is refused, not dropped. */
export const readArgs = z
  .object({ limit: z.number().int().min(1).max(100).optional().describe("How many messages, 1 to 100. Default 50.") })
  .strict();
export const sendArgs = z
  .object({ content: z.string().refine((v) => v.trim().length > 0, "content is blank").describe("The message text, 1 to 2000 characters.") })
  .strict();

/**
 * Register the tools on an MCP server. The strict schemas are passed whole, so the SDK itself
 * refuses a call that carries any key besides the ones listed.
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {{ discord: ReturnType<typeof makeDiscord>, allowSend: boolean }} deps
 */
export function registerTools(server, { discord, allowSend }) {
  server.registerTool(
    "read_messages",
    {
      title: `Read ${CHANNEL_NAME}`,
      description:
        `Reads the latest messages in ${CHANNEL_NAME}, the AetherWave coordination channel, newest first, with author, time and content. ` +
        "Every post is returned, routine reports included. This connector can only read this one channel.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: readArgs,
    },
    async (args) => {
      try {
        const messages = await discord.read(args.limit ?? 50);
        return text({ channel: CHANNEL_NAME, count: messages.length, order: "newest first", messages });
      } catch (e) {
        return fail(String(e?.message || e));
      }
    },
  );

  if (!allowSend) return;
  server.registerTool(
    "send_message",
    {
      title: `Post in ${CHANNEL_NAME}`,
      description:
        `Posts one message in ${CHANNEL_NAME} as the Duet bot. Up to 2000 characters; a longer message is refused, not cut, so split it into numbered parts. ` +
        "Mentions are not turned into pings. This connector can only post in this one channel.",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      inputSchema: sendArgs,
    },
    async (args) => {
      const chars = [...args.content].length; // code points, as Discord counts them
      if (chars > MAX_POST) {
        return fail(`The message is ${chars} characters; Discord's limit is ${MAX_POST}. Nothing was posted. Split it into numbered parts (1/2, 2/2).`);
      }
      try {
        const posted = await discord.send(args.content);
        return text({ posted: true, channel: CHANNEL_NAME, ...posted });
      } catch (e) {
        return fail(`${String(e?.message || e)} Nothing was posted.`);
      }
    },
  );
}

