// @ts-check
// oh-my-openagent's MCP servers as OpenCode 2 servers: each 1.x entry becomes an OpenCode 2 server configuration outside
// Code Mode (`enabled: false` as `disabled: true`, OAuth settings and the timeout in OpenCode 2's shape), fields with no
// OpenCode 2 destination are reported once, and a server OpenCode's configuration already defines keeps that
// definition.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerMcpServers, v2Server } from "../../opencode/bridge/mcp.js";

/**
 * A plugin context whose MCP editor starts each rebuild from OpenCode's configured servers, as OpenCode does, and
 * runs the bridge's edit `rebuilds` times.
 * @param {Record<string, any>} configured @param {number} [rebuilds]
 */
function mcpContext(configured, rebuilds = 2) {
  /** @type {Map<string, any>} */
  let servers = new Map();
  const ctx = {
    mcp: {
      transform: async (/** @type {(editor: any) => void} */ edit) => {
        for (let run = 0; run < rebuilds; run += 1) {
          servers = new Map(Object.entries(structuredClone(configured)));
          edit({ get: (/** @type {string} */ name) => servers.get(name), set: (/** @type {string} */ name, /** @type {any} */ config) => servers.set(name, config) });
        }
      },
    },
  };
  return { ctx, servers: () => Object.fromEntries(servers) };
}

/** oh-my-openagent's four servers, as its `config` hook returned them when recorded with 5.1.164 (paths shortened). */
const OMO_SERVERS = {
  websearch: { type: "remote", url: "https://mcp.exa.ai/mcp?tools=web_search_exa", enabled: true, oauth: false },
  context7: { type: "remote", url: "https://mcp.context7.com/mcp", enabled: true, oauth: false },
  grep_app: { type: "remote", url: "https://mcp.grep.app", enabled: true, oauth: false },
  lsp: { type: "local", command: ["/bin/node", "/omo/packages/lsp-daemon/dist/cli.js", "mcp"], enabled: true, cwd: "/work", environment: { LSP_TOOLS_MCP_CWD: "/work" } },
};

test("a local 1.x entry becomes an OpenCode 2 server outside Code Mode, and enabled: false becomes disabled: true", () => {
  assert.deepEqual(v2Server(OMO_SERVERS.lsp), {
    server: { type: "local", command: ["/bin/node", "/omo/packages/lsp-daemon/dist/cli.js", "mcp"], cwd: "/work", environment: { LSP_TOOLS_MCP_CWD: "/work" }, codemode: false },
    unmapped: [],
  });
  assert.deepEqual(v2Server({ type: "local", command: ["server"], enabled: false }), { server: { type: "local", command: ["server"], disabled: true, codemode: false }, unmapped: [] });
});

test("a remote 1.x entry keeps its url, headers and oauth: false, and its OAuth settings take OpenCode 2's names", () => {
  assert.deepEqual(v2Server(OMO_SERVERS.websearch), { server: { type: "remote", url: "https://mcp.exa.ai/mcp?tools=web_search_exa", oauth: false, codemode: false }, unmapped: [] });
  const entry = {
    type: "remote", url: "https://mcp.example/mcp", headers: { "x-key": "synthetic" }, enabled: false,
    oauth: { clientId: "id", clientSecret: "secret", scope: "read", callbackPort: 19877, redirectUri: "http://127.0.0.1:19877/cb" },
  };
  assert.deepEqual(v2Server(entry), {
    server: {
      type: "remote", url: "https://mcp.example/mcp", headers: { "x-key": "synthetic" },
      oauth: { client_id: "id", client_secret: "secret", scope: "read", callback_port: 19877, redirect_uri: "http://127.0.0.1:19877/cb" },
      disabled: true, codemode: false,
    },
    unmapped: [],
  });
});

test("the 1.x timeout, which bounded start, tool listing and each call, sets all three OpenCode 2 timeouts", () => {
  assert.deepEqual(v2Server({ type: "local", command: ["server"], timeout: 8000 }).server?.timeout, { startup: 8000, catalog: 8000, execution: 8000 });
});

test("fields with no OpenCode 2 destination are returned, and an entry of another type has no OpenCode 2 form", () => {
  const { server, unmapped } = v2Server({ type: "remote", url: "https://mcp.example/mcp", retries: 3, oauth: { clientId: "id", tokenUrl: "https://auth.example" } });
  assert.deepEqual(server, { type: "remote", url: "https://mcp.example/mcp", oauth: { client_id: "id" }, codemode: false });
  assert.deepEqual(unmapped, ["retries", "oauth.tokenUrl"]);
  assert.deepEqual(v2Server({ type: "sse", url: "https://mcp.example/sse" }), { server: undefined, unmapped: [] });
  assert.deepEqual(v2Server({ enabled: false }), { server: undefined, unmapped: [] });
});

test("every server is added outside Code Mode, and one OpenCode's configuration defines keeps that definition, reported once", async () => {
  const user = { websearch: { type: "remote", url: "https://user.example/mcp", disabled: true } };
  const { ctx, servers } = mcpContext(user);
  /** @type {string[]} */
  const logged = [];
  await registerMcpServers(ctx, OMO_SERVERS, (message) => logged.push(message));
  const after = servers();
  assert.deepEqual(after.websearch, user.websearch, "the configuration's websearch is kept as it is");
  for (const name of ["context7", "grep_app", "lsp"]) {
    assert.equal(after[name].codemode, false, `${name} is outside Code Mode`);
    assert.equal(after[name].type, OMO_SERVERS[/** @type {keyof typeof OMO_SERVERS} */ (name)].type);
  }
  assert.equal(after.grep_app.url, "https://mcp.grep.app");
  assert.deepEqual(logged, [
    "kept the OpenCode configuration's MCP server websearch; oh-my-openagent's websearch is not registered",
    "registered 3 oh-my-openagent MCP servers outside Code Mode: context7, grep_app, lsp",
  ], "two rebuilds, each line once");
});

test("fields with no destination are logged once with their server counts; an entry with no OpenCode 2 form is logged, never set", async () => {
  const { ctx, servers } = mcpContext({});
  /** @type {string[]} */
  const logged = [];
  const entries = {
    one: { type: "local", command: ["one"], retries: 1 },
    two: { type: "remote", url: "https://two.example/mcp", retries: 2 },
    three: { type: "sse", url: "https://three.example/sse" },
  };
  await registerMcpServers(ctx, entries, (message) => logged.push(message));
  assert.deepEqual(Object.keys(servers()), ["one", "two"]);
  assert.deepEqual(logged, [
    "oh-my-openagent's MCP server three has no OpenCode 2 form (type sse); not registered",
    "oh-my-openagent MCP server fields with no OpenCode 2 destination: retries (2 servers)",
    "registered 2 oh-my-openagent MCP servers outside Code Mode: one, two",
  ]);
});
