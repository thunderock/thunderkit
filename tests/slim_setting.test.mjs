// @ts-check
// The plugin's `orchestrator` option. Without it, or with "omo", Thunderkit runs oh-my-openagent; with "slim" it
// registers only its tk-* skills and its status tool beside oh-my-opencode-slim and never loads oh-my-openagent, so no
// agent, tool, hook, command, MCP server or skill of oh-my-openagent's reaches OpenCode; any other value stops the setup.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { listedSlim, orchestratorOf } from "../opencode/orchestrator.js";
import plugin from "../opencode/server.js";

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
function context(options, listed) {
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
    plugin: { list: async () => ({ data: listed }) },
  };
  /** @param {string} path @returns {any} */
  const recorder = (path) => new Proxy(() => {}, {
    get: (_target, key) => (typeof key === "symbol" || key === "then" ? undefined : recorder(`${path}.${key}`)),
    apply: () => {
      touched.push(path);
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
  assert.deepEqual(listedSlim([SLIM, THUNDERKIT, { source: { type: "package", target: "oh-my-opencode-slim" } }, { source: { type: "package", target: "oh-my-opencode@5.1.193" } }]).map((entry) => entry.source), ["oh-my-opencode-slim@latest", "oh-my-opencode-slim"]);
});
