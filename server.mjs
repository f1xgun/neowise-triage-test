import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { classify } from "./mock-ai.mjs";

const html = await readFile(new URL("./index.html", import.meta.url));
const maxBodyBytes = 1024 * 1024;
const allowedTopics = new Set(["delivery", "pricing", "other"]);
const manualReview = Object.freeze({ status: "manual_review", topic: null, draft: null });

class BodyTooLargeError extends Error {}

function json(response, status, body) {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateAiResult(raw) {
  if (typeof raw !== "string") return manualReview;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return manualReview;
  }
  if (
    !isPlainObject(parsed) ||
    typeof parsed.topic !== "string" ||
    !allowedTopics.has(parsed.topic) ||
    typeof parsed.draft !== "string" ||
    !parsed.draft.trim()
  ) {
    return manualReview;
  }
  return { status: "ready", topic: parsed.topic, draft: parsed.draft.trim() };
}

async function readJsonBody(request) {
  const contentLength = Number(request.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
    request.resume();
    throw new BodyTooLargeError();
  }
  const chunks = [];
  let size = 0;
  // Keep the socket open long enough to send 413 even for chunked uploads.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      request.resume();
      throw new BodyTooLargeError();
    }
    chunks.push(chunk);
  }
  const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
  return JSON.parse(buffer.toString("utf8"));
}

async function runTriage(text, { classifyFn, timeoutMs, response }) {
  const controller = new AbortController();
  const onClose = () => {
    if (!response.writableEnded) controller.abort();
  };
  response.once("close", onClose);

  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutMs);
    timer.unref?.();
  });

  try {
    const raw = await Promise.race([classifyFn(text, { signal: controller.signal }), timeout]);
    return validateAiResult(raw);
  } catch {
    return manualReview;
  } finally {
    clearTimeout(timer);
    response.off("close", onClose);
  }
}

async function handleTriage(request, response, { classifyFn, timeoutMs }) {
  let body;
  try {
    body = await readJsonBody(request);
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return json(response, 413, { status: "payload_too_large" });
    }
    return json(response, 400, { status: "invalid_input" });
  }

  if (!isPlainObject(body) || typeof body.text !== "string" || !body.text.trim()) {
    return json(response, 400, { status: "invalid_input" });
  }

  const result = await runTriage(body.text.trim(), { classifyFn, timeoutMs, response });
  return json(response, 200, result);
}

export function createApp({ classifyFn = classify, timeoutMs = 300 } = {}) {
  return createServer((request, response) => {
    let pathname;
    try {
      pathname = new URL(request.url, "http://127.0.0.1").pathname;
    } catch {
      return json(response, 404, { status: "not_found" });
    }

    if (request.method === "GET" && pathname === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return response.end(html);
    }

    if (request.method === "POST" && pathname === "/api/triage") {
      handleTriage(request, response, { classifyFn, timeoutMs }).catch(() => {
        json(response, 500, { status: "server_error" });
      });
      return;
    }

    return json(response, 404, { status: "not_found" });
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  createApp().listen(Number(process.env.PORT || 3000), "127.0.0.1");
}
