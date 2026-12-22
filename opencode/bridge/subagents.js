// @ts-check
// Child sessions and prompts for oh-my-openagent's delegation (`task`, `call_omo_agent`, background tasks and the
// parent wake-ups that report them). OpenCode 1.x let a plugin create a session under another (`session.create` with
// `parentID`), prompt any session with an agent, model, variant, system prompt, tool switches or no reply
// (`promptAsync`), and stop it (`session.abort`). OpenCode 2 keeps child sessions, but a prompt carries only its
// text: the bridge selects the prompt's agent and model on the session first (OpenCode 1.x also kept a prompt's model
// for the session's later prompts), turns tool switches into the session's permission rules as OpenCode 1.19.6 did,
// adds the system prompt to the session's requests, and admits a no-reply prompt without starting a turn.
import { v2Actions } from "./names.js";

/** @typedef {{ action: string, resource: string, effect: string }} Rule */
/** @typedef {{ permission: string, pattern?: string, action: string }} V1Rule */

/** @param {unknown} response a client response, or its data */
const dataOf = (response) => /** @type {any} */ (response !== null && typeof response === "object" && "data" in response ? /** @type {any} */ (response).data : response);

/** @param {unknown} error */
const reason = (error) => (error instanceof Error ? error.message : String(error));

/**
 * An agent name as oh-my-openagent compares agent names: without invisible characters or a list sort prefix, in lower
 * case.
 * @param {string} name
 */
export const agentKey = (name) => name.replace(/\p{Cf}/gu, "").trim().replace(/^\d+\|/, "").trim().toLowerCase();

/**
 * OpenCode 1.x permission rules as OpenCode 2 rules, in order (on both hosts the last matching rule decides); a 1.x
 * name OpenCode 2 checks under other actions becomes a rule for each (`names.js`).
 * @param {readonly V1Rule[]} rules
 * @returns {Rule[]}
 */
export function sessionRules(rules) {
  return rules.flatMap((rule) => v2Actions(rule.permission).map((action) => ({ action, resource: rule.pattern ?? "*", effect: rule.action })));
}

/**
 * A prompt's tool switches as OpenCode 1.19.6 applied them: they replace the session's permission rules, a tool
 * switched on allowed and one switched off denied for every resource.
 * @param {Record<string, boolean>} tools
 */
export const toolRules = (tools) => sessionRules(Object.entries(tools).map(([permission, enabled]) => ({ permission, pattern: "*", action: enabled ? "allow" : "deny" })));

/**
 * An OpenCode 2 session as OpenCode 1.x listed it.
 * @param {any} session
 */
export function v1Session(session) {
  return {
    id: session.id,
    ...(typeof session.slug === "string" ? { slug: session.slug } : {}),
    projectID: session.projectID,
    directory: session.location?.directory ?? session.directory,
    ...(typeof session.parentID === "string" ? { parentID: session.parentID } : {}),
    title: session.title ?? "",
    version: session.version,
    time: { created: session.time?.created ?? 0, updated: session.time?.updated ?? session.time?.created ?? 0 },
  };
}

/** @param {string} sessionID */
const notFound = (sessionID) => ({ data: undefined, error: { name: "NotFoundError", data: { message: `Session not found: ${sessionID}` } } });
/** @param {string} message */
const failed = (message) => ({ data: undefined, error: { name: "UnknownError", data: { message } } });

/**
 * The 1.x client's calls that create, prompt and stop sessions, answered through OpenCode 2's session domain. Each
 * reason a prompt is not sent is logged once; each session oh-my-openagent creates or stops is logged.
 * @param {any} ctx the OpenCode 2 plugin context
 * @param {import("./transcript.js").Transcript} transcript
 * @param {(message: string) => void} log
 */
