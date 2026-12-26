// @ts-check
// Child sessions and prompts for oh-my-openagent's delegation (`task`, `call_omo_agent`, `look_at`, background tasks
// and the parent wake-ups that report them). OpenCode 1.x let a plugin create a session under another
// (`session.create` with `parentID`), prompt any session with an agent, model, variant, system prompt, tool switches,
// files or no reply, either answered at once (`promptAsync`) or once the session's run ended (`prompt`), and stop it
// (`session.abort`). OpenCode 2 keeps child sessions, but a prompt carries only its text and attachments: the bridge
// selects the prompt's agent and model on the session first (OpenCode 1.x also kept a prompt's model for the
// session's later prompts), turns tool switches into the session's permission rules as OpenCode 1.19.6 did (and gives
// a session's rules back in 1.19.6's shape, `v1Rules`), adds the
// system prompt to the session's requests, sends file parts as attachments, admits a no-reply prompt without starting
// a turn, and answers a synchronous prompt once the session's run has ended and the transcript holds its end, or as
// soon as the abort signal that came with it fires.
import { v1Tool, v1Variant, v2Actions } from "./names.js";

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
 * OpenCode 2 permission rules as OpenCode 1.19.6 carried a session's rules, in order: `{ permission, pattern, action }`
 * under 1.x names (`names.js`). The rules `sessionRules` makes for one 1.x rule (the same resource and effect under
 * each of its actions, in that order) become that one rule again.
 * @param {readonly Rule[]} rules
 * @returns {Required<V1Rule>[]}
 */
export function v1Rules(rules) {
  /** @type {Required<V1Rule>[]} */
  const v1 = [];
  for (let index = 0; index < rules.length;) {
    const { action, resource, effect } = rules[index];
    const permission = v1Tool(action);
    const actions = v2Actions(permission);
    const whole = actions.length > 1 && actions.every((name, offset) => rules[index + offset]?.action === name && rules[index + offset].resource === resource && rules[index + offset].effect === effect);
    v1.push({ permission, pattern: resource, action: effect });
    index += whole ? actions.length : 1;
  }
  return v1;
}

/**
 * A 1.x session's info with the given OpenCode 2 session rules as its `permission`, as OpenCode 1.19.6 carried them
 * (`v1Rules`); a session without session rules carries no `permission`, as on 1.19.6.
 * @template {Record<string, unknown>} T @param {T} info @param {readonly Rule[] | undefined} rules
 */
export function withPermission(info, rules) {
  const { permission: _replaced, ...rest } = info;
  const permission = v1Rules(Array.isArray(rules) ? rules : []);
  return permission.length > 0 ? { ...rest, permission } : rest;
}

/**
 * A 1.x prompt's parts as OpenCode 2 takes a prompt: the text parts as its text, joined by a blank line, and the file
 * parts (`file:` and `data:` URLs) as attachments under their file names; OpenCode reads each attachment's type from
 * its content and name, as 1.x's mime said. Synthetic when every part is synthetic text. Undefined when a part has no
 * OpenCode 2 form, or there are none.
 * @param {readonly any[]} parts
 * @returns {{ text: string, files: { uri: string, name?: string }[], synthetic: boolean } | undefined}
 */
export function v2Prompt(parts) {
  /** @type {string[]} */
  const texts = [];
  /** @type {{ uri: string, name?: string }[]} */
  const files = [];
  for (const part of parts) {
    if (part?.type === "text" && typeof part.text === "string") texts.push(part.text);
    else if (part?.type === "file" && typeof part.url === "string") files.push({ uri: part.url, ...(typeof part.filename === "string" ? { name: part.filename } : {}) });
    else return undefined;
  }
  if (parts.length === 0) return undefined;
  return { text: texts.join("\n\n"), files, synthetic: files.length === 0 && parts.every((part) => part.synthetic === true) };
}

/**
 * An OpenCode 2 session as OpenCode 1.x listed it, its session permission rules included (`withPermission`).
 * @param {any} session
 */
export function v1Session(session) {
  return withPermission({
    id: session.id,
    ...(typeof session.slug === "string" ? { slug: session.slug } : {}),
    projectID: session.projectID,
    directory: session.location?.directory ?? session.directory,
    ...(typeof session.parentID === "string" ? { parentID: session.parentID } : {}),
    title: session.title ?? "",
    version: session.version,
    time: { created: session.time?.created ?? 0, updated: session.time?.updated ?? session.time?.created ?? 0 },
  }, session.permissions);
}

