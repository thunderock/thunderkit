// @ts-check
// A scripted OpenAI-compatible chat endpoint for OpenCode 2 end-to-end tests: it records every request and streams
// scripted replies. OpenCode names each new session through a separate title request, which gets its own reply.
import { createServer } from "node:http";

const TITLE_PROMPT = "You name conversations";

/** @typedef {{ method: string, path: string, body: any, kind: "chat" | "title" | "other" }} Recorded */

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

/** @param {string} text */
function chunks(text) {
  const created = Math.floor(Date.now() / 1000);
  return [
    { id: "scripted", object: "chat.completion.chunk", created, model: "m1", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
    { id: "scripted", object: "chat.completion.chunk", created, model: "m1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
  ];
}

/**
 * @param {{ port: number, reply?: (request: Recorded, chatIndex: number) => string }} options
 */
export async function startScriptedProvider({ port, reply = (_request, chatIndex) => `SCRIPTED-REPLY-${chatIndex}` }) {
  /** @type {Recorded[]} */
  const requests = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      /** @type {any} */ let body = null;
      try { body = raw === "" ? null : JSON.parse(raw); } catch { body = { unparsed: raw.slice(0, 2000) }; }
      const completion = req.method === "POST" && (req.url ?? "").endsWith("/chat/completions");
      /** @type {Recorded} */
      const recorded = { method: req.method ?? "", path: req.url ?? "", body, kind: completion ? (isTitle(body) ? "title" : "chat") : "other" };
      requests.push(recorded);
      if (!completion) {
        json(res, { object: "list", data: [{ id: "m1", object: "model", created: 0, owned_by: "scripted" }] });
        return;
      }
      const text = recorded.kind === "title" ? "Scripted session" : reply(recorded, requests.filter((r) => r.kind === "chat").length);
      if (body?.stream !== true) {
        json(res, { id: "scripted", object: "chat.completion", created: 0, model: "m1", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }] });
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      for (const chunk of chunks(text)) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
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
    chats: () => requests.filter((r) => r.kind === "chat"),
    titles: () => requests.filter((r) => r.kind === "title"),
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve(undefined));
    }),
  };
}