export function createSessionControl(ctx, transcript, log) {
  /** @type {Map<string, string>} the system prompt each session's last prompt asked for */
  const systems = new Map();
  /** @type {Set<string>} */
  const notes = new Set();
  /** @param {string} note */
  const noteOnce = (note) => {
    if (notes.has(note)) return;
    notes.add(note);
    log(note);
  };
  /**
   * What OpenCode 2 runs a session's next prompt with: the session's agent (else the default agent), the model it last
   * ran (else the one selected for it) and the variant selected for it. Undefined for a session OpenCode does not know.
   * @param {string} sessionID
   */
  const selection = async (sessionID) => {
    let session;
    try {
      session = dataOf(await ctx.session.get({ sessionID }));
    } catch {
      return undefined;
    }
    if (session?.id === undefined) return undefined;
    const agent = typeof session.agent === "string" ? session.agent : /** @type {any[]} */ (dataOf(await ctx.agent.list()) ?? [])[0]?.id;
    const last = transcript.messages(sessionID).findLast((message) => message.info.role === "assistant");
    const model = last !== undefined ? { providerID: String(last.info.providerID), modelID: String(last.info.modelID) } : session.model === undefined ? undefined : { providerID: session.model.providerID, modelID: session.model.id };
    return { agent: typeof agent === "string" ? agent : undefined, model, variant: session.model?.variant };
  };

  /**
   * `session.create`: a session under `parentID` with the title, model and permission rules oh-my-openagent gives, in
   * the directory it names.
   * @param {any} input
   */
  const create = async (input) => {
    const body = input?.body ?? {};
    const directory = input?.query?.directory;
    try {
      const session = dataOf(await ctx.session.create({
        ...(typeof body.parentID === "string" ? { parentID: body.parentID } : {}),
        ...(typeof body.title === "string" ? { title: body.title } : {}),
        ...(body.model?.id === undefined ? {} : { model: { providerID: body.model.providerID, id: body.model.id, ...(body.model.variant === undefined ? {} : { variant: body.model.variant }) } }),
        ...(Array.isArray(body.permission) ? { permissions: sessionRules(body.permission) } : {}),
        ...(typeof directory === "string" && directory !== ctx.location.directory ? { location: { directory } } : {}),
      }));
      log(`oh-my-openagent created session ${session.id}${typeof session.parentID === "string" ? ` under ${session.parentID}` : ""}`);
      return { data: v1Session(session) };
    } catch (error) {
      log(`oh-my-openagent's session.create failed: ${reason(error)}`);
      return failed(reason(error));
    }
  };

  /**
   * `session.abort`: stop the session's work, as OpenCode 1.x stopped it; an idle session has nothing to stop.
   * @param {any} input
   */
  const abort = async (input) => {
    const sessionID = input?.path?.id;
    try {
      await ctx.session.interrupt({ sessionID });
    } catch (error) {
      log(`oh-my-openagent's session.abort of ${sessionID} failed: ${reason(error)}`);
      return failed(reason(error));
    }
    log(`oh-my-openagent stopped session ${sessionID}`);
    return { data: true };
  };

  /**
   * `promptAsync`: oh-my-openagent's prompt to a session, as OpenCode 1.19.6 took it. Tool switches replace the
   * session's permission rules, the agent and model (with its variant) become the session's selection, and the system
   * prompt joins the session's requests until its next prompt; the text parts then go as one prompt (as a synthetic
   * message when every part is synthetic, which OpenCode 1.x kept from the transcript too), and a no-reply prompt is
   * admitted without starting a turn. Parts other than text are not sent: the reason is logged once and the answer is
   * the empty one calls the bridge does not serve get.
   * @param {any} input
   */
  const promptAsync = async (input) => {
    const sessionID = input?.path?.id;
    const body = input?.body ?? {};
    const parts = /** @type {any[]} */ (Array.isArray(body.parts) ? body.parts : []);
    if (parts.length === 0 || parts.some((part) => part?.type !== "text" || typeof part.text !== "string")) {
      noteOnce("oh-my-openagent's promptAsync not sent: it carries parts other than text");
      return { data: {} };
    }
    const own = await selection(sessionID);
    if (own === undefined) return notFound(sessionID);
    const noReply = body.noReply === true;
    try {
      if (body.tools !== undefined && Object.keys(body.tools).length > 0) await ctx.session.update({ sessionID, permissions: toolRules(body.tools) });
      if (typeof body.agent === "string" && (own.agent === undefined || agentKey(body.agent) !== agentKey(own.agent))) {
        const agents = /** @type {any[]} */ (dataOf(await ctx.agent.list()) ?? []);
        const agent = agents.find((item) => typeof item?.id === "string" && agentKey(item.id) === agentKey(body.agent));
        if (agent === undefined) return failed(`Agent not found: "${body.agent}"`);
        await ctx.session.switchAgent({ sessionID, agent: agent.id });
      }
      const model = body.model === undefined ? own.model : { providerID: body.model.providerID, modelID: body.model.modelID };
      const variant = body.variant ?? (body.model === undefined ? own.variant : undefined);
      const sameModel = model !== undefined && own.model !== undefined && model.providerID === own.model.providerID && model.modelID === own.model.modelID;
      if (model !== undefined && (!sameModel || variant !== own.variant)) {
        await ctx.session.switchModel({ sessionID, model: { providerID: model.providerID, id: model.modelID, ...(variant === undefined ? {} : { variant }) } });
      }
      if (!noReply) {
        if (typeof body.system === "string" && body.system !== "") systems.set(sessionID, body.system);
        else systems.delete(sessionID);
      }
      const text = parts.map((part) => part.text).join("\n\n");
      const synthetic = parts.every((part) => part.synthetic === true);
      if (synthetic) await ctx.session.synthetic({ sessionID, text, resume: !noReply });
      else await ctx.session.prompt({ sessionID, text, ...(noReply ? { resume: false } : {}) });
      noteOnce(`oh-my-openagent's promptAsync reaches OpenCode as ${synthetic ? "a synthetic message" : "a prompt"}${noReply ? " that starts no turn" : ""}`);
    } catch (error) {
      log(`oh-my-openagent's promptAsync to session ${sessionID} failed: ${reason(error)}`);
      return failed(reason(error));
    }
    return { data: {} };
  };

  return {
    create,
    abort,
    promptAsync,
    /** The system prompt a session's last prompt asked for. @param {string} sessionID */
    system: (sessionID) => systems.get(sessionID),
  };
}

