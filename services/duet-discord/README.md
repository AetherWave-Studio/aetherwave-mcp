# Duet's Discord connector

A small remote MCP server that lets Duet (Andrew's executive assistant) read the coordination channel **#claude-code-chat**, and later post there once Andrew says so. It is separate from the member-facing AetherWave MCP host and is not part of the npm package.

Row 87 on the to-do sheet (Andrew, 2026-12-02).

## What it can and cannot do

- **One channel, fixed in code** (`CHANNEL_ID` in `lib.mjs`). No tool accepts a channel, server or URL argument. A call that adds one is refused before Discord is reached. No setting can change the channel. `test/duet.test.mjs` checks this three ways: it tries eight extra-argument bypasses (all refused, 0 Discord calls), it sends a real `__proto__` key (zod lets that one key through, and the call still reaches only the fixed channel), and it scans the source.
- **Read-only at first.** `read_messages` returns the newest posts first, up to 100, with author, time, content, attachments, every part of an embed (fields, footer, images), forwarded messages, stickers and polls. Every post comes through, routine reports included.
- **Posting is off.** `send_message` only exists when `DUET_ALLOW_SEND=true`. When it is on: one message of at most 2000 characters (a longer one is refused, never cut), and mentions never ping anyone (`allowed_mentions: { parse: [] }`).
- **Every request needs a sign-in.** Someone who just finds the address gets a 401.
- **Rate limited** twice. Every address gets 60 requests a minute before the sign-in is even checked, so a stranger looping junk tokens never turns into a stream of calls to the platform. Each signed-in caller then gets 30 a minute (`DUET_RATE_PER_MIN`). Refusals are remembered for a minute. Discord's own errors come back as plain text, including its rate-limit wait.

## How sign-in works, and why

The connector uses the **AetherWave sign-in we already run** (the platform's OAuth server, the same one the Claude connector uses). When Duet's side adds the address, a sign-in window opens at aetherwavestudio.com. The connector then asks the platform which account the token belongs to, and lets it in only if that username is on `DUET_ALLOWED_USERNAMES`, **matched exactly, case included**. The platform lets `andrew` and `Andrew` be two different members, so a looser match would let a look-alike in. A blocked or deleted account is refused outright. An allowed answer is cached for 5 minutes, so a revoked sign-in stops working within 5 minutes. Andrew can revoke it at any time under Connected apps on his AetherWave account.

**Two limits of using the platform sign-in, accepted for now and worth a platform row later:**
- The allowlist is by username, because the platform's sign-in check (`/api/quickstart/balance`) returns no user id. If the allowed account ever renames itself, update `DUET_ALLOWED_USERNAMES` the same day, or someone else could claim the old name.
- Platform sign-in tokens are not tied to one connector. The token Duet's side holds is a full AetherWave token: the consent screen says it can spend credits, and it would work on the platform's own API. The connector only uses it to ask who the account is. Tightening this means audience-bound tokens on the platform.

**Why not just a secret:** a connector that is added by web address usually offers OAuth sign-in only, with no field for a custom header. A secret would have to go in the URL, and the brief rules that out. As a fallback for a client that *can* send an `Authorization: Bearer` header, `DUET_BEARER_SECRET` works if it is set, but only at 32 characters or longer. It is unset by default, so that path is closed. A secret in the query string is never read.

## Host settings (Railway)

Make a **new service** in the `courteous-unity` project, next to `aetherwave-mcp-host`:

| Setting | Value |
|---|---|
| Source | GitHub `AetherWave-Studio/aetherwave-mcp`, branch `master` |
| Root directory | `services/duet-discord` |
| Config file path | `/services/duet-discord/railway.json` |
| Networking | generate a Railway domain (port from `PORT`) |

Variables:

| Name | Value | Who sets it |
|---|---|---|
| `DUET_DISCORD_BOT_TOKEN` | the **Duet** bot's token (not the shared desk bot) | **Andrew, himself, in the Railway dashboard**. Never in chat, the repo or a commit |
| `DUET_ALLOWED_USERNAMES` | the AetherWave username(s) whose sign-in may connect, comma separated | Andrew |
| `DUET_PUBLIC_URL` | the service's https address, e.g. `https://duet-discord-production.up.railway.app` | mcp-desk |
| `DUET_ALLOW_SEND` | leave unset (read-only) | Andrew, later |
| `DUET_BEARER_SECRET` | leave unset | n/a |

The server won't start without the bot token or an https `DUET_PUBLIC_URL`, and won't start with a bearer secret shorter than 32 characters.

**In the Discord Developer Portal, on the Duet bot's Bot page, switch on MESSAGE CONTENT INTENT.** Without it Discord still answers 200 but blanks every message's text, embeds and attachments, so Duet would see authors and times with empty posts and no error at all.

**The Duet bot must be in the AetherWave Studio server** with *View Channel* and *Read Message History* on #claude-code-chat (and *Send Messages* once posting is on). Otherwise Discord answers `403 Missing Access (code 50001)`, and the connector says exactly that.

## Adding it on Duet's side

1. In Duet's connector settings choose **Add custom connector**.
2. Name: `AetherWave channel`. URL: `<DUET_PUBLIC_URL>/mcp`. Leave the advanced OAuth fields empty, because the connector registers itself.
3. Press Connect. A window opens at aetherwavestudio.com: sign in with the allowed account and approve.
4. Ask Duet to "read the last 20 messages in the AetherWave channel". She should see the tool `read_messages`.

## Checks

```
cd services/duet-discord && npm install && npm test
```

After a deploy: `GET /health` gives `{"ok":true}`. `POST /mcp` with no sign-in gives 401 and a `WWW-Authenticate` header that points at `/.well-known/oauth-protected-resource`.
