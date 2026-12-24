// @ts-check
// Compaction for oh-my-openagent on OpenCode 2. OpenCode 1.x let plugins add context to a compaction's summary request
// (`experimental.session.compacting`), compacted a session when a plugin asked (`session.summarize`), and after a
// compaction asked for automatically it continued the session with a synthetic message, unless a plugin's
// `experimental.compaction.autocontinue` hook turned that off. OpenCode 2 has a compaction hook and `session.compact`;
// it continues its own automatic compactions inside the step that needed them, and a compaction it is asked for ends
// with the session idle. So the bridge adds oh-my-openagent's context to OpenCode's compaction requests, runs its
// `summarize` as `session.compact`, and continues a session after a compaction oh-my-openagent asked for automatically,
// as OpenCode 1.x did.

/** OpenCode 1.19.6's continuation after an automatic compaction, sent as a synthetic user message. */
export const CONTINUE_TEXT = "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.";

/** @typedef {{ type: string, properties: Record<string, any> }} V1Event */
/** @typedef {(input: { event: V1Event }) => unknown} EventHook */

/** @param {unknown} error */
const reason = (error) => (error instanceof Error ? error.message : String(error));
/** @param {unknown} response a client response, or its data */
const dataOf = (response) => /** @type {any} */ (response !== null && typeof response === "object" && "data" in response ? /** @type {any} */ (response).data : response);
/** @param {string} message */
const failed = (message) => ({ data: undefined, error: { name: "UnknownError", data: { message } } });

/** The session a 1.x event is about. @param {V1Event} event @returns {string | undefined} */
const sessionOf = ({ type, properties = {} }) => {
  const id = properties.sessionID ?? properties.part?.sessionID ?? properties.info?.sessionID ?? (type.startsWith("session.") ? properties.info?.id : undefined);
  return typeof id === "string" ? id : undefined;
};

/**
 * Register oh-my-openagent's `experimental.session.compacting` hook on OpenCode's compaction requests. OpenCode 1.x
 * joined the context strings the hook adds to its summary prompt with blank lines; here they go, joined the same way,
 * into one user message at the end of the request, after the conversation, which OpenCode then follows with its own
 * summary instruction and template. OpenCode 2 has no way to replace that instruction, so a `prompt` the hook sets is
 * not used, and the bridge says so once.
 * @param {{ session: { hook: (name: "compaction", handler: (request: any) => unknown) => Promise<unknown> } }} ctx
 * @param {((input: { sessionID: string }, output: { context: string[], prompt?: string }) => unknown) | undefined} hook
 * @param {(message: string) => void} log
 */
export async function registerCompacting(ctx, hook, log) {
  if (hook === undefined) return;
  let promptNoted = false;
  await ctx.session.hook("compaction", async (request) => {
    /** @type {{ context: string[], prompt?: string }} */
    const output = { context: [], prompt: undefined };
    await hook({ sessionID: request.sessionID }, output);
    const context = output.context.filter((text) => typeof text === "string" && text.trim() !== "");
    if (context.length > 0) {
      request.messages.push({ role: "user", content: [{ type: "text", text: context.join("\n\n") }] });
      log(`oh-my-openagent's context joined the compaction request of session ${request.sessionID}`);
    }
    if (typeof output.prompt === "string" && !promptNoted) {
      promptNoted = true;
      log("oh-my-openagent's compaction prompt not used: OpenCode 2 asks for its own summary after the context");
    }
  });
  log("oh-my-openagent's experimental.session.compacting adds its context to OpenCode's compaction requests");
}

/**
 * The compactions oh-my-openagent asks for. `summarize` serves its OpenCode 1.x client call; `events` wraps its event
 * hook so that after a compaction it asked for automatically, its `experimental.compaction.autocontinue` hook (given
 * with `use`) decides whether the session continues, and the continuation is sent, before the hook hears
 * `session.compacted`, as OpenCode 1.x published that event after the continuation.
 * @param {any} ctx the OpenCode 2 plugin context
 * @param {import("./transcript.js").Transcript} transcript
 * @param {(message: string) => void} log
 */
