import assert from "node:assert/strict";
import test from "node:test";
import type { BotProfile } from "../extensions/bots/profiles.ts";
import {
	type BotRunnerFn,
	clampRounds,
	formatRoundtableTranscript,
	getRoundtableCompletions,
	parseRoundtableArgs,
	runRoundtable,
} from "../extensions/bots/roundtable.ts";

const makeBot = (name: string, description: string): BotProfile => ({
	name,
	dir: `/tmp/bots/${name}`,
	workspace: `/tmp/bots/${name}/workspace`,
	description,
	systemPrompt: `You are ${name}`,
});

test("parseRoundtableArgs parses comma-separated bots, topic, and --rounds flag", () => {
	assert.deepEqual(
		parseRoundtableArgs("family,finance Should we travel in December?"),
		{
			botNames: ["family", "finance"],
			topic: "Should we travel in December?",
			rounds: 2,
		},
	);
	assert.deepEqual(
		parseRoundtableArgs("--rounds=1 family,finance Quick check"),
		{
			botNames: ["family", "finance"],
			topic: "Quick check",
			rounds: 1,
		},
	);
	assert.deepEqual(
		parseRoundtableArgs("--rounds 5 family,finance Clamped rounds"),
		{
			botNames: ["family", "finance"],
			topic: "Clamped rounds",
			rounds: 3,
		},
	);
	assert.equal(parseRoundtableArgs(""), null);
	assert.equal(parseRoundtableArgs("family"), null);
	assert.equal(clampRounds(0), 2);
});

test("runRoundtable runs independent Round 1 then cross-examines in Round 2 reusing sessionIds", async () => {
	const bots = [
		makeBot("family", "Travel and household logistics"),
		makeBot("finance", "Household budget guardian"),
	];

	const calls: Array<{ bot: string; task: string; session?: string }> = [];
	const fakeRunner: BotRunnerFn = async (bot, task, options) => {
		calls.push({ bot: bot.name, task, session: options?.session });
		const isRound2 = Boolean(options?.session);
		return {
			bot: bot.name,
			text: isRound2
				? `${bot.name} refined after seeing peer`
				: `${bot.name} initial take`,
			sessionId: `sess-${bot.name}`,
			exitCode: 0,
			aborted: false,
			durationMs: 120,
		};
	};

	const progress: string[] = [];
	const res = await runRoundtable(bots, "3-day winter trip in Poland", {
		rounds: 2,
		runner: fakeRunner,
		onProgress: (s) => progress.push(s),
	});

	assert.equal(res.participants.length, 2);
	assert.equal(res.rounds.length, 2);
	assert.equal(calls.length, 4);

	// Round 1: fresh sessions
	const r1 = calls.slice(0, 2);
	assert.equal(r1[0]!.session, undefined);
	assert.equal(r1[1]!.session, undefined);

	// Round 2: reuses each bot's sessionId and includes ONLY the peer's Round 1 view
	const r2Family = calls.slice(2).find((c) => c.bot === "family")!;
	const r2Finance = calls.slice(2).find((c) => c.bot === "finance")!;
	assert.equal(r2Family.session, "sess-family");
	assert.equal(r2Finance.session, "sess-finance");
	assert.match(r2Family.task, /finance initial take/);
	assert.doesNotMatch(r2Family.task, /family initial take/);
	assert.match(r2Finance.task, /family initial take/);
	assert.doesNotMatch(r2Finance.task, /finance initial take/);

	const transcript = formatRoundtableTranscript(res);
	assert.match(transcript, /# Roundtable: 3-day winter trip in Poland/);
	assert.match(transcript, /## Round 1 — Initial positions/);
	assert.match(transcript, /## Round 2 — Cross-examination/);
	assert.match(transcript, /family refined after seeing peer/);
	assert.ok(progress.some((p) => p.includes("Round 2/2")));
});

test("runRoundtable isolates individual bot errors without failing the whole table", async () => {
	const bots = [makeBot("family", "Travel"), makeBot("finance", "Budget")];
	const fakeRunner: BotRunnerFn = async (bot) => {
		if (bot.name === "finance") throw new Error("provider timeout");
		return {
			bot: bot.name,
			text: "family still answered",
			sessionId: "sess-family",
			exitCode: 0,
			aborted: false,
			durationMs: 50,
		};
	};

	const res = await runRoundtable(bots, "Trip budget", {
		rounds: 1,
		runner: fakeRunner,
	});
	const turns = res.rounds[0]!;
	assert.equal(turns[0]!.text, "family still answered");
	assert.equal(turns[1]!.error, "provider timeout");

	const transcript = formatRoundtableTranscript(res);
	assert.match(transcript, /\*Error: provider timeout\*/);
});

test("getRoundtableCompletions keeps completing after --rounds=N space and single-bot trailing space", () => {
	const bots = [
		{ name: "family", description: "Travel" },
		{ name: "researcher", description: "Research" },
	];

	// After "--rounds=2 " -> offers bots
	const afterFlag = getRoundtableCompletions("--rounds=2 ", bots);
	assert.deepEqual(
		afterFlag?.map((i) => i.value),
		["--rounds=2 family", "--rounds=2 researcher"],
	);

	// After tab-completing first bot ("family ") -> offers 2nd bot as "family,researcher" without deleting space
	const afterFirstBot = getRoundtableCompletions("family ", bots);
	assert.deepEqual(
		afterFirstBot?.map((i) => i.value),
		["family,researcher"],
	);

	// After "--rounds=2 family " -> offers "--rounds=2 family,researcher"
	const afterFlagAndFirstBot = getRoundtableCompletions(
		"--rounds=2 family ",
		bots,
	);
	assert.deepEqual(
		afterFlagAndFirstBot?.map((i) => i.value),
		["--rounds=2 family,researcher"],
	);

	// After 2 bots + space -> returns null so free-text topic isn't interrupted
	assert.equal(getRoundtableCompletions("family,researcher ", bots), null);
});

test("runRoundtable rejects pre-aborted signal without scheduling calls and surfaces non-zero exitCode", async () => {
	const bots = [makeBot("family", "Travel"), makeBot("finance", "Budget")];
	let called = 0;
	const ac = new AbortController();
	ac.abort();
	await assert.rejects(
		() =>
			runRoundtable(bots, "Topic", {
				rounds: 3,
				signal: ac.signal,
				runner: async (bot) => {
					called++;
					return {
						bot: bot.name,
						text: "ok",
						exitCode: 0,
						aborted: false,
						durationMs: 1,
					};
				},
			}),
		/aborted before start/,
	);
	assert.equal(called, 0);

	const res = await runRoundtable(bots, "Topic", {
		rounds: 1,
		runner: async (bot) => ({
			bot: bot.name,
			text: bot.name === "finance" ? "partial..." : "ok",
			exitCode: bot.name === "finance" ? 1 : 0,
			aborted: false,
			durationMs: 10,
			stderr: bot.name === "finance" ? "boom" : undefined,
		}),
	});
	const turns = res.rounds[0]!;
	assert.equal(turns[0]!.error, undefined);
	assert.equal(turns[1]!.error, "boom");
});
