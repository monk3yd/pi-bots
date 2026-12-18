# pi-bots

Isolated Pi bots backed by per-profile `PI_CODING_AGENT_DIR` directories under `~/.pi/profiles/<name>/` (override with `PI_BOTS_DIR`).

## Dependencies

- **[Pi](https://pi.dev)** (`pi` CLI on `PATH`)
- **Node.js `>= 22.19.0`** (native TypeScript execution via `--experimental-strip-types`)
- **[Herdr](https://herdr.dev)** (`herdr` CLI on `PATH`, inside a Herdr session with `HERDR_ENV=1`) — **required** for opening and focusing interactive bot tabs (`/bot`, `bot_manage` with `action: "open"`). Headless delegation (`bot_run`), `/roundtable` / `bot_roundtable`, and the Discord daemon work without Herdr.
- **Optional:**
  - **[`pi-tick`](https://github.com/monk3yd/pi-tick)** — for running scheduled crons inside isolated bot profiles via `--agent-dir ~/.pi/profiles/<name>`.
  - **`systemd --user`** (Linux) — if running `bin/pi-bots-discord.ts` as a background user service.

## Installation

```bash
pi install git:github.com/monk3yd/pi-bots
```

## Profile layout

```text
~/.pi/profiles/<name>/
├── profile.yaml      # metadata (description, default workspace)
├── SYSTEM.md         # bot system prompt (loaded natively by Pi)
├── settings.json     # model, thinking, defaultTools, profile-local packages
├── mcp.json          # profile-local MCP servers (empty {} by default)
├── auth.json         # symlink -> ~/.pi/agent/auth.json
├── skills/           # profile-local skills
├── extensions/       # profile-local extensions
├── sessions/         # persistent conversations for this bot only
└── workspace/        # default working directory when opening the bot
```

> Scheduled crons are orchestrated centrally by `pi-tick` (default profile) and executed inside a bot's isolated profile via `--agent-dir ~/.pi/profiles/<name>`.

## Roadmap

- **Phase 0:** Package scaffold + `~/.pi/profiles/family/` isolated profile.
- **Phase 1:** `/bot` TUI picker, Herdr tab launch/focus (`bot:<name>`), `/bot new|list|edit`, and `bot_manage`.
- **Phase 2:** `bot_run` headless isolated delegation (`pi --mode json` with `PI_CODING_AGENT_DIR`).
- **Phase 3:** `/roundtable` and `bot_roundtable` multi-bot discussions.
- **Phase 4:** Multi-bot Discord daemon (`bin/pi-bots-discord.ts`), mapping each Discord bot application to an isolated Pi profile (`family`, `research`, `work`, or `default`).

## Discord Daemon

Configure one or more Discord bot applications in `~/.pi/agent/bots-discord.json` (mode `0600`):

```json
{
  "replyTimeoutMs": 300000,
  "bots": [
    {
      "profile": "family",
      "botToken": "<family-bot-token>",
      "channels": ["<family-channel-id>"],
      "allowedUserIds": []
    }
  ]
}
```

- Each top-level message in a configured channel automatically opens a Discord thread backed by an isolated Pi session in that profile (`~/.pi/profiles/<profile>/`, or `~/.pi/agent/` for `"default"`).
- Replies inside that thread resume the same session (persisted in `~/.pi/agent/bots-discord-threads.json`), serialized per thread.
- Native Discord Slash Commands (registered automatically on connect): `/sessions` lists recent saved sessions (ephemeral), and `/session id:<id>` (with live autocomplete) opens a thread attached to an existing session without sending a prompt yet. (`!sessions` and `!session <id>` also work as text fallbacks.)
- Leave `allowedUserIds` empty (`[]`) to allow anyone in the private channel, or list Discord user IDs to restrict access.
- Requires the **Message Content Intent** enabled in the Discord Developer Portal for each bot application.

Run in foreground:

```bash
node --experimental-strip-types ./bin/pi-bots-discord.ts
```

Or via systemd user service:

```bash
systemctl --user enable --now pi-bots-discord.service
journalctl --user -u pi-bots-discord.service -f
```

## Acknowledgements

`pi-bots` was designed from scratch around native `PI_CODING_AGENT_DIR` isolation, taking architectural inspiration from two Pi community extensions:

- [`@nothumanwork/pi-bot`](https://github.com/thehumanworks/pi-extensions) — per-bot directory model, `/bot` TUI picker and management commands (`bot_manage`), and headless `bot_run` delegation (`pi --mode json` with session continuity).
- [`Pi-Personas`](https://github.com/tranhoangnguyen03/Pi-Personas) — multi-bot `/roundtable` structured discussions and cross-examination workflow.
