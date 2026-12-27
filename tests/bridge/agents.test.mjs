// @ts-check
// The agent bridge without a host: oh-my-openagent's OpenCode 1.x agent configuration becomes OpenCode 2 agents,
// rules and request settings with OpenCode 1.x precedence. Rules are judged the way both hosts judge them: the last
// rule whose action and resource patterns match decides.
import { test } from "node:test";
import assert from "node:assert/strict";
import { agentSettings, editAgents, lowerReasoning, mirrorSubagentRules, modelRef, ownRulesLast, permissionRules, registerAgents, unmappedFields, withTaskRules, withTools } from "../../opencode/bridge/agents.js";
import { registerSessionHooks } from "../../opencode/bridge/session-hooks.js";

/** @param {string} pattern @param {string} value */
const matches = (pattern, value) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "s").test(value);

/** The effect the rules give an action on a resource; with no rule OpenCode asks. @param {any[]} rules @param {string} action */
const effect = (rules, action, resource = "*") => rules.findLast((rule) => matches(rule.action, action) && matches(rule.resource, resource))?.effect ?? "ask";

/** An agent editor with OpenCode 2's shape; `update` on a new id creates the agent from the host's defaults. @param {any[]} initial */
function fakeEditor(initial) {
  const agents = new Map(initial.map((agent) => [agent.id, structuredClone(agent)]));
  /** @type {(string | undefined)[]} */
  const defaults = [];
  const editor = {
    list: () => [...agents.values()],
    get: (/** @type {string} */ id) => agents.get(id),
    default: (/** @type {string | undefined} */ id) => { defaults.push(id); },
    update: (/** @type {string} */ id, /** @type {(agent: any) => void} */ edit) => {
      const agent = agents.get(id) ?? { id, name: id, mode: "primary", hidden: false, permissions: [{ action: "*", resource: "*", effect: "allow" }] };
      edit(agent);
      agents.set(id, agent);
    },
    remove: (/** @type {string} */ id) => { agents.delete(id); },
  };
  return { editor, agents, defaults };
}

const native = [
  { id: "build", name: "Build", mode: "primary", hidden: false, permissions: [{ action: "*", resource: "*", effect: "allow" }] },
  { id: "plan", name: "Plan", mode: "primary", hidden: false, permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "deny" }] },
  { id: "general", name: "General", mode: "subagent", hidden: false, permissions: [{ action: "*", resource: "*", effect: "allow" }] },
];

/** A configuration shaped like the one oh-my-openagent's `config` hook writes. */
const config = {
  default_agent: "Sisyphus - ultraworker",
  permission: { webfetch: "allow", external_directory: "allow", task: "deny" },
  tools: { "grep_app_*": false, "task_*": false },
  agent: {
    "Sisyphus - ultraworker": { name: "Sisyphus - ultraworker", mode: "primary", model: "vendor/large-model", variant: "max", prompt: "SISYPHUS PROMPT", description: "orchestrator", color: "#00CED1", maxTokens: 64000, order: 1, permission: { task: "allow", question: "allow", "task_*": "allow" } },
    sisyphus: { name: "Sisyphus - ultraworker", mode: "primary", hidden: true, model: "vendor/large-model", prompt: "SISYPHUS PROMPT", order: 1 },
    oracle: { mode: "subagent", model: "vendor/reasoning-model", variant: "xhigh", prompt: "ORACLE PROMPT", temperature: 0.1, reasoningEffort: "xhigh", textVerbosity: "high", permission: { write: "deny", edit: "deny", apply_patch: "deny", task: "deny" } },
    "multimodal-looker": { mode: "subagent", prompt: "LOOKER PROMPT", permission: { "*": "deny", read: "allow" } },
    explore: { mode: "subagent", prompt: "EXPLORE PROMPT", permission: { "grep_app_*": "allow" } },
    junior: { prompt: "JUNIOR PROMPT", top_p: 0.9, thinking: { type: "enabled", budgetTokens: 32000 }, options: { store: false }, steps: 7 },
    build: { mode: "subagent", hidden: true },
    plan: { disable: true },
  },
};

