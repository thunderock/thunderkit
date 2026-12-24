// @ts-check
// oh-my-openagent's tools in OpenCode 2. OpenCode 1.x registered each plugin tool (a description, zod arguments and
// `execute(args, context)`) under its own name, in place of a built-in tool with that name, and let plugins rewrite
// tool definitions through `tool.definition`. The bridge does the same through OpenCode 2's tool editor: the
// arguments become a JSON Schema input and each call is checked by them first, the tool stays out of Code Mode
// (OpenCode 2 keeps plugin tools from the model behind it otherwise), the call gets an OpenCode 1.x tool context,
// and the result takes OpenCode 2's shape. A call the user stops ends as an error at once, as OpenCode 1.x reported a
// stopped call, so the after-hooks see it. The metadata a call hands OpenCode goes as JSON (`asJson`). Its `skill` tool
// also answers for OpenCode's own skills that have no file (`openCodeSkills`), and refuses a skill OpenCode no longer
// lists once the bridge has registered it, as OpenCode's `skill.use` policy removes it (`observeSkills`).
import { renamedTools, v2Action } from "./names.js";

/** @typedef {{ message: string, path?: readonly (PropertyKey | { key: PropertyKey })[] }} Issue */
/** @typedef {{ value?: unknown, issues?: readonly Issue[] }} Checked */
/** @typedef {{ "~standard": { validate: (value: unknown) => Checked | Promise<Checked>, jsonSchema?: { input: (options: { target: string }) => Record<string, unknown> } }, toJSONSchema?: () => Record<string, unknown> }} Field */
/** @typedef {{ description: string, args?: Record<string, Field>, execute: (args: Record<string, unknown>, context: Record<string, unknown>) => Promise<unknown> }} V1Tool */
/** @typedef {{ type: "object", properties: Record<string, unknown>, required?: string[] }} InputSchema */
/** @typedef {{ sessionID: string, messageID: string, agent: string, id: string, signal: AbortSignal, progress: (update: Record<string, unknown>) => Promise<void> }} CallContext */
/** @typedef {{ content: string | ({ type: "text", text: string } | { type: "file", uri: string, mime: string, name?: string })[], metadata?: Record<string, unknown> }} Result */
/** @typedef {{ id: string, name?: string, description: string, input: unknown, options?: Record<string, unknown> }} Listed */
/** @typedef {{ name: string, description: string, input: unknown, options?: Record<string, unknown>, execute: (input: unknown, context: CallContext) => Promise<Result> }} Info */
/** @typedef {{ list: () => Listed[], get: (id: string) => Listed | undefined, add: (tool: Info) => void, update: (id: string, edit: (tool: Listed) => void) => void, remove: (id: string) => void }} ToolEditor */
/** @typedef {{ list: () => Promise<readonly Listed[]>, transform: (edit: (editor: ToolEditor) => void) => Promise<unknown>, reload: () => Promise<unknown> }} ToolDomain */
/** @typedef {(input: { sessionID: string, agent?: string, action: string, resources: string[], save?: string[], metadata?: Record<string, unknown>, source?: { type: "tool", messageID: string, id: string } }) => Promise<void>} Assert */
/** @typedef {{ directory: string, worktree: string }} Location */
/** @typedef {{ id: string, name: string, path: string, content: string }} SkillInfo */
/** @typedef {{ list: () => Promise<{ data: readonly SkillInfo[] }> }} SkillDomain */
/** @typedef {{ removed: (name: string) => Promise<boolean> }} SkillsSeen */

/** What OpenCode 2 tells the model about a tool call stopped before it ended. */
export const INTERRUPTED = "Tool execution interrupted";

/** @param {unknown} error */
const reason = (error) => (error instanceof Error ? error.message : String(error));

