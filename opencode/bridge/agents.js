// @ts-check
// oh-my-openagent's agents in OpenCode 2. Its OpenCode 1.x `config` hook writes agent entries, a default agent, a
// global permission and a `tools` map into the host configuration. The bridge reads them the way OpenCode 1.x read
// a configuration file and turns them into OpenCode 2 agents through the agent editor; the settings OpenCode 2
// takes per model request (temperature, output limit, reasoning) are returned for the session hooks. The hook runs
// again with OpenCode's default model and providers once OpenCode lists them (`followHostConfig`).
import { setTimeout as delay } from "node:timers/promises";
import { v2Actions } from "./names.js";
import { agentVariant } from "./session-hooks.js";
import { hostConfig, v1Model, v1Providers } from "./v1-input.js";

/** @typedef {{ action: string, resource: string, effect: string }} Rule */
/** @typedef {{ id: string, model?: { providerID: string, id: string, variant?: string }, system?: string, description?: string, mode: string, hidden: boolean, color?: string, steps?: number, name: string, permissions: Rule[] }} Agent */
/** @typedef {{ list(): Agent[], get(id: string): Agent | undefined, default(id: string | undefined): void, update(id: string, edit: (agent: Agent) => void): void, remove(id: string): void }} AgentEditor */
/** @typedef {Record<string, string | Record<string, string>>} Permission */
/** @typedef {Record<string, any>} Entry an agent entry of the 1.x configuration */
/** @typedef {{ agent?: Record<string, Entry>, default_agent?: string, permission?: Permission, tools?: Record<string, boolean> }} Config */

/** Agent settings OpenCode 2 takes per request: typed generation settings, else provider options by name. */
const SETTINGS = { temperature: "temperature", top_p: "topP", maxTokens: "maxTokens", reasoningEffort: "reasoningEffort", textVerbosity: "textVerbosity", thinking: "thinking" };

/** Entry fields the bridge carries over; anything else is reported. */
const FIELDS = new Set(["name", "model", "variant", "reasoning", "prompt", "description", "mode", "hidden", "color", "steps", "maxSteps", "options", "permission", "tools", "disable", ...Object.keys(SETTINGS)]);

/** oh-my-openagent's reasoning levels, lowest first. */
const REASONING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * An agent's `reasoning` for its model, as oh-my-openagent lowers it when it applies an agent's reasoning to a
 * prompt: a level the model has as a variant is that variant, `auto` is nothing, any other level is the request's
 * reasoning effort (`off` as `none`), and a value that is no level is a variant by that name.
 * @param {string} reasoning @param {readonly string[]} variants the model's variant ids
 * @returns {{ variant?: string, reasoningEffort?: string }}
 */
export function lowerReasoning(reasoning, variants) {
  const normalized = reasoning.trim().toLowerCase();
  if (normalized === "") return {};
  const level = normalized === "none" ? "off" : normalized;
  if (level !== "auto" && !REASONING_LEVELS.includes(level)) return { variant: normalized };
  if (variants.includes(level)) return { variant: level };
  if (level === "auto") return {};
  return { reasoningEffort: level === "off" ? "none" : level };
}

/**
 * The `reasoning` of an entry that names no variant of its own, lowered for the agent's model (`lowerReasoning`).
 * @param {Entry} entry @param {{ providerID: string, id: string } | undefined} model
 * @param {(model: string) => readonly string[] | undefined} variantsOf the variant ids of a "provider/model"
 */
function entryReasoning(entry, model, variantsOf) {
  if (typeof entry.reasoning !== "string" || typeof entry.variant === "string" || model === undefined) return {};
  return lowerReasoning(entry.reasoning, variantsOf(`${model.providerID}/${model.id}`) ?? []);
}

/**
 * OpenCode 1.x permission configuration as OpenCode 2 rules, in order: on both hosts the last rule matching an
 * action and a resource decides. A string covers every resource; an object maps resource patterns to effects. A 1.x
 * name OpenCode 2 checks under other actions (`names.js`) becomes a rule for each.
 * @param {Permission | undefined} permission
 * @returns {Rule[]}
 */
