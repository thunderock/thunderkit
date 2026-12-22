// @ts-check
// oh-my-openagent's agents in OpenCode 2. With only Thunderkit installed, OpenCode lists every agent
// oh-my-openagent's `config` hook returns, a prompt without an agent goes to its default agent, whose prompt starts
// the system text, an oracle request carries the oracle's permissions and temperature, and oh-my-openagent's
// project configuration overrides its user configuration as under OpenCode 1.x.
//
// The reference is oh-my-openagent's own `config` hook, run against the installed package in the same Bun runtime
// as the server (the OpenCode binary runs scripts with BUN_BE_BUN=1) and with the same home and project.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, opencodeBinary, sandboxEnv, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { SCRIPTED_MODELS, startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";
import { hostConfig, v1Providers } from "../../opencode/bridge/v1-input.js";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b1-agents.json"), "utf8"));
const goldenPath = join(repo, "tests/e2e/scenarios/b1-default-agent.golden.json");
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "47010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const REGISTERED = /\[thunderkit\] registered \d+ oh-my-openagent agents/;
/** The bridge ran oh-my-openagent's `config` hook again once OpenCode listed its default model and providers. */
const RERUN = /\[thunderkit\] oh-my-openagent's configuration hook ran again/;

/** oh-my-openagent's user configuration: every agent and category on the scripted model, plus the scenario's. */
const userConfig = {
  ...scenario.user,
  agents: Object.fromEntries(scenario.agents.map((/** @type {string} */ name) => [name, { model: scenario.model, ...scenario.user.agents?.[name] }])),
  categories: Object.fromEntries(scenario.categories.map((/** @type {string} */ name) => [name, { model: scenario.model }])),
};

/**
 * The scripted model with an output limit above every agent's `maxTokens`, and taking a temperature. oh-my-openagent's
 * request hook lowers an agent's `maxTokens` to the model's output limit and drops its temperature when the model
 * takes none, as its provider cache says. OpenCode 2 gives a model without a configured limit an output limit of
 * 32000 where OpenCode 1.x gave it none, and a model without configured capabilities no temperature (as OpenCode 1.x
 * did), so without these the hook would change what the config hook returned before the request shows it.
 */
const models = { ...SCRIPTED_MODELS, m1: { ...SCRIPTED_MODELS.m1, limit: { context: 200000, output: 128000 }, capabilities: { temperature: true } } };

/**
 * Runs oh-my-openagent's `config` hook through the installed bridge's loader, on the host configuration the bridge
 * hands it once OpenCode lists its providers (HOST), and writes the result to OUT.
 */
const DRIVER = `
const { loadOmo } = await import(process.env.BRIDGE + "/load-omo.js");
const { v1Input } = await import(process.env.BRIDGE + "/v1-input.js");
const omo = await loadOmo(v1Input({ location: { directory: process.env.WORK } }, () => {}), () => {});
const config = { agent: {}, command: {}, mcp: {}, ...JSON.parse(await Bun.file(process.env.HOST).text()) };
await omo.hooks.config(config);
await Bun.write(process.env.OUT, JSON.stringify({ default_agent: config.default_agent, agent: config.agent }));
await omo.dispose();
process.exit(0);
`;

/** @type {any} */ let run = {};

/** The system text of a recorded chat request. @param {any} body */
function systemText(body) {
  return body.messages
    .filter((/** @type {any} */ message) => message.role === "system")
    .map((/** @type {any} */ message) => (typeof message.content === "string" ? message.content : message.content.map((/** @type {any} */ part) => part.text ?? "").join("")))
    .join("\n");
}

/** @param {any} body */
const toolNames = (body) => (body.tools ?? []).map((/** @type {any} */ tool) => tool.function?.name);

/** An oh-my-openagent prompt frame: its reference, its opening line, and the rest, which lists the host's tools. */
const FRAME = /<omo-model-core ref="[0-9a-f]{16}">\n([^\n]*)[\s\S]*?<\/omo-model-core>/g;

/**
 * Text with each oh-my-openagent prompt frame cut to its opening line. Its system transform renders the frames again
 * for each request from the tools OpenCode lists, as it did from OpenCode 1.x's, so frames are compared by that line
 * and the text around them as it is.
 * @param {string} text
 */
