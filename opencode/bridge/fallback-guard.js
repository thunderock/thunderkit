// @ts-check
// The end of oh-my-openagent's runtime fallback on OpenCode 2. A model that refuses a request with an error OpenCode
// retries gets OpenCode 2's own retry of the same model (`session.retry.scheduled`, which the bridge's events give
// oh-my-openagent as OpenCode 1.x's `session.status` `retry`); oh-my-openagent's runtime fallback stops the session and
// prompts it again, naming the agent's next fallback model. Once its attempts are spent, or no model is left, it
// leaves OpenCode's retry running, which sends the last model again and again with backoff.
// The guard follows each session's turn: the models that refused it, and whether oh-my-openagent walks its chain (it
// prompted the session on a named model after a refusal, since the last prompt of anyone else, which starts a new
// turn). A refusal during a walk waits for oh-my-openagent's next prompt until just before OpenCode's retry is due;
// when none comes, or the retry's time is unknown, the guard stops the session and shows an error naming the models
// tried. OpenCode's retry of a refusal during a walk is due no sooner than `RETRY_FLOOR_MS` (OpenCode 2's `retry` hook;
// a provider's `retry-after-ms` or `retry-after` header can ask for one at once), so oh-my-openagent has time to prompt
// the next model and the guard to stop the session first when none comes. A prompt of oh-my-openagent's on a model
// that already refused in the turn is not sent: the guard ends the turn the same way, so no model is asked twice. The
// end of the session's run (its idle) ends the wait, and ends the turn when a model answered after its last refusal,
// so oh-my-openagent's next prompt on a named model (its todo continuation, a subagent's next task) starts a new one. A
// session whose agent has no fallback never walks and keeps OpenCode's retry of its one model.
// oh-my-openagent's runtime fallback walks only the agents it names (`omo-chains.js`); for a session of any other agent
// whose chain its configuration gives (`chainOf`), the guard walks that chain itself on the session's refusals: it
// stops the refused run and prompts the session again on the next model of the chain no refusal of the turn named,
// with the turn's last user message and the session's agent (`walk`), as oh-my-openagent's walk does, within the
// configuration's attempts; once none is left, the turn ends the same way.

/** How long before OpenCode's retry is due the guard stops a session whose walk got no next prompt. */
export const LEAD_MS = 250;

/** How long after a refusal during a walk OpenCode's retry is due at the soonest. */
export const RETRY_FLOOR_MS = 2_000;

/** @typedef {{ fallbacks: string[], attempts: number }} Chain a chain the bridge walks: the models after the agent's, and how many it may prompt */
/** @typedef {{ agent: string, fallbacks: string[], attempts: number, prompted: number, from?: string }} BridgeWalk */
/** @typedef {{ refused: string[], walking: boolean, answered?: boolean, timer?: ReturnType<typeof setTimeout>, bridge?: BridgeWalk }} Turn */

/** A chain entry's model without its variant: `provider/model` of `provider/model(variant)`. @param {string} model */
export const baseModel = (model) => model.replace(/\([^()]*\)\s*$/, "").trim();

/**
 * The guard: `sending` wraps oh-my-openagent's prompt calls, `prompt` takes each prompt OpenCode runs, `retry` each
 * retry OpenCode decides on, `event` each OpenCode 1.x event the bridge gives oh-my-openagent, and `events` wraps
 * oh-my-openagent's `event` hook so the guard sees each event first.
 * @param {{
 *   interrupt: (sessionID: string) => Promise<unknown>,
 *   show: (message: string) => Promise<unknown>,
 *   log: (message: string) => void,
 *   leadMs?: number,
 *   floorMs?: number,
 *   chainOf?: (agent: string, session: { child: boolean }) => Chain | undefined,
 *   walk?: (sessionID: string, step: { agent: string, model: string }) => Promise<unknown>,
 * }} options `interrupt` stops a session's run, `show` shows the error to the user; `chainOf` gives the chain the
 * bridge walks for an agent oh-my-openagent's runtime fallback does not name, `walk` stops a session's run and prompts
 * it again on a model
 */