export function permissionRules(permission) {
  /** @type {Rule[]} */
  const rules = [];
  for (const [name, value] of Object.entries(permission ?? {})) {
    for (const [resource, effect] of Object.entries(typeof value === "string" ? { "*": value } : value)) {
      for (const action of v2Actions(name)) rules.push({ action, resource, effect });
    }
  }
  return rules;
}

/**
 * A `tools` map (tool name or wildcard to enabled) with the permission configuration it sits beside, as OpenCode
 * 1.x combined them: write, edit and patch share the `edit` permission, and permission entries win.
 * @param {Record<string, boolean> | undefined} tools @param {Permission | undefined} permission
 * @returns {Permission}
 */
export function withTools(tools, permission) {
  /** @type {Permission} */
  const combined = {};
  for (const [name, enabled] of Object.entries(tools ?? {})) {
    combined[["write", "edit", "patch"].includes(name) ? "edit" : name] = enabled ? "allow" : "deny";
  }
  return { ...combined, ...permission };
}

/**
 * "provider/model" as an OpenCode 2 model reference; the model id may itself contain slashes.
 * @param {string} model @param {string | undefined} variant
 */
export function modelRef(model, variant) {
  const [providerID = "", ...rest] = model.split("/");
  return { providerID, id: rest.join("/"), ...(variant === undefined ? {} : { variant }) };
}

/**
 * Apply oh-my-openagent's configuration to OpenCode's agents as OpenCode 1.x built agents from it: every agent gets
 * the global rules after the rules it has, an entry then updates the agent with its id or creates it (mode `all`
 * unless given) and adds its own rules last, `disable` removes the agent, and the default agent is set when it
 * exists. An entry's `reasoning` gives the agent's model the variant it lowers to (`lowerReasoning`), as
 * oh-my-openagent gave it to each of that agent's prompts under OpenCode 1.x; a model still without a variant takes
 * the one oh-my-openagent's `chat.params` gives the agent (`hookVariants`), which its requests run on. OpenCode 2 gives
 * every agent the global rules of its configuration after this edit; `ownRulesLast` puts an entry's rules after them.
 * @param {AgentEditor} editor @param {Config} config
 * @param {(model: string) => readonly string[] | undefined} [variantsOf] the variant ids of a "provider/model"
 * @param {ReadonlyMap<string, string>} [given] the variant `chat.params` gives each agent on its model, by agent id
 * @returns {string | undefined} the default agent that was set
 */
export function editAgents(editor, config, variantsOf = () => undefined, given = new Map()) {
  const global = permissionRules(withTools(config.tools, config.permission));
  // The agents that exist once this edit is done: OpenCode's own, then those the entries create or remove.
  const ids = new Set(editor.list().map((agent) => agent.id));
  for (const id of ids) editor.update(id, (existing) => { existing.permissions.push(...global); });
  for (const [id, entry] of Object.entries(config.agent ?? {})) {
    if (entry.disable === true) {
      editor.remove(id);
      ids.delete(id);
      continue;
    }
    const created = !ids.has(id);
    ids.add(id);
    editor.update(id, (agent) => {
      if (created) {
        agent.mode = "all";
        agent.permissions.push(...global);
      }
      if (typeof entry.model === "string") agent.model = modelRef(entry.model, entry.variant);
      else if (typeof entry.variant === "string" && agent.model) agent.model = { ...agent.model, variant: entry.variant };
      const { variant } = entryReasoning(entry, agent.model, variantsOf);
      if (variant !== undefined && agent.model) agent.model = { ...agent.model, variant };
      const hooked = given.get(id);
      if (hooked !== undefined && agent.model && agent.model.variant === undefined) agent.model = { ...agent.model, variant: hooked };
      if (entry.name !== undefined) agent.name = entry.name;
      if (entry.prompt !== undefined) agent.system = entry.prompt;
      if (entry.description !== undefined) agent.description = entry.description;
      if (entry.mode !== undefined) agent.mode = entry.mode;
      if (entry.hidden !== undefined) agent.hidden = entry.hidden;
      if (entry.color !== undefined) agent.color = entry.color;
      const steps = entry.steps ?? entry.maxSteps;
      if (steps !== undefined) agent.steps = steps;
      agent.permissions.push(...permissionRules(withTools(entry.tools, entry.permission)));
    });
  }
  const defaultAgent = config.default_agent;
  if (typeof defaultAgent !== "string" || !ids.has(defaultAgent)) return undefined;
  editor.default(defaultAgent);
  return defaultAgent;
}