/**
 * A value as JSON carries it, as OpenCode 1.x stored a tool's metadata: fields left `undefined` are dropped.
 * oh-my-openagent's delegation tools leave absent fields so (a `task` for a `subagent_type` has no `category`), while
 * OpenCode 2 publishes a call's progress, permission requests and result as events, whose data must be JSON: one
 * `undefined` ends the plugin's event subscription, which feeds oh-my-openagent, or drops the call's result.
 * @param {unknown} value @returns {any}
 */
export const asJson = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/** @param {Field} field @param {unknown} value */
const validate = async (field, value) => field["~standard"].validate(value);

/**
 * The JSON Schema of one argument, as its schema library describes it.
 * @param {Field} field
 */
function fieldSchema(field) {
  const { $schema, ...schema } = field["~standard"].jsonSchema?.input({ target: "draft-2020-12" }) ?? field.toJSONSchema?.() ?? {};
  return schema;
}

/**
 * The JSON Schema input for a tool's zod arguments, as zod describes the object they form: each argument's own
 * schema, required unless it accepts a missing value.
 * @param {Record<string, Field>} args
 * @returns {Promise<InputSchema>}
 */
export async function inputSchema(args) {
  /** @type {Record<string, unknown>} */
  const properties = {};
  /** @type {string[]} */
  const required = [];
  for (const [key, field] of Object.entries(args)) {
    properties[key] = fieldSchema(field);
    if ((await validate(field, undefined)).issues) required.push(key);
  }
  return { type: "object", properties, ...(required.length > 0 ? { required } : {}) };
}

/**
 * A call's arguments checked by each argument's own schema, as OpenCode 1.x checked the zod object they form:
 * defaults apply and unknown keys are dropped. A failed check throws an error naming every problem, which OpenCode
 * returns to the model as the call's result.
 * @param {string} name @param {Record<string, Field>} args @param {unknown} input
 * @returns {Promise<Record<string, unknown>>}
 */
export async function checkArgs(name, args, input) {
  const invalid = (/** @type {string} */ problems) => new Error(`The ${name} tool was called with invalid arguments: ${problems}. Rewrite the input so it satisfies the tool's schema.`);
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw invalid(`expected an object, received ${JSON.stringify(input)}`);
  const given = /** @type {Record<string, unknown>} */ (input);
  /** @type {Record<string, unknown>} */
  const parsed = {};
  /** @type {string[]} */
  const problems = [];
  for (const [key, field] of Object.entries(args)) {
    const checked = await validate(field, given[key]);
    if (checked.issues) {
      for (const issue of checked.issues) {
        const path = [key, ...(issue.path ?? []).map((segment) => String(typeof segment === "object" ? segment.key : segment))];
        problems.push(`${path.join(".")}: ${issue.message}`);
      }
    } else if (checked.value !== undefined) parsed[key] = checked.value;
  }
  if (problems.length > 0) throw invalid(problems.join("; "));
  return parsed;
}

/**
 * The OpenCode 1.x tool context for one call: session, message, agent and call ids, the plugin's directories, the
 * call's abort signal, `metadata` as progress updates and `ask` as a check of the session's permission rules, each
 * with JSON metadata.
 * @param {CallContext} context @param {Location} location @param {Assert} assert @param {(message: string) => void} log
 */
export function v1Context(context, location, assert, log) {
  return {
    sessionID: context.sessionID,
    messageID: context.messageID,
    agent: context.agent,
    callID: context.id,
    directory: location.directory,
    worktree: location.worktree,
    get abort() {
      return context.signal;
    },
    /** @param {{ title?: string, metadata?: Record<string, unknown> }} [update] */
    metadata(update) {
      const progress = asJson({ ...update?.metadata, ...(update?.title === undefined ? {} : { title: update.title }) });
      context.progress(progress).catch((error) => log(`oh-my-openagent tool progress not shown: ${reason(error)}`));
    },
    /** @param {{ permission: string, patterns: string[], always?: string[], metadata?: Record<string, unknown> }} request */
    ask(request) {
      return assert({
        sessionID: context.sessionID,
        agent: context.agent,
        action: v2Action(request.permission),
        resources: request.patterns,
        ...(request.always === undefined ? {} : { save: request.always }),
        ...(request.metadata === undefined ? {} : { metadata: asJson(request.metadata) }),
        source: { type: "tool", messageID: context.messageID, id: context.id },
      });
    },
  };
}

