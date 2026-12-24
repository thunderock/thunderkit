// @ts-check
// The tool bridge without a host: oh-my-openagent's OpenCode 1.x tools (zod arguments, `execute(args, context)`)
// become OpenCode 2 tools with a JSON Schema input, checked arguments, an OpenCode 1.x tool context and results in
// OpenCode 2's shape; its `tool.definition` hook rewrites definitions; its `skill` tool refuses a skill OpenCode no
// longer lists although the bridge left it there. Arguments here are Standard Schema fields shaped like zod's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { INTERRUPTED, checkArgs, inputSchema, observeSkills, registerToolDefinitions, registerTools, skillServed, v1Context, v2Result } from "../../opencode/bridge/tools.js";

const SCHEMA = "https://json-schema.org/draft/2020-12/schema";

/** A required string argument, described the way zod describes one. @param {string} description */
const string = (description) => ({
  "~standard": {
    validate: (/** @type {unknown} */ value) => (typeof value === "string" ? { value } : { issues: [{ message: `Invalid input: expected string, received ${typeof value}`, path: [] }] }),
    jsonSchema: { input: () => ({ $schema: SCHEMA, type: "string", description }) },
  },
});

/** The argument made optional, or given a default. @param {any} field @param {unknown} [fallback] */
const optional = (field, fallback) => ({
  "~standard": {
    validate: (/** @type {unknown} */ value) => (value === undefined ? { value: fallback } : field["~standard"].validate(value)),
    jsonSchema: field["~standard"].jsonSchema,
  },
});

/** An argument holding a list of strings, checked asynchronously; a library without Standard JSON Schema describes it itself. */
const list = {
  "~standard": {
    validate: async (/** @type {unknown} */ value) => {
      if (!Array.isArray(value)) return { issues: [{ message: "Invalid input: expected array" }] };
      const bad = value.findIndex((item) => typeof item !== "string");
      return bad === -1 ? { value } : { issues: [{ message: "Invalid input: expected string", path: [{ key: bad }] }] };
    },
  },
  toJSONSchema: () => ({ $schema: SCHEMA, type: "array", items: { type: "string" } }),
};

/** A tool editor and domain with OpenCode 2's shape, holding the given tools. @param {any[]} initial */
function fakeTools(initial) {
  const tools = new Map(initial.map((tool) => [tool.id, tool]));
  const editor = {
    list: () => [...tools.values()],
    get: (/** @type {string} */ id) => tools.get(id),
    add: (/** @type {any} */ tool) => {
      assert.equal(tools.has(tool.name), false, `${tool.name} is added once`);
      tools.set(tool.name, Object.assign(tool, { id: tool.name }));
    },
    update: (/** @type {string} */ id, /** @type {(tool: any) => void} */ edit) => { if (tools.has(id)) edit(tools.get(id)); },
    remove: (/** @type {string} */ id) => { tools.delete(id); },
  };
  /** @type {any[]} */
  const asserted = [];
  const ctx = {
    location: { directory: "/work/sub", project: { id: "p", directory: "/work" } },
    tool: { list: async () => editor.list(), transform: async (/** @type {(editor: any) => void} */ edit) => edit(editor) },
    permission: { assert: async (/** @type {any} */ input) => { asserted.push(input); } },
  };
  return { ctx, tools, asserted };
}

/** A call context with OpenCode 2's shape; counts reads of its signal. */
function callContext() {
  const controller = new AbortController();
  const state = { signalReads: 0, progress: /** @type {any[]} */ ([]) };
  const context = {
    sessionID: "ses_1", messageID: "msg_1", agent: "build", id: "call_1",
    get signal() { state.signalReads += 1; return controller.signal; },
    progress: async (/** @type {any} */ update) => { state.progress.push(update); },
  };
  return { context, state, controller };
}

test("a tool's input is the object its arguments form: each argument's schema, required unless it may be missing", async () => {
  const schema = await inputSchema({ pattern: string("Pattern"), path: optional(string("Directory")), names: list, limit: optional(string("Limit"), "10") });
  assert.deepEqual(schema, {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Pattern" },
      path: { type: "string", description: "Directory" },
      names: { type: "array", items: { type: "string" } },
      limit: { type: "string", description: "Limit" },
    },
    required: ["pattern", "names"],
  });
  assert.deepEqual(await inputSchema({}), { type: "object", properties: {} });
});

