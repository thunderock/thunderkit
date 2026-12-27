// @ts-check
// Every agent walks the fallback chain oh-my-openagent's configuration gives it. oh-my-openagent's runtime fallback
// walks the agents it names; for any other agent (an agent of OpenCode's configuration, an agent file) the bridge reads
// the chain from oh-my-openagent's configuration files (`omo-chains.js`) and the guard walks it (`fallback-guard.js`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createFallbackGuard } from "../../opencode/bridge/fallback-guard.js";
import { chainOf, configPaths, createChains, omoFallbackAgent, OMO_FALLBACK_AGENTS, parseJsonc, promptModel, readChainConfig, walkTo } from "../../opencode/bridge/omo-chains.js";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));

const SESSION = "ses_file_agent";
const CHAIN = { model: "scripted/m1", fallback_models: ["backup/b1", "scripted/m2", "backup/b2"] };
const RUNTIME = { enabled: true, max_fallback_attempts: 3 };

/**
 * A home with oh-my-openagent's user file and a project with its own, both optional; removed when the test ends.
 * @param {import("node:test").TestContext} t @param {{ user?: unknown, project?: unknown, userText?: string }} files
 */
function configured(t, { user, project, userText }) {
  const root = mkdtempSync(join(tmpdir(), "fallback-every-agent-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const work = join(root, "work", "repo");
  mkdirSync(join(home, ".omo"), { recursive: true });
  mkdirSync(join(work, ".omo"), { recursive: true });
  if (userText !== undefined) writeFileSync(join(home, ".omo", "omo.jsonc"), userText);
  else if (user !== undefined) writeFileSync(join(home, ".omo", "omo.jsonc"), JSON.stringify(user));
  if (project !== undefined) writeFileSync(join(work, ".omo", "omo.jsonc"), JSON.stringify(project));
  return { root, home, work, env: { HOME: home } };
}

/** The chain the bridge reads for `agent` from the configured files. @param {{ work: string, env: Record<string, string> }} dirs @param {string} agent */
const chainFor = (dirs, agent) => {
  const read = readChainConfig(dirs.work, dirs.env);
  assert.equal(read.skipped, undefined, read.skipped);
  return chainOf(/** @type {any} */ (read.config), agent).fallbacks;
};

test("oh-my-openagent's runtime fallback names its own agents and OpenCode's general, build and plan, and no agent of a file or of OpenCode's configuration", () => {
  for (const agent of OMO_FALLBACK_AGENTS) assert.equal(omoFallbackAgent(agent), agent);
  assert.equal(omoFallbackAgent("Sisyphus"), "sisyphus");
  for (const agent of ["file-executor", "config-runner", "file-primary", "OpenCode-Builder", "planner-of-things"]) assert.equal(omoFallbackAgent(agent), undefined, agent);
  // A name holding one of its names as a word reads as that agent.
  assert.equal(omoFallbackAgent("task-plan-checker"), "plan");
  assert.equal(omoFallbackAgent(undefined), undefined);
});

test("the chain of an agent file comes from the user file's [opencode] block, after the agent's model", (t) => {
  const dirs = configured(t, { user: { "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": CHAIN } } } });
  assert.deepEqual(chainFor(dirs, "file-executor"), ["backup/b1", "scripted/m2", "backup/b2"]);
  const read = readChainConfig(dirs.work, dirs.env);
  assert.deepEqual(read.config?.runtime_fallback, RUNTIME);
  assert.deepEqual(read.files, [join(dirs.home, ".omo", "omo.jsonc")]);
});

test("fallback settings at a file's top level give no chain on OpenCode, as oh-my-openagent reads them", (t) => {
  const dirs = configured(t, { user: { runtime_fallback: RUNTIME, agents: { "file-executor": CHAIN } } });
  const read = readChainConfig(dirs.work, dirs.env);
  assert.equal(read.config?.runtime_fallback.enabled, false);
  assert.equal(chainOf(/** @type {any} */ (read.config), "file-executor").fallbacks, undefined);
});

test("a project file's [opencode] block overrides the user file; a user [opencode] block beats a project's top level", (t) => {
  const over = configured(t, { user: { "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": CHAIN } } }, project: { "[opencode]": { agents: { "file-executor": { fallback_models: ["scripted/m2"] } } } } });
  assert.deepEqual(chainFor(over, "file-executor"), ["scripted/m2"]);
  const under = configured(t, { user: { "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": { fallback_models: ["backup/b2"] } } } }, project: { agents: { "file-executor": CHAIN } } });
  assert.deepEqual(chainFor(under, "file-executor"), ["backup/b2"]);
});

