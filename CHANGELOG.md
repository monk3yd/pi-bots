# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-18

### Added
- **Isolated Pi bot profiles (`PI_CODING_AGENT_DIR`)**: per-profile directory layout under `~/.pi/profiles/<name>/` (`profile.yaml`, `SYSTEM.md`, `settings.json`, `mcp.json`, `auth.json` symlink, `skills/`, `extensions/`, `sessions/`, `workspace/`), overridable via `PI_BOTS_DIR`.
- **Interactive management & Herdr integration**: `/bot` TUI picker, `/bot new|list|edit`, `bot_manage` tool, and Herdr tab launch/focus (`bot:<name>`).
- **Headless isolated delegation (`bot_run`)**: runs `pi --mode json` inside a bot's own `PI_CODING_AGENT_DIR` with session continuity (`"last"` or explicit session ID), recursion depth guard (`MAX_BOT_RUN_DEPTH`), prompt protection, and process-group `SIGKILL` escalation on cancellation.
- **Multi-bot roundtables (`/roundtable`, `bot_roundtable`)**: structured 1–3 round parallel discussions across 2+ isolated bots with cross-examination and transcript synthesis.
- **Multi-bot Discord daemon (`bin/pi-bots-discord.ts`)**:
  - Maps multiple Discord bot applications to isolated Pi profiles via `~/.pi/agent/bots-discord.json` (`0600`).
  - Automatic per-thread session persistence (`bots-discord-threads.json`), serialized per thread.
  - Native Discord Slash Commands (`/sessions`, `/session` with live autocomplete, and `/view`) plus `!sessions`/`!session` text fallbacks.
  - Full turn-by-turn session backfill when attaching to an existing session (skipping intermediate `toolUse` narration) and reuse of existing live threads.
  - Markdown pipe-table card formatting, inline image embeds/attachments (Markdown images, workspace photos, and `toolResult` images), and HTML artifact publishing (built-in viewer + async `syncCommand` publishing).
