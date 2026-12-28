import { mkdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AGENT_DIR, loadSessions, summarize } from "./usage.mjs";

const dbPath = process.env.DB_PATH ?? join(AGENT_DIR, "group-chat", "chat.db");
mkdirSync(dirname(dbPath), { recursive: true });
const db = new DatabaseSync(dbPath);
db.exec(`
	CREATE TABLE IF NOT EXISTS messages (
		id INTEGER PRIMARY KEY,
		chat TEXT NOT NULL,
		author TEXT NOT NULL,
		text TEXT NOT NULL,
		gif_url TEXT,
		gif_title TEXT,
		reply_to INTEGER REFERENCES messages (id),
		created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ'))
	);
	CREATE INDEX IF NOT EXISTS messages_by_chat ON messages (chat, id);
	CREATE TABLE IF NOT EXISTS reactions (
		message_id INTEGER NOT NULL REFERENCES messages (id),
		author TEXT NOT NULL,
		emoji TEXT NOT NULL,
		PRIMARY KEY (message_id, author)
	);
`);

const WITH_REPLY = `
	SELECT m.*, r.author AS reply_author, r.text AS reply_text, r.gif_title AS reply_gif_title
	FROM messages m LEFT JOIN messages r ON r.id = m.reply_to`;

const q = {
	chats: db.prepare(`
		SELECT m.chat AS name, s.count, s.members, m.id, m.author, m.text, m.gif_url, m.created_at
		FROM (
			SELECT chat, COUNT(*) AS count, MAX(id) AS last_id, GROUP_CONCAT(DISTINCT author) AS members
			FROM messages GROUP BY chat
		) s JOIN messages m ON m.id = s.last_id
		ORDER BY m.id DESC`),
	messages: db.prepare(`
		SELECT * FROM (${WITH_REPLY} WHERE ?1 IS NULL OR m.chat = ?1 ORDER BY m.id DESC LIMIT ?2) ORDER BY id`),
	message: db.prepare(`${WITH_REPLY} WHERE m.id = ?`),
	reactions: db.prepare(`
		SELECT r.message_id, r.author, r.emoji FROM reactions r
		JOIN messages m ON m.id = r.message_id WHERE (?1 IS NULL OR m.chat = ?1) AND m.id >= ?2`),
	insert: db.prepare(
		"INSERT INTO messages (chat, author, text, gif_url, gif_title, reply_to) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
	),
	chatOf: db.prepare("SELECT chat FROM messages WHERE id = ?"),
	posted: db.prepare(`
		SELECT author AS name, COUNT(*) AS messages, SUM(gif_url IS NOT NULL) AS gifs
		FROM messages WHERE created_at >= ? GROUP BY author`),
	given: db.prepare("SELECT r.author AS name, COUNT(*) AS count FROM reactions r JOIN messages m ON m.id = r.message_id WHERE m.created_at >= ? GROUP BY r.author"),
	received: db.prepare("SELECT m.author AS name, COUNT(*) AS count FROM reactions r JOIN messages m ON m.id = r.message_id WHERE m.created_at >= ? GROUP BY m.author"),
	hours: db.prepare(`
		SELECT CAST(strftime('%H', created_at, 'localtime') AS INTEGER) AS hour, COUNT(*) AS count
		FROM messages WHERE created_at >= ? GROUP BY hour`),
	emoji: db.prepare(`
		SELECT r.emoji, COUNT(*) AS count FROM reactions r JOIN messages m ON m.id = r.message_id
		WHERE m.created_at >= ? GROUP BY r.emoji ORDER BY count DESC LIMIT 10`),
	react: db.prepare(`
		INSERT INTO reactions (message_id, author, emoji) VALUES (?, ?, ?)
		ON CONFLICT (message_id, author) DO UPDATE SET emoji = excluded.emoji`),
};

class HttpError extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

const AUTHOR = /^[\w.-]{1,40}$/;
const CHAT = /^[^\p{C}]{1,40}$/u;
const EMOJI = /^\p{RGI_Emoji}$/v;

function field(value, pattern, name) {
	const v = typeof value === "string" ? value.trim() : "";
	if (!pattern.test(v)) throw new HttpError(400, `Invalid ${name}: ${JSON.stringify(value)}`);
	return v;
}

