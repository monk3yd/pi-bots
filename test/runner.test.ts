import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { BotProfile } from "../extensions/bots/profiles.ts";
import {
	buildPiRunArgs,
	extractAssistantText,
	MAX_BOT_RUN_DEPTH,
	parseJsonlLine,
	protectPromptArg,
	runBot,
} from "../extensions/bots/runner.ts";

test("buildPiRunArgs handles fresh, last, explicit session ids, and protects @/- prompts", () => {
	assert.deepEqual(buildPiRunArgs("hello"), [
		"--mode",
		"json",
		"-p",
		"--",
		"hello",
	]);
	assert.deepEqual(buildPiRunArgs("hello", "last"), [
		"--mode",
		"json",
		"-c",
		"-p",
		"--",
		"hello",
	]);
	assert.deepEqual(buildPiRunArgs("hello", "abc-123"), [
		"--mode",
		"json",
		"--session",
		"abc-123",
		"-p",
		"--",
		"hello",
	]);
	assert.equal(protectPromptArg("@private.txt"), " @private.txt");
	assert.equal(protectPromptArg("- audit the repo"), " - audit the repo");
	assert.deepEqual(buildPiRunArgs("@private.txt"), [
		"--mode",
		"json",
		"-p",
		"--",
		" @private.txt",
	]);
});

test("extractAssistantText concatenates text blocks and ignores non-assistant messages", () => {
	assert.equal(
		extractAssistantText({
			role: "user",
			content: [{ type: "text", text: "ignored" }],
		}),
		"",
	);
	assert.equal(
		extractAssistantText({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "secret" },
				{ type: "text", text: "Hello " },
				{ type: "text", text: "world" },
			],
		}),
		"Hello world",
	);
});

test("parseJsonlLine strips CR and skips blank or invalid lines", () => {
	assert.equal(parseJsonlLine(""), null);
	assert.equal(parseJsonlLine("not json"), null);
	assert.deepEqual(parseJsonlLine('{"type":"session","id":"s1"}\r'), {
		type: "session",
		id: "s1",
	});
});

test("runBot spawns pi with isolated PI_CODING_AGENT_DIR, streams progress, and captures sessionId", async () => {
	const tmp = await mkdtemp(join(tmpdir(), "pi-bots-runner-test-"));
	try {
		const fakePi = join(tmp, "fake-pi.sh");
		const workspace = join(tmp, "bot-dir", "workspace");
		const botDir = join(tmp, "bot-dir");
		await writeFile(
			fakePi,
			`#!/usr/bin/env bash
printf '{"type":"session","id":"sess-42","cwd":"%s"}\n' "$PWD"
printf '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Part 1 "}}\n'
printf '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"dir=%s depth=%s args=%s"}]}}\n' "$PI_CODING_AGENT_DIR" "$PI_BOT_DEPTH" "$*"
printf '{"type":"agent_settled","aborted":false}\n'
`,
			"utf8",
		);
		await chmod(fakePi, 0o755);

		const bot: BotProfile = {
			name: "family",
			dir: botDir,
			workspace,
			description: "Test family bot",
			systemPrompt: "Be helpful",
		};

		const progress: string[] = [];
		const res = await runBot(bot, "check budget", {
			session: "last",
			piBin: fakePi,
			onProgress: (p) => progress.push(p),
		});

		assert.equal(res.bot, "family");
		assert.equal(res.sessionId, "sess-42");
		assert.equal(res.exitCode, 0);
		assert.equal(res.aborted, false);
		assert.match(res.text, new RegExp(`dir=${botDir}`));
		assert.match(res.text, /depth=1/);
		assert.match(res.text, /--mode json -c -p -- check budget/);
		assert.ok(progress.includes("Part 1 "));
	} finally {
		await rm(tmp, { recursive: true, force: true });
	}
});

test("runBot enforces MAX_BOT_RUN_DEPTH", async () => {
	const prev = process.env.PI_BOT_DEPTH;
	process.env.PI_BOT_DEPTH = String(MAX_BOT_RUN_DEPTH);
	try {
		const bot: BotProfile = {
			name: "family",
			dir: "/tmp/nonexistent",
			workspace: "/tmp/nonexistent/workspace",
			description: "",
			systemPrompt: "",
		};
		await assert.rejects(
			() => runBot(bot, "hello"),
			/Maximum bot_run nesting depth/,
		);
	} finally {
		if (prev === undefined) delete process.env.PI_BOT_DEPTH;
		else process.env.PI_BOT_DEPTH = prev;
	}
});

test("runBot escalates to SIGKILL when child ignores SIGTERM", async () => {
	const tmp = await mkdtemp(join(tmpdir(), "pi-bots-sigkill-test-"));
	try {
		const fakePi = join(tmp, "ignore-term.sh");
		const botDir = join(tmp, "bot");
		await writeFile(
			fakePi,
			`#!/usr/bin/env bash
trap '' TERM
sleep 10
`,
			"utf8",
		);
		await chmod(fakePi, 0o755);

		const bot: BotProfile = {
			name: "stubborn",
			dir: botDir,
			workspace: join(botDir, "workspace"),
			description: "",
			systemPrompt: "",
		};

		const ac = new AbortController();
		setTimeout(() => ac.abort(), 100);
		const start = Date.now();
		const res = await runBot(bot, "wait forever", {
			piBin: fakePi,
			signal: ac.signal,
			killGraceMs: 250,
		});
		const elapsed = Date.now() - start;
		assert.equal(res.aborted, true);
		assert.ok(
			elapsed < 3000,
			`expected SIGKILL escalation < 3s, got ${elapsed}ms`,
		);
	} finally {
		await rm(tmp, { recursive: true, force: true });
	}
});