test("OpenCode 1.x permission names become the OpenCode 2 actions their tools are checked under", () => {
  assert.deepEqual(permissionRules({ bash: "deny", task: { explore: "allow", "*": "deny" }, apply_patch: "deny", read: { "*": "allow", "*.env": "ask" } }), [
    { action: "shell", resource: "*", effect: "deny" },
    { action: "subagent", resource: "explore", effect: "allow" },
    { action: "task", resource: "explore", effect: "allow" },
    { action: "subagent", resource: "*", effect: "deny" },
    { action: "task", resource: "*", effect: "deny" },
    { action: "patch", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "read", resource: "*.env", effect: "ask" },
  ]);
  assert.deepEqual(permissionRules(undefined), []);
});

test("a tools map sits under the permission beside it, with write, edit and patch sharing edit", () => {
  assert.deepEqual(withTools({ "grep_app_*": false, write: false, patch: true, task: false }, { task: "allow" }), { "grep_app_*": "deny", edit: "allow", task: "allow" });
  assert.deepEqual(withTools(undefined, { read: "allow" }), { read: "allow" });
});

test("a model string becomes a model reference, with the variant when one is given", () => {
  assert.deepEqual(modelRef("gateway/vendor/model-x", undefined), { providerID: "gateway", id: "vendor/model-x" });
  assert.deepEqual(modelRef("vendor/reasoning-model", "xhigh"), { providerID: "vendor", id: "reasoning-model", variant: "xhigh" });
});

test("oh-my-openagent's agents are created or updated with their prompt, model, mode and fields", () => {
  const { editor, agents, defaults } = fakeEditor(native);
  assert.equal(editAgents(editor, config), "Sisyphus - ultraworker");
  assert.deepEqual(defaults, ["Sisyphus - ultraworker"]);
  const sisyphus = agents.get("Sisyphus - ultraworker");
  assert.equal(sisyphus.system, "SISYPHUS PROMPT");
  assert.deepEqual(sisyphus.model, { providerID: "vendor", id: "large-model", variant: "max" });
  assert.deepEqual([sisyphus.mode, sisyphus.hidden, sisyphus.name, sisyphus.description, sisyphus.color], ["primary", false, "Sisyphus - ultraworker", "orchestrator", "#00CED1"]);
  assert.deepEqual([agents.get("sisyphus").hidden, agents.get("sisyphus").name], [true, "Sisyphus - ultraworker"]);
  const junior = agents.get("junior");
  assert.deepEqual([junior.mode, junior.steps, junior.model], ["all", 7, undefined], "an entry without a mode is an `all` agent, as in OpenCode 1.x");
  const build = agents.get("build");
  assert.deepEqual([build.mode, build.hidden, build.name, build.system], ["subagent", true, "Build", undefined], "a native agent keeps what the entry leaves out");
  assert.equal(agents.has("plan"), false, "`disable` removes the agent");
  assert.equal(agents.get("oracle").system, "ORACLE PROMPT");
});

test("permissions keep OpenCode 1.x precedence: defaults, then the global rules, then the agent's own", () => {
  const { editor, agents } = fakeEditor(native);
  editAgents(editor, config);
  const rules = (/** @type {string} */ id) => agents.get(id).permissions;
  assert.equal(effect(rules("oracle"), "edit"), "deny", "OpenCode 2 checks write, edit and patch under edit");
  assert.equal(effect(rules("oracle"), "subagent"), "deny");
  assert.equal(effect(rules("oracle"), "read"), "allow", "the host's defaults stay underneath");
  assert.equal(effect(rules("oracle"), "webfetch"), "allow");
  assert.equal(effect(rules("Sisyphus - ultraworker"), "subagent"), "allow", "an agent's own rule beats the global one");
  assert.equal(effect(rules("Sisyphus - ultraworker"), "task_create"), "allow");
  assert.equal(effect(rules("general"), "subagent"), "deny", "the global rules reach agents oh-my-openagent does not configure");
  assert.equal(effect(rules("general"), "grep_app_search"), "deny", "the tools map disables by wildcard");
  assert.equal(effect(rules("explore"), "grep_app_search"), "allow");
  assert.equal(effect(rules("multimodal-looker"), "edit"), "deny");
  assert.equal(effect(rules("multimodal-looker"), "read"), "allow");
  assert.equal(effect(rules("build"), "subagent"), "deny");
});

test("the default agent is left alone when oh-my-openagent's default is not an agent", () => {
  const { editor, defaults } = fakeEditor(native);
  assert.equal(editAgents(editor, { ...config, default_agent: "plan" }), undefined, "a removed agent is not a default");
  assert.equal(editAgents(editor, { agent: {} }), undefined);
  assert.deepEqual(defaults, []);
});

