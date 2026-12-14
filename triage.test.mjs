import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createApp } from "./server.mjs";

const manualReview = { status: "manual_review", topic: null, draft: null };

async function start(t, options) {
  const server = createApp(options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

async function post(base, body, expectedStatus = 200) {
  const reply = await fetch(`${base}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal: AbortSignal.timeout(2000),
  });
  assert.equal(reply.status, expectedStatus);
  return reply.json();
}

for (const [text, topic] of [
  ["Когда доставка?", "delivery"],
  ["Какая цена заказа?", "pricing"],
  ["Как с вами связаться?", "other"],
]) {
  test(`returns a ready draft for ${topic}`, async (t) => {
    const base = await start(t);
    const result = await post(base, JSON.stringify({ text }));
    assert.equal(result.status, "ready");
    assert.equal(result.topic, topic);
    assert.ok(result.draft.trim());
  });
}

test("rejects invalid input before calling the provider", async (t) => {
  let calls = 0;
  const base = await start(t, { classifyFn: () => { calls++; } });
  const bodies = [
    "", "{", "null", "[]", "123", '"hello"', "{}",
    ...["", " \t\n ", 123, null, [], {}].map((text) => JSON.stringify({ text })),
  ];
  for (const body of bodies) {
    assert.deepEqual(await post(base, body, 400), { status: "invalid_input" }, body);
  }
  assert.equal(calls, 0);
});

test("limits the JSON body to 1 MiB in bytes", async (t) => {
  const base = await start(t);
  const text = "я".repeat(500_000);
  const raw = JSON.stringify({ text });
  const body = raw + " ".repeat(1024 * 1024 - Buffer.byteLength(raw));
  assert.equal(Buffer.byteLength(body), 1024 * 1024);
  assert.equal((await post(base, body)).status, "ready");
  assert.deepEqual(await post(base, body + " ", 413), { status: "payload_too_large" });
});

for (const text of ["[timeout]", "[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
  test(`returns manual_review for ${text}`, async (t) => {
    const base = await start(t);
    const startTime = performance.now();
    assert.deepEqual(await post(base, JSON.stringify({ text })), manualReview);
    if (text === "[timeout]") assert.ok(performance.now() - startTime < 900);
  });
}

test("trims the draft and only returns allowed fields", async (t) => {
  const classifyFn = () => JSON.stringify({
    status: "override", topic: "other", draft: "  Ответ.  ", extra: true,
  });
  const base = await start(t, { classifyFn });
  assert.deepEqual(await post(base, '{"text":"?"}'), {
    status: "ready", topic: "other", draft: "Ответ.",
  });
});

test("rejects non-string provider output and invalid JSON values", async (t) => {
  const outputs = [
    { topic: "other", draft: "Ответ" }, "null", "[]", "123",
    '{"topic":["delivery"],"draft":"Ответ"}', '{"topic":"other","draft":1}',
    '{"topic":"other"}', '{"draft":"Ответ"}',
  ];
  const base = await start(t, { classifyFn: (text) => outputs[Number(text)] });
  for (const index of outputs.keys()) {
    assert.deepEqual(await post(base, JSON.stringify({ text: String(index) })), manualReview);
  }
});

test("aborts after 300 ms even if the provider ignores the signal", async (t) => {
  let signal;
  const base = await start(t, {
    classifyFn(text, options) {
      signal = options.signal;
      return new Promise(() => {});
    },
  });
  const startTime = performance.now();
  assert.deepEqual(await post(base, '{"text":"?"}'), manualReview);
  const elapsed = performance.now() - startTime;
  assert.ok(elapsed >= 250 && elapsed < 900, `elapsed: ${elapsed} ms`);
  assert.equal(signal.aborted, true);
});

test("trims surrounding whitespace in text before calling the provider", async (t) => {
  let receivedText = null;
  const base = await start(t, {
    classifyFn(text) {
      receivedText = text;
      return JSON.stringify({ topic: "pricing", draft: "Уточним стоимость." });
    },
  });
  const result = await post(base, JSON.stringify({ text: "  Какая цена?  \n" }));
  assert.equal(receivedText, "Какая цена?");
  assert.equal(result.status, "ready");
});

test("aborts provider signal when client disconnects mid-request", async (t) => {
  let providerSignal;
  let aborted;
  const abortedPromise = new Promise((resolve) => { aborted = resolve; });
  const base = await start(t, {
    timeoutMs: 2000,
    classifyFn(text, { signal }) {
      providerSignal = signal;
      signal.addEventListener("abort", () => aborted(true), { once: true });
      return new Promise(() => {});
    },
  });

  const clientController = new AbortController();
  const req = fetch(`${base}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "Заявка" }),
    signal: clientController.signal,
  });

  await new Promise((r) => setTimeout(r, 40));
  clientController.abort();
  await assert.rejects(req, { name: "AbortError" });
  const wasAborted = await Promise.race([
    abortedPromise,
    new Promise((r) => setTimeout(() => r(false), 500)),
  ]);
  assert.equal(wasAborted, true);
  assert.equal(providerSignal.aborted, true);
});

test("serves the page and returns 404 for unknown paths and methods", async (t) => {
  const base = await start(t);
  const page = await fetch(`${base}/?test=1`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /^text\/html/);
  assert.match(await page.text(), /<textarea id="message"/);
  for (const path of ["/unknown", "/api/triage"]) {
    const reply = await fetch(base + path);
    assert.equal(reply.status, 404);
    assert.deepEqual(await reply.json(), { status: "not_found" });
  }
});