test("runBot rejects pre-aborted signal without spawning", async () => {
	const ac = new AbortController();
	ac.abort();
	const bot: BotProfile = {
		name: "family",
		dir: "/tmp/nonexistent",
		workspace: "/tmp/nonexistent/workspace",
		description: "",
		systemPrompt: "",
	};
	await assert.rejects(
		() => runBot(bot, "hello", { signal: ac.signal }),
		/aborted before start/,
	);
});

test("runBot rejects when child fails after emitting partial output", async () => {
	const tmp = await mkdtemp(join(tmpdir(), "pi-bots-partial-err-"));
	try {
		const fakePi = join(tmp, "partial-fail.sh");
		const botDir = join(tmp, "bot");
		await writeFile(
			fakePi,
			`#!/usr/bin/env bash
printf '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"I will check now."}]}}\n'
printf '{"type":"message_end","message":{"role":"assistant","stopReason":"error","errorMessage":"provider 503"}}\n'
exit 1
`,
			"utf8",
		);
		await chmod(fakePi, 0o755);

		const bot: BotProfile = {
			name: "family",
			dir: botDir,
			workspace: join(botDir, "workspace"),
			description: "",
			systemPrompt: "",
		};

		await assert.rejects(
			() => runBot(bot, "check", { piBin: fakePi }),
			/provider 503[\s\S]*I will check now/,
		);
	} finally {
		await rm(tmp, { recursive: true, force: true });
	}
});

test("runBot rejects on stopReason=error even without errorMessage and exit 0", async () => {
	const tmp = await mkdtemp(join(tmpdir(), "pi-bots-stop-err-"));
	try {
		const fakePi = join(tmp, "stop-err.sh");
		const botDir = join(tmp, "bot");
		await writeFile(
			fakePi,
			`#!/usr/bin/env bash
printf '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"partial"}],"stopReason":"error"}}\n'
exit 0
`,
			"utf8",
		);
		await chmod(fakePi, 0o755);

		const bot: BotProfile = {
			name: "family",
			dir: botDir,
			workspace: join(botDir, "workspace"),
			description: "",
			systemPrompt: "",
		};

		await assert.rejects(
			() => runBot(bot, "check", { piBin: fakePi }),
			/stopReason=error[\s\S]*partial/,
		);
	} finally {
		await rm(tmp, { recursive: true, force: true });
	}
});

test("runBot escalates SIGKILL to process group when leader exits on SIGTERM but grandchild holds stdout", async () => {
	const tmp = await mkdtemp(join(tmpdir(), "pi-bots-grandchild-"));
	const pidFile = join(tmp, "grandchild.pid");
	try {
		const fakePi = join(tmp, "leader-exits.sh");
		const botDir = join(tmp, "bot");
		await writeFile(
			fakePi,
			`#!/usr/bin/env bash
node -e 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);' &
echo $! > "${pidFile}"
trap 'exit 0' TERM
printf '{"type":"session","id":"sess-gc"}\n'
while true; do sleep 1; done
`,
			"utf8",
		);
		await chmod(fakePi, 0o755);

		const bot: BotProfile = {
			name: "family",
			dir: botDir,
			workspace: join(botDir, "workspace"),
			description: "",
			systemPrompt: "",
		};

		const ac = new AbortController();
		setTimeout(() => ac.abort(), 150);

		const start = Date.now();
		const res = await runBot(bot, "hang", {
			piBin: fakePi,
			signal: ac.signal,
			killGraceMs: 100,
		});
		const elapsed = Date.now() - start;

		assert.equal(res.aborted, true);
		assert.ok(
			elapsed < 2000,
			`expected grandchild SIGKILL < 2s, got ${elapsed}ms`,
		);

		const gcPid = Number((await readFile(pidFile, "utf8")).trim());
		assert.ok(Number.isInteger(gcPid) && gcPid > 0);
		// Wait briefly for kernel exit/reaping after SIGKILL closes stdio.
		let alive = true;
		const deadline = Date.now() + 500;
		while (Date.now() < deadline) {
			try {
				process.kill(gcPid, 0);
			} catch {
				alive = false;
				break;
			}
			await new Promise((r) => setTimeout(r, 20));
		}
		assert.equal(alive, false, `grandchild PID ${gcPid} should be dead`);
	} finally {
		try {
			const gcPid = Number((await readFile(pidFile, "utf8")).trim());
			if (Number.isInteger(gcPid) && gcPid > 0) process.kill(gcPid, "SIGKILL");
		} catch {
			// Already dead or not created.
		}
		await rm(tmp, { recursive: true, force: true });
	}
});
