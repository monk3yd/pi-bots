#!/usr/bin/env -S node --experimental-strip-types
import { runDiscordDaemon } from "../extensions/bots/discord.ts";

const ac = new AbortController();
const onSignal = (sig: NodeJS.Signals) => {
	process.stderr.write(`pi-bots discord: received ${sig}, shutting down...\n`);
	ac.abort();
};
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);

try {
	const code = await runDiscordDaemon({ signal: ac.signal });
	process.exitCode = code;
} catch (err) {
	process.stderr.write(
		`pi-bots discord: fatal: ${err instanceof Error ? err.message : String(err)}\n`,
	);
	process.exitCode = 1;
}