test("agent settings become request options, and fields with no destination are reported", () => {
  const settings = agentSettings(config);
  assert.deepEqual(settings.get("oracle"), { temperature: 0.1, reasoningEffort: "xhigh", textVerbosity: "high" });
  assert.deepEqual(settings.get("Sisyphus - ultraworker"), { maxTokens: 64000 });
  assert.deepEqual(settings.get("junior"), { store: false, topP: 0.9, thinking: { type: "enabled", budgetTokens: 32000 } });
  assert.equal(settings.has("build"), false);
  assert.equal(settings.has("plan"), false);
  assert.deepEqual(unmappedFields(config), [["order", 2]]);
});

test("an agent's reasoning lowers as oh-my-openagent lowers it: a variant the model has, else the reasoning effort", () => {
  assert.deepEqual(lowerReasoning("max", ["high", "max"]), { variant: "max" });
  assert.deepEqual(lowerReasoning(" MAX ", ["max"]), { variant: "max" });
  assert.deepEqual(lowerReasoning("xhigh", ["high", "max"]), { reasoningEffort: "xhigh" });
  assert.deepEqual(lowerReasoning("none", []), { reasoningEffort: "none" });
  assert.deepEqual(lowerReasoning("off", ["off"]), { variant: "off" });
  assert.deepEqual(lowerReasoning("auto", ["high"]), {});
  assert.deepEqual(lowerReasoning("thinking", []), { variant: "thinking" });
  assert.deepEqual(lowerReasoning("", ["max"]), {});
});

test("an entry's reasoning without a variant of its own gives its agent the variant, or its requests the reasoning effort", () => {
  const variants = new Map([["azure/claude", ["high", "max"]], ["azure/small", []]]);
  /** @param {string} model */
  const variantsOf = (model) => variants.get(model);
  const reasoning = {
    agent: {
      "Sisyphus-Junior": { model: "azure/claude", reasoning: "max" },
      kept: { model: "azure/claude", variant: "high", reasoning: "max" },
      effort: { model: "azure/small", reasoning: "high", fallback_models: ["azure/claude"] },
    },
  };
  const { editor, agents } = fakeEditor(native);
  editAgents(editor, reasoning, variantsOf);
  assert.deepEqual(agents.get("Sisyphus-Junior").model, { providerID: "azure", id: "claude", variant: "max" });
  assert.deepEqual(agents.get("kept").model, { providerID: "azure", id: "claude", variant: "high" });
  assert.deepEqual(agents.get("effort").model, { providerID: "azure", id: "small" });
  const settings = agentSettings(reasoning, variantsOf);
  assert.equal(settings.has("Sisyphus-Junior"), false);
  assert.deepEqual(settings.get("effort"), { reasoningEffort: "high" });
  assert.deepEqual(unmappedFields(reasoning), []);
});

test("the context hook applies an agent's settings to that agent's requests only", async () => {
  /** @type {any} */ let hook;
  /** @type {string[]} */ const names = [];
  await registerSessionHooks({ session: { hook: async (name, callback) => { names.push(name); hook = callback; } } }, agentSettings(config));
  assert.deepEqual(names, ["context"]);
  const oracle = { agent: "oracle", options: { maxTokens: 32000 } };
  hook(oracle);
  assert.deepEqual(oracle.options, { maxTokens: 32000, temperature: 0.1, reasoningEffort: "xhigh", textVerbosity: "high" });
  const build = { agent: "build", options: {} };
  hook(build);
  assert.deepEqual(build.options, {});
  const junior = { agent: "junior", options: {} };
  hook(junior);
  /** @type {any} */ (junior.options).thinking.budgetTokens = 1;
  assert.deepEqual(agentSettings(config).get("junior")?.thinking, { type: "enabled", budgetTokens: 32000 });
  const again = { agent: "junior", options: {} };
  hook(again);
  assert.equal(/** @type {any} */ (again.options).thinking.budgetTokens, 32000, "one request's changes do not reach the next");
});

