// @ts-check
// Child sessions and prompts for oh-my-openagent's delegation: `session.create` makes a child session with the title,
// model and permission rules given; `promptAsync` turns tool switches into the session's permission rules, selects the
// agent and model asked for, keeps the system prompt for the session's requests, sends file parts as attachments and
// admits a no-reply prompt without a turn; `prompt` answers once the session's run ended, with its reply;
// `session.abort` stops the session's work; a deleted session's kept system prompt goes. Also: oh-my-openagent starts
// without the tmux pane it would split.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSessionControl, forgetDeletedSessions, registerPromptSystems, sessionRules, toolRules, v1Rules, v2Prompt, withoutTmuxPane } from "../../opencode/bridge/subagents.js";
import { createTranslator } from "../../opencode/bridge/events.js";
import { createTranscript } from "../../opencode/bridge/transcript.js";
import { v1Client } from "../../opencode/bridge/v1-input.js";

/**
 * A plugin context recording every session call in order; sessions OpenCode knows carry the agent and model they were
 * created or selected with. `run` plays a session's run when the bridge waits for it, recording its 1.x events.
 * @param {{ fail?: string, run?: (sessionID: string, transcript: ReturnType<typeof createTranscript>) => unknown, catchUpMs?: number }} [options] a session call that throws
 */
function sessionContext({ fail, run, catchUpMs } = {}) {
  /** @type {any[]} */
  const calls = [];
  /** @type {Record<string, any>} */
  const sessions = { ses_parent: { id: "ses_parent", agent: "Sisyphus - ultraworker", model: { providerID: "scripted", id: "m1" } } };
  const transcript = createTranscript();
  /** @param {string} name @param {(input: any) => any} [answer] */
  const call = (name, answer = () => undefined) => async (/** @type {any} */ input) => {
    calls.push([name, input]);
    if (fail === name) throw new Error(`${name} refused`);
    return answer(input);
  };
  const ctx = {
    location: { directory: "/work" },
    agent: { list: async () => [{ id: "Sisyphus - ultraworker" }, { id: "explore" }, { id: "multimodal-looker" }] },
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
      wait: call("wait", (input) => run?.(input.sessionID, transcript)),
    },
  };
  /** @type {string[]} */
  const logged = [];
  return { ctx, calls, logged, transcript, control: createSessionControl(ctx, transcript, (message) => logged.push(message), catchUpMs === undefined ? {} : { catchUpMs }) };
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

test("OpenCode 2 session rules come back as the 1.x rules they were made from, under 1.x names", () => {
  const rules = [
    { permission: "task", pattern: "*", action: "deny" },
    { permission: "bash", pattern: "git *", action: "allow" },
    { permission: "apply_patch", pattern: "*", action: "ask" },
    { permission: "question", pattern: "*", action: "deny" },
    { permission: "*", pattern: "*.env", action: "deny" },
  ];
  assert.deepEqual(v1Rules(sessionRules(rules)), rules);
  assert.deepEqual(v1Rules([{ action: "subagent", resource: "*", effect: "allow" }, { action: "task", resource: "*", effect: "deny" }]), [
    { permission: "task", pattern: "*", action: "allow" },
    { permission: "task", pattern: "*", action: "deny" },
  ], "rules that differ stay two");
  assert.deepEqual(v1Rules([{ action: "shell", resource: "*", effect: "deny" }]), [{ permission: "bash", pattern: "*", action: "deny" }]);
});

/**
 * OpenCode 2's session domain as oh-my-openagent's child sessions use it: sessions keep the permission rules set when
 * they are created and when they are updated, and each change is published as OpenCode 2 publishes it
 * (`session.created` with the rules, `session.permissions`).
 */
