import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	type HerdrTabInfo,
	isHerdrAvailable,
	listBotTabs,
	openOrFocusBotTab,
} from "./herdr.ts";
import {
	type BotProfile,
	botsRoot,
	createBot,
	listBotSummariesSync,
	listBots,
	loadBot,
	RESERVED_SUBCOMMANDS,
} from "./profiles.ts";
import {
	formatRoundtableTranscript,
	getRoundtableCompletions,
	MAX_ROUNDTABLE_ROUNDS,
	MIN_ROUNDTABLE_BOTS,
	parseRoundtableArgs,
	runRoundtable,
} from "./roundtable.ts";
import { runBot } from "./runner.ts";

const HELP = `/bot — pick a bot and open or focus its Herdr tab
/bot <name> [--new] — focus the bot's Herdr tab, or open a new one
/bot list — list bots, models, homes, and open tab status
/bot new [name] — create a new isolated bot profile interactively
/bot edit [name] — edit a bot's SYSTEM.md
/bot help — show this help

Each bot lives in its own PI_CODING_AGENT_DIR under ~/.pi/profiles/<name>/ (override with PI_BOTS_DIR).`;

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function notify(
	ctx: Pick<ExtensionContext, "hasUI" | "ui">,
	msg: string,
	level: "info" | "warning" | "error" = "info",
): void {
	if (ctx.hasUI) ctx.ui.notify(msg, level);
	else process.stderr.write(`pi-bots: ${msg}\n`);
}

function formatBotLine(bot: BotProfile, tab?: HerdrTabInfo): string {
	const status = tab ? ` [tab:${tab.tabId}${tab.focused ? "*" : ""}]` : "";
	const model = bot.model
		? ` (${bot.provider ? `${bot.provider}/` : ""}${bot.model})`
		: "";
	const desc = bot.description ? ` — ${bot.description}` : "";
	return `${bot.name}${status}${model}${desc}`;
}

