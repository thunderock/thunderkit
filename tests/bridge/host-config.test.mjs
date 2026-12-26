// @ts-check
// What oh-my-openagent's `config` hook and its `provider.list` calls see of OpenCode 2's default model and providers,
// without a host: OpenCode 1.19.6's provider list fields (measured from its `/provider` answer, the call oh-my-openagent
// made through its client), the host configuration (`model`, `provider`), and the hook running again once OpenCode
// lists the providers of the user's configuration.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHold, followHostConfig, holdPrompts, registerAgents } from "../../opencode/bridge/agents.js";
import { createTranscript } from "../../opencode/bridge/transcript.js";
import { hostConfig, v1Client, v1Providers } from "../../opencode/bridge/v1-input.js";

/** OpenCode 1.19.6's provider list: the fields of every provider and of every model (`family` on some models only). */
const V1_PROVIDER = ["env", "id", "models", "name", "options", "source"];
const V1_MODEL = ["api", "capabilities", "cost", "family", "headers", "id", "limit", "name", "options", "providerID", "release_date", "status", "variants"];
const V1_CAPABILITIES = ["attachment", "input", "interleaved", "output", "reasoning", "temperature", "toolcall"];
const V1_MEDIA = ["audio", "image", "pdf", "text", "video"];

/** A synthetic credential. */
const KEY = "synthetic-provider-key";

/** OpenCode 2.6.6's provider and model rows as its domains list them (shapes read from a 2.6.6 server). */
const rows = () => ({
  providers: [
    { id: "deepseek", integrationID: "deepseek", name: "DeepSeek", activation: "enabled", package: "@opencode/ai/providers/deepseek", settings: { apiKey: KEY, baseURL: "http://127.0.0.1:1/v1" } },
    { id: "scripted", name: "scripted", activation: "enabled", package: "@opencode/ai/providers/openai-compatible", settings: { apiKey: KEY, baseURL: "http://127.0.0.1:1/v1", provider: "scripted" }, headers: { "x-team": "a" } },
    { id: "idle", name: "Idle", activation: "enabled", package: "@opencode/ai/providers/openai-compatible", settings: {} },
  ],
  models: [
    {
      id: "deepseek-flash", modelID: "deepseek-flash", providerID: "deepseek", type: "chat", family: "deepseek-flash", name: "DeepSeek Flash",
      compatibility: { reasoningField: "reasoning_content", maxTokensField: "max_tokens" }, package: "@opencode/ai/providers/deepseek",
      settings: { apiKey: KEY, baseURL: "http://127.0.0.1:1/v1" }, capabilities: { tools: true, input: ["text", "image"], output: ["text"], temperature: true },
      variants: [{ id: "none", body: { thinking: { type: "disabled" } } }, { id: "max", settings: { reasoningEffort: "max" }, body: { thinking: { type: "enabled" } } }],
      experimental: { defaultVariant: "high" }, time: { released: Date.UTC(2026, 11, 14) }, cost: [{ input: 0.15, output: 0.6, cache: { read: 0.003, write: 0 } }],
      status: "active", enabled: true, limit: { context: 1048576, output: 393216 },
    },
    {
      id: "m1", modelID: "m1", providerID: "scripted", name: "m1", package: "@opencode/ai/providers/openai-compatible",
      settings: { apiKey: KEY, baseURL: "http://127.0.0.1:1/v1", provider: "scripted", store: false }, capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      variants: [{ id: "high", body: { scripted_variant: "high" } }], time: { released: 0 }, cost: [], status: "active", enabled: true, limit: { context: 50000, output: 8000 }, headers: { "x-model": "m1" },
    },
  ],
});

/** A plugin context with OpenCode 2's provider and model domains. @param {ReturnType<typeof rows>} state */
const domains = (state) => ({
  provider: { list: async () => ({ data: state.providers }) },
  model: { list: async () => ({ data: state.models }), default: async () => ({ data: state.models[1] }) },
});

