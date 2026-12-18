import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import type { BotProfile, InlineImageBlock } from "./profiles.ts";

export const MAX_BOT_RUN_DEPTH = 3;
const OUTPUT_LIMIT = 50_000;
const KILL_GRACE_MS = 5_000;

export interface BotRunOptions {
	session?: string;
	signal?: AbortSignal;
	piBin?: string;
	killGraceMs?: number;
	onProgress?: (partialText: string) => void;
}

export interface BotRunResult {
	bot: string;
	text: string;
	sessionId?: string;
	exitCode: number;
	aborted: boolean;
	durationMs: number;
	error?: string;
	stderr?: string;
	images?: InlineImageBlock[];
}

export function protectPromptArg(task: string): string {
	return task.startsWith("-") || task.startsWith("@") ? ` ${task}` : task;
}

export function buildPiRunArgs(task: string, session?: string): string[] {
	const args = ["--mode", "json"];
	const trimmedSession = session?.trim();
	if (trimmedSession === "last") {
		args.push("-c");
	} else if (trimmedSession) {
		args.push("--session", trimmedSession);
	}
	args.push("-p", "--", protectPromptArg(task));
	return args;
}

export function extractAssistantText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const msg = message as { role?: unknown; content?: unknown };
	if (msg.role !== "assistant") return "";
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
	return parts.join("");
}

