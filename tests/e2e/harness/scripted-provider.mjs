// @ts-check
// A scripted OpenAI-compatible chat endpoint for OpenCode 2 end-to-end tests: it records every request and answers
// each chat request with a scripted reply, streamed as text or as one tool call, or with an error response, or leaves it
// stalled: no answer until the client goes away or the provider closes. OpenCode names each new session through a
// separate title request, which gets its own reply.
import { createServer } from "node:http";

const TITLE_PROMPT = "You name conversations";

/**
 * The scripted model as an OpenCode 2 provider configuration declares it (`providers.scripted.models`): `m1`, with a
 * `high` variant whose requests carry `scripted_variant: "high"` in their body, so a test can tell the variant a
 * recorded request used.
 */
export const SCRIPTED_MODELS = { m1: { name: "m1", variants: [{ id: "high", body: { scripted_variant: "high" } }] } };

/**
 * A recorded request; a stalled one is marked `stalled`, and `aborted` once its client went away before an answer.
 * @typedef {{ method: string, path: string, body: any, kind: "chat" | "title" | "other", stalled?: boolean, aborted?: boolean }} Recorded
 */
/**
 * A reply: text, one call of a tool with its input, a stall, or an error response (the HTTP status and the message an
 * OpenAI-compatible endpoint sends, with any response headers it adds, such as `retry-after-ms`); `delayMs` holds the
 * answer back that long. `usage` sets the token counts the reply reports (by default 3 prompt and 2 completion tokens).
 * @typedef {{ text?: string, tool?: string, input?: unknown, stall?: boolean, error?: { status: number, message: string, headers?: Record<string, string> }, delayMs?: number, usage?: { prompt_tokens: number, completion_tokens: number } }} Reply
 */

/** @param {any} body */
function isTitle(body) {
  const first = Array.isArray(body?.messages) ? body.messages[0] : undefined;
  const content = typeof first?.content === "string" ? first.content : JSON.stringify(first?.content ?? "");
  return first?.role === "system" && content.includes(TITLE_PROMPT);
}

/** @param {import("node:http").ServerResponse} res @param {unknown} value */
function json(res, value) {
  const body = JSON.stringify(value);
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

/**
 * A scenario's replies in order: the n-th chat request gets the n-th reply, and requests after the last one get
 * a closing text.
 * @param {readonly Reply[]} replies @returns {(request: Recorded, chatIndex: number) => Reply}
 */
export function scenarioReplies(replies) {
  return (_request, chatIndex) => replies[chatIndex - 1] ?? { text: "Scenario finished." };
}

/**
 * The completion for one reply, streamed as chunks or as one response body.
 * @param {Reply} reply @param {number} chatIndex @param {boolean} stream
 */
function completion(reply, chatIndex, stream) {
  const head = { id: "scripted", created: Math.floor(Date.now() / 1000), model: "m1" };
  const usage = reply.usage === undefined ? { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } : { ...reply.usage, total_tokens: reply.usage.prompt_tokens + reply.usage.completion_tokens };
  const call = { id: `call_${chatIndex}`, type: "function", function: { name: reply.tool, arguments: JSON.stringify(reply.input ?? {}) } };
  const finish = reply.tool === undefined ? "stop" : "tool_calls";
  if (!stream) {
    const message = reply.tool === undefined ? { role: "assistant", content: reply.text ?? "" } : { role: "assistant", content: null, tool_calls: [call] };
    return { ...head, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finish }], usage };
  }
  const delta = reply.tool === undefined ? { role: "assistant", content: reply.text ?? "" } : { role: "assistant", tool_calls: [{ index: 0, ...call }] };
  return [
    { ...head, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] },
    { ...head, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: finish }], usage },
  ];
}

/**
 * Plain text replies are the default; `replies` plays a scenario instead, and `reply` scripts each chat request
 * (a string is a text reply).
 * @param {{ port: number, replies?: readonly Reply[], reply?: (request: Recorded, chatIndex: number) => string | Reply }} options
 */
export async function startScriptedProvider({ port, replies, reply = replies ? scenarioReplies(replies) : (_request, chatIndex) => `SCRIPTED-REPLY-${chatIndex}` }) {
  /** @type {Recorded[]} */
  const requests = [];
  const chats = () => requests.filter((r) => r.kind === "chat");
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", async () => {
      /** @type {any} */ let body = null;
      try { body = raw === "" ? null : JSON.parse(raw); } catch { body = { unparsed: raw.slice(0, 2000) }; }
      const isCompletion = req.method === "POST" && (req.url ?? "").endsWith("/chat/completions");
      /** @type {Recorded} */
      const recorded = { method: req.method ?? "", path: req.url ?? "", body, kind: isCompletion ? (isTitle(body) ? "title" : "chat") : "other" };
      requests.push(recorded);
      if (!isCompletion) {
        json(res, { object: "list", data: [{ id: "m1", object: "model", created: 0, owned_by: "scripted" }] });
        return;
      }
      const chatIndex = chats().length;
      const scripted = recorded.kind === "title" ? "Scripted session" : reply(recorded, chatIndex);
      const answer = typeof scripted === "string" ? { text: scripted } : scripted;
      if (answer.stall === true) {
        // Stalled: nothing is sent, so the request stays open until the client goes away.
        recorded.stalled = true;
        res.once("close", () => { if (!res.writableEnded) recorded.aborted = true; });
        return;
      }
      if (typeof answer.delayMs === "number" && answer.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, answer.delayMs));
      if (answer.error !== undefined) {
        const payload = JSON.stringify({ error: { message: answer.error.message, type: "invalid_request_error", code: null } });
        res.writeHead(answer.error.status, { ...answer.error.headers, "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
        res.end(payload);
        return;
      }
      if (body?.stream !== true) {
        json(res, completion(answer, chatIndex, false));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      for (const chunk of /** @type {object[]} */ (completion(answer, chatIndex, true))) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(undefined));
  });
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    chats,
    titles: () => requests.filter((r) => r.kind === "title"),
    stalled: () => requests.filter((r) => r.stalled === true),
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve(undefined));
    }),
  };
}