/** @param {Rule | undefined} rule @param {Rule} other */
const sameRule = (rule, other) => rule !== undefined && rule.action === other.action && rule.resource === other.resource && rule.effect === other.effect;

/**
 * The rules OpenCode 2's browser plugin denies every agent once the rules of its configuration are in (its own check
 * lifts them per session): they follow the global rules on every agent without being among them.
 * @type {readonly Rule[]}
 */
const BROWSER_RULES = [{ action: "browser", resource: "*", effect: "deny" }, { action: "skill", resource: "browser", effect: "deny" }];

/**
 * Put each oh-my-openagent entry's own rules after the global rules of OpenCode's configuration, as OpenCode 1.x
 * ordered them. OpenCode 2's configuration transform runs after the bridge's edit (`editAgents`, which adds an entry's
 * rules last) and gives every agent the configuration's global `permissions` after the rules it has, then the rules
 * the configuration gives that agent (`agents.<id>.permissions`): a global rule matching a call would otherwise win
 * over the entry's own, such as an `ask` for every call over oracle's `edit` deny. Run from an agent transform OpenCode
 * runs after its own: the global rules are the rules every agent the edit left has been given since, as far as they
 * agree. An entry's rules move to right after them, so the rules the configuration gives that agent keep the last
 * word; an agent without an entry, or whose rules are no longer where the edit left them, stays as it is.
 * @param {AgentEditor} editor @param {Config} config the configuration the edit applied
 * @param {ReadonlyMap<string, number>} edited each agent's rule count once the edit was done, by agent id
 */
export function ownRulesLast(editor, config, edited) {
  const agents = editor.list();
  const added = agents.filter((agent) => (edited.get(agent.id) ?? Infinity) <= agent.permissions.length).map((agent) => agent.permissions.slice(edited.get(agent.id)));
  if (added.length === 0) return;
  let global = added[0].length;
  for (const rules of added) {
    let count = 0;
    while (count < global && count < rules.length && sameRule(rules[count], added[0][count])) count += 1;
    global = count;
  }
  // Where no agent has rules of its own in the configuration, the browser rules agree too: they stay out of the run.
  const tail = global - BROWSER_RULES.length;
  if (tail >= 0 && BROWSER_RULES.every((rule, index) => sameRule(added[0][tail + index], rule))) global = tail;
  if (global === 0) return;
  for (const [id, entry] of Object.entries(config.agent ?? {})) {
    const end = edited.get(id);
    const agent = agents.find((candidate) => candidate.id === id);
    if (entry.disable === true || end === undefined || agent === undefined || agent.permissions.length < end + global) continue;
    const own = permissionRules(withTools(entry.tools, entry.permission));
    const start = end - own.length;
    if (own.length === 0 || start < 0 || !own.every((rule, index) => sameRule(agent.permissions[start + index], rule))) continue;
    editor.update(id, (updated) => {
      const moved = updated.permissions.splice(start, own.length);
      updated.permissions.splice(start + global, 0, ...moved);
    });
  }
}

/**
 * Request settings per agent id: the entry's `options` with its typed settings on top, and the reasoning effort an
 * entry's `reasoning` lowers to where its model has no variant of that level (`lowerReasoning`).
 * @param {Config} config
 * @param {(model: string) => readonly string[] | undefined} [variantsOf] the variant ids of a "provider/model"
 * @returns {Map<string, Record<string, unknown>>}
 */
