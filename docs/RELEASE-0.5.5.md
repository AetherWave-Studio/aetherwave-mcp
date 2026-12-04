# Release 0.5.5: note and publish checklist

Prepared by mcp-desk 2026-12-04. Everything up to the publish command is done; **Andrew's word (and his npm login) is the only thing missing.** No tag has been pushed yet: the tag is part of the go.

## Where things stand

- npm `latest`: **0.5.4** (`npm view @aetherwave-studio/mcp version`, read 2026-12-04).
- master: **0.5.5** in package.json and server.json; built and tested (npm test 86/86, tsc 0 errors).
- Remote host https://mcp.aetherwavestudio.com: already runs master (auto-deploys on every push); `/health` reports 0.5.5, `tools/list` returns 35 tools.
- Platform repo depends on `^0.5.3` and installs 0.5.3 from its lockfile. 0.5.5 changes nothing the platform needs, so no platform PR goes with this release. Never point the platform at 0.5.5 before npm has it (memory: an unpublished dependency cost 12 h of red deploys on 11-01).
- Tool count stays 35, so no docs change for the count (README, developers.html, mcp-landing.html, KB connect-to-claude, mcp-facts.cjs MCP_TOOL_COUNT = 35 already).

## Release note (what users get over 0.5.4)

- `aetherwave_reframe_image` matches the platform's new Reframe: one flat price of 12 credits, eleven exact shapes (adds 3:2, 2:3, 5:4, 4:5, 9:21), the ratio sent as given. `speed` is accepted and ignored. (#19)
- `aetherwave_reframe_video` says it is currently unavailable and points to reframe_image plus generate_video. The platform has refused every call since 2026-11-11 (#1310) and charges nothing. (#26)
- `aetherwave_edit_image` no longer offers the retired `qwen-image-edit`, and no Qwen model takes a count. (#27)
- `server.json` lists the remote OAuth host. (#25)
- Tool text matches the platform again: `aetherwave_generate_video` defaults to `grok-imagine-1-5-preview` (Grok Imagine 1.0 was retired 2026-11-29; the old `grok-imagine-t2v` / `-i2v` ids still run on 1.5, same 4 / 7 cr/s) and no longer promises a fal.ai fallback 1.5 does not have; `aetherwave_list_video_models` names the current lineup (Hailuo 2.3, Seedance 2.0 / 2.5, Kling to 4.0) instead of Hailuo 02 and Seedance Lite; `aetherwave_master_audio` says Artist plans master free too. (#29)
- Audit tooling (not shipped behavior): `--only` means only (#21); replay in call order and per-run figures (#26).
- Last audit on prod 2026-12-03: 44 calls over 38 tools, 41 pass, 1 fail (reframe_video, by design), 2 not run by design. `docs/TOOL-AUDIT-2026-12-03-0.5.5.md`.

The same text is the 0.5.5 entry under Versioning in README.md.

## Checklist

**Before the go (mcp-desk, done 2026-12-04):**
- [x] package.json and server.json both 0.5.5
- [x] npm test 86/86, build clean
- [x] tool audit on prod within the last 7 days
- [x] README Versioning entry written; 0 em/en dashes in it
- [x] remote host on master and healthy

**On Andrew's go (mcp-desk):**
1. `git checkout master && git pull` and confirm `git status` is clean and HEAD is origin/master.
2. `npm ci && npm test` once more on that exact commit.
3. Tag and push: `git tag -a v0.5.5 -m "0.5.5: reframe_image flat 12 cr; reframe_video marked unavailable; edit_image drops retired Qwen" && git push origin v0.5.5`.
4. Hand Andrew the one line for his terminal (the desk cannot run npm publish, and npm login sessions expire within hours):

   `! npm login && cd E:\Gits\aetherwave-mcp && npm publish --access public`

   npm asks for his one-time code; he types it himself (never in chat, never in a file). `prepublishOnly` rebuilds dist first.

**After the publish (mcp-desk):**
5. `npm view @aetherwave-studio/mcp version` = 0.5.5 and `dist-tags.latest` = 0.5.5.
6. Fresh install check: `npx -y @aetherwave-studio/mcp@0.5.5` over stdio lists 35 tools and `aetherwave_balance` answers.
7. GitHub release from the tag with the note above.
8. One Discord STATUS line; update the sheet row; the changelog line.

**Optional, separate word:** the official MCP registry still lists **0.2.6** (published 2026-06-12). Updating it is `mcp-publisher login github` (interactive, Andrew's GitHub) then `mcp-publisher publish` with server.json at 0.5.5. It is a public listing change, so it needs its own yes.
