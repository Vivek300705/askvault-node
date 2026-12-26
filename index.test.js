import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, test } from "node:test";
import { AskVault, AskVaultError, verifyWebhook } from "./index.js";

const apiKey = "ak_test";
let server;
afterEach(() => (server?.closeAllConnections?.(), server?.close()));

/** A stand-in that answers with each step in turn. A step is [status, body], a list of chunks to stream, or "lost". */
async function start(...steps) {
  const seen = [];
  server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: raw && JSON.parse(raw) });
    const step = steps[Math.min(seen.length, steps.length) - 1];
    if (step === "lost") return req.socket.destroy();
    if (step.chunks) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const chunk of step.chunks) {
        res.write(chunk);
        await new Promise((go) => setTimeout(go, 15)); // so that the pieces arrive apart
      }
      return step.breaks ? req.socket.destroy() : res.end();
    }
    res.writeHead(step[0], { "x-request-id": "req_1" }).end(JSON.stringify(step[1]));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  return { seen, vault: new AskVault({ apiKey, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, timeout: 2000, retryBase: 1 }) };
}
const answer = { answer: "14 days.", sources: [], tokens_used: 4, query_id: "msg_1", conversation_id: null };
const collect = async (frames) => {
  const all = [];
  for await (const frame of frames) all.push(frame);
  return all;
};

test("asks a question, and repeats it after a server error or the per-minute limit", async () => {
  const { vault, seen } = await start([503, { detail: "Busy" }], [429, { detail: "Per-minute rate limit exceeded (60/min). Try again shortly." }], [200, answer]);
  assert.deepEqual(await vault.query({ query: "Refunds?", session_id: "user_1" }), answer);
  assert.equal(seen.length, 3);
  assert.deepEqual([seen[2].method, seen[2].url, seen[2].headers.authorization, seen[2].body], ["POST", "/v1/query", "Bearer ak_test", { query: "Refunds?", session_id: "user_1" }]);
});

test("a lost answer, a used-up quota and a 402 are not asked again", async () => {
  let run = await start("lost");
  await assert.rejects(run.vault.query({ query: "Hi" }), { code: "no_answer", status: undefined });
  assert.equal(run.seen.length, 1);
  server.close();
  run = await start([429, { detail: "Monthly message quota used up." }]);
  await assert.rejects(run.vault.query({ query: "Hi" }), { status: 429, detail: "Monthly message quota used up.", requestId: "req_1" });
  assert.equal(run.seen.length, 1);
  server.close();
  run = await start([402, { detail: { error_code: "messages_exhausted", message: "No credits left" } }]);
  await assert.rejects(run.vault.ask({ message: "Hi" }), { status: 402, code: "messages_exhausted", message: "No credits left" });
  assert.equal(run.seen.length, 1);
});

test("a stream is put together again when a letter or a line is cut in two", async () => {
  const bytes = Buffer.from(
    'data: {"event":"status","stage":"search","text":"Searching…"}\n\ndata: {"token":"Café ","done":false}\n\ndata: {"token":"opens","done":false}\n\n' +
      'data: {"token":"","done":true,"sources":[],"message_id":"msg_1"}\n\ndata: {"event":"suggestions","items":["When?"]}\n\n',
  );
  const cut = bytes.indexOf(Buffer.from("é")) + 1; // in the middle of the letter
  const { vault } = await start({ chunks: [bytes.subarray(0, 9), bytes.subarray(9, cut), bytes.subarray(cut)] });
  const frames = await collect(vault.stream({ query: "When?" }));
  assert.equal(frames.map((f) => f.token ?? "").join(""), "Café opens");
  assert.equal(frames.length, 5);
  assert.equal(frames[4].event, "suggestions");
});

test("an error frame and an answer that breaks off are errors, not short answers", async () => {
  let { vault } = await start({ chunks: ['data: {"token":"Our ","done":false}\n\n', 'data: {"error":"The service is busy. Please try again.","done":true}\n\n'] });
  await assert.rejects(collect(vault.stream({ query: "Hi" })), { code: "stream_error", message: "The service is busy. Please try again." });
  server.close();
  for (const breaks of [true, false]) {
    ({ vault } = await start({ chunks: ['data: {"token":"Our ","done":false}\n\n'], breaks }));
    await assert.rejects(collect(vault.stream({ query: "Hi" })), { code: "cut_off" });
    server.close();
  }
});

test("the conversation calls send what the docs say", async () => {
  const { vault, seen } = await start([200, {}]);
  await vault.escalate("conv_1", "wants a person");
  await vault.rate("conv_1", 5);
  await vault.resolve("conv_1", false);
  await vault.capabilities();
  assert.deepEqual(
    seen.map((r) => [r.method, r.url, r.body]),
    [
      ["POST", "/v1/agent/escalate", { conversation_id: "conv_1", reason: "wants a person" }],
      ["POST", "/v1/agent/csat", { conversation_id: "conv_1", score: 5 }],
      ["POST", "/v1/agent/resolve", { conversation_id: "conv_1", resolved: false }],
      ["GET", "/v1/agent/capabilities", ""],
    ],
  );
});

test("a webhook passes only when it is signed, untouched and fresh", () => {
  const raw = '{"event":"lead.captured","timestamp":"2026-11-01T13:42:11.123Z","data":{"lead_id":"lead_1"}}';
  const sign = (at, body = raw) => ({ "x-askvault-timestamp": String(at), "x-askvault-signature": `sha256=${createHmac("sha256", "s3cret").update(`${at}.${body}`).digest("hex")}` });
  const now = Math.floor(Date.now() / 1000);
  assert.equal(verifyWebhook(raw, sign(now), "s3cret").data.lead_id, "lead_1");
  assert.equal(verifyWebhook(Buffer.from(raw), new Headers(sign(now)), "s3cret").event, "lead.captured");
  for (const [body, headers, secret] of [[raw + " ", sign(now), "s3cret"], [raw, sign(now), "other"], [raw, sign(now - 3600), "s3cret"], [raw, {}, "s3cret"], [raw, { ...sign(now), "x-askvault-signature": "sha256=ab" }, "s3cret"]])
    assert.throws(() => verifyWebhook(body, headers, secret), AskVaultError);
  assert.throws(() => verifyWebhook(raw, sign(now), ""), TypeError);
});

test("a key that would break the header is refused without repeating it", () => {
  assert.throws(() => new AskVault({ apiKey: "ak_secret\n" }), (error) => error instanceof TypeError && !error.message.includes("secret"));
});
