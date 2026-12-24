// @ts-check
// A local MCP server for end-to-end tests, over stdio (one JSON-RPC message per line, MCP's 2025-06-18 handshake). It
// offers one tool, named by MCP_STUB_TOOL, whose result is fixed text; OpenCode configures it as a `local` server with
// `protocol: "legacy"`.
import { createInterface } from "node:readline";

const tool = process.env.MCP_STUB_TOOL ?? "search";

/** @param {unknown} message */
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

/** @param {any} request */
function answer(request) {
  switch (request.method) {
    case "initialize":
      return { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mcp-stub", version: "1.0.0" } };
    case "ping":
      return {};
    case "tools/list":
      return { tools: [{ name: tool, description: "Search code (test stub).", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } }] };
    case "tools/call":
      return { content: [{ type: "text", text: `${tool}: no matches` }] };
    default:
      return undefined;
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  /** @type {any} */
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const result = answer(request);
  send(result === undefined ? { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: `Method not found: ${request.method}` } } : { jsonrpc: "2.0", id: request.id, result });
});