test("a models list is the agent's model and its fallbacks, from any level, and replaces fallback_models", (t) => {
  const block = configured(t, { user: { "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": { models: ["scripted/m1", "backup/b2"], fallback_models: ["backup/b1"] } } } } });
  assert.deepEqual(chainFor(block, "file-executor"), ["backup/b2"]);
  const top = configured(t, { user: { agents: { "file-executor": { models: ["scripted/m1", "backup/b1", "scripted/m2"] } }, "[opencode]": { runtime_fallback: RUNTIME } } });
  assert.deepEqual(chainFor(top, "file-executor"), ["backup/b1", "scripted/m2"]);
});

test("an agent's category gives its chain; a disabled provider's models leave it; entries keep their variant", (t) => {
  const category = configured(t, { user: { categories: { quick: { fallback_models: ["backup/b1"] } }, "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": { category: "quick" } } } } });
  assert.deepEqual(chainFor(category, "file-executor"), ["backup/b1"]);
  const disabled = configured(t, { user: { "[opencode]": { runtime_fallback: RUNTIME, disabled_providers: ["backup"], agents: { "file-executor": CHAIN } } } });
  assert.deepEqual(chainFor(disabled, "file-executor"), ["scripted/m2"]);
  const variant = configured(t, { user: { "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": { model: "scripted/m1", fallback_models: [{ model: "backup/b1", variant: "high" }, "scripted/m2"] } } } } });
  assert.deepEqual(chainFor(variant, "file-executor"), ["backup/b1(high)", "scripted/m2"]);
  assert.deepEqual(promptModel("backup/b1(high)"), { providerID: "backup", modelID: "b1", variant: "high" });
  assert.deepEqual(promptModel("scripted/m2"), { providerID: "scripted", modelID: "m2" });
});

test("the selected profile's [opencode] block overrides the files' blocks", (t) => {
  const dirs = configured(t, { user: { "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": CHAIN } }, profiles: { p: { "[opencode]": { agents: { "file-executor": { fallback_models: ["scripted/m2"] } } } } } } });
  assert.deepEqual(chainFor(dirs, "file-executor"), ["backup/b1", "scripted/m2", "backup/b2"]);
  assert.deepEqual(chainFor({ ...dirs, env: { ...dirs.env, OMO_PROFILE: "p" } }, "file-executor"), ["scripted/m2"]);
});

test("comments and trailing commas parse as in oh-my-openagent's files; strings keep theirs", () => {
  assert.deepEqual(parseJsonc(`\ufeff{\n // note\n "a": [1, 2,], /* b */ "url": "http://x//y,]", "c": { "d": "/* no */", },\n}`), { a: [1, 2], url: "http://x//y,]", c: { d: "/* no */" } });
});

test("a configuration the bridge does not read as oh-my-openagent does gives no chain, and says why", (t) => {
  const dirs = configured(t, { user: { "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": CHAIN } } } });
  assert.match(String(readChainConfig(dirs.work, { ...dirs.env, OMO_CODING_AGENT_DIR: dirs.root }).skipped), /OMO_CODING_AGENT_DIR is set/);
  const broken = configured(t, { userText: "{ \"[opencode]\": " });
  assert.match(String(readChainConfig(broken.work, broken.env).skipped), /does not parse/);
  const catalog = configured(t, { user: { models: { fast: { model: "scripted/m2" } }, "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": CHAIN } } } });
  assert.match(String(readChainConfig(catalog.work, catalog.env).skipped), /`models` catalog/);
  const robin = configured(t, { user: { "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": { models: ["scripted/m1", "backup/b1"], models_distribution: "round_robin" } } } } });
  const read = readChainConfig(robin.work, robin.env);
  assert.match(String(chainOf(/** @type {any} */ (read.config), "file-executor").skipped), /round robin/);
});

