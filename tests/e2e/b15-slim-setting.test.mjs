// @ts-check
// The plugin's `orchestrator` option set to "slim" with no oh-my-opencode-slim installed. The packed build installs
// through the local registry and, against a sandbox without any plugin:
// - adds exactly Thunderkit's tk-* skills to the skills OpenCode lists, and exactly its thunderkit_status tool, as a
//   direct tool, to the tools a prompt's chat request offers;
// - registers no agent, tool, skill, command or MCP server of oh-my-openagent's, never loads it (so it writes no log
//   in the sandbox's temporary directory), and a prompt sent without an agent runs OpenCode's own default agent;
// - with any other value the plugin fails to load, OpenCode's log names the option and the value, and the server
//   lists the agents, skills, commands and MCP servers OpenCode lists without any plugin.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const SKILLS = readdirSync(join(repo, "skills"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name.startsWith("tk-"))
  .map((entry) => entry.name)
  .sort();
const SLIM = /\[thunderkit\] the "orchestrator" option is "slim"/;
const OMO_LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const FAILED = /[^\n]*"failed to load plugin"[^\n]*/;
const UNKNOWN = "sisyphus";
const PROMPT = "Say hello.";

/** @type {any} */ let run = {};

const pause = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** @param {unknown} options */
const entry = (options) => ({ package: `thunderkit@${manifest.version}`, options });

/**
 * What one server offers: its agents, skills, commands and MCP servers, the tools of a prompt's chat request, and the
 * agent that runs a prompt sent without one.
 * @param {any} server
 */
async function offered(server) {
  const client = connect(server);
  const stream = client.events();
  const before = run.provider.chats().length;
  /** @type {any} */
  let session;
  /** @type {any} */
  let ended;
  try {
    await stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
    session = (await client.createSession({})).data;
    await client.prompt(session.id, PROMPT);
    ended = await client.waitIdle(session.id, stream);
  } finally {
    // Closed on every path: a wait that fails leaves no stream open to reject once the server stops.
    await stream.close();
  }
  const chat = run.provider.chats().slice(before).find((/** @type {any} */ request) => JSON.stringify(request.body.messages ?? []).includes(PROMPT));
  const tools = (chat?.body.tools ?? []).map((/** @type {any} */ tool) => tool.function?.name ?? tool.name).sort();
  const agent = stream.recorded.find((/** @type {any} */ event) => event.type === "session.step.started" && event.data?.sessionID === session.id)?.data?.agent;
  // Listed once the prompt ran, when OpenCode has loaded every skill it serves.
  const agents = /** @type {any[]} */ ((await client.request("GET", "/api/agent")).data).map((agent) => agent.id).sort();
  const skills = /** @type {any[]} */ ((await client.request("GET", "/api/skill")).data).map((skill) => skill.id).sort();
  const commands = /** @type {any[]} */ ((await client.request("GET", "/api/command")).data).map((command) => command.name).sort();
  const mcp = /** @type {any[]} */ ((await client.request("GET", "/api/mcp")).data).map((server) => server.name).sort();
  return { agents, skills, commands, mcp, tools, agent, ended: ended.type };
}

/** Whether oh-my-openagent wrote its log in a sandbox's temporary directory, as it does whenever it loads. @param {any} sandbox */
const omoLogged = (sandbox) => existsSync(join(sandbox.tmp, "oh-my-opencode.log"));

