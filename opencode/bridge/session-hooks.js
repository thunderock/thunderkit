// @ts-check
// Session hooks of the bridge: oh-my-openagent's OpenCode 1.x prompt and request hooks shape what OpenCode 2 sends to
// the model.
// - Each prompt (OpenCode 2's prompt hook) goes through `chat.message` as a 1.x user message naming the session's
//   agent and model with its variant (inside `model`, as OpenCode 1.19.6 kept it, and beside it, where
//   oh-my-openagent's hooks read and write it; the hook input names the variant beside the model, as 1.19.6's did),
//   which also tells oh-my-openagent the session's agent. The text the hooks leave becomes the prompt, and a model or
//   variant they ask for serves that prompt's requests (`hooksAsked`, `model-override.js`).
// - Each model request (the context hook) takes its agent's settings (temperature, output limit, reasoning), then
//   `chat.params`, `experimental.chat.system.transform` and `experimental.chat.messages.transform`.
// - `chat.headers` sets the headers of the session's model requests (the model request hook).
// A hook that throws fails the prompt or request, as it did under OpenCode 1.x.
import { entriesShape, promptText, requestMessages, v1Messages, v1ModelName, v1Prompt, v1UserModel } from "./messages.js";
import { askedFor, createModelOverrides, sameModel } from "./model-override.js";
import { v1Variant } from "./names.js";

/** @typedef {import("./messages.js").ModelRef} ModelRef */
/** @typedef {import("./messages.js").RequestMessage} RequestMessage */
/** @typedef {{ type: "text", text: string, [key: string]: unknown }} SystemPart */
/** @typedef {{ sessionID: string, agent: string, model: ModelRef, system: SystemPart[], messages: RequestMessage[], options: Record<string, unknown> }} Context */
/** @typedef {{ sessionID: string, messageID: string, prompt: { text: string } }} Prompt */
/** @typedef {{ sessionID: string, agent: string, model: ModelRef, kind: string, headers: Record<string, string> }} ModelRequest */
/** @typedef {(input: any, output: any) => Promise<void>} V1Hook */
/**
 * @typedef {{
 *   "chat.message"?: V1Hook, "chat.params"?: V1Hook, "chat.headers"?: V1Hook,
 *   "experimental.chat.system.transform"?: V1Hook, "experimental.chat.messages.transform"?: V1Hook,
 * }} V1Hooks
 */
/**
 * @typedef {{
 *   session: {
 *     hook: (name: any, callback: (input: any) => unknown) => Promise<unknown>,
 *     get?: (input: { sessionID: string }) => Promise<unknown>,
 *   },
 *   agent?: { list: () => Promise<unknown> },
 *   model?: { default: () => Promise<unknown> },
 * }} SessionContext
 */

/** OpenCode 2's typed generation settings; every other request option is a provider option. */
const GENERATION = new Set(["maxTokens", "temperature", "topP", "topK", "frequencyPenalty", "presencePenalty", "seed", "stop"]);
/** OpenCode 1.x `chat.params` fields and the OpenCode 2 settings they are. */
const PARAMS = /** @type {const} */ ([["temperature", "temperature"], ["topP", "topP"], ["topK", "topK"], ["maxOutputTokens", "maxTokens"]]);

/** @param {unknown} response a client response, or its data */
const dataOf = (response) => /** @type {any} */ (response !== null && typeof response === "object" && "data" in response ? /** @type {any} */ (response).data : response);

/** @param {unknown} value @returns {ModelRef | undefined} */
function modelRef(value) {
  const model = /** @type {any} */ (value);
  const id = typeof model?.id === "string" ? model.id : model?.modelID;
  if (typeof model?.providerID !== "string" || typeof id !== "string") return undefined;
  return { providerID: model.providerID, id, ...(v1Variant(model.variant) === undefined ? {} : { variant: v1Variant(model.variant) }) };
}

/**
 * A model as OpenCode 1.x hooks read it.
 * @param {ModelRef} model
 */
const v1Model = (model) => ({ id: model.id, providerID: model.providerID, ...v1ModelName(model) });

/**
 * The 1.x user message of a request: the last user message, naming the request's agent, and its model with the variant
 * inside, as OpenCode 1.19.6 stored a user message and handed it to `chat.params`.
 * @param {string} sessionID @param {Pick<Context, "agent" | "model" | "messages">} request
 */
function lastUserMessage(sessionID, request) {
  const last = [...request.messages].reverse().find((message) => message.role === "user");
  return {
    id: typeof last?.id === "string" ? last.id : "",
    sessionID,
    role: "user",
    agent: request.agent,
    model: v1UserModel(request.model),
  };
}