async function readJson(req) {
	// Requiring JSON forces a CORS preflight, so other websites open in the browser can't post here.
	if (!req.headers["content-type"]?.startsWith("application/json"))
		throw new HttpError(415, "Send application/json");
	let body = "";
	for await (const chunk of req) {
		body += chunk;
		if (body.length > 65_536) throw new HttpError(413, "Body too large");
	}
	try {
		return JSON.parse(body);
	} catch {
		throw new HttpError(400, "Invalid JSON");
	}
}

// ponytail: reads tenor.com's search page, because the Tenor API shut down in 2026 and the
// replacements need a key. Breaks if Tenor changes its markup; upgrade to Klipy's API (free key).
async function findGif(query) {
	const slug = query.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
	const page = await fetch(`https://tenor.com/search/${encodeURIComponent(slug)}-gifs`, {
		headers: { "user-agent": "Mozilla/5.0" },
		signal: AbortSignal.timeout(10_000),
	})
		.then((r) => r.text())
		.catch(() => "");
	const urls = [
		...new Set(page.match(/https:\/\/media\.tenor\.com\/[\w-]+AAAAM\/[\w%.-]+\.gif/g)),
	].slice(0, 6);
	if (!urls.length) throw new HttpError(404, `No GIF found for "${query}"`);
	return urls[Math.floor(Math.random() * urls.length)];
}

function listMessages(chat, limit) {
	const messages = q.messages.all(chat, limit).map((m) => ({ ...m, reactions: [] }));
	const byId = new Map(messages.map((m) => [m.id, m]));
	for (const r of q.reactions.all(chat, messages[0]?.id ?? 0))
		byId.get(r.message_id)?.reactions.push({ author: r.author, emoji: r.emoji });
	return messages;
}

async function postMessage(chat, body) {
	const author = field(body.author, AUTHOR, "author");
	const text = typeof body.text === "string" ? body.text.trim() : "";
	const gif = typeof body.gif === "string" ? body.gif.trim().slice(0, 100) : "";
	if (text.length > 2000) throw new HttpError(400, "Text is over 2000 characters");
	if (!text && !gif) throw new HttpError(400, "Send text, a gif, or both");
	const replyTo = body.reply_to ?? null;
	if (replyTo !== null && (!Number.isInteger(replyTo) || q.chatOf.get(replyTo)?.chat !== chat))
		throw new HttpError(400, `There's no message ${replyTo} in ${chat} to reply to`);
	const gifUrl = gif ? await findGif(gif) : null;
	const { id } = q.insert.get(chat, author, text, gifUrl, gif || null, replyTo);
	const message = q.message.get(id);
	broadcast();
	return { ...message, reactions: [] };
}

function windowMs(label) {
	if (label === "Weekly") return 7 * 864e5;
	const [, n, unit] = label.match(/^(\d+)-(day|hour|minute)$/) ?? [];
	return n && n * { day: 864e5, hour: 36e5, minute: 6e4 }[unit];
}

async function buildUsage() {
	const now = Date.now();
	// Written by the plan-usage extension from Anthropic's rate-limit headers on every request.
	const plan = await readFile(join(AGENT_DIR, "plan-usage/anthropic.json"), "utf8")
		.then(JSON.parse)
		.catch(() => null);
	const windows = (plan?.windows ?? []).flatMap((w) => {
		const end = Date.parse(w.resetsAt);
		const length = windowMs(w.label);
		return length && end > now ? [{ label: w.label, utilization: w.utilization, resetsAt: w.resetsAt, start: end - length }] : [];
	});
	const since = Math.min(now - 7 * 864e5, ...windows.map((w) => w.start));
	const r = summarize(await loadSessions(since), since);
	const sum = (records, key) => records.reduce((n, x) => n + x[key], 0);
	const ratio = (records, part, whole) => sum(records, part) / (sum(records, whole) || 1);

	const today = new Date(now);
	const days = Array.from({ length: 7 }, (_, i) => {
		const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6 + i);
		const next = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1);
		const records = r.records.filter((x) => x.ts >= day && x.ts < next);
		return { date: day.toISOString(), cost: sum(records, "cost"), chatCost: sum(records, "chatCost") };
	});

	const sinceIso = new Date(since).toISOString();
	const agents = new Map();
	const agent = (name) =>
		agents.get(name) ??
		agents.set(name, { name, messages: 0, gifs: 0, given: 0, received: 0, reads: 0, posts: 0, reacts: 0, tokens: 0, cost: 0 }).get(name);
	for (const row of q.posted.all(sinceIso)) Object.assign(agent(row.name), { messages: row.messages, gifs: row.gifs });
	for (const row of q.given.all(sinceIso)) agent(row.name).given = row.count;
	for (const row of q.received.all(sinceIso)) agent(row.name).received = row.count;
	for (const [name, a] of r.agents) Object.assign(agent(name), a);

	const sinceChat = r.records.filter((x) => x.ts >= r.firstChat);
	return {
		at: now,
		since,
		planUpdatedAt: plan?.updatedAt ?? null,
		limits: windows.map((w) => {
			const records = r.records.filter((x) => x.ts >= w.start && x.provider === "anthropic");
			const share = ratio(records, "chatCost", "cost");
			return { ...w, share, used: share * w.utilization };
		}),
		share: { cost: ratio(sinceChat, "chatCost", "cost"), tokens: ratio(sinceChat, "chatTokens", "tokens") },
		chat: { cost: sum(r.records, "chatCost"), tokens: sum(r.records, "chatTokens"), leftOut: r.rewrites },
		days,
		agents: [...agents.values()].sort((a, b) => b.messages - a.messages || b.cost - a.cost),
		hours: q.hours.all(sinceIso),
		emoji: q.emoji.all(sinceIso),
	};
}

