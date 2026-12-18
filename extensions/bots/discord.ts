import { readFile, stat } from "node:fs/promises";
import { basename, extname, relative, resolve } from "node:path";
import {
	publishHtmlArtifactAsync,
	shouldPublishArtifact,
	startArtifactServer,
} from "./artifacts.ts";
import {
	chunkMessage,
	DEFAULT_REPLY_TIMEOUT_MS,
	type DiscordArtifactsConfig,
	type DiscordBotEntry,
	type DiscordDaemonConfig,
	type DiscordThreadsMap,
	type ExtractedDiscordImage,
	extractMarkdownImages,
	formatMarkdownForDiscord,
	loadDiscordDaemonConfig,
	loadDiscordThreads,
	MAX_DISCORD_MESSAGE_CHARS,
	resolveBotToken,
	saveDiscordThreads,
	threadTitleFromMessage,
} from "./discord-config.ts";
import {
	type BotProfile,
	findProfileSession,
	type InlineImageBlock,
	listProfileSessions,
	loadProfileOrDefault,
	type ProfileSessionSummary,
	readSessionBackfill,
} from "./profiles.ts";
import { type BotRunOptions, type BotRunResult, runBot } from "./runner.ts";

export const DISCORD_API_BASE = "https://discord.com/api/v10";
// GUILDS (1<<0) | GUILD_MESSAGES (1<<9) | MESSAGE_CONTENT (1<<15)
export const DISCORD_INTENTS = (1 << 0) | (1 << 9) | (1 << 15);
export const TYPING_INTERVAL_MS = 8_000;

const FATAL_GATEWAY_CLOSE_CODES = new Set([
	4004, // Authentication failed (invalid token)
	4010, // Invalid shard
	4011, // Sharding required
	4012, // Invalid API version
	4013, // Invalid intents
	4014, // Disallowed intents (e.g. MESSAGE_CONTENT not enabled in Developer Portal)
]);

export class DiscordApiError extends Error {
	status: number;
	code: number | null;
	body: unknown;

	constructor(
		message: string,
		opts: { status?: number; code?: number | null; body?: unknown } = {},
	) {
		super(message);
		this.name = "DiscordApiError";
		this.status = opts.status ?? 0;
		this.code = opts.code ?? null;
		this.body = opts.body ?? null;
	}
}

export interface DiscordSlashCommandDef {
	name: string;
	description: string;
	options?: Array<{
		type: number;
		name: string;
		description: string;
		required?: boolean;
		autocomplete?: boolean;
	}>;
}

export const SLASH_COMMANDS: DiscordSlashCommandDef[] = [
	{
		name: "sessions",
		description: "List recent saved sessions for this bot profile",
	},
	{
		name: "session",
		description: "Open a thread attached to an existing saved session",
		options: [
			{
				type: 3, // STRING
				name: "id",
				description: "Session ID (or select from autocomplete)",
				required: true,
				autocomplete: true,
			},
		],
	},
	{
		name: "view",
		description: "Generate a readable HTML web view for this thread's session",
	},
];

export interface DiscordInteractionEvent {
	id?: string;
	application_id?: string;
	token?: string;
	type?: number;
	channel_id?: string;
	guild_id?: string;
	member?: { user?: { id?: string; bot?: boolean } };
	user?: { id?: string; bot?: boolean };
	data?: {
		name?: string;
		options?: Array<{
			name?: string;
			value?: unknown;
			focused?: boolean;
		}>;
	};
}

export interface DiscordEmbed {
	title?: string;
	image?: { url: string };
}

export interface DiscordFileAttachment {
	filename: string;
	data: Uint8Array;
	contentType: string;
}

export interface DiscordPostMessagePayload {
	content: string;
	allowed_mentions?: { parse: string[] };
	embeds?: DiscordEmbed[];
	files?: DiscordFileAttachment[];
}

export interface DiscordApi {
	postMessage(
		channelId: string,
		payload: DiscordPostMessagePayload,
	): Promise<Record<string, unknown>>;
	createThreadFromMessage(
		channelId: string,
		messageId: string,
		name: string,
		opts?: { autoArchiveDuration?: number },
	): Promise<{ id: string; name?: string }>;
	createChannelThread(
		channelId: string,
		name: string,
		opts?: { autoArchiveDuration?: number },
	): Promise<{ id: string; name?: string }>;
	getChannel(channelId: string): Promise<{ id: string } | null>;
	registerGuildCommands(
		applicationId: string,
		guildId: string,
		commands: DiscordSlashCommandDef[],
	): Promise<unknown>;
	registerGlobalCommands(
		applicationId: string,
		commands: DiscordSlashCommandDef[],
	): Promise<unknown>;
	respondInteraction(
		interactionId: string,
		interactionToken: string,
		payload: Record<string, unknown>,
	): Promise<Record<string, unknown>>;
	editInteractionResponse(
		applicationId: string,
		interactionToken: string,
		payload: Record<string, unknown>,
	): Promise<Record<string, unknown>>;
	sendTyping(channelId: string): Promise<Record<string, unknown>>;
	getGatewayBot(): Promise<{ url: string }>;
}

export interface DiscordApiOptions {
	token: string;
	baseUrl?: string;
	fetchFn?: typeof globalThis.fetch;
	sleepFn?: (ms: number) => Promise<void>;
	maxRetries?: number;
	maxWaitMs?: number;
	userAgent?: string;
}

function retryAfterMs(res: Response, body: unknown): number {
	if (body && typeof body === "object") {
		const rec = body as { retry_after?: unknown; retryAfter?: unknown };
		const fromBody = rec.retry_after ?? rec.retryAfter;
		if (typeof fromBody === "number" && Number.isFinite(fromBody)) {
			return Math.max(0, Math.round(fromBody * 1000));
		}
	}
	const header = res.headers?.get?.("retry-after");
	if (header != null) {
		const secs = Number(header);
		if (Number.isFinite(secs)) return Math.max(0, Math.round(secs * 1000));
	}
	return 1000;
}

function describeBody(body: unknown): string {
	if (body == null) return "";
	if (typeof body === "string") return body.slice(0, 300);
	if (typeof body === "object" && "message" in body) {
		const msg = (body as { message?: unknown }).message;
		if (typeof msg === "string") return msg.slice(0, 300);
	}
	try {
		return JSON.stringify(body).slice(0, 300);
	} catch {
		return "";
	}
}