test("project files are read from the farthest directory to the nearest, never at home or through a link", (t) => {
  const dirs = configured(t, { user: {}, project: {} });
  const outer = join(dirs.root, "work");
  mkdirSync(join(outer, ".omo"), { recursive: true });
  writeFileSync(join(outer, ".omo", "omo.json"), "{}");
  const paths = configPaths(dirs.work, dirs.env).map((entry) => entry.path);
  assert.deepEqual(paths, [join(dirs.home, ".omo", "omo.jsonc"), join(outer, ".omo", "omo.json"), join(dirs.work, ".omo", "omo.jsonc")]);
  const linked = join(dirs.root, "linked");
  mkdirSync(join(linked, "target"), { recursive: true });
  writeFileSync(join(linked, "target", "omo.jsonc"), "{}");
  symlinkSync(join(linked, "target"), join(linked, ".omo"));
  assert.deepEqual(configPaths(linked, dirs.env).map((entry) => entry.path), [join(dirs.home, ".omo", "omo.jsonc")]);
});

test("the bridge walks only agents oh-my-openagent's runtime fallback does not name, and only while runtime_fallback is on", (t) => {
  const on = configured(t, { user: { "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": CHAIN, general: CHAIN } } } });
  /** @type {string[]} */ const logged = [];
  const chains = createChains(on.work, on.env, (message) => logged.push(message));
  assert.deepEqual(chains.chainOf("file-executor"), { fallbacks: ["backup/b1", "scripted/m2", "backup/b2"], attempts: 3 });
  assert.equal(chains.chainOf("general"), undefined, "oh-my-openagent walks general itself");
  assert.equal(chains.chainOf("config-runner"), undefined, "no chain configured");
  const off = configured(t, { user: { "[opencode]": { agents: { "file-executor": CHAIN } } } });
  assert.equal(createChains(off.work, off.env, () => {}).chainOf("file-executor"), undefined);
  assert.deepEqual(logged, []);
  assert.deepEqual(chains.chainOf("file-executor", { child: true }), { fallbacks: ["backup/b1", "scripted/m2", "backup/b2"], attempts: 3 }, "a delegated session walks while no provider list applies");
});

test("with task.allowedProviders at any level, a delegated session of an agent the bridge walks keeps OpenCode's own retry", (t) => {
  for (const user of [
    { task: { allowedProviders: ["backup"] }, "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": CHAIN } } },
    { "[opencode]": { task: { allowedProviders: [] }, runtime_fallback: RUNTIME, agents: { "file-executor": CHAIN } } },
  ]) {
    const dirs = configured(t, { user });
    /** @type {string[]} */ const logged = [];
    const chains = createChains(dirs.work, dirs.env, (message) => logged.push(message));
    assert.deepEqual(chains.chainOf("file-executor"), { fallbacks: ["backup/b1", "scripted/m2", "backup/b2"], attempts: 3 });
    assert.equal(chains.chainOf("file-executor", { child: true }), undefined);
    assert.equal(chains.chainOf("file-executor", { child: true }), undefined);
    assert.deepEqual(logged, ["file-executor's delegated sessions keep OpenCode's own retry: task.allowedProviders is set, which oh-my-openagent applies to a delegated session's chain"]);
  }
});

test("the guard tells the chain whether a session is delegated: a session created with a parent is", async () => {
  /** @type {{ agent: string, child: boolean }[]} */ const asked = [];
  const guard = createFallbackGuard({
    interrupt: async () => {},
    show: async () => {},
    log: () => {},
    chainOf: (agent, { child }) => {
      asked.push({ agent, child });
      return undefined;
    },
    walk: async () => {},
  });
  guard.event(step("scripted/m1"));
  guard.event(retry);
  guard.event({ type: "session.idle", properties: { sessionID: SESSION } });
  guard.event({ type: "session.created", properties: { info: { id: "ses_child", parentID: SESSION } } });
  const childStep = JSON.parse(JSON.stringify(step("scripted/m1")).replaceAll(SESSION, "ses_child"));
  guard.event(childStep);
  guard.event({ ...retry, properties: { ...retry.properties, sessionID: "ses_child" } });
  await settle();
  assert.deepEqual(asked, [{ agent: "file-executor", child: false }, { agent: "file-executor", child: true }]);
});

/** The 1.x event of a step on a model by the session's agent. @param {string} model @param {{ completed?: boolean }} [end] */
const step = (model, end = {}) => {
  const [providerID, modelID] = model.split("/");
  return { type: "message.updated", properties: { info: { id: `msg_${modelID}`, sessionID: SESSION, role: "assistant", agent: "file-executor", mode: "file-executor", providerID, modelID, time: end.completed ? { created: 1, completed: 2 } : { created: 1 } } } };
};
const retry = { type: "session.status", properties: { sessionID: SESSION, status: { type: "retry", attempt: 1, message: "Rate limit exceeded", next: Date.now() + 2_000 } } };
const idle = { type: "session.idle", properties: { sessionID: SESSION } };
const settle = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A guard that walks file-executor's chain: each walk step is recorded, then OpenCode runs its prompt.
 * @param {{ attempts?: number, failWalk?: boolean }} [options]
 */