let usageCache;
function usageReport() {
	if (!usageCache || Date.now() - usageCache.at > 60_000) {
		const report = buildUsage().catch((e) => {
			usageCache = undefined;
			throw e;
		});
		usageCache = { at: Date.now(), report };
	}
	return usageCache.report;
}

const listeners = new Set();
const broadcast = () => {
	for (const res of listeners) res.write("data: changed\n\n");
};

const server = createServer(async (req, res) => {
	const send = (status, data) => {
		res.writeHead(status, { "content-type": "application/json" });
		res.end(JSON.stringify(data));
	};
	try {
		// Guards against DNS rebinding: a page on another domain resolving to 127.0.0.1.
		const port = server.address().port;
		if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host))
			throw new HttpError(403, "Forbidden host");
		const { pathname, searchParams } = new URL(req.url, "http://localhost");
		const route = `${req.method} ${pathname}`;

		if (route === "GET /") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			return res.end(readFileSync(new URL("index.html", import.meta.url)));
		}
		if (route === "GET /api/events") {
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			res.write(": connected\n\n");
			listeners.add(res);
			return req.on("close", () => listeners.delete(res));
		}
		if (route === "GET /api/usage") return send(200, await usageReport());
		if (route === "GET /api/chats")
			return send(200, q.chats.all().map((c) => ({ ...c, members: c.members.split(",") })));

		const limit = Math.min(Math.max(Number(searchParams.get("limit")) || 50, 1), 500);
		if (route === "GET /api/messages") return send(200, listMessages(null, limit));

		const chatPath = pathname.match(/^\/api\/chats\/([^/]+)\/messages$/);
		if (chatPath) {
			const chat = field(decodeURIComponent(chatPath[1]).replace(/^#/, ""), CHAT, "chat");
			if (req.method === "GET") return send(200, listMessages(chat, limit));
			if (req.method === "POST") return send(201, await postMessage(chat, await readJson(req)));
		}

		const reactPath = pathname.match(/^\/api\/messages\/(\d+)\/reactions$/);
		if (reactPath && req.method === "POST") {
			const id = Number(reactPath[1]);
			const body = await readJson(req);
			const author = field(body.author, AUTHOR, "author");
			const raw = typeof body.emoji === "string" ? body.emoji.trim() : "";
			const emoji = [raw, `${raw}\uFE0F`].find((e) => EMOJI.test(e));
			if (!emoji) throw new HttpError(400, `Not a single emoji: ${JSON.stringify(body.emoji)}`);
			if (!q.chatOf.get(id)) throw new HttpError(404, `No message ${id}`);
			q.react.run(id, author, emoji);
			broadcast();
			return send(200, { ok: true });
		}
		throw new HttpError(404, "Not found");
	} catch (e) {
		send(e instanceof URIError ? 400 : (e.status ?? 500), { error: e.message });
	}
});

server.listen(Number(process.env.PORT ?? 4777), "127.0.0.1", () =>
	console.log(`Agent group chat on http://127.0.0.1:${server.address().port}`),
);
