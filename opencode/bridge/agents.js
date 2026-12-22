// @ts-check
// oh-my-openagent's agents in OpenCode 2. Its OpenCode 1.x `config` hook writes agent entries, a default agent, a
// global permission and a `tools` map into the host configuration. The bridge reads them the way OpenCode 1.x read
// a configuration file and turns them into OpenCode 2 agents through the agent editor; the settings OpenCode 2
// takes per model request (temperature, output limit, reasoning) are returned for the session hooks.

/** @typedef {{ action: string, resource: string, effect: string }} Rule */
/** @typedef {{ id: string, model?: { providerID: string, id: string, variant?: string }, system?: string, description?: string, mode: string, hidden: boolean, color?: string, steps?: number, name: string, permissions: Rule[] }} Agent */
/** @typedef {{ list(): Agent[], get(id: string): Agent | undefined, default(id: string | undefined): void, update(id: string, edit: (agent: Agent) => void): void, remove(id: string): void }} AgentEditor */
/** @typedef {Record<string, string | Record<string, string>>} Permission */
/** @typedef {Record<string, any>} Entry an agent entry of the 1.x configuration */
/** @typedef {{ agent?: Record<string, Entry>, default_agent?: string, permission?: Permission, tools?: Record<string, boolean> }} Config */

/**
 * OpenCode 1.x permission names whose tools OpenCode 2 checks under other actions: 1.x `bash` is `shell`, 1.x
 * `task` is `subagent` (oh-my-openagent's own `task` tool keeps its name) and 1.x `apply_patch` is `patch`.
 * @type {Record<string, readonly string[]>}
 */
const RENAMED = { bash: ["shell"], task: ["subagent", "task"], apply_patch: ["patch"] };

/** Agent settings OpenCode 2 takes per request: typed generation settings, else provider options by name. */
const SETTINGS = { temperature: "temperature", top_p: "topP", maxTokens: "maxTokens", reasoningEffort: "reasoningEffort", textVerbosity: "textVerbosity", thinking: "thinking" };

/** Entry fields the bridge carries over; anything else is reported. */
const FIELDS = new Set(["name", "model", "variant", "prompt", "description", "mode", "hidden", "color", "steps", "maxSteps", "options", "permission", "tools", "disable", ...Object.keys(SETTINGS)]);

/**
 * OpenCode 1.x permission configuration as OpenCode 2 rules, in order: on both hosts the last rule matching an
 * action and a resource decides. A string covers every resource; an object maps resource patterns to effects.
 * @param {Permission | undefined} permission
 * @returns {Rule[]}
 */
export function permissionRules(permission) {
  /** @type {Rule[]} */
  const rules = [];
  for (const [name, value] of Object.entries(permission ?? {})) {
    for (const [resource, effect] of Object.entries(typeof value === "string" ? { "*": value } : value)) {
      for (const action of RENAMED[name] ?? [name]) rules.push({ action, resource, effect });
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
 * exists.
 * @param {AgentEditor} editor @param {Config} config
 * @returns {string | undefined} the default agent that was set
 */
export function editAgents(editor, config) {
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

/**
 * Request settings per agent id: the entry's `options` with its typed settings on top.
 * @param {Config} config
 * @returns {Map<string, Record<string, unknown>>}
 */
export function agentSettings(config) {
  /** @type {Map<string, Record<string, unknown>>} */
  const settings = new Map();
  for (const [id, entry] of Object.entries(config.agent ?? {})) {
    if (entry.disable === true) continue;
    /** @type {Record<string, unknown>} */
    const options = { ...entry.options };
    for (const [field, option] of Object.entries(SETTINGS)) if (entry[field] !== undefined) options[option] = entry[field];
    if (Object.keys(options).length > 0) settings.set(id, options);
  }
  return settings;
}

/**
 * Entry fields with no OpenCode 2 destination, with how many agents carry each.
 * @param {Config} config
 */
export function unmappedFields(config) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const entry of Object.values(config.agent ?? {})) {
    for (const field of Object.keys(entry)) if (!FIELDS.has(field)) counts.set(field, (counts.get(field) ?? 0) + 1);
  }
  return [...counts].sort(([a], [b]) => a.localeCompare(b));
}

/**
 * Register oh-my-openagent's agents with OpenCode and report what has no destination. OpenCode runs the edit
 * whenever it builds its agent list, so a missing default agent is reported from there.
 * @param {{ agent: { transform: (edit: (editor: AgentEditor) => void) => Promise<unknown> } }} ctx
 * @param {Config} config the 1.x configuration after oh-my-openagent's `config` hook
 * @param {(message: string) => void} log
 */
export async function registerAgents(ctx, config, log) {
  let reported = false;
  await ctx.agent.transform((editor) => {
    if (editAgents(editor, config) !== undefined || reported) return;
    reported = true;
    log(`oh-my-openagent's default agent ${config.default_agent ?? "(none)"} is not an OpenCode agent; OpenCode keeps its own default`);
  });
  const ids = Object.entries(config.agent ?? {}).filter(([, entry]) => entry.disable !== true).map(([id]) => id);
  log(`registered ${ids.length} oh-my-openagent agents (default ${config.default_agent ?? "none"}): ${ids.join(", ")}`);
  const unmapped = unmappedFields(config);
  if (unmapped.length > 0) log(`oh-my-openagent agent fields with no OpenCode 2 destination: ${unmapped.map(([field, count]) => `${field} (${count} agents)`).join(", ")}`);
  return agentSettings(config);
}
