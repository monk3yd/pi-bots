import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const DEFAULT_REPLY_TIMEOUT_MS = 300_000;
export const MAX_DISCORD_MESSAGE_CHARS = 1950;

export interface DiscordBotEntry {
	profile: string;
	botToken: string;
	channels: string[];
	allowedUserIds?: string[];
	workspace?: string;
	enabled?: boolean;
	replyTimeoutMs?: number;
}

export interface DiscordArtifactsConfig {
	bind?: string;
	port?: number;
	publicBaseUrl: string;
	dir: string;
	syncCommand?: string;
}

export interface DiscordDaemonConfig {
	replyTimeoutMs: number;
	bots: DiscordBotEntry[];
	artifacts?: DiscordArtifactsConfig;
}

export interface DiscordThreadEntry {
	profile: string;
	channelId: string;
	sessionId?: string;
	createdAt: string;
	lastActiveAt: string;
}

export type DiscordThreadsMap = Record<string, DiscordThreadEntry>;

function expandHome(p: string): string {
	if (p === "~") return homedir();
	if (p.startsWith("~/")) return join(homedir(), p.slice(2));
	return p;
}

function defaultAgentDir(): string {
	const env = process.env.PI_CODING_AGENT_DIR?.trim();
	return env
		? resolve(expandHome(env))
		: resolve(join(homedir(), ".pi", "agent"));
}

export function discordConfigPath(override?: string): string {
	const raw = (override ?? process.env.PI_BOTS_DISCORD_CONFIG)?.trim();
	if (raw) return resolve(expandHome(raw));
	return join(defaultAgentDir(), "bots-discord.json");
}

export function discordThreadsPath(override?: string): string {
	const raw = (override ?? process.env.PI_BOTS_DISCORD_THREADS)?.trim();
	if (raw) return resolve(expandHome(raw));
	return join(defaultAgentDir(), "bots-discord-threads.json");
}

export function resolveBotToken(
	raw: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const trimmed = typeof raw === "string" ? raw.trim() : "";
	if (!trimmed) return "";
	if (trimmed.startsWith("env:")) {
		const varName = trimmed.slice(4).trim();
		return varName ? String(env[varName] ?? "").trim() : "";
	}
	return trimmed;
}