test("the provider list oh-my-openagent receives carries OpenCode 1.19.6's fields and no field 1.x did not carry", async () => {
  const list = (await v1Client(domains(rows()), createTranscript(), () => {}).provider.list()).data;
  assert.deepEqual(Object.keys(list).sort(), ["all", "connected", "default"]);
  assert.deepEqual(list.connected, ["deepseek", "scripted"]);
  for (const provider of list.all) {
    assert.deepEqual(Object.keys(provider).sort(), V1_PROVIDER, `provider ${provider.id}`);
    for (const [id, model] of Object.entries(provider.models)) {
      const fields = Object.keys(model).sort();
      assert.deepEqual(fields, V1_MODEL.filter((field) => field !== "family" || fields.includes("family")), `model ${id}`);
      assert.deepEqual(Object.keys(model.api).sort(), ["id", "npm", "url"]);
      assert.deepEqual(Object.keys(model.capabilities).sort(), V1_CAPABILITIES);
      for (const side of ["input", "output"]) assert.deepEqual(Object.keys(model.capabilities[side]).sort(), V1_MEDIA);
      assert.deepEqual(Object.keys(model.cost).sort(), ["cache", "input", "output"]);
      assert.deepEqual(Object.keys(model.cost.cache).sort(), ["read", "write"]);
      assert.deepEqual(Object.keys(model.limit).sort(), ["context", "output"]);
    }
  }
  const [deepseek, scripted, idle] = list.all;
  assert.deepEqual(idle.models, {});
  assert.deepEqual(deepseek.models["deepseek-flash"], {
    id: "deepseek-flash",
    providerID: "deepseek",
    api: { id: "deepseek-flash", url: "http://127.0.0.1:1/v1", npm: "@opencode/ai/providers/deepseek" },
    name: "DeepSeek Flash",
    family: "deepseek-flash",
    capabilities: { temperature: true, reasoning: true, attachment: true, toolcall: true, input: { text: true, audio: false, image: true, video: false, pdf: false }, output: { text: true, audio: false, image: false, video: false, pdf: false }, interleaved: { field: "reasoning_content" } },
    cost: { input: 0.15, output: 0.6, cache: { read: 0.003, write: 0 } },
    limit: { context: 1048576, output: 393216 },
    status: "active",
    options: {},
    headers: {},
    release_date: "2026-12-14",
    variants: { none: {}, max: { reasoningEffort: "max" } },
  });
  // The API key sits in the provider's options, where OpenCode 1.x's list kept it; a model's options hold only the
  // settings of its own.
  assert.deepEqual(scripted.options, { apiKey: KEY, baseURL: "http://127.0.0.1:1/v1", provider: "scripted", headers: { "x-team": "a" } });
  assert.equal(scripted.source, "custom");
  assert.deepEqual(scripted.env, []);
  assert.deepEqual(scripted.models.m1.options, { store: false });
  assert.deepEqual(scripted.models.m1.headers, { "x-model": "m1" });
  assert.equal(scripted.models.m1.release_date, "");
  assert.deepEqual(scripted.models.m1.variants, { high: {} });
  assert.deepEqual(scripted.models.m1.cost, { input: 0, output: 0, cache: { read: 0, write: 0 } });
  for (const provider of list.all) {
    for (const model of Object.values(provider.models)) assert.ok(!JSON.stringify(model).includes(KEY), `model ${model.id} carries no credential`);
  }
});

test("the client oh-my-openagent gets has no model namespace, as OpenCode 1.19.6's plugin client had none, and its checks for one report nothing unmapped", async () => {
  // OpenCode 1.19.6's plugin client (measured): `_client, global, project, pty, config, tool, instance, path, vcs,
  // session, command, provider, find, file, app, mcp, lsp, formatter, tui, auth, event`; oh-my-openagent checks
  // `client?.model?.list` before each of its three calls, and on 1.19.6 took the path without it.
  /** @type {string[]} */
  const logged = [];
  const client = /** @type {any} */ (v1Client(domains(rows()), createTranscript(), (line) => logged.push(line)));
  assert.equal(client.model, undefined);
  assert.equal(client?.model?.list, undefined);
  assert.equal("model" in client, false);
  assert.ok(!Object.keys(client).includes("model"));
  assert.ok((await client.provider.list()).data.all.length > 0, "the provider list is still served");
  assert.deepEqual(logged.filter((line) => line.startsWith("unmapped") && line.includes("model")), [], "nothing about a model namespace is logged as unmapped");
  // A namespace 1.19.6 did have and the bridge does not serve is still reported as unmapped when called.
  await client.find.files({});
  assert.ok(logged.includes("unmapped oh-my-openagent client call: find.files"));
});