export function createFallbackGuard({ interrupt, show, log, leadMs = LEAD_MS, floorMs = RETRY_FLOOR_MS, chainOf, walk }) {
  /** @type {Map<string, Turn>} each session's turn */
  const turns = new Map();
  /** @type {Map<string, string>} the model of each session's latest step, "provider/model" */
  const models = new Map();
  /** @type {Map<string, string>} the agent of each session's latest step */
  const agents = new Map();
  /** @type {Set<string>} sessions whose next prompt is oh-my-openagent's fallback prompt */
  const expected = new Set();
  /** @type {Set<string>} sessions running a compaction */
  const compacting = new Set();
  /** @type {Set<string>} delegated sessions: those with a parent session */
  const children = new Set();
  /** @param {Turn | undefined} turn */
  const disarm = (turn) => {
    if (turn?.timer === undefined) return;
    clearTimeout(turn.timer);
    turn.timer = undefined;
  };
  /** @param {string} sessionID @param {Turn} turn @param {string} why */
  const stop = async (sessionID, turn, why) => {
    disarm(turn);
    turns.delete(sessionID);
    expected.delete(sessionID);
    const message = `oh-my-openagent's runtime fallback is spent: tried ${turn.refused.join(", ")}; none answered`;
    log(`session ${sessionID}: ${message} (${why}); the turn ends`);
    try {
      await interrupt(sessionID);
    } catch (error) {
      log(`session ${sessionID} could not be stopped after its fallback chain: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      await show(message);
    } catch (error) {
      log(`the error naming session ${sessionID}'s fallback chain was not shown: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  /**
   * oh-my-openagent prompts a session on a named model. After a refusal in the session's turn that is its runtime
   * fallback walking the chain; on a model that already refused in the turn it is not sent (false).
   * @param {string} sessionID @param {string} model "provider/model"
   * @returns {boolean} whether the prompt goes
   */
  const fallback = (sessionID, model) => {
    const turn = turns.get(sessionID);
    if (turn === undefined || turn.refused.length === 0) return true;
    disarm(turn);
    if (turn.refused.includes(model)) {
      void stop(sessionID, turn, `oh-my-openagent prompted ${model} again`);
      return false;
    }
    turn.walking = true;
    expected.add(sessionID);
    return true;
  };
  /**
   * A prompt OpenCode runs: oh-my-openagent's fallback prompt continues the turn, any other starts a new one.
   * @param {string} sessionID
   */
  const prompt = (sessionID) => {
    if (expected.delete(sessionID)) return;
    disarm(turns.get(sessionID));
    turns.delete(sessionID);
  };
  /**
   * The bridge's walk after a refusal: the next model of the chain no refusal of the turn named, while attempts are
   * left; else the turn ends. Each refusal is acted on once.
   * @param {string} sessionID @param {Turn} turn
   */
  const step = async (sessionID, turn) => {
    const bridge = /** @type {BridgeWalk} */ (turn.bridge);
    const from = turn.refused.at(-1);
    if (bridge.from === from) return;
    bridge.from = from;
    const next = bridge.fallbacks.find((model) => !turn.refused.includes(baseModel(model)));
    if (next === undefined || bridge.prompted >= bridge.attempts) {
      await stop(sessionID, turn, next === undefined ? "no model of the chain is left" : `its ${bridge.attempts} attempts are spent`);
      return;
    }
    bridge.prompted += 1;
    turn.walking = true;
    // The step's prompt continues the turn.
    expected.add(sessionID);
    log(`session ${sessionID}: ${from} refused; ${bridge.agent}'s chain goes on with ${next} (oh-my-openagent's runtime fallback does not name ${bridge.agent})`);
    try {
      await /** @type {NonNullable<typeof walk>} */ (walk)(sessionID, { agent: bridge.agent, model: next });
    } catch (error) {
      log(`session ${sessionID} could not be prompted on ${next}: ${error instanceof Error ? error.message : String(error)}`);
      await stop(sessionID, turn, `the prompt on ${next} failed`);
    }
  };
  /**
   * OpenCode deciding on its own retry of a session's refused request (OpenCode 2's `retry` hook). During a walk a
   * retry due sooner than `floorMs` is put off to `floorMs`; any other decision stays OpenCode's.
   * @param {{ sessionID?: unknown, decision?: { retry: boolean, delay?: number } }} retry
   */
  const retry = (retry) => {
    const decision = retry?.decision;
    if (typeof retry?.sessionID !== "string" || decision?.retry !== true || turns.get(retry.sessionID)?.walking !== true) return;
    if (typeof decision.delay === "number" && decision.delay >= floorMs) return;
    retry.decision = { ...decision, delay: floorMs };
  };
  /**
   * An OpenCode 1.x event on its way to oh-my-openagent.
   * @param {{ type: string, properties?: Record<string, any> }} event
   */
  const event = (event) => {
    const properties = event.properties ?? {};
    if (event.type === "message.updated") {
      const info = properties.info;
      if (info?.role === "assistant" && typeof info.sessionID === "string" && typeof info.providerID === "string" && typeof info.modelID === "string") {
        models.set(info.sessionID, `${info.providerID}/${info.modelID}`);
        const agent = typeof info.agent === "string" ? info.agent : info.mode;
        if (typeof agent === "string") agents.set(info.sessionID, agent);
        // A step that completed without an error: its model answered the turn.
        const turn = turns.get(info.sessionID);
        if (turn !== undefined && info.time?.completed !== undefined && info.error === undefined) turn.answered = true;
      }
      return;
    }
    const sessionID = properties.sessionID ?? properties.info?.id;
    if (typeof sessionID !== "string") return;
    if (event.type === "session.created" || event.type === "session.updated") {
      if (typeof properties.info?.parentID === "string" && properties.info.parentID !== "") children.add(sessionID);
      return;
    }
    // A compaction's own request runs on the session's model; a refusal of it keeps OpenCode's own retry.
    if (event.type === "session.compaction.started") {
      compacting.add(sessionID);
      return;
    }
    if (event.type === "session.compacted" || event.type === "session.compaction.failed") {
      compacting.delete(sessionID);
      return;
    }
    if (event.type === "session.idle") {
      compacting.delete(sessionID);
      const turn = turns.get(sessionID);
      disarm(turn);
      if (turn?.answered === true) turns.delete(sessionID);
      return;
    }
    if (event.type === "session.deleted") {
      disarm(turns.get(sessionID));
      turns.delete(sessionID);
      models.delete(sessionID);
      agents.delete(sessionID);
      expected.delete(sessionID);
      compacting.delete(sessionID);
      children.delete(sessionID);
      return;
    }
    if (event.type !== "session.status" || properties.status?.type !== "retry") return;
    if (compacting.has(sessionID)) return;
    let turn = turns.get(sessionID);
    if (turn === undefined) {
      turn = { refused: [], walking: false };
      turns.set(sessionID, turn);
    }
    turn.answered = false;
    const model = models.get(sessionID) ?? "an unknown model";
    if (turn.refused.at(-1) !== model) turn.refused.push(model);
    // The first refusal of a turn whose agent oh-my-openagent's runtime fallback does not name: the bridge walks the
    // chain its configuration gives the agent.
    if (turn.bridge === undefined && !turn.walking && chainOf !== undefined && walk !== undefined) {
      const agent = agents.get(sessionID);
      const chain = agent === undefined ? undefined : chainOf(agent, { child: children.has(sessionID) });
      if (agent !== undefined && chain !== undefined) turn.bridge = { agent, fallbacks: chain.fallbacks, attempts: chain.attempts, prompted: 0 };
    }
    if (turn.bridge !== undefined) {
      void step(sessionID, turn);
      return;
    }
    if (!turn.walking) return;
    const next = properties.status.next;
    if (typeof next !== "number") {
      void stop(sessionID, turn, "OpenCode's retry has no time");
      return;
    }
    disarm(turn);
    const waiting = turn;
    waiting.timer = setTimeout(() => void stop(sessionID, waiting, "no fallback model followed the refusal"), Math.max(0, next - Date.now() - leadMs));
  };
  return {
    prompt,
    retry,
    event,
    fallback,
    /**
     * oh-my-openagent's `event` hook, with the guard seeing each event first.
     * @param {((input: { event: any }) => unknown) | undefined} hook
     * @returns {(input: { event: any }) => unknown}
     */
    events: (hook) => (input) => {
      event(input.event);
      return hook?.(input);
    },
    /**
     * One of oh-my-openagent's 1.x prompt calls (`promptAsync`, `prompt`), with the guard told first of a prompt on a
     * named model; a prompt the guard stops is answered as sent, with no data.
     * @template {(input: any) => Promise<any>} Call
     * @param {Call} call
     * @returns {(input: any) => Promise<any>}
     */
    sending: (call) => async (input) => {
      const sessionID = input?.path?.id;
      const model = input?.body?.model;
      if (typeof sessionID === "string" && typeof model?.providerID === "string" && typeof model?.modelID === "string") {
        if (!fallback(sessionID, `${model.providerID}/${model.modelID}`)) return { data: {} };
      }
      return call(input);
    },
    /** Ends every session's wait and forgets every turn: the bridge is shutting down. */
    dispose: () => {
      for (const turn of turns.values()) disarm(turn);
      turns.clear();
      models.clear();
      agents.clear();
      expected.clear();
      compacting.clear();
      children.clear();
    },
  };
}

/** @typedef {ReturnType<typeof createFallbackGuard>} FallbackGuard */
