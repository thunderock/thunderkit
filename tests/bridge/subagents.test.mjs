// @ts-check
// Child sessions and prompts for oh-my-openagent's delegation: `session.create` makes a child session with the title,
// model and permission rules given; `promptAsync` turns tool switches into the session's permission rules, selects the
// agent and model asked for, keeps the system prompt for the session's requests and admits a no-reply prompt without a
// turn; `session.abort` stops the session's work. Also: tool metadata goes to OpenCode as JSON, and oh-my-openagent
// starts without the tmux pane it would split.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSessionControl, jsonMetadata, registerPromptSystems, sessionRules, toolRules, withoutTmuxPane } from "../../opencode/bridge/subagents.js";
import { createTranscript } from "../../opencode/bridge/transcript.js";

/**
 * A plugin context recording every session call in order; sessions OpenCode knows carry the agent and model they were
 * created or selected with.
 * @param {{ fail?: string }} [options] a session call that throws
 */
function sessionContext({ fail } = {}) {
  /** @type {any[]} */
  const calls = [];
  /** @type {Record<string, any>} */
  const sessions = { ses_parent: { id: "ses_parent", agent: "Sisyphus - ultraworker", model: { providerID: "scripted", id: "m1" } } };
  /** @param {string} name @param {(input: any) => any} [answer] */
  const call = (name, answer = () => undefined) => async (/** @type {any} */ input) => {
    calls.push([name, input]);
    if (fail === name) throw new Error(`${name} refused`);
    return answer(input);
  };
  const ctx = {
    location: { directory: "/work" },
    agent: { list: async () => [{ id: "Sisyphus - ultraworker" }, { id: "explore" }] },
    session: {
      get: async (/** @type {any} */ input) => {
        if (sessions[input.sessionID] === undefined) throw new Error(`Session not found: ${input.sessionID}`);
        return sessions[input.sessionID];
      },
      create: call("create", (input) => (sessions.ses_child = { id: "ses_child", projectID: "prj", parentID: input.parentID, title: input.title, version: "2.6.6", location: { directory: "/work" }, time: { created: 5, updated: 6 }, ...(input.model ? { model: input.model } : {}) })),
      update: call("update"),
      switchAgent: call("switchAgent", (input) => { sessions[input.sessionID].agent = input.agent; }),
      switchModel: call("switchModel", (input) => { sessions[input.sessionID].model = input.model; }),
      prompt: call("prompt", () => ({ id: "msg_1" })),
      synthetic: call("synthetic", () => ({ id: "msg_2" })),
      interrupt: call("interrupt"),
    },
  };
  /** @type {string[]} */
  const logged = [];
  return { ctx, calls, logged, control: createSessionControl(ctx, createTranscript(), (message) => logged.push(message)) };
}

/** A background launch as oh-my-openagent sends it to a new child session. */
const launch = {
  path: { id: "ses_child" },
  body: { agent: "explore", model: { providerID: "scripted", modelID: "m1" }, system: "Skill: git", tools: { task: false, call_omo_agent: false, question: false, write: false, bash: true }, parts: [{ type: "text", text: "Find the notes.\n<!-- OMO_INTERNAL_INITIATOR -->" }] },
  query: { directory: "/work" },
};

test("1.x permission rules and tool switches become OpenCode 2 rules, a renamed tool's under each of its actions", () => {
  assert.deepEqual(sessionRules([{ permission: "question", action: "deny", pattern: "*" }, { permission: "bash", action: "allow", pattern: "git *" }]), [
    { action: "question", resource: "*", effect: "deny" },
    { action: "shell", resource: "git *", effect: "allow" },
  ]);
  assert.deepEqual(toolRules({ task: false, write: false, call_omo_agent: true }), [
    { action: "subagent", resource: "*", effect: "deny" },
    { action: "task", resource: "*", effect: "deny" },
    { action: "write", resource: "*", effect: "deny" },
    { action: "call_omo_agent", resource: "*", effect: "allow" },
  ]);
});