test("registration edits agents whenever OpenCode builds them and reports what it registered", async () => {
  /** @type {any} */ let edit;
  /** @type {string[]} */ const lines = [];
  const { settings } = await registerAgents({ agent: { transform: async (callback) => { edit = callback; } } }, { ...config, default_agent: "missing" }, (line) => lines.push(line));
  assert.equal(settings.get("oracle")?.temperature, 0.1);
  edit(fakeEditor(native).editor);
  edit(fakeEditor(native).editor);
  assert.equal(lines.filter((line) => line.includes("default agent missing is not an OpenCode agent")).length, 1);
  assert.ok(lines.some((line) => line.startsWith("registered 7 oh-my-openagent agents (default missing): Sisyphus - ultraworker, sisyphus, oracle,")), lines.join("\n"));
  assert.ok(lines.includes("oh-my-openagent agent fields with no OpenCode 2 destination: order (2 agents)"), lines.join("\n"));
});

test("a later run of the config hook replaces what OpenCode's agent build reads and its request settings, and OpenCode builds its agents again", async () => {
  /** @type {any} */ let edit;
  let reloads = 0;
  const ctx = { agent: { transform: async (/** @type {any} */ callback) => { edit = callback; }, reload: async () => { reloads += 1; } } };
  const { settings, replace } = await registerAgents(ctx, config, () => {});
  const first = fakeEditor(native);
  edit(first.editor);
  assert.deepEqual(first.agents.get("oracle")?.model, { providerID: "vendor", id: "reasoning-model", variant: "xhigh" });
  await replace({ ...config, agent: { ...config.agent, oracle: { ...config.agent.oracle, model: "scripted/m1", variant: undefined, temperature: 0.4 } } });
  assert.equal(reloads, 1);
  assert.equal(settings.get("oracle")?.temperature, 0.4, "the session hooks' settings change in place");
  const second = fakeEditor(native);
  edit(second.editor);
  assert.deepEqual(second.agents.get("oracle")?.model, { providerID: "scripted", id: "m1" });
});

test("the listing shows the variant oh-my-openagent's chat.params gives an agent, and the agent's requests keep it", async () => {
  // oh-my-openagent's chat.params, as 5.1.195 runs it for an agent whose reasoning is max: it takes the model's
  // variants from the model it is given when that carries capabilities, else from its provider cache, of which it keeps
  // its first read for the rest of the process, a missing file included. A model without a max variant gets none.
  /** @type {Record<string, any> | null} */ let file = null;
  /** @type {Record<string, any> | null | undefined} */ let memo;
  /** @type {any[]} */ const given = [];
  /** @type {(input: any, output: any) => Promise<void>} */
  const params = async (input) => {
    given.push(input.model);
    if (input.agent !== "Sisyphus-Junior") return;
    if (memo === undefined && input.model.capabilities === undefined) memo = file;
    const model = input.model.capabilities === undefined ? memo?.[`${input.model.providerID}/${input.model.id}`] : input.model;
    if (Object.keys(model?.variants ?? {}).includes("max") && input.message.variant === undefined) input.message.variant = "max";
  };
  /** @type {any[]} */ let listed = [];
  /** @type {any} */ let edit;
  const ctx = { agent: { transform: async (/** @type {any} */ callback) => { edit = callback; }, reload: async () => {} }, model: { list: async () => ({ data: listed }) } };
  const omo = { agent: { "Sisyphus-Junior": { mode: "subagent", model: "backup/b2" }, oracle: config.agent.oracle, explore: { mode: "subagent", model: "backup/b1" } } };
  // During setup OpenCode lists none of the configuration's models, and the bridge has not yet written the cache.
  const { replace } = await registerAgents(ctx, omo, () => {}, { params });
  const early = fakeEditor(native);
  edit(early.editor);
  assert.deepEqual(early.agents.get("Sisyphus-Junior")?.model, { providerID: "backup", id: "b2" }, "a model OpenCode does not list gets no variant yet");
  assert.equal(memo, undefined, "nothing read the provider cache before the bridge wrote it");
  // Then the bridge writes the cache, OpenCode lists the models, and the config hook runs again.
  file = { "backup/b2": { variants: { max: {} } }, "backup/b1": { variants: {} } };
  listed = [
    { id: "b2", providerID: "backup", capabilities: { tools: true, input: ["text"], output: ["text"] }, variants: [{ id: "max", settings: { reasoningEffort: "max" } }] },
    { id: "b1", providerID: "backup", capabilities: { tools: true, input: ["text"], output: ["text"] }, variants: [] },
  ];
  await replace(omo);
  const later = fakeEditor(native);
  edit(later.editor);
  assert.deepEqual(later.agents.get("Sisyphus-Junior")?.model, { providerID: "backup", id: "b2", variant: "max" });
  assert.deepEqual(later.agents.get("oracle")?.model, { providerID: "vendor", id: "reasoning-model", variant: "xhigh" }, "an entry's own variant stays");
  assert.deepEqual(later.agents.get("explore")?.model, { providerID: "backup", id: "b1" }, "an agent chat.params gives no variant keeps none");
  assert.deepEqual(Object.keys(given.find((model) => model.id === "b2")?.variants ?? {}), ["max"], "the hook got the model as OpenCode lists it");
  // A request of the agent whose model names no variant runs on the variant the listing shows.
  /** @type {Record<string, any>} */ const hooks = {};
  await registerSessionHooks({ session: { hook: async (/** @type {string} */ name, /** @type {any} */ callback) => { hooks[name] = callback; } } }, new Map(), { "chat.params": params });
  const request = { sessionID: "ses_j", agent: "Sisyphus-Junior", kind: "primary", model: { providerID: "backup", id: "b2" } };
  await hooks["experimental.model.resolve"](request);
  assert.deepEqual(request.model, { providerID: "backup", id: "b2", variant: "max" });
});

