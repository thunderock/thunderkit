// @ts-check
// OpenCode 2's events as the OpenCode 1.x events oh-my-openagent's `event` hook reads. OpenCode 1.x published a
// session's lifetime (`session.created`, `session.updated`, `session.deleted`, each with the session's permission
// rules), its messages and parts (`message.updated`, `message.part.updated`, `message.part.delta`) and its state
// (`session.status`, `session.idle`, `session.error`); OpenCode 2 publishes inbox, step, text, reasoning, tool and
// execution events instead, and a session's new rules as `session.permissions`. The translation keeps what
// a 1.x event needs from earlier ones (a prompt's text while it waits in the inbox, each session's agent, model with its
// variant and last prompt, each tool call's name and input). Every 1.x event is recorded in the transcript before
// oh-my-openagent sees it, as OpenCode 1.x stored what it published, and events reach the hook in the order
// OpenCode 2 published them, without waiting for the hook, as OpenCode 1.x delivered them.
import { setTimeout as delay } from "node:timers/promises";
import { v1Args, v1Tool, v1Variant } from "./names.js";
import { withPermission } from "./subagents.js";

/** @typedef {import("./transcript.js").V1Event} V1Event */
/** @typedef {{ id?: string, type: string, created?: number, data: Record<string, any> }} V2Event */
/** @typedef {{ directory: string, worktree: string }} Location */

const ZERO_TOKENS = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
/** The error OpenCode 1.x reported for a stopped session. */
const ABORTED = { name: "MessageAbortedError", data: { message: "The operation was aborted." } };
/** The wait before subscribing to OpenCode's events again after a first failure, and the most it grows to. */
const RESUBSCRIBE_FIRST_MS = 100;
const RESUBSCRIBE_MAX_MS = 5_000;

/** @param {unknown} error */
const reason = (error) => (error instanceof Error ? error.message : String(error));

/**
 * An OpenCode 2 error in OpenCode 1.x's named form.
 * @param {{ type?: string, message?: string, status?: number, response?: { body: string }, retryAfterMs?: number } | undefined} error
 */
export function v1Error(error) {
  const message = error?.message ?? "Unknown error";
  const type = String(error?.type ?? "unknown").toLowerCase();
  if (/abort|interrupt/.test(type)) return { name: ABORTED.name, data: { message } };
  if (/auth/.test(type)) return { name: "ProviderAuthError", data: { providerID: "", message } };
  if (/length/.test(type)) return { name: "MessageOutputLengthError", data: { message } };
  if (typeof error?.status === "number" || /api|http|provider|rate/.test(type)) {
    return { name: "APIError", data: { message, ...(error?.status === undefined ? {} : { statusCode: error.status }), isRetryable: error?.retryAfterMs !== undefined, ...(error?.response === undefined ? {} : { responseBody: error.response.body }) } };
  }
  return { name: "UnknownError", data: { message } };
}

/** @param {readonly any[] | undefined} content tool result content @returns {string} */
const textOf = (content) => (content ?? []).filter((item) => item?.type === "text").map((item) => item.text).join("\n");

/**
 * An OpenCode 2 model reference as OpenCode 1.19.6's messages named a model: provider and model, and the variant when
 * the session runs one.
 * @param {{ providerID: string, id: string, variant?: string }} model
 */
const v1Model = (model) => ({ providerID: model.providerID, modelID: model.id, ...(v1Variant(model.variant) === undefined ? {} : { variant: v1Variant(model.variant) }) });

/**
 * A part id in OpenCode 1.x's form, the same for every event about that part.
 * @param {string} messageID @param {string} kind @param {string | number} [key]
 */
const partID = (messageID, kind, key = 0) => `prt_${messageID.replace(/^msg_/, "")}_${kind}_${key}`;

/**
 * A translator from OpenCode 2 events to the OpenCode 1.x events they stand for. Events that change nothing
 * oh-my-openagent reads give none.
 * @param {Location} location the directory and worktree the server runs in
 */
