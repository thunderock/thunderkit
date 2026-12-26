// @ts-check
// The plugin's `orchestrator` option, which picks the orchestrator that runs beside Thunderkit's skills. Without it, or
// with "omo", Thunderkit runs oh-my-openagent's agents through its bridge. With "slim" the user runs
// oh-my-opencode-slim as a plugin of their own: Thunderkit then registers only its skills and its status tool, and never
// loads oh-my-openagent, so none of its agents, tools, hooks, commands, MCP servers or skills reach OpenCode.
import { listedOmo, readMapping } from "./bridge/status.js";

/** The option's values: the default first. */
export const ORCHESTRATORS = /** @type {const} */ (["omo", "slim"]);

/**
 * The orchestrator the plugin's options name: "omo" when they name none.
 * @param {Readonly<Record<string, unknown>> | undefined} options OpenCode's `ctx.options` for this plugin
 * @returns {typeof ORCHESTRATORS[number]}
 */
export function orchestratorOf(options) {
  const value = options?.orchestrator;
  if (value === undefined) return "omo";
  const known = ORCHESTRATORS.find((name) => name === value);
  if (known === undefined) throw new Error(`thunderkit's "orchestrator" option is ${JSON.stringify(value)}; it takes "omo" (oh-my-openagent, the default) or "slim" (oh-my-opencode-slim)`);
  return known;
}

/**
 * Entries of OpenCode's plugin list that load oh-my-opencode-slim.
 * @param {readonly import("./bridge/status.js").PluginInfo[]} plugins
 */
export function listedSlim(plugins) {
  return plugins
    .filter((plugin) => plugin.id === "oh-my-opencode-slim" || /^oh-my-opencode-slim(?:@|$)/.test(plugin.source?.target ?? ""))
    .map((plugin) => ({ id: plugin.id ?? null, source: plugin.source?.target ?? plugin.source?.path ?? plugin.source?.type ?? null, version: plugin.source?.version ?? null, state: plugin.state?.status ?? null }));
}

/**
 * Register Thunderkit's status tool for the "slim" choice, a direct tool (outside Code Mode). It reports the choice,
 * that oh-my-openagent is not loaded, Thunderkit's skills, and the oh-my-opencode-slim and oh-my-openagent entries of
 * OpenCode's plugin list, with a warning when Slim is missing or oh-my-openagent is listed beside it.
 * @param {import("./bridge/status.js").StatusContext} ctx
 * @param {{ skills: readonly string[], mapping?: { omo: string } }} facts
 */
export async function registerSlimStatusTool(ctx, { skills, mapping = readMapping() }) {
  const report = async () => {
    /** @type {string[]} */
    const warnings = [];
    /** @type {readonly import("./bridge/status.js").PluginInfo[]} */
    let plugins = [];
    try {
      plugins = ctx.plugin === undefined ? [] : ((await ctx.plugin.list()).data ?? []);
    } catch (error) {
      warnings.push(`OpenCode's plugin list could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    const slim = listedSlim(plugins);
    const omo = listedOmo(plugins);
    if (ctx.plugin !== undefined && slim.length === 0 && warnings.length === 0) warnings.push(`the "orchestrator" option is "slim", but OpenCode lists no oh-my-opencode-slim plugin: add oh-my-opencode-slim to OpenCode's plugins, or remove the option to run oh-my-openagent`);
    if (omo.length > 0) warnings.push(`oh-my-openagent is listed as an OpenCode plugin (${omo.map((plugin) => plugin.source).join(", ")}) beside oh-my-opencode-slim: remove that entry`);
    return {
      orchestrator: "slim",
      omo: { active: false, pinned: mapping.omo, reason: "the \"orchestrator\" option is \"slim\": Thunderkit does not load oh-my-openagent" },
      skills,
      plugins: { slim, omo },
      warnings,
    };
  };
  await ctx.tool.transform((editor) => {
    editor.add({
      name: "thunderkit_status",
      description: "Report Thunderkit's setup: oh-my-opencode-slim is the orchestrator (the plugin's \"orchestrator\" option is \"slim\"), so Thunderkit runs only its skills and does not load oh-my-openagent; lists Thunderkit's skills, the oh-my-opencode-slim and oh-my-openagent entries of OpenCode's plugins, and warnings.",
      input: { type: "object", properties: {} },
      options: { codemode: false },
      execute: async () => ({ content: JSON.stringify(await report(), null, 1) }),
    });
  });
}
