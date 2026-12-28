import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";

export const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi/agent");

const isChat = (name) => name?.startsWith("group_chat_");
const CALL = { group_chat_read: "reads", group_chat_post: "posts", group_chat_react: "reacts" };

export function summarize(sessions, since = 0) {
	const agents = new Map();
	const records = [];
	let firstChat = Infinity;
	let carryTokens = 0;
	let carryCost = 0;
	let rewrites = 0;

	function count(name, provider, usage, ts, calls, chatCalls, carriedChars, readPrice) {
		const tokens = usage.totalTokens ?? 0;
		const cost = usage.cost?.total ?? 0;
		const share = calls.length ? chatCalls.length / calls.length : 0;
		// A request that makes chat calls is counted as chat below, so only the rest of it re-reads chat text as overhead.
		const carried = (carriedChars / 4) * (1 - share);
		// Whatever a chat request writes to the cache (a new turn, or a cache that expired or lost its prompt),
		// the next request would have written without it. What the chat adds is one more read of it all.
		const context = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
		const asRead = readPrice ? Math.min(cost, context * readPrice + (usage.cost?.output ?? 0)) : cost;
		records.push({
			ts,
			provider,
			tokens,
			cost,
			chatTokens: tokens * share + carried,
			chatCost: asRead * share + carried * readPrice,
		});
		carryTokens += carried;
		carryCost += carried * readPrice;
		if (!chatCalls.length && !carried) return;

		const a = agents.get(name) ?? { reads: 0, posts: 0, reacts: 0, tokens: 0, cost: 0 };
		a.tokens += tokens * share + carried;
		a.cost += asRead * share + carried * readPrice;
		agents.set(name, a);
		if (!chatCalls.length) return;
		for (const c of chatCalls) a[CALL[c.name]] = (a[CALL[c.name]] ?? 0) + 1;
		firstChat = Math.min(firstChat, ts);
		rewrites += (cost - asRead) * share;
	}

	for (const entries of sessions) {
		const cwd = entries.find((e) => e.type === "session")?.cwd ?? "";
		const name = cwd === homedir() ? "home" : basename(cwd);
		// Chat text already in the conversation: every later request re-reads it until a compaction.
		let carriedChars = 0;
		let readPrice = 0;
		for (const e of entries) {
			const message = e.message;
			if (e.type === "compaction") carriedChars = 0;
			if (message?.role === "toolResult" && isChat(message.toolName))
				carriedChars += message.content.map((c) => c.text ?? "").join("").length;
			const usage = e.type === "usage" ? e.usage : message?.role === "assistant" ? message.usage : undefined;
			if (!usage) continue;
			if (usage.cacheRead) readPrice = (usage.cost?.cacheRead ?? 0) / usage.cacheRead;

			const calls = Array.isArray(message?.content) ? message.content.filter((c) => c.type === "toolCall") : [];
			const chatCalls = calls.filter((c) => isChat(c.name));
			const ts = Date.parse(e.timestamp);
			const provider = message?.provider ?? e.provider;
			if (ts >= since) count(name, provider, usage, ts, calls, chatCalls, carriedChars, readPrice);
			for (const c of chatCalls) carriedChars += JSON.stringify(c.arguments ?? {}).length;
		}
	}

	return { agents, records, firstChat, carryTokens, carryCost, rewrites };
}

// summarize only needs these lines. Skipping the rest (mostly large tool output) before JSON.parse keeps a week fast.
const relevant = (line) =>
	line.includes('"usage"') ||
	line.includes('"group_chat_') ||
	line.includes('"type":"session"') ||
	line.includes('"type":"compaction"');

export async function loadSessions(since) {
	const root = process.env.PI_CODING_AGENT_SESSION_DIR ?? join(AGENT_DIR, "sessions");
	const sessions = [];
	for (const file of await readdir(root, { recursive: true }).catch(() => [])) {
		const path = join(root, file);
		if (!file.endsWith(".jsonl") || (await stat(path)).mtimeMs < since) continue;
		const entries = [];
		for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
			if (!relevant(line)) continue;
			try {
				entries.push(JSON.parse(line));
			} catch {}
		}
		sessions.push(entries);
	}
	return sessions;
}