test("every subagent rule is followed by the same rule for task, at its place, and a rule already followed so is not doubled", () => {
  const rules = [
    { action: "*", resource: "*", effect: "allow" },
    { action: "subagent", resource: "*", effect: "deny" },
    { action: "subagent", resource: "explore", effect: "allow" },
    { action: "task", resource: "explore", effect: "allow" },
    { action: "read", resource: "*", effect: "allow" },
  ];
  assert.deepEqual(withTaskRules(rules), [
    { action: "*", resource: "*", effect: "allow" },
    { action: "subagent", resource: "*", effect: "deny" },
    { action: "task", resource: "*", effect: "deny" },
    { action: "subagent", resource: "explore", effect: "allow" },
    { action: "task", resource: "explore", effect: "allow" },
    { action: "read", resource: "*", effect: "allow" },
  ]);
  // In an agent build, rules a user wrote for subagent after the bridge's govern task as they govern subagent.
  const { editor, agents } = fakeEditor(native);
  editAgents(editor, config);
  editor.update("build", (agent) => { agent.permissions.push({ action: "subagent", resource: "*", effect: "deny" }); });
  editor.update("general", (agent) => { agent.permissions.push({ action: "subagent", resource: "*", effect: "allow" }); });
  mirrorSubagentRules(editor);
  assert.equal(effect(agents.get("build")?.permissions ?? [], "task"), "deny");
  assert.equal(effect(agents.get("general")?.permissions ?? [], "task"), "allow");
  assert.equal(effect(agents.get("oracle")?.permissions ?? [], "task"), "deny", "oh-my-openagent's own task rules keep their effect");
});

/** The rules OpenCode 2's browser plugin denies every agent once the rules of its configuration are in. */
const browserRules = [{ action: "browser", resource: "*", effect: "deny" }, { action: "skill", resource: "browser", effect: "deny" }];

test("an oh-my-openagent agent's own rules come after the global rules of OpenCode's configuration and before the browser rules OpenCode denies every agent; with no global rule nothing moves", () => {
  const omo = { agent: { sisyphus: { mode: "primary", permission: { "*": "allow" } }, oracle: { mode: "subagent", permission: { edit: "deny" } } } };
  for (const global of [[{ action: "*", resource: "*", effect: "ask" }], []]) {
    const { editor, agents } = fakeEditor(native);
    editAgents(editor, omo);
    const edited = new Map(editor.list().map((agent) => [agent.id, agent.permissions.length]));
    // OpenCode's configuration transform, then its browser plugin's, both after the bridge's edit.
    for (const agent of editor.list()) editor.update(agent.id, (/** @type {any} */ built) => { built.permissions.push(...structuredClone(global), ...structuredClone(browserRules)); });
    const before = structuredClone([...agents.values()]);
    ownRulesLast(editor, omo, edited);
    const sisyphus = agents.get("sisyphus")?.permissions ?? [];
    assert.deepEqual(sisyphus.slice(-2), browserRules, "the browser rules keep the last word");
    assert.equal(effect(sisyphus, "browser"), "deny");
    assert.equal(effect(sisyphus, "skill", "browser"), "deny");
    if (global.length === 0) assert.deepEqual([...agents.values()], before, "with no global rule nothing moves");
    else assert.equal(effect(agents.get("oracle")?.permissions ?? [], "edit"), "deny", "oracle's own deny beats the global ask");
  }
});