/** @param {string} sessionID */
const notFound = (sessionID) => ({ data: undefined, error: { name: "NotFoundError", data: { message: `Session not found: ${sessionID}` } } });
/** @param {string} message */
const failed = (message) => ({ data: undefined, error: { name: "UnknownError", data: { message } } });

/**
 * How long a synchronous answer waits, once OpenCode says the session's run ended, for the bridge's events to bring
 * that end into the transcript (the event stream can trail OpenCode's answer).
 */
export const TRANSCRIPT_CATCH_UP_MS = 10_000;

/**
 * What a 1.x client call rejected with once its signal aborted: the signal's reason, as `fetch` rejects with it.
 * @param {AbortSignal} signal
 */
const abortReason = (signal) => signal.reason ?? new DOMException("This operation was aborted", "AbortError");

/**
 * A step of a synchronous prompt, given up when the prompt's signal aborts: the call then rejects with the signal's
 * reason, as the 1.x client's request did, while what OpenCode was asked to do goes on.
 * @template T @param {Promise<T>} step @param {AbortSignal | undefined} signal @returns {Promise<T>}
 */
function untilAborted(step, signal) {
  if (signal === undefined) return step;
  return new Promise((resolve, reject) => {
    const stop = () => reject(abortReason(signal));
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
    step.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** @param {unknown} value @returns {value is AbortSignal} */
const isSignal = (value) => value !== null && typeof value === "object" && "aborted" in value && typeof (/** @type {any} */ (value).addEventListener) === "function";

/**
 * The 1.x client's calls that create, prompt and stop sessions, answered through OpenCode 2's session domain. Each
 * reason a prompt is not sent is logged once; each session oh-my-openagent creates or stops is logged.
 * @param {any} ctx the OpenCode 2 plugin context
 * @param {import("./transcript.js").Transcript} transcript
 * @param {(message: string) => void} log
 * @param {{ catchUpMs?: number }} [options] how long a synchronous answer waits for the transcript (`TRANSCRIPT_CATCH_UP_MS`)
 */
export function createSessionControl(ctx, transcript, log, { catchUpMs = TRANSCRIPT_CATCH_UP_MS } = {}) {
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
    return { agent: typeof agent === "string" ? agent : undefined, model, variant: v1Variant(session.model?.variant) };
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
   * oh-my-openagent's prompt to a session, as OpenCode 1.19.6 took it. Tool switches replace the session's permission
   * rules, the agent and model (with its variant) become the session's selection, and the system prompt joins the
   * session's requests until its next prompt; the text then goes as one prompt with the file parts as attachments (as
   * a synthetic message when every part is synthetic text, which OpenCode 1.x kept from the transcript too), and a
   * no-reply prompt is admitted without starting a turn. A prompt with parts of another kind, or none, is not sent: the
   * reason is logged once. Gives the 1.x answer when the prompt was not sent, else the item OpenCode admitted.
   * @param {any} input @param {"promptAsync" | "prompt"} call
   * @returns {Promise<{ answer: any } | { answer?: undefined, sessionID: string, noReply: boolean, item: any }>}
   */
  const send = async (input, call) => {
    const sessionID = input?.path?.id;
    const body = input?.body ?? {};
    const prompt = v2Prompt(Array.isArray(body.parts) ? body.parts : []);
    if (prompt === undefined) {
      noteOnce(`oh-my-openagent's ${call} not sent: it carries parts other than text and files, or none`);
      return { answer: { data: {} } };
    }
    const own = await selection(sessionID);
    if (own === undefined) return { answer: notFound(sessionID) };
    const noReply = body.noReply === true;
    try {
      if (body.tools !== undefined && Object.keys(body.tools).length > 0) await ctx.session.update({ sessionID, permissions: toolRules(body.tools) });
      if (typeof body.agent === "string" && (own.agent === undefined || agentKey(body.agent) !== agentKey(own.agent))) {
        const agents = /** @type {any[]} */ (dataOf(await ctx.agent.list()) ?? []);
        const agent = agents.find((item) => typeof item?.id === "string" && agentKey(item.id) === agentKey(body.agent));
        if (agent === undefined) return { answer: failed(`Agent not found: "${body.agent}"`) };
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
      const { text, files, synthetic } = prompt;
      const item = synthetic
        ? await ctx.session.synthetic({ sessionID, text, resume: !noReply })
        : await ctx.session.prompt({ sessionID, text, ...(files.length > 0 ? { files } : {}), ...(noReply ? { resume: false } : {}) });
      noteOnce(`oh-my-openagent's ${call} reaches OpenCode as ${synthetic ? "a synthetic message" : files.length > 0 ? "a prompt with attachments" : "a prompt"}${noReply ? " that starts no turn" : ""}`);
      return { sessionID, noReply, item: dataOf(item) };
    } catch (error) {
      log(`oh-my-openagent's ${call} to session ${sessionID} failed: ${reason(error)}`);
      return { answer: failed(reason(error)) };
    }
  };

  /**
   * `promptAsync`: oh-my-openagent's prompt (`send`), answered once OpenCode has admitted it, with the empty answer
   * oh-my-openagent reads nothing from.
   * @param {any} input
   */
  const promptAsync = async (input) => (await send(input, "promptAsync")).answer ?? { data: {} };

  /**
   * `prompt`: oh-my-openagent's synchronous prompt (`call_omo_agent` in the foreground, `look_at`, the prompt a stop
   * hook injects), sent as `promptAsync` sends it. OpenCode 1.x answered once the session's run ended, with the
   * reply, the last assistant message answering the prompt (`{ info, parts }`); the bridge waits for the run
   * (`session.wait`), then until the transcript, which the bridge's events build and which can trail OpenCode's
   * answer, holds the run's end, and answers with that reply, or with no data when none was recorded. Its callers
   * read the session's messages and status right after the answer. The signal oh-my-openagent passes (`look_at`'s
   * timeout) ends the wait as it ended the 1.x client's request: the call rejects with the signal's reason, and the
   * session's run goes on.
   * @param {any} input
   */
  const prompt = async (input) => {
    const signal = isSignal(input?.signal) ? input.signal : undefined;
    const target = input?.path?.id;
    try {
      if (signal?.aborted) throw abortReason(signal);
      const sent = await untilAborted(send(input, "prompt"), signal);
      if (sent.answer !== undefined) return sent.answer;
      const { sessionID, noReply, item } = sent;
      if (!noReply) {
        try {
          await untilAborted(Promise.resolve(ctx.session.wait({ sessionID })), signal);
        } catch (error) {
          if (signal?.aborted) throw error;
          log(`oh-my-openagent's prompt to session ${sessionID} failed while waiting for its run: ${reason(error)}`);
          return failed(reason(error));
        }
        if (typeof item?.id === "string" && !(await untilAborted(runRecorded(sessionID, item.id), signal))) {
          log(`oh-my-openagent's prompt to session ${sessionID}: the transcript had not recorded the end of its run within ${catchUpMs} ms`);
        }
      }
      const reply = transcript.messages(sessionID).findLast((message) => message.info.role === "assistant" && message.info.parentID === item?.id);
      log(`oh-my-openagent's prompt to session ${sessionID} answered after its run, ${reply === undefined ? "with no reply recorded" : `with reply ${reply.info.id}`}`);
      return { data: reply ?? {} };
    } catch (error) {
      if (signal?.aborted) log(`oh-my-openagent's prompt to session ${target} stopped waiting: its signal aborted (${reason(error)})`);
      throw error;
    }
  };

  /**
   * Whether the transcript holds the end of the run a prompt started: the prompt delivered, and the session idle since
   * (its idle follows the prompt's delivery in the bridge's events). Waits up to `catchUpMs` for the events to arrive.
   * @param {string} sessionID @param {string} itemID @returns {Promise<boolean>}
   */
  const runRecorded = async (sessionID, itemID) => {
    const deadline = Date.now() + catchUpMs;
    for (;;) {
      if (transcript.message(sessionID, itemID) !== undefined && transcript.statuses()[sessionID] === undefined) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  return {
    create,
    abort,
    promptAsync,
    prompt,
    /** The system prompt a session's last prompt asked for. @param {string} sessionID */
    system: (sessionID) => systems.get(sessionID),
    /** Drop what the control keeps for a session (its system prompt). @param {string} sessionID */
    forget: (sessionID) => {
      systems.delete(sessionID);
    },
  };
}

/** @typedef {ReturnType<typeof createSessionControl>} SessionControl */

/**
 * oh-my-openagent's event hook, after which the session control forgets a deleted session, as OpenCode 1.x dropped a
 * deleted session's messages.
 * @param {((input: { event: { type: string, properties: Record<string, any> } }) => unknown) | undefined} hook
 * @param {SessionControl} control
 */
export function forgetDeletedSessions(hook, control) {
  return async (/** @type {{ event: { type: string, properties: Record<string, any> } }} */ input) => {
    try {
      await hook?.(input);
    } finally {
      const id = input.event.type === "session.deleted" ? input.event.properties?.info?.id : undefined;
      if (typeof id === "string") control.forget(id);
    }
  };
}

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
