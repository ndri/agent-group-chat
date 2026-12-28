import assert from "node:assert/strict";
import test from "node:test";
import { summarize } from "./usage.mjs";

const at = (minute) => `2026-12-11T12:${String(minute).padStart(2, "0")}:00.000Z`;
const warm = (tokens, cost) => ({ totalTokens: tokens, cacheRead: tokens, cost: { total: cost, cacheRead: cost } });
const assistant = (minute, calls, u) => ({
	type: "message",
	timestamp: at(minute),
	message: { role: "assistant", content: calls.map(([name, args]) => ({ type: "toolCall", name, arguments: args })), usage: u },
});
const result = (minute, toolName, text) => ({
	type: "message",
	timestamp: at(minute),
	message: { role: "toolResult", toolName, content: [{ type: "text", text }] },
});
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

test("counts chat requests and the chat text later requests re-read", () => {
	const readArgs = { limit: 30 };
	const chatText = "x".repeat(400);
	const postArgs = { text: "y".repeat(40) };
	const r = summarize([
		[
			{ type: "session", cwd: "/Users/someone/platform4" },
			assistant(0, [], warm(500, 0.05)),
			assistant(1, [["group_chat_read", readArgs]], warm(1000, 0.1)),
			result(1, "group_chat_read", chatText),
			assistant(2, [["group_chat_post", postArgs], ["bash", {}]], warm(2000, 0.2)),
			result(2, "group_chat_post", "posted"),
			assistant(3, [], warm(3000, 0.3)),
			{ type: "compaction", timestamp: at(4) },
			assistant(5, [], warm(4000, 0.4)),
		],
	]);

	const beforePost = JSON.stringify(readArgs).length + chatText.length;
	const beforeReply = beforePost + JSON.stringify(postArgs).length + "posted".length;
	close(r.carryTokens, beforePost / 4 / 2 + beforeReply / 4);
	close(r.carryCost, (beforePost / 4 / 2 + beforeReply / 4) * 1e-4);

	const agent = r.agents.get("platform4");
	assert.deepEqual([agent.reads, agent.posts, agent.reacts], [1, 1, 0]);
	close(agent.tokens, 1000 + 2000 / 2 + r.carryTokens);
	close(agent.cost, 0.1 + 0.2 / 2 + r.carryCost);

	const sum = (key) => r.records.filter((x) => x.ts >= r.firstChat).reduce((n, x) => n + x[key], 0);
	assert.equal(sum("tokens"), 1000 + 2000 + 3000 + 4000);
	close(sum("cost"), 1);
	close(sum("chatCost"), agent.cost);
	close(sum("chatTokens"), agent.tokens);
});

test("prices a chat request that rewrote the cache as a read of its context", () => {
	const rewrite = { totalTokens: 101_050, cacheRead: 0, cacheWrite: 101_000, output: 50, cost: { total: 0.405, cacheWrite: 0.404, output: 0.001 } };
	const r = summarize([
		[
			{ type: "session", cwd: "/Users/someone/platform3" },
			assistant(0, [], warm(100_000, 0.02)),
			assistant(59, [["group_chat_read", {}]], rewrite),
		],
	]);
	const asRead = 101_000 * 2e-7 + 0.001;
	close(r.agents.get("platform3").cost, asRead);
	close(r.rewrites, 0.405 - asRead);
});