/** @typedef {ReturnType<typeof createSessionControl>} SessionControl */

/**
 * Add the system prompt each session's last prompt asked for to that session's requests, after OpenCode's own system
 * text, as OpenCode 1.x added a prompt's system prompt; registered before oh-my-openagent's request hooks, so its
 * system transform sees it as it did under OpenCode 1.x.
 * @param {{ session: { hook: (name: "context", run: (context: { sessionID: string, system: { type: "text", text: string }[] }) => void) => Promise<unknown> } }} ctx
 * @param {SessionControl} control
 */
export async function registerPromptSystems(ctx, control) {
  await ctx.session.hook("context", (context) => {
    const text = control.system(context.sessionID);
    if (text !== undefined) context.system.push({ type: "text", text });
  });
}

/**
 * Run oh-my-openagent's initialisation without the tmux pane OpenCode runs in (`TMUX_PANE`), restored afterwards.
 * oh-my-openagent reads that pane once, when it starts, as the pane to split for each child session's own pane; those
 * panes run OpenCode 1.x's `opencode attach`, which OpenCode 2 lacks, so without the pane it opens none, whatever its
 * `tmux` configuration says. Its `interactive_bash` tool, which runs tmux commands of its own, is unaffected.
 * @template T @param {() => Promise<T>} run @param {(message: string) => void} log @returns {Promise<T>}
 */
export async function withoutTmuxPane(run, log) {
  const pane = process.env.TMUX_PANE;
  delete process.env.TMUX_PANE;
  let result;
  try {
    result = await run();
  } finally {
    if (pane !== undefined) process.env.TMUX_PANE = pane;
  }
  log(`oh-my-openagent's tmux panes for child sessions are off: they attach with OpenCode 1.x's \`opencode attach\`, which OpenCode 2 lacks${pane === undefined ? "" : ` (OpenCode runs in tmux pane ${pane})`}`);
  return result;
}

/** @param {unknown} value @returns {any} */
const jsonValue = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/**
 * oh-my-openagent's hooks with the tool metadata they hand OpenCode as JSON, as OpenCode 1.x stored a tool's metadata.
 * Its delegation tools leave absent fields `undefined` (a `task` for a `subagent_type` has no `category`), and its
 * `tool.execute.after` hook copies that metadata into the call's result. OpenCode 2 publishes a call's progress,
 * permission requests and result as events, whose data must be JSON: one `undefined` ends the event subscription the
 * bridge feeds oh-my-openagent from, or drops the call's result.
 * @template {Record<string, any>} T @param {T} hooks oh-my-openagent's hooks
 * @returns {T}
 */
export function jsonMetadata(hooks) {
  const after = hooks["tool.execute.after"];
  /** @param {any} tool @param {any} args @param {any} context */
  const execute = async (tool, args, context) => {
    const result = await tool.execute(args, Object.defineProperties({}, {
      ...Object.getOwnPropertyDescriptors(context),
      metadata: { enumerable: true, value: (/** @type {any} */ update) => context.metadata(jsonValue(update)) },
      ask: { enumerable: true, value: (/** @type {any} */ request) => context.ask(request?.metadata === undefined ? request : { ...request, metadata: jsonValue(request.metadata) }) },
    }));
    return result !== null && typeof result === "object" && "metadata" in result ? { ...result, metadata: jsonValue(result.metadata) } : result;
  };
  return {
    ...hooks,
    // Each tool keeps everything else it has, getters included (a description built when it is read stays so).
    ...(hooks.tool === undefined ? {} : { tool: Object.fromEntries(Object.entries(hooks.tool).map(([name, tool]) => [name, Object.create(tool, { execute: { value: (/** @type {any} */ args, /** @type {any} */ context) => execute(tool, args, context) } })])) }),
    ...(after === undefined
      ? {}
      : {
          "tool.execute.after": async (/** @type {any} */ input, /** @type {any} */ output) => {
            await after(input, output);
            if (output?.metadata !== undefined) output.metadata = jsonValue(output.metadata);
          },
        }),
  };
}