function openCodeSessions() {
  /** @type {any[]} */
  const published = [];
  /** @type {Record<string, any>} */
  const sessions = { ses_parent: { id: "ses_parent", projectID: "prj", slug: "parent", agent: "Sisyphus - ultraworker", version: "2.6.6", location: { directory: "/work" }, time: { created: 1, updated: 1 } } };
  let clock = 1;
  const ctx = {
    location: { directory: "/work" },
    agent: { list: async () => [{ id: "Sisyphus - ultraworker" }, { id: "explore" }] },
    session: {
      get: async (/** @type {any} */ { sessionID }) => {
        if (sessions[sessionID] === undefined) throw new Error(`Session not found: ${sessionID}`);
        return structuredClone(sessions[sessionID]);
      },
      list: async () => Object.values(sessions).map((session) => structuredClone(session)),
      create: async (/** @type {any} */ input) => {
        clock += 1;
        const data = { sessionID: "ses_child", projectID: "prj", slug: "child", parentID: input.parentID, title: input.title, version: "2.6.6", location: { directory: "/work" }, ...(input.permissions === undefined ? {} : { permissions: input.permissions }) };
        published.push({ type: "session.created", created: clock, data });
        const { sessionID, ...rest } = data;
        sessions.ses_child = { id: sessionID, ...rest, time: { created: clock, updated: clock } };
        return structuredClone(sessions.ses_child);
      },
      update: async (/** @type {any} */ { sessionID, permissions }) => {
        clock += 1;
        sessions[sessionID].permissions = permissions;
        published.push({ type: "session.permissions", created: clock, data: { sessionID, permissions } });
      },
      switchAgent: async () => undefined,
      prompt: async () => ({ id: "msg_1" }),
    },
  };
  return { ctx, published };
}

