import type { BotProfile } from "./profiles.ts";
import { type BotRunOptions, type BotRunResult, runBot } from "./runner.ts";

export const MIN_ROUNDTABLE_BOTS = 2;
export const MAX_ROUNDTABLE_ROUNDS = 3;

export type BotRunnerFn = (
	bot: BotProfile,
	task: string,
	options?: BotRunOptions,
) => Promise<BotRunResult>;

export interface RoundtableTurn {
	bot: string;
	round: number;
	text: string;
	sessionId?: string;
	durationMs: number;
	error?: string;
}

export interface RoundtableResult {
	topic: string;
	participants: string[];
	rounds: RoundtableTurn[][];
	totalDurationMs: number;
}

export interface RoundtableOptions {
	rounds?: number;
	signal?: AbortSignal;
	runner?: BotRunnerFn;
	onProgress?: (status: string) => void;
}

export interface ParsedRoundtableArgs {
	botNames: string[];
	topic: string;
	rounds: number;
}

export interface RoundtableCompletionItem {
	value: string;
	label: string;
	description?: string;
}

export interface BotSummaryLike {
	name: string;
	description?: string;
}

export function getRoundtableCompletions(
	prefix: string,
	bots: BotSummaryLike[],
): RoundtableCompletionItem[] | null {
	const trimmedStart = prefix.trimStart();
	const knownBotNames = new Set(bots.map((b) => b.name));

	// Check for optional leading --rounds=N or --rounds N followed by space
	let flagPrefix = "";
	let rest = trimmedStart;
	const flagMatch = trimmedStart.match(/^(--rounds(?:=\d+|\s+\d+))\s+(.*)$/);
	if (flagMatch) {
		flagPrefix = `${flagMatch[1]!} `;
		rest = flagMatch[2]!;
	}

	const completeBotList = (botExpr: string): RoundtableCompletionItem[] => {
		const commaIdx = botExpr.lastIndexOf(",");
		if (commaIdx !== -1) {
			const before = botExpr.slice(0, commaIdx + 1);
			const chosen = new Set(
				before
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean),
			);
			const current = botExpr.slice(commaIdx + 1);
			return bots
				.filter((b) => !chosen.has(b.name) && b.name.startsWith(current))
				.map((b) => ({
					value: `${flagPrefix}${before}${b.name}`,
					label: `+ ${b.name}`,
					description: b.description || "Add bot to roundtable",
				}));
		}

		return bots
			.filter((b) => b.name.startsWith(botExpr))
			.map((b) => ({
				value: `${flagPrefix}${b.name}`,
				label: b.name,
				description: b.description || "Include bot in roundtable",
			}));
	};

	// Case 1: still typing the first argument after optional --rounds flag (no space in `rest`)
	if (!/\s/.test(rest)) {
		const botMatches = completeBotList(rest);
		if (flagPrefix) {
			return botMatches.length > 0 ? botMatches : null;
		}
		if (rest.includes(",")) {
			return botMatches.length > 0 ? botMatches : null;
		}
		const roundFlags: RoundtableCompletionItem[] = [1, 2, 3]
			.map((n) => ({
				value: `--rounds=${n}`,
				label: `--rounds=${n}`,
				description: `Run ${n} roundtable round${n > 1 ? "s" : ""}`,
			}))
			.filter((item) => item.value.startsWith(rest));
		const all = [...botMatches, ...roundFlags];
		return all.length > 0 ? all : null;
	}

	// Case 2: user tabbed a single bot name (which appended a trailing space) and still needs a 2nd bot.
	// E.g. "family " or "--rounds=2 family " -> offer remaining bots as "family,<bot2>" without deleting the space!
	const singleBotTrailing = rest.match(/^([^\s,]+)\s+([^\s]*)$/);
	if (singleBotTrailing && knownBotNames.has(singleBotTrailing[1]!)) {
		const firstBot = singleBotTrailing[1]!;
		const nextPartial = singleBotTrailing[2]!;
		const matches = bots
			.filter((b) => b.name !== firstBot && b.name.startsWith(nextPartial))
			.map((b) => ({
				value: `${flagPrefix}${firstBot},${b.name}`,
				label: `+ ${b.name}`,
				description: b.description || `Add ${b.name} to ${firstBot}`,
			}));
		return matches.length > 0 ? matches : null;
	}

	// Once 2+ bots are chosen and followed by a space, the user is typing the free-text topic.
	return null;
}

export function clampRounds(rounds?: number): number {
	if (!rounds || !Number.isFinite(rounds)) return 2;
	return Math.max(1, Math.min(MAX_ROUNDTABLE_ROUNDS, Math.trunc(rounds)));
}

export function parseRoundtableArgs(raw: string): ParsedRoundtableArgs | null {
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return null;

	let rounds = 2;
	const rest: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i]!;
		if (tok.startsWith("--rounds=")) {
			rounds = clampRounds(Number.parseInt(tok.slice("--rounds=".length), 10));
		} else if (tok === "--rounds" && tokens[i + 1]) {
			rounds = clampRounds(Number.parseInt(tokens[i + 1]!, 10));
			i++;
		} else {
			rest.push(tok);
		}
	}

	if (rest.length < 2) return null;
	const botNames = rest[0]!
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	const topic = rest.slice(1).join(" ").trim();
	if (botNames.length === 0 || !topic) return null;
	return { botNames, topic, rounds };
}

