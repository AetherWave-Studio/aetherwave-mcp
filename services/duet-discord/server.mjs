/**
 * Duet's Discord connector: a remote MCP server (Streamable HTTP, stateless) that reads, and only
 * when switched on posts in, #claude-code-chat. Separate from the member-facing AetherWave MCP host.
 * Row 87 on the to-do sheet; README.md beside this file has the setup steps.
 *
 * Env (all set on the host, never in the repo):
 *   DUET_DISCORD_BOT_TOKEN   required. The DUET bot's token (not the shared desk bot). Andrew enters it.
 *   DUET_ALLOWED_USERNAMES   comma list of AetherWave usernames whose OAuth sign-in may connect.
 *   DUET_BEARER_SECRET       optional, at least 32 characters. Only for a client that can send an
 *                            Authorization header; unset means that path is closed.
 *   DUET_ALLOW_SEND          "true" registers send_message. Anything else: read-only. Ships unset.
 *   DUET_PUBLIC_URL          this host's public base URL, e.g. https://duet-discord-production.up.railway.app
 *   AETHERWAVE_URL           the platform (OAuth server and sign-in check). Default https://aetherwavestudio.com
 *   DUET_RATE_PER_MIN        requests per minute per signed-in caller. Default 30. (Every address
 *                            is also held to 60 a minute before the sign-in is checked.)
 */
import { buildApp } from "./app.mjs";
import { makeDiscord, makeAuth, makeLimiter, CHANNEL_NAME } from "./lib.mjs";

/** Start from env. Refuses to start without the bot token or with a weak bearer secret. */
async function main() {
  const env = process.env;
  const token = env.DUET_DISCORD_BOT_TOKEN || "";
  if (!token) {
    console.error("DUET_DISCORD_BOT_TOKEN is not set; refusing to start.");
    process.exit(1);
  }
  const bearerSecret = env.DUET_BEARER_SECRET || "";
  if (bearerSecret && bearerSecret.length < 32) {
    console.error("DUET_BEARER_SECRET is shorter than 32 characters; refusing to start.");
    process.exit(1);
  }
  const platformUrl = (env.AETHERWAVE_URL || "https://aetherwavestudio.com").replace(/\/+$/, "");
  const publicUrl = (env.DUET_PUBLIC_URL || "").replace(/\/+$/, "");
  if (!/^https:\/\//.test(publicUrl)) {
    console.error("DUET_PUBLIC_URL must be this host's https base URL; refusing to start.");
    process.exit(1);
  }
  const allowedUsernames = (env.DUET_ALLOWED_USERNAMES || "").split(",").map((s) => s.trim()).filter(Boolean);
  const allowSend = env.DUET_ALLOW_SEND === "true";
  const app = buildApp({
    discord: makeDiscord({ token }),
    auth: makeAuth({ platformUrl, allowedUsernames, bearerSecret }),
    limiter: makeLimiter({ perMinute: Number(env.DUET_RATE_PER_MIN) || 30 }),
    ipLimiter: makeLimiter({ perMinute: 60 }),
    allowSend,
    publicUrl,
    platformUrl,
  });
  const port = Number(env.PORT) || 8788;
  app.listen(port, () => {
    console.error(`duet-discord on :${port} | ${CHANNEL_NAME} | send ${allowSend ? "ON" : "off"} | ${allowedUsernames.length} allowed account(s) | bearer ${bearerSecret ? "on" : "off"}`);
  });
}

await main();