/**
 * An OpenCode 1.x tool result in OpenCode 2's shape: the text the model reads, attachments as file content, and the
 * title among the metadata, as JSON.
 * @param {unknown} result
 * @returns {Result}
 */
export function v2Result(result) {
  if (result === null || typeof result !== "object") return { content: String(result ?? "") };
  const { title, output, metadata, attachments = [] } = /** @type {{ title?: string, output: string, metadata?: Record<string, unknown>, attachments?: { url: string, mime: string, filename?: string }[] }} */ (result);
  const files = attachments.map((file) => ({ type: /** @type {const} */ ("file"), uri: file.url, mime: file.mime, ...(file.filename === undefined ? {} : { name: file.filename }) }));
  const meta = asJson({ ...metadata, ...(title === undefined ? {} : { title }) });
  return { content: files.length > 0 ? [{ type: "text", text: output }, ...files] : output, ...(Object.keys(meta).length > 0 ? { metadata: meta } : {}) };
}

/**
 * A tool call's outcome, or an error once the call's signal aborts. Reading the signal makes the call take part in
 * OpenCode 2's cooperative stop, so the error is reported as the call's result and the after-hooks run; a tool that
 * keeps running after the stop is no longer waited for.
 * @template T @param {Promise<T>} call @param {AbortSignal} signal @returns {Promise<T>}
 */
export function untilStopped(call, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new Error(INTERRUPTED));
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
    call.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/**
 * OpenCode's copies of the descriptions of oh-my-openagent's tools. OpenCode copies a plugin tool's description when it
 * builds its tool list (at setup and on `ctx.tool.reload()`), never per request, while oh-my-openagent rebuilds its
 * `skill` tool's description after setup (once it has read OpenCode's skills) and on calls of that tool. `copy` gives
 * OpenCode a tool's description (as oh-my-openagent has it, `ownDescription`) and records it as OpenCode's copy; `sync`
 * rebuilds OpenCode's tool list once when a description no longer matches OpenCode's copy, so the model's next request
 * carries oh-my-openagent's current one, and rebuilds nothing while they match. A rebuild that fails is logged.
 * @param {{ tool: ToolDomain }} ctx @param {(message: string) => void} log
 */
export function createDescriptions(ctx, log) {
  /** @type {Map<string, { tool: V1Tool, copy: string }>} */
  const copies = new Map();
  /** @type {Promise<void> | undefined} */
  let reloading;
  return {
    /** The description OpenCode copies of a tool now, recorded as its copy. @param {string} name @param {V1Tool} tool */
    copy(name, tool) {
      const copy = ownDescription(tool);
      copies.set(name, { tool, copy });
      return copy;
    },
    async sync() {
      while (reloading !== undefined) await reloading;
      const changed = [...copies].filter(([, { tool, copy }]) => ownDescription(tool) !== copy);
      if (changed.length === 0) return;
      const names = changed.map(([name]) => name).join(", ");
      reloading = (async () => {
        try {
          await ctx.tool.reload();
          log(`oh-my-openagent rebuilt the description of ${names}: OpenCode's tool list rebuilt, so the model reads the current one`);
        } catch (error) {
          log(`oh-my-openagent rebuilt the description of ${names}, and OpenCode's tool list was not rebuilt: ${reason(error)}`);
        }
      })().finally(() => {
        reloading = undefined;
      });
      await reloading;
    },
  };
}

/** @typedef {ReturnType<typeof createDescriptions>} Descriptions */

