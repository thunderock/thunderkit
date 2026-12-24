// @ts-check
// oh-my-openagent's OpenCode 1.x tool hooks on every tool call OpenCode 2 runs, its native tools included. OpenCode
// 1.x ran `tool.execute.before` with the call's arguments, which a hook may change, or refuse the call by throwing,
// and `tool.execute.after` with the result as `{ title, output, metadata }`, which a hook may change. The bridge hands
// both hooks each call under the tool's 1.x name and field names (`names.js`) and carries their changes back. A call
// that fails, a stopped one included, reaches the after-hooks the way oh-my-openagent's 1.x tools reported failure,
// as the output `Error: <message>`, in OpenCode 1.x's wording where the hooks look for it; a change the hooks make to
// that text becomes the error's message, which keeps OpenCode 2's own wording, and the message of each error it wraps
// (`wrapped`), which OpenCode 2.6.7 shows in its place. Metadata the hooks leave goes to OpenCode as JSON.
import { v1Args, v1Tool, v2Input } from "./names.js";
import { asJson } from "./tools.js";

/** @typedef {{ type: "text", text: string } | { type: "file", uri: string, mime: string, name?: string }} Content */
/** @typedef {{ output?: unknown, content?: string | readonly Content[], metadata?: Record<string, unknown> }} Result */
/** @typedef {{ tool: string, sessionID: string, id: string, input: unknown }} Call */
/** @typedef {Call & ({ status: "completed", result: Result } | { status: "error", error: { message: string, metadata?: Record<string, unknown>, error?: unknown } })} Ended */
/** @typedef {{ title: string, output: string, metadata: Record<string, unknown> }} V1Output */
/** @typedef {{ tool: string, sessionID: string, callID: string, args: unknown }} V1AfterInput */
/** @typedef {(input: { tool: string, sessionID: string, callID: string }, output: { args: unknown }) => Promise<void>} V1Before */
/** @typedef {(input: V1AfterInput, output: V1Output) => Promise<void>} V1After */
/** @typedef {{ hook: { (name: "execute.before", callback: (call: Call) => Promise<void>): Promise<unknown>, (name: "execute.after", callback: (call: Ended) => Promise<void>): Promise<unknown> } }} ToolHookDomain */

/** How oh-my-openagent's 1.x tools began the output of a call that failed. */
const FAILED = "Error: ";

/** @param {unknown} error */
const reason = (error) => (error instanceof Error ? error.message : String(error));

/**
 * OpenCode 2's native tool errors that oh-my-openagent's after-hooks recognise only in OpenCode 1.x's wording
 * (edit-error-recovery), with that wording.
 */
const V1_ERRORS = [
  { tool: "edit", wording: /^No changes to apply: oldString and newString are identical\./, v1: "oldString and newString must be different" },
  { tool: "edit", wording: /^Could not find oldString in [\s\S]*?\. It must match exactly, including whitespace and indentation\./, v1: "oldString not found in content" },
  { tool: "edit", wording: /^Found \d+ matches for oldString, but expected exactly one\./, v1: "oldString found multiple times and requires more code context to uniquely identify the intended match" },
];

/**
 * A native tool's error message in the OpenCode 1.x wording oh-my-openagent's after-hooks look for; other messages
 * stay as they are.
 * @param {string} tool the OpenCode 2 tool id @param {string} message
 */
export function v1ErrorMessage(tool, message) {
  return V1_ERRORS.find((error) => error.tool === tool && error.wording.test(message))?.v1 ?? message;
}

/**
 * The text a result gives the model: its text content, else its output as JSON.
 * @param {Result} result
 */
export function resultText(result) {
  if (typeof result.content === "string") return result.content;
  if (result.content !== undefined) return result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  return result.output === undefined ? "" : JSON.stringify(result.output);
}

/**
 * Content holding the given text in place of the text parts; file parts stay after it.
 * @param {Result["content"]} content @param {string} text
 * @returns {string | Content[]}
 */
function withText(content, text) {
  const files = typeof content === "string" || content === undefined ? [] : content.filter((part) => part.type !== "text");
  return files.length > 0 ? [{ type: "text", text }, ...files] : text;
}

/**
 * The 1.x title of a call that completed: the one its tool reported, else the file it worked on, else its
 * description, as 1.x native tools titled their calls.
 * @param {Result} result @param {unknown} args
 */
function v1Title(result, args) {
  if (typeof result.metadata?.title === "string") return result.metadata.title;
  const named = /** @type {Record<string, unknown>} */ (args !== null && typeof args === "object" ? args : {});
  if (typeof named.filePath === "string") return named.filePath;
  return typeof named.description === "string" ? named.description : "";
}

