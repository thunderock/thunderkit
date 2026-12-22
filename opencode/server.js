// @ts-check
// Thunderkit's OpenCode 2 server plugin: registers Thunderkit's skills and runs oh-my-openagent's OpenCode 1.x
// runtime behind a bridge, which gives it OpenCode's events as OpenCode 1.x events and answers its session reads from
// a transcript built from them, keeps each session's todo list (with OpenCode 1.x's todo tools), creates, prompts
// (with files, and waiting for the run where it asks) and stops sessions for it (its subagents and background tasks
// among them; its tmux panes stay off), registers its agents with their settings and permissions, its prompt and
// request hooks (on every session, OpenCode's own agents included), its commands (each running its
// `command.execute.before` hooks), its MCP servers, its skills, its tools (its `task` in place of OpenCode's
// `subagent`) and its tool hooks (on every tool call, OpenCode's own included), and Thunderkit's status tool. Its toasts
// go out as RPC events, which Thunderkit's terminal-UI plugin (`tui.js`) shows. Its compaction context joins OpenCode's
// compaction requests, its `summarize` compacts a session, and a compaction it asked for automatically continues the
// session unless its autocontinue hook says no. Its provider cache, which its update checker wrote under OpenCode 1.x,
// comes from OpenCode's providers and models. Its `config` hook runs again with OpenCode's default model and providers
// once OpenCode lists them, and a prompt or one of its commands that arrives before that waits for it.
import { createHold, followHostConfig, holdPrompts, registerAgents } from "./bridge/agents.js";
import { registerCommands } from "./bridge/commands.js";
import { createCompaction } from "./bridge/compaction.js";
import { registerEvents } from "./bridge/events.js";
import { loadOmo } from "./bridge/load-omo.js";
import { registerMcpServers } from "./bridge/mcp.js";
import { registerOmoSkills } from "./bridge/omo-skills.js";
import { registerProviderCache } from "./bridge/provider-cache.js";
import { registerSessionHooks } from "./bridge/session-hooks.js";
import { createSessionControl, forgetDeletedSessions, registerPromptSystems, withoutTmuxPane } from "./bridge/subagents.js";
import { createTodoStore, eventPublisher, forgetDeletedTodos, registerTodoTools } from "./bridge/todos.js";
import { registerToasts } from "./bridge/toasts.js";
import { registerToolHooks } from "./bridge/tool-hooks.js";
import { registerStatusTool, registerToolDefinitions, registerTools, skillServed } from "./bridge/tools.js";
import { createTranscript } from "./bridge/transcript.js";
import { startResponder, v1Input } from "./bridge/v1-input.js";
import { registerSkills } from "./skills.js";

/** @param {string} message */
const log = (message) => console.error(`[thunderkit] ${message}`);

/** Configuration keys whose oh-my-openagent entries reach OpenCode through the bridge. */
const BRIDGED_CONFIG = new Set(["agent", "command", "default_agent", "mcp", "permission", "skills", "tools"]);