export function agentSettings(config, variantsOf = () => undefined) {
  /** @type {Map<string, Record<string, unknown>>} */
  const settings = new Map();
  for (const [id, entry] of Object.entries(config.agent ?? {})) {
    if (entry.disable === true) continue;
    /** @type {Record<string, unknown>} */
    const options = { ...entry.options };
    const { reasoningEffort } = entryReasoning(entry, typeof entry.model === "string" ? modelRef(entry.model, undefined) : undefined, variantsOf);
    if (reasoningEffort !== undefined) options.reasoningEffort = reasoningEffort;
    for (const [field, option] of Object.entries(SETTINGS)) if (entry[field] !== undefined) options[option] = entry[field];
    if (Object.keys(options).length > 0) settings.set(id, options);
  }
  return settings;
}

/**
 * Entry fields with no OpenCode 2 destination, with how many agents carry each. `fallback_models` is not among
 * them: oh-my-openagent's runtime fallback reads it from its own configuration and walks it through the bridge.
 * @param {Config} config
 */
export function unmappedFields(config) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const entry of Object.values(config.agent ?? {})) {
    for (const field of Object.keys(entry)) if (!FIELDS.has(field) && field !== "fallback_models") counts.set(field, (counts.get(field) ?? 0) + 1);
  }
  return [...counts].sort(([a], [b]) => a.localeCompare(b));
}

/**
 * The rules with each `subagent` rule followed by the same rule for `task`, unless that rule follows it already.
 * OpenCode 2's `subagent` is OpenCode 1.x's `task`, which oh-my-openagent's `task` tool replaces and is checked under,
 * so the rules written for `subagent` govern it at the place they hold, as `task` rules did under OpenCode 1.x.
 * @param {Rule[]} rules
 * @returns {Rule[]}
 */
export function withTaskRules(rules) {
  /** @type {Rule[]} */
  const mirrored = [];
  rules.forEach((rule, index) => {
    mirrored.push(rule);
    if (rule.action !== "subagent") return;
    const next = rules[index + 1];
    if (next?.action === "task" && next.resource === rule.resource && next.effect === rule.effect) return;
    mirrored.push({ ...rule, action: "task" });
  });
  return mirrored;
}

/**
 * Give every agent's `subagent` rules to `task` (`withTaskRules`).
 * @param {AgentEditor} editor
 */
export function mirrorSubagentRules(editor) {
  for (const agent of editor.list()) {
    if (!agent.permissions.some((rule) => rule.action === "subagent")) continue;
    editor.update(agent.id, (edited) => {
      edited.permissions.splice(0, edited.permissions.length, ...withTaskRules(edited.permissions));
    });
  }
}

/** @param {unknown} response */
const dataOf = (response) => /** @type {any} */ (response !== null && typeof response === "object" && "data" in response ? /** @type {any} */ (response).data : response);

/** @param {any} model a model OpenCode lists @returns {string[]} the ids of its variants */
const variantIds = (model) => (Array.isArray(model.variants) ? model.variants : []).map((/** @type {any} */ variant) => variant?.id).filter((/** @type {unknown} */ id) => typeof id === "string");

/**
 * The models OpenCode lists, by "provider/model"; none when it lists no models.
 * @param {{ model?: { list?: () => Promise<unknown> } }} ctx
 * @returns {Promise<Map<string, any>>}
 */
export async function listedModels(ctx) {
  const models = /** @type {any[]} */ ((ctx.model?.list === undefined ? [] : dataOf(await ctx.model.list())) ?? []);
  return new Map(models.map((model) => [`${model.providerID}/${model.id}`, model]));
}

/**
 * The variant ids of each model OpenCode lists, by "provider/model"; none when it lists no models.
 * @param {{ model?: { list?: () => Promise<unknown> } }} ctx
 * @returns {Promise<Map<string, string[]>>}
 */
export async function modelVariants(ctx) {
  return new Map([...(await listedModels(ctx))].map(([key, model]) => [key, variantIds(model)]));
}

/**
 * The variant oh-my-openagent's `chat.params` gives each agent on the model its entry names, by agent id, for the
 * entries that name no variant and a model OpenCode lists: the requests of such an agent run on that variant
 * (`agentVariant`), so the listing shows it. The hook gets the model as OpenCode lists it and takes the model's variants
 * from there. Given only the model's name, oh-my-openagent would read its provider cache, and it keeps what its first
 * read of that file finds for the rest of the process, a missing file included: a read before the bridge has written
 * the cache would leave the agent's requests without the variant. A model OpenCode does not list yet gets none.
 * @param {Config} config @param {ReadonlyMap<string, any>} models the models OpenCode lists, by "provider/model"
 * @param {((input: any, output: any) => Promise<void>) | undefined} params oh-my-openagent's `chat.params` hook
 * @returns {Promise<Map<string, string>>}
 */
