import assert from "node:assert/strict";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	buildArtifactHtmlDocument,
	publishHtmlArtifact,
	renderMarkdownToHtml,
	startArtifactServer,
} from "../extensions/bots/artifacts.ts";
import {
	type DiscordApi,
	handleBotInteraction,
	handleBotMessage,
} from "../extensions/bots/discord.ts";
import {
	chunkMessage,
	type DiscordBotEntry,
	type DiscordThreadsMap,
	extractMarkdownImages,
	formatMarkdownForDiscord,
	loadDiscordDaemonConfig,
	loadDiscordThreads,
	resolveBotToken,
	saveDiscordThreads,
	threadTitleFromMessage,
} from "../extensions/bots/discord-config.ts";
import {
	type BotProfile,
	findProfileSession,
	listProfileSessions,
	loadProfileOrDefault,
} from "../extensions/bots/profiles.ts";
import type { BotRunOptions, BotRunResult } from "../extensions/bots/runner.ts";

function makeProfile(name = "family"): BotProfile {
	return {
		name,
		dir: `/tmp/fake-profiles/${name}`,
		workspace: `/tmp/fake-profiles/${name}/workspace`,
		description: `${name} bot`,
		systemPrompt: `You are ${name}.`,
	};
}

function makeFakeApi() {
	const createdThreads: Array<{
		channelId: string;
		messageId?: string;
		name: string;
		id: string;
	}> = [];
	const postedMessages: Array<{
		channelId: string;
		content: string;
		embeds?: Array<{ title?: string; image?: { url: string } }>;
		files?: Array<{ filename: string; data: Uint8Array; contentType: string }>;
	}> = [];
	const interactionResponses: Array<{
		interactionId: string;
		payload: Record<string, unknown>;
	}> = [];
	const interactionEdits: Array<{
		applicationId: string;
		payload: Record<string, unknown>;
	}> = [];
	const typingChannels: string[] = [];
	const liveThreads = new Set<string>();
	let threadCounter = 1;

	const api: DiscordApi = {
		async createThreadFromMessage(channelId, messageId, name) {
			const id = `thread-${threadCounter++}`;
			createdThreads.push({ channelId, messageId, name, id });
			liveThreads.add(id);
			return { id, name };
		},
		async createChannelThread(channelId, name) {
			const id = `thread-${threadCounter++}`;
			createdThreads.push({ channelId, name, id });
			liveThreads.add(id);
			return { id, name };
		},
		async getChannel(channelId) {
			return liveThreads.has(channelId) ? { id: channelId } : null;
		},
		async registerGuildCommands() {
			return [];
		},
		async registerGlobalCommands() {
			return [];
		},
		async respondInteraction(interactionId, _token, payload) {
			interactionResponses.push({ interactionId, payload });
			return {};
		},
		async editInteractionResponse(applicationId, _token, payload) {
			interactionEdits.push({ applicationId, payload });
			return {};
		},
		async postMessage(channelId, payload) {
			postedMessages.push({
				channelId,
				content: payload.content,
				...(payload.embeds ? { embeds: payload.embeds } : {}),
				...(payload.files ? { files: payload.files } : {}),
			});
			return { id: `msg-${postedMessages.length}` };
		},
		async sendTyping(channelId) {
			typingChannels.push(channelId);
			return {};
		},
		async getGatewayBot() {
			return { url: "wss://gateway.discord.gg" };
		},
	};
	return {
		api,
		createdThreads,
		postedMessages,
		interactionResponses,
		interactionEdits,
		typingChannels,
		liveThreads,
	};
}

function silentStderr() {
	const chunks: string[] = [];
	return {
		chunks,
		stream: {
			write(chunk: string | Uint8Array) {
				chunks.push(String(chunk));
				return true;
			},
		},
	};
}