const framed = (text) => text.replace(FRAME, (_frame, first) => `<omo-model-core>\n${first}</omo-model-core>`);

/**
 * What one server run shows: oh-my-openagent's configuration, the agents OpenCode lists, and the chat request
 * each prompt sends (sessions run one after another).
 * @param {string} label @param {readonly { agent?: string, text: string }[]} prompts
 */
async function observe(label, prompts) {
  const entry = run.server.log().match(/msg="loading plugin" id=\S+ entrypoint=file:\/\/(\S+)/)[1];
  // The reference reads the server's oh-my-openagent cache (its provider cache among it), and keeps its own data,
  // state and temporary files.
  const dirs = Object.fromEntries(["data", "state", "tmp"].map((name) => [name, join(run.scratch, `${label}-${name}`)]));
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const driver = join(run.scratch, "omo-config.mjs");
  writeFileSync(driver, DRIVER);
  const out = join(run.scratch, `${label}-omo-config.json`);
  // The host configuration the bridge handed the hook: the configured default model and OpenCode's providers.
  const client = connect(run.server);
  const rows = async (/** @type {string} */ route) => ({ data: (await client.request("GET", route)).data });
  const host = hostConfig("scripted/m1", await v1Providers({ provider: { list: () => rows("/api/provider") }, model: { list: () => rows("/api/model"), default: () => rows("/api/model/default") } }));
  const hostPath = join(run.scratch, `${label}-host.json`);
  writeFileSync(hostPath, JSON.stringify(host));
  const reference = spawnSync(opencodeBinary(), [driver], {
    cwd: run.sandbox.work, encoding: "utf8", timeout: 120_000,
    env: { ...sandboxEnv({ ...run.sandbox, ...dirs }, "unused"), BUN_BE_BUN: "1", BRIDGE: join(dirname(entry), "bridge"), WORK: run.sandbox.work, OUT: out, HOST: hostPath },
  });
  assert.equal(reference.status, 0, reference.stderr);
  const omo = JSON.parse(readFileSync(out, "utf8"));
  const listing = spawnSync(opencodeBinary(), ["debug", "agents", "--server", run.server.url], { cwd: run.sandbox.work, encoding: "utf8", timeout: 120_000, env: sandboxEnv(run.sandbox, run.server.password) });
  assert.equal(listing.status, 0, listing.stderr);
  /** @type {any[]} */
  const listed = JSON.parse(listing.stdout.slice(listing.stdout.indexOf("[")));
  const stream = client.events();
  run.stream = stream;
  await stream.waitFor((event) => event.type === "server.connected");
  const requests = [];
  for (const prompt of prompts) {
    const session = (await client.createSession(prompt.agent === undefined ? {} : { agent: prompt.agent })).data;
    const before = run.provider.chats().length;
    await client.prompt(session.id, prompt.text);
    const ended = await client.waitIdle(session.id, stream);
    requests.push({ ...prompt, ended: ended.type, chats: run.provider.chats().slice(before) });
  }
  await stream.close();
  return { omo, agents: new Map(listed.map((agent) => [agent.id, agent])), requests };
}

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b1-agents-"));
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.provider = await startScriptedProvider({ port: base });
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url, omo: userConfig, models });
  run.server = await startServer(run.sandbox, { port: base + 2 });
  // The bridge registers the agents right after oh-my-openagent's load line, which ends the package install.
  await waitForLog(run.server.log, LOADED, 600_000);
  await waitForLog(run.server.log, REGISTERED, 30_000);
  await waitForLog(run.server.log, RERUN, 60_000);
  run.user = await observe("user", [{ text: scenario.prompts.default }, { agent: "oracle", text: scenario.prompts.oracle }]);
  await run.server.stop();
  // oh-my-openagent reads its project configuration from the session directory's .omo/omo.jsonc.
  mkdirSync(join(run.sandbox.work, ".omo"), { recursive: true });
  writeFileSync(join(run.sandbox.work, ".omo", "omo.jsonc"), `${JSON.stringify(scenario.project, null, 2)}\n`);
  const offset = run.server.log().length;
  run.server = await startServer(run.sandbox, { port: base + 2 });
  await waitForLog(() => run.server.log().slice(offset), LOADED, 600_000);
  await waitForLog(() => run.server.log().slice(offset), REGISTERED, 30_000);
  await waitForLog(() => run.server.log().slice(offset), RERUN, 60_000);
  run.project = await observe("project", [{ agent: "explore", text: scenario.prompts.explore }]);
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