export function createCompaction(ctx, transcript, log) {
  /** @type {Map<string, string>} sessions whose next compaction oh-my-openagent asked for automatically, with its id */
  const automatic = new Map();
  /** @type {((input: any, output: { enabled: boolean }) => unknown) | undefined} */
  let autocontinue;
  /** @type {Set<string>} */
  const notes = new Set();
  /** @param {string} note */
  const noteOnce = (note) => {
    if (notes.has(note)) return;
    notes.add(note);
    log(note);
  };

  /**
   * `session.summarize`: OpenCode's compaction of the session (`session.compact`), answered once the session's run has
   * ended, with OpenCode 1.x's `true`. OpenCode compacts with the session's own model, which is the model
   * oh-my-openagent names unless its configuration gives an agent a compaction model of its own; that request is noted
   * once. With `auto`, the session continues after the compaction (`events`).
   * @param {any} input
   */
  const summarize = async (input) => {
    const sessionID = input?.path?.id;
    const body = input?.body ?? {};
    const last = transcript.messages(sessionID).findLast((message) => message.info.role === "assistant")?.info;
    if (typeof body.modelID === "string" && last !== undefined && (body.providerID !== last.providerID || body.modelID !== last.modelID)) {
      noteOnce(`oh-my-openagent's summarize asked for ${body.providerID}/${body.modelID}; OpenCode compacts with the session's own model`);
    }
    if (body.auto === true) automatic.set(sessionID, "");
    let item;
    try {
      item = dataOf(await ctx.session.compact({ sessionID }));
    } catch (error) {
      automatic.delete(sessionID);
      log(`oh-my-openagent's summarize of session ${sessionID} failed: ${reason(error)}`);
      return failed(reason(error));
    }
    if (automatic.has(sessionID)) automatic.set(sessionID, typeof item?.id === "string" ? item.id : "");
    log(`oh-my-openagent's summarize of session ${sessionID} runs as OpenCode's compaction ${item?.id}${body.auto === true ? "; the session continues after it" : ""}`);
    try {
      await ctx.session.wait({ sessionID });
    } catch (error) {
      log(`oh-my-openagent's summarize of session ${sessionID} failed while waiting for the compaction: ${reason(error)}`);
      return failed(reason(error));
    }
    return { data: true };
  };

  /**
   * After a compaction oh-my-openagent asked for automatically: its autocontinue hook gets OpenCode 1.x's input (its
   * `message` a user message naming the session's agent and model with the variant inside, as 1.19.6 gave it) and
   * `{ enabled: true }`; unless it turns that off, OpenCode 1.19.6's continuation goes to the session as a synthetic
   * message (marked `compaction_continue`, as 1.x marked it), which starts the session's next run. Gives the
   * continuation OpenCode admitted, or undefined when none was sent.
   * @param {string} sessionID @param {string} compactionID
   * @returns {Promise<{ id?: string } | undefined>}
   */
  const continueAfter = async (sessionID, compactionID) => {
    const messages = transcript.messages(sessionID);
    const agent = messages.findLast((message) => typeof message.info.agent === "string")?.info.agent;
    const assistant = messages.findLast((message) => message.info.role === "assistant")?.info;
    const model = assistant === undefined ? undefined : { providerID: String(assistant.providerID), modelID: String(assistant.modelID), ...(typeof assistant.variant === "string" ? { variant: assistant.variant } : {}) };
    const input = {
      sessionID,
      agent,
      ...(model === undefined ? {} : { model: { id: model.modelID, providerID: model.providerID }, provider: { source: "config", info: { id: model.providerID }, options: {} } }),
      message: { id: compactionID, sessionID, role: "user", ...(agent === undefined ? {} : { agent }), ...(model === undefined ? {} : { model }) },
      overflow: false,
    };
    const output = { enabled: true };
    try {
      await autocontinue?.(input, output);
    } catch (error) {
      log(`oh-my-openagent's experimental.compaction.autocontinue failed for session ${sessionID}, which stays stopped: ${reason(error)}`);
      return;
    }
    if (output.enabled === false) {
      log(`session ${sessionID} stays stopped after the compaction oh-my-openagent asked for: its autocontinue hook turned the continuation off`);
      return;
    }
    try {
      const item = dataOf(await ctx.session.synthetic({ sessionID, text: CONTINUE_TEXT, metadata: { compaction_continue: true }, resume: true }));
      log(`session ${sessionID} continues after the compaction oh-my-openagent asked for`);
      return item !== null && typeof item === "object" ? item : {};
    } catch (error) {
      log(`session ${sessionID} could not continue after the compaction oh-my-openagent asked for: ${reason(error)}`);
      return undefined;
    }
  };

  /**
   * oh-my-openagent's event hook, which hears `session.compacted` for a compaction it asked for automatically only
   * after the session's continuation was decided (and sent); the session's later events wait behind it, so the hook
   * hears every session's events in OpenCode's order. A failed compaction gives no continuation. Other events reach the
   * hook at once, without waiting for it, as before. OpenCode 1.x compacted and continued a session within one run, so
   * when the session continues the hook does not hear the compaction's own run end as an idle (`session.status` idle,
   * then `session.idle`), which OpenCode 2 reports before the continuation's run starts; once the continuation's
   * message is delivered, which can also happen before that run ends, every later idle reaches the hook.
   * @param {EventHook | undefined} hook
   * @returns {EventHook}
   */
  const events = (hook) => {
    /** @type {Map<string, Promise<void>>} each held session's queue of events not yet given to the hook */
    const held = new Map();
    /** @type {Map<string, { message: string | undefined, status: boolean, idle: boolean }>} continuing sessions, the continuation's message and which idle events of the compaction's run are still to come */
    const continuing = new Map();
    /** Whether the hook does not hear an event: the compaction run's idle of a session that continues. @param {V1Event} event */
    const withheld = (event) => {
      const sessionID = sessionOf(event);
      const entry = sessionID === undefined ? undefined : continuing.get(sessionID);
      if (sessionID === undefined || entry === undefined) return false;
      const { type, properties } = event;
      if (type === "message.updated" && properties.info?.role === "user" && properties.info?.id === entry.message) {
        continuing.delete(sessionID);
        return false;
      }
      const which = type === "session.status" && properties.status?.type === "idle" ? "status" : type === "session.idle" ? "idle" : undefined;
      if (which === undefined || !entry[which]) return false;
      entry[which] = false;
      if (!entry.status && !entry.idle) continuing.delete(sessionID);
      if (which === "idle") log(`session ${sessionID}'s compaction run ended without an idle for oh-my-openagent: the session continues, as OpenCode 1.x continued it within the same run`);
      return true;
    };
    /** @param {V1Event} event */
    const forward = (event) => {
      if (withheld(event)) return;
      try {
        Promise.resolve(hook?.({ event })).catch((error) => log(`oh-my-openagent's event hook failed on ${event.type}: ${reason(error)}`));
      } catch (error) {
        log(`oh-my-openagent's event hook failed on ${event.type}: ${reason(error)}`);
      }
    };
    /** @param {string} sessionID @param {string} compactionID */
    const decide = async (sessionID, compactionID) => {
      const item = await continueAfter(sessionID, compactionID);
      if (item !== undefined) continuing.set(sessionID, { message: typeof item.id === "string" ? item.id : undefined, status: true, idle: true });
    };
    /** @param {string} sessionID @param {Promise<void>} queue */
    const hold = (sessionID, queue) => {
      const settled = queue.catch((error) => log(`session ${sessionID}'s events to oh-my-openagent: ${reason(error)}`));
      held.set(sessionID, settled);
      void settled.then(() => {
        if (held.get(sessionID) === settled) held.delete(sessionID);
      });
    };
    return ({ event }) => {
      const sessionID = sessionOf(event);
      const queue = sessionID === undefined ? undefined : held.get(sessionID);
      if (sessionID !== undefined && event.type === "session.compaction.failed") automatic.delete(sessionID);
      if (sessionID !== undefined && event.type === "session.compacted" && automatic.has(sessionID)) {
        const compactionID = automatic.get(sessionID) ?? "";
        automatic.delete(sessionID);
        hold(sessionID, (queue ?? Promise.resolve()).then(() => decide(sessionID, compactionID)).then(() => forward(event)));
        return;
      }
      if (sessionID !== undefined && queue !== undefined) {
        hold(sessionID, queue.then(() => forward(event)));
        return;
      }
      forward(event);
    };
  };

  return {
    summarize,
    events,
    /**
     * Take oh-my-openagent's compaction hooks: its autocontinue hook decides continuations, and its compacting hook
     * joins OpenCode's compaction requests (`registerCompacting`).
     * @param {Record<string, any>} hooks
     */
    async use(hooks) {
      autocontinue = hooks["experimental.compaction.autocontinue"];
      await registerCompacting(ctx, hooks["experimental.session.compacting"], log);
      if (autocontinue !== undefined) log("oh-my-openagent's experimental.compaction.autocontinue decides whether a session continues after a compaction it asked for; OpenCode 2 continues its own automatic compactions itself");
    },
  };
}

/** @typedef {ReturnType<typeof createCompaction>} Compaction */