export function parseJsonlLine(line: string): Record<string, unknown> | null {
	const cleaned = line.endsWith("\r") ? line.slice(0, -1) : line;
	if (!cleaned.trim()) return null;
	try {
		const parsed = JSON.parse(cleaned);
		return parsed && typeof parsed === "object"
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function buildChildEnv(bot: BotProfile, nextDepth: number): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	// Strip parent session/model markers so the child resolves its own profile defaults.
	delete env.PI_SESSION_ID;
	delete env.PI_SESSION_FILE;
	delete env.PI_PROVIDER;
	delete env.PI_MODEL;
	delete env.PI_REASONING_LEVEL;
	env.PI_CODING_AGENT_DIR = bot.dir;
	env.PI_BOT_DEPTH = String(nextDepth);
	return env;
}

function truncateOutput(text: string): string {
	if (text.length <= OUTPUT_LIMIT) return text;
	return `${text.slice(0, OUTPUT_LIMIT)}\n\n[output truncated at ${OUTPUT_LIMIT} characters]`;
}

export async function runBot(
	bot: BotProfile,
	task: string,
	options: BotRunOptions = {},
): Promise<BotRunResult> {
	const trimmedTask = task.trim();
	if (!trimmedTask) {
		throw new Error("bot_run requires a non-empty task.");
	}

	if (options.signal?.aborted) {
		throw new Error(`Bot "${bot.name}" run aborted before start.`);
	}

	const currentDepth =
		Number.parseInt(process.env.PI_BOT_DEPTH || "0", 10) || 0;
	if (currentDepth >= MAX_BOT_RUN_DEPTH) {
		throw new Error(
			`Maximum bot_run nesting depth (${MAX_BOT_RUN_DEPTH}) reached; refusing to invoke "${bot.name}".`,
		);
	}

	if (!existsSync(bot.workspace)) {
		await mkdir(bot.workspace, { recursive: true });
	}

	const startTime = Date.now();
	const piBin = options.piBin || process.env.PI_BIN || "pi";
	const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
	const args = buildPiRunArgs(trimmedTask, options.session);
	const env = buildChildEnv(bot, currentDepth + 1);
	const useProcessGroup = process.platform !== "win32";

	return new Promise<BotRunResult>((resolvePromise, rejectPromise) => {
		const child = spawn(piBin, args, {
			cwd: bot.workspace,
			env,
			detached: useProcessGroup,
			stdio: ["ignore", "pipe", "pipe"],
		});

		const decoder = new StringDecoder("utf8");
		let stdoutBuffer = "";
		let stderrText = "";
		let sessionId: string | undefined;
		let streamingText = "";
		let finalText = "";
		let lastError: string | undefined;
		const collectedImages: InlineImageBlock[] = [];
		let aborted = false;
		let exited = false;
		let closed = false;
		let termSent = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;

		const handleRecord = (rec: Record<string, unknown>) => {
			const type = rec.type;
			if (type === "session" && typeof rec.id === "string") {
				sessionId = rec.id;
				return;
			}
			if (type === "message_update") {
				const evt = rec.assistantMessageEvent as
					| { type?: unknown; delta?: unknown }
					| undefined;
				if (evt?.type === "text_delta" && typeof evt.delta === "string") {
					streamingText += evt.delta;
					options.onProgress?.(streamingText);
				}
				return;
			}
			if (type === "message_end") {
				const msg = rec.message as
					| {
							role?: unknown;
							content?: unknown;
							stopReason?: unknown;
							errorMessage?: unknown;
					  }
					| undefined;
				if (msg?.role === "toolResult" && Array.isArray(msg.content)) {
					for (const block of msg.content) {
						if (
							collectedImages.length < 10 &&
							block &&
							typeof block === "object" &&
							(block as { type?: unknown }).type === "image" &&
							typeof (block as { data?: unknown }).data === "string" &&
							typeof (block as { mimeType?: unknown }).mimeType === "string"
						) {
							collectedImages.push({
								data: (block as { data: string }).data,
								mimeType: (block as { mimeType: string }).mimeType,
							});
						}
					}
					return;
				}
				const text = extractAssistantText(rec.message);
				if (text) {
					finalText = text;
					streamingText = text;
					options.onProgress?.(finalText);
				}
				if (msg?.stopReason === "error") {
					lastError =
						typeof msg.errorMessage === "string" && msg.errorMessage.trim()
							? msg.errorMessage
							: "assistant ended with stopReason=error";
				}
				return;
			}
			if (type === "agent_settled" && rec.aborted === true) {
				aborted = true;
			}
		};

		const drainBuffer = (flush: boolean) => {
			let idx = stdoutBuffer.indexOf("\n");
			while (idx !== -1) {
				const line = stdoutBuffer.slice(0, idx);
				stdoutBuffer = stdoutBuffer.slice(idx + 1);
				const rec = parseJsonlLine(line);
				if (rec) handleRecord(rec);
				idx = stdoutBuffer.indexOf("\n");
			}
			if (flush && stdoutBuffer.trim()) {
				const rec = parseJsonlLine(stdoutBuffer);
				if (rec) handleRecord(rec);
				stdoutBuffer = "";
			}
		};

		child.stdout.on("data", (chunk: Buffer) => {
			stdoutBuffer += decoder.write(chunk);
			drainBuffer(false);
		});

		child.stderr.on("data", (chunk: Buffer) => {
			if (stderrText.length < 16_000) {
				stderrText += chunk.toString("utf8");
			}
		});

		const signalChild = (sig: NodeJS.Signals) => {
			if (closed) return;
			if (useProcessGroup && typeof child.pid === "number") {
				try {
					process.kill(-child.pid, sig);
					return;
				} catch {
					// Fallback to direct child signal if process group already gone.
				}
			}
			if (!exited) {
				try {
					child.kill(sig);
				} catch {
					// Process already exited.
				}
			}
		};

		const onAbort = () => {
			aborted = true;
			if (closed || termSent) return;
			termSent = true;
			signalChild("SIGTERM");
			killTimer = setTimeout(() => {
				if (!closed) signalChild("SIGKILL");
			}, killGraceMs);
			killTimer.unref();
		};

		if (options.signal) {
			if (options.signal.aborted) {
				onAbort();
			} else {
				options.signal.addEventListener("abort", onAbort, { once: true });
			}
		}

		child.on("exit", () => {
			exited = true;
		});

		child.on("error", (err) => {
			exited = true;
			closed = true;
			if (killTimer) clearTimeout(killTimer);
			options.signal?.removeEventListener("abort", onAbort);
			rejectPromise(
				new Error(
					`Failed to spawn "${piBin}" for bot "${bot.name}": ${err.message}`,
				),
			);
		});

		child.on("close", (code) => {
			exited = true;
			closed = true;
			if (killTimer) clearTimeout(killTimer);
			options.signal?.removeEventListener("abort", onAbort);
			stdoutBuffer += decoder.end();
			drainBuffer(true);

			const durationMs = Date.now() - startTime;
			const exitCode = code ?? (aborted ? 130 : 1);
			const text = truncateOutput((finalText || streamingText).trim());

			if ((exitCode !== 0 && !aborted) || lastError) {
				const detail =
					lastError || stderrText.trim() || `exit code ${exitCode}`;
				const suffix = text ? ` Partial output:\n${text}` : "";
				rejectPromise(
					new Error(`Bot "${bot.name}" failed (${detail}).${suffix}`),
				);
				return;
			}

			resolvePromise({
				bot: bot.name,
				text: text || "(no text output)",
				sessionId,
				exitCode,
				aborted,
				durationMs,
				stderr: stderrText.trim() || undefined,
				images: collectedImages.length > 0 ? collectedImages : undefined,
			});
		});
	});
}
