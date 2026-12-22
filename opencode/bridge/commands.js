// @ts-check
// oh-my-openagent's commands in OpenCode 2. Its `config` hook returns OpenCode 1.x command entries (template,
// description, agent, model, subtask); each becomes an OpenCode 2 command whose `execute` runs it the way OpenCode 1.x
// ran a command: the template takes the command's arguments and the output of its shell commands, oh-my-openagent's
// `command.execute.before` hooks edit the resulting parts, and the text they leave goes to the session as its prompt.
import { spawn } from "node:child_process";
import { promptText } from "./messages.js";

/** OpenCode 1.x's argument splitter: words, quoted strings and image placeholders, with their quotes dropped. */
const ARGUMENT = /(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)/gi;
const QUOTES = /^["']|["']$/g;
const POSITIONAL = /\$(\d+)/g;
const SHELL = /!`([^`]+)`/g;

/** @param {unknown} response a client response, or its data */
const dataOf = (response) => /** @type {any} */ (response !== null && typeof response === "object" && "data" in response ? /** @type {any} */ (response).data : response);

/**
 * The standard output of a template's shell command, as OpenCode 1.x took it: run by the user's shell with nothing on
 * stdin; a command that fails gives what it printed, possibly nothing.
 * @param {string} command @param {string} cwd
 * @returns {Promise<string>}
 */
export function shellOutput(command, cwd) {
  return new Promise((resolve) => {
    let output = "";
    const child = spawn(command, { cwd, shell: process.env.SHELL || true, stdio: ["ignore", "pipe", "ignore"] });
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
    });
    child.on("error", () => resolve(output));
    child.on("close", () => resolve(output));
  });
}

/**
 * A command template with its arguments, as OpenCode 1.x expanded it: `$1`, `$2`, ... take the arguments in order (the
 * highest one takes the rest), `$ARGUMENTS` takes them all as typed, the arguments are appended when the template uses
 * neither, and each `` !`command` `` becomes that command's output.
 * @param {string} template @param {string} args @param {(command: string) => Promise<string>} run
 */
export async function expandTemplate(template, args, run) {
  const words = (args.match(ARGUMENT) ?? []).map((word) => word.replace(QUOTES, ""));
  const positions = template.match(POSITIONAL) ?? [];
  const last = Math.max(0, ...positions.map((item) => Number(item.slice(1))));
  let text = template
    .replaceAll(POSITIONAL, (_match, index) => {
      const position = Number(index);
      if (position - 1 >= words.length) return "";
      if (position === last) return words.slice(position - 1).join(" ");
      return words[position - 1];
    })
    .replaceAll("$ARGUMENTS", args);
  if (positions.length === 0 && !template.includes("$ARGUMENTS") && args.trim()) text = `${text}\n\n${args}`;
  const commands = Array.from(text.matchAll(SHELL), (match) => match[1]);
  if (commands.length > 0) {
    const outputs = await Promise.all(commands.map(run));
    let index = 0;
    text = text.replace(SHELL, () => outputs[index++]);
  }
  return text.trim();
}

/**
 * A 1.x model name (`provider/model`) as an OpenCode 2 model reference.
 * @param {unknown} name @returns {{ providerID: string, id: string } | undefined}
 */
function modelRef(name) {
  if (typeof name !== "string" || !name.includes("/")) return undefined;
  const [providerID, ...rest] = name.split("/");
  return { providerID, id: rest.join("/") };
}

/**
 * @typedef {{ template?: unknown, description?: unknown, agent?: unknown, model?: unknown, subtask?: unknown }} CommandEntry
 * @typedef {{ sessionID: string, prompt: { text: string, [key: string]: unknown }, delivery?: string }} Invocation
 * @typedef {{
 *   location: { directory: string },
 *   command: {
 *     list: () => Promise<unknown>,
 *     transform: (callback: (editor: { add: (definition: { name: string, description?: string, execute: (input: Invocation) => Promise<void> }) => void }) => void) => Promise<unknown>,
 *   },
 *   agent: { get: (input: { agentID: string }) => Promise<unknown> },
 *   session: {
 *     get: (input: { sessionID: string }) => Promise<unknown>,
 *     switchAgent: (input: { sessionID: string, agent: string }) => Promise<unknown>,
 *     switchModel: (input: { sessionID: string, model: { providerID: string, id: string, variant?: string } }) => Promise<unknown>,
 *     prompt: (input: Record<string, unknown>) => Promise<unknown>,
 *   },
 * }} CommandContext
 */

/**
 * Register oh-my-openagent's commands: every entry its `config` hook returned becomes an OpenCode 2 command with the
 * entry's description, replacing an OpenCode command of the same name (the log names each one). Running one first waits,
 * with `hold`, until oh-my-openagent's `config` hook has run again with OpenCode's default model and providers, since it
 * reads its agent's model before it prompts (OpenCode calls a command's `execute` without the `prompt` hooks). Then it
 * expands its template with the arguments typed after it; then
 * `command.execute.before` gets `{ command, sessionID, arguments }` and the 1.x parts (the template as one text part);
 * then the session switches to the command's agent and model, as OpenCode 2 runs a configured command that names them,
 * and is prompted with the text the hooks leave and the files, agents and skills given with the command. A command
 * OpenCode 1.x ran as a subtask (`subtask: true`, or a subagent without `subtask: false`) is refused, and the reason is
 * logged once.
 * @param {CommandContext} ctx
 * @param {Record<string, CommandEntry> | undefined} commands the `command` entries of oh-my-openagent's configuration
 * @param {((input: { command: string, sessionID: string, arguments: string }, output: { parts: any[] }) => Promise<void>) | undefined} hook
 *   oh-my-openagent's `command.execute.before`
 * @param {(message: string) => void} log
 * @param {{ run?: (command: string) => Promise<string>, hold?: import("./agents.js").Hold }} [options] how a template's
 *   shell command runs (default: `shellOutput` in the plugin's directory), and the gate a command waits at (`createHold`)
 */
export async function registerCommands(ctx, commands, hook, log, { run = (command) => shellOutput(command, ctx.location.directory), hold } = {}) {
  /** @type {Set<string>} */
  const notes = new Set();
  /** @param {string} note */
  const noteOnce = (note) => {
    if (notes.has(note)) return;
    notes.add(note);
    log(note);
  };
  /** @param {string} name @param {CommandEntry} entry @param {Invocation} invocation */
  const execute = async (name, entry, { sessionID, prompt, delivery }) => {
    await hold?.wait(`the command ${name} of session ${sessionID}`);
    const args = typeof prompt?.text === "string" ? prompt.text : "";
    const text = await expandTemplate(String((await entry.template) ?? ""), args, run);
    const agentID = typeof entry.agent === "string" ? entry.agent : undefined;
    const agent = agentID === undefined ? undefined : dataOf(await ctx.agent.get({ agentID }));
    if (entry.subtask === true || (agent?.mode === "subagent" && entry.subtask !== false)) {
      const reason = `oh-my-openagent's command ${name} runs as a subtask${agentID === undefined ? "" : ` of ${agentID}`}, which the bridge does not run`;
      noteOnce(reason);
      throw new Error(reason);
    }
    const parts = [{ type: "text", text }];
    await hook?.({ command: name, sessionID, arguments: args }, { parts });
    const others = [...new Set(parts.filter((part) => part?.type !== "text").map((part) => String(part?.type)))];
    if (others.length > 0) noteOnce(`oh-my-openagent's command.execute.before left parts other than text, not sent: ${others.join(", ")}`);
    if (agentID !== undefined && dataOf(await ctx.session.get({ sessionID }))?.agent !== agentID) await ctx.session.switchAgent({ sessionID, agent: agentID });
    const own = agent?.model;
    const model = modelRef(entry.model) ?? (own === undefined ? undefined : { providerID: own.providerID, id: own.id, ...(own.variant === undefined ? {} : { variant: own.variant }) });
    if (model !== undefined) await ctx.session.switchModel({ sessionID, model });
    await ctx.session.prompt({ ...prompt, sessionID, text: promptText(parts), ...(delivery === undefined ? {} : { delivery }) });
    log(`oh-my-openagent's command ${name} sent its template to session ${sessionID}`);
  };
  const entries = Object.entries(commands ?? {}).filter(([, entry]) => entry !== null && typeof entry === "object");
  // OpenCode's own commands of the same name are replaced, as oh-my-openagent's tools replace OpenCode's.
  const own = new Set(/** @type {any[]} */ (dataOf(await ctx.command.list()) ?? []).map((command) => command?.name));
  const replaced = entries.map(([name]) => name).filter((name) => own.has(name));
  await ctx.command.transform((editor) => {
    for (const [name, entry] of entries) {
      editor.add({ name, ...(typeof entry.description === "string" ? { description: entry.description } : {}), execute: (invocation) => execute(name, entry, invocation) });
    }
  });
  log(`registered ${entries.length} oh-my-openagent commands (replacing ${replaced.length === 0 ? "none" : replaced.join(", ")}): ${entries.map(([name]) => name).join(", ")}`);
}
