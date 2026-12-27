// @ts-check
// The plugin's `orchestrator` option. Without it, or with "omo", Thunderkit runs oh-my-openagent; with "slim" it
// registers only its tk-* skills and its status tool beside oh-my-opencode-slim and never loads oh-my-openagent, so no
// agent, tool, hook, command, MCP server or skill of oh-my-openagent's reaches OpenCode; any other value stops the setup.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createStatus } from "../opencode/bridge/status.js";
import { listedSlim, orchestratorOf } from "../opencode/orchestrator.js";
import plugin from "../opencode/server.js";
import tui from "../opencode/tui.js";

const SKILLS = readdirSync(fileURLToPath(new URL("../skills/", import.meta.url)), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name.startsWith("tk-"))
  .map((entry) => entry.name)
  .sort();

/**
 * An OpenCode 2 plugin context that records what the plugin registers. `skill`, `tool` and `plugin` answer; any other
 * domain the plugin reaches for (agents, session hooks, commands, MCP, events, providers, RPC, storage) is recorded in
 * `touched` and answers nothing.
 * @param {Record<string, unknown> | undefined} options @param {any[]} listed OpenCode's plugin list
 */
function context(options, listed, { stop } = /** @type {{ stop?: string }} */ ({})) {
  /** @type {any[]} */
  const skills = [];
  /** @type {any[]} */
  const tools = [];
  /** @type {string[]} */
  const touched = [];
  const own = {
    options,
    location: { directory: "/work", project: { directory: "/work" } },
    skill: { transform: async (/** @type {any} */ edit) => edit({ add: (/** @type {any} */ skill) => skills.push(skill) }) },
    tool: { transform: async (/** @type {any} */ edit) => edit({ add: (/** @type {any} */ tool) => tools.push(tool) }), list: async () => [] },
    plugin: { list: async () => (listed instanceof Error ? Promise.reject(listed) : { data: listed }) },
  };
  /** @param {string} path @returns {any} */
  const recorder = (path) => new Proxy(() => {}, {
    get: (_target, key) => (typeof key === "symbol" || key === "then" ? undefined : recorder(`${path}.${key}`)),
    apply: () => {
      touched.push(path);
      if (path === stop) throw new Error(`stopped at ${path}`);
      return Promise.resolve(undefined);
    },
  });
  const ctx = new Proxy(own, {
    get: (target, key) => (typeof key === "symbol" || key in target ? Reflect.get(target, key) : recorder(String(key))),
  });
  return { ctx, skills, tools, touched };
}

const SLIM = { id: "oh-my-opencode-slim", source: { type: "package", target: "oh-my-opencode-slim@latest", version: "3.0.10" }, state: { status: "active" } };
const THUNDERKIT = { id: "thunderkit", source: { type: "package", target: "thunderkit@latest", version: "0.1.7" }, state: { status: "active" } };

test("the option defaults to oh-my-openagent and takes \"omo\" or \"slim\"; any other value is refused with the two it takes", () => {
  assert.equal(orchestratorOf(undefined), "omo");
  assert.equal(orchestratorOf({}), "omo");
  assert.equal(orchestratorOf({ orchestrator: "omo" }), "omo");
  assert.equal(orchestratorOf({ orchestrator: "slim" }), "slim");
  for (const value of ["Slim", "oh-my-opencode-slim", "", null, 1, true]) {
    assert.throws(() => orchestratorOf({ orchestrator: value }), /"orchestrator" option is .*; it takes "omo" \(oh-my-openagent, the default\) or "slim" \(oh-my-opencode-slim\)/, JSON.stringify(value));
  }
});

test("with \"slim\", the setup registers the tk-* skills and thunderkit_status only, and reaches for no other OpenCode domain", async () => {
  const before = process.env.OPENCODE_BIN_PATH;
  const { ctx, skills, tools, touched } = context({ orchestrator: "slim" }, [SLIM, THUNDERKIT]);
  const cleanup = await plugin.setup(/** @type {any} */ (ctx));
  assert.equal(typeof cleanup, "function");
  await cleanup();
  assert.equal(SKILLS.length, 22, "the package has 22 tk-* skills");
  assert.deepEqual(skills.map((skill) => skill.id), SKILLS, "every tk-* skill, and no other skill");
  for (const skill of skills) assert.ok(skill.content.length > 0 && typeof skill.description === "string", `${skill.id} has its description and body`);
  assert.deepEqual(tools.map((tool) => tool.name), ["thunderkit_status"], "Thunderkit's status tool is the only tool");
  assert.deepEqual(tools[0].options, { codemode: false }, "outside Code Mode, so the model sees it");
  assert.deepEqual(touched, [], "no agent, session hook, command, MCP server, event subscription, provider, RPC channel or storage of oh-my-openagent's is registered");
  assert.equal(process.env.OPENCODE_BIN_PATH, before, "oh-my-openagent's host version is never presented: it is not loaded");
});