function walking({ attempts = 3, failWalk = false } = {}) {
  /** @type {string[]} */ const interrupted = [];
  /** @type {string[]} */ const shown = [];
  /** @type {string[]} */ const walked = [];
  /** @type {string[]} */ const logged = [];
  /** @type {any} */ let guard;
  guard = createFallbackGuard({
    interrupt: async (sessionID) => { interrupted.push(sessionID); },
    show: async (message) => { shown.push(message); },
    log: (message) => logged.push(message),
    chainOf: (agent) => (agent === "file-executor" ? { fallbacks: CHAIN.fallback_models, attempts } : undefined),
    walk: async (sessionID, { agent, model }) => {
      if (failWalk) throw new Error("no user message");
      walked.push(`${agent}:${model}`);
      guard.event(idle);
      guard.prompt(sessionID);
    },
  });
  return { guard, interrupted, shown, walked, logged };
}

test("a file agent's refused model hands its turn down the chain: each model once, in order, until one answers", async () => {
  const run = walking();
  for (const model of ["scripted/m1", "backup/b1", "scripted/m2"]) {
    run.guard.event(step(model));
    run.guard.event(retry);
    await settle();
  }
  run.guard.event(step("backup/b2", { completed: true }));
  run.guard.event(idle);
  assert.deepEqual(run.walked, ["file-executor:backup/b1", "file-executor:scripted/m2", "file-executor:backup/b2"]);
  assert.deepEqual(run.interrupted, []);
  assert.deepEqual(run.shown, []);
  // The answered turn is over: a new prompt's refusal starts the chain again.
  run.guard.prompt(SESSION);
  run.guard.event(step("scripted/m1"));
  run.guard.event(retry);
  await settle();
  assert.deepEqual(run.walked.at(-1), "file-executor:backup/b1");
});

test("a file agent's turn every model refuses asks each once, then ends with the error naming them", async () => {
  const run = walking();
  for (const model of ["scripted/m1", "backup/b1", "scripted/m2", "backup/b2"]) {
    run.guard.event(step(model));
    run.guard.event(retry);
    await settle();
  }
  await settle();
  assert.deepEqual(run.walked, ["file-executor:backup/b1", "file-executor:scripted/m2", "file-executor:backup/b2"]);
  assert.deepEqual(run.interrupted, [SESSION]);
  assert.deepEqual(run.shown, ["oh-my-openagent's runtime fallback is spent: tried scripted/m1, backup/b1, scripted/m2, backup/b2; none answered"]);
});

test("a refusal OpenCode reports twice is walked once; the attempts limit and a failed prompt end the turn", async () => {
  const twice = walking();
  twice.guard.event(step("scripted/m1"));
  twice.guard.event(retry);
  twice.guard.event(retry);
  await settle();
  assert.deepEqual(twice.walked, ["file-executor:backup/b1"]);
  const limited = walking({ attempts: 1 });
  for (const model of ["scripted/m1", "backup/b1"]) {
    limited.guard.event(step(model));
    limited.guard.event(retry);
    await settle();
  }
  await settle();
  assert.deepEqual(limited.walked, ["file-executor:backup/b1"]);
  assert.deepEqual(limited.interrupted, [SESSION]);
  assert.match(limited.logged.join("\n"), /its 1 attempts are spent/);
  const failing = walking({ failWalk: true });
  failing.guard.event(step("scripted/m1"));
  failing.guard.event(retry);
  await settle();
  await settle();
  assert.deepEqual(failing.interrupted, [SESSION]);
  assert.deepEqual(failing.shown, ["oh-my-openagent's runtime fallback is spent: tried scripted/m1; none answered"]);
});

test("an agent without a bridge chain keeps OpenCode's own retry: nothing is walked or stopped", async () => {
  const run = walking();
  const other = (/** @type {any} */ event) => JSON.parse(JSON.stringify(event).replaceAll("file-executor", "general"));
  run.guard.event(other(step("scripted/m1")));
  run.guard.event(retry);
  run.guard.event(retry);
  await settle();
  assert.deepEqual(run.walked, []);
  assert.deepEqual(run.interrupted, []);
});