test("OpenCode lists every agent oh-my-openagent's config hook returns, with its prompt, model and mode", () => {
  const { omo, agents } = run.user;
  const ids = Object.keys(omo.agent);
  assert.ok(ids.length > 0, "oh-my-openagent returns agents");
  for (const id of ids) {
    const entry = omo.agent[id];
    const agent = agents.get(id);
    assert.ok(agent, `${id} is listed`);
    assert.equal(agent.mode, entry.mode, `${id} mode`);
    // Frames by their opening line: their reference and tool list are rendered by the run that produced them.
    if (entry.prompt !== undefined) assert.equal(framed(agent.system), framed(entry.prompt), `${id} prompt`);
    if (entry.model !== undefined) assert.deepEqual(agent.model, { providerID: "scripted", id: "m1" }, `${id} model`);
  }
  assert.ok(!ids.some((id) => id.toLowerCase().startsWith("momus")), "the user configuration disables momus");
});

test("a prompt without an agent goes to oh-my-openagent's default agent, whose prompt starts the system text", () => {
  const { omo, requests } = run.user;
  const [request] = requests;
  const entry = omo.agent[omo.default_agent];
  assert.ok(entry?.prompt, `oh-my-openagent's default agent ${omo.default_agent} has a prompt`);
  assert.equal(request.ended, "session.execution.succeeded");
  assert.equal(request.chats.length, 1);
  const { body } = request.chats[0];
  const system = systemText(body);
  if (process.env.THUNDERKIT_E2E_RECORD !== undefined) {
    const following = framed(system).slice(framed(entry.prompt).length).split("\n").slice(0, 5).join("\n");
    writeFileSync(goldenPath, `${JSON.stringify({ systemStart: `{prompt}${following}\n` }, null, 2)}\n`);
  }
  const [head, tail] = JSON.parse(readFileSync(goldenPath, "utf8")).systemStart.split("{prompt}");
  assert.ok(framed(system).startsWith(framed(`${head}${entry.prompt}${tail}`)), `the system text starts with ${omo.default_agent}'s prompt and then OpenCode's model section:\n${system.slice(0, 300)}`);
  assert.equal(body.max_completion_tokens, entry.maxTokens, "the default agent's output limit reaches the request");
});

test("an oracle request offers no write, edit, patch or subagent tool and runs at the oracle's temperature 0.1", () => {
  const { omo, requests } = run.user;
  const request = requests[1];
  assert.equal(omo.agent.oracle.temperature, 0.1);
  assert.equal(request.ended, "session.execution.succeeded");
  assert.equal(request.chats.length, 1);
  const { body } = request.chats[0];
  assert.ok(framed(systemText(body)).startsWith(framed(omo.agent.oracle.prompt)), "the request runs the oracle's prompt");
  const tools = toolNames(body);
  assert.ok(tools.includes("read"), `the oracle keeps its read tool: ${tools.join(", ")}`);
  for (const denied of ["write", "edit", "patch", "subagent"]) assert.ok(!tools.includes(denied), `${denied} is not offered: ${tools.join(", ")}`);
  assert.equal(body.temperature, 0.1);
});

test("oh-my-openagent's project configuration overrides its user configuration as under OpenCode 1.x", () => {
  const { omo, agents, requests } = run.project;
  assert.equal(run.user.omo.agent.explore.temperature, 0.6, "the user configuration sets explore's temperature");
  assert.ok(run.user.agents.has("oracle"));
  assert.equal(omo.agent.oracle, undefined, "the project configuration disables oracle");
  assert.equal(agents.has("oracle"), false, "OpenCode no longer lists oracle");
  assert.ok(!Object.keys(omo.agent).some((id) => id.toLowerCase().startsWith("momus")), "the user's disabled agents stay disabled");
  assert.equal(omo.agent.explore.temperature, 0.3, "the project's explore temperature wins");
  const [request] = requests;
  assert.equal(request.ended, "session.execution.succeeded");
  assert.equal(request.chats[0].body.temperature, 0.3);
});
