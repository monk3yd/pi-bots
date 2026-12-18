import assert from "node:assert/strict";
import { existsSync, lstatSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseHerdrResponse } from "../extensions/bots/herdr.ts";
import {
	createBot,
	listBotSummariesSync,
	listBots,
	loadBot,
	parseSimpleYaml,
	validateBotName,
} from "../extensions/bots/profiles.ts";

test("parseHerdrResponse returns null on empty stdout and unwraps result", () => {
	assert.equal(parseHerdrResponse(""), null);
	assert.equal(parseHerdrResponse("   \n"), null);
	assert.deepEqual(parseHerdrResponse('{"result":{"ok":true}}'), { ok: true });
	assert.throws(
		() =>
			parseHerdrResponse('{"error":{"code":"not_found","message":"no tab"}}'),
		/not_found: no tab/,
	);
});

test("parseSimpleYaml handles folded multiline description and plain keys", () => {
	const parsed = parseSimpleYaml(
		`description: >-\n  Family assistant\n  for travel.\nworkspace: workspace\n`,
	);
	assert.equal(parsed.description, "Family assistant for travel.");
	assert.equal(parsed.workspace, "workspace");
});

test("validateBotName rejects reserved subcommands and invalid characters", () => {
	assert.throws(() => validateBotName("list"));
	assert.throws(() => validateBotName("new"));
	assert.throws(() => validateBotName("Family"));
	assert.throws(() => validateBotName("../escape"));
	assert.doesNotThrow(() => validateBotName("family"));
	assert.doesNotThrow(() => validateBotName("travel-2"));
});

test("createBot, loadBot, and listBots create isolated profile layout", async () => {
	const tmp = await mkdtemp(join(tmpdir(), "pi-bots-test-"));
	const prev = process.env.PI_BOTS_DIR;
	process.env.PI_BOTS_DIR = tmp;
	try {
		const created = await createBot({
			name: "finance",
			description: "Household budget assistant",
			prompt: "# Finance\n\nTrack budgets carefully.",
			provider: "openrouter",
			model: "deepseek/deepseek-v4.1-flash-1017",
		});

		assert.equal(created.name, "finance");
		assert.equal(created.description, "Household budget assistant");
		assert.equal(created.provider, "openrouter");
		assert.equal(created.model, "deepseek/deepseek-v4.1-flash-1017");
		assert.ok(existsSync(join(created.dir, "SYSTEM.md")));
		assert.ok(existsSync(join(created.dir, "profile.yaml")));
		assert.ok(existsSync(join(created.dir, "settings.json")));
		assert.ok(existsSync(join(created.dir, "mcp.json")));
		assert.ok(existsSync(join(created.dir, "skills")));
		assert.ok(existsSync(join(created.dir, "extensions")));
		assert.ok(existsSync(join(created.dir, "workspace")));

		const mcp = JSON.parse(
			await readFile(join(created.dir, "mcp.json"), "utf8"),
		);
		assert.deepEqual(mcp, { mcpServers: {} });

		if (existsSync(join(created.dir, "auth.json"))) {
			assert.ok(lstatSync(join(created.dir, "auth.json")).isSymbolicLink());
		}
		if (existsSync(join(created.dir, "keybindings.json"))) {
			assert.ok(
				lstatSync(join(created.dir, "keybindings.json")).isSymbolicLink(),
			);
		}

		const loaded = await loadBot("finance");
		assert.equal(loaded.systemPrompt, "# Finance\n\nTrack budgets carefully.");

		const { bots, errors } = await listBots();
		assert.equal(errors.length, 0);
		assert.equal(bots.length, 1);
		assert.equal(bots[0]!.name, "finance");

		const summaries = listBotSummariesSync();
		assert.deepEqual(summaries, [
			{ name: "finance", description: "Household budget assistant" },
		]);

		await assert.rejects(() =>
			createBot({ name: "finance", description: "dup", prompt: "dup" }),
		);
	} finally {
		if (prev === undefined) delete process.env.PI_BOTS_DIR;
		else process.env.PI_BOTS_DIR = prev;
		await rm(tmp, { recursive: true, force: true });
	}
});