test("a refusal during a compaction keeps OpenCode's own retry: nothing is walked or stopped, and the walk goes on after it", async () => {
  const run = walking();
  run.guard.event(step("scripted/m1"));
  run.guard.event(retry);
  await settle();
  assert.deepEqual(run.walked, ["file-executor:backup/b1"]);
  run.guard.event({ type: "session.compaction.started", properties: { sessionID: SESSION } });
  run.guard.event(step("backup/b1"));
  run.guard.event(retry);
  run.guard.event(retry);
  await settle();
  assert.deepEqual(run.walked, ["file-executor:backup/b1"]);
  assert.deepEqual(run.interrupted, []);
  assert.deepEqual(run.shown, []);
  run.guard.event({ type: "session.compacted", properties: { sessionID: SESSION } });
  run.guard.event(step("backup/b1"));
  run.guard.event(retry);
  await settle();
  assert.deepEqual(run.walked, ["file-executor:backup/b1", "file-executor:scripted/m2"]);
  assert.deepEqual(run.interrupted, []);
});

test("a walk step stops the run, then prompts the session again on the model with the turn's last user message and agent", async () => {
  /** @type {string[]} */ const calls = [];
  const ctx = { session: { interrupt: async (/** @type {any} */ input) => { calls.push(`interrupt ${input.sessionID}`); } } };
  const transcript = /** @type {any} */ ({
    messages: () => [
      { info: { role: "user" }, parts: [{ type: "text", text: "first" }] },
      { info: { role: "assistant" }, parts: [{ type: "text", text: "..." }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "Do it." }, { type: "text", text: "<system-reminder>", synthetic: true }, { type: "file", mime: "text/plain", url: "file:///a.txt", filename: "a.txt" }] },
    ],
  });
  const sessions = { promptAsync: async (/** @type {any} */ input) => { calls.push(`prompt ${JSON.stringify(input)}`); return { data: {} }; } };
  await walkTo(ctx, transcript, sessions, SESSION, { agent: "file-executor", model: "backup/b1(high)" });
  assert.deepEqual(calls, [
    `interrupt ${SESSION}`,
    `prompt ${JSON.stringify({ path: { id: SESSION }, body: { agent: "file-executor", model: { providerID: "backup", modelID: "b1" }, variant: "high", parts: [{ type: "text", text: "Do it." }, { type: "file", mime: "text/plain", url: "file:///a.txt", filename: "a.txt" }] } })}`,
  ]);
  await assert.rejects(walkTo(ctx, /** @type {any} */ ({ messages: () => [] }), sessions, SESSION, { agent: "file-executor", model: "scripted/m2" }), /no user message/);
});

/**
 * oh-my-openagent's own configuration loader and agent resolver from the pinned release, installed from the registry
 * into a scratch prefix: the release exports only its plugin, so a copy of its bundle beside the original (whose
 * imports then resolve the same) adds one export line. Test-only; the bridge never runs a copy of oh-my-openagent.
 * @param {import("node:test").TestContext} t
 */
async function pinnedLoader(t) {
  const prefix = mkdtempSync(join(tmpdir(), "fallback-every-agent-omo-"));
  t.after(() => rmSync(prefix, { recursive: true, force: true }));
  const pin = manifest.dependencies["oh-my-openagent"];
  execFileSync("npm", ["install", "--prefix", prefix, "--no-save", "--no-package-lock", "--ignore-scripts", "--no-audit", "--no-fund", `oh-my-openagent@${pin}`], { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, npm_config_offline: "false" } });
  const runtime = dirname(createRequire(createRequire(join(prefix, "node_modules", "oh-my-openagent", "package.json")).resolve("oh-my-openagent/package.json")).resolve("oh-my-opencode/package.json"));
  const copy = join(runtime, "dist", "fallback-every-agent-loader.mjs");
  writeFileSync(copy, `${readFileSync(join(runtime, "dist", "index.js"), "utf8")}\nexport { loadPluginConfig as loadPluginConfigForTest, getFallbackModelsForSession as fallbackModelsForTest, normalizeAgentName as normalizeAgentNameForTest, AGENT_NAMES as agentNamesForTest };\n`);
  return { pin, omo: await import(pathToFileURL(copy).href) };
}