/**
 * Register oh-my-openagent's tools with OpenCode. Each replaces the tool registered under its name, and the native
 * tool OpenCode 2 renamed from that name (its `task` replaces `subagent`), as it replaced OpenCode 1.x's native tool;
 * OpenCode runs the edit whenever it builds its tool list, and copies each description there (`createDescriptions`).
 * After each call of one of these tools OpenCode's tool list is rebuilt when a description changed since OpenCode
 * copied it; the returned descriptions' `sync` does the same for a prompt. Each renamed tool replaced is logged once.
 * Its `skill` tool also serves OpenCode's own skills that have no file (`openCodeSkills`), and
 * refuses, before oh-my-openagent's own tool runs, a skill OpenCode no longer lists although the bridge left it there
 * (`skills`, from `observeSkills`): oh-my-openagent finds its own skills itself, so OpenCode's `skill.use` policy,
 * which removes a skill from OpenCode's list, would not reach them otherwise. Each skill refused is logged once.
 * @param {{ location: { directory: string, project?: { directory: string } }, tool: ToolDomain, permission: { assert: Assert }, skill?: SkillDomain }} ctx
 * @param {Record<string, V1Tool>} tools oh-my-openagent's `tool` hook
 * @param {(message: string) => void} log
 * @param {{ skills?: SkillsSeen }} [options]
 * @returns {Promise<Descriptions>}
 */
export async function registerTools(ctx, tools, log, { skills } = {}) {
  const location = { directory: ctx.location.directory, worktree: ctx.location.project?.directory ?? ctx.location.directory };
  const assert = /** @type {Assert} */ ((input) => ctx.permission.assert(input));
  const ownSkills = tools.skill === undefined ? undefined : openCodeSkills(ctx, skillServed(tools.skill, location), log);
  const refuse = skills === undefined ? undefined : refuseRemoved(skills, log);
  const descriptions = createDescriptions(ctx, log);
  /** @type {{ name: string, tool: V1Tool, input: InputSchema, execute: Info["execute"] }[]} */
  const definitions = [];
  for (const [name, tool] of Object.entries(tools)) {
    const args = tool.args ?? {};
    /** @type {Info["execute"]} */
    const execute = async (input, context) => {
      const checked = await checkArgs(name, args, input);
      if (name === "skill" && refuse !== undefined) await refuse(checked.name);
      try {
        // The description the call leaves is oh-my-openagent's own, whatever the bridge's checks left before it.
        const call = Promise.resolve(tool.execute(checked, v1Context(context, location, assert, log))).finally(() => checks.delete(tool));
        return v2Result(await untilStopped(call, context.signal));
      } catch (error) {
        const own = name === "skill" && ownSkills !== undefined && !context.signal.aborted ? await ownSkills(checked.name, context) : undefined;
        if (own === undefined) throw error;
        return own;
      } finally {
        await descriptions.sync();
      }
    };
    definitions.push({ name, tool, input: await inputSchema(args), execute });
  }
  const before = new Set((await ctx.tool.list()).map((listed) => listed.id));
  await ctx.tool.transform((editor) => {
    for (const { name, tool, input, execute } of definitions) {
      for (const id of [name, ...renamedTools(name)]) if (editor.get(id) !== undefined) editor.remove(id);
      editor.add({ name, get description() { return descriptions.copy(name, tool); }, input, options: { codemode: false }, execute });
    }
  });
  const names = definitions.map(({ name }) => name);
  const replaced = names.filter((name) => before.has(name));
  log(`registered ${names.length} oh-my-openagent tools (replacing ${replaced.join(", ") || "none"}): ${names.join(", ")}`);
  for (const name of names) {
    for (const id of renamedTools(name)) if (before.has(id)) log(`oh-my-openagent's ${name} replaces OpenCode's ${id}, OpenCode 2's name for OpenCode 1.x's ${name} tool`);
  }
  return descriptions;
}