export async function hookVariants(config, models, params) {
  /** @type {Map<string, string>} */
  const variants = new Map();
  if (params === undefined) return variants;
  for (const [id, entry] of Object.entries(config.agent ?? {})) {
    if (entry.disable === true || typeof entry.model !== "string" || typeof entry.variant === "string") continue;
    const listed = models.get(entry.model);
    if (listed === undefined) continue;
    const variant = await agentVariant(params, { agent: id, model: modelRef(entry.model, undefined), listed: v1Model(listed) });
    if (variant !== undefined) variants.set(id, variant);
  }
  return variants;
}

/**
 * Register oh-my-openagent's agents with OpenCode and report what has no destination. OpenCode runs the edit
 * whenever it builds its agent list, so a missing default agent is reported from there. `replace` applies a later run
 * of the `config` hook: the request settings change in place and OpenCode builds its agents again from it. An entry's
 * `reasoning` is lowered against the variants of the models OpenCode lists when the hook's run is applied, and the
 * variant oh-my-openagent's `chat.params` gives each agent is read then (`hookVariants`).
 * @param {{ agent: { transform: (edit: (editor: AgentEditor) => void) => Promise<unknown>, reload?: () => Promise<unknown> }, model?: { list?: () => Promise<unknown> } }} ctx
 * @param {Config} config the 1.x configuration after oh-my-openagent's `config` hook
 * @param {(message: string) => void} log
 * @param {{ params?: (input: any, output: any) => Promise<void> }} [hooks] oh-my-openagent's `chat.params` hook
 */
export async function registerAgents(ctx, config, log, { params } = {}) {
  let current = config;
  let models = await listedModels(ctx);
  let given = await hookVariants(config, models, params);
  /** @param {string} model */
  const variantsOf = (model) => {
    const listed = models.get(model);
    return listed === undefined ? undefined : variantIds(listed);
  };
  let reported = false;
  /** @type {Map<string, number>} each agent's rule count once the edit was done, by agent id (`ownRulesLast`) */
  let edited = new Map();
  await ctx.agent.transform((editor) => {
    const set = editAgents(editor, current, variantsOf, given);
    edited = new Map(editor.list().map((agent) => [agent.id, agent.permissions.length]));
    if (set !== undefined || reported) return;
    reported = true;
    log(`oh-my-openagent's default agent ${current.default_agent ?? "(none)"} is not an OpenCode agent; OpenCode keeps its own default`);
  });
  const ids = Object.entries(config.agent ?? {}).filter(([, entry]) => entry.disable !== true).map(([id]) => id);
  log(`registered ${ids.length} oh-my-openagent agents (default ${config.default_agent ?? "none"}): ${ids.join(", ")}`);
  const unmapped = unmappedFields(config);
  if (unmapped.length > 0) log(`oh-my-openagent agent fields with no OpenCode 2 destination: ${unmapped.map(([field, count]) => `${field} (${count} agents)`).join(", ")}`);
  const settings = agentSettings(config, variantsOf);
  return {
    settings,
    /**
     * Put each entry's own rules after the global rules OpenCode's configuration gave the agents after the edit
     * (`ownRulesLast`); for an agent transform OpenCode runs after its own.
     * @param {AgentEditor} editor
     */
    order: (editor) => ownRulesLast(editor, current, edited),
    /** @param {Config} next */
    replace: async (next) => {
      current = next;
      models = await listedModels(ctx);
      given = await hookVariants(next, models, params);
      settings.clear();
      for (const [id, options] of agentSettings(next, variantsOf)) settings.set(id, options);
      await ctx.agent.reload?.();
    },
  };
}

/** The OpenCode events after which the bridge reads OpenCode's default model and providers again. */
export const HOST_CHANGES = ["provider.updated", "model.updated"];

