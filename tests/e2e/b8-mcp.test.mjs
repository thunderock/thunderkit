// @ts-check
// oh-my-openagent's MCP servers through the bridge. With only Thunderkit installed:
// - `opencode mcp list` lists every server oh-my-openagent's `config` hook returns: websearch, context7, grep_app and
//   lsp (the three on the internet are checked by name, never by connection status);
// - with websearch in oh-my-openagent's disabled list, its hook returns the other three, and only they are listed;
// - a server OpenCode's own configuration defines under one of those names keeps that definition: a disabled
//   websearch is listed as disabled, and the server log names it kept;
// - the model is offered every tool of the connected lsp server as a direct tool, not through Code Mode;
// - OpenCode 2 names an MCP tool `<server>_<tool>`, as OpenCode 1.x did, so oh-my-openagent's rules for them hold:
//   with a local grep_app server from OpenCode's configuration, the agent oh-my-openagent allows grep_app's tools is
//   offered its tool and oh-my-openagent's default agent is not;
// - test sandboxes leave oh-my-openagent's servers on the internet off unless a test lists its own disabled servers.
//
// The reference for oh-my-openagent's servers, tool rules and agents is its own `config` hook, run against the
// installed package in the server's Bun runtime (the OpenCode binary runs scripts with BUN_BE_BUN=1), with the same
// home and project. The reference for the lsp server's tools is what it lists over MCP, started as oh-my-openagent
// configures it.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { REMOTE_MCP_SERVERS, createSandbox, opencodeBinary, sandboxEnv, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b8-mcp.json"), "utf8"));
const stub = join(repo, "tests/e2e/harness/mcp-stub.mjs");
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const REGISTERED = /\[thunderkit\] registered (\d+) oh-my-openagent MCP servers outside Code Mode(?:: ([^\n]*))?/;
const KEPT = /\[thunderkit\] kept the OpenCode configuration's MCP server (\S+);/g;

/** Runs oh-my-openagent's `config` hook through the installed bridge's loader and writes what the test compares. */
const DRIVER = `
const { loadOmo } = await import(process.env.BRIDGE + "/load-omo.js");
const { v1Input } = await import(process.env.BRIDGE + "/v1-input.js");
const omo = await loadOmo(v1Input({ location: { directory: process.env.WORK } }, () => {}), () => {});
const config = { agent: {}, command: {}, mcp: {}, provider: {} };
await omo.hooks.config(config);
const permissions = Object.fromEntries(Object.entries(config.agent).map(([id, agent]) => [id, agent.permission ?? {}]));
await Bun.write(process.env.OUT, JSON.stringify({ mcp: config.mcp, tools: config.tools, default_agent: config.default_agent, permissions }));
await omo.dispose();
process.exit(0);
`;

/** OpenCode's tool name for an MCP server's tool: both names with characters other than letters, digits, _ and - as _. */
const toolName = (/** @type {string} */ server, /** @type {string} */ tool) => `${server}_${tool}`.replace(/[^a-zA-Z0-9_-]/g, "_");

/** @type {any} */ let run = {};

/**
 * oh-my-openagent's user configuration: every agent and category on the scripted model, with the given disabled MCP
 * servers. @param {readonly string[]} disabled
 */
const omoConfig = (disabled) => ({
  agents: Object.fromEntries(scenario.agents.map((/** @type {string} */ name) => [name, { model: scenario.model }])),
  categories: Object.fromEntries(scenario.categories.map((/** @type {string} */ name) => [name, { model: scenario.model }])),
  "[opencode]": { disabled_mcps: disabled },
});

/** @param {readonly string[]} disabled */
function writeOmoConfig(disabled) {
  writeFileSync(join(run.sandbox.home, ".omo", "omo.jsonc"), `${JSON.stringify(omoConfig(disabled), null, 2)}\n`);
}