/**
 * Run oh-my-openagent's `tool.definition` hook over every tool OpenCode lists once the bridge has registered its
 * own, as OpenCode 1.x ran it before each model request: a description or input the hook changes replaces the
 * tool's.
 * @param {{ tool: ToolDomain }} ctx
 * @param {(input: { toolID: string }, output: { description: string, parameters: unknown }) => Promise<void>} hook
 * @param {(message: string) => void} log
 */
export async function registerToolDefinitions(ctx, hook, log) {
  /** @type {Map<string, { description: string, parameters: unknown }>} */
  const changed = new Map();
  for (const listed of await ctx.tool.list()) {
    const output = { description: listed.description, parameters: listed.input };
    await hook({ toolID: listed.id }, output);
    if (output.description !== listed.description || output.parameters !== listed.input) changed.set(listed.id, output);
  }
  if (changed.size === 0) return;
  await ctx.tool.transform((editor) => {
    for (const [id, { description, parameters }] of changed) {
      editor.update(id, (tool) => {
        tool.description = description;
        tool.input = parameters;
      });
    }
  });
  log(`oh-my-openagent rewrote the definitions of ${[...changed.keys()].join(", ")}`);
}

/**
 * Whether oh-my-openagent's `skill` tool serves a skill: it asks for the `skill` permission once it has found the
 * skill, so a check that stops at that request tells, by oh-my-openagent's own configuration (disabled skills and
 * their aliases), without loading the skill. The tool rebuilds its description whenever it runs, so a check leaves
 * the description its run built; the description from before the check stays the tool's own (`ownDescription`).
 * @param {V1Tool} skillTool @param {Location} location
 * @returns {(name: string) => Promise<boolean>}
 */
export function skillServed(skillTool, location) {
  return async (name) => {
    const before = ownDescription(skillTool);
    const found = new Error("found");
    const context = { ...location, abort: new AbortController().signal, metadata() {}, ask: async () => { throw found; } };
    try {
      await skillTool.execute({ name }, context);
    } catch (error) {
      return error === found;
    } finally {
      const left = skillTool.description;
      if (left !== before) checks.set(skillTool, { left, before });
    }
    return false;
  };
}

/**
 * The descriptions oh-my-openagent's skill tool had before the bridge's own checks of it (`skillServed`), each kept
 * while the tool still holds the description the checks left. oh-my-openagent rebuilds that description each time the
 * tool runs, and a run's rebuild also lists the skills only one agent may load, which the description it builds after
 * loading leaves out; OpenCode 1.x ran the tool only for the model's calls. A call from a session drops what is kept
 * here: the description is then oh-my-openagent's own again.
 * @type {WeakMap<V1Tool, { left: string, before: string }>}
 */
const checks = new WeakMap();

/**
 * A tool's description as oh-my-openagent has it, without what the bridge's own checks of its skill tool changed.
 * @param {V1Tool} tool
 */
export function ownDescription(tool) {
  const text = tool.description;
  const kept = checks.get(tool);
  return kept !== undefined && kept.left === text ? kept.before : text;
}

/** OpenCode 2 gives a skill with no file on disk (its own `opencode` and `report`, skills it keeps from URLs) a path under this scheme. */
const VIRTUAL_SKILL = "skill://";

/**
 * OpenCode's own skills through oh-my-openagent's `skill` tool, which replaces OpenCode's. A skill OpenCode keeps
 * without a file never reaches oh-my-openagent, which loads each host skill from its file (`hostSkills` leaves them
 * out), so a name oh-my-openagent does not serve and OpenCode lists that way is answered from OpenCode's skill domain,
 * in oh-my-openagent's skill format, after the `skill` permission check oh-my-openagent's tool makes for its own; a
 * skill oh-my-openagent serves keeps its answer. Each skill served this way is logged once.
 * @param {{ skill?: SkillDomain, permission: { assert: Assert } }} ctx
 * @param {(name: string) => Promise<boolean>} served whether oh-my-openagent serves a name (`skillServed`)
 * @param {(message: string) => void} log
 * @returns {(name: unknown, context: CallContext) => Promise<Result | undefined>} undefined when OpenCode has no such skill
 */