/**
 * What a prompt's `chat.message` hooks left of its model and variant, as `askedFor` reads it (`model`, and `variant`
 * beside it). The hooks get the prompt's variant both inside the model (OpenCode 1.19.6's user message) and beside it,
 * the field oh-my-openagent's hooks read and write: a variant they leave beside the model applies whenever it differs
 * from the prompt's (ultrawork's override replaces one, as does its model fallback with the model it switches to; think
 * mode sets one only where it finds none), and one they set inside the model applies when they left the one beside it
 * as it was. On OpenCode 1.19.6 ultrawork's variant took effect only through oh-my-openagent's own write to the stored
 * message, which it makes when its override names a model too and which the bridge cannot run.
 * @param {ModelRef | undefined} given the model and variant the prompt went to the hooks with
 * @param {{ model?: any, variant?: unknown }} message the 1.x user message after the hooks
 */
export function hooksAsked(given, message) {
  const model = message.model;
  const kept = model !== null && typeof model === "object";
  const beside = typeof message.variant === "string" ? message.variant : undefined;
  const inside = kept && typeof model.variant === "string" ? model.variant : undefined;
  const variant = beside !== given?.variant ? beside : inside !== undefined && inside !== given?.variant ? inside : given?.variant;
  return { ...(kept ? { model } : {}), ...(variant === undefined ? {} : { variant }) };
}

/**
 * Run `chat.params` on a request's options: the 1.x output holds the typed settings and the provider options, and
 * what the hooks leave replaces them.
 * @param {V1Hook} hook @param {Context} context
 */
async function chatParams(hook, context) {
  const { options } = context;
  /** @type {Record<string, unknown>} */
  const output = { options: Object.fromEntries(Object.entries(options).filter(([key]) => !GENERATION.has(key))) };
  for (const [v1, v2] of PARAMS) output[v1] = options[v2];
  const input = { sessionID: context.sessionID, agent: context.agent, model: v1Model(context.model), provider: { id: context.model.providerID, info: { id: context.model.providerID } }, message: lastUserMessage(context.sessionID, context) };
  await hook(input, output);
  for (const [v1, v2] of PARAMS) {
    if (typeof output[v1] === "number") options[v2] = output[v1];
    else delete options[v2];
  }
  const provider = /** @type {Record<string, unknown>} */ (output.options ?? {});
  for (const key of Object.keys(options)) if (!GENERATION.has(key) && !(key in provider)) delete options[key];
  for (const [key, value] of Object.entries(provider)) if (!GENERATION.has(key)) options[key] = value;
}

/**
 * The variant oh-my-openagent gives a request that names none: its `chat.params` writes the variant of the request's
 * agent (its configured `reasoning` or `variant`, lowered for the model) on the user message it gets, where OpenCode
 * 1.19.6 had already read the request's variant. The hook runs on a copy of that message and of the request's
 * settings, so only the variant it names is kept; a hook that fails names none. Given the model as OpenCode lists it
 * (`listed`, in OpenCode 1.x's shape), the hook takes the model's variants from it instead of its provider cache.
 * @param {V1Hook} hook @param {{ sessionID?: string, agent: string, model: ModelRef, listed?: Record<string, unknown> }} request
 * @returns {Promise<string | undefined>}
 */
export async function agentVariant(hook, request) {
  const message = { id: "", sessionID: request.sessionID, role: "user", agent: request.agent, model: v1UserModel(request.model) };
  const input = { sessionID: request.sessionID, agent: request.agent, model: { ...request.listed, ...v1Model(request.model) }, provider: { id: request.model.providerID, info: { id: request.model.providerID } }, message };
  try {
    await hook(input, { temperature: undefined, topP: undefined, topK: undefined, options: {} });
  } catch {
    return undefined;
  }
  return v1Variant(/** @type {{ variant?: unknown }} */ (message).variant);
}

/**
 * Run `experimental.chat.system.transform` on a request's system parts: the hooks edit one string per part; a part
 * keeps its other fields when its text changes, and a string they add becomes a part of its own.
 * @param {V1Hook} hook @param {Context} context
 */
async function systemTransform(hook, context) {
  const output = { system: context.system.map((part) => part.text) };
  await hook({ sessionID: context.sessionID, model: v1Model(context.model) }, output);
  const system = output.system.filter((text) => typeof text === "string").map((text, index) => {
    const part = context.system[index];
    if (part === undefined) return { type: /** @type {const} */ ("text"), text };
    return part.text === text ? part : { ...part, text };
  });
  context.system.splice(0, context.system.length, ...system);
}

/**
 * Run `experimental.chat.messages.transform` on a request's messages; they change only when the hooks changed text,
 * parts or entries.
 * @param {V1Hook} hook @param {Context} context
 */
async function messagesTransform(hook, context) {
  const origins = v1Messages(context.sessionID, context.messages, context);
  const before = entriesShape(origins.entries);
  const output = { messages: origins.entries };
  await hook({}, output);
  if (entriesShape(output.messages) === before) return;
  context.messages.splice(0, context.messages.length, ...requestMessages(output.messages, origins));
}

