import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { promisify } from "node:util";
import type { BotProfile } from "./profiles.ts";

const execFileAsync = promisify(execFile);

export interface HerdrTabInfo {
	tabId: string;
	workspaceId: string;
	label: string;
	focused: boolean;
	agentStatus?: string;
	paneCount?: number;
}

export type OpenBotTabResult =
	| { action: "focused"; tabId: string }
	| { action: "opened"; tabId: string; paneId: string };

function herdrBin(): string {
	return process.env.HERDR_BIN_PATH || "herdr";
}

export function isHerdrAvailable(): boolean {
	return process.env.HERDR_ENV === "1";
}

export function tabLabelFor(botName: string): string {
	return `bot:${botName}`;
}

export function parseHerdrResponse(stdout: string): any {
	const trimmed = stdout.trim();
	if (!trimmed) return null;
	const parsed = JSON.parse(trimmed);
	if (
		parsed &&
		typeof parsed === "object" &&
		"error" in parsed &&
		parsed.error
	) {
		throw new Error(
			`${parsed.error.code ?? "herdr_error"}: ${parsed.error.message ?? JSON.stringify(parsed.error)}`,
		);
	}
	if (parsed && typeof parsed === "object" && "result" in parsed) {
		return parsed.result;
	}
	return parsed;
}

function herdrErrorMessage(error: unknown): string {
	const stderr =
		error &&
		typeof error === "object" &&
		"stderr" in error &&
		typeof (error as { stderr?: unknown }).stderr === "string"
			? (error as { stderr: string }).stderr.trim()
			: "";
	if (stderr) {
		try {
			const parsed = JSON.parse(stderr);
			if (parsed?.error?.message) {
				return `${parsed.error.code ?? "herdr_error"}: ${parsed.error.message}`;
			}
		} catch {
			// Fall through to raw stderr
		}
		return stderr;
	}
	return error instanceof Error ? error.message : String(error);
}

async function herdrJson(args: string[]): Promise<any> {
	let stdout: string;
	try {
		({ stdout } = await execFileAsync(herdrBin(), args, {
			encoding: "utf8",
		}));
	} catch (error) {
		throw new Error(
			`herdr ${args[0] ?? ""} ${args[1] ?? ""} failed: ${herdrErrorMessage(error)}`.trim(),
		);
	}
	return parseHerdrResponse(stdout);
}

export async function listBotTabs(): Promise<Map<string, HerdrTabInfo>> {
	const result = new Map<string, HerdrTabInfo>();
	if (!isHerdrAvailable()) return result;

	const args = ["tab", "list"];
	const workspace = process.env.HERDR_WORKSPACE_ID;
	if (workspace) args.push("--workspace", workspace);

	try {
		const data = await herdrJson(args);
		const tabs = Array.isArray(data?.tabs) ? data.tabs : [];
		for (const tab of tabs) {
			const label = typeof tab?.label === "string" ? tab.label : "";
			if (!label.startsWith("bot:")) continue;
			const botName = label.slice("bot:".length);
			if (!botName) continue;
			result.set(botName, {
				tabId: String(tab.tab_id),
				workspaceId: String(tab.workspace_id ?? ""),
				label,
				focused: Boolean(tab.focused),
				agentStatus:
					typeof tab.agent_status === "string" ? tab.agent_status : undefined,
				paneCount:
					typeof tab.pane_count === "number" ? tab.pane_count : undefined,
			});
		}
	} catch {
		// If Herdr is unreachable, return empty map so listing bots still works.
	}
	return result;
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

export async function openOrFocusBotTab(
	bot: BotProfile,
	options?: { forceNew?: boolean },
): Promise<OpenBotTabResult> {
	if (!isHerdrAvailable()) {
		throw new Error(
			`Herdr is not active (HERDR_ENV!=1). Start manually with:\ncd ${shellQuote(bot.workspace)} && PI_CODING_AGENT_DIR=${shellQuote(bot.dir)} pi -c`,
		);
	}

	const label = tabLabelFor(bot.name);
	if (!options?.forceNew) {
		const openTabs = await listBotTabs();
		const existing = openTabs.get(bot.name);
		if (existing) {
			await herdrJson(["tab", "focus", existing.tabId]);
			return { action: "focused", tabId: existing.tabId };
		}
	}

	if (!existsSync(bot.workspace)) {
		await mkdir(bot.workspace, { recursive: true });
	}

	const createArgs = ["tab", "create"];
	const workspace = process.env.HERDR_WORKSPACE_ID;
	if (workspace) createArgs.push("--workspace", workspace);
	createArgs.push(
		"--cwd",
		bot.workspace,
		"--label",
		label,
		"--env",
		`PI_CODING_AGENT_DIR=${bot.dir}`,
		"--focus",
	);

	const created = await herdrJson(createArgs);
	const paneId = created?.root_pane?.pane_id;
	const tabId = created?.tab?.tab_id ?? created?.tab_id ?? "";
	if (typeof paneId !== "string" || !paneId) {
		throw new Error(
			`Herdr created tab for "${bot.name}" but did not return a root pane id.`,
		);
	}

	// Best-effort sidebar label
	try {
		await herdrJson(["pane", "rename", paneId, label]);
	} catch {
		// Cosmetic only
	}

	// Give the newly spawned shell a moment before sending the launch command
	await sleep(150);

	const launchCmd = `exec env PI_CODING_AGENT_DIR=${shellQuote(bot.dir)} pi -c`;
	await herdrJson(["pane", "run", paneId, launchCmd]);

	return { action: "opened", tabId: String(tabId), paneId };
}