export function openCodeSkills(ctx, served, log) {
  /** @type {Set<string>} */
  const logged = new Set();
  return async (name, context) => {
    if (typeof name !== "string" || ctx.skill === undefined || (await served(name))) return undefined;
    const skill = (await ctx.skill.list()).data.find((item) => item.id === name && item.path.startsWith(VIRTUAL_SKILL));
    if (skill === undefined) return undefined;
    await ctx.permission.assert({ sessionID: context.sessionID, agent: context.agent, action: "skill", resources: [name], source: { type: "tool", messageID: context.messageID, id: context.id } });
    if (!logged.has(name)) {
      logged.add(name);
      log(`oh-my-openagent's skill tool serves OpenCode's own skill ${name}, which has no file oh-my-openagent could load`);
    }
    return { content: `## Skill: ${skill.name}\n\n**Base directory**: ${VIRTUAL_SKILL}${skill.id}\n\n${skill.content.trim()}` };
  };
}

/**
 * OpenCode's skill list as the bridge leaves it, against the list OpenCode serves. A transform registered after the
 * bridge's own skill registrations (Thunderkit's and oh-my-openagent's) records the skills present at that point each
 * time OpenCode builds its list; OpenCode's configuration edits run after every plugin's, so a skill its `skill.use`
 * policy denies is recorded and then missing from the served list, and so is one a later plugin removed; a skill whose
 * id a later registration took (OpenCode's own `browser`, added seconds after start) is served from another path.
 * @param {{ skill: SkillDomain & { transform: (edit: (editor: { list: () => readonly SkillInfo[] }) => void) => Promise<unknown> } }} ctx
 */
export async function observeSkills(ctx) {
  /** @type {readonly { id: string, name: string, path: string }[]} */
  let left = [];
  await ctx.skill.transform((editor) => {
    // A transform that throws would undo every registration of the plugin, so a list it cannot read is skipped.
    try {
      left = editor.list().map(({ id, name, path }) => ({ id, name, path }));
    } catch {
      // keep what was recorded last
    }
  });
  const compare = async () => {
    const served = new Map((await ctx.skill.list()).data.map((skill) => [skill.id, skill]));
    return {
      removed: left.filter((skill) => !served.has(skill.id)),
      replaced: left.flatMap((skill) => {
        const now = served.get(skill.id);
        return now !== undefined && now.path !== skill.path ? [{ id: skill.id, path: now.path }] : [];
      }),
    };
  };
  return {
    compare,
    /** Whether the bridge left a skill of this id or name in OpenCode's list and OpenCode no longer lists it. @param {string} name */
    removed: async (name) => (await compare()).removed.some((skill) => skill.id === name || skill.name === name),
  };
}

/**
 * A check that throws, as oh-my-openagent's skill tool reports a skill it cannot serve, for a skill OpenCode no longer
 * lists although the bridge left it there; each such skill is logged once.
 * @param {SkillsSeen} skills @param {(message: string) => void} log
 * @returns {(name: unknown) => Promise<void>}
 */
function refuseRemoved(skills, log) {
  /** @type {Set<string>} */
  const logged = new Set();
  return async (name) => {
    if (typeof name !== "string" || !(await skills.removed(name))) return;
    if (!logged.has(name)) {
      logged.add(name);
      log(`oh-my-openagent's skill tool refused ${name}, which OpenCode no longer lists (its skill.use policy denies it, or another plugin removed it)`);
    }
    throw new Error(`Skill "${name}" is not available: OpenCode no longer lists it (its skill.use policy denies it, or another plugin removed it), so oh-my-openagent's skill tool does not serve it.`);
  };
}