export function createTranslator(location) {
  /** @type {Map<string, any>} what each session's 1.x events need: info, agent, model, last prompt, inbox, steps, parts, calls */
  const sessions = new Map();
  /** @param {string} sessionID */
  const state = (sessionID) => {
    let found = sessions.get(sessionID);
    if (found === undefined) {
      found = { info: undefined, agent: undefined, model: undefined, lastUser: "", inbox: new Map(), steps: new Map(), parts: new Map(), calls: new Map() };
      sessions.set(sessionID, found);
    }
    return found;
  };
  /** @param {Record<string, any>} part @returns {V1Event} */
  const partUpdated = (part) => ({ type: "message.part.updated", properties: { part: structuredClone(part) } });
  /** @param {string} sessionID @returns {V1Event[]} */
  const idle = (sessionID) => [{ type: "session.status", properties: { sessionID, status: { type: "idle" } } }, { type: "session.idle", properties: { sessionID } }];

  /**
   * @param {V2Event} event
   * @returns {V1Event[]}
   */
  return function translate(event) {
    const data = event.data ?? {};
    const sessionID = data.sessionID;
    if (typeof sessionID !== "string") return [];
    const created = event.created ?? Date.now();
    const session = state(sessionID);
    const message = typeof data.assistantMessageID === "string" ? data.assistantMessageID : "";
    /** @param {string} kind @param {number} ordinal @param {Record<string, unknown>} fields */
    const contentPart = (kind, ordinal, fields) => {
      const key = partID(message, kind, ordinal);
      const part = { ...(session.parts.get(key) ?? { id: key, sessionID, messageID: message, type: kind, text: "", time: { start: created } }), ...fields };
      session.parts.set(key, part);
      return part;
    };
    /** @param {string} callID @param {Record<string, unknown>} next */
    const toolPart = (callID, next) => {
      const call = session.calls.get(callID) ?? { name: "unknown", input: {}, start: created, messageID: message };
      session.calls.set(callID, call);
      const tool = v1Tool(call.name);
      return { id: partID(call.messageID, "tool", callID), sessionID, messageID: call.messageID, type: "tool", callID, tool, state: next };
    };
    switch (event.type) {
      case "session.created": {
        session.agent = data.agent;
        if (data.model !== undefined) session.model = v1Model(data.model);
        session.info = withPermission({
          id: sessionID,
          slug: data.slug,
          projectID: data.projectID,
          directory: data.location?.directory ?? location.directory,
          ...(typeof data.parentID === "string" ? { parentID: data.parentID } : {}),
          title: data.title ?? "",
          version: data.version,
          time: { created, updated: created },
        }, data.permissions);
        return [{ type: "session.created", properties: { info: structuredClone(session.info) } }];
      }
      case "session.renamed": {
        if (session.info === undefined) return [];
        session.info = { ...session.info, title: data.title, time: { ...session.info.time, updated: created } };
        return [{ type: "session.updated", properties: { info: structuredClone(session.info) } }];
      }
      case "session.permissions": {
        if (session.info === undefined) return [];
        session.info = withPermission({ ...session.info, time: { ...session.info.time, updated: created } }, data.permissions);
        return [{ type: "session.updated", properties: { info: structuredClone(session.info) } }];
      }
      case "session.agent.selected":
        session.agent = data.agent;
        return [];
      case "session.model.selected":
        session.model = v1Model(data.model);
        return [];
      case "session.deleted": {
        const info = session.info ?? { id: sessionID };
        sessions.delete(sessionID);
        return [{ type: "session.deleted", properties: { info: structuredClone(info) } }];
      }
      case "session.inbox.enqueued":
        session.inbox.set(data.inboxID, { item: data.item, created });
        return [];
      case "session.inbox.cancelled":
        session.inbox.delete(data.inboxID);
        return [];
      case "session.inbox.delivered": {
        const queued = session.inbox.get(data.inboxID);
        session.inbox.delete(data.inboxID);
        const item = queued?.item;
        if (item === undefined || (item.type !== "user" && item.type !== "synthetic") || typeof item.payload?.text !== "string") return [];
        session.lastUser = data.inboxID;
        const info = {
          id: data.inboxID,
          sessionID,
          role: "user",
          time: { created: queued.created },
          ...(session.agent === undefined ? {} : { agent: session.agent }),
          ...(session.model === undefined ? {} : { model: { ...session.model } }),
        };
        const part = { id: partID(data.inboxID, "text"), sessionID, messageID: data.inboxID, type: "text", text: item.payload.text, ...(item.type === "synthetic" ? { synthetic: true } : {}) };
        return [{ type: "message.updated", properties: { info } }, partUpdated(part)];
      }
      case "session.execution.started":
        return [{ type: "session.status", properties: { sessionID, status: { type: "busy" } } }];
      case "session.retry.scheduled":
        return [{ type: "session.status", properties: { sessionID, status: { type: "retry", attempt: data.attempt, message: data.error?.message ?? "", next: data.at } } }];
      case "session.step.started": {
        session.agent = data.agent;
        session.model = v1Model(data.model);
        const info = {
          id: message,
          sessionID,
          role: "assistant",
          time: { created: data.started ?? created },
          parentID: session.lastUser,
          modelID: data.model.id,
          providerID: data.model.providerID,
          ...(v1Variant(data.model.variant) === undefined ? {} : { variant: v1Variant(data.model.variant) }),
          mode: data.agent,
          agent: data.agent,
          path: { cwd: location.directory, root: location.worktree },
          cost: 0,
          tokens: structuredClone(ZERO_TOKENS),
        };
        session.steps.set(message, info);
        const part = { id: partID(message, "step-start"), sessionID, messageID: message, type: "step-start", ...(data.snapshot === undefined ? {} : { snapshot: data.snapshot }) };
        return [{ type: "message.updated", properties: { info: structuredClone(info) } }, partUpdated(part)];
      }
      case "session.text.started":
      case "session.reasoning.started": {
        const kind = event.type === "session.text.started" ? "text" : "reasoning";
        return [partUpdated(contentPart(kind, data.ordinal, {}))];
      }
      case "session.text.delta":
      case "session.reasoning.delta": {
        const kind = event.type === "session.text.delta" ? "text" : "reasoning";
        const part = contentPart(kind, data.ordinal, {});
        part.text = `${part.text}${data.delta}`;
        return [{ type: "message.part.delta", properties: { sessionID, messageID: message, partID: part.id, field: "text", delta: data.delta } }];
      }
      case "session.text.ended":
      case "session.reasoning.ended": {
        const kind = event.type === "session.text.ended" ? "text" : "reasoning";
        const part = contentPart(kind, data.ordinal, {});
        return [partUpdated(contentPart(kind, data.ordinal, { text: data.text, time: { ...part.time, end: created } }))];
      }
      case "session.tool.input.started":
        session.calls.set(data.id, { name: data.name, input: {}, start: created, messageID: message });
        return [partUpdated(toolPart(data.id, { status: "pending", input: {}, raw: "" }))];
      case "session.tool.called": {
        const call = session.calls.get(data.id) ?? { name: "unknown", messageID: message };
        call.input = v1Args(call.name, data.input ?? {});
        call.start = created;
        session.calls.set(data.id, call);
        return [partUpdated(toolPart(data.id, { status: "running", input: call.input, time: { start: created } }))];
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const call = session.calls.get(data.id) ?? { name: "unknown", input: {}, start: created, messageID: message };
        session.calls.set(data.id, call);
        const time = { start: call.start, end: created };
        const metadata = data.metadata ?? {};
        const next = event.type === "session.tool.success"
          ? { status: "completed", input: call.input, output: textOf(data.content), title: typeof metadata.title === "string" ? metadata.title : "", metadata, time }
          : { status: "error", input: call.input, error: data.error?.message ?? "", metadata, time };
        const part = toolPart(data.id, next);
        session.calls.delete(data.id);
        return [partUpdated(part)];
      }
      case "session.step.ended":
      case "session.step.failed": {
        const info = session.steps.get(message);
        if (info === undefined) return [];
        info.time = { ...info.time, completed: created };
        if (data.cost !== undefined) info.cost = data.cost;
        if (data.tokens !== undefined) info.tokens = structuredClone(data.tokens);
        if (data.finish !== undefined) info.finish = data.finish;
        if (event.type === "session.step.failed") info.error = v1Error(data.error);
        // The step's message and its text and reasoning parts are complete; its tool calls end later.
        session.steps.delete(message);
        for (const key of session.parts.keys()) if (session.parts.get(key).messageID === message) session.parts.delete(key);
        const updated = { type: "message.updated", properties: { info: structuredClone(info) } };
        if (event.type === "session.step.failed") return [updated];
        const part = { id: partID(message, "step-finish"), sessionID, messageID: message, type: "step-finish", reason: data.finish, cost: data.cost, tokens: structuredClone(data.tokens ?? ZERO_TOKENS), ...(data.snapshot === undefined ? {} : { snapshot: data.snapshot }) };
        return [partUpdated(part), updated];
      }
      case "session.execution.succeeded":
        return idle(sessionID);
      case "session.execution.failed":
        return [{ type: "session.error", properties: { sessionID, error: v1Error(data.error) } }, ...idle(sessionID)];
      case "session.execution.interrupted":
        return [{ type: "session.error", properties: { sessionID, error: structuredClone(ABORTED) } }, ...idle(sessionID)];
      case "session.compaction.started":
        return [{ type: "session.compaction.started", properties: { sessionID } }];
      case "session.compaction.ended":
        return [{ type: "session.compacted", properties: { sessionID } }];
      case "session.compaction.failed":
        return [{ type: "session.compaction.failed", properties: { sessionID, error: v1Error(data.error) } }];
      default:
        return [];
    }
  };
}