/** Write the sandbox's OpenCode configuration again with other plugin entries. @param {any} sandbox @param {unknown[]} plugins */
function setPlugins(sandbox, plugins) {
  const file = join(sandbox.config, "opencode", "opencode.json");
  writeFileSync(file, `${JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), plugins }, null, 2)}\n`);
}

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b15-slim-setting-"));
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.provider = await startScriptedProvider({ port: base });
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });

  // OpenCode alone: no plugin.
  run.alone = { sandbox: createSandbox({ plugins: [], providerUrl: run.provider.url }) };
  run.server = await startServer(run.alone.sandbox, { port: base + 2 });
  Object.assign(run.alone, await offered(run.server));
  await run.server.stop();

  // Thunderkit with the Slim setting, and no oh-my-opencode-slim.
  run.sandbox = createSandbox({ plugins: [entry({ orchestrator: "slim" })], providerUrl: run.provider.url, registry: run.registry.url });
  run.server = await startServer(run.sandbox, { port: base + 2 });
  await waitForLog(run.server.log, SLIM, 600_000);
  await pause(2000);
  run.slim = { ...(await offered(run.server)), log: run.server.log(), omoLogged: omoLogged(run.sandbox) };
  await run.server.stop();

  // The same sandbox, the plugin already installed, with a value the option does not take.
  setPlugins(run.sandbox, [entry({ orchestrator: UNKNOWN })]);
  const mark = run.server.log().length;
  run.server = await startServer(run.sandbox, { port: base + 2 });
  const deadline = Date.now() + 120_000;
  while (!FAILED.test(run.server.log().slice(mark)) && Date.now() < deadline) await pause(500);
  await pause(1000);
  const log = run.server.log().slice(mark);
  run.unknown = { failed: log.match(FAILED)?.[0], log, ...(await offered(run.server)), omoLogged: omoLogged(run.sandbox) };
  await run.server.stop();
});

after(async () => {
  await run.server?.stop();
  await run.provider?.close();
  await run.registry?.close();
  if (process.env.THUNDERKIT_E2E_KEEP === undefined) {
    for (const path of [run.alone?.sandbox?.root, run.sandbox?.root, run.scratch]) if (path) rmSync(path, { recursive: true, force: true });
  }
});

test("with the setting, the build installs through the local registry and loads without oh-my-openagent", () => {
  assert.ok(run.registry.requests.includes(`GET /thunderkit/-/thunderkit-${manifest.version}.tgz`), "the package came from the local registry");
  assert.match(run.slim.log, SLIM);
  assert.doesNotMatch(run.slim.log, OMO_LOADED, "oh-my-openagent is never loaded");
  assert.doesNotMatch(run.slim.log, FAILED);
});

test("OpenCode's own agents stay, no other agent is registered, and a prompt sent without an agent runs OpenCode's default agent", (t) => {
  t.diagnostic(`agents: ${run.slim.agents.join(", ")}; agent of a prompt without one: ${run.slim.agent}`);
  assert.deepEqual(run.slim.agents, run.alone.agents);
  assert.equal(run.alone.agent, "build");
  assert.equal(run.slim.agent, run.alone.agent);
  assert.equal(run.slim.ended, "session.execution.succeeded");
});

test("Thunderkit's tk-* skills are the only skills added", (t) => {
  t.diagnostic(`skills: ${run.slim.skills.join(", ")}`);
  assert.equal(SKILLS.length, 22);
  assert.deepEqual(run.slim.skills, [...run.alone.skills, ...SKILLS].sort());
});

test("thunderkit_status is the only tool added, offered directly", (t) => {
  t.diagnostic(`tools: ${run.slim.tools.join(", ")}`);
  assert.deepEqual(run.slim.tools, [...run.alone.tools, "thunderkit_status"].sort());
});

test("no command or MCP server is added, and oh-my-openagent writes no log", (t) => {
  t.diagnostic(`commands: ${run.slim.commands.join(", ")}; MCP servers: ${run.slim.mcp.join(", ") || "none"}`);
  assert.deepEqual(run.slim.commands, run.alone.commands);
  assert.deepEqual(run.slim.mcp, run.alone.mcp);
  assert.equal(run.slim.omoLogged, false, "no oh-my-opencode.log in the sandbox's temporary directory");
});

test("any other value fails to load the plugin, with a message naming the option and the value", (t) => {
  t.diagnostic(`${run.unknown.failed}`);
  assert.ok(run.unknown.failed, "OpenCode logs that the plugin failed to load");
  assert.match(run.unknown.failed, new RegExp(`thunderkit's \\\\*"orchestrator\\\\*" option is \\\\*"${UNKNOWN}\\\\*"`));
  assert.doesNotMatch(run.unknown.log, /\[thunderkit\] registered/, "Thunderkit registers nothing");
  assert.deepEqual(run.unknown.agents, run.alone.agents);
  assert.deepEqual(run.unknown.skills, run.alone.skills);
  assert.deepEqual(run.unknown.commands, run.alone.commands);
  assert.deepEqual(run.unknown.mcp, run.alone.mcp);
  assert.equal(run.unknown.omoLogged, false, "no oh-my-opencode.log in the sandbox's temporary directory");
});