/**
 * The errors a failed call's tool error wraps, each wrapping the next, that carry a message. OpenCode wraps what a
 * plugin's tool throws (a stopped call's error included) in a tool error with the same message; OpenCode 2.6.6 showed
 * the model the tool error's own message, OpenCode 2.6.7 shows the innermost wrapped error's, unless that one is empty.
 * @param {{ error?: unknown }} error @returns {{ message: string }[]}
 */
function wrapped(error) {
  /** @type {{ message: string }[]} */
  const found = [];
  /** @type {Set<unknown>} */
  const seen = new Set();
  for (let cause = /** @type {any} */ (error.error); cause !== null && typeof cause === "object" && !seen.has(cause); cause = cause.error) {
    seen.add(cause);
    if (typeof cause.message === "string" && cause.message !== "") found.push(cause);
  }
  return found;
}

/**
 * Run oh-my-openagent's `tool.execute.before` on a call: the hooks see the 1.x tool name and arguments, the call runs
 * with the arguments they leave, and a hook that throws refuses the call with its message.
 * @param {V1Before} hook @param {Call} call
 */
export async function beforeCall(hook, call) {
  const output = { args: v1Args(call.tool, call.input) };
  await hook({ tool: v1Tool(call.tool), sessionID: call.sessionID, callID: call.id }, output);
  call.input = v2Input(call.tool, output.args);
}

/**
 * Run oh-my-openagent's `tool.execute.after` on a call that ended and carry the hooks' changes back: to the result's
 * text, title and metadata (as JSON: its hook copies a call's stored metadata, `undefined` fields included, into the
 * result), or to the error's message and to the message of each error it wraps (`wrapped`). The call never fails here:
 * a hook that throws, or leaves something other than text, is reported and the call stays as it ended.
 * @param {V1After} hook @param {Ended} call @param {(message: string) => void} log
 */
export async function afterCall(hook, call, log) {
  try {
    const args = v1Args(call.tool, call.input);
    /** @type {V1AfterInput} */
    const input = { tool: v1Tool(call.tool), sessionID: call.sessionID, callID: call.id, args };
    if (call.status === "error") {
      const own = call.error.message;
      const message = v1ErrorMessage(call.tool, own);
      const text = `${FAILED}${message}`;
      /** @type {V1Output} */
      const output = { title: "", output: text, metadata: { ...call.error.metadata } };
      await hook(input, output);
      if (typeof output.output !== "string") throw new Error("the output is no longer text");
      if (output.output === text) return;
      const changed = output.output.startsWith(FAILED) ? output.output.slice(FAILED.length) : output.output;
      // What the hooks kept of the text they read goes back in each message's own wording: the tool error's, which
      // OpenCode 2.6.6 shows the model, and each wrapped error's, which OpenCode 2.6.7 shows.
      const carry = (/** @type {string} */ wording) => changed.replace(message, () => wording);
      for (const cause of wrapped(call.error)) cause.message = carry(cause.message);
      call.error.message = carry(own);
      return;
    }
    const text = resultText(call.result);
    const title = v1Title(call.result, args);
    const metadata = JSON.stringify(call.result.metadata ?? {});
    /** @type {V1Output} */
    const output = { title, output: text, metadata: { ...call.result.metadata } };
    await hook(input, output);
    if (typeof output.output !== "string") throw new Error("the output is no longer text");
    const textChanged = output.output !== text;
    const metadataChanged = output.title !== title || JSON.stringify(output.metadata) !== metadata;
    if (!textChanged && !metadataChanged) return;
    call.result = {
      ...call.result,
      ...(textChanged ? { content: withText(call.result.content, output.output) } : {}),
      ...(metadataChanged ? { metadata: asJson({ ...output.metadata, ...(output.title === "" ? {} : { title: output.title }) }) } : {}),
    };
  } catch (error) {
    log(`oh-my-openagent's after-hooks failed on ${call.tool} call ${call.id}, which stays as it ended: ${reason(error)}`);
  }
}

/**
 * Register oh-my-openagent's tool hooks with OpenCode's tool domain, which runs them on every call.
 * @param {{ tool: ToolHookDomain }} ctx
 * @param {{ "tool.execute.before"?: V1Before, "tool.execute.after"?: V1After }} hooks oh-my-openagent's hooks
 * @param {(message: string) => void} log
 */
export async function registerToolHooks(ctx, hooks, log) {
  const before = hooks["tool.execute.before"];
  const after = hooks["tool.execute.after"];
  if (before !== undefined) await ctx.tool.hook("execute.before", (call) => beforeCall(before, call));
  if (after !== undefined) await ctx.tool.hook("execute.after", (call) => afterCall(after, call, log));
  const kinds = [...(before === undefined ? [] : ["tool.execute.before"]), ...(after === undefined ? [] : ["tool.execute.after"])];
  log(`oh-my-openagent tool hooks run on every OpenCode tool call: ${kinds.join(", ") || "none"}`);
}