export function createDiscordApi(opts: DiscordApiOptions): DiscordApi {
	const token = opts.token.trim();
	const fetchFn = opts.fetchFn ?? globalThis.fetch;
	const baseUrl = (opts.baseUrl ?? DISCORD_API_BASE).replace(/\/+$/, "");
	const maxRetries =
		typeof opts.maxRetries === "number" && Number.isInteger(opts.maxRetries)
			? Math.max(0, opts.maxRetries)
			: 2;
	const maxWaitMs =
		typeof opts.maxWaitMs === "number" && Number.isFinite(opts.maxWaitMs)
			? opts.maxWaitMs
			: 60_000;
	const sleepFn =
		opts.sleepFn ??
		((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const userAgent =
		opts.userAgent ?? "pi-bots (https://github.com/monk3yd/pi-bots, 0.1)";

	async function request<T>(
		method: string,
		path: string,
		payload?: unknown,
	): Promise<T> {
		if (!token) {
			throw new DiscordApiError("discord: bot token is not configured", {
				status: 0,
			});
		}
		const url = `${baseUrl}${path}`;
		let lastError: DiscordApiError | null = null;
		for (let attempt = 0; attempt <= maxRetries; attempt++) {
			const headers: Record<string, string> = {
				"User-Agent": userAgent,
				Authorization: `Bot ${token}`,
			};
			let reqBody: string | FormData | undefined;
			if (payload instanceof FormData) {
				reqBody = payload;
			} else if (payload !== undefined) {
				headers["Content-Type"] = "application/json";
				reqBody = JSON.stringify(payload);
			}
			let res: Response;
			try {
				res = await fetchFn(url, { method, headers, body: reqBody });
			} catch (err) {
				lastError = new DiscordApiError(
					`discord: ${method} ${path} failed: ${err instanceof Error ? err.message : String(err)}`,
					{ status: 0 },
				);
				if (attempt < maxRetries) {
					await sleepFn(Math.min(500 * 2 ** attempt, maxWaitMs));
					continue;
				}
				throw lastError;
			}

			let parsed: unknown = null;
			const text = typeof res.text === "function" ? await res.text() : "";
			if (text) {
				try {
					parsed = JSON.parse(text);
				} catch {
					parsed = text;
				}
			}

			if (res.status === 429) {
				const wait = Math.min(retryAfterMs(res, parsed), maxWaitMs);
				lastError = new DiscordApiError(
					`discord: rate limited on ${method} ${path}`,
					{ status: 429, body: parsed },
				);
				if (attempt < maxRetries) {
					await sleepFn(wait);
					continue;
				}
				throw lastError;
			}

			if (!res.ok) {
				const errCode =
					parsed && typeof parsed === "object" && "code" in parsed
						? ((parsed as { code?: unknown }).code as number | null)
						: null;
				const detail = describeBody(parsed);
				lastError = new DiscordApiError(
					`discord: ${method} ${path} -> HTTP ${res.status}${detail ? `: ${detail}` : ""}`,
					{ status: res.status, code: errCode, body: parsed },
				);
				if (res.status >= 500 && attempt < maxRetries) {
					await sleepFn(Math.min(500 * 2 ** attempt, maxWaitMs));
					continue;
				}
				throw lastError;
			}

			return (parsed === null || parsed === "" ? {} : parsed) as T;
		}
		throw (
			lastError ??
			new DiscordApiError(`discord: ${method} ${path} failed`, { status: 0 })
		);
	}

	return {
		postMessage(channelId, payload) {
			const jsonBody: Record<string, unknown> = {
				content: payload.content,
				allowed_mentions: payload.allowed_mentions ?? { parse: [] },
			};
			if (payload.embeds && payload.embeds.length > 0) {
				jsonBody.embeds = payload.embeds.slice(0, 10);
			}
			if (payload.files && payload.files.length > 0) {
				const form = new FormData();
				const files = payload.files.slice(0, 10);
				jsonBody.attachments = files.map((f, idx) => ({
					id: idx,
					filename: f.filename,
				}));
				form.append("payload_json", JSON.stringify(jsonBody));
				for (let idx = 0; idx < files.length; idx++) {
					const f = files[idx];
					if (!f) continue;
					const blob = new Blob([Uint8Array.from(f.data)], {
						type: f.contentType,
					});
					form.append(`files[${idx}]`, blob, f.filename);
				}
				return request("POST", `/channels/${channelId}/messages`, form);
			}
			return request("POST", `/channels/${channelId}/messages`, jsonBody);
		},
		createThreadFromMessage(channelId, messageId, name, opts2 = {}) {
			return request(
				"POST",
				`/channels/${channelId}/messages/${messageId}/threads`,
				{
					name: String(name).slice(0, 100),
					auto_archive_duration: opts2.autoArchiveDuration ?? 1440,
				},
			);
		},
		createChannelThread(channelId, name, opts2 = {}) {
			return request("POST", `/channels/${channelId}/threads`, {
				name: String(name).slice(0, 100),
				type: 11, // PUBLIC_THREAD
				auto_archive_duration: opts2.autoArchiveDuration ?? 1440,
			});
		},
		async getChannel(channelId) {
			try {
				return await request<{ id: string }>("GET", `/channels/${channelId}`);
			} catch (err) {
				if (err instanceof DiscordApiError && err.status === 404) return null;
				throw err;
			}
		},
		registerGuildCommands(applicationId, guildId, commands) {
			return request(
				"PUT",
				`/applications/${applicationId}/guilds/${guildId}/commands`,
				commands,
			);
		},
		registerGlobalCommands(applicationId, commands) {
			return request(
				"PUT",
				`/applications/${applicationId}/commands`,
				commands,
			);
		},
		respondInteraction(interactionId, interactionToken, payload) {
			return request(
				"POST",
				`/interactions/${interactionId}/${interactionToken}/callback`,
				payload,
			);
		},
		editInteractionResponse(applicationId, interactionToken, payload) {
			return request(
				"PATCH",
				`/webhooks/${applicationId}/${interactionToken}/messages/@original`,
				payload,
			);
		},
		sendTyping(channelId) {
			return request("POST", `/channels/${channelId}/typing`);
		},
		getGatewayBot() {
			return request("GET", "/gateway/bot");
		},
	};
}

export function serializeByKey<T>(
	map: Map<string, Promise<unknown>>,
	key: string,
	task: () => Promise<T>,
): Promise<T> {
	const prev = map.get(key) ?? Promise.resolve();
	const run = prev.then(task, task);
	const tail = run.then(
		() => {},
		() => {},
	);
	map.set(key, tail);
	tail.then(() => {
		if (map.get(key) === tail) map.delete(key);
	});
	return run;
}

function startTyping(
	api: DiscordApi,
	channelId: string,
	intervalMs = TYPING_INTERVAL_MS,
): () => void {
	let stopped = false;
	const ping = () => {
		try {
			const p = api.sendTyping(channelId);
			if (p && typeof p.catch === "function") p.catch(() => {});
		} catch {
			// Typing indicator is best-effort.
		}
	};
	ping();
	let timer: ReturnType<typeof setInterval> | null = null;
	if (intervalMs > 0) {
		timer = setInterval(() => {
			if (!stopped) ping();
		}, intervalMs);
		if (typeof timer.unref === "function") timer.unref();
	}
	return () => {
		stopped = true;
		if (timer) clearInterval(timer);
		timer = null;
	};
}

export interface DiscordMessageEvent {
	id?: string;
	channel_id?: string;
	content?: string;
	author?: {
		id?: string;
		bot?: boolean;
		username?: string;
	};
}

export interface HandleMessageDeps {
	api: DiscordApi;
	profile: BotProfile;
	threads: DiscordThreadsMap;
	persistThreads: (threads: DiscordThreadsMap) => void;
	queues?: Map<string, Promise<unknown>>;
	runBotFn?: (
		bot: BotProfile,
		task: string,
		options?: BotRunOptions,
	) => Promise<BotRunResult>;
	listSessionsFn?: (
		profile: BotProfile,
		limit?: number,
	) => Promise<ProfileSessionSummary[]>;
	findSessionFn?: (
		profile: BotProfile,
		query: string,
	) => Promise<{
		match?: ProfileSessionSummary;
		ambiguous?: ProfileSessionSummary[];
	}>;
	timeoutMs?: number;
	typingIntervalMs?: number;
	stderr?: Pick<NodeJS.WriteStream, "write">;
	now?: () => Date;
	signal?: AbortSignal;
	warnedUsers?: Set<string>;
	artifacts?: DiscordArtifactsConfig;
}

export type HandleMessageResult =
	| { action: "ignored"; reason: string }
	| {
			action: "replied";
			threadId: string;
			createdThread: boolean;
			sessionId?: string;
			chunks: number;
			failed: boolean;
	  }
	| { action: "error"; reason: string; threadId?: string };

async function postSafe(
	api: DiscordApi,
	channelId: string,
	content: string,
	stderr: Pick<NodeJS.WriteStream, "write">,
): Promise<boolean> {
	try {
		await api.postMessage(channelId, {
			content,
			allowed_mentions: { parse: [] },
		});
		return true;
	} catch (err) {
		stderr.write(
			`pi-bots discord: failed to post to ${channelId}: ${err instanceof Error ? err.message : String(err)}\n`,
		);
		return false;
	}
}

async function findExistingSessionThread(
	api: DiscordApi,
	threads: DiscordThreadsMap,
	persistThreads: (threads: DiscordThreadsMap) => void,
	profileName: string,
	channelId: string,
	match: ProfileSessionSummary,
): Promise<string | null> {
	for (const [tid, entry] of Object.entries(threads)) {
		if (entry.profile !== profileName || entry.channelId !== channelId) {
			continue;
		}
		if (entry.sessionId !== match.path && entry.sessionId !== match.id) {
			continue;
		}
		try {
			const live = await api.getChannel(tid);
			if (live) return tid;
			// Thread was deleted in Discord; clean up stale mapping.
			delete threads[tid];
			persistThreads(threads);
		} catch {
			// If verification fails transiently, assume the thread still exists to avoid duplicates.
			return tid;
		}
	}
	return null;
}

const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_MEDIA_PER_MESSAGE = 10;

function mimeFromExt(filePath: string): string {
	switch (extname(filePath).toLowerCase()) {
		case ".png":
			return "image/png";
		case ".webp":
			return "image/webp";
		case ".gif":
			return "image/gif";
		default:
			return "image/jpeg";
	}
}

function extFromMime(mimeType: string): string {
	const clean = mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
	if (clean === "image/png") return ".png";
	if (clean === "image/webp") return ".webp";
	if (clean === "image/gif") return ".gif";
	return ".jpg";
}

function sanitizeFilename(name: string, fallback: string): string {
	const cleaned = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+/, "");
	return cleaned.length > 0 ? cleaned.slice(0, 80) : fallback;
}

async function resolveDiscordMedia(
	extracted: ExtractedDiscordImage[],
	inlineImages: InlineImageBlock[] | undefined,
	workspaceDir: string,
): Promise<{ embeds: DiscordEmbed[]; files: DiscordFileAttachment[] }> {
	const embeds: DiscordEmbed[] = [];
	const files: DiscordFileAttachment[] = [];
	const resolvedWorkspace = resolve(workspaceDir);

	for (const img of extracted) {
		if (img.kind === "url") {
			if (embeds.length < MAX_MEDIA_PER_MESSAGE) {
				embeds.push({
					...(img.alt ? { title: img.alt.slice(0, 256) } : {}),
					image: { url: img.source },
				});
			}
			continue;
		}
		if (files.length >= MAX_MEDIA_PER_MESSAGE) continue;
		const abs = resolve(resolvedWorkspace, img.source);
		const rel = relative(resolvedWorkspace, abs);
		if (rel.startsWith("..") || rel.includes("/../")) continue;
		try {
			const st = await stat(abs);
			if (!st.isFile() || st.size === 0 || st.size > MAX_ATTACHMENT_BYTES) {
				continue;
			}
			const data = await readFile(abs);
			const fname = sanitizeFilename(
				basename(abs),
				`image_${files.length + 1}${extname(abs) || ".jpg"}`,
			);
			files.push({
				filename: fname,
				data,
				contentType: mimeFromExt(abs),
			});
		} catch {
			// Skip unreadable local image paths without breaking text delivery.
		}
	}

	if (inlineImages && inlineImages.length > 0) {
		for (const img of inlineImages) {
			if (files.length >= MAX_MEDIA_PER_MESSAGE) break;
			try {
				const buf = Buffer.from(img.data, "base64");
				if (buf.length === 0 || buf.length > MAX_ATTACHMENT_BYTES) continue;
				const ext = extFromMime(img.mimeType);
				const fname = sanitizeFilename(
					img.filename ?? `photo_${files.length + 1}${ext}`,
					`photo_${files.length + 1}${ext}`,
				);
				files.push({
					filename: fname,
					data: buf,
					contentType: img.mimeType,
				});
			} catch {
				// Ignore malformed base64 image blocks.
			}
		}
	}

	return { embeds, files };
}

async function postFormattedMessage(
	api: DiscordApi,
	channelId: string,
	rawText: string,
	workspaceDir: string,
	inlineImages: InlineImageBlock[] | undefined,
	stderr: Pick<NodeJS.WriteStream, "write">,
	prefix = "",
): Promise<number> {
	const { text, images } = extractMarkdownImages(rawText);
	const formatted = formatMarkdownForDiscord(text);
	const full = prefix ? `${prefix}${formatted}` : formatted;
	const { embeds, files } = await resolveDiscordMedia(
		images,
		inlineImages,
		workspaceDir,
	);
	const chunks = full ? chunkMessage(full, MAX_DISCORD_MESSAGE_CHARS) : [];

	if (chunks.length === 0 && embeds.length === 0 && files.length === 0) {
		return 0;
	}
	if (chunks.length === 0) {
		try {
			await api.postMessage(channelId, {
				content: "",
				allowed_mentions: { parse: [] },
				...(embeds.length > 0 ? { embeds } : {}),
				...(files.length > 0 ? { files } : {}),
			});
			return 1;
		} catch (err) {
			stderr.write(
				`pi-bots discord: failed to post media to ${channelId}: ${err instanceof Error ? err.message : String(err)}\n`,
			);
			return 0;
		}
	}

	let posted = 0;
	for (let i = 0; i < chunks.length; i++) {
		const isLast = i === chunks.length - 1;
		const content = chunks[i] ?? "";
		try {
			await api.postMessage(channelId, {
				content,
				allowed_mentions: { parse: [] },
				...(isLast && embeds.length > 0 ? { embeds } : {}),
				...(isLast && files.length > 0 ? { files } : {}),
			});
			posted++;
		} catch (err) {
			stderr.write(
				`pi-bots discord: failed to post to ${channelId}: ${err instanceof Error ? err.message : String(err)}\n`,
			);
			return posted;
		}
	}
	return posted;
}

async function postSessionBackfill(
	api: DiscordApi,
	threadId: string,
	sessionPath: string,
	sessionTitle: string,
	profileName: string,
	workspaceDir: string,
	artifacts: DiscordArtifactsConfig | undefined,
	stderr: Pick<NodeJS.WriteStream, "write">,
): Promise<number> {
	const { messages } = await readSessionBackfill(sessionPath, 0);
	if (messages.length === 0) return 0;

	let posted = 0;
	for (const turn of messages) {
		const speaker = turn.role === "user" ? "User" : profileName;
		const count = await postFormattedMessage(
			api,
			threadId,
			turn.text,
			workspaceDir,
			turn.images,
			stderr,
			`**${speaker}:**\n`,
		);
		if (count === 0) return posted;
		posted += count;
	}
	let footer = `— *End of history (${messages.length} message${messages.length === 1 ? "" : "s"}). Reply below to continue.*`;
	if (artifacts) {
		try {
			const published = await publishHtmlArtifactAsync(artifacts, {
				title: sessionTitle,
				profile: profileName,
				turns: messages,
				workspaceDir,
			});
			footer += `\n📄 [Ver versión web completa](${published.url})`;
		} catch (err) {
			stderr.write(
				`pi-bots artifacts: failed to publish session view: ${err instanceof Error ? err.message : String(err)}\n`,
			);
		}
	}
	if (await postSafe(api, threadId, footer, stderr)) {
		posted++;
	}
	return posted;
}

export async function handleBotMessage(
	msg: DiscordMessageEvent,
	botCfg: DiscordBotEntry,
	deps: HandleMessageDeps,
): Promise<HandleMessageResult> {
	const stderr = deps.stderr ?? process.stderr;
	if (!msg?.author || !msg.channel_id || !msg.id) {
		return { action: "ignored", reason: "malformed" };
	}
	if (msg.author.bot) {
		return { action: "ignored", reason: "bot" };
	}
	const content = typeof msg.content === "string" ? msg.content.trim() : "";
	if (!content) {
		return { action: "ignored", reason: "empty" };
	}

	const channelId = String(msg.channel_id);
	const existingThread = Object.hasOwn(deps.threads, channelId)
		? deps.threads[channelId]
		: undefined;
	const isKnownThread =
		existingThread !== undefined && existingThread.profile === botCfg.profile;
	const isConfiguredChannel = botCfg.channels.includes(channelId);

	if (!isKnownThread && !isConfiguredChannel) {
		return { action: "ignored", reason: "untracked_channel" };
	}

	const allowed = botCfg.allowedUserIds;
	if (allowed && allowed.length > 0) {
		const authorId = String(msg.author.id ?? "");
		if (!allowed.includes(authorId)) {
			if (!deps.warnedUsers) deps.warnedUsers = new Set();
			if (!deps.warnedUsers.has(authorId)) {
				deps.warnedUsers.add(authorId);
				stderr.write(
					`pi-bots discord [${botCfg.profile}]: ignoring unauthorized user ${authorId} in ${channelId}\n`,
				);
			}
			return { action: "ignored", reason: "unauthorized" };
		}
	}

	const now = deps.now ?? (() => new Date());

	// Channel commands (top-level channel only; do not invoke LLM).
	if (!isKnownThread && isConfiguredChannel) {
		if (/^!sessions$/i.test(content)) {
			const listFn = deps.listSessionsFn ?? listProfileSessions;
			const sessions = await listFn(deps.profile, 10);
			const reply =
				sessions.length === 0
					? `No saved sessions found for **${botCfg.profile}**.`
					: [
							`Sessions for **${botCfg.profile}** (most recent first):`,
							...sessions.map((s) => {
								const date = new Date(s.updatedAtMs)
									.toISOString()
									.slice(0, 16)
									.replace("T", " ");
								return `- \`${s.shortId}\` (${date} UTC) — ${s.title}`;
							}),
							"",
							"Open a thread for a session with `!session <id>`.",
						].join("\n");
			const chunks = chunkMessage(reply, MAX_DISCORD_MESSAGE_CHARS);
			let posted = 0;
			for (const chunk of chunks) {
				if (!(await postSafe(deps.api, channelId, chunk, stderr))) {
					return {
						action: "error",
						reason: "post_failed",
						threadId: channelId,
					};
				}
				posted++;
			}
			return {
				action: "replied",
				threadId: channelId,
				createdThread: false,
				chunks: posted,
				failed: false,
			};
		}

		const sessionCmd = /^!session(?:\s+(.*))?$/i.exec(content);
		if (sessionCmd) {
			const query = (sessionCmd[1] ?? "").trim();
			if (!query) {
				await postSafe(
					deps.api,
					channelId,
					"Usage: `!session <session_id>` (run `!sessions` to list available IDs).",
					stderr,
				);
				return {
					action: "replied",
					threadId: channelId,
					createdThread: false,
					chunks: 1,
					failed: false,
				};
			}

			const findFn = deps.findSessionFn ?? findProfileSession;
			const found = await findFn(deps.profile, query);
			if (found.ambiguous && found.ambiguous.length > 0) {
				const list = found.ambiguous
					.slice(0, 5)
					.map((s) => `- \`${s.id}\` — ${s.title}`)
					.join("\n");
				await postSafe(
					deps.api,
					channelId,
					`Multiple sessions match \`${query}\`. Use a longer prefix:\n${list}`,
					stderr,
				);
				return {
					action: "replied",
					threadId: channelId,
					createdThread: false,
					chunks: 1,
					failed: false,
				};
			}
			if (!found.match) {
				await postSafe(
					deps.api,
					channelId,
					`No session matching \`${query}\` in **${botCfg.profile}**. Run \`!sessions\` to list available IDs.`,
					stderr,
				);
				return {
					action: "replied",
					threadId: channelId,
					createdThread: false,
					chunks: 1,
					failed: false,
				};
			}

			const match = found.match;
			const existingThreadId = await findExistingSessionThread(
				deps.api,
				deps.threads,
				deps.persistThreads,
				botCfg.profile,
				channelId,
				match,
			);
			if (existingThreadId) {
				await postSafe(
					deps.api,
					channelId,
					`Session \`${match.shortId}\` is already open in <#${existingThreadId}>.`,
					stderr,
				);
				return {
					action: "replied",
					threadId: existingThreadId,
					createdThread: false,
					sessionId: match.path,
					chunks: 1,
					failed: false,
				};
			}

			let attachedThreadId: string;
			try {
				const created = await deps.api.createThreadFromMessage(
					channelId,
					String(msg.id),
					threadTitleFromMessage(match.title, `session ${match.shortId}`),
				);
				attachedThreadId = String(created.id);
				const ts = now().toISOString();
				deps.threads[attachedThreadId] = {
					profile: botCfg.profile,
					channelId,
					sessionId: match.path,
					createdAt: ts,
					lastActiveAt: ts,
				};
				deps.persistThreads(deps.threads);
			} catch (err) {
				stderr.write(
					`pi-bots discord [${botCfg.profile}]: failed to create thread for session ${match.shortId}: ${err instanceof Error ? err.message : String(err)}\n`,
				);
				return { action: "error", reason: "create_thread_failed" };
			}

			const queues = deps.queues ?? new Map<string, Promise<unknown>>();
			return serializeByKey(queues, attachedThreadId, async () => {
				const posted = await postSafe(
					deps.api,
					attachedThreadId,
					`Attached to session \`${match.shortId}\` — ${match.title}`,
					stderr,
				);
				if (!posted) {
					return {
						action: "error" as const,
						reason: "post_failed",
						threadId: attachedThreadId,
					};
				}
				const backfillChunks = await postSessionBackfill(
					deps.api,
					attachedThreadId,
					match.path,
					match.title,
					botCfg.profile,
					deps.profile.workspace,
					deps.artifacts,
					stderr,
				);
				return {
					action: "replied" as const,
					threadId: attachedThreadId,
					createdThread: true,
					sessionId: match.path,
					chunks: 1 + backfillChunks,
					failed: false,
				};
			});
		}
	}

	const queues = deps.queues ?? new Map<string, Promise<unknown>>();
	let threadId: string;
	let createdThread = false;

	if (isKnownThread) {
		threadId = channelId;
	} else {
		try {
			const created = await deps.api.createThreadFromMessage(
				channelId,
				String(msg.id),
				threadTitleFromMessage(content, `${botCfg.profile} chat`),
			);
			threadId = String(created.id);
			createdThread = true;
			const ts = now().toISOString();
			deps.threads[threadId] = {
				profile: botCfg.profile,
				channelId,
				createdAt: ts,
				lastActiveAt: ts,
			};
			deps.persistThreads(deps.threads);
		} catch (err) {
			stderr.write(
				`pi-bots discord [${botCfg.profile}]: failed to create thread in ${channelId}: ${err instanceof Error ? err.message : String(err)}\n`,
			);
			return { action: "error", reason: "create_thread_failed" };
		}
	}

	return serializeByKey(queues, threadId, async () => {
		const entry = deps.threads[threadId];
		const timeoutMs =
			deps.timeoutMs ?? botCfg.replyTimeoutMs ?? DEFAULT_REPLY_TIMEOUT_MS;
		const runBotFn = deps.runBotFn ?? runBot;

		const ac = new AbortController();
		let timedOut = false;
		const onParentAbort = () => ac.abort();
		if (deps.signal) {
			if (deps.signal.aborted) ac.abort();
			else deps.signal.addEventListener("abort", onParentAbort, { once: true });
		}
		const timer = setTimeout(
			() => {
				timedOut = true;
				ac.abort();
			},
			Math.max(1_000, timeoutMs),
		);
		if (typeof timer.unref === "function") timer.unref();

		const stopTyping = startTyping(
			deps.api,
			threadId,
			deps.typingIntervalMs ?? TYPING_INTERVAL_MS,
		);

		let result: BotRunResult | null = null;
		let runError: string | undefined;
		try {
			result = await runBotFn(deps.profile, content, {
				...(entry?.sessionId ? { session: entry.sessionId } : {}),
				signal: ac.signal,
			});
		} catch (err) {
			runError = err instanceof Error ? err.message : String(err);
		} finally {
			clearTimeout(timer);
			if (deps.signal) deps.signal.removeEventListener("abort", onParentAbort);
			stopTyping();
		}

		if (entry) {
			if (result?.sessionId && !entry.sessionId)
				entry.sessionId = result.sessionId;
			entry.lastActiveAt = now().toISOString();
			try {
				deps.persistThreads(deps.threads);
			} catch (err) {
				stderr.write(
					`pi-bots discord [${botCfg.profile}]: failed to persist threads: ${err instanceof Error ? err.message : String(err)}\n`,
				);
			}
		}

		let failed = false;
		let replyText: string;
		if (timedOut) {
			failed = true;
			replyText = `⏱️ "${botCfg.profile}" timed out after ${Math.round(timeoutMs / 1000)}s.`;
		} else if (runError) {
			failed = true;
			replyText = `⚠️ "${botCfg.profile}" failed: ${runError}`;
		} else if (!result) {
			failed = true;
			replyText = `⚠️ "${botCfg.profile}" returned no result.`;
		} else if (result.error || result.exitCode !== 0) {
			failed = true;
			const detail =
				result.error || result.stderr?.trim() || `exit code ${result.exitCode}`;
			replyText = `⚠️ "${botCfg.profile}" error: ${detail}`;
		} else {
			replyText = result.text.trim() || "(no output)";
		}

		let finalReplyText = replyText;
		if (
			!failed &&
			deps.artifacts &&
			shouldPublishArtifact(replyText, result?.images)
		) {
			try {
				const published = await publishHtmlArtifactAsync(deps.artifacts, {
					title: threadTitleFromMessage(content, botCfg.profile),
					profile: botCfg.profile,
					turns: [
						{ role: "user", text: content },
						{ role: "assistant", text: replyText, images: result?.images },
					],
					workspaceDir: deps.profile.workspace,
				});
				finalReplyText = `${replyText}\n\n📄 [Ver versión web completa](${published.url})`;
			} catch (err) {
				stderr.write(
					`pi-bots artifacts: failed to publish reply view: ${err instanceof Error ? err.message : String(err)}\n`,
				);
			}
		}

		const posted = await postFormattedMessage(
			deps.api,
			threadId,
			finalReplyText,
			deps.profile.workspace,
			failed ? undefined : result?.images,
			stderr,
		);
		if (posted === 0) {
			return { action: "error", reason: "post_failed", threadId };
		}

		return {
			action: "replied",
			threadId,
			createdThread,
			...(entry?.sessionId ? { sessionId: entry.sessionId } : {}),
			chunks: posted,
			failed,
		};
	});
}

function formatSessionsList(
	profileName: string,
	sessions: ProfileSessionSummary[],
): string {
	if (sessions.length === 0) {
		return `No saved sessions found for **${profileName}**.`;
	}
	return [
		`Sessions for **${profileName}** (most recent first):`,
		...sessions.map((s) => {
			const date = new Date(s.updatedAtMs)
				.toISOString()
				.slice(0, 16)
				.replace("T", " ");
			return `- \`${s.shortId}\` (${date} UTC) — ${s.title}`;
		}),
		"",
		"Open a thread for a session with `/session id:<id>`.",
	].join("\n");
}

const EPHEMERAL_FLAG = 64;

export async function handleBotInteraction(
	interaction: DiscordInteractionEvent,
	botCfg: DiscordBotEntry,
	deps: HandleMessageDeps,
): Promise<HandleMessageResult> {
	const stderr = deps.stderr ?? process.stderr;
	const interactionId = interaction?.id ? String(interaction.id) : "";
	const interactionToken = interaction?.token ? String(interaction.token) : "";
	const channelId = interaction?.channel_id
		? String(interaction.channel_id)
		: "";
	if (!interactionId || !interactionToken || !channelId) {
		return { action: "ignored", reason: "malformed" };
	}

	const user = interaction.member?.user ?? interaction.user;
	if (user?.bot) return { action: "ignored", reason: "bot" };
	const authorId = String(user?.id ?? "");
	const isConfiguredChannel = botCfg.channels.includes(channelId);
	const allowed = botCfg.allowedUserIds;
	const isAuthorized =
		!allowed || allowed.length === 0 || allowed.includes(authorId);

	// Type 4: APPLICATION_COMMAND_AUTOCOMPLETE
	if (interaction.type === 4) {
		if (
			interaction.data?.name !== "session" ||
			!isConfiguredChannel ||
			!isAuthorized
		) {
			await deps.api
				.respondInteraction(interactionId, interactionToken, {
					type: 8,
					data: { choices: [] },
				})
				.catch(() => {});
			return { action: "ignored", reason: "autocomplete_empty" };
		}
		const focusedOpt = interaction.data.options?.find((o) => o.focused);
		const query = String(focusedOpt?.value ?? "")
			.trim()
			.toLowerCase();
		const listFn = deps.listSessionsFn ?? listProfileSessions;
		const sessions = await listFn(deps.profile, 25);
		const filtered = query
			? sessions.filter(
					(s) =>
						s.id.toLowerCase().includes(query) ||
						s.title.toLowerCase().includes(query),
				)
			: sessions;
		const choices = filtered.slice(0, 25).map((s) => ({
			name: `${s.shortId} — ${s.title}`.slice(0, 100),
			value: s.id,
		}));
		await deps.api.respondInteraction(interactionId, interactionToken, {
			type: 8, // APPLICATION_COMMAND_AUTOCOMPLETE_RESULT
			data: { choices },
		});
		return {
			action: "replied",
			threadId: channelId,
			createdThread: false,
			chunks: 1,
			failed: false,
		};
	}

	// Type 2: APPLICATION_COMMAND
	if (interaction.type !== 2) {
		return { action: "ignored", reason: "unsupported_interaction" };
	}

	const replyEphemeral = async (content: string) => {
		await deps.api.respondInteraction(interactionId, interactionToken, {
			type: 4, // CHANNEL_MESSAGE_WITH_SOURCE
			data: {
				content: content.slice(0, MAX_DISCORD_MESSAGE_CHARS),
				flags: EPHEMERAL_FLAG,
				allowed_mentions: { parse: [] },
			},
		});
	};

	const cmdName = interaction.data?.name;
	const trackedThread = Object.hasOwn(deps.threads, channelId)
		? deps.threads[channelId]
		: undefined;
	const isTrackedBotThread = trackedThread?.profile === botCfg.profile;

	if (!isConfiguredChannel && !(cmdName === "view" && isTrackedBotThread)) {
		await replyEphemeral(
			`This command is only enabled in configured channels for **${botCfg.profile}**.`,
		);
		return { action: "ignored", reason: "untracked_channel" };
	}
	if (!isAuthorized) {
		await replyEphemeral(
			`You are not authorized to use **${botCfg.profile}** commands here.`,
		);
		return { action: "ignored", reason: "unauthorized" };
	}

	if (cmdName === "view") {
		if (!deps.artifacts) {
			await replyEphemeral(
				"HTML web viewer is not configured (`artifacts.publicBaseUrl` missing in `bots-discord.json`).",
			);
			return {
				action: "replied",
				threadId: channelId,
				createdThread: false,
				chunks: 1,
				failed: false,
			};
		}
		if (!isTrackedBotThread || !trackedThread?.sessionId) {
			await replyEphemeral(
				"Run `/view` inside an active conversation thread to generate its web view.",
			);
			return {
				action: "replied",
				threadId: channelId,
				createdThread: false,
				chunks: 1,
				failed: false,
			};
		}
		const appId = interaction.application_id
			? String(interaction.application_id)
			: "";
		if (appId) {
			await deps.api.respondInteraction(interactionId, interactionToken, {
				type: 5, // DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE
				data: { flags: EPHEMERAL_FLAG },
			});
		}
		const sendViewReply = async (text: string) => {
			if (appId) {
				await deps.api.editInteractionResponse(appId, interactionToken, {
					content: text.slice(0, MAX_DISCORD_MESSAGE_CHARS),
					allowed_mentions: { parse: [] },
				});
			} else {
				await replyEphemeral(text);
			}
		};
		let sessionPath = trackedThread.sessionId;
		let title = `${botCfg.profile} — conversación`;
		if (!sessionPath.endsWith(".jsonl")) {
			const findFn = deps.findSessionFn ?? findProfileSession;
			const found = await findFn(deps.profile, sessionPath);
			if (found.match) {
				sessionPath = found.match.path;
				title = found.match.title;
			}
		}
		const { messages } = await readSessionBackfill(sessionPath, 0);
		if (messages.length === 0) {
			await sendViewReply("No messages found for this session yet.");
			return {
				action: "replied",
				threadId: channelId,
				createdThread: false,
				chunks: 1,
				failed: false,
			};
		}
		const firstUser = messages.find((m) => m.role === "user");
		if (firstUser && title === `${botCfg.profile} — conversación`) {
			title = threadTitleFromMessage(firstUser.text, title);
		}
		try {
			const published = await publishHtmlArtifactAsync(deps.artifacts, {
				title,
				profile: botCfg.profile,
				turns: messages,
				workspaceDir: deps.profile.workspace,
			});
			await sendViewReply(
				`📄 [Abrir versión web completa](${published.url}) (${messages.length} mensajes)`,
			);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			stderr.write(
				`pi-bots artifacts: /view failed for ${botCfg.profile}: ${msg}\n`,
			);
			await sendViewReply(`⚠️ No se pudo publicar la vista web: ${msg}`);
			return {
				action: "replied",
				threadId: channelId,
				createdThread: false,
				chunks: 1,
				failed: true,
			};
		}
		return {
			action: "replied",
			threadId: channelId,
			createdThread: false,
			chunks: 1,
			failed: false,
		};
	}

	if (cmdName === "sessions") {
		const listFn = deps.listSessionsFn ?? listProfileSessions;
		const sessions = await listFn(deps.profile, 10);
		await replyEphemeral(formatSessionsList(botCfg.profile, sessions));
		return {
			action: "replied",
			threadId: channelId,
			createdThread: false,
			chunks: 1,
			failed: false,
		};
	}

	if (cmdName === "session") {
		const idOpt = interaction.data?.options?.find((o) => o.name === "id");
		const query = String(idOpt?.value ?? "").trim();
		if (!query) {
			await replyEphemeral(
				"Please provide a session ID (run `/sessions` to see available IDs).",
			);
			return {
				action: "replied",
				threadId: channelId,
				createdThread: false,
				chunks: 1,
				failed: false,
			};
		}

		const findFn = deps.findSessionFn ?? findProfileSession;
		const found = await findFn(deps.profile, query);
		if (found.ambiguous && found.ambiguous.length > 0) {
			const list = found.ambiguous
				.slice(0, 5)
				.map((s) => `- \`${s.id}\` — ${s.title}`)
				.join("\n");
			await replyEphemeral(
				`Multiple sessions match \`${query}\`. Use a longer prefix:\n${list}`,
			);
			return {
				action: "replied",
				threadId: channelId,
				createdThread: false,
				chunks: 1,
				failed: false,
			};
		}
		if (!found.match) {
			await replyEphemeral(
				`No session matching \`${query}\` in **${botCfg.profile}**. Run \`/sessions\` to list available IDs.`,
			);
			return {
				action: "replied",
				threadId: channelId,
				createdThread: false,
				chunks: 1,
				failed: false,
			};
		}

		const match = found.match;
		const existingThreadId = await findExistingSessionThread(
			deps.api,
			deps.threads,
			deps.persistThreads,
			botCfg.profile,
			channelId,
			match,
		);
		if (existingThreadId) {
			await replyEphemeral(
				`Session \`${match.shortId}\` is already open in <#${existingThreadId}>.`,
			);
			return {
				action: "replied",
				threadId: existingThreadId,
				createdThread: false,
				sessionId: match.path,
				chunks: 1,
				failed: false,
			};
		}

		const now = deps.now ?? (() => new Date());
		let attachedThreadId: string;
		try {
			const created = await deps.api.createChannelThread(
				channelId,
				threadTitleFromMessage(match.title, `session ${match.shortId}`),
			);
			attachedThreadId = String(created.id);
			const ts = now().toISOString();
			deps.threads[attachedThreadId] = {
				profile: botCfg.profile,
				channelId,
				sessionId: match.path,
				createdAt: ts,
				lastActiveAt: ts,
			};
			deps.persistThreads(deps.threads);
		} catch (err) {
			stderr.write(
				`pi-bots discord [${botCfg.profile}]: failed to create thread for /session ${match.shortId}: ${err instanceof Error ? err.message : String(err)}\n`,
			);
			await replyEphemeral(
				`⚠️ Failed to create thread for session \`${match.shortId}\`.`,
			);
			return { action: "error", reason: "create_thread_failed" };
		}

		await replyEphemeral(
			`Opened thread <#${attachedThreadId}> for session \`${match.shortId}\`.`,
		);
		const queues = deps.queues ?? new Map<string, Promise<unknown>>();
		return serializeByKey(queues, attachedThreadId, async () => {
			await postSafe(
				deps.api,
				attachedThreadId,
				`Attached to session \`${match.shortId}\` — ${match.title}`,
				stderr,
			);
			const backfillChunks = await postSessionBackfill(
				deps.api,
				attachedThreadId,
				match.path,
				match.title,
				botCfg.profile,
				deps.profile.workspace,
				deps.artifacts,
				stderr,
			);
			return {
				action: "replied" as const,
				threadId: attachedThreadId,
				createdThread: true,
				sessionId: match.path,
				chunks: 1 + backfillChunks,
				failed: false,
			};
		});
	}

	return { action: "ignored", reason: "unknown_command" };
}

// ─── Gateway WebSocket lifecycle ─────────────────────────────────────────

function gatewayUrl(base: string): string {
	try {
		const u = new URL(base);
		u.searchParams.set("v", "10");
		u.searchParams.set("encoding", "json");
		return u.toString();
	} catch {
		const sep = base.includes("?") ? "&" : "?";
		return `${base}${sep}v=10&encoding=json`;
	}
}

interface GatewayConnectionState {
	sessionId: string | null;
	resumeUrl: string | null;
	seq: number | null;
	code?: number | null;
	error?: string;
}

interface GatewaySocketLike {
	send(data: string): void;
	close(code?: number): void;
	addEventListener(type: string, listener: (event: unknown) => void): void;
}

export interface GatewayReadyInfo {
	applicationId?: string;
	guildIds: string[];
}

export function runGatewayConnection(
	ws: GatewaySocketLike,
	ctx: {
		token: string;
		intents?: number;
		sessionId?: string | null;
		resumeUrl?: string | null;
		seq?: number | null;
		onReady?: (info: GatewayReadyInfo) => void;
		onMessage?: (msg: DiscordMessageEvent) => unknown;
		onInteraction?: (interaction: DiscordInteractionEvent) => unknown;
		onError?: (err: unknown) => void;
	},
): Promise<GatewayConnectionState> {
	return new Promise((resolve) => {
		let seq = ctx.seq ?? null;
		let sessionId = ctx.sessionId ?? null;
		let resumeUrl = ctx.resumeUrl ?? null;
		let acked = true;
		let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
		let firstBeatTimer: ReturnType<typeof setTimeout> | null = null;
		let settled = false;

		const stopTimers = () => {
			if (heartbeatTimer) clearInterval(heartbeatTimer);
			if (firstBeatTimer) clearTimeout(firstBeatTimer);
			heartbeatTimer = null;
			firstBeatTimer = null;
		};

		const finish = (extra: Partial<GatewayConnectionState> = {}) => {
			if (settled) return;
			settled = true;
			stopTimers();
			resolve({ sessionId, resumeUrl, seq, ...extra });
		};

		const send = (op: number, d: unknown) => {
			try {
				ws.send(JSON.stringify({ op, d }));
			} catch {
				// Socket closing
			}
		};

		const heartbeat = () => {
			if (!acked) {
				try {
					ws.close(4000);
				} catch {
					// Already closed
				}
				return;
			}
			acked = false;
			send(1, seq);
		};

		ws.addEventListener("message", (event) => {
			let packet: {
				op?: number;
				d?: unknown;
				s?: number | null;
				t?: string | null;
			};
			try {
				const rawData = (event as { data?: unknown }).data;
				const text =
					typeof rawData === "string"
						? rawData
						: Buffer.from(rawData as Uint8Array).toString("utf8");
				packet = JSON.parse(text);
			} catch {
				return;
			}

			const { op, d, s, t } = packet;
			if (typeof s === "number") seq = s;

			if (op === 10) {
				const interval =
					Number((d as { heartbeat_interval?: unknown })?.heartbeat_interval) ||
					41_250;
				firstBeatTimer = setTimeout(() => {
					heartbeat();
					heartbeatTimer = setInterval(heartbeat, interval);
					if (typeof heartbeatTimer.unref === "function")
						heartbeatTimer.unref();
				}, Math.random() * interval);
				if (typeof firstBeatTimer.unref === "function") firstBeatTimer.unref();

				if (sessionId) {
					send(6, { token: ctx.token, session_id: sessionId, seq });
				} else {
					send(2, {
						token: ctx.token,
						intents: ctx.intents ?? DISCORD_INTENTS,
						properties: {
							os: process.platform,
							browser: "pi-bots",
							device: "pi-bots",
						},
					});
				}
				return;
			}
			if (op === 11) {
				acked = true;
				return;
			}
			if (op === 1) {
				heartbeat();
				return;
			}
			if (op === 7) {
				finish();
				try {
					ws.close(4000);
				} catch {
					// Ignore
				}
				return;
			}
			if (op === 9) {
				if (!d) {
					sessionId = null;
					resumeUrl = null;
					seq = null;
				}
				finish();
				try {
					ws.close(4000);
				} catch {
					// Ignore
				}
				return;
			}
			if (op === 0) {
				if (t === "READY" && d && typeof d === "object") {
					const ready = d as {
						session_id?: string;
						resume_gateway_url?: string;
						application?: { id?: string };
						guilds?: Array<{ id?: string }>;
					};
					sessionId = ready.session_id ?? sessionId;
					resumeUrl = ready.resume_gateway_url ?? resumeUrl;
					const guildIds = Array.isArray(ready.guilds)
						? ready.guilds
								.map((g) => (g?.id ? String(g.id) : ""))
								.filter(Boolean)
						: [];
					ctx.onReady?.({
						applicationId: ready.application?.id
							? String(ready.application.id)
							: undefined,
						guildIds,
					});
				} else if (t === "MESSAGE_CREATE" && d && typeof d === "object") {
					Promise.resolve()
						.then(() => ctx.onMessage?.(d as DiscordMessageEvent))
						.catch((err) => ctx.onError?.(err));
				} else if (t === "INTERACTION_CREATE" && d && typeof d === "object") {
					Promise.resolve()
						.then(() => ctx.onInteraction?.(d as DiscordInteractionEvent))
						.catch((err) => ctx.onError?.(err));
				}
			}
		});

		ws.addEventListener("close", (event) => {
			const code = (event as { code?: number })?.code ?? null;
			finish({ code });
		});
		ws.addEventListener("error", (event) => {
			const msg =
				(event as { message?: string })?.message || "gateway socket error";
			finish({ error: msg });
		});
	});
}

export interface RunBotGatewayOptions {
	token: string;
	profile: BotProfile;
	threads: DiscordThreadsMap;
	persistThreads: (threads: DiscordThreadsMap) => void;
	replyTimeoutMs: number;
	queues?: Map<string, Promise<unknown>>;
	signal?: AbortSignal;
	stderr?: Pick<NodeJS.WriteStream, "write">;
	fetchFn?: typeof globalThis.fetch;
	sleepFn?: (ms: number) => Promise<void>;
	WebSocketImpl?: new (url: string) => GatewaySocketLike;
	runBotFn?: HandleMessageDeps["runBotFn"];
	artifacts?: DiscordArtifactsConfig;
}

export async function runDiscordBotGateway(
	botCfg: DiscordBotEntry,
	opts: RunBotGatewayOptions,
): Promise<number> {
	const stderr = opts.stderr ?? process.stderr;
	const log = (msg: string) => {
		stderr.write(`pi-bots discord [${botCfg.profile}]: ${msg}\n`);
	};
	const WebSocketCtor =
		opts.WebSocketImpl ??
		(globalThis.WebSocket as unknown as new (
			url: string,
		) => GatewaySocketLike);
	if (typeof WebSocketCtor !== "function") {
		log("global WebSocket is unavailable (Node >= 22 required)");
		return 1;
	}

	const api = createDiscordApi({
		token: opts.token,
		fetchFn: opts.fetchFn,
		sleepFn: opts.sleepFn,
	});
	const sleep =
		opts.sleepFn ??
		((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const queues = opts.queues ?? new Map<string, Promise<unknown>>();
	const warnedUsers = new Set<string>();

	let sessionId: string | null = null;
	let resumeUrl: string | null = null;
	let seq: number | null = null;
	let attempt = 0;
	let stopped = false;
	let ws: GatewaySocketLike | null = null;

	const stop = () => {
		stopped = true;
		try {
			ws?.close(1000);
		} catch {
			// Ignore
		}
	};
	if (opts.signal) {
		if (opts.signal.aborted) stop();
		else opts.signal.addEventListener("abort", stop, { once: true });
	}

	try {
		while (!stopped) {
			let closing: GatewayConnectionState | null = null;
			try {
				const url =
					sessionId && resumeUrl
						? gatewayUrl(resumeUrl)
						: gatewayUrl((await api.getGatewayBot()).url);
				ws = new WebSocketCtor(url);
				if (opts.signal?.aborted) {
					try {
						ws.close(1000);
					} catch {
						// Ignore
					}
				}
				const sharedDeps: HandleMessageDeps = {
					api,
					profile: opts.profile,
					threads: opts.threads,
					persistThreads: opts.persistThreads,
					queues,
					runBotFn: opts.runBotFn,
					artifacts: opts.artifacts,
					timeoutMs: botCfg.replyTimeoutMs ?? opts.replyTimeoutMs,
					stderr,
					signal: opts.signal,
					warnedUsers,
				};
				closing = await runGatewayConnection(ws, {
					token: opts.token,
					intents: DISCORD_INTENTS,
					sessionId,
					resumeUrl,
					seq,
					onReady: (info) => {
						attempt = 0;
						log(
							`connected (channels: ${botCfg.channels.join(", ") || "none"})`,
						);
						if (info.applicationId) {
							const appId = info.applicationId;
							const targets = info.guildIds;
							const regPromise =
								targets.length > 0
									? Promise.all(
											targets.map((gid) =>
												api.registerGuildCommands(appId, gid, SLASH_COMMANDS),
											),
										).then(() =>
											log(
												`registered slash commands (/sessions, /session, /view) in ${targets.length} guild(s)`,
											),
										)
									: api
											.registerGlobalCommands(appId, SLASH_COMMANDS)
											.then(() =>
												log(
													"registered global slash commands (/sessions, /session, /view)",
												),
											);
							regPromise.catch((err) => {
								log(
									`failed to register slash commands: ${err instanceof Error ? err.message : String(err)}`,
								);
							});
						}
					},
					onMessage: (msg) => handleBotMessage(msg, botCfg, sharedDeps),
					onInteraction: (interaction) =>
						handleBotInteraction(interaction, botCfg, sharedDeps),
					onError: (err) => {
						log(
							`event handler error: ${err instanceof Error ? err.message : String(err)}`,
						);
					},
				});
				sessionId = closing.sessionId;
				resumeUrl = closing.resumeUrl;
				seq = closing.seq;
				if (closing.code && FATAL_GATEWAY_CLOSE_CODES.has(closing.code)) {
					log(
						`fatal gateway close code ${closing.code} (check bot token and MESSAGE_CONTENT intent in Discord Developer Portal)`,
					);
					return 1;
				}
				if (closing.error) log(`gateway: ${closing.error}`);
			} catch (err) {
				log(
					`gateway error: ${err instanceof Error ? err.message : String(err)}`,
				);
			} finally {
				ws = null;
			}
			if (stopped) break;
			attempt++;
			const wait = Math.min(60_000, 1000 * 2 ** Math.min(attempt - 1, 6));
			log(`reconnecting in ${Math.round(wait / 1000)}s`);
			await sleep(wait);
		}
	} finally {
		if (opts.signal) opts.signal.removeEventListener("abort", stop);
	}
	return 0;
}

export interface RunDaemonOptions {
	configPath?: string;
	threadsPath?: string;
	config?: DiscordDaemonConfig;
	signal?: AbortSignal;
	stderr?: Pick<NodeJS.WriteStream, "write">;
	env?: NodeJS.ProcessEnv;
}

export async function runDiscordDaemon(
	opts: RunDaemonOptions = {},
): Promise<number> {
	const stderr = opts.stderr ?? process.stderr;
	const config = opts.config ?? loadDiscordDaemonConfig(opts.configPath);
	const activeBots = config.bots.filter((b) => b.enabled !== false);
	if (activeBots.length === 0) {
		stderr.write("pi-bots discord: no enabled bots configured.\n");
		return 1;
	}

	const prepared: Array<{
		cfg: DiscordBotEntry;
		token: string;
		profile: BotProfile;
	}> = [];
	for (const botCfg of activeBots) {
		const token = resolveBotToken(botCfg.botToken, opts.env ?? process.env);
		if (!token) {
			stderr.write(
				`pi-bots discord [${botCfg.profile}]: botToken is empty; set botToken in bots-discord.json.\n`,
			);
			return 1;
		}
		if (botCfg.channels.length === 0) {
			stderr.write(
				`pi-bots discord [${botCfg.profile}]: no channels configured; add at least one channel ID.\n`,
			);
			return 1;
		}
		const profile = await loadProfileOrDefault(
			botCfg.profile,
			botCfg.workspace,
		);
		prepared.push({ cfg: botCfg, token, profile });
	}

	const threads = loadDiscordThreads(opts.threadsPath);
	const persistThreads = (next: DiscordThreadsMap) => {
		saveDiscordThreads(next, opts.threadsPath);
	};

	let artifactServer: { close: () => Promise<void> } | null = null;
	if (config.artifacts) {
		if (config.artifacts.syncCommand) {
			stderr.write(
				`pi-bots artifacts: publishing to ${config.artifacts.publicBaseUrl} via ${config.artifacts.syncCommand}\n`,
			);
		} else {
			artifactServer = await startArtifactServer(config.artifacts, stderr);
		}
	}

	try {
		const codes = await Promise.all(
			prepared.map(({ cfg, token, profile }) =>
				runDiscordBotGateway(cfg, {
					token,
					profile,
					threads,
					persistThreads,
					replyTimeoutMs: cfg.replyTimeoutMs ?? config.replyTimeoutMs,
					signal: opts.signal,
					stderr,
					artifacts: config.artifacts,
				}),
			),
		);
		return codes.every((c) => c === 0) ? 0 : 1;
	} finally {
		if (artifactServer) await artifactServer.close();
	}
}