test("session.create makes a child session with the title, model and permission rules given, in the 1.x shape", async () => {
  const { control, calls, logged } = sessionContext();
  const created = await control.create({ body: { parentID: "ses_parent", title: "Find notes (@explore subagent)", permission: [{ permission: "question", action: "deny", pattern: "*" }], model: { id: "m1", providerID: "scripted", variant: "high" } }, query: { directory: "/work" } });
  assert.deepEqual(calls, [["create", { parentID: "ses_parent", title: "Find notes (@explore subagent)", model: { providerID: "scripted", id: "m1", variant: "high" }, permissions: [{ action: "question", resource: "*", effect: "deny" }] }]]);
  assert.deepEqual(created, { data: { id: "ses_child", projectID: "prj", directory: "/work", parentID: "ses_parent", title: "Find notes (@explore subagent)", version: "2.6.6", time: { created: 5, updated: 6 } } });
  assert.deepEqual(logged, ["oh-my-openagent created session ses_child under ses_parent"]);
  await control.create({ body: {}, query: { directory: "/elsewhere" } });
  assert.deepEqual(calls[1], ["create", { location: { directory: "/elsewhere" } }], "another directory goes as the session's location");
  const failing = sessionContext({ fail: "create" });
  assert.deepEqual(await failing.control.create({ body: { parentID: "ses_parent" } }), { data: undefined, error: { name: "UnknownError", data: { message: "create refused" } } });
});

test("promptAsync sets the tool switches as permission rules, selects the agent, keeps the system prompt, then prompts", async () => {
  const { control, calls, logged } = sessionContext();
  await control.create({ body: { parentID: "ses_parent", model: { id: "m1", providerID: "scripted" } } });
  calls.length = 0;
  assert.deepEqual(await control.promptAsync(launch), { data: {} });
  assert.deepEqual(calls, [
    ["update", { sessionID: "ses_child", permissions: toolRules(launch.body.tools) }],
    ["switchAgent", { sessionID: "ses_child", agent: "explore" }],
    ["prompt", { sessionID: "ses_child", text: "Find the notes.\n<!-- OMO_INTERNAL_INITIATOR -->" }],
  ], "the model is the session's own, so it is not switched");
  assert.equal(control.system("ses_child"), "Skill: git");
  /** @type {any} */ let run;
  await registerPromptSystems({ session: { hook: async (name, hook) => { assert.equal(name, "context"); run = hook; } } }, control);
  const request = { sessionID: "ses_child", system: [{ type: /** @type {const} */ ("text"), text: "OpenCode" }] };
  run(request);
  assert.deepEqual(request.system, [{ type: "text", text: "OpenCode" }, { type: "text", text: "Skill: git" }], "the system prompt joins the session's requests");
  const other = { sessionID: "ses_parent", system: [{ type: /** @type {const} */ ("text"), text: "OpenCode" }] };
  run(other);
  assert.equal(other.system.length, 1, "and no other session's");
  await control.promptAsync({ path: { id: "ses_child" }, body: { agent: "explore", parts: [{ type: "text", text: "Go on." }] } });
  assert.equal(control.system("ses_child"), undefined, "a later prompt without one clears it");
  assert.deepEqual(logged.slice(1), ["oh-my-openagent's promptAsync reaches OpenCode as a prompt"]);
});

test("promptAsync switches to another model or variant, and an agent OpenCode does not list is an error", async () => {
  const { control, calls } = sessionContext();
  await control.promptAsync({ path: { id: "ses_parent" }, body: { model: { providerID: "scripted", modelID: "m2" }, variant: "high", parts: [{ type: "text", text: "Retry on m2." }] } });
  assert.deepEqual(calls.map(([name]) => name), ["switchModel", "prompt"]);
  assert.deepEqual(calls[0][1], { sessionID: "ses_parent", model: { providerID: "scripted", id: "m2", variant: "high" } });
  calls.length = 0;
  const missing = await control.promptAsync({ path: { id: "ses_parent" }, body: { agent: "atlas", parts: [{ type: "text", text: "Hello." }] } });
  assert.deepEqual(missing, { data: undefined, error: { name: "UnknownError", data: { message: 'Agent not found: "atlas"' } } });
  assert.deepEqual(calls, [], "nothing is sent");
  assert.equal((await control.promptAsync({ path: { id: "ses_missing" }, body: { parts: [{ type: "text", text: "Hello." }] } })).error.name, "NotFoundError");
});