test("the host configuration names the configured default model and each connected provider with its models' names and limits", async () => {
  const list = await v1Providers(domains(rows()));
  assert.deepEqual(hostConfig("scripted/m1", list), {
    model: "scripted/m1",
    provider: {
      deepseek: { name: "DeepSeek", models: { "deepseek-flash": { name: "DeepSeek Flash", limit: { context: 1048576, output: 393216 } } } },
      scripted: { name: "scripted", options: { headers: { "x-team": "a" } }, models: { m1: { name: "m1", limit: { context: 50000, output: 8000 } } } },
    },
  });
  assert.deepEqual(Object.keys(hostConfig(undefined, list)), ["provider"], "no model when the configuration names none, as under OpenCode 1.x");
});

/**
 * A plugin context whose model domain runs the model transforms a plugin registered whenever it lists its models,
 * with `defaultModel` as the default the transforms before them set, and whose event domain a test feeds.
 * @param {ReturnType<typeof rows>} state @param {{ providerID: string, modelID: string } | undefined} defaultModel
 */
function host(state, defaultModel) {
  /** @type {((editor: any) => void)[]} */
  const modelTransforms = [];
  /** @type {((editor: any) => void)[]} */
  const agentTransforms = [];
  /** @type {any[]} */
  const queue = [];
  /** @type {() => void} */
  let wake = () => {};
  const ctx = {
    ...domains(state),
    model: {
      ...domains(state).model,
      list: async () => {
        for (const transform of modelTransforms) transform({ default: { get: () => defaultModel } });
        return { data: state.models };
      },
      transform: async (/** @type {(editor: any) => void} */ callback) => { modelTransforms.push(callback); },
    },
    agent: { transform: async (/** @type {(editor: any) => void} */ callback) => { agentTransforms.push(callback); } },
    event: {
      subscribe: (/** @type {{ signal?: AbortSignal }} */ { signal } = {}) => ({
        async *[Symbol.asyncIterator]() {
          while (!signal?.aborted) {
            if (queue.length > 0) yield queue.shift();
            else await new Promise((resolve) => { wake = () => resolve(undefined); signal?.addEventListener("abort", () => resolve(undefined), { once: true }); });
          }
        },
      }),
    },
  };
  /** @param {any} event */
  const push = (event) => { queue.push(event); wake(); };
  return { ctx, push, modelTransforms, agentTransforms };
}