/** How long the bridge waits before following OpenCode's changes again when their stream fails. */
const RESUBSCRIBE_MS = 1000;

/**
 * Run oh-my-openagent's `config` hook again whenever OpenCode's default model or providers change, so it sees what
 * OpenCode 1.x handed it when it loaded: the default model the configuration names (`model`) and the providers with
 * their models' limits (`provider`, `hostConfig`). During a plugin's setup OpenCode 2 lists none of the providers of
 * the user's configuration and runs no model transform; right after setup it lists them and says so with these events.
 * A model transform sees the configured default model only when it runs after OpenCode's own configuration transform,
 * which registers after the plugin's setup, so the bridge registers its transforms on the first of these events: one
 * that reads the default model and one that puts each oh-my-openagent agent's own rules after the global rules
 * OpenCode's configuration gives every agent (`ownRulesLast`, through `agents.order`), then gives every `subagent`
 * rule, the user's among them, to oh-my-openagent's `task` (`mirrorSubagentRules`). Each run gets a fresh
 * configuration; OpenCode then builds its agents again from it (`registerAgents`). A run with the default model and
 * providers of the last one is skipped; a failed run is logged.
 * `ready` settles once the hook has run again and OpenCode has built its agents from that run, or that run failed, or
 * following stops; an evaluation that finds nothing new does not settle it (OpenCode can say its providers changed
 * before it lists any model). `createHold` holds the prompts and commands that arrive before it.
 * @param {Parameters<typeof v1Providers>[0] & { model: { transform: (edit: (editor: { default: { get: () => { providerID: string, modelID: string } | undefined } }) => void) => Promise<unknown> }, agent: { transform: (edit: (editor: AgentEditor) => void) => Promise<unknown> }, event: { subscribe: (options?: { types?: readonly string[], signal?: AbortSignal }) => AsyncIterable<any> } }} ctx
 * @param {(config: Record<string, any>) => Promise<void>} configure oh-my-openagent's `config` hook
 * @param {{ replace: (config: Config) => Promise<void>, order?: (editor: AgentEditor) => void }} agents what `registerAgents` returned
 * @param {(message: string) => void} log
 * @param {{ initial?: Record<string, unknown>, quiet?: { active: boolean } }} [options] the host configuration the hook saw
 *   during setup, and the switch that keeps the toasts a run repeats from being shown (`v1Client`)
 * @returns {{ ready: Promise<void>, stop: () => Promise<void> }} `stop` stops following OpenCode's changes
 */
export function followHostConfig(ctx, configure, agents, log, { initial = { provider: {} }, quiet = { active: false } } = {}) {
  /** @type {string | undefined} the default model as OpenCode's configuration names it, "provider/model" */
  let configured;
  let registered = false;
  let last = JSON.stringify(initial);
  const evaluate = async () => {
    if (!registered) {
      registered = true;
      await ctx.model.transform((editor) => {
        const model = editor.default.get();
        configured = model === undefined ? undefined : `${model.providerID}/${model.modelID}`;
      });
      await ctx.agent.transform((editor) => {
        try {
          agents.order?.(editor);
        } catch (error) {
          log(`oh-my-openagent's agents' own rules not put after OpenCode's global rules: ${error instanceof Error ? error.message : String(error)}`);
        }
        try {
          mirrorSubagentRules(editor);
        } catch (error) {
          log(`subagent rules not given to oh-my-openagent's task: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
    }
    // OpenCode runs its model transforms when it lists its models, so `configured` is current after this.
    await ctx.model.list();
    const host = hostConfig(configured, await v1Providers(ctx));
    const key = JSON.stringify(host);
    if (key === last) return;
    /** @type {Record<string, any>} */
    const next = { agent: {}, command: {}, mcp: {}, ...host };
    quiet.active = true;
    try {
      await configure(next);
    } finally {
      quiet.active = false;
    }
    await agents.replace(next);
    last = key;
    log(`oh-my-openagent's configuration hook ran again with OpenCode's default model ${host.model ?? "(none)"} and providers ${Object.keys(host.provider).join(", ") || "(none)"}; its agents were applied again`);
    settle();
  };
  const controller = new AbortController();
  /** @type {() => void} */
  let settle = () => {};
  /** @type {Promise<void>} */
  const ready = new Promise((resolve) => { settle = () => resolve(); });
  let running = Promise.resolve();
  const following = (async () => {
    while (!controller.signal.aborted) {
      try {
        for await (const event of ctx.event.subscribe({ types: HOST_CHANGES, signal: controller.signal })) {
          if (!HOST_CHANGES.includes(event?.type)) continue;
          running = running.then(evaluate).catch((error) => {
            log(`oh-my-openagent's configuration hook did not run again: ${error instanceof Error ? error.message : String(error)}`);
            settle();
          });
        }
        return;
      } catch (error) {
        if (controller.signal.aborted) return;
        log(`OpenCode's provider and model changes stopped reaching oh-my-openagent's configuration hook: ${error instanceof Error ? error.message : String(error)}; following them again in ${RESUBSCRIBE_MS} ms`);
        await delay(RESUBSCRIBE_MS, undefined, { signal: controller.signal }).catch(() => {});
      }
    }
  })();
  return {
    ready,
    stop: async () => {
      controller.abort();
      settle();
      await following;
      await running;
    },
  };
}