describe("discord-config", () => {
	it("resolves literal and env: tokens", () => {
		assert.equal(resolveBotToken("abc123"), "abc123");
		assert.equal(
			resolveBotToken("env:FAMILY_DISCORD_TOKEN", {
				FAMILY_DISCORD_TOKEN: "secret-tok",
			}),
			"secret-tok",
		);
		assert.equal(resolveBotToken("env:MISSING_VAR", {}), "");
		assert.equal(resolveBotToken(""), "");
	});

	it("loads config and persists threads atomically", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-bots-discord-"));
		try {
			const cfgPath = join(dir, "bots-discord.json");
			writeFileSync(
				cfgPath,
				JSON.stringify({
					replyTimeoutMs: 120_000,
					bots: [
						{
							profile: "family",
							botToken: "tok-family",
							channels: ["111"],
							allowedUserIds: [],
						},
						{
							profile: "work",
							botToken: "env:COMEX_TOK",
							channels: ["222"],
							allowedUserIds: ["446375791500984331"],
							enabled: false,
						},
					],
				}),
			);

			const cfg = loadDiscordDaemonConfig(cfgPath);
			assert.equal(cfg.replyTimeoutMs, 120_000);
			assert.equal(cfg.bots.length, 2);
			assert.equal(cfg.bots[0]?.profile, "family");
			assert.equal(cfg.bots[0]?.allowedUserIds, undefined);
			assert.equal(cfg.bots[0]?.enabled, true);
			assert.equal(cfg.bots[1]?.enabled, false);
			assert.deepEqual(cfg.bots[1]?.allowedUserIds, ["446375791500984331"]);

			const threadsPath = join(dir, "threads.json");
			assert.deepEqual(loadDiscordThreads(threadsPath), {});
			const sample: DiscordThreadsMap = {
				"t-1": {
					profile: "family",
					channelId: "111",
					sessionId: "sess-abc",
					createdAt: "2026-01-01T00:00:00.000Z",
					lastActiveAt: "2026-01-01T00:05:00.000Z",
				},
			};
			saveDiscordThreads(sample, threadsPath);
			assert.deepEqual(loadDiscordThreads(threadsPath), sample);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("chunks long messages cleanly under maxChars", () => {
		assert.deepEqual(chunkMessage("short reply", 100), ["short reply"]);
		assert.deepEqual(chunkMessage("   ", 100), []);
		const para1 = "a".repeat(60);
		const para2 = "b".repeat(60);
		const chunks = chunkMessage(`${para1}\n\n${para2}`, 80);
		assert.equal(chunks.length, 2);
		assert.equal(chunks[0], para1);
		assert.equal(chunks[1], para2);
		for (const c of chunks) assert.ok(c.length <= 80);
	});

	it("formats thread titles cleanly", () => {
		assert.equal(
			threadTitleFromMessage("  Lista de\ncompras   del fin de semana "),
			"Lista de compras del fin de semana",
		);
		const long = "x".repeat(120);
		const title = threadTitleFromMessage(long);
		assert.ok(title.length <= 90);
		assert.ok(title.endsWith("..."));
	});

	it("converts Markdown tables into Discord-friendly cards while preserving fences and links", () => {
		const md = [
			"Resumen:",
			"",
			"| Lugar | Tren | Web |",
			"| :--- | :---: | ---: |",
			"| **Polanica-Zdrój** | 1h 21 dir | [Ver](https://example.com/polanica) |",
			"| Duszniki-Zdrój | 1h 47 | [Ver](https://example.com/duszniki) |",
			"",
			"| Clave | Valor |",
			"| --- | --- |",
			"| Presupuesto | 1500 PLN |",
			"",
			"```markdown",
			"| keep | fence |",
			"| --- | --- |",
			"| raw | pipes |",
			"```",
		].join("\n");

		const out = formatMarkdownForDiscord(md);
		assert.match(out, /\*\*Polanica-Zdrój\*\*/);
		assert.doesNotMatch(out, /\*\*\*\*Polanica-Zdrój\*\*\*\*/);
		assert.match(out, /• \*\*Tren:\*\* 1h 21 dir/);
		assert.match(
			out,
			/• \*\*Web:\*\* \[Ver\]\(https:\/\/example\.com\/polanica\)/,
		);
		assert.match(out, /• \*\*Presupuesto:\*\* 1500 PLN/);
		assert.match(
			out,
			/\| keep \| fence \|\n\| --- \| --- \|\n\| raw \| pipes \|/,
		);
	});

	it("extracts Markdown image URLs and local image paths outside code fences", () => {
		const md = [
			"Mira estas fotos:",
			"![Polanica](https://example.com/polanica.jpg)",
			"![Local](fotos/ladek.jpg)",
			"```md",
			"![Ignored](https://example.com/inside-fence.png)",
			"```",
		].join("\n");

		const { text, images } = extractMarkdownImages(md);
		assert.equal(images.length, 2);
		assert.deepEqual(images[0], {
			alt: "Polanica",
			source: "https://example.com/polanica.jpg",
			kind: "url",
		});
		assert.deepEqual(images[1], {
			alt: "Local",
			source: "fotos/ladek.jpg",
			kind: "file",
		});
		assert.doesNotMatch(text, /polanica\.jpg/);
		assert.match(text, /inside-fence\.png/);
	});
});

describe("handleBotMessage", () => {
	it("creates a thread on top-level channel message and resumes session on follow-up", async () => {
		const { api, createdThreads, postedMessages } = makeFakeApi();
		const threads: DiscordThreadsMap = {};
		let persistCount = 0;
		const calls: Array<{ task: string; session?: string }> = [];
		const botCfg: DiscordBotEntry = {
			profile: "family",
			botToken: "tok",
			channels: ["chan-family"],
		};

		const runBotFn = async (
			_bot: BotProfile,
			task: string,
			options?: BotRunOptions,
		): Promise<BotRunResult> => {
			calls.push({ task, session: options?.session });
			return {
				bot: "family",
				text: options?.session ? `resumed: ${task}` : `started: ${task}`,
				sessionId: options?.session ?? "sess-001",
				exitCode: 0,
				aborted: false,
				durationMs: 12,
			};
		};

		// 1. Top-level message in #family (from any user, since allowedUserIds is omitted)
		const r1 = await handleBotMessage(
			{
				id: "msg-1",
				channel_id: "chan-family",
				content: "¿Qué hacemos de cena hoy?",
				author: { id: "user-partner", bot: false },
			},
			botCfg,
			{
				api,
				profile: makeProfile("family"),
				threads,
				persistThreads: () => {
					persistCount++;
				},
				runBotFn,
				typingIntervalMs: 0,
				stderr: silentStderr().stream,
			},
		);

		assert.equal(r1.action, "replied");
		if (r1.action === "replied") {
			assert.equal(r1.createdThread, true);
			assert.equal(r1.threadId, "thread-1");
			assert.equal(r1.sessionId, "sess-001");
			assert.equal(r1.failed, false);
		}
		assert.equal(createdThreads.length, 1);
		assert.equal(createdThreads[0]?.channelId, "chan-family");
		assert.equal(threads["thread-1"]?.sessionId, "sess-001");
		assert.equal(postedMessages[0]?.channelId, "thread-1");
		assert.equal(
			postedMessages[0]?.content,
			"started: ¿Qué hacemos de cena hoy?",
		);
		assert.ok(persistCount >= 2);

		// 2. Follow-up inside thread-1 resumes sess-001
		const r2 = await handleBotMessage(
			{
				id: "msg-2",
				channel_id: "thread-1",
				content: "Mejor algo rápido con pollo",
				author: { id: "user-owner", bot: false },
			},
			botCfg,
			{
				api,
				profile: makeProfile("family"),
				threads,
				persistThreads: () => {
					persistCount++;
				},
				runBotFn,
				typingIntervalMs: 0,
				stderr: silentStderr().stream,
			},
		);

		assert.equal(r2.action, "replied");
		if (r2.action === "replied") {
			assert.equal(r2.createdThread, false);
			assert.equal(r2.threadId, "thread-1");
			assert.equal(r2.sessionId, "sess-001");
		}
		assert.equal(calls.length, 2);
		assert.equal(calls[0]?.session, undefined);
		assert.equal(calls[1]?.session, "sess-001");
		assert.equal(
			postedMessages[1]?.content,
			"resumed: Mejor algo rápido con pollo",
		);
	});

	it("ignores bots, untracked channels, threads of other profiles, and unauthorized users", async () => {
		const { api } = makeFakeApi();
		const threads: DiscordThreadsMap = {
			"thread-other": {
				profile: "research",
				channelId: "chan-vega",
				sessionId: "sess-v",
				createdAt: "2026-01-01T00:00:00.000Z",
				lastActiveAt: "2026-01-01T00:00:00.000Z",
			},
		};
		const botCfg: DiscordBotEntry = {
			profile: "family",
			botToken: "tok",
			channels: ["chan-family"],
			allowedUserIds: ["allowed-1"],
		};
		const baseDeps = {
			api,
			profile: makeProfile("family"),
			threads,
			persistThreads: () => {},
			typingIntervalMs: 0,
			stderr: silentStderr().stream,
		};

		const rBot = await handleBotMessage(
			{
				id: "1",
				channel_id: "chan-family",
				content: "hi",
				author: { id: "allowed-1", bot: true },
			},
			botCfg,
			baseDeps,
		);
		assert.deepEqual(rBot, { action: "ignored", reason: "bot" });

		const rUntracked = await handleBotMessage(
			{
				id: "2",
				channel_id: "chan-random",
				content: "hi",
				author: { id: "allowed-1", bot: false },
			},
			botCfg,
			baseDeps,
		);
		assert.deepEqual(rUntracked, {
			action: "ignored",
			reason: "untracked_channel",
		});

		const rOtherProfile = await handleBotMessage(
			{
				id: "3",
				channel_id: "thread-other",
				content: "hi",
				author: { id: "allowed-1", bot: false },
			},
			botCfg,
			baseDeps,
		);
		assert.deepEqual(rOtherProfile, {
			action: "ignored",
			reason: "untracked_channel",
		});

		const rUnauth = await handleBotMessage(
			{
				id: "4",
				channel_id: "chan-family",
				content: "hi",
				author: { id: "stranger-99", bot: false },
			},
			botCfg,
			baseDeps,
		);
		assert.deepEqual(rUnauth, { action: "ignored", reason: "unauthorized" });
	});

	it("serializes concurrent messages in the same thread", async () => {
		const { api } = makeFakeApi();
		const threads: DiscordThreadsMap = {
			"thread-1": {
				profile: "family",
				channelId: "chan-family",
				sessionId: "sess-1",
				createdAt: "2026-01-01T00:00:00.000Z",
				lastActiveAt: "2026-01-01T00:00:00.000Z",
			},
		};
		const queues = new Map<string, Promise<unknown>>();
		const events: string[] = [];
		const botCfg: DiscordBotEntry = {
			profile: "family",
			botToken: "tok",
			channels: ["chan-family"],
		};

		const runBotFn = async (
			_bot: BotProfile,
			task: string,
		): Promise<BotRunResult> => {
			events.push(`start:${task}`);
			await new Promise((r) => setTimeout(r, 30));
			events.push(`end:${task}`);
			return {
				bot: "family",
				text: `ok:${task}`,
				sessionId: "sess-1",
				exitCode: 0,
				aborted: false,
				durationMs: 30,
			};
		};

		const deps = {
			api,
			profile: makeProfile("family"),
			threads,
			persistThreads: () => {},
			queues,
			runBotFn,
			typingIntervalMs: 0,
			stderr: silentStderr().stream,
		};

		await Promise.all([
			handleBotMessage(
				{
					id: "m1",
					channel_id: "thread-1",
					content: "first",
					author: { id: "u1", bot: false },
				},
				botCfg,
				deps,
			),
			handleBotMessage(
				{
					id: "m2",
					channel_id: "thread-1",
					content: "second",
					author: { id: "u2", bot: false },
				},
				botCfg,
				deps,
			),
		]);

		assert.deepEqual(events, [
			"start:first",
			"end:first",
			"start:second",
			"end:second",
		]);
	});

	it("posts an error reply when runBot fails", async () => {
		const { api, postedMessages } = makeFakeApi();
		const threads: DiscordThreadsMap = {};
		const botCfg: DiscordBotEntry = {
			profile: "family",
			botToken: "tok",
			channels: ["chan-family"],
		};
		const res = await handleBotMessage(
			{
				id: "m1",
				channel_id: "chan-family",
				content: "hola",
				author: { id: "u1", bot: false },
			},
			botCfg,
			{
				api,
				profile: makeProfile("family"),
				threads,
				persistThreads: () => {},
				runBotFn: async () => ({
					bot: "family",
					text: "",
					exitCode: 1,
					aborted: false,
					durationMs: 5,
					error: "provider unavailable",
				}),
				typingIntervalMs: 0,
				stderr: silentStderr().stream,
			},
		);

		assert.equal(res.action, "replied");
		if (res.action === "replied") assert.equal(res.failed, true);
		assert.match(postedMessages[0]?.content ?? "", /provider unavailable/);
	});

	it("lists sessions with !sessions and opens a thread with !session <id> without invoking LLM", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-bots-sessions-"));
		try {
			const sessSubdir = join(dir, "sessions", "--workspace--");
			mkdirSync(sessSubdir, { recursive: true });
			const sessPath = join(sessSubdir, "2026-12-13T00-07-55_01a26cba.jsonl");
			writeFileSync(
				sessPath,
				[
					JSON.stringify({
						type: "session",
						version: 3,
						id: "01a26cba-4069-7776-aeee-5c6901db1fa0",
						timestamp: "2026-12-13T00:07:55.242Z",
					}),
					JSON.stringify({
						type: "message",
						message: {
							role: "user",
							content: [{ type: "text", text: "Viaje de 3 días en Polonia" }],
						},
					}),
				].join("\n"),
			);

			const profile: BotProfile = {
				...makeProfile("family"),
				dir,
				workspace: join(dir, "workspace"),
			};
			const listed = await listProfileSessions(profile, 10);
			assert.equal(listed.length, 1);
			assert.equal(listed[0]?.shortId, "01a26cba");
			assert.equal(listed[0]?.title, "Viaje de 3 días en Polonia");

			const found = await findProfileSession(profile, "01a26c");
			assert.equal(found.match?.path, sessPath);

			const { api, createdThreads, postedMessages } = makeFakeApi();
			const threads: DiscordThreadsMap = {};
			const botCfg: DiscordBotEntry = {
				profile: "family",
				botToken: "tok",
				channels: ["chan-family"],
			};
			let runBotCalls = 0;
			const sessionsSeen: Array<string | undefined> = [];

			const deps = {
				api,
				profile,
				threads,
				persistThreads: () => {},
				runBotFn: async (
					_b: BotProfile,
					task: string,
					opts?: BotRunOptions,
				): Promise<BotRunResult> => {
					runBotCalls++;
					sessionsSeen.push(opts?.session);
					return {
						bot: "family",
						text: `continued: ${task}`,
						sessionId: "01a26cba-4069-7776-aeee-5c6901db1fa0",
						exitCode: 0,
						aborted: false,
						durationMs: 5,
					};
				},
				typingIntervalMs: 0,
				stderr: silentStderr().stream,
			};

			// 1. !sessions lists without creating thread or calling runBot
			const rList = await handleBotMessage(
				{
					id: "m-list",
					channel_id: "chan-family",
					content: "!sessions",
					author: { id: "u1", bot: false },
				},
				botCfg,
				deps,
			);
			assert.equal(rList.action, "replied");
			assert.equal(createdThreads.length, 0);
			assert.equal(runBotCalls, 0);
			assert.match(postedMessages[0]?.content ?? "", /01a26cba/);
			assert.match(
				postedMessages[0]?.content ?? "",
				/Viaje de 3 días en Polonia/,
			);

			// 2. !session 01a26cba opens thread attached to sessPath without calling runBot
			const rAttach = await handleBotMessage(
				{
					id: "m-attach",
					channel_id: "chan-family",
					content: "!session 01a26cba",
					author: { id: "u1", bot: false },
				},
				botCfg,
				deps,
			);
			assert.equal(rAttach.action, "replied");
			assert.equal(createdThreads.length, 1);
			assert.equal(runBotCalls, 0);
			assert.equal(threads["thread-1"]?.sessionId, sessPath);
			assert.match(
				postedMessages[1]?.content ?? "",
				/Attached to session `01a26cba`/,
			);
			assert.match(
				postedMessages[2]?.content ?? "",
				/\*\*User:\*\*\nViaje de 3 días en Polonia/,
			);
			assert.match(postedMessages[3]?.content ?? "", /End of history/);

			// 3. Follow-up inside that thread calls runBot with sessPath
			const rFollow = await handleBotMessage(
				{
					id: "m-follow",
					channel_id: "thread-1",
					content: "¿Y cuánto sale en tren?",
					author: { id: "u1", bot: false },
				},
				botCfg,
				deps,
			);
			assert.equal(rFollow.action, "replied");
			assert.equal(runBotCalls, 1);
			assert.equal(sessionsSeen[0], sessPath);
			assert.equal(threads["thread-1"]?.sessionId, sessPath);
			assert.equal(
				postedMessages[4]?.content,
				"continued: ¿Y cuánto sale en tren?",
			);

			// 4. !session unknown replies in channel without creating thread
			const rMissing = await handleBotMessage(
				{
					id: "m-miss",
					channel_id: "chan-family",
					content: "!session deadbeef",
					author: { id: "u1", bot: false },
				},
				botCfg,
				deps,
			);
			assert.equal(rMissing.action, "replied");
			assert.equal(createdThreads.length, 1);
			assert.match(
				postedMessages[5]?.content ?? "",
				/No session matching `deadbeef`/,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("handleBotInteraction", () => {
	it("handles /sessions, /session autocomplete, and /session thread creation", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-bots-slash-"));
		try {
			const sessSubdir = join(dir, "sessions", "--workspace--");
			mkdirSync(sessSubdir, { recursive: true });
			const sessPath = join(sessSubdir, "2026-12-13T00-07-55_01a26cba.jsonl");
			writeFileSync(
				sessPath,
				[
					JSON.stringify({
						type: "session",
						version: 3,
						id: "01a26cba-4069-7776-aeee-5c6901db1fa0",
						timestamp: "2026-12-13T00:07:55.242Z",
					}),
					JSON.stringify({
						type: "message",
						message: {
							role: "user",
							content: [{ type: "text", text: "Viaje de 3 días en Polonia" }],
						},
					}),
					JSON.stringify({
						type: "message",
						message: {
							role: "assistant",
							stopReason: "toolUse",
							content: [{ type: "text", text: "Voy a buscar precios..." }],
						},
					}),
					JSON.stringify({
						type: "message",
						message: {
							role: "toolResult",
							content: [
								{
									type: "image",
									mimeType: "image/png",
									data: Buffer.from("fake-png-bytes").toString("base64"),
								},
							],
						},
					}),
					JSON.stringify({
						type: "message",
						message: {
							role: "assistant",
							stopReason: "stop",
							content: [
								{ type: "thinking", thinking: "internal reasoning" },
								{
									type: "text",
									text: "Te propongo Termy Cieplickie.\n![Termas](https://example.com/termas.jpg)",
								},
							],
						},
					}),
				].join("\n"),
			);

			const profile: BotProfile = {
				...makeProfile("family"),
				dir,
				workspace: join(dir, "workspace"),
			};
			const {
				api,
				createdThreads,
				postedMessages,
				interactionResponses,
				interactionEdits,
			} = makeFakeApi();
			const threads: DiscordThreadsMap = {};
			const botCfg: DiscordBotEntry = {
				profile: "family",
				botToken: "tok",
				channels: ["chan-family"],
			};
			const deps = {
				api,
				profile,
				threads,
				persistThreads: () => {},
				typingIntervalMs: 0,
				stderr: silentStderr().stream,
			};

			// 1. /sessions returns ephemeral list
			const r1 = await handleBotInteraction(
				{
					id: "int-1",
					token: "tok-1",
					type: 2,
					channel_id: "chan-family",
					member: { user: { id: "u1", bot: false } },
					data: { name: "sessions" },
				},
				botCfg,
				deps,
			);
			assert.equal(r1.action, "replied");
			assert.equal(interactionResponses[0]?.payload.type, 4);
			const d1 = interactionResponses[0]?.payload.data as {
				content: string;
				flags: number;
			};
			assert.equal(d1.flags, 64);
			assert.match(d1.content, /01a26cba/);

			// 2. Autocomplete for /session id:polonia returns matching choice
			const rAuto = await handleBotInteraction(
				{
					id: "int-2",
					token: "tok-2",
					type: 4,
					channel_id: "chan-family",
					member: { user: { id: "u1", bot: false } },
					data: {
						name: "session",
						options: [{ name: "id", value: "polonia", focused: true }],
					},
				},
				botCfg,
				deps,
			);
			assert.equal(rAuto.action, "replied");
			assert.equal(interactionResponses[1]?.payload.type, 8);
			const d2 = interactionResponses[1]?.payload.data as {
				choices: Array<{ name: string; value: string }>;
			};
			assert.equal(d2.choices.length, 1);
			assert.equal(
				d2.choices[0]?.value,
				"01a26cba-4069-7776-aeee-5c6901db1fa0",
			);

			// 3. /session id:01a26cba creates public thread attached to sessPath
			const rOpen = await handleBotInteraction(
				{
					id: "int-3",
					token: "tok-3",
					type: 2,
					channel_id: "chan-family",
					member: { user: { id: "u1", bot: false } },
					data: {
						name: "session",
						options: [{ name: "id", value: "01a26cba" }],
					},
				},
				botCfg,
				deps,
			);
			assert.equal(rOpen.action, "replied");
			assert.equal(createdThreads.length, 1);
			assert.equal(threads["thread-1"]?.sessionId, sessPath);
			assert.match(
				postedMessages[0]?.content ?? "",
				/Attached to session `01a26cba`/,
			);
			assert.match(
				postedMessages[1]?.content ?? "",
				/\*\*User:\*\*\nViaje de 3 días en Polonia/,
			);
			assert.match(
				postedMessages[2]?.content ?? "",
				/\*\*family:\*\*\nTe propongo Termy Cieplickie\./,
			);
			assert.doesNotMatch(
				postedMessages[2]?.content ?? "",
				/internal reasoning|Voy a buscar precios/,
			);
			assert.equal(
				postedMessages[2]?.embeds?.[0]?.image?.url,
				"https://example.com/termas.jpg",
			);
			assert.equal(postedMessages[2]?.files?.length, 1);
			assert.equal(postedMessages[2]?.files?.[0]?.contentType, "image/png");
			assert.match(postedMessages[3]?.content ?? "", /End of history/);
			const d3 = interactionResponses[2]?.payload.data as { content: string };
			assert.match(d3.content, /<#thread-1>/);

			// 3b. Calling /session id:01a26cba again skips creating a duplicate thread
			const rDup = await handleBotInteraction(
				{
					id: "int-3b",
					token: "tok-3b",
					type: 2,
					channel_id: "chan-family",
					member: { user: { id: "u1", bot: false } },
					data: {
						name: "session",
						options: [{ name: "id", value: "01a26cba" }],
					},
				},
				botCfg,
				deps,
			);
			assert.equal(rDup.action, "replied");
			if (rDup.action === "replied") assert.equal(rDup.createdThread, false);
			assert.equal(createdThreads.length, 1);
			assert.equal(postedMessages.length, 4);
			const d3b = interactionResponses[3]?.payload.data as { content: string };
			assert.match(d3b.content, /already open in <#thread-1>/);

			// 3c. /view inside the open thread defers and edits response with HTML artifact link
			const artDir = join(dir, "artifacts");
			const rView = await handleBotInteraction(
				{
					id: "int-3c",
					application_id: "app-1",
					token: "tok-3c",
					type: 2,
					channel_id: "thread-1",
					member: { user: { id: "u1", bot: false } },
					data: { name: "view" },
				},
				botCfg,
				{
					...deps,
					artifacts: {
						bind: "127.0.0.1",
						port: 0,
						publicBaseUrl: "https://artifacts.example.com",
						dir: artDir,
					},
				},
			);
			assert.equal(rView.action, "replied");
			assert.equal(interactionResponses[4]?.payload.type, 5);
			const d3c = interactionEdits[0]?.payload as { content: string };
			assert.match(
				d3c.content,
				/https:\/\/artifacts\.example\.com\/v\/[a-f0-9]{32}\.html/,
			);

			// 4. Wrong channel returns ephemeral refusal
			const rWrong = await handleBotInteraction(
				{
					id: "int-4",
					token: "tok-4",
					type: 2,
					channel_id: "other-channel",
					member: { user: { id: "u1", bot: false } },
					data: { name: "sessions" },
				},
				botCfg,
				deps,
			);
			assert.deepEqual(rWrong, {
				action: "ignored",
				reason: "untracked_channel",
			});
			assert.equal(interactionResponses.length, 6);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("HTML artifact viewer", () => {
	it("renders Markdown tables, escapes HTML, and serves published artifacts over HTTP", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-bots-art-"));
		try {
			const htmlBody = renderMarkdownToHtml(
				[
					"# Plan <script>alert(1)</script>",
					"",
					"| Lugar | Tren |",
					"| --- | --- |",
					"| Polanica | 1h 21 |",
				].join("\n"),
			);
			assert.match(htmlBody, /<table><thead><tr><th>Lugar<\/th><th>Tren<\/th>/);
			assert.match(htmlBody, /<td>Polanica<\/td><td>1h 21<\/td>/);
			assert.doesNotMatch(htmlBody, /<script>/);

			const doc = buildArtifactHtmlDocument({
				title: "Viaje Polonia",
				profile: "family",
				turns: [
					{ role: "user", text: "Cotiza viaje" },
					{
						role: "assistant",
						text: "Mira:\n![Foto](https://example.com/photo.jpg)",
						images: [
							{
								mimeType: "image/png",
								data: Buffer.from("png-bytes").toString("base64"),
							},
						],
					},
				],
				workspaceDir: dir,
			});
			assert.match(doc, /<img src="https:\/\/example\.com\/photo\.jpg"/);
			assert.match(doc, /<img src="data:image\/png;base64,/);

			const cfg = {
				bind: "127.0.0.1",
				port: 0,
				publicBaseUrl: "https://artifacts.example.com",
				dir,
			};
			const published = publishHtmlArtifact(cfg, {
				title: "Viaje Polonia",
				profile: "family",
				turns: [{ role: "assistant", text: "| A | B |\n|---|---|\n| 1 | 2 |" }],
				workspaceDir: dir,
			});
			const srv = await startArtifactServer(cfg, silentStderr().stream);
			try {
				const addr = srv.server.address();
				assert.ok(addr && typeof addr === "object");
				const base = `http://127.0.0.1:${addr.port}`;

				const health = await fetch(`${base}/healthz`);
				assert.equal(health.status, 200);
				assert.equal(await health.text(), "ok");

				const page = await fetch(`${base}/v/${published.token}.html`);
				assert.equal(page.status, 200);
				assert.match(page.headers.get("content-type") ?? "", /text\/html/);
				assert.equal(page.headers.get("x-robots-tag"), "noindex, nofollow");
				assert.match(await page.text(), /<table>/);

				const missing = await fetch(`${base}/v/not-a-valid-token.html`);
				assert.equal(missing.status, 404);
			} finally {
				await srv.close();
			}

			// syncCommand mode writes <profile>/<YYYY-MM-DDTHHmm>-<hex>.html and invokes syncCommand
			const syncLog = join(dir, "sync.log");
			const syncScript = join(dir, "sync.sh");
			writeFileSync(
				syncScript,
				`#!/usr/bin/env bash\nprintf '%s|%s\n' "$PI_BOTS_ARTIFACT_REL" "$PI_BOTS_ARTIFACT_PROFILE" > ${JSON.stringify(syncLog)}\n`,
				{ mode: 0o700 },
			);
			chmodSync(syncScript, 0o700);
			const synced = publishHtmlArtifact(
				{
					publicBaseUrl: "https://reports.example.com",
					dir,
					syncCommand: syncScript,
				},
				{
					title: "Viaje Polonia",
					profile: "family",
					turns: [{ role: "assistant", text: "Hola" }],
					workspaceDir: dir,
					now: new Date("2026-12-13T04:35:00.000Z"),
				},
			);
			assert.match(
				synced.url,
				/^https:\/\/reports\.example\.com\/family\/2026-12-13T0435-[a-f0-9]{8}\.html$/,
			);
			const logged = readFileSync(syncLog, "utf8").trim();
			assert.equal(logged, `${synced.relPath}|family`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("loadProfileOrDefault", () => {
	it("resolves default profile from PI_CODING_AGENT_DIR", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-bots-default-"));
		const prev = process.env.PI_CODING_AGENT_DIR;
		try {
			writeFileSync(
				join(dir, "settings.json"),
				JSON.stringify({ defaultModel: "test-model" }),
			);
			process.env.PI_CODING_AGENT_DIR = dir;
			const prof = await loadProfileOrDefault("default", dir);
			assert.equal(prof.name, "default");
			assert.equal(prof.dir, dir);
			assert.equal(prof.workspace, dir);
			assert.equal(prof.model, "test-model");
		} finally {
			if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prev;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