function buildRound1Prompt(
	bot: BotProfile,
	allBots: BotProfile[],
	topic: string,
	totalRounds: number,
): string {
	const peers = allBots
		.filter((b) => b.name !== bot.name)
		.map((b) => `- ${b.name}${b.description ? `: ${b.description}` : ""}`)
		.join("\n");

	return [
		`You are participating in a multi-bot roundtable (Round 1 of ${totalRounds}).`,
		`Other participants:\n${peers}`,
		`Topic:\n${topic}`,
		`Give your concise, concrete perspective strictly from your own role, constraints, and expertise. Highlight key assumptions, risks, and your recommendation.`,
	].join("\n\n");
}

function buildFollowUpPrompt(
	bot: BotProfile,
	round: number,
	totalRounds: number,
	topic: string,
	previousTurns: RoundtableTurn[],
): string {
	const peerViews = previousTurns
		.filter((t) => t.bot !== bot.name)
		.map((t) =>
			t.error
				? `### ${t.bot}\n[unavailable: ${t.error}]`
				: `### ${t.bot}\n${t.text}`,
		)
		.join("\n\n");

	return [
		`Roundtable Round ${round} of ${totalRounds} on: "${topic}".`,
		`Here are the other participants' positions from Round ${round - 1}:\n\n${peerViews}`,
		`Respond concisely from your role: note where you agree, challenge assumptions or blind spots, and refine your recommendation if anything changed.`,
	].join("\n\n");
}

export async function runRoundtable(
	bots: BotProfile[],
	topic: string,
	options: RoundtableOptions = {},
): Promise<RoundtableResult> {
	const trimmedTopic = topic.trim();
	if (!trimmedTopic) {
		throw new Error("Roundtable requires a non-empty topic.");
	}
	if (bots.length < MIN_ROUNDTABLE_BOTS) {
		throw new Error(
			`Roundtable requires at least ${MIN_ROUNDTABLE_BOTS} distinct bots (got ${bots.length}).`,
		);
	}

	if (options.signal?.aborted) {
		throw new Error("Roundtable aborted before start.");
	}

	const totalRounds = clampRounds(options.rounds);
	const runner = options.runner ?? runBot;
	const startedAt = Date.now();
	const rounds: RoundtableTurn[][] = [];
	const sessionByBot = new Map<string, string>();

	for (let round = 1; round <= totalRounds; round++) {
		if (options.signal?.aborted) break;
		const done = new Set<string>();
		const emitStatus = () => {
			const summary = bots
				.map((b) => `${b.name} ${done.has(b.name) ? "✓" : "…"}`)
				.join(", ");
			options.onProgress?.(`Round ${round}/${totalRounds}: ${summary}`);
		};
		emitStatus();

		const prevTurns = round > 1 ? rounds[round - 2]! : [];
		const turns = await Promise.all(
			bots.map(async (bot): Promise<RoundtableTurn> => {
				const prompt =
					round === 1
						? buildRound1Prompt(bot, bots, trimmedTopic, totalRounds)
						: buildFollowUpPrompt(
								bot,
								round,
								totalRounds,
								trimmedTopic,
								prevTurns,
							);
				const turnStart = Date.now();
				try {
					if (options.signal?.aborted) {
						throw new Error("aborted");
					}
					const res = await runner(bot, prompt, {
						session: sessionByBot.get(bot.name),
						signal: options.signal,
					});
					if (res.sessionId) sessionByBot.set(bot.name, res.sessionId);
					done.add(bot.name);
					emitStatus();
					if (res.aborted || res.exitCode !== 0 || res.error) {
						const reason =
							res.error ||
							(res.aborted
								? "aborted"
								: res.stderr || `exit code ${res.exitCode}`);
						return {
							bot: bot.name,
							round,
							text: res.text,
							sessionId: res.sessionId,
							durationMs: res.durationMs,
							error: reason,
						};
					}
					return {
						bot: bot.name,
						round,
						text: res.text,
						sessionId: res.sessionId,
						durationMs: res.durationMs,
					};
				} catch (err) {
					done.add(bot.name);
					emitStatus();
					return {
						bot: bot.name,
						round,
						text: "",
						durationMs: Date.now() - turnStart,
						error: err instanceof Error ? err.message : String(err),
					};
				}
			}),
		);
		rounds.push(turns);
	}

	return {
		topic: trimmedTopic,
		participants: bots.map((b) => b.name),
		rounds,
		totalDurationMs: Date.now() - startedAt,
	};
}

export function formatRoundtableTranscript(result: RoundtableResult): string {
	const sections: string[] = [
		`# Roundtable: ${result.topic}`,
		`Participants: ${result.participants.join(", ")} | Rounds: ${result.rounds.length} | Duration: ${(result.totalDurationMs / 1000).toFixed(1)}s`,
	];

	for (let i = 0; i < result.rounds.length; i++) {
		const roundNum = i + 1;
		const label =
			roundNum === 1
				? "Round 1 — Initial positions"
				: `Round ${roundNum} — Cross-examination`;
		sections.push(`## ${label}`);
		for (const turn of result.rounds[i]!) {
			const meta = [
				...(turn.sessionId ? [`session: ${turn.sessionId}`] : []),
				`${(turn.durationMs / 1000).toFixed(1)}s`,
			].join(", ");
			if (turn.error) {
				sections.push(`### ${turn.bot} (${meta})\n*Error: ${turn.error}*`);
			} else {
				sections.push(`### ${turn.bot} (${meta})\n${turn.text}`);
			}
		}
	}

	return sections.join("\n\n");
}