test("a no-reply prompt is admitted without starting a turn, as a synthetic message when every part is synthetic", async () => {
  const { control, calls, logged } = sessionContext();
  const wake = { type: "text", text: "<system-reminder>done</system-reminder>\n<!-- OMO_INTERNAL_NOREPLY -->" };
  await control.promptAsync({ path: { id: "ses_parent" }, body: { noReply: true, agent: "Sisyphus - ultraworker", parts: [wake] } });
  await control.promptAsync({ path: { id: "ses_parent" }, body: { noReply: true, parts: [{ ...wake, synthetic: true }] } });
  assert.deepEqual(calls, [
    ["prompt", { sessionID: "ses_parent", text: wake.text, resume: false }],
    ["synthetic", { sessionID: "ses_parent", text: wake.text, resume: false }],
  ]);
  assert.deepEqual(logged, ["oh-my-openagent's promptAsync reaches OpenCode as a prompt that starts no turn", "oh-my-openagent's promptAsync reaches OpenCode as a synthetic message that starts no turn"]);
});

test("session.abort stops the session's work, and a refused stop comes back as an error", async () => {
  const { control, calls, logged } = sessionContext();
  assert.deepEqual(await control.abort({ path: { id: "ses_parent" } }), { data: true });
  assert.deepEqual(calls, [["interrupt", { sessionID: "ses_parent" }]]);
  assert.deepEqual(logged, ["oh-my-openagent stopped session ses_parent"]);
  const failing = sessionContext({ fail: "interrupt" });
  assert.deepEqual(await failing.control.abort({ path: { id: "ses_parent" } }), { data: undefined, error: { name: "UnknownError", data: { message: "interrupt refused" } } });
});

test("tool metadata, permission requests and results reach OpenCode as JSON, and the after-hooks' metadata too", async () => {
  /** @type {any[]} */
  const seen = [];
  const tool = {
    get description() { return "built when read"; },
    args: {},
    execute: async (/** @type {any} */ _args, /** @type {any} */ context) => {
      context.metadata({ title: "Find notes", metadata: { category: undefined, agent: "explore" } });
      await context.ask({ permission: "skill", patterns: ["git"], metadata: { scope: undefined } });
      return { output: "done", metadata: { sessionId: "ses_child", category: undefined }, sessionID: context.sessionID };
    },
  };
  const hooks = jsonMetadata({ tool: { task: tool }, "tool.execute.after": async (/** @type {any} */ _input, /** @type {any} */ output) => { output.metadata = { ...output.metadata, category: undefined, stored: true }; } });
  const context = { sessionID: "ses_parent", metadata: (/** @type {any} */ update) => seen.push(["metadata", update]), ask: async (/** @type {any} */ request) => { seen.push(["ask", request]); } };
  const result = await hooks.tool.task.execute({}, context);
  assert.equal(hooks.tool.task.description, "built when read");
  assert.deepEqual(seen, [["metadata", { title: "Find notes", metadata: { agent: "explore" } }], ["ask", { permission: "skill", patterns: ["git"], metadata: {} }]]);
  assert.deepEqual(result, { output: "done", metadata: { sessionId: "ses_child" }, sessionID: "ses_parent" });
  const output = { title: "", output: "done", metadata: {} };
  await hooks["tool.execute.after"]({ tool: "task" }, output);
  assert.deepEqual(output.metadata, { stored: true });
});

test("oh-my-openagent starts without the tmux pane OpenCode runs in, which is restored afterwards", async () => {
  const before = process.env.TMUX_PANE;
  process.env.TMUX_PANE = "%7";
  try {
    /** @type {string[]} */
    const logged = [];
    const seen = await withoutTmuxPane(async () => process.env.TMUX_PANE, (message) => logged.push(message));
    assert.equal(seen, undefined, "hidden while it starts");
    assert.equal(process.env.TMUX_PANE, "%7", "restored");
    assert.match(logged[0], /tmux panes for child sessions are off: .*\(OpenCode runs in tmux pane %7\)/);
    await assert.rejects(withoutTmuxPane(async () => { throw new Error("load failed"); }, () => {}), /load failed/);
    assert.equal(process.env.TMUX_PANE, "%7", "restored after a failed start too");
  } finally {
    if (before === undefined) delete process.env.TMUX_PANE;
    else process.env.TMUX_PANE = before;
  }
});