/** @param {Record<string, unknown>} servers MCP servers for OpenCode's own configuration */
function writeOpencodeServers(servers) {
  const file = join(run.sandbox.config, "opencode", "opencode.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, `${JSON.stringify({ ...config, mcp: { servers } }, null, 2)}\n`);
}

/** oh-my-openagent's `config` hook output for the sandbox as it is now. @param {string} label */
function omoReference(label) {
  const entry = run.server.log().match(/msg="loading plugin" id=\S+ entrypoint=file:\/\/(\S+)/)[1];
  const dirs = Object.fromEntries(["data", "cache", "state", "tmp"].map((name) => [name, join(run.scratch, `${label}-${name}`)]));
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const driver = join(run.scratch, "omo-mcp.mjs");
  writeFileSync(driver, DRIVER);
  const out = join(run.scratch, `${label}-omo.json`);
  const reference = spawnSync(opencodeBinary(), [driver], {
    cwd: run.sandbox.work, encoding: "utf8", timeout: 120_000,
    env: { ...sandboxEnv({ ...run.sandbox, ...dirs }, "unused"), BUN_BE_BUN: "1", BRIDGE: join(dirname(entry), "bridge"), WORK: run.sandbox.work, OUT: out },
  });
  assert.equal(reference.status, 0, reference.stderr);
  return JSON.parse(readFileSync(out, "utf8"));
}

/**
 * The servers `opencode mcp list --server` prints, one per line as `<mark> <name> <status>[: <error>]`.
 * @returns {Map<string, string>} name to status
 */
function mcpList() {
  const listing = spawnSync(opencodeBinary(), ["mcp", "list", "--server", run.server.url], { cwd: run.sandbox.work, encoding: "utf8", timeout: 120_000, env: sandboxEnv(run.sandbox, run.server.password) });
  assert.equal(listing.status, 0, listing.stderr);
  /** @type {Map<string, string>} */
  const listed = new Map();
  for (const line of listing.stdout.split("\n")) {
    const match = line.match(/^\s*\S+\s+(\S+)\s+([a-z_]+)/);
    if (match) listed.set(match[1], match[2]);
  }
  run.listings.push(listing.stdout);
  return listed;
}

/** Wait until none of the named servers is pending in OpenCode's MCP status. @param {readonly string[]} names */
async function settled(names) {
  const client = connect(run.server);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const servers = (await client.request("GET", "/api/mcp")).data;
    const pending = names.filter((name) => (servers.find((/** @type {any} */ server) => server.name === name)?.status.status ?? "pending") === "pending");
    if (pending.length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`MCP servers still pending after 60 s: ${names.join(", ")}`);
}

/**
 * The tools an MCP server lists, asked over stdio as an MCP client asks: initialize, then tools/list.
 * @param {{ command: string[], cwd?: string, environment?: Record<string, string> }} server @param {Record<string, string>} env
 * @returns {Promise<string[]>}
 */
function serverTools(server, env) {
  return new Promise((resolve, reject) => {
    const [command, ...args] = server.command;
    const child = spawn(command, args, { cwd: server.cwd, env: { ...env, ...server.environment }, stdio: ["pipe", "pipe", "ignore"] });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${command} did not list its tools within 30 s`));
    }, 30_000);
    let buffer = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        const message = line.trim() === "" ? undefined : JSON.parse(line);
        if (message?.id !== 2) continue;
        clearTimeout(timer);
        child.kill();
        resolve(message.result.tools.map((/** @type {any} */ tool) => tool.name));
      }
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    const send = (/** @type {Record<string, unknown>} */ message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "thunderkit-e2e", version: "1.0.0" } } });
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/list", params: {} });
  });
}

/**
 * Start the server in the sandbox as it is now, wait for the bridge's MCP registration, and record the reference, the
 * server log since this start and what `opencode mcp list` shows once the named local servers settled.
 * @param {string} label @param {readonly string[]} local
 */
async function serve(label, local) {
  const offset = run.server === undefined ? 0 : run.server.log().length;
  run.server = await startServer(run.sandbox, { port: base + 2 });
  const log = () => run.server.log().slice(offset);
  await waitForLog(log, LOADED, 600_000);
  const registered = await waitForLog(log, REGISTERED, 60_000);
  const reference = omoReference(label);
  await settled(local);
  return { reference, registered, listed: mcpList(), log };
}

before(async () => {
  run.listings = [];
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b8-mcp-"));
  run.provider = await startScriptedProvider({ port: base });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url, omo: omoConfig([]) });
  // Every server oh-my-openagent configures.
  run.all = await serve("all", ["lsp"]);
  await run.server.stop();
  // websearch in oh-my-openagent's disabled list.
  writeOmoConfig(["websearch"]);
  run.withoutWebsearch = await serve("without-websearch", ["lsp"]);
  await run.server.stop();
  // OpenCode's configuration defines websearch, disabled, and grep_app, as a local server; context7 is in
  // oh-my-openagent's disabled list, so no server on the internet is reached.
  writeOmoConfig(["context7"]);
  writeOpencodeServers({
    websearch: scenario.configured.websearch,
    grep_app: { ...scenario.configured.grep_app, command: [process.execPath, stub], environment: { MCP_STUB_TOOL: scenario.stubTool } },
  });
  run.configured = await serve("configured", ["lsp", "grep_app"]);
  const lsp = run.configured.reference.mcp.lsp;
  run.lspTools = await serverTools(lsp, sandboxEnv(run.sandbox, "unused"));
  // One session of the agent oh-my-openagent allows grep_app's tools, and one of its default agent.
  run.allowed = Object.entries(run.configured.reference.permissions).find(([, permission]) => permission["grep_app_*"] === "allow")?.[0];
  const client = connect(run.server);
  const stream = client.events();
  run.stream = stream;
  await stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  /** @type {Record<string, any[]>} */
  run.requests = {};
  for (const [key, agent] of [["allowed", run.allowed], ["default", undefined]]) {
    const session = (await client.createSession(agent === undefined ? {} : { agent })).data;
    const before = run.provider.chats().length;
    await client.prompt(session.id, scenario.prompt);
    await client.waitIdle(session.id, stream);
    run.requests[key] = run.provider.chats().slice(before);
  }
  await stream.close();
});

after(async () => {
  await run.stream?.close();
  await run.server?.stop();
  await run.provider?.close();
  await run.registry?.close();
  if (process.env.THUNDERKIT_E2E_KEEP === undefined) {
    for (const path of [run.sandbox?.root, run.scratch]) if (path) rmSync(path, { recursive: true, force: true });
  }
});

/** @param {any} content */
const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((/** @type {any} */ part) => part.text ?? "").join(""));
/** The names of the tools a recorded chat request offers. @param {any} chat */
const offered = (chat) => (chat.body.tools ?? []).map((/** @type {any} */ tool) => tool.function?.name);

test("opencode mcp list lists every server oh-my-openagent's config hook returns", (t) => {
  const names = Object.keys(run.all.reference.mcp);
  t.diagnostic(`oh-my-openagent's servers: ${names.join(", ")}`);
  t.diagnostic(`opencode mcp list:\n${run.listings[0]}`);
  for (const name of scenario.servers) assert.ok(names.includes(name), `oh-my-openagent configures ${name}`);
  for (const name of names) assert.ok(run.all.listed.has(name), `${name} is listed`);
  assert.equal(Number(run.all.registered[1]), names.length, "the server log counts every server");
  assert.deepEqual(run.all.registered[2].split(", "), names);
  assert.doesNotMatch(run.all.log().match(/oh-my-openagent configuration not bridged: (.*)/)?.[1] ?? "", /\bmcp\b/);
});

test("with websearch in oh-my-openagent's disabled list, the other three are listed and websearch is not", (t) => {
  const names = Object.keys(run.withoutWebsearch.reference.mcp);
  t.diagnostic(`opencode mcp list:\n${run.listings[1]}`);
  assert.deepEqual(names.toSorted(), scenario.servers.filter((/** @type {string} */ name) => name !== "websearch").toSorted(), "oh-my-openagent leaves websearch out");
  for (const name of names) assert.ok(run.withoutWebsearch.listed.has(name), `${name} is listed`);
  assert.ok(!run.withoutWebsearch.listed.has("websearch"), "websearch is not listed");
});

test("a server OpenCode's configuration defines keeps that definition: a disabled websearch is listed as disabled and the log names it kept", (t) => {
  const { reference, listed, registered, log } = run.configured;
  t.diagnostic(`opencode mcp list:\n${run.listings[2]}`);
  assert.ok("websearch" in reference.mcp && "grep_app" in reference.mcp && !("context7" in reference.mcp), "oh-my-openagent returns websearch and grep_app, not context7");
  assert.equal(listed.get("websearch"), "disabled");
  assert.equal(listed.get("grep_app"), "connected", "OpenCode's own grep_app, the local server, is connected");
  assert.ok(!listed.has("context7"), "context7 is not listed");
  assert.deepEqual([...log().matchAll(KEPT)].map((match) => match[1]).toSorted(), ["grep_app", "websearch"]);
  assert.equal(registered[0], "[thunderkit] registered 1 oh-my-openagent MCP servers outside Code Mode: lsp");
});

test("the model is offered every tool of the connected lsp server as a direct tool, not through Code Mode", (t) => {
  assert.equal(run.configured.listed.get("lsp"), "connected");
  const chat = run.requests.default[0];
  const tools = offered(chat);
  t.diagnostic(`lsp server tools: ${run.lspTools.join(", ")}`);
  t.diagnostic(`offered: ${tools.join(", ")}`);
  assert.ok(run.lspTools.length > 0, "the lsp server lists tools");
  for (const tool of run.lspTools) assert.ok(tools.includes(toolName("lsp", tool)), `${toolName("lsp", tool)} is offered directly`);
  // Code Mode lists a server whose tools stay behind `execute` as a namespace of the system text (`- lsp`), and
  // names its tools `tools.lsp.<tool>`.
  const system = textOf(chat.body.messages.find((/** @type {any} */ message) => message.role === "system")?.content);
  assert.doesNotMatch(system, /^- lsp(?: \/\/.*)?$|\btools\.lsp\./m, "Code Mode lists no lsp namespace or tool");
});

test("oh-my-openagent's rules for MCP tools hold: the agent it allows grep_app's tools is offered grep_app's tool and the default agent is not", (t) => {
  const { reference } = run.configured;
  const tool = toolName("grep_app", scenario.stubTool);
  t.diagnostic(`allowed agent: ${run.allowed}; default agent: ${reference.default_agent}; tool: ${tool}`);
  assert.equal(reference.tools["grep_app_*"], false, "oh-my-openagent turns grep_app's tools off for every agent");
  assert.ok(run.allowed !== undefined && run.allowed !== reference.default_agent, "and on for one agent, which is not the default agent");
  assert.equal(run.requests.allowed.length, 1);
  assert.equal(run.requests.default.length, 1);
  assert.ok(offered(run.requests.allowed[0]).includes(tool), `${run.allowed} is offered ${tool}: ${offered(run.requests.allowed[0]).join(", ")}`);
  assert.ok(!offered(run.requests.default[0]).includes(tool), `the default agent is not offered ${tool}`);
});

test("sandboxes leave oh-my-openagent's servers on the internet off unless a test lists its own disabled servers", () => {
  const remote = Object.entries(run.all.reference.mcp).filter(([, server]) => /** @type {any} */ (server).type === "remote").map(([name]) => name);
  assert.deepEqual(REMOTE_MCP_SERVERS.toSorted(), remote.toSorted(), "the harness list is oh-my-openagent's servers on the internet");
  const plain = createSandbox({ plugins: [], providerUrl: run.provider.url, omo: { "[opencode]": { disabled_agents: ["oracle"] } } });
  const own = createSandbox({ plugins: [], providerUrl: run.provider.url, omo: { "[opencode]": { disabled_mcps: ["lsp"] } } });
  try {
    const opencodeOnly = (/** @type {any} */ sandbox) => JSON.parse(readFileSync(join(sandbox.home, ".omo", "omo.jsonc"), "utf8"))["[opencode]"];
    assert.deepEqual(opencodeOnly(plain), { disabled_mcps: REMOTE_MCP_SERVERS, disabled_agents: ["oracle"] });
    assert.deepEqual(opencodeOnly(own), { disabled_mcps: ["lsp"] });
  } finally {
    for (const sandbox of [plain, own]) rmSync(sandbox.root, { recursive: true, force: true });
  }
});
