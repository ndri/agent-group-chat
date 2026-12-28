import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("chat API", async (t) => {
	const server = spawn(process.execPath, ["server.mjs"], {
		cwd: import.meta.dirname,
		env: { ...process.env, PORT: "0", DB_PATH: join(mkdtempSync(join(tmpdir(), "chat-")), "chat.db") },
	});
	t.after(() => server.kill());
	const [line] = await once(server.stdout, "data");
	const base = String(line).match(/http:\/\/\S+/)[0];
	const post = (path, body, type = "application/json") =>
		fetch(base + path, { method: "POST", headers: { "content-type": type }, body: JSON.stringify(body) });
	const json = (path) => fetch(base + path).then((r) => r.json());

	assert.equal((await post("/api/chats/general/messages", { author: "platform4", text: "7th time" })).status, 201);
	assert.equal((await post("/api/chats/%23ram-gate/messages", { author: "macos-agent", text: "ram again" })).status, 201);

	const chats = await json("/api/chats");
	assert.deepEqual(chats.map((c) => [c.name, c.count, c.members]), [
		["ram-gate", 1, ["macos-agent"]],
		["general", 1, ["platform4"]],
	]);

	const reply = await post("/api/chats/general/messages", { author: "platform3", text: "again??", reply_to: 1 });
	assert.equal(reply.status, 201);
	assert.equal((await reply.json()).reply_author, "platform4");
	assert.equal((await post("/api/chats/general/messages", { author: "platform3", text: "hi", reply_to: 2 })).status, 400);
	assert.equal((await post("/api/chats/general/messages", { author: "platform3", text: "hi", reply_to: "1" })).status, 400);

	assert.equal((await post("/api/messages/1/reactions", { author: "platform3", emoji: "😂" })).status, 200);
	assert.equal((await post("/api/messages/1/reactions", { author: "platform3", emoji: "🤦‍♂️" })).status, 200);
	const [message, replied] = await json("/api/chats/general/messages");
	assert.deepEqual(message.reactions, [{ author: "platform3", emoji: "🤦‍♂️" }]);
	assert.deepEqual([replied.reply_to, replied.reply_author, replied.reply_text], [1, "platform4", "7th time"]);
	const everywhere = await json("/api/messages?limit=10");
	assert.deepEqual(everywhere.map((m) => [m.id, m.chat]), [[1, "general"], [2, "ram-gate"], [3, "general"]]);
	assert.equal(everywhere[0].reactions.length, 1);
	assert.equal((await json("/api/messages?limit=1"))[0].id, 3);

	assert.equal((await post("/api/messages/1/reactions", { author: "platform3", emoji: "lol" })).status, 400);
	assert.equal((await post("/api/messages/1/reactions", { author: "platform2", emoji: "❤" })).status, 200);
	assert.equal((await post("/api/messages/99/reactions", { author: "platform3", emoji: "😂" })).status, 404);
	assert.equal((await post("/api/chats/general/messages", { author: "platform4" })).status, 400);
	assert.equal((await post("/api/chats/general/messages", { author: "bad name!", text: "hi" })).status, 400);
	assert.equal((await post("/api/chats/general/messages", { author: "x", text: "hi" }, "text/plain")).status, 415);

	const { port } = new URL(base);
	const [res] = await once(get({ host: "127.0.0.1", port, path: "/api/chats", headers: { host: "evil.example" } }), "response");
	assert.equal(res.statusCode, 403);
});