test("a call's arguments are checked by their own schemas: defaults apply, unknown keys go, every problem is named", async () => {
  const args = { pattern: string("Pattern"), path: optional(string("Directory")), names: list, limit: optional(string("Limit"), "10") };
  assert.deepEqual(await checkArgs("glob", args, { pattern: "**/*.md", names: ["a"], extra: 1 }), { pattern: "**/*.md", names: ["a"], limit: "10" });
  await assert.rejects(checkArgs("glob", args, { pattern: 42, names: ["a", 7] }), {
    message: "The glob tool was called with invalid arguments: pattern: Invalid input: expected string, received number; names.1: Invalid input: expected string. Rewrite the input so it satisfies the tool's schema.",
  });
  await assert.rejects(checkArgs("glob", args, "**/*.md"), /The glob tool was called with invalid arguments: expected an object, received "\*\*\/\*\.md"/);
});

test("the OpenCode 1.x tool context carries the call's ids and directories, and maps metadata and ask", async () => {
  const { context, state } = callContext();
  /** @type {any[]} */
  const asserted = [];
  const v1 = v1Context(context, { directory: "/work/sub", worktree: "/work" }, async (input) => { asserted.push(input); }, () => {});
  assert.deepEqual({ ...v1, abort: undefined, metadata: undefined, ask: undefined }, {
    sessionID: "ses_1", messageID: "msg_1", agent: "build", callID: "call_1", directory: "/work/sub", worktree: "/work", abort: undefined, metadata: undefined, ask: undefined,
  });
  // Spreading read the abort signal once; it is read only on demand.
  assert.equal(state.signalReads, 1);
  assert.ok(v1.abort instanceof AbortSignal);
  v1.metadata({ title: "Searching", metadata: { sessionId: "ses_child" } });
  v1.metadata();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(state.progress, [{ sessionId: "ses_child", title: "Searching" }, {}]);
  await v1.ask({ permission: "bash", patterns: ["git status"], always: ["git *"], metadata: { command: "git status" } });
  await v1.ask({ permission: "skill", patterns: ["tk-plan"] });
  assert.deepEqual(asserted, [
    { sessionID: "ses_1", agent: "build", action: "shell", resources: ["git status"], save: ["git *"], metadata: { command: "git status" }, source: { type: "tool", messageID: "msg_1", id: "call_1" } },
    { sessionID: "ses_1", agent: "build", action: "skill", resources: ["tk-plan"], source: { type: "tool", messageID: "msg_1", id: "call_1" } },
  ]);
});