/**
 * Register the session hooks: the context hook applies each agent's request settings and, given oh-my-openagent's
 * hooks, runs its request hooks; the prompt, model resolution and model request hooks run its prompt hooks.
 * @param {SessionContext} ctx
 * @param {Map<string, Record<string, unknown>>} settings request settings per agent id (`agents.js`)
 * @param {V1Hooks} [hooks] oh-my-openagent's hooks
 * @param {(message: string) => void} [log]
 */
export async function registerSessionHooks(ctx, settings, hooks = {}, log = () => {}) {
  const params = hooks["chat.params"];
  const system = hooks["experimental.chat.system.transform"];
  const messages = hooks["experimental.chat.messages.transform"];
  /** @param {Context} context */
  const requestHooks = async (context) => {
    if (params !== undefined) await chatParams(params, context);
    if (system !== undefined) await systemTransform(system, context);
    if (messages !== undefined) await messagesTransform(messages, context);
  };
  await ctx.session.hook("context", (/** @type {Context} */ context) => {
    const agent = settings.get(context.agent);
    if (agent !== undefined) Object.assign(context.options, structuredClone(agent));
    if (params !== undefined || system !== undefined || messages !== undefined) return requestHooks(context);
  });
  const message = hooks["chat.message"];
  const headers = hooks["chat.headers"];
  const overrides = createModelOverrides(log);
  /** @type {Map<string, string>} the last prompt of each session */
  const prompts = new Map();
  if (message !== undefined) {
    await ctx.session.hook("prompt", async (/** @type {Prompt} */ prompt) => {
      const session = dataOf(await ctx.session.get?.({ sessionID: prompt.sessionID }));
      const agents = /** @type {any[]} */ (dataOf(await ctx.agent?.list()) ?? []);
      const agent = typeof session?.agent === "string" ? session.agent : agents[0]?.id;
      const explicit = modelRef(session?.model);
      const model = explicit ?? modelRef(overrides.selection(prompt.sessionID)) ?? modelRef(agents.find((entry) => entry.id === agent)?.model) ?? modelRef(dataOf(await ctx.model?.default()));
      const { message: v1Message, parts } = v1Prompt({ sessionID: prompt.sessionID, messageID: prompt.messageID, agent, model, text: prompt.prompt.text });
      const input = { sessionID: prompt.sessionID, agent, messageID: prompt.messageID, ...(model === undefined ? {} : { model: v1ModelName(model) }), ...(model?.variant === undefined ? {} : { variant: model.variant }) };
      const output = { message: v1Message, parts };
      await message(input, output);
      prompts.set(prompt.sessionID, prompt.messageID);
      const text = promptText(output.parts);
      if (text !== prompt.prompt.text) prompt.prompt.text = text;
      overrides.prompt(prompt.sessionID, askedFor(model, hooksAsked(model, output.message)), explicit);
    });
    await ctx.session.hook("experimental.model.resolve", (/** @type {import("./model-override.js").Resolve} */ request) => overrides.resolve(request));
  }
  if (params !== undefined) {
    /** @type {Map<string, ModelRef>} the model with the variant the bridge last gave a session's request for its agent */
    const given = new Map();
    // A request whose model names no variant runs on the one oh-my-openagent gives its agent (`agentVariant`). OpenCode 2
    // carries a resolved model forward to the session's next prompt, so a model that still names the variant the
    // bridge gave is resolved again from the model without it, for the agent of that request. OpenCode runs this after
    // the model resolution above, so a variant a prompt's hooks asked for stays.
    await ctx.session.hook("experimental.model.resolve", async (/** @type {import("./model-override.js").Resolve} */ request) => {
      if (request.kind === "title") return;
      const last = given.get(request.sessionID);
      const base = last !== undefined && sameModel(request.model, last) ? { providerID: request.model.providerID, id: request.model.id } : request.model;
      given.delete(request.sessionID);
      if (v1Variant(base.variant) !== undefined) return;
      const variant = await agentVariant(params, { sessionID: request.sessionID, agent: request.agent, model: base });
      request.model = variant === undefined ? base : { ...base, variant };
      if (variant !== undefined) given.set(request.sessionID, request.model);
    });
  }
  if (headers !== undefined) {
    await ctx.session.hook("model.request", async (/** @type {ModelRequest} */ request) => {
      const output = { headers: { ...request.headers } };
      const input = { sessionID: request.sessionID, agent: request.agent, model: v1Model(request.model), provider: { id: request.model.providerID, info: { id: request.model.providerID } }, message: { id: prompts.get(request.sessionID) ?? "", sessionID: request.sessionID, role: "user" } };
      await headers(input, output);
      for (const key of Object.keys(request.headers)) if (!(key in output.headers)) delete request.headers[key];
      Object.assign(request.headers, output.headers);
    });
  }
  const kinds = ["chat.message", "chat.params", "chat.headers", "experimental.chat.system.transform", "experimental.chat.messages.transform"].filter((kind) => hooks[/** @type {keyof V1Hooks} */ (kind)] !== undefined);
  if (kinds.length > 0) log(`oh-my-openagent prompt and request hooks run on every session: ${kinds.join(", ")}`);
}