test("the bridge reads each chain as the pinned oh-my-openagent's own loader does, and names the agents its runtime fallback names", async (t) => {
  const { pin, omo } = await pinnedLoader(t);
  assert.deepEqual([...omo.agentNamesForTest].sort(), [...OMO_FALLBACK_AGENTS].sort(), `oh-my-openagent ${pin}'s runtime fallback names other agents`);
  for (const agent of ["file-executor", "config-runner", "OpenCode-Builder", "task-plan-checker", "Sisyphus", "general", "planner-of-things"]) assert.equal(omoFallbackAgent(agent), omo.normalizeAgentNameForTest(agent), agent);
  const cases = [
    { user: { "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": CHAIN } } } },
    { user: { runtime_fallback: RUNTIME, agents: { "file-executor": CHAIN } } },
    { user: { runtime_fallback: RUNTIME, agents: { "file-executor": CHAIN } }, project: { "[opencode]": { agents: { "file-executor": { fallback_models: ["scripted/m2"] } } } } },
    { user: { "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": { fallback_models: ["backup/b2"] } } } }, project: { agents: { "file-executor": CHAIN } } },
    { user: { "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": { models: ["scripted/m1", "backup/b1", "scripted/m2"] } } } } },
    { user: { "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": { models: ["scripted/m1", "backup/b2"], fallback_models: ["backup/b1"] } } } } },
    { user: { agents: { "file-executor": { models: ["scripted/m1", "backup/b1", "scripted/m2"] } }, "[opencode]": { runtime_fallback: RUNTIME } } },
    { user: { "[opencode]": { runtime_fallback: RUNTIME, categories: { quick: { fallback_models: ["backup/b1", "backup/b2"] } }, agents: { "file-executor": { category: "quick" } } } } },
    { user: { categories: { quick: { fallback_models: ["backup/b1"] } }, "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": { category: "quick" } } } } },
    { user: { "[opencode]": { runtime_fallback: RUNTIME, disabled_providers: ["backup"], agents: { "file-executor": CHAIN } } } },
    { user: { disabled_providers: ["backup"], "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": CHAIN } } } },
    { user: { "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": CHAIN } }, profiles: { p: { agents: { "file-executor": { fallback_models: ["scripted/m2"] } } } } }, env: { OMO_PROFILE: "p" } },
    { user: { "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": CHAIN } }, profiles: { p: { "[opencode]": { agents: { "file-executor": { fallback_models: ["scripted/m2"] } } } } } }, env: { OMO_PROFILE: "p" } },
    { user: { "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": { model: "scripted/m1", fallback_models: "backup/b1" } } } } },
    { user: { "[opencode]": { runtime_fallback: RUNTIME, agents: { "file-executor": { model: "scripted/m1", fallback_models: [{ model: "backup/b1", variant: "high" }, "scripted/m2"] } } } } },
    { userText: `{\n // a comment\n "[opencode]": { "runtime_fallback": { "enabled": true, }, /* block */ "agents": { "file-executor": { "model": "scripted/m1", "fallback_models": ["backup/b1", "scripted/m2",], }, }, },\n}\n` },
    { user: { "[opencode]": { runtime_fallback: true, agents: { "file-executor": CHAIN } } } },
    { user: { "[opencode]": { agents: { "file-executor": CHAIN } } }, project: { "[opencode]": { runtime_fallback: { enabled: true, max_fallback_attempts: 2 } } } },
    { user: { "[opencode]": { runtime_fallback: RUNTIME, agents: { "File-Executor": CHAIN } } }, agents: ["File-Executor", "file-executor"] },
  ];
  const saved = { HOME: process.env.HOME, OMO_PROFILE: process.env.OMO_PROFILE };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const [index, item] of cases.entries()) {
    const dirs = configured(t, item);
    process.env.HOME = dirs.home;
    if (item.env?.OMO_PROFILE === undefined) delete process.env.OMO_PROFILE;
    else process.env.OMO_PROFILE = item.env.OMO_PROFILE;
    const config = omo.loadPluginConfigForTest(dirs.work, {});
    const read = readChainConfig(dirs.work, { ...dirs.env, ...item.env });
    for (const agent of item.agents ?? ["file-executor"]) {
      const expected = { chain: omo.fallbackModelsForTest("ses_case", agent, config), enabled: config.runtime_fallback?.enabled === true, attempts: config.runtime_fallback?.max_fallback_attempts ?? 3 };
      const got = { chain: chainOf(/** @type {any} */ (read.config), agent).fallbacks ?? [], enabled: read.config?.runtime_fallback.enabled, attempts: read.config?.runtime_fallback.max_fallback_attempts };
      assert.deepEqual(got, expected, `case ${index} (${agent}): ${JSON.stringify(item)}`);
    }
  }
});