test("with \"slim\", thunderkit_status reports Slim as the orchestrator, oh-my-openagent inactive and Thunderkit's skills; it warns when Slim is not listed or oh-my-openagent is", async () => {
  const report = async (/** @type {any[]} */ listed) => {
    const { ctx, tools } = context({ orchestrator: "slim" }, listed);
    await plugin.setup(/** @type {any} */ (ctx));
    return JSON.parse((await tools[0].execute({})).content);
  };
  const beside = await report([SLIM, THUNDERKIT]);
  assert.equal(beside.orchestrator, "slim");
  assert.equal(beside.omo.active, false);
  assert.match(beside.omo.pinned, /^\d+\.\d+\.\d+$/, "the oh-my-openagent release Thunderkit pins, which stays inactive");
  assert.deepEqual(beside.skills, SKILLS);
  assert.deepEqual(beside.plugins.slim, [{ id: "oh-my-opencode-slim", source: "oh-my-opencode-slim@latest", version: "3.0.10", state: "active" }]);
  assert.deepEqual(beside.plugins.omo, []);
  assert.deepEqual(beside.warnings, []);
  const alone = await report([THUNDERKIT]);
  assert.equal(alone.warnings.length, 1);
  assert.match(alone.warnings[0], /OpenCode lists no oh-my-opencode-slim plugin/);
  const both = await report([SLIM, THUNDERKIT, { id: "oh-my-openagent", source: { type: "package", target: "oh-my-openagent@latest" } }]);
  assert.equal(both.warnings.length, 1);
  assert.match(both.warnings[0], /oh-my-openagent is listed as an OpenCode plugin \(oh-my-openagent@latest\) beside oh-my-opencode-slim/);
});

test("an unknown value stops the setup before any skill or tool is registered", async () => {
  const { ctx, skills, tools, touched } = context({ orchestrator: "slimm" }, []);
  await assert.rejects(plugin.setup(/** @type {any} */ (ctx)), /"orchestrator" option is "slimm"/);
  assert.deepEqual([skills.length, tools.length, touched], [0, 0, []]);
});

test("oh-my-opencode-slim entries are found by id or package, and only those", () => {
  assert.deepEqual(listedSlim([SLIM, THUNDERKIT, { source: { type: "package", target: "oh-my-opencode-slim" } }, { source: { type: "package", target: "oh-my-opencode@5.1.193" } }, { source: { type: "package", target: "oh-my-opencode-slimmer@1.0.0" } }]).map((entry) => entry.source), ["oh-my-opencode-slim@latest", "oh-my-opencode-slim"]);
});

test("without the option, or with \"omo\", the setup goes on past the skills to oh-my-openagent's toast channel, which comes before oh-my-openagent loads", async () => {
  for (const options of [undefined, {}, { orchestrator: "omo" }]) {
    const { ctx, skills, tools, touched } = context(options, [THUNDERKIT], { stop: "rpc.register" });
    await assert.rejects(plugin.setup(/** @type {any} */ (ctx)), /stopped at rpc\.register/, JSON.stringify(options));
    assert.deepEqual(skills.map((skill) => skill.id), SKILLS, `${JSON.stringify(options)}: the skills come first`);
    assert.deepEqual(tools, [], `${JSON.stringify(options)}: no Slim status tool`);
    assert.deepEqual(touched, ["rpc.register"], `${JSON.stringify(options)}: the bridge's first registration`);
  }
});

test("with \"slim\", a plugin list OpenCode cannot read gives one warning and no Slim warning", async () => {
  const { ctx, tools } = context({ orchestrator: "slim" }, new Error("plugin list unavailable"));
  await plugin.setup(/** @type {any} */ (ctx));
  const report = JSON.parse((await tools[0].execute({})).content);
  assert.deepEqual(report.warnings, ["OpenCode's plugin list could not be read: plugin list unavailable"]);
  assert.deepEqual(report.plugins, { slim: [], omo: [] });
});

test("without the option, the status warns when OpenCode lists oh-my-opencode-slim beside the oh-my-openagent Thunderkit runs, and only then", async () => {
  const warnings = async (/** @type {any[]} */ listed) => (await createStatus(() => {}, { fetch: async () => new Response("{}", { status: 404 }), boundMs: 50 }).report(/** @type {any} */ ({ tool: { list: async () => [] }, plugin: { list: async () => ({ data: listed }) } }))).warnings;
  const beside = (await warnings([THUNDERKIT, SLIM])).filter((line) => /oh-my-opencode-slim/.test(line));
  assert.equal(beside.length, 1);
  assert.match(beside[0], /give Thunderkit's entry the option \{"orchestrator": "slim"\}; otherwise remove oh-my-opencode-slim/);
  assert.deepEqual((await warnings([THUNDERKIT])).filter((line) => /oh-my-opencode-slim/.test(line)), []);
});

test("the terminal-UI plugin listens for toasts only without the option or with \"omo\", and shows none with \"slim\" or a value the option does not take", () => {
  /** @param {Record<string, unknown> | undefined} options */
  const listens = (options) => {
    let subscribed = 0;
    const cleanup = tui.setup(/** @type {any} */ ({ options, location: { directory: "/work" }, client: { rpc: () => ({ events: { on: () => { subscribed += 1; return () => {}; } } }) }, ui: { toast: { show: () => {} } } }));
    assert.equal(typeof cleanup, "function");
    return subscribed;
  };
  assert.equal(listens({ orchestrator: "slim" }), 0);
  for (const value of ["slimm", "Slim", "", null, 1]) assert.equal(listens({ orchestrator: value }), 0, `${JSON.stringify(value)}: the server plugin refuses to load with it`);
  assert.equal(listens(undefined), 1);
  assert.equal(listens({}), 1);
  assert.equal(listens({ orchestrator: "omo" }), 1);
});
