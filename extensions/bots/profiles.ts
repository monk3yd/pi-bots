import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import {
	mkdir,
	open,
	readdir,
	readFile,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

function defaultAgentDir(): string {
	const env = process.env.PI_CODING_AGENT_DIR;
	return env && env.trim()
		? resolve(expandHome(env.trim()))
		: resolve(join(homedir(), ".pi", "agent"));
}

export const BOT_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;
export const RESERVED_SUBCOMMANDS = new Set(["list", "new", "edit", "help"]);

export interface BotProfile {
	name: string;
	dir: string;
	workspace: string;
	description: string;
	systemPrompt: string;
	provider?: string;
	model?: string;
	thinkingLevel?: string;
}

export interface CreateBotInput {
	name: string;
	description: string;
	prompt: string;
	provider?: string;
	model?: string;
	thinkingLevel?: string;
	workspace?: string;
}

function expandHome(p: string): string {
	if (p === "~") return homedir();
	if (p.startsWith("~/")) return join(homedir(), p.slice(2));
	return p;
}

export function botsRoot(): string {
	const override = process.env.PI_BOTS_DIR;
	if (override && override.trim()) return resolve(expandHome(override.trim()));
	return resolve(join(homedir(), ".pi", "profiles"));
}

export function validateBotName(name: string): void {
	if (!BOT_NAME_RE.test(name) || RESERVED_SUBCOMMANDS.has(name)) {
		throw new Error(
			`"${name}" is not a valid bot name: use lowercase letters, digits, "-" or "_", and avoid reserved subcommands (${[...RESERVED_SUBCOMMANDS].join(", ")}).`,
		);
	}
}

/**
 * Minimal YAML reader for profile.yaml (supports single-line values and `>` / `>-` / `|` folded/literal blocks).
 */
export function parseSimpleYaml(raw: string): Record<string, string> {
	const out: Record<string, string> = {};
	const lines = raw.replace(/\r\n/g, "\n").split("\n");
	let i = 0;
	while (i < lines.length) {
		const line = lines[i]!;
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) {
			i++;
			continue;
		}
		const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
		if (!match) {
			i++;
			continue;
		}
		const key = match[1]!;
		const rest = match[2]!.trim();
		if (rest === ">" || rest === ">-" || rest === "|" || rest === "|-") {
			const folded = rest.startsWith(">");
			const block: string[] = [];
			i++;
			while (
				i < lines.length &&
				(/^\s+/.test(lines[i]!) || lines[i]!.trim() === "")
			) {
				block.push(lines[i]!.trim());
				i++;
			}
			out[key] = (
				folded ? block.filter(Boolean).join(" ") : block.join("\n")
			).trim();
		} else {
			out[key] = rest.replace(/^["']|["']$/g, "").trim();
			i++;
		}
	}
	return out;
}

function serializeProfileYaml(description: string, workspace: string): string {
	return `description: ${JSON.stringify(description.trim())}\nworkspace: ${workspace}\n`;
}

export async function loadBot(name: string): Promise<BotProfile> {
	if (!BOT_NAME_RE.test(name)) {
		throw new Error(`"${name}" is not a valid bot name.`);
	}
	const dir = join(botsRoot(), name);
	const systemFile = join(dir, "SYSTEM.md");
	if (!existsSync(systemFile)) {
		throw new Error(
			`No bot named "${name}" at ${dir} (missing SYSTEM.md). Create it with /bot new ${name}.`,
		);
	}

	const systemPrompt = (await readFile(systemFile, "utf8")).trim();

	let description = "";
	let workspaceRel = "workspace";
	const profileFile = join(dir, "profile.yaml");
	if (existsSync(profileFile)) {
		const parsed = parseSimpleYaml(await readFile(profileFile, "utf8"));
		description = parsed.description ?? "";
		if (parsed.workspace) workspaceRel = parsed.workspace;
	}

	let provider: string | undefined;
	let model: string | undefined;
	let thinkingLevel: string | undefined;
	const settingsFile = join(dir, "settings.json");
	if (existsSync(settingsFile)) {
		try {
			const settings = JSON.parse(
				await readFile(settingsFile, "utf8"),
			) as Record<string, unknown>;
			if (typeof settings.defaultProvider === "string")
				provider = settings.defaultProvider;
			if (typeof settings.defaultModel === "string")
				model = settings.defaultModel;
			if (typeof settings.defaultThinkingLevel === "string")
				thinkingLevel = settings.defaultThinkingLevel;
		} catch {
			// Ignore malformed settings here; Pi will surface it when starting the profile.
		}
	}

	const workspace = resolve(dir, workspaceRel);
	return {
		name,
		dir,
		workspace,
		description,
		systemPrompt,
		provider,
		model,
		thinkingLevel,
	};
}

/**
 * Load a named profile under `~/.pi/profiles/<name>/`, or `"default"` pointing
 * at the primary Pi agent dir (`~/.pi/agent/`).
 */
export async function loadProfileOrDefault(
	name: string,
	workspaceOverride?: string,
): Promise<BotProfile> {
	if (name !== "default") {
		const profile = await loadBot(name);
		if (workspaceOverride?.trim()) {
			return {
				...profile,
				workspace: resolve(expandHome(workspaceOverride.trim())),
			};
		}
		return profile;
	}

	const dir = defaultAgentDir();
	let provider: string | undefined;
	let model: string | undefined;
	let thinkingLevel: string | undefined;
	const settingsFile = join(dir, "settings.json");
	if (existsSync(settingsFile)) {
		try {
			const settings = JSON.parse(
				await readFile(settingsFile, "utf8"),
			) as Record<string, unknown>;
			if (typeof settings.defaultProvider === "string")
				provider = settings.defaultProvider;
			if (typeof settings.defaultModel === "string")
				model = settings.defaultModel;
			if (typeof settings.defaultThinkingLevel === "string")
				thinkingLevel = settings.defaultThinkingLevel;
		} catch {
			// Ignore malformed settings here; Pi will surface it when starting.
		}
	}

	const workspace = workspaceOverride?.trim()
		? resolve(expandHome(workspaceOverride.trim()))
		: resolve(homedir());
	return {
		name: "default",
		dir,
		workspace,
		description: "Default Pi agent profile",
		systemPrompt: "",
		provider,
		model,
		thinkingLevel,
	};
}

export interface BotSummary {
	name: string;
	description: string;
}

export function listBotSummariesSync(): BotSummary[] {
	const root = botsRoot();
	if (!existsSync(root)) return [];
	let entries: Dirent[];
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch {
		return [];
	}

	const summaries: BotSummary[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || !BOT_NAME_RE.test(entry.name)) continue;
		const dir = join(root, entry.name);
		if (!existsSync(join(dir, "SYSTEM.md"))) continue;
		let description = "";
		const profileFile = join(dir, "profile.yaml");
		if (existsSync(profileFile)) {
			try {
				description =
					parseSimpleYaml(readFileSync(profileFile, "utf8")).description ?? "";
			} catch {
				// Non-fatal in autocomplete
			}
		}
		summaries.push({ name: entry.name, description });
	}
	return summaries.sort((a, b) => a.name.localeCompare(b.name));
}

export async function listBots(): Promise<{
	bots: BotProfile[];
	errors: string[];
}> {
	const root = botsRoot();
	const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
	const bots: BotProfile[] = [];
	const errors: string[] = [];

	const dirs = entries
		.filter((e) => e.isDirectory() && BOT_NAME_RE.test(e.name))
		.sort((a, b) => a.name.localeCompare(b.name));

	for (const entry of dirs) {
		if (!existsSync(join(root, entry.name, "SYSTEM.md"))) continue;
		try {
			bots.push(await loadBot(entry.name));
		} catch (err) {
			errors.push(
				`${entry.name}: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}
	return { bots, errors };
}

async function linkSharedAgentFile(
	filename: string,
	destDir: string,
): Promise<void> {
	const src = join(defaultAgentDir(), filename);
	const dest = join(destDir, filename);
	if (!existsSync(src) || existsSync(dest)) return;
	try {
		await symlink(src, dest);
	} catch {
		// Non-fatal if symlink cannot be created.
	}
}

export async function createBot(input: CreateBotInput): Promise<BotProfile> {
	const name = input.name.trim();
	validateBotName(name);
	const description = input.description.trim();
	const prompt = input.prompt.trim();
	if (!description) throw new Error("A bot needs a one-line description.");
	if (!prompt) throw new Error("A bot needs a system prompt.");

	const dir = join(botsRoot(), name);
	if (existsSync(join(dir, "SYSTEM.md"))) {
		throw new Error(`Bot "${name}" already exists at ${dir}.`);
	}

	const workspaceRel = input.workspace?.trim() || "workspace";
	await mkdir(join(dir, "skills"), { recursive: true });
	await mkdir(join(dir, "extensions"), { recursive: true });
	await mkdir(resolve(dir, workspaceRel), { recursive: true });

	await writeFile(
		join(dir, "profile.yaml"),
		serializeProfileYaml(description, workspaceRel),
		"utf8",
	);
	await writeFile(join(dir, "SYSTEM.md"), `${prompt}\n`, "utf8");

	const settings: Record<string, unknown> = {
		defaultThinkingLevel: input.thinkingLevel || "medium",
		defaultTools: ["read", "write", "edit", "bash", "+codemode"],
		theme: "dark",
		hideThinkingBlock: true,
		terminal: { showTerminalProgress: true },
	};
	if (input.provider) settings.defaultProvider = input.provider;
	if (input.model) settings.defaultModel = input.model;

	await writeFile(
		join(dir, "settings.json"),
		`${JSON.stringify(settings, null, 2)}\n`,
		"utf8",
	);
	await writeFile(
		join(dir, "mcp.json"),
		`${JSON.stringify({ mcpServers: {} }, null, 2)}\n`,
		"utf8",
	);

	await linkSharedAgentFile("auth.json", dir);
	await linkSharedAgentFile("models.json", dir);
	await linkSharedAgentFile("keybindings.json", dir);

	return loadBot(name);
}

export interface ProfileSessionSummary {
	id: string;
	shortId: string;
	path: string;
	timestamp: string;
	updatedAtMs: number;
	title: string;
}

const SESSION_PREVIEW_BYTES = 131_072;

function extractUserText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const msg = message as { role?: unknown; content?: unknown };
	if (msg.role !== "user") return "";
	if (typeof msg.content === "string") return msg.content;
	if (!Array.isArray(msg.content)) return "";
	const parts: string[] = [];
	for (const block of msg.content) {
		if (
			block &&
			typeof block === "object" &&
			(block as { type?: unknown }).type === "text" &&
			typeof (block as { text?: unknown }).text === "string"
		) {
			parts.push((block as { text: string }).text);
		}
	}
	return parts.join(" ");
}

async function readSessionSummary(
	filePath: string,
	updatedAtMs: number,
): Promise<ProfileSessionSummary | null> {
	let chunk = "";
	let handle: Awaited<ReturnType<typeof open>> | null = null;
	try {
		handle = await open(filePath, "r");
		const buf = Buffer.allocUnsafe(SESSION_PREVIEW_BYTES);
		const { bytesRead } = await handle.read(buf, 0, SESSION_PREVIEW_BYTES, 0);
		chunk = buf.subarray(0, bytesRead).toString("utf8");
	} catch {
		return null;
	} finally {
		if (handle) await handle.close().catch(() => {});
	}

	let id = "";
	let timestamp = "";
	let title = "";
	for (const line of chunk.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let rec: Record<string, unknown>;
		try {
			rec = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			// Truncated last line in the 128KB preview window.
			continue;
		}
		if (rec.type === "session" && typeof rec.id === "string") {
			id = rec.id;
			if (typeof rec.timestamp === "string") timestamp = rec.timestamp;
			continue;
		}
		if (!title && rec.type === "message") {
			const text = extractUserText(rec.message).replace(/\s+/g, " ").trim();
			if (text) {
				title = text.length <= 80 ? text : `${text.slice(0, 77).trimEnd()}...`;
			}
		}
		if (id && title) break;
	}

	if (!id) return null;
	return {
		id,
		shortId: id.slice(0, 8),
		path: filePath,
		timestamp: timestamp || new Date(updatedAtMs).toISOString(),
		updatedAtMs,
		title: title || "(untitled session)",
	};
}

export async function listProfileSessions(
	profile: BotProfile,
	limit = 10,
): Promise<ProfileSessionSummary[]> {
	const sessionsRoot = join(profile.dir, "sessions");
	if (!existsSync(sessionsRoot)) return [];

	const candidateFiles: Array<{ path: string; mtimeMs: number }> = [];
	const entries = await readdir(sessionsRoot, { withFileTypes: true }).catch(
		() => [],
	);
	for (const entry of entries) {
		const full = join(sessionsRoot, entry.name);
		if (entry.isFile() && entry.name.endsWith(".jsonl")) {
			const st = await stat(full).catch(() => null);
			if (st) candidateFiles.push({ path: full, mtimeMs: st.mtimeMs });
		} else if (entry.isDirectory()) {
			const subEntries = await readdir(full, { withFileTypes: true }).catch(
				() => [],
			);
			for (const sub of subEntries) {
				if (!sub.isFile() || !sub.name.endsWith(".jsonl")) continue;
				const subPath = join(full, sub.name);
				const st = await stat(subPath).catch(() => null);
				if (st) candidateFiles.push({ path: subPath, mtimeMs: st.mtimeMs });
			}
		}
	}

	candidateFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
	const out: ProfileSessionSummary[] = [];
	for (const item of candidateFiles) {
		const summary = await readSessionSummary(item.path, item.mtimeMs);
		if (summary) out.push(summary);
		if (limit > 0 && out.length >= limit) break;
	}
	return out;
}

export interface InlineImageBlock {
	data: string;
	mimeType: string;
	filename?: string;
}

export interface SessionTurn {
	role: "user" | "assistant";
	text: string;
	images?: InlineImageBlock[];
}

function extractToolResultImages(message: unknown): InlineImageBlock[] {
	if (!message || typeof message !== "object") return [];
	const msg = message as { role?: unknown; content?: unknown };
	if (msg.role !== "toolResult" || !Array.isArray(msg.content)) return [];
	const out: InlineImageBlock[] = [];
	for (const block of msg.content) {
		if (
			block &&
			typeof block === "object" &&
			(block as { type?: unknown }).type === "image" &&
			typeof (block as { data?: unknown }).data === "string" &&
			typeof (block as { mimeType?: unknown }).mimeType === "string"
		) {
			out.push({
				data: (block as { data: string }).data,
				mimeType: (block as { mimeType: string }).mimeType,
			});
		}
	}
	return out;
}

function extractMessageText(message: unknown): SessionTurn | null {
	if (!message || typeof message !== "object") return null;
	const msg = message as {
		role?: unknown;
		content?: unknown;
		stopReason?: unknown;
	};
	if (msg.role !== "user" && msg.role !== "assistant") return null;
	if (msg.role === "assistant" && msg.stopReason === "toolUse") return null;
	let text = "";
	if (typeof msg.content === "string") {
		text = msg.content;
	} else if (Array.isArray(msg.content)) {
		const parts: string[] = [];
		for (const block of msg.content) {
			if (
				block &&
				typeof block === "object" &&
				(block as { type?: unknown }).type === "text" &&
				typeof (block as { text?: unknown }).text === "string"
			) {
				parts.push((block as { text: string }).text);
			}
		}
		text = parts.join("");
	}
	const trimmed = text.trim();
	if (!trimmed) return null;
	return { role: msg.role, text: trimmed };
}

export async function readSessionBackfill(
	filePath: string,
	maxMessages = 6,
): Promise<{ total: number; messages: SessionTurn[] }> {
	let raw = "";
	try {
		raw = await readFile(filePath, "utf8");
	} catch {
		return { total: 0, messages: [] };
	}

	const all: SessionTurn[] = [];
	let pendingImages: InlineImageBlock[] = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let rec: Record<string, unknown>;
		try {
			rec = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (rec.type !== "message") continue;
		const imgs = extractToolResultImages(rec.message);
		if (imgs.length > 0) {
			for (const img of imgs) {
				if (pendingImages.length < 10) pendingImages.push(img);
			}
			continue;
		}
		const turn = extractMessageText(rec.message);
		if (!turn) continue;
		if (turn.role === "user") {
			pendingImages = [];
			all.push(turn);
		} else {
			if (pendingImages.length > 0) {
				turn.images = pendingImages;
				pendingImages = [];
			}
			all.push(turn);
		}
	}

	const slice =
		maxMessages > 0 && all.length > maxMessages
			? all.slice(all.length - maxMessages)
			: all;
	return { total: all.length, messages: slice };
}

export async function findProfileSession(
	profile: BotProfile,
	query: string,
): Promise<{
	match?: ProfileSessionSummary;
	ambiguous?: ProfileSessionSummary[];
}> {
	const q = query.trim().toLowerCase();
	if (!q) return {};
	const all = await listProfileSessions(profile, 0);
	const exact = all.find((s) => s.id.toLowerCase() === q);
	if (exact) return { match: exact };
	const prefixMatches = all.filter((s) => s.id.toLowerCase().startsWith(q));
	if (prefixMatches.length === 1) return { match: prefixMatches[0] };
	if (prefixMatches.length > 1) return { ambiguous: prefixMatches };
	return {};
}
