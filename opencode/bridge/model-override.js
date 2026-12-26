// @ts-check
// The model and variant oh-my-openagent's `chat.message` hooks ask for (think-mode's `high` variant, ultrawork's model
// override) serve one prompt. OpenCode 1.x recorded them on that prompt's user message, so the next prompt was back on
// the session's own selection. OpenCode 2 resolves each request's model through the `experimental.model.resolve` hook
// and carries a resolved model forward to the next prompt of a session without a selection of its own, so the bridge
// sets the asked-for model on the prompt's requests and then puts the session's own selection back. That hook can only
// switch to a model of the same provider; a request for another provider's model is reported and not served.
import { v1Variant } from "./names.js";

/** @typedef {import("./messages.js").ModelRef} ModelRef */
/** @typedef {{ sessionID: string, agent: string, kind: string, model: ModelRef }} Resolve */
/** @typedef {{ model?: ModelRef, variant?: string }} Override */

/**
 * Whether two references name one model run: OpenCode 2 runs a model without a variant as its `default` one.
 * @param {ModelRef | undefined} a @param {ModelRef | undefined} b
 */
export const sameModel = (a, b) => a !== undefined && b !== undefined && a.providerID === b.providerID && a.id === b.id && v1Variant(a.variant) === v1Variant(b.variant);

/** @param {ModelRef} model */
const named = (model) => `${model.providerID}/${model.id}${model.variant === undefined ? "" : ` (${model.variant})`}`;

/**
 * The model a prompt's hooks asked for, compared with the model and variant the prompt went to them with; undefined
 * when they asked for nothing else.
 * @param {ModelRef | undefined} given @param {{ model?: unknown, variant?: unknown }} message the 1.x user message after the hooks
 * @returns {Override | undefined}
 */
export function askedFor(given, message) {
  const model = /** @type {{ providerID?: unknown, modelID?: unknown } | undefined} */ (message.model);
  const providerID = typeof model?.providerID === "string" ? model.providerID : undefined;
  const modelID = typeof model?.modelID === "string" ? model.modelID : undefined;
  const variant = typeof message.variant === "string" ? message.variant : undefined;
  const otherModel = providerID !== undefined && modelID !== undefined && (providerID !== given?.providerID || modelID !== given?.id);
  if (!otherModel && variant === given?.variant) return undefined;
  return { ...(otherModel ? { model: { providerID: /** @type {string} */ (providerID), id: /** @type {string} */ (modelID) } } : {}), ...(variant === undefined ? {} : { variant }) };
}

/**
 * Per-session model state: the session's own selection as OpenCode last resolved it, the override the current prompt
 * asked for, and the model the bridge last set in place of the session's own.
 * @param {(message: string) => void} log
 */
export function createModelOverrides(log) {
  /** @type {Map<string, { own?: ModelRef, explicit?: ModelRef, asked?: Override, set?: ModelRef, replaced?: ModelRef, reported?: string }>} */
  const sessions = new Map();
  /** @param {string} sessionID */
  const state = (sessionID) => {
    let found = sessions.get(sessionID);
    if (found === undefined) sessions.set(sessionID, (found = {}));
    return found;
  };
  return {
    /**
     * The session's model as OpenCode last resolved it for one of its prompts, without the bridge's override.
     * @param {string} sessionID
     */
    selection: (sessionID) => sessions.get(sessionID)?.own,
    /**
     * A new prompt: what its hooks asked for, and the session's explicit selection, if it has one.
     * @param {string} sessionID @param {Override | undefined} asked @param {ModelRef | undefined} explicit
     */
    prompt(sessionID, asked, explicit) {
      const session = state(sessionID);
      session.asked = asked;
      session.explicit = explicit;
    },
    /**
     * OpenCode resolving a request's model (`experimental.model.resolve`). The current prompt's override serves its
     * agent's requests; once a prompt asks for nothing, the first request that would still use the bridge's last
     * override goes back to the model it replaced, unless the session itself selected that model since.
     * @param {Resolve} request
     */
    resolve(request) {
      if (request.kind === "title") return;
      const session = state(request.sessionID);
      const asked = session.asked;
      if (request.kind === "primary" && asked !== undefined) {
        const target = { ...(asked.model ?? { providerID: request.model.providerID, id: request.model.id }), ...(asked.variant === undefined ? {} : { variant: asked.variant }) };
        if (target.providerID !== request.model.providerID) {
          const report = `${request.sessionID}:${named(target)}`;
          if (session.reported !== report) {
            session.reported = report;
            log(`oh-my-openagent asked for ${named(target)} in session ${request.sessionID}, which OpenCode 2 cannot switch to from ${named(request.model)}: the request stays on ${named(request.model)}`);
          }
          return;
        }
        if (session.set === undefined) session.replaced = request.model;
        session.set = target;
        request.model = target;
        return;
      }
      if (session.set !== undefined && sameModel(request.model, session.set) && !sameModel(session.explicit, request.model)) request.model = /** @type {ModelRef} */ (session.replaced);
      if (request.kind !== "primary") return;
      session.set = undefined;
      session.replaced = undefined;
      session.own = request.model;
    },
  };
}