export function loadDiscordDaemonConfig(
	configPath?: string,
): DiscordDaemonConfig {
	const path = discordConfigPath(configPath);
	if (!existsSync(path)) {
		throw new Error(
			`Discord bots config not found at ${path}. Create it with at least one entry in "bots".`,
		);
	}
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch (err) {
		throw new Error(
			`Invalid JSON in ${path}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error(`Invalid config in ${path}: expected a JSON object.`);
	}
	const obj = raw as Record<string, unknown>;
	const replyTimeoutMs =
		typeof obj.replyTimeoutMs === "number" &&
		Number.isFinite(obj.replyTimeoutMs) &&
		obj.replyTimeoutMs >= 5_000
			? Math.floor(obj.replyTimeoutMs)
			: DEFAULT_REPLY_TIMEOUT_MS;

	if (!Array.isArray(obj.bots)) {
		throw new Error(`Invalid config in ${path}: "bots" must be an array.`);
	}

	const bots: DiscordBotEntry[] = [];
	for (let i = 0; i < obj.bots.length; i++) {
		const item = obj.bots[i];
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			throw new Error(
				`Invalid config in ${path}: bots[${i}] must be an object.`,
			);
		}
		const rec = item as Record<string, unknown>;
		const profile = typeof rec.profile === "string" ? rec.profile.trim() : "";
		if (!profile) {
			throw new Error(
				`Invalid config in ${path}: bots[${i}].profile is required.`,
			);
		}
		const botToken =
			typeof rec.botToken === "string" ? rec.botToken.trim() : "";
		const channels = Array.isArray(rec.channels)
			? rec.channels.map((c) => String(c).trim()).filter(Boolean)
			: [];
		const allowedUserIds = Array.isArray(rec.allowedUserIds)
			? rec.allowedUserIds.map((u) => String(u).trim()).filter(Boolean)
			: undefined;
		const workspace =
			typeof rec.workspace === "string" && rec.workspace.trim()
				? rec.workspace.trim()
				: undefined;
		const enabled = rec.enabled !== false;
		const botTimeout =
			typeof rec.replyTimeoutMs === "number" &&
			Number.isFinite(rec.replyTimeoutMs) &&
			rec.replyTimeoutMs >= 5_000
				? Math.floor(rec.replyTimeoutMs)
				: undefined;

		bots.push({
			profile,
			botToken,
			channels,
			...(allowedUserIds && allowedUserIds.length > 0
				? { allowedUserIds }
				: {}),
			...(workspace ? { workspace } : {}),
			enabled,
			...(botTimeout !== undefined ? { replyTimeoutMs: botTimeout } : {}),
		});
	}

	let artifacts: DiscordArtifactsConfig | undefined;
	const rawArt = (raw as Record<string, unknown>).artifacts;
	if (rawArt && typeof rawArt === "object") {
		const art = rawArt as Record<string, unknown>;
		const publicBaseUrl =
			typeof art.publicBaseUrl === "string" ? art.publicBaseUrl.trim() : "";
		if (publicBaseUrl) {
			const syncCommand =
				typeof art.syncCommand === "string" && art.syncCommand.trim()
					? resolve(expandHome(art.syncCommand.trim()))
					: undefined;
			const bind =
				typeof art.bind === "string" && art.bind.trim()
					? art.bind.trim()
					: syncCommand
						? undefined
						: "127.0.0.1";
			const port =
				typeof art.port === "number" &&
				Number.isInteger(art.port) &&
				art.port > 0 &&
				art.port <= 65535
					? art.port
					: syncCommand
						? undefined
						: 8788;
			const dir =
				typeof art.dir === "string" && art.dir.trim()
					? resolve(expandHome(art.dir.trim()))
					: resolve(join(homedir(), ".local", "share", "pi-bots", "artifacts"));
			artifacts = {
				publicBaseUrl,
				dir,
				...(bind ? { bind } : {}),
				...(port !== undefined ? { port } : {}),
				...(syncCommand ? { syncCommand } : {}),
			};
		}
	}

	return {
		replyTimeoutMs,
		bots,
		...(artifacts ? { artifacts } : {}),
	};
}

export function loadDiscordThreads(threadsPath?: string): DiscordThreadsMap {
	const path = discordThreadsPath(threadsPath);
	if (!existsSync(path)) return {};
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return {};
		}
		return parsed as DiscordThreadsMap;
	} catch {
		return {};
	}
}

export function saveDiscordThreads(
	threads: DiscordThreadsMap,
	threadsPath?: string,
): void {
	const path = discordThreadsPath(threadsPath);
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
	writeFileSync(tmp, `${JSON.stringify(threads, null, 2)}\n`, {
		encoding: "utf8",
		mode: 0o600,
	});
	try {
		chmodSync(tmp, 0o600);
	} catch {
		// Best effort on non-POSIX filesystems
	}
	renameSync(tmp, path);
}

export function threadTitleFromMessage(
	content: string,
	fallback = "Conversation",
): string {
	const singleLine = content.replace(/\s+/g, " ").trim();
	if (!singleLine) return fallback;
	if (singleLine.length <= 90) return singleLine;
	return `${singleLine.slice(0, 87).trimEnd()}...`;
}

export interface ExtractedDiscordImage {
	alt: string;
	source: string;
	kind: "url" | "file";
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)(?:\?[^)\s]*)?$/i;
const MARKDOWN_IMAGE_RE =
	/!\[([^\]]*)\]\((?:<([^>]+)>|([^\s)]+))(?:\s+(?:"[^"]*"|'[^']*'))?\)/g;

/**
 * Extract Markdown image references (`![alt](url)` or `![alt](local/path.jpg)`)
 * outside fenced code blocks so Discord can render them as native embeds or
 * file attachments without leaving raw `![...](...)` syntax in the text.
 */
export function extractMarkdownImages(text: string): {
	text: string;
	images: ExtractedDiscordImage[];
} {
	const lines = text.split("\n");
	const out: string[] = [];
	const images: ExtractedDiscordImage[] = [];
	const seen = new Set<string>();
	let inFence = false;

	for (const line of lines) {
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			out.push(line);
			continue;
		}
		if (inFence || !line.includes("![")) {
			out.push(line);
			continue;
		}

		let removedAny = false;
		const cleaned = line.replace(
			MARKDOWN_IMAGE_RE,
			(full, altRaw: string, angleSrc?: string, plainSrc?: string) => {
				const source = (angleSrc ?? plainSrc ?? "").trim();
				if (!source) return full;
				const isUrl = /^https?:\/\//i.test(source);
				const isLocalImg = !isUrl && IMAGE_EXT_RE.test(source);
				if (!isUrl && !isLocalImg) return full;
				removedAny = true;
				if (!seen.has(source)) {
					seen.add(source);
					images.push({
						alt: altRaw.trim(),
						source,
						kind: isUrl ? "url" : "file",
					});
				}
				return "";
			},
		);

		if (removedAny && cleaned.trim() === "") {
			continue;
		}
		out.push(cleaned);
	}

	return { text: out.join("\n").trim(), images };
}

const TABLE_SEPARATOR_RE = /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;

function splitTableRow(line: string): string[] {
	let trimmed = line.trim();
	if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
	if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) {
		trimmed = trimmed.slice(0, -1);
	}
	const cells: string[] = [];
	let current = "";
	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i];
		if (ch === "\\" && trimmed[i + 1] === "|") {
			current += "|";
			i++;
			continue;
		}
		if (ch === "|") {
			cells.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	cells.push(current.trim());
	return cells;
}

function stripOuterBold(text: string): string {
	const trimmed = text.trim();
	if (
		trimmed.length > 4 &&
		trimmed.startsWith("**") &&
		trimmed.endsWith("**") &&
		!trimmed.slice(2, -2).includes("**")
	) {
		return trimmed.slice(2, -2).trim();
	}
	return trimmed;
}

function renderTableAsCards(headers: string[], rows: string[][]): string[] {
	const cleanHeaders = headers.map((h) => stripOuterBold(h));
	const out: string[] = [];

	if (cleanHeaders.length === 2) {
		for (const row of rows) {
			const k = stripOuterBold(row[0] ?? "");
			const v = (row[1] ?? "").trim();
			if (!k && !v) continue;
			out.push(k ? `• **${k}:** ${v}` : `• ${v}`);
		}
		return out;
	}

	for (let r = 0; r < rows.length; r++) {
		const row = rows[r] ?? [];
		const title = stripOuterBold(row[0] ?? "");
		const cardLines: string[] = [];
		if (title) cardLines.push(`**${title}**`);
		for (let c = 1; c < Math.max(cleanHeaders.length, row.length); c++) {
			const val = (row[c] ?? "").trim();
			if (!val) continue;
			const label = cleanHeaders[c] ?? `Col ${c + 1}`;
			cardLines.push(`• **${label}:** ${val}`);
		}
		if (cardLines.length > 0) {
			if (out.length > 0) out.push("");
			out.push(...cardLines);
		}
	}
	return out;
}

/**
 * Convert GFM Markdown pipe tables into Discord-friendly compact cards while
 * preserving fenced code blocks, links, and surrounding Markdown verbatim.
 */
export function formatMarkdownForDiscord(text: string): string {
	const lines = text.split("\n");
	const out: string[] = [];
	let inFence = false;
	let i = 0;

	while (i < lines.length) {
		const line = lines[i] ?? "";
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			out.push(line);
			i++;
			continue;
		}
		if (inFence) {
			out.push(line);
			i++;
			continue;
		}

		const next = lines[i + 1];
		if (
			line.includes("|") &&
			next !== undefined &&
			TABLE_SEPARATOR_RE.test(next)
		) {
			const headers = splitTableRow(line);
			if (headers.length >= 2) {
				const rows: string[][] = [];
				let j = i + 2;
				while (j < lines.length) {
					const rowLine = lines[j] ?? "";
					if (
						!rowLine.trim() ||
						!rowLine.includes("|") ||
						/^\s*```/.test(rowLine)
					) {
						break;
					}
					rows.push(splitTableRow(rowLine));
					j++;
				}
				if (rows.length > 0) {
					out.push(...renderTableAsCards(headers, rows));
					i = j;
					continue;
				}
			}
		}

		out.push(line);
		i++;
	}

	return out.join("\n");
}

export function chunkMessage(
	text: string,
	maxChars = MAX_DISCORD_MESSAGE_CHARS,
): string[] {
	const trimmed = text.trim();
	if (!trimmed) return [];
	if (trimmed.length <= maxChars) return [trimmed];

	const chunks: string[] = [];
	let remaining = trimmed;
	while (remaining.length > maxChars) {
		const slice = remaining.slice(0, maxChars);
		let splitAt = slice.lastIndexOf("\n\n");
		if (splitAt < Math.floor(maxChars * 0.4)) {
			splitAt = slice.lastIndexOf("\n");
		}
		if (splitAt < Math.floor(maxChars * 0.4)) {
			splitAt = slice.lastIndexOf(" ");
		}
		if (splitAt <= 0) {
			splitAt = maxChars;
		}
		const piece = remaining.slice(0, splitAt).trim();
		if (piece) chunks.push(piece);
		remaining = remaining.slice(splitAt).trimStart();
	}
	if (remaining) chunks.push(remaining);
	return chunks;
}