export default {
  id: "thunderkit",
  /** @param {Parameters<typeof v1Input>[0] & Parameters<typeof registerSkills>[0] & Parameters<typeof registerPromptSystems>[0] & Parameters<typeof registerAgents>[0] & Parameters<typeof followHostConfig>[0] & Parameters<typeof holdPrompts>[0] & Parameters<typeof registerSessionHooks>[0] & Parameters<typeof registerCommands>[0] & Parameters<typeof registerMcpServers>[0] & Parameters<typeof registerOmoSkills>[0] & Parameters<typeof registerTools>[0] & Parameters<typeof registerToolHooks>[0] & Parameters<typeof registerEvents>[0] & Parameters<typeof registerTodoTools>[0] & Parameters<typeof registerToasts>[0] & Parameters<typeof registerProviderCache>[0] & { storage: Parameters<typeof createTodoStore>[0] }} ctx */
  async setup(ctx) {
    await registerSkills(ctx, log);
    const transcript = createTranscript();
    const todos = createTodoStore(ctx.storage);
    const sessions = createSessionControl(ctx, transcript, log);
    const compaction = createCompaction(ctx, transcript, log);
    // oh-my-openagent builds HTTP clients of its own from `serverUrl`; they reach only the bridge's loopback responder,
    // whose 404s send them back to the in-process client.
    const responder = await startResponder(log);
    /** @type {() => Promise<void>} */
    let stopEvents = async () => {};
    /** @type {() => Promise<void>} */
    let stopProviderCache = async () => {};
    /** @type {() => Promise<void>} */
    let stopHostConfig = async () => {};
    try {
      // oh-my-openagent shows toasts while it loads (notices about its configuration), so their channel comes first.
      const toasts = await registerToasts(ctx, log);
      // oh-my-openagent's tmux panes would show child sessions through OpenCode 1.x's `opencode attach`, which OpenCode
      // 2 lacks: it loads without the pane it would split, so it opens none.
      const quiet = { active: false };
      const omo = await withoutTmuxPane(() => loadOmo(v1Input(ctx, log, { transcript, serverUrl: responder.url, todos, sessions, toasts, compaction, quiet }), log), log);
      const location = { directory: ctx.location.directory, worktree: ctx.location.project?.directory ?? ctx.location.directory };
      stopEvents = registerEvents(ctx, compaction.events(forgetDeletedSessions(forgetDeletedTodos(omo.hooks.event, todos, log), sessions)), transcript, location, log);
      // OpenCode 1.x handed each plugin's `config` hook its configuration to extend; oh-my-openagent's writes into an
      // empty one, and the bridge carries the result over.
      /** @type {Record<string, any>} */
      const config = { agent: {}, command: {}, mcp: {}, provider: {} };
      await omo.hooks.config?.(config);
      // oh-my-openagent has read its provider cache, once for this process: from now on the bridge writes it whenever
      // OpenCode says its providers or models changed, which it first does once this setup has returned.
      stopProviderCache = registerProviderCache(ctx, log);
      const agents = await registerAgents(ctx, config, log);
      // OpenCode lists its default model and the providers of the user's configuration once this setup has returned;
      // oh-my-openagent's `config` hook then runs again with them, and its agents are applied again. A prompt or one of
      // its commands that arrives before that waits for it (bounded); the prompt hold comes ahead of the bridge's prompt
      // hooks below, which read the session's agent.
      /** @type {import("./bridge/agents.js").Hold | undefined} */
      let hold;
      if (omo.hooks.config !== undefined) {
        const host = followHostConfig(ctx, omo.hooks.config, agents, log, { quiet });
        stopHostConfig = host.stop;
        hold = createHold(host.ready, log);
        await holdPrompts(ctx, hold);
      }
      // A prompt's system prompt joins its session's requests before oh-my-openagent's request hooks see them.
      await registerPromptSystems(ctx, sessions);
      await registerSessionHooks(ctx, agents.settings, omo.hooks, log);
      await compaction.use(omo.hooks);
      await registerCommands(ctx, config.command, omo.hooks["command.execute.before"], log, hold === undefined ? {} : { hold });
      await registerMcpServers(ctx, config.mcp, log);
      const tools = omo.hooks.tool ?? {};
      await registerOmoSkills(ctx, config, log, tools.skill === undefined ? {} : { served: skillServed(tools.skill, location) });
      // OpenCode 2 has no todo list; the bridge's todo tools come first, so a tool of oh-my-openagent's with the same
      // name would replace them, and before `tool.definition`, whose rewrites they take.
      await registerTodoTools(ctx, todos, eventPublisher(omo.hooks.event, log), log);
      await registerTools(ctx, tools, log);
      await registerToolHooks(ctx, omo.hooks, log);
      await registerStatusTool(ctx, { version: omo.version, tools: Object.keys(tools) });
      if (omo.hooks["tool.definition"] !== undefined) await registerToolDefinitions(ctx, omo.hooks["tool.definition"], log);
      const pending = Object.keys(config).filter((key) => !BRIDGED_CONFIG.has(key) && config[key] !== undefined && Object.keys(config[key]).length > 0);
      if (pending.length > 0) log(`oh-my-openagent configuration not bridged: ${pending.join(", ")}`);
      return async () => {
        await stopEvents();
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