test("a progress update OpenCode refuses is reported", async () => {
  const { context } = callContext();
  context.progress = async () => { throw new Error("session ended"); };
  /** @type {string[]} */
  const logged = [];
  v1Context(context, { directory: "/work", worktree: "/work" }, async () => {}, (message) => logged.push(message)).metadata({ title: "late" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(logged, ["oh-my-openagent tool progress not shown: session ended"]);
});

test("a call's progress, permission requests and result reach OpenCode as JSON, without the fields left undefined", async () => {
  const { ctx, tools, asserted } = fakeTools([]);
  const omo = {
    task: {
      description: "Delegate",
      args: {},
      execute: async (/** @type {any} */ _args, /** @type {any} */ context) => {
        context.metadata({ title: "Find notes", metadata: { category: undefined, agent: "explore" } });
        await context.ask({ permission: "skill", patterns: ["git"], metadata: { scope: undefined } });
        return { title: "Find notes", output: "done", metadata: { sessionId: "ses_child", category: undefined } };
      },
    },
  };
  await registerTools(/** @type {any} */ (ctx), /** @type {any} */ (omo), () => {});
  const { context, state } = callContext();
  const result = await tools.get("task").execute({}, context);
  assert.deepEqual(state.progress, [{ agent: "explore", title: "Find notes" }]);
  assert.deepEqual(asserted.map((input) => input.metadata), [{}]);
  assert.deepEqual(result, { content: "done", metadata: { sessionId: "ses_child", title: "Find notes" } });
  assert.deepEqual(v2Result({ output: "x", metadata: { category: undefined } }), { content: "x" }, "metadata that holds nothing JSON keeps is left out");
});

test("an OpenCode 1.x result takes OpenCode 2's shape", () => {
  assert.deepEqual(v2Result("Found 2 file(s)"), { content: "Found 2 file(s)" });
  assert.deepEqual(v2Result(undefined), { content: "" });
  assert.deepEqual(v2Result({ title: "Task", output: "done", metadata: { sessionId: "ses_2" } }), { content: "done", metadata: { sessionId: "ses_2", title: "Task" } });
  assert.deepEqual(v2Result({ output: "see image", attachments: [{ type: "file", mime: "image/png", url: "file:///work/a.png", filename: "a.png" }, { type: "file", mime: "text/plain", url: "data:,x" }] }), {
    content: [{ type: "text", text: "see image" }, { type: "file", uri: "file:///work/a.png", mime: "image/png", name: "a.png" }, { type: "file", uri: "data:,x", mime: "text/plain" }],
  });
});

test("oh-my-openagent's tools replace OpenCode's of the same name as direct tools, with checked arguments and 1.x contexts", async () => {
  const native = { id: "glob", name: "glob", description: "OpenCode's glob", input: { type: "object" }, options: { codemode: false }, execute: async () => ({ content: "native" }) };
  const { ctx, tools, asserted } = fakeTools([native, { id: "read", name: "read", description: "OpenCode's read", input: {}, execute: async () => ({}) }]);
  /** @type {any[]} */
  const calls = [];
  let described = "first description";
  const omo = {
    glob: { args: { pattern: string("Pattern"), path: optional(string("Directory")) }, get description() { return described; }, execute: async (/** @type {any} */ args, /** @type {any} */ context) => { calls.push({ args, context }); await context.ask({ permission: "glob", patterns: [args.pattern] }); return "Found 1 file(s)\n\na.md"; } },
    look_at: { description: "Look at a file", args: { file: string("File") }, execute: async () => ({ title: "Looked", output: "an image" }) },
  };
  /** @type {string[]} */
  const logged = [];
  await registerTools(/** @type {any} */ (ctx), /** @type {any} */ (omo), (message) => logged.push(message));
  assert.deepEqual([...tools.keys()].sort(), ["glob", "look_at", "read"]);
  const glob = tools.get("glob");
  assert.notEqual(glob.execute, native.execute);
  assert.deepEqual(glob.options, { codemode: false });
  assert.deepEqual(tools.get("look_at").options, { codemode: false });
  assert.deepEqual(glob.input, { type: "object", properties: { pattern: { type: "string", description: "Pattern" }, path: { type: "string", description: "Directory" } }, required: ["pattern"] });
  // OpenCode reads the description each time it builds its list, as oh-my-openagent's may change.
  assert.equal(glob.description, "first description");
  described = "later description";
  assert.equal(glob.description, "later description");
  const { context } = callContext();
  assert.deepEqual(await glob.execute({ pattern: "*.md", extra: true }, context), { content: "Found 1 file(s)\n\na.md" });
  assert.deepEqual(calls[0].args, { pattern: "*.md" });
  assert.equal(calls[0].context.sessionID, "ses_1");
  assert.equal(calls[0].context.directory, "/work/sub");
  assert.equal(calls[0].context.worktree, "/work");
  assert.equal(asserted[0].action, "glob");
  await assert.rejects(glob.execute({ path: "docs" }, context), /The glob tool was called with invalid arguments: pattern: Invalid input: expected string, received undefined/);
  assert.equal(calls.length, 1, "an invalid call never reaches the tool");
  assert.deepEqual(await tools.get("look_at").execute({ file: "a.png" }, context), { content: "an image", metadata: { title: "Looked" } });
  assert.deepEqual(logged, ["registered 2 oh-my-openagent tools (replacing glob): glob, look_at"]);
});

test("oh-my-openagent's task replaces OpenCode's subagent, its OpenCode 2 name, and says so once", async () => {
  const subagent = { id: "subagent", name: "subagent", description: "OpenCode's subagent", input: {}, options: { codemode: false }, execute: async () => ({ content: "native" }) };
  const { ctx, tools } = fakeTools([subagent, { id: "read", name: "read", description: "OpenCode's read", input: {}, execute: async () => ({}) }]);
  /** @type {string[]} */
  const logged = [];
  await registerTools(/** @type {any} */ (ctx), /** @type {any} */ ({ task: { description: "Delegate", args: {}, execute: async () => "launched" } }), (message) => logged.push(message));
  assert.deepEqual([...tools.keys()].sort(), ["read", "task"]);
  assert.deepEqual(logged, [
    "registered 1 oh-my-openagent tools (replacing none): task",
    "oh-my-openagent's task replaces OpenCode's subagent, OpenCode 2's name for OpenCode 1.x's task tool",
  ]);
  const without = fakeTools([subagent]);
  await registerTools(/** @type {any} */ (without.ctx), /** @type {any} */ ({ look_at: { description: "Look", args: {}, execute: async () => "seen" } }), () => {});
  assert.ok(without.tools.has("subagent"), "without oh-my-openagent's task, OpenCode's subagent stays");
});

test("a call the user stops ends as an error at once, whether or not the tool hears the stop", async () => {
  const { ctx, tools } = fakeTools([]);
  /** @type {AbortSignal[]} */
  const heard = [];
  const omo = {
    // Never settles and never reads its abort signal.
    deaf: { description: "Wait", args: {}, execute: () => new Promise(() => {}) },
    // Reads its abort signal and stops with its own error, later than the stop.
    listening: { description: "Wait", args: {}, execute: (/** @type {any} */ _args, /** @type {any} */ context) => new Promise((_resolve, reject) => { heard.push(context.abort); context.abort.addEventListener("abort", () => setTimeout(() => reject(new Error("stopped by the tool")), 50)); }) },
    quick: { description: "Answer", args: {}, execute: async () => "done" },
  };
  await registerTools(/** @type {any} */ (ctx), /** @type {any} */ (omo), () => {});
  for (const name of ["deaf", "listening"]) {
    const { context, controller, state } = callContext();
    const running = tools.get(name).execute({}, context);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(state.signalReads >= 1, `${name}: the call takes part in OpenCode's cooperative stop`);
    controller.abort();
    await assert.rejects(running, (/** @type {any} */ error) => error.message === INTERRUPTED, `${name} ends as an error`);
  }
  assert.equal(heard.length, 1);
  const { context, controller } = callContext();
  const answered = await tools.get("quick").execute({}, context);
  controller.abort();
  assert.deepEqual(answered, { content: "done" });
  const stopped = callContext();
  stopped.controller.abort();
  await assert.rejects(tools.get("quick").execute({}, stopped.context), /Tool execution interrupted/, "a call stopped before it ran ends as an error");
});

test("oh-my-openagent's tool.definition hook rewrites the definitions it changes", async () => {
  const { ctx, tools } = fakeTools([
    { id: "todowrite", name: "todowrite", description: "Write todos", input: { type: "object" } },
    { id: "read", name: "read", description: "Read a file", input: { type: "object" } },
  ]);
  /** @type {string[]} */
  const seen = [];
  const hook = async (/** @type {{ toolID: string }} */ input, /** @type {{ description: string, parameters: unknown }} */ output) => {
    seen.push(input.toolID);
    if (input.toolID === "todowrite") output.description = "Write todos, one in progress at a time";
  };
  /** @type {string[]} */
  const logged = [];
  await registerToolDefinitions(/** @type {any} */ (ctx), hook, (message) => logged.push(message));
  assert.deepEqual(seen, ["todowrite", "read"]);
  assert.equal(tools.get("todowrite").description, "Write todos, one in progress at a time");
  assert.deepEqual(tools.get("todowrite").input, { type: "object" });
  assert.equal(tools.get("read").description, "Read a file");
  assert.deepEqual(logged, ["oh-my-openagent rewrote the definitions of todowrite"]);
  logged.length = 0;
  await registerToolDefinitions(/** @type {any} */ (ctx), async () => {}, (message) => logged.push(message));
  assert.deepEqual(logged, []);
});

test("oh-my-openagent serves a skill when its skill tool reaches the permission request for it", async () => {
  /** @type {any[]} */
  const contexts = [];
  const skillTool = {
    description: "Load a skill",
    execute: async (/** @type {{ name: string }} */ args, /** @type {any} */ context) => {
      contexts.push(context);
      if (args.name === "missing") throw new Error(`Skill or command "${args.name}" not found`);
      if (args.name === "publish") return "a command's template";
      await context.ask({ permission: "skill", patterns: [args.name], always: [args.name], metadata: { skill: args.name } });
      return `## Skill: ${args.name}`;
    },
  };
  const served = skillServed(/** @type {any} */ (skillTool), { directory: "/work", worktree: "/work" });
  assert.equal(await served("ulw-plan"), true);
  assert.equal(await served("missing"), false);
  assert.equal(await served("publish"), false);
  assert.equal(contexts[0].directory, "/work");
  assert.ok(contexts[0].abort instanceof AbortSignal);
});

test("oh-my-openagent's skill tool answers for OpenCode's own skills without a file, after the skill permission check; its own skills keep their answers", async () => {
  const skillTool = {
    description: "Load a skill",
    args: { name: string("The skill") },
    execute: async (/** @type {{ name: string }} */ args, /** @type {any} */ context) => {
      if (args.name !== "browser" && args.name !== "security-review") throw new Error(`Skill or command "${args.name}" not found.`);
      await context.ask({ permission: "skill", patterns: [args.name], always: [args.name], metadata: { skill: args.name } });
      if (args.name === "security-review") throw new Error("Failed to load skill security-review");
      return "## Skill: browser\n\n**Base directory**: /omo/skills/browser\n\noh-my-openagent's browser";
    },
  };
  const { ctx, tools, asserted } = fakeTools([{ id: "skill", description: "OpenCode's skill tool", input: { type: "object", properties: {} } }]);
  const skills = [
    { id: "opencode", name: "opencode", description: "OpenCode itself", path: "skill://opencode/SKILL.md", content: "\n# OpenCode\n\nHow to use OpenCode.\n" },
    { id: "browser", name: "browser", description: "OpenCode's browser", path: "skill://browser/SKILL.md", content: "OpenCode's in-app browser" },
    { id: "security-review", name: "security-review", description: "OpenCode's copy", path: "skill://security-review/SKILL.md", content: "OpenCode's copy of the review skill" },
    { id: "tk-plan", name: "tk-plan", description: "Thunderkit's plan", path: "/pkg/skills/tk-plan/SKILL.md", content: "Plan." },
  ];
  /** @type {string[]} */
  const logged = [];
  await registerTools({ ...ctx, skill: { list: async () => ({ data: skills }) } }, /** @type {any} */ ({ skill: skillTool }), (message) => logged.push(message));
  const run = (/** @type {string} */ name) => tools.get("skill").execute({ name }, callContext().context);
  assert.deepEqual(await run("opencode"), { content: "## Skill: opencode\n\n**Base directory**: skill://opencode\n\n# OpenCode\n\nHow to use OpenCode." });
  assert.deepEqual(asserted.at(-1), { sessionID: "ses_1", agent: "build", action: "skill", resources: ["opencode"], source: { type: "tool", messageID: "msg_1", id: "call_1" } }, "the skill permission is checked as for oh-my-openagent's own");
  assert.equal(logged.filter((line) => line === "oh-my-openagent's skill tool serves OpenCode's own skill opencode, which has no file oh-my-openagent could load").length, 1);
  await run("opencode");
  assert.equal(logged.filter((line) => line.includes("serves OpenCode's own skill opencode")).length, 1, "logged once per skill");
  assert.deepEqual(await run("browser"), { content: "## Skill: browser\n\n**Base directory**: /omo/skills/browser\n\noh-my-openagent's browser" }, "oh-my-openagent's own skill keeps priority over OpenCode's of that name");
  await assert.rejects(run("security-review"), /Failed to load skill security-review/, "a skill oh-my-openagent serves keeps its own outcome, a failure included");
  await assert.rejects(run("tk-plan"), /Skill or command "tk-plan" not found/, "a skill with a file stays oh-my-openagent's to serve or refuse");
  await assert.rejects(run("missing"), /Skill or command "missing" not found/);
  const denying = fakeTools([]);
  const deny = { ...denying.ctx, permission: { assert: async () => { throw new Error("Permission denied: skill"); } }, skill: { list: async () => ({ data: skills }) } };
  await registerTools(deny, /** @type {any} */ ({ skill: skillTool }), () => {});
  await assert.rejects(denying.tools.get("skill").execute({ name: "opencode" }, callContext().context), /Permission denied: skill/, "a denied skill stays denied");
});

test("oh-my-openagent's skill tool refuses a skill the bridge left in OpenCode's list once OpenCode no longer lists it, before its own tool runs", async () => {
  /** @type {string[]} */
  const ran = [];
  const skillTool = {
    description: "Load a skill",
    args: { name: string("The skill") },
    execute: async (/** @type {{ name: string }} */ args) => {
      ran.push(args.name);
      return `## Skill: ${args.name}`;
    },
  };
  /** @type {{ id: string, name: string, path: string, content: string }[]} */
  let left = [
    { id: "ulw-plan", name: "ulw-plan", path: "/omo/skills/ulw-plan/SKILL.md", content: "Plan." },
    { id: "ulw-research", name: "ulw-research", path: "/omo/skills/ulw-research/SKILL.md", content: "Research." },
    { id: "browser", name: "browser", path: "/omo/skills/browser/SKILL.md", content: "Browse." },
  ];
  /** @type {any[]} */
  let served = [];
  /** @type {((editor: any) => void)[]} */
  const transforms = [];
  const { ctx, tools } = fakeTools([]);
  const skill = { list: async () => ({ data: served }), transform: async (/** @type {(editor: any) => void} */ edit) => { transforms.push(edit); } };
  const seen = await observeSkills({ ...ctx, skill });
  // OpenCode builds its list: the bridge's skills are there when the observer runs; a policy edit after it removes
  // ulw-plan, and OpenCode's own browser, registered later, takes that id.
  transforms.forEach((edit) => edit({ list: () => left }));
  served = [left[1], { id: "browser", name: "browser", path: "skill://browser/SKILL.md", content: "OpenCode's browser" }];
  assert.deepEqual(await seen.compare(), { removed: [{ id: "ulw-plan", name: "ulw-plan", path: "/omo/skills/ulw-plan/SKILL.md" }], replaced: [{ id: "browser", path: "skill://browser/SKILL.md" }] });
  /** @type {string[]} */
  const logged = [];
  await registerTools({ ...ctx, skill }, /** @type {any} */ ({ skill: skillTool }), (message) => logged.push(message), { skills: seen });
  const run = (/** @type {string} */ name) => tools.get("skill").execute({ name }, callContext().context);
  await assert.rejects(run("ulw-plan"), /Skill "ulw-plan" is not available: OpenCode no longer lists it \(its skill\.use policy denies it, or another plugin removed it\)/);
  await assert.rejects(run("ulw-plan"));
  assert.deepEqual(ran, [], "oh-my-openagent's own tool never runs for it");
  assert.equal(logged.filter((line) => line === "oh-my-openagent's skill tool refused ulw-plan, which OpenCode no longer lists (its skill.use policy denies it, or another plugin removed it)").length, 1, "logged once");
  assert.deepEqual(await run("ulw-research"), { content: "## Skill: ulw-research" });
  assert.deepEqual(await run("browser"), { content: "## Skill: browser" }, "a skill another source holds is still oh-my-openagent's to serve");
  assert.deepEqual(await run("hyperplan"), { content: "## Skill: hyperplan" }, "a skill OpenCode never listed is outside the check");
  left = [];
  transforms.forEach((edit) => edit({ list: () => { throw new Error("no list"); } }));
  assert.equal(await seen.removed("ulw-plan"), true, "a list the observer cannot read leaves what it recorded");
});
