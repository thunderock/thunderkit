// @ts-check
// Thunderkit's OpenCode 2 server plugin: registers Thunderkit's skills and runs oh-my-openagent's OpenCode 1.x
// runtime behind a bridge, which gives it OpenCode's events as OpenCode 1.x events and answers its session reads from
// a transcript built from them, keeps each session's todo list (with OpenCode 1.x's todo tools), creates, prompts
// (with files, and waiting for the run where it asks) and stops sessions for it (its subagents and background tasks
// among them; its tmux panes stay off), registers its agents with their settings and permissions, its prompt and
// request hooks (on every session, OpenCode's own agents included), its commands (each running its
// `command.execute.before` hooks), its MCP servers, its skills (the reads of OpenCode's skills it makes while it loads
// wait for the first prompt, when OpenCode lists its sources' skills), its tools (its `task` in place of OpenCode's
// `subagent`, with the descriptions it last built) and its tool hooks (on every tool call, OpenCode's own included), and
// Thunderkit's status tool. Its toasts
// go out as RPC events, which Thunderkit's terminal-UI plugin (`tui.js`) shows. Its compaction context joins OpenCode's
// compaction requests, its `summarize` compacts a session, and a compaction it asked for automatically continues the
// session unless its autocontinue hook says no. Its provider cache, which its update checker wrote under OpenCode 1.x,
// comes from OpenCode's providers and models. Its `config` hook runs again with OpenCode's default model and providers
// once OpenCode lists them, and a prompt or one of its commands that arrives before that waits for it. The status tool
// reports the release and what the bridge carries of each of its surfaces (`bridge/mapping.json`); a surface the
// mapping does not name, and an `oh-my-openagent` entry in OpenCode's plugins beside Thunderkit, are logged too. The
// lock tool records the release it loaded as the project's lock, which Thunderkit's skills check oh-my-openagent's
// skills against, once the user has agreed (`bridge/lock.js`). With the plugin option `{"orchestrator": "slim"}`
// (`orchestrator.js`) it registers Thunderkit's skills and status tool only, beside the user's own
// oh-my-opencode-slim, and never loads oh-my-openagent.
import { createHold, followHostConfig, holdPrompts, registerAgents } from "./bridge/agents.js";
import { registerCommands } from "./bridge/commands.js";
import { createCompaction } from "./bridge/compaction.js";
import { registerEvents } from "./bridge/events.js";
import { createFallbackGuard } from "./bridge/fallback-guard.js";
import { loadOmo } from "./bridge/load-omo.js";
import { registerLockTool } from "./bridge/lock.js";
import { registerMcpServers } from "./bridge/mcp.js";
import { createChains, walkTo } from "./bridge/omo-chains.js";
import { registerOmoSkills } from "./bridge/omo-skills.js";
import { registerProviderCache } from "./bridge/provider-cache.js";
import { registerSessionHooks } from "./bridge/session-hooks.js";
import { createStatus, registerStatusTool } from "./bridge/status.js";
import { createSessionControl, forgetDeletedSessions, registerPromptSystems, withoutTmuxPane } from "./bridge/subagents.js";
import { createTodoStore, eventPublisher, forgetDeletedTodos, registerTodoTools } from "./bridge/todos.js";
import { registerToasts } from "./bridge/toasts.js";
import { registerToolHooks } from "./bridge/tool-hooks.js";
import { observeSkills, registerToolDefinitions, registerTools, skillServed } from "./bridge/tools.js";
import { createTranscript } from "./bridge/transcript.js";
import { createSkillListing, startResponder, v1Input } from "./bridge/v1-input.js";
import { orchestratorOf, registerSlimStatusTool } from "./orchestrator.js";
import { registerSkills } from "./skills.js";

/** @param {string} message */
const log = (message) => console.error(`[thunderkit] ${message}`);

/** Configuration keys whose oh-my-openagent entries reach OpenCode through the bridge. */
const BRIDGED_CONFIG = new Set(["agent", "command", "default_agent", "mcp", "permission", "skills", "tools"]);

