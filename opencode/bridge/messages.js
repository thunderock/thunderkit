// @ts-check
// OpenCode 2 prompts and model request messages in the shapes oh-my-openagent's OpenCode 1.x hooks read and edit. A
// prompt becomes a 1.x user message with one text part (`chat.message`); a request's messages become 1.x
// `{ info, parts }` entries (`experimental.chat.messages.transform`), whose text the hooks may change, add or remove.
// Content OpenCode 1.x had no part for (media, tool calls and results, reasoning) travels as parts of its own type,
// which the hooks pass over, and goes back unchanged.
import { v1Variant } from "./names.js";

/** @typedef {{ providerID: string, id: string, variant?: string }} ModelRef */
/** @typedef {{ type: string, text?: string, [key: string]: unknown }} Content */
/** @typedef {{ id?: string, role: string, content: string | Content[], [key: string]: unknown }} RequestMessage */
/** @typedef {{ id: string, sessionID: string, messageID: string, type: string, text?: string, synthetic?: boolean }} V1Part */
/** @typedef {{ info: Record<string, unknown> & { id: string, sessionID: string, role: string }, parts: V1Part[] }} V1Entry */

let parts = 0;

/** A new part id in OpenCode 1.x's form. */
export const partID = () => `prt_${Date.now().toString(36)}${(parts++).toString(36).padStart(5, "0")}`;

/**
 * A model reference as OpenCode 1.x messages name a model.
 * @param {ModelRef} model
 */
export const v1ModelName = (model) => ({ providerID: model.providerID, modelID: model.id });

/**
 * A model as OpenCode 1.19.6's user messages named it: provider and model, and the variant inside, when there is one.
 * @param {ModelRef} model
 */
export const v1UserModel = (model) => ({ ...v1ModelName(model), ...(v1Variant(model.variant) === undefined ? {} : { variant: v1Variant(model.variant) }) });

/**
 * The 1.x user message and parts of a prompt, as oh-my-openagent's `chat.message` hooks get them: its text as one text
 * part; the message names the session's agent and model with its variant inside, as OpenCode 1.19.6 recorded them with
 * each prompt (`model.variant`), and the variant beside the model too, the field those hooks read and write (think
 * mode leaves a variant it finds there, ultrawork's override replaces it).
 * @param {{ sessionID: string, messageID: string, agent: string, model?: ModelRef, text: string }} prompt
 */
export function v1Prompt({ sessionID, messageID, agent, model, text }) {
  const message = {
    id: messageID,
    sessionID,
    role: "user",
    time: { created: Date.now() },
    agent,
    ...(model === undefined ? {} : { model: v1UserModel(model) }),
    ...(v1Variant(model?.variant) === undefined ? {} : { variant: v1Variant(model?.variant) }),
  };
  /** @type {V1Part[]} */
  const promptParts = [{ id: partID(), sessionID, messageID, type: "text", text }];
  return { message, parts: promptParts };
}

/**
 * The prompt text the hooks leave: the text of every text part, in order. Synthetic parts count: OpenCode 1.x sent
 * them to the model too.
 * @param {readonly unknown[]} promptParts
 */
export function promptText(promptParts) {
  return promptParts
    .flatMap((part) => (part !== null && typeof part === "object" && /** @type {V1Part} */ (part).type === "text" && typeof /** @type {V1Part} */ (part).text === "string" ? [/** @type {string} */ (/** @type {V1Part} */ (part).text)] : []))
    .join("\n\n");
}

/** @param {RequestMessage} message @returns {Content[]} */
const contentOf = (message) => (typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content);

/**
 * A request's messages as 1.x entries, with where each entry and part came from. User messages name the request's
 * agent and model with its variant, and assistant messages its model and variant, as the stored 1.x messages of a
 * session did (OpenCode 1.19.6: `model.variant` on a user message, `variant` on an assistant message).
 * @param {string} sessionID @param {readonly RequestMessage[]} messages @param {{ agent: string, model: ModelRef }} request
 */
export function v1Messages(sessionID, messages, request) {
  /** @type {WeakMap<object, RequestMessage>} */
  const messageOrigins = new WeakMap();
  /** @type {WeakMap<object, Content>} */
  const partOrigins = new WeakMap();
  const entries = messages.map((message, index) => {
    const id = typeof message.id === "string" ? message.id : `msg_request_${index}`;
    const info = {
      id,
      sessionID,
      role: message.role,
      ...(message.role === "user" ? { agent: request.agent, model: v1UserModel(request.model) } : {}),
      ...(message.role === "assistant" ? { providerID: request.model.providerID, modelID: request.model.id, ...(v1Variant(request.model.variant) === undefined ? {} : { variant: v1Variant(request.model.variant) }) } : {}),
    };
    messageOrigins.set(info, message);
    const entryParts = contentOf(message).map((content) => {
      /** @type {V1Part} */
      const part = content.type === "text" && typeof content.text === "string"
        ? { id: partID(), sessionID, messageID: id, type: "text", text: content.text }
        : { id: partID(), sessionID, messageID: id, type: `opencode:${content.type}` };
      partOrigins.set(part, content);
      return part;
    });
    return { info, parts: entryParts };
  });
  return { entries, messageOrigins, partOrigins };
}

/**
 * What the hooks can change in the entries: their order, their parts and the parts' text.
 * @param {readonly V1Entry[]} entries
 */
export const entriesShape = (entries) => JSON.stringify(entries.map((entry) => [entry.info.id, entry.info.role, entry.parts.map((part) => [part.id, part.type, part.text])]));

/**
 * The request messages the hooks leave: entries keep their message, with text parts carrying the hooks' text and other
 * parts unchanged; a part the hooks removed is gone; a user or assistant entry the hooks added becomes a new message
 * with its text. Entries of other roles the hooks added have no OpenCode 2 form and are left out.
 * @param {readonly V1Entry[]} entries @param {ReturnType<typeof v1Messages>} origins
 * @returns {RequestMessage[]}
 */
export function requestMessages(entries, { messageOrigins, partOrigins }) {
  return entries.flatMap((entry) => {
    /** @type {Content[]} */
    const content = entry.parts.flatMap((part) => {
      const origin = partOrigins.get(part);
      if (part.type === "text" && typeof part.text === "string") return [origin?.type === "text" ? { ...origin, text: part.text } : { type: "text", text: part.text }];
      return origin === undefined ? [] : [origin];
    });
    const message = messageOrigins.get(entry.info);
    if (message !== undefined) return [{ ...message, content }];
    return entry.info.role === "user" || entry.info.role === "assistant" ? [{ role: entry.info.role, content }] : [];
  });
}