/**
 * Give oh-my-openagent's `event` hook OpenCode 2's events as OpenCode 1.x events, each recorded in the transcript
 * first. An OpenCode event the bridge cannot translate or record is logged and skipped alone. When OpenCode's event
 * stream fails (it ends at the first event the plugin's subscription cannot decode), the failure is logged, since
 * oh-my-openagent may have missed events, and the bridge subscribes again after a wait that doubles with each failure
 * in a row, up to `RESUBSCRIBE_MAX_MS`. Returns what stops the subscription.
 * @param {{ event: { subscribe: (options?: { signal?: AbortSignal }) => AsyncIterable<any> } }} ctx
 * @param {((input: { event: V1Event }) => unknown) | undefined} hook oh-my-openagent's `event` hook
 * @param {import("./transcript.js").Transcript} transcript
 * @param {Location} location
 * @param {(message: string) => void} log
 */
export function registerEvents(ctx, hook, transcript, location, log) {
  const translate = createTranslator(location);
  const controller = new AbortController();
  /** @param {V1Event} event */
  const deliver = (event) => {
    try {
      Promise.resolve(hook?.({ event })).catch((error) => log(`oh-my-openagent's event hook failed on ${event.type}: ${reason(error)}`));
    } catch (error) {
      log(`oh-my-openagent's event hook failed on ${event.type}: ${reason(error)}`);
    }
  };
  /** @param {V2Event} event */
  const handle = (event) => {
    try {
      for (const v1 of translate(event)) {
        transcript.record(v1);
        deliver(v1);
      }
    } catch (error) {
      log(`OpenCode's ${event?.type ?? "unnamed"} event skipped on its way to oh-my-openagent: ${reason(error)}`);
    }
  };
  const running = (async () => {
    let failures = 0;
    while (!controller.signal.aborted) {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          failures = 0;
          handle(event);
        }
        return;
      } catch (error) {
        if (controller.signal.aborted) return;
        const wait = Math.min(RESUBSCRIBE_MAX_MS, RESUBSCRIBE_FIRST_MS * 2 ** failures);
        failures += 1;
        log(`OpenCode events stopped reaching oh-my-openagent, which may have missed some: ${reason(error)}; subscribing again in ${wait} ms`);
        await delay(wait, undefined, { signal: controller.signal }).catch(() => {});
      }
    }
  })();
  log("OpenCode events reach oh-my-openagent as OpenCode 1.x events and build the transcript its session reads use");
  return async () => {
    controller.abort();
    await running;
  };
}