/** The longest the prompts and commands that arrive before oh-my-openagent's configuration hook has run again wait for it, in ms. */
export const PROMPT_WAIT_MS = 10_000;

/**
 * @typedef {{ wait: (subject: string) => Promise<void> }} Hold what holds a prompt or a command until oh-my-openagent's
 *   `config` hook has run again; `subject` names it in the log ("the prompt of session ...")
 */

/**
 * The gate that holds what arrives before oh-my-openagent's `config` hook has run again with OpenCode's default model
 * and providers (`ready` of `followHostConfig`) until it has: the prompts (`holdPrompts`) and oh-my-openagent's commands
 * (`registerCommands`), so they run with the agents of that run, as OpenCode 1.x ran them with the agents its `config`
 * hook returned. The wait is bounded: `waitMs` after the first prompt or command that waits, all go ahead and the bridge
 * logs that they did; nothing waits after that, nor once `ready` has settled.
 * @param {Promise<void>} ready
 * @param {(message: string) => void} log
 * @param {{ waitMs?: number }} [options]
 * @returns {Hold}
 */
export function createHold(ready, log, { waitMs = PROMPT_WAIT_MS } = {}) {
  let open = false;
  void ready.then(() => { open = true; });
  /** @type {Promise<boolean> | undefined} true once `ready` settled, false once the wait ran out */
  let waiting;
  return {
    wait: async (subject) => {
      if (open) return;
      const started = Date.now();
      if (waiting === undefined) {
        /** @type {ReturnType<typeof setTimeout> | undefined} */
        let timer;
        const expired = new Promise((resolve) => { timer = setTimeout(() => resolve(false), waitMs); });
        waiting = Promise.race([ready.then(() => true), expired]).finally(() => clearTimeout(timer));
      }
      const done = await waiting;
      const waited = Date.now() - started;
      if (done) {
        log(`${subject} waited ${waited} ms until oh-my-openagent's configuration hook had run again with OpenCode's default model and providers`);
        return;
      }
      open = true;
      log(`${subject} went ahead after ${waited} ms: oh-my-openagent's configuration hook has not run again with OpenCode's default model and providers, so it runs with the agents of the hook's first run; later prompts and commands do not wait`);
    },
  };
}

/**
 * Hold each prompt until oh-my-openagent's `config` hook has run again (`createHold`). OpenCode picks a session's agent
 * and model only when the session runs the prompt, which it admits after its `prompt` hooks, so a held prompt runs with
 * the agents of that run. Register this before the bridge's other `prompt` hooks: OpenCode runs a hook's callbacks in
 * the order they were registered, and those read the session's agent and model.
 * @param {{ session: { hook: (name: "prompt", callback: (prompt: { sessionID: string }) => Promise<void>) => Promise<unknown> } }} ctx
 * @param {Hold} hold
 */
export async function holdPrompts(ctx, hold) {
  await ctx.session.hook("prompt", (prompt) => hold.wait(`the prompt of session ${prompt.sessionID}`));
}