export default function piBots(pi: ExtensionAPI): void {
	pi.registerCommand("bot", {
		description: "Manage isolated Pi bots and open/focus their Herdr tabs",
		getArgumentCompletions: (prefix) => {
			const trimmedStart = prefix.trimStart();
			const hasSpace = /\s/.test(trimmedStart);
			const bots = listBotSummariesSync();

			if (!hasSpace) {
				const subcommands = [
					{
						value: "list",
						label: "list",
						description: "List bots and tab status",
					},
					{
						value: "new",
						label: "new",
						description: "Create a new isolated bot",
					},
					{
						value: "edit",
						label: "edit",
						description: "Edit a bot's SYSTEM.md",
					},
					{ value: "help", label: "help", description: "Show /bot usage" },
				];
				const botItems = bots.map((b) => ({
					value: b.name,
					label: b.name,
					description: b.description || "Open or focus bot tab",
				}));
				const all = [...botItems, ...subcommands];
				const filtered = all.filter((item) =>
					item.value.startsWith(trimmedStart),
				);
				return filtered.length > 0 ? filtered : null;
			}

			const parts = trimmedStart.split(/\s+/);
			const first = parts[0] ?? "";
			const secondPrefix = trimmedStart.endsWith(" ") ? "" : (parts[1] ?? "");

			if (first === "edit") {
				const filtered = bots
					.filter((b) => b.name.startsWith(secondPrefix))
					.map((b) => ({
						value: `edit ${b.name}`,
						label: b.name,
						description: b.description || "Edit SYSTEM.md",
					}));
				return filtered.length > 0 ? filtered : null;
			}

			if (bots.some((b) => b.name === first)) {
				const flag = "--new";
				if (flag.startsWith(secondPrefix)) {
					return [
						{
							value: `${first} ${flag}`,
							label: flag,
							description: "Open a new Herdr tab even if one exists",
						},
					];
				}
			}

			return null;
		},
		handler: async (args, ctx) => {
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const sub = tokens[0];

			try {
				if (sub === "help") {
					notify(ctx, HELP, "info");
					return;
				}

				if (sub === "list") {
					const [{ bots, errors }, openTabs] = await Promise.all([
						listBots(),
						listBotTabs(),
					]);
					if (bots.length === 0) {
						notify(
							ctx,
							`No bots found in ${botsRoot()}. Create one with /bot new <name>.`,
							"info",
						);
						return;
					}
					const lines = bots.map(
						(b) =>
							`- ${formatBotLine(b, openTabs.get(b.name))}\n  home: ${b.dir}`,
					);
					if (errors.length)
						lines.push("", "Errors:", ...errors.map((e) => `- ${e}`));
					notify(ctx, lines.join("\n"), "info");
					return;
				}

				if (sub === "new") {
					if (!ctx.hasUI) {
						notify(
							ctx,
							"Interactive /bot new requires a TUI. Use bot_manage({ action: 'create', ... }) instead.",
							"warning",
						);
						return;
					}
					const name =
						tokens[1] ??
						(await ctx.ui.input(
							"Bot name (lowercase, digits, -, _)",
							"e.g. finance",
						));
					if (!name?.trim()) return;
					const description = await ctx.ui.input(
						`One-line description for "${name.trim()}"`,
						"What does this bot do?",
					);
					if (!description?.trim()) return;
					const prompt = await ctx.ui.editor(
						`SYSTEM.md for ${name.trim()}`,
						`# ${name.trim()}\n\nYou are a focused specialist assistant.\n`,
					);
					if (!prompt?.trim()) return;

					const bot = await createBot({
						name: name.trim(),
						description: description.trim(),
						prompt,
					});
					notify(
						ctx,
						`Created isolated bot "${bot.name}" at ${bot.dir}`,
						"info",
					);

					if (isHerdrAvailable()) {
						const openNow = await ctx.ui.confirm(
							"Open bot tab?",
							`Open "${bot.name}" in a new Herdr tab now?`,
						);
						if (openNow) {
							const res = await openOrFocusBotTab(bot);
							notify(
								ctx,
								`${res.action === "focused" ? "Focused" : "Opened"} tab for "${bot.name}" (${res.tabId})`,
								"info",
							);
						}
					}
					return;
				}

				if (sub === "edit") {
					if (!ctx.hasUI) {
						notify(ctx, "Interactive /bot edit requires a TUI.", "warning");
						return;
					}
					let targetName = tokens[1];
					if (!targetName) {
						const { bots } = await listBots();
						if (bots.length === 0) {
							notify(ctx, `No bots found in ${botsRoot()}.`, "warning");
							return;
						}
						const choice = await ctx.ui.select(
							"Edit which bot's SYSTEM.md?",
							bots.map((b) => `${b.name} — ${b.description || b.dir}`),
						);
						if (!choice) return;
						targetName = choice.split(/\s+—\s+/)[0]!;
					}
					const bot = await loadBot(targetName);
					const filePath = join(bot.dir, "SYSTEM.md");
					const current = await readFile(filePath, "utf8");
					const updated = await ctx.ui.editor(
						`Edit ${bot.name}/SYSTEM.md`,
						current,
					);
					if (updated === undefined || updated === current) return;
					await writeFile(
						filePath,
						updated.endsWith("\n") ? updated : `${updated}\n`,
						"utf8",
					);
					notify(
						ctx,
						`Updated ${filePath}. Changes apply on the bot's next session or /reload.`,
						"info",
					);
					return;
				}

				// Default: /bot (picker) or /bot <name> [--new]
				let bot: BotProfile;
				const forceNew = tokens.includes("--new");

				if (!sub) {
					if (!ctx.hasUI) {
						notify(ctx, HELP, "info");
						return;
					}
					const [{ bots }, openTabs] = await Promise.all([
						listBots(),
						listBotTabs(),
					]);
					if (bots.length === 0) {
						notify(
							ctx,
							`No bots found in ${botsRoot()}. Create one with /bot new <name>.`,
							"info",
						);
						return;
					}
					const items = bots.map((b) => {
						const tab = openTabs.get(b.name);
						const badge = tab ? "● open" : "○ closed";
						return `${b.name} [${badge}] — ${b.description || b.dir}`;
					});
					const picked = await ctx.ui.select(
						"Select a bot to open or focus in Herdr",
						items,
					);
					if (!picked) return;
					const pickedName = picked.split(/\s+/)[0]!;
					bot = await loadBot(pickedName);
				} else {
					bot = await loadBot(sub);
				}

				const res = await openOrFocusBotTab(bot, { forceNew });
				notify(
					ctx,
					res.action === "focused"
						? `Focused Herdr tab for "${bot.name}" (${res.tabId})`
						: `Opened Herdr tab for "${bot.name}" (${res.tabId})`,
					"info",
				);
			} catch (err) {
				notify(ctx, errorText(err), "error");
			}
		},
	});

	pi.registerTool({
		name: "bot_manage",
		label: "Manage bots",
		description:
			"List, create, or open isolated Pi bots. Each bot lives in its own PI_CODING_AGENT_DIR under ~/.pi/profiles/<name>/ with its own SYSTEM.md, settings.json, mcp.json, skills, extensions, sessions, and workspace. Opening a bot focuses its Herdr tab if already open, or creates a new Herdr tab running `pi -c` in that profile.",
		parameters: Type.Object({
			action: StringEnum(["list", "create", "open"] as const, {
				description:
					"Operation to perform: list bots, create a new isolated bot, or open/focus its Herdr tab",
			}),
			name: Type.Optional(
				Type.String({
					description:
						"Bot name (lowercase letters, digits, - and _) — required for create/open",
				}),
			),
			description: Type.Optional(
				Type.String({
					description:
						"One-line description of what the bot does — required for create",
				}),
			),
			prompt: Type.Optional(
				Type.String({
					description:
						"System prompt (written to SYSTEM.md) — required for create",
				}),
			),
			provider: Type.Optional(
				Type.String({
					description: "Optional defaultProvider for settings.json (create)",
				}),
			),
			model: Type.Optional(
				Type.String({
					description: "Optional defaultModel for settings.json (create)",
				}),
			),
			thinkingLevel: Type.Optional(
				Type.String({
					description:
						"Optional defaultThinkingLevel for settings.json (create)",
				}),
			),
			forceNew: Type.Optional(
				Type.Boolean({
					description:
						"For open: open a new Herdr tab even if one already exists",
				}),
			),
		}),
		async execute(_toolCallId, params) {
			if (params.action === "list") {
				const [{ bots, errors }, openTabs] = await Promise.all([
					listBots(),
					listBotTabs(),
				]);
				if (bots.length === 0) {
					return {
						content: [
							{ type: "text", text: `No bots found in ${botsRoot()}.` },
						],
						details: { action: "list", bots: [], errors } as Record<
							string,
							unknown
						>,
					};
				}
				const text = bots
					.map((b) => `- ${formatBotLine(b, openTabs.get(b.name))} (${b.dir})`)
					.concat(
						errors.length
							? ["", "Errors:", ...errors.map((e) => `- ${e}`)]
							: [],
					)
					.join("\n");
				return {
					content: [{ type: "text", text }],
					details: {
						action: "list",
						bots: bots.map((b) => ({
							...b,
							tab: openTabs.get(b.name) ?? null,
						})),
						errors,
					} as Record<string, unknown>,
				};
			}

			if (params.action === "create") {
				if (!params.name || !params.description || !params.prompt) {
					throw new Error("create requires name, description, and prompt.");
				}
				const bot = await createBot({
					name: params.name,
					description: params.description,
					prompt: params.prompt,
					provider: params.provider,
					model: params.model,
					thinkingLevel: params.thinkingLevel,
				});
				return {
					content: [
						{
							type: "text",
							text: `Created isolated bot "${bot.name}" at ${bot.dir} (workspace: ${bot.workspace}).`,
						},
					],
					details: { action: "create", bot } as Record<string, unknown>,
				};
			}

			if (params.action === "open") {
				if (!params.name) throw new Error("open requires name.");
				if (RESERVED_SUBCOMMANDS.has(params.name)) {
					throw new Error(
						`"${params.name}" is a reserved subcommand, not a bot name.`,
					);
				}
				const bot = await loadBot(params.name);
				const res = await openOrFocusBotTab(bot, { forceNew: params.forceNew });
				return {
					content: [
						{
							type: "text",
							text:
								res.action === "focused"
									? `Focused existing Herdr tab for "${bot.name}" (${res.tabId}).`
									: `Opened new Herdr tab for "${bot.name}" (${res.tabId}, pane ${res.paneId}).`,
						},
					],
					details: { action: "open", bot: bot.name, result: res } as Record<
						string,
						unknown
					>,
				};
			}

			throw new Error(`Unknown action: ${String(params.action)}`);
		},
	});

	pi.registerTool({
		name: "bot_run",
		label: "Run bot (headless)",
		description:
			"Delegate a self-contained task or question to an isolated Pi bot headlessly (runs `pi --mode json` inside the bot's own PI_CODING_AGENT_DIR and workspace, preserving its model, SYSTEM.md, tools, skills, and MCP isolation). Pass `session: \"last\"` to continue the bot's latest conversation, a `sessionId` from an earlier `bot_run`, or omit `session` for a fresh conversation.",
		parameters: Type.Object({
			bot: Type.String({
				description: "Name of the isolated bot profile under ~/.pi/profiles/",
			}),
			task: Type.String({
				description: "Self-contained task or question to send to the bot",
			}),
			session: Type.Optional(
				Type.String({
					description:
						'Optional session continuity: "last" to continue the bot\'s latest session, a sessionId/path from an earlier bot_run, or omit for a fresh session',
				}),
			),
		}),
		async execute(_toolCallId, params, signal, onUpdate) {
			if (RESERVED_SUBCOMMANDS.has(params.bot)) {
				throw new Error(
					`"${params.bot}" is a reserved subcommand, not a bot name.`,
				);
			}
			const bot = await loadBot(params.bot);
			const result = await runBot(bot, params.task, {
				session: params.session,
				signal,
				onProgress: (partialText) => {
					onUpdate?.({
						content: [{ type: "text", text: partialText }],
						details: { bot: bot.name, streaming: true } as Record<
							string,
							unknown
						>,
					});
				},
			});

			const meta = [
				`bot: ${result.bot}`,
				...(result.sessionId ? [`session: ${result.sessionId}`] : []),
				`duration: ${(result.durationMs / 1000).toFixed(1)}s`,
				...(result.aborted ? ["aborted: true"] : []),
			].join(" | ");

			return {
				content: [{ type: "text", text: `${result.text}\n\n[${meta}]` }],
				details: {
					bot: result.bot,
					sessionId: result.sessionId ?? null,
					exitCode: result.exitCode,
					aborted: result.aborted,
					durationMs: result.durationMs,
				} as Record<string, unknown>,
			};
		},
	});

	pi.registerCommand("roundtable", {
		description:
			"Run a multi-bot roundtable (/roundtable [--rounds=2] bot1,bot2 <topic>) and synthesize in the orchestrator",
		getArgumentCompletions: (prefix) =>
			getRoundtableCompletions(prefix, listBotSummariesSync()),
		handler: async (args, ctx) => {
			try {
				let parsed = parseRoundtableArgs(args);

				if (!parsed) {
					if (!ctx.hasUI) {
						notify(
							ctx,
							"Usage: /roundtable [--rounds=2] <bot1,bot2,...> <topic>",
							"warning",
						);
						return;
					}
					const { bots } = await listBots();
					if (bots.length < MIN_ROUNDTABLE_BOTS) {
						notify(
							ctx,
							`Roundtable needs at least ${MIN_ROUNDTABLE_BOTS} bots in ${botsRoot()} (found ${bots.length}). Create another with /bot new <name>.`,
							"warning",
						);
						return;
					}
					const available = bots.map((b) => b.name).join(", ");
					const botsRaw = await ctx.ui.input(
						`Participants (comma-separated; available: ${available})`,
						available,
					);
					if (!botsRaw?.trim()) return;
					const topic = await ctx.ui.input(
						"Roundtable topic or question",
						"What should the bots discuss?",
					);
					if (!topic?.trim()) return;
					const botNames = [
						...new Set(
							botsRaw
								.split(",")
								.map((s) => s.trim())
								.filter(Boolean),
						),
					];
					parsed = { botNames, topic: topic.trim(), rounds: 2 };
				}

				const uniqueNames = [...new Set(parsed.botNames)];
				if (uniqueNames.length < MIN_ROUNDTABLE_BOTS) {
					notify(
						ctx,
						`Roundtable requires at least ${MIN_ROUNDTABLE_BOTS} distinct bots (e.g. /roundtable family,finance <topic>).`,
						"warning",
					);
					return;
				}

				const profiles = await Promise.all(uniqueNames.map((n) => loadBot(n)));
				notify(
					ctx,
					`Starting ${parsed.rounds}-round roundtable with ${uniqueNames.join(", ")}…`,
					"info",
				);

				const result = await runRoundtable(profiles, parsed.topic, {
					rounds: parsed.rounds,
					onProgress: (status) => {
						if (ctx.hasUI) ctx.ui.setStatus("pi-bots-roundtable", status);
					},
				});
				if (ctx.hasUI) ctx.ui.setStatus("pi-bots-roundtable", undefined);

				const transcript = formatRoundtableTranscript(result);
				pi.sendUserMessage(
					`Synthesize this multi-bot roundtable concisely: highlight agreements, key tensions/tradeoffs, and a concrete recommendation.\n\n${transcript}`,
				);
			} catch (err) {
				if (ctx.hasUI) ctx.ui.setStatus("pi-bots-roundtable", undefined);
				notify(ctx, errorText(err), "error");
			}
		},
	});

	pi.registerTool({
		name: "bot_roundtable",
		label: "Bot roundtable",
		description: `Run a structured multi-bot roundtable across 2+ isolated Pi bots in parallel (1–${MAX_ROUNDTABLE_ROUNDS} rounds, default 2: independent initial positions then cross-examination). Each bot runs inside its own PI_CODING_AGENT_DIR and workspace, returning the full transcript for synthesis.`,
		parameters: Type.Object({
			bots: Type.Array(
				Type.String({
					description: "Bot name under ~/.pi/profiles/",
				}),
				{
					minItems: MIN_ROUNDTABLE_BOTS,
					description: "List of at least 2 distinct bot names to participate",
				},
			),
			topic: Type.String({
				description: "Question, proposal, or decision for the bots to discuss",
			}),
			rounds: Type.Optional(
				Type.Integer({
					minimum: 1,
					maximum: MAX_ROUNDTABLE_ROUNDS,
					description:
						"Number of rounds (1 = independent answers only, 2 = initial + cross-examination, max 3)",
				}),
			),
		}),
		async execute(_toolCallId, params, signal, onUpdate) {
			const uniqueNames = [
				...new Set(params.bots.map((b) => b.trim()).filter(Boolean)),
			];
			if (uniqueNames.length < MIN_ROUNDTABLE_BOTS) {
				throw new Error(
					`bot_roundtable requires at least ${MIN_ROUNDTABLE_BOTS} distinct bots.`,
				);
			}
			for (const name of uniqueNames) {
				if (RESERVED_SUBCOMMANDS.has(name)) {
					throw new Error(
						`"${name}" is a reserved subcommand, not a bot name.`,
					);
				}
			}

			const profiles = await Promise.all(uniqueNames.map((n) => loadBot(n)));
			const result = await runRoundtable(profiles, params.topic, {
				rounds: params.rounds,
				signal,
				onProgress: (status) => {
					onUpdate?.({
						content: [{ type: "text", text: status }],
						details: { participants: uniqueNames, status } as Record<
							string,
							unknown
						>,
					});
				},
			});

			const transcript = formatRoundtableTranscript(result);
			return {
				content: [{ type: "text", text: transcript }],
				details: {
					topic: result.topic,
					participants: result.participants,
					rounds: result.rounds.length,
					totalDurationMs: result.totalDurationMs,
					turns: result.rounds.flat(),
				} as Record<string, unknown>,
			};
		},
	});
}