/** @param {() => boolean} condition @param {string} what */
async function until(condition, what) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting until ${what}`);
}

test("while the config hook runs again its toasts are logged and not shown; otherwise they are shown", async () => {
  /** @type {any[]} */ const shown = [];
  /** @type {string[]} */ const logged = [];
  const quiet = { active: true };
  const client = v1Client(domains(rows()), createTranscript(), (line) => logged.push(line), { toasts: { showToast: async (input) => { shown.push(input); return { data: true }; } }, quiet });
  const body = { title: "Skill load error", message: "Failed to load skill ~/.claude/skills", variant: "warning" };
  assert.deepEqual(await client.tui.showToast({ body }), { data: true });
  assert.deepEqual(shown, []);
  assert.deepEqual(logged, [`oh-my-openagent toast repeated while its configuration hook ran again, not shown: ${JSON.stringify(body)}`]);
  quiet.active = false;
  await client.tui.showToast({ body });
  assert.deepEqual(shown, [{ body }]);
});

test("once OpenCode lists its providers, the config hook runs again with the configured default model and the providers' limits, and the agents are applied again", async () => {
  const { ctx, push, modelTransforms, agentTransforms } = host(rows(), { providerID: "scripted", modelID: "m1" });
  /** @type {any[]} */ const seen = [];
  /** @type {any[]} */ const applied = [];
  /** @type {string[]} */ const logged = [];
  const quiet = { active: false };
  /** @type {boolean[]} */ const quietDuringRun = [];
  const configure = async (/** @type {any} */ config) => {
    seen.push(structuredClone(config));
    quietDuringRun.push(quiet.active);
    config.agent.oracle = { model: config.model };
  };
  const stop = followHostConfig(ctx, configure, { replace: async (config) => { applied.push(config); } }, (line) => logged.push(line), { quiet }).stop;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(modelTransforms.length + agentTransforms.length, 0, "nothing is registered before OpenCode reports a change, so the model transform runs after OpenCode's own configuration");
  push({ type: "model.updated", data: {} });
  await until(() => applied.length === 1, "the agents are applied again");
  assert.equal(modelTransforms.length, 1);
  assert.equal(agentTransforms.length, 1);
  // The agent transform gives every subagent rule, the user's among them, to oh-my-openagent's task.
  const build = { id: "build", permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "subagent", resource: "*", effect: "deny" }] };
  agentTransforms[0]({ list: () => [build], update: (/** @type {string} */ _id, /** @type {(agent: any) => void} */ edit) => edit(build) });
  assert.deepEqual(build.permissions.at(-1), { action: "task", resource: "*", effect: "deny" });
  assert.equal(seen[0].model, "scripted/m1");
  assert.deepEqual(seen[0].provider.scripted.models.m1.limit, { context: 50000, output: 8000 });
  assert.deepEqual(Object.keys(seen[0]).sort(), ["agent", "command", "mcp", "model", "provider"]);
  assert.deepEqual(applied[0].agent, { oracle: { model: "scripted/m1" } });
  assert.deepEqual(quietDuringRun, [true], "the toasts a run repeats are kept from being shown while it runs");
  assert.equal(quiet.active, false, "and shown again once it is done");
  assert.deepEqual(logged, ["oh-my-openagent's configuration hook ran again with OpenCode's default model scripted/m1 and providers deepseek, scripted; its agents were applied again"]);
  // The same default model and providers again: nothing runs.
  push({ type: "provider.updated", data: {} });
  push({ type: "model.updated", data: {} });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(seen.length, 1);
  assert.equal(modelTransforms.length, 1, "the transforms are registered once");
  await stop();
});

/** @param {string} pattern @param {string} value */
const matches = (pattern, value) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "s").test(value);

/** The effect the rules give an action on any resource: the last matching rule, else ask. @param {any[]} rules @param {string} action */
const effect = (rules, action) => rules.findLast((rule) => matches(rule.action, action) && matches(rule.resource, "*"))?.effect ?? "ask";

test("an oh-my-openagent agent's own rules come after the global rules OpenCode's configuration adds once the bridge has edited the agents, and the user's own rules for the agent stay last", async () => {
  const { ctx, push, agentTransforms } = host(rows(), { providerID: "scripted", modelID: "m1" });
  const omo = { permission: { webfetch: "allow" }, agent: { oracle: { mode: "subagent", permission: { write: "deny", edit: "deny", task: "deny" } } } };
  const agents = await registerAgents(ctx, structuredClone(omo), () => {});
  // OpenCode's own configuration transform registers after the plugin's setup: it gives every agent the configuration's
  // global rules after the rules it has, then an agent the rules the configuration gives it.
  const global = [{ action: "*", resource: "*", effect: "ask" }];
  const user = [{ action: "webfetch", resource: "*", effect: "deny" }];
  agentTransforms.push((/** @type {any} */ editor) => {
    for (const agent of editor.list()) editor.update(agent.id, (/** @type {any} */ edited) => { edited.permissions.push(...structuredClone(global)); });
    editor.update("oracle", (/** @type {any} */ edited) => { edited.permissions.push(...structuredClone(user)); });
  });
  const { stop } = followHostConfig(ctx, async (config) => { Object.assign(config, structuredClone(omo)); }, agents, () => {});
  push({ type: "model.updated", data: {} });
  await until(() => agentTransforms.length === 3, "the bridge registers its agent transform after OpenCode's");
  await new Promise((resolve) => setTimeout(resolve, 20));
  // OpenCode builds its agents by running the transforms in the order they were registered.
  const built = new Map([["build", { id: "build", permissions: [{ action: "*", resource: "*", effect: "allow" }] }], ["general", { id: "general", permissions: [{ action: "*", resource: "*", effect: "allow" }] }]]);
  const editor = {
    list: () => [...built.values()],
    get: (/** @type {string} */ id) => built.get(id),
    default: () => {},
    update: (/** @type {string} */ id, /** @type {(agent: any) => void} */ edit) => {
      const agent = built.get(id) ?? { id, permissions: [{ action: "*", resource: "*", effect: "allow" }] };
      edit(agent);
      built.set(id, agent);
    },
    remove: (/** @type {string} */ id) => { built.delete(id); },
  };
  for (const transform of agentTransforms) transform(editor);
  const rules = (/** @type {string} */ id) => /** @type {any[]} */ (built.get(id)?.permissions);
  assert.equal(effect(rules("oracle"), "edit"), "deny", "oracle's own deny beats the global ask");
  assert.equal(effect(rules("oracle"), "subagent"), "deny");
  assert.equal(effect(rules("oracle"), "read"), "ask", "the global rule governs what oracle's own rules leave out");
  assert.deepEqual(rules("oracle").at(-1), user[0], "the user's own rule for oracle keeps the last word");
  assert.equal(effect(rules("build"), "edit"), "ask", "an agent oh-my-openagent gives no rules of its own keeps the global ask");
  assert.deepEqual(rules("build").at(-1), global[0]);
  assert.deepEqual(rules("general").slice(1), rules("build").slice(1));
  // Built again, the agents come out the same.
  const before = structuredClone([...built.values()]);
  built.clear();
  built.set("build", { id: "build", permissions: [{ action: "*", resource: "*", effect: "allow" }] });
  built.set("general", { id: "general", permissions: [{ action: "*", resource: "*", effect: "allow" }] });
  for (const transform of agentTransforms) transform(editor);
  assert.deepEqual([...built.values()], before);
  await stop();
});

test("a default model and providers that change run the hook again; a failed run is logged and the next change still runs", async () => {
  const state = rows();
  const { ctx, push } = host(state, undefined);
  /** @type {any[]} */ const seen = [];
  /** @type {string[]} */ const logged = [];
  let fail = true;
  const configure = async (/** @type {any} */ config) => {
    seen.push(structuredClone(config));
    if (fail) throw new Error("hook failed");
  };
  const { ready, stop } = followHostConfig(ctx, configure, { replace: async () => {} }, (line) => logged.push(line));
  let settled = false;
  void ready.then(() => { settled = true; });
  push({ type: "provider.updated", data: {} });
  await until(() => logged.length === 1, "the failure is logged");
  await until(() => settled, "a failed first run settles ready: prompts do not wait for a run that will not come");
  assert.equal(seen[0].model, undefined, "no default model when the configuration names none");
  assert.deepEqual(logged, ["oh-my-openagent's configuration hook did not run again: hook failed"]);
  fail = false;
  state.models[1] = { ...state.models[1], limit: { context: 20000, output: 8000 } };
  push({ type: "model.updated", data: {} });
  await until(() => logged.length === 2, "the second run is logged");
  assert.deepEqual(seen[1].provider.scripted.models.m1.limit, { context: 20000, output: 8000 });
  await stop();
});

test("ready settles only once the hook has run again and the agents are applied; an evaluation that finds nothing new does not settle it, and stopping does", async () => {
  const { ctx, push } = host(rows(), { providerID: "scripted", modelID: "m1" });
  /** @type {() => void} */
  let finishReplace = () => {};
  const replace = () => new Promise((resolve) => { finishReplace = () => resolve(undefined); });
  const first = followHostConfig(ctx, async () => {}, { replace }, () => {});
  let settled = false;
  void first.ready.then(() => { settled = true; });
  push({ type: "model.updated", data: {} });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(settled, false, "not while OpenCode is still building its agents again");
  finishReplace();
  await until(() => settled, "ready settles once the agents are applied again");
  await first.stop();
  // OpenCode can say its providers changed before it lists any model: that evaluation finds what the hook saw at setup
  // and runs nothing, and the prompts keep waiting for the run that follows once OpenCode lists its models.
  const state = { providers: rows().providers, models: /** @type {any[]} */ ([]) };
  const early = host(state, undefined);
  /** @type {any[]} */ const runs = [];
  const second = followHostConfig(early.ctx, async (config) => { runs.push(config); }, { replace: async () => {} }, () => {});
  let secondSettled = false;
  void second.ready.then(() => { secondSettled = true; });
  early.push({ type: "provider.updated", data: {} });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(runs, [], "nothing to run without models");
  assert.equal(secondSettled, false, "an evaluation that finds nothing new does not settle ready");
  state.models = rows().models;
  early.push({ type: "model.updated", data: {} });
  await until(() => secondSettled, "the run after OpenCode lists its models settles ready");
  assert.equal(runs.length, 1);
  await second.stop();
  // Stopping settles a ready that no run settled.
  const idle = followHostConfig(host(rows(), undefined).ctx, async () => {}, { replace: async () => {} }, () => {});
  await idle.stop();
  await idle.ready;
});

/** A session domain whose `prompt` hooks a test runs. */
function promptHooks() {
  /** @type {((prompt: { sessionID: string }) => Promise<void>)[]} */
  const hooks = [];
  const ctx = { session: { hook: async (/** @type {string} */ name, /** @type {any} */ callback) => { if (name === "prompt") hooks.push(callback); } } };
  return { ctx, hooks };
}

test("a prompt that arrives before the config hook has run again waits until it has; once it has, no prompt waits", async () => {
  const { ctx, hooks } = promptHooks();
  /** @type {() => void} */
  let settle = () => {};
  const ready = new Promise((resolve) => { settle = () => resolve(undefined); });
  /** @type {string[]} */ const logged = [];
  await holdPrompts(ctx, createHold(/** @type {Promise<void>} */ (ready), (line) => logged.push(line), { waitMs: 5000 }));
  assert.equal(hooks.length, 1, "one prompt hook");
  let passed = false;
  const held = hooks[0]({ sessionID: "ses_early" }).then(() => { passed = true; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(passed, false, "the prompt is held");
  settle();
  await held;
  assert.equal(logged.length, 1);
  assert.match(logged[0], /^the prompt of session ses_early waited \d+ ms until oh-my-openagent's configuration hook had run again with OpenCode's default model and providers$/);
  const started = Date.now();
  await hooks[0]({ sessionID: "ses_later" });
  assert.ok(Date.now() - started < 50, "a later prompt goes straight on");
  assert.equal(logged.length, 1, "and is not logged");
});

test("prompts and commands that wait longer than the shared bound go ahead together, the bridge logs it, and later ones do not wait", async () => {
  const { ctx, hooks } = promptHooks();
  /** @type {string[]} */ const logged = [];
  const hold = createHold(new Promise(() => {}), (line) => logged.push(line), { waitMs: 100 });
  await holdPrompts(ctx, hold);
  const started = Date.now();
  await Promise.all([hooks[0]({ sessionID: "ses_a" }), hooks[0]({ sessionID: "ses_b" }), hold.wait("the command ulw-execute of session ses_c")]);
  const waited = Date.now() - started;
  assert.ok(waited >= 90 && waited < 1000, `all went ahead at the bound, together (${waited} ms)`);
  const rest = ": oh-my-openagent's configuration hook has not run again with OpenCode's default model and providers, so it runs with the agents of the hook's first run; later prompts and commands do not wait";
  assert.deepEqual(logged.map((line) => line.replace(/\d+ ms/, "N ms")).sort(), ["the command ulw-execute of session ses_c", "the prompt of session ses_a", "the prompt of session ses_b"].map((subject) => `${subject} went ahead after N ms${rest}`));
  const later = Date.now();
  await hooks[0]({ sessionID: "ses_d" });
  await hold.wait("the command ulw-execute of session ses_e");
  assert.ok(Date.now() - later < 50, "a later prompt or command does not wait");
  assert.equal(logged.length, 3);
});