export default {
  id: "thunderkit",
  /** @param {Parameters<typeof v1Input>[0] & Parameters<typeof registerSkills>[0] & Parameters<typeof registerPromptSystems>[0] & Parameters<typeof registerAgents>[0] & Parameters<typeof followHostConfig>[0] & Parameters<typeof holdPrompts>[0] & Parameters<typeof registerSessionHooks>[0] & Parameters<typeof registerCommands>[0] & Parameters<typeof registerMcpServers>[0] & Parameters<typeof registerOmoSkills>[0] & Parameters<typeof observeSkills>[0] & Parameters<typeof registerTools>[0] & Parameters<typeof registerToolHooks>[0] & Parameters<typeof registerEvents>[0] & Parameters<typeof registerTodoTools>[0] & Parameters<typeof registerToasts>[0] & Parameters<typeof registerProviderCache>[0] & Parameters<typeof registerStatusTool>[0] & Parameters<typeof registerLockTool>[0] & { storage: Parameters<typeof createTodoStore>[0], options?: Parameters<typeof orchestratorOf>[0] }} ctx */
  async setup(ctx) {
    // The plugin's `orchestrator` option: oh-my-openagent (the default) or oh-my-opencode-slim, which the user runs as
    // a plugin of their own; an unknown value stops the setup before anything is registered.
    const orchestrator = orchestratorOf(ctx.options);
    // Every bridge message goes to the server log through the status, which keeps those it reports.
    const status = createStatus(log);
    const say = status.log;
    const skillIds = await registerSkills(ctx, say);
    if (orchestrator === "slim") {
      // Beside oh-my-opencode-slim, Thunderkit runs its skills and its status tool only: oh-my-openagent is never
      // loaded, so none of its agents, tools, hooks, commands, MCP servers or skills reach OpenCode.
      await registerSlimStatusTool(ctx, { skills: skillIds });
      say(`the "orchestrator" option is "slim": oh-my-openagent is not loaded; oh-my-opencode-slim orchestrates beside Thunderkit's skills`);
      return async () => {};
    }
    const transcript = createTranscript();
    const todos = createTodoStore(ctx.storage);
    const sessions = createSessionControl(ctx, transcript, say);
    const compaction = createCompaction(ctx, transcript, say);
    // oh-my-openagent builds HTTP clients of its own from `serverUrl`; they reach only the bridge's loopback responder,
    // whose 404s send them back to the in-process client.
    const responder = await startResponder(say);
    /** @type {() => Promise<void>} */
    let stopEvents = async () => {};
    /** @type {() => Promise<void>} */
    let stopProviderCache = async () => {};
    /** @type {() => Promise<void>} */
    let stopHostConfig = async () => {};
    try {
      // oh-my-openagent shows toasts while it loads (notices about its configuration), so their channel comes first.
      const toasts = await registerToasts(ctx, say);
      // Once oh-my-openagent's runtime fallback has walked its chain, OpenCode's own retry would ask the last model
      // again and again: the guard ends that turn with an error naming the models tried (`bridge/fallback-guard.js`).
      // It sees oh-my-openagent's prompts on a named model before they go. For an agent that runtime fallback does not
      // name, the guard walks the chain oh-my-openagent's configuration gives it (`bridge/omo-chains.js`).
      const chains = createChains(ctx.location.directory, process.env, say);
      /** @type {{ promptAsync: (input: any) => Promise<any> }} */
      const prompts = { promptAsync: async () => ({}) };
      const guard = createFallbackGuard({
        interrupt: (sessionID) => ctx.session.interrupt({ sessionID }),
        show: (message) => toasts.showToast({ body: { title: "Runtime fallback", message, variant: "error" } }),
        log: say,
        chainOf: chains.chainOf,
        walk: (sessionID, step) => walkTo(ctx, transcript, prompts, sessionID, step),
      });
      const guarded = { ...sessions, promptAsync: guard.sending(sessions.promptAsync), prompt: guard.sending(sessions.prompt) };
      prompts.promptAsync = guarded.promptAsync;
      // oh-my-openagent's tmux panes would show child sessions through OpenCode 1.x's `opencode attach`, which OpenCode
      // 2 lacks: it loads without the pane it would split, so it opens none.
      const quiet = { active: false };
      // OpenCode lists the skills of its sources (the project's among them) only once this setup has returned, so the
      // reads of the host's skills oh-my-openagent makes while it loads wait for the first prompt.
      const listing = createSkillListing();
      const omo = await withoutTmuxPane(() => listing.load(() => loadOmo(v1Input(ctx, say, { transcript, serverUrl: responder.url, todos, sessions: guarded, toasts, compaction, quiet, listing }), say)), say);
      status.loaded(omo);
      const location = { directory: ctx.location.directory, worktree: ctx.location.project?.directory ?? ctx.location.directory };
      stopEvents = registerEvents(ctx, guard.events(compaction.events(forgetDeletedSessions(forgetDeletedTodos(omo.hooks.event, todos, say), sessions))), transcript, location, say);
      // OpenCode 1.x handed each plugin's `config` hook its configuration to extend; oh-my-openagent's writes into an
      // empty one, and the bridge carries the result over.
      /** @type {Record<string, any>} */
      const config = { agent: {}, command: {}, mcp: {}, provider: {} };
      await omo.hooks.config?.(config);
      // oh-my-openagent has read its provider cache, once for this process: from now on the bridge writes it whenever
      // OpenCode says its providers or models changed, which it first does once this setup has returned.
      stopProviderCache = registerProviderCache(ctx, say);
      const agents = await registerAgents(ctx, config, say, { params: omo.hooks["chat.params"] });
      // OpenCode lists its default model and the providers of the user's configuration once this setup has returned;
      // oh-my-openagent's `config` hook then runs again with them, and its agents are applied again. A prompt or one of
      // its commands that arrives before that waits for it (bounded); the prompt hold comes ahead of the bridge's prompt
      // hooks below, which read the session's agent.
      /** @type {import("./bridge/agents.js").Hold | undefined} */
      let hold;
      if (omo.hooks.config !== undefined) {
        const host = followHostConfig(ctx, omo.hooks.config, agents, say, { quiet });
        stopHostConfig = host.stop;
        hold = createHold(host.ready, say);
        await holdPrompts(ctx, hold);
      }
      // oh-my-openagent's fallback prompt continues its session's walk down the chain; any other prompt starts a new
      // turn. OpenCode's retry of a refusal during a walk leaves oh-my-openagent time to prompt the next model.
      await ctx.session.hook("prompt", (/** @type {{ sessionID: string }} */ prompt) => guard.prompt(prompt.sessionID));
      await ctx.session.hook("retry", (/** @type {{ sessionID: string, decision: { retry: boolean, delay?: number } }} */ retry) => guard.retry(retry));
      // A prompt's system prompt joins its session's requests before oh-my-openagent's request hooks see them.
      await registerPromptSystems(ctx, sessions);
      await registerSessionHooks(ctx, agents.settings, omo.hooks, say);
      await compaction.use(omo.hooks);
      await registerCommands(ctx, config.command, omo.hooks["command.execute.before"], say, hold === undefined ? {} : { hold });
      await registerMcpServers(ctx, config.mcp, say);
      const tools = omo.hooks.tool ?? {};
      await registerOmoSkills({ skill: listing.registering(ctx.skill) }, config, say, tools.skill === undefined ? {} : { served: skillServed(tools.skill, location) });
      // What the bridge leaves in OpenCode's skill list, against what OpenCode serves: oh-my-openagent's `skill` tool
      // refuses a skill OpenCode's `skill.use` policy removed, and the status reports both.
      const skills = await observeSkills(ctx);
      // OpenCode 2 has no todo list; the bridge's todo tools come first, so a tool of oh-my-openagent's with the same
      // name would replace them, and before `tool.definition`, whose rewrites they take.
      await registerTodoTools(ctx, todos, eventPublisher(omo.hooks.event, say), say);
      const descriptions = await registerTools(ctx, tools, say, { skills });
      // OpenCode copies a tool's description when it builds its tool list; oh-my-openagent rebuilds its skill tool's
      // description after setup (once the first prompt has answered its reads of the host's skills), so a prompt first
      // has OpenCode rebuild the list when a description changed since.
      await ctx.session.hook("prompt", async () => {
        await listing.listed();
        await descriptions.sync();
      });
      await registerToolHooks(ctx, omo.hooks, say);
      await registerStatusTool(ctx, status, { skills, responder });
      // The lock it writes names the release loaded here; it writes nothing without the user's consent.
      await registerLockTool(ctx, say, { loaded: omo.version });
      if (omo.hooks["tool.definition"] !== undefined) await registerToolDefinitions(ctx, omo.hooks["tool.definition"], say);
      const pending = Object.keys(config).filter((key) => !BRIDGED_CONFIG.has(key) && config[key] !== undefined && Object.keys(config[key]).length > 0);
      if (pending.length > 0) say(`oh-my-openagent configuration not bridged: ${pending.join(", ")}`);
      // OpenCode lists every plugin once it has loaded them: an oh-my-openagent entry beside Thunderkit is logged as a
      // warning (the status tool reads the list again when it reports). Not awaited, as plugins still load meanwhile.
      status.plugins(ctx).catch(() => {});
      return async () => {
        await stopEvents();
        guard.dispose();
        await stopProviderCache();
        await stopHostConfig();
        await omo.dispose();
        await responder.close();
      };
    } catch (error) {
      await stopEvents();
      await stopProviderCache();
      await stopHostConfig();
      await responder.close();
      throw error;
    }
  },
};