test("a session's permission rules reach oh-my-openagent as OpenCode 1.19.6 carried them: in session.get, session.list, session.created and session.updated", async () => {
  const { ctx, published } = openCodeSessions();
  const transcript = createTranscript();
  const translate = createTranslator({ directory: "/work", worktree: "/work" });
  /** @type {any[]} */
  const seen = [];
  // The bridge's event path: OpenCode's events become 1.x events, recorded in the transcript before oh-my-openagent sees them.
  const deliver = () => {
    for (const event of published.splice(0)) {
      for (const v1 of translate(event)) {
        transcript.record(v1);
        seen.push(v1);
      }
    }
  };
  const client = v1Client(ctx, transcript, () => {});
  const get = async () => (await client.session.get({ path: { id: "ses_child" } })).data;
  const denyTask = [{ permission: "task", pattern: "*", action: "deny" }];
  const created = await client.session.create({ body: { parentID: "ses_parent", title: "Find notes (@explore subagent)", permission: denyTask } });
  assert.deepEqual(created.data.permission, denyTask, "session.create answers with the session's rules");
  deliver();
  assert.deepEqual(seen.map((event) => [event.type, event.properties.info.permission]), [["session.created", denyTask]]);
  assert.deepEqual((await get()).permission, denyTask);
  // A prompt's tool switches replace the session's rules, as on 1.19.6, and session.updated carries them.
  await client.session.promptAsync({ path: { id: "ses_child" }, body: { tools: { task: false }, parts: [{ type: "text", text: "Find the notes." }] } });
  assert.deepEqual((await get()).permission, denyTask);
  deliver();
  assert.deepEqual(seen.slice(1).map((event) => [event.type, event.properties.info.permission]), [["session.updated", denyTask]]);
  const switched = [{ permission: "task", pattern: "*", action: "allow" }, { permission: "bash", pattern: "*", action: "deny" }];
  await client.session.promptAsync({ path: { id: "ses_child" }, body: { tools: { task: true, bash: false }, parts: [{ type: "text", text: "Go on." }] } });
  assert.deepEqual((await get()).permission, switched, "session.get reads OpenCode's rules, also before the event that carries them arrives");
  deliver();
  assert.deepEqual(seen.at(-1).properties.info.permission, switched);
  assert.deepEqual((await get()).permission, switched);
  const listed = (await client.session.list()).data;
  assert.deepEqual(listed.find((/** @type {any} */ session) => session.id === "ses_child").permission, switched);
  // A session without session rules carries none, as on 1.19.6.
  assert.equal("permission" in listed.find((/** @type {any} */ session) => session.id === "ses_parent"), false);
  assert.equal("permission" in (await client.session.get({ path: { id: "ses_parent" } })).data, false);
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

test("a prompt's file parts go to OpenCode as attachments under their names, file and data URLs alike", async () => {
  const { control, calls, logged } = sessionContext();
  const pasted = "data:image/png;base64,iVBORw0KGgo=";
  const parts = [
    { type: "text", text: "Analyze these files/images." },
    { type: "file", mime: "image/png", url: "file:///work/pixel.png", filename: "pixel.png" },
    { type: "file", mime: "image/png", url: pasted, filename: "clipboard-image.png" },
  ];
  assert.deepEqual(await control.promptAsync({ path: { id: "ses_parent" }, body: { parts } }), { data: {} });
  assert.deepEqual(calls, [["prompt", { sessionID: "ses_parent", text: "Analyze these files/images.", files: [{ uri: "file:///work/pixel.png", name: "pixel.png" }, { uri: pasted, name: "clipboard-image.png" }] }]]);
  assert.deepEqual(logged, ["oh-my-openagent's promptAsync reaches OpenCode as a prompt with attachments"]);
  assert.deepEqual(v2Prompt([{ type: "text", text: "x", synthetic: true }, { type: "file", url: pasted, synthetic: true }]), { text: "x", files: [{ uri: pasted }], synthetic: false }, "a prompt with files never goes as a synthetic message, which takes none");
  assert.equal(v2Prompt([{ type: "file", url: pasted }, { type: "subtask", agent: "explore" }]), undefined);
});

test("a synchronous prompt is sent as promptAsync sends it, waits for the session's run and answers with the reply to it", async () => {
  // The child's run as the bridge's events record it: the prompt, then the reply to it.
  const run = (/** @type {string} */ sessionID, /** @type {any} */ transcript) => {
    transcript.record({ type: "message.updated", properties: { info: { id: "msg_1", sessionID, role: "user" } } });
    transcript.record({ type: "message.updated", properties: { info: { id: "msg_9", sessionID, role: "assistant", parentID: "msg_1", providerID: "scripted", modelID: "m1" } } });
    transcript.record({ type: "message.part.updated", properties: { part: { id: "prt_9", sessionID, messageID: "msg_9", type: "text", text: "LOOKED: one red pixel." } } });
  };
  const { control, calls, logged } = sessionContext({ run });
  await control.create({ body: { parentID: "ses_parent", title: "look_at: colour" } });
  calls.length = 0;
  // look_at's prompt to the child session it created.
  const look = { path: { id: "ses_child" }, body: { agent: "multimodal-looker", tools: { task: false, call_omo_agent: false, look_at: false, read: false }, parts: [{ type: "text", text: "Analyze this file/image." }, { type: "file", mime: "image/png", url: "file:///work/pixel.png", filename: "pixel.png" }] } };
  const answer = await control.prompt(look);
  assert.deepEqual(calls.map(([name]) => name), ["update", "switchAgent", "prompt", "wait"]);
  assert.deepEqual(calls[2][1], { sessionID: "ses_child", text: "Analyze this file/image.", files: [{ uri: "file:///work/pixel.png", name: "pixel.png" }] });
  assert.deepEqual(calls[3][1], { sessionID: "ses_child" });
  assert.deepEqual(answer, { data: { info: { id: "msg_9", sessionID: "ses_child", role: "assistant", parentID: "msg_1", providerID: "scripted", modelID: "m1" }, parts: [{ id: "prt_9", sessionID: "ses_child", messageID: "msg_9", type: "text", text: "LOOKED: one red pixel." }] } });
  assert.equal(logged.at(-1), "oh-my-openagent's prompt to session ses_child answered after its run, with reply msg_9");
  calls.length = 0;
  assert.deepEqual(await control.prompt({ path: { id: "ses_parent" }, body: { noReply: true, parts: [{ type: "text", text: "Noted." }] } }), { data: {} });
  assert.deepEqual(calls, [["prompt", { sessionID: "ses_parent", text: "Noted.", resume: false }]], "a no-reply prompt starts no run to wait for");
  const failing = sessionContext({ fail: "wait" });
  assert.deepEqual(await failing.control.prompt({ path: { id: "ses_parent" }, body: { parts: [{ type: "text", text: "Go on." }] } }), { data: undefined, error: { name: "UnknownError", data: { message: "wait refused" } } });
});

/** @param {number} ms */
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** How a pending call ends within `ms`: its value, its rejection, or "still waiting". @param {Promise<unknown>} call @param {number} ms */
const within = (call, ms) => Promise.race([call.then((value) => ({ value }), (error) => ({ error })), pause(ms).then(() => "still waiting")]);

test("a synchronous prompt stops waiting once oh-my-openagent's signal aborts, rejecting with the signal's reason, and one already aborted is not sent", async () => {
  // OpenCode's wait does not return: the child's run goes on past look_at's timeout.
  const { control, calls, logged } = sessionContext({ run: () => new Promise(() => {}) });
  const controller = new AbortController();
  const timedOut = new Error("prompt timed out after 120000ms");
  const pending = control.prompt({ path: { id: "ses_parent" }, body: { parts: [{ type: "text", text: "Analyze this file/image." }] }, signal: controller.signal });
  await pause(50);
  assert.deepEqual(calls.map(([name]) => name), ["prompt", "wait"], "the prompt went out and the bridge waits for its run");
  controller.abort(timedOut);
  assert.deepEqual(await within(pending, 500), { error: timedOut }, "the call ends as the 1.x client's request did, with the signal's reason");
  assert.equal(logged.at(-1), "oh-my-openagent's prompt to session ses_parent stopped waiting: its signal aborted (prompt timed out after 120000ms)");
  assert.ok(!calls.some(([name]) => name === "interrupt"), "the session's run is left to go on");
  calls.length = 0;
  const early = await within(control.prompt({ path: { id: "ses_parent" }, body: { parts: [{ type: "text", text: "Too late." }] }, signal: AbortSignal.abort() }), 500);
  assert.equal(/** @type {any} */ (early).error?.name, "AbortError");
  assert.deepEqual(calls, [], "a prompt whose signal has already aborted is not sent");
});

test("a synchronous answer waits until the transcript, which can trail OpenCode's wait, holds the run's final message", async () => {
  // OpenCode's wait returns while the bridge's events still carry the run: the prompt and a first step are recorded,
  // the final reply and the session's idle arrive later.
  const run = (/** @type {string} */ sessionID, /** @type {any} */ transcript) => {
    transcript.record({ type: "session.status", properties: { sessionID, status: { type: "busy" } } });
    transcript.record({ type: "message.updated", properties: { info: { id: "msg_1", sessionID, role: "user" } } });
    transcript.record({ type: "message.updated", properties: { info: { id: "msg_8", sessionID, role: "assistant", parentID: "msg_1" } } });
    setTimeout(() => {
      transcript.record({ type: "message.updated", properties: { info: { id: "msg_9", sessionID, role: "assistant", parentID: "msg_1" } } });
      transcript.record({ type: "message.part.updated", properties: { part: { id: "prt_9", sessionID, messageID: "msg_9", type: "text", text: "EXPLORE-SYNC-RESULT: notes/a.md" } } });
      transcript.record({ type: "session.status", properties: { sessionID, status: { type: "idle" } } });
    }, 150);
  };
  const { control, logged } = sessionContext({ run });
  const answer = await within(control.prompt({ path: { id: "ses_parent" }, body: { parts: [{ type: "text", text: "Find the notes." }] } }), 2000);
  assert.deepEqual(answer, { value: { data: { info: { id: "msg_9", sessionID: "ses_parent", role: "assistant", parentID: "msg_1" }, parts: [{ id: "prt_9", sessionID: "ses_parent", messageID: "msg_9", type: "text", text: "EXPLORE-SYNC-RESULT: notes/a.md" }] } } });
  assert.equal(logged.at(-1), "oh-my-openagent's prompt to session ses_parent answered after its run, with reply msg_9");
  // A transcript that never records the run's end holds the answer only up to the limit, and the bridge says so.
  const stuck = sessionContext({ run: (sessionID, transcript) => transcript.record({ type: "session.status", properties: { sessionID, status: { type: "busy" } } }), catchUpMs: 100 });
  assert.deepEqual(await within(stuck.control.prompt({ path: { id: "ses_parent" }, body: { parts: [{ type: "text", text: "Find the notes." }] } }), 2000), { value: { data: {} } });
  assert.ok(stuck.logged.includes("oh-my-openagent's prompt to session ses_parent: the transcript had not recorded the end of its run within 100 ms"));
});

test("a deleted session's kept system prompt goes once oh-my-openagent's hook has seen the deletion", async () => {
  const { control } = sessionContext();
  await control.create({ body: { parentID: "ses_parent" } });
  await control.promptAsync(launch);
  /** @type {any[]} */
  const seen = [];
  const hook = forgetDeletedSessions(async ({ event }) => { seen.push([event.type, control.system("ses_child")]); }, control);
  await hook({ event: { type: "session.idle", properties: { sessionID: "ses_child" } } });
  await hook({ event: { type: "session.deleted", properties: { info: { id: "ses_parent" } } } });
  assert.equal(control.system("ses_child"), "Skill: git", "another session's deletion leaves it");
  await hook({ event: { type: "session.deleted", properties: { info: { id: "ses_child" } } } });
  assert.equal(control.system("ses_child"), undefined);
  assert.deepEqual(seen, [["session.idle", "Skill: git"], ["session.deleted", "Skill: git"], ["session.deleted", "Skill: git"]], "the hook sees the deletion first");
  await control.promptAsync(launch);
  const failing = forgetDeletedSessions(async () => { throw new Error("hook failed"); }, control);
  await assert.rejects(failing({ event: { type: "session.deleted", properties: { info: { id: "ses_child" } } } }), /hook failed/);
  assert.equal(control.system("ses_child"), undefined, "also when the hook fails");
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
