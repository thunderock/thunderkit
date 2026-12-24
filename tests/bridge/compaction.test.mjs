// @ts-check
// Compaction for oh-my-openagent: its compaction context joins OpenCode's compaction request, its `summarize` calls run
// OpenCode's compaction and answer once the run ended, and a compaction it asked for automatically continues the
// session (unless its autocontinue hook says no) before its event hook hears `session.compacted`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CONTINUE_TEXT, createCompaction, registerCompacting } from "../../opencode/bridge/compaction.js";
import { createTranscript } from "../../opencode/bridge/transcript.js";
import { v1Client } from "../../opencode/bridge/v1-input.js";

/** The request OpenCode's compaction hook gets: the agent's system text and the conversation, before its own instruction. */
const compactionRequest = () => ({
  sessionID: "ses_a",
  agent: "build",
  model: { providerID: "scripted", id: "m1" },
  system: [{ type: "text", text: "You are an AI agent running in OpenCode." }],
  messages: [
    { id: "msg_1", role: "user", content: [{ type: "text", text: "Plan the parser." }] },
    { id: "msg_2", role: "assistant", content: [{ type: "text", text: "Planned." }] },
  ],
  options: {},
  tools: {},
});

/** A plugin context whose session domain records what the bridge asks of it, in order. */
function sessionContext() {
  /** @type {any[]} */
  const calls = [];
  /** @type {Map<string, (request: any) => unknown>} */
  const hooks = new Map();
  return {
    calls,
    hooks,
    ctx: {
      session: {
        hook: async (/** @type {string} */ name, /** @type {(request: any) => unknown} */ handler) => void hooks.set(name, handler),
        compact: async (/** @type {any} */ input) => {
          calls.push({ compact: input });
          if (input.sessionID === "ses_unknown") throw new Error("Session not found: ses_unknown");
          return { data: { id: "msg_compaction", sessionID: input.sessionID, type: "compaction", payload: {}, delivery: "steer" } };
        },
        wait: async (/** @type {any} */ input) => void calls.push({ wait: input }),
        synthetic: async (/** @type {any} */ input) => {
          calls.push({ synthetic: input });
          return { data: { id: "msg_continue" } };
        },
      },
    },
  };
}

/** A transcript holding a `build` session's prompt and its reply on `scripted/m1`. */
/** A transcript holding a prompt and its reply, on the given variant of the scripted model. @param {string} [variant] */
function transcriptWithReply(variant) {
  const transcript = createTranscript();
  const chosen = variant === undefined ? {} : { variant };
  transcript.record({ type: "message.updated", properties: { info: { id: "msg_1", sessionID: "ses_a", role: "user", agent: "build", model: { providerID: "scripted", modelID: "m1", ...chosen } } } });
  transcript.record({ type: "message.updated", properties: { info: { id: "msg_2", sessionID: "ses_a", role: "assistant", agent: "build", mode: "build", providerID: "scripted", modelID: "m1", ...chosen, parentID: "msg_1" } } });
  return transcript;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

test("oh-my-openagent's compaction context joins OpenCode's compaction request as one user message after the conversation", async () => {
  const { ctx, hooks } = sessionContext();
  /** @type {string[]} */
  const logs = [];
  /** @type {any[]} */
  const inputs = [];
  await registerCompacting(ctx, async (input, output) => {
    inputs.push(input);
    output.context.push("## 1. User Requests\n- keep them", "### Active/Recent Delegated Sessions\n- explore");
  }, (line) => logs.push(line));
  const request = compactionRequest();
  await hooks.get("compaction")?.(request);
  assert.deepEqual(inputs, [{ sessionID: "ses_a" }]);
  assert.equal(request.messages.length, 3, "the conversation is kept and one message is added");
  assert.deepEqual(request.messages.slice(0, 2), compactionRequest().messages);
  assert.deepEqual(request.messages[2], { role: "user", content: [{ type: "text", text: "## 1. User Requests\n- keep them\n\n### Active/Recent Delegated Sessions\n- explore" }] });
  assert.deepEqual(request.system, compactionRequest().system, "the system text is left as it was");
  assert.ok(logs.includes("oh-my-openagent's context joined the compaction request of session ses_a"), logs.join("\n"));
});

test("a compaction hook that adds no context leaves the request alone, and a prompt it sets is reported once, not used", async () => {
  const { ctx, hooks } = sessionContext();
  /** @type {string[]} */
  const logs = [];
  await registerCompacting(ctx, async (_input, output) => {
    output.context.push("   ");
    output.prompt = "Summarize in one line.";
  }, (line) => logs.push(line));
  for (let round = 0; round < 2; round += 1) {
    const request = compactionRequest();
    await hooks.get("compaction")?.(request);
    assert.deepEqual(request, compactionRequest());
  }
  assert.equal(logs.filter((line) => line.startsWith("oh-my-openagent's compaction prompt not used")).length, 1, logs.join("\n"));
  const none = sessionContext();
  await registerCompacting(none.ctx, undefined, () => {});
  assert.equal(none.hooks.size, 0, "without the hook nothing is registered");
});

test("summarize compacts the session through session.compact, waits for the run and answers true; a refusal is answered as an error", async () => {
  const { ctx, calls } = sessionContext();
  /** @type {string[]} */
  const logs = [];
  const compaction = createCompaction(ctx, transcriptWithReply(), (line) => logs.push(line));
  const client = v1Client(ctx, createTranscript(), () => {}, { compaction, sessions: /** @type {any} */ ({}) });
  assert.equal(client.session.summarize, compaction.summarize, "the 1.x client serves session.summarize");
  const answer = await compaction.summarize({ path: { id: "ses_a" }, body: { providerID: "scripted", modelID: "m1" }, query: { directory: "/work" } });
  assert.deepEqual(answer, { data: true });
  assert.deepEqual(calls, [{ compact: { sessionID: "ses_a" } }, { wait: { sessionID: "ses_a" } }]);
  assert.ok(logs.includes("oh-my-openagent's summarize of session ses_a runs as OpenCode's compaction msg_compaction"), logs.join("\n"));
  const refused = await compaction.summarize({ path: { id: "ses_unknown" }, body: { auto: true } });
  assert.equal(refused.error?.name, "UnknownError");
  assert.match(String(refused.error?.data.message), /Session not found/);
  assert.ok(logs.some((line) => line.startsWith("oh-my-openagent's summarize of session ses_unknown failed")), logs.join("\n"));
});

test("a summarize that names another model than the session's is compacted with the session's model, and the bridge says so once", async () => {
  const { ctx } = sessionContext();
  /** @type {string[]} */
  const logs = [];
  const compaction = createCompaction(ctx, transcriptWithReply(), (line) => logs.push(line));
  await compaction.summarize({ path: { id: "ses_a" }, body: { providerID: "other", modelID: "big" } });
  await compaction.summarize({ path: { id: "ses_a" }, body: { providerID: "other", modelID: "big" } });
  assert.equal(logs.filter((line) => line === "oh-my-openagent's summarize asked for other/big; OpenCode compacts with the session's own model").length, 1, logs.join("\n"));
});

test("after a compaction asked for automatically, the autocontinue hook decides, the continuation is sent, and only then does the event hook hear session.compacted", async () => {
  const { ctx, calls } = sessionContext();
  /** @type {string[]} */
  const logs = [];
  /** @type {string[]} */
  const order = [];
  /** @type {any[]} */
  const asked = [];
  const compaction = createCompaction(ctx, transcriptWithReply(), (line) => logs.push(line));
  await compaction.use({
    "experimental.compaction.autocontinue": async (/** @type {any} */ input, /** @type {any} */ output) => {
      asked.push({ input: structuredClone(input), output: { ...output } });
      order.push("autocontinue");
    },
  });
  const hook = compaction.events(({ event }) => void order.push(`${event.type} ${calls.some((call) => call.synthetic) ? "after" : "before"} the continuation`));
  await compaction.summarize({ path: { id: "ses_a" }, body: { providerID: "scripted", modelID: "m1", auto: true } });
  hook({ event: { type: "session.compacted", properties: { sessionID: "ses_a" } } });
  hook({ event: { type: "session.status", properties: { sessionID: "ses_a", status: { type: "idle" } } } });
  hook({ event: { type: "session.idle", properties: { sessionID: "ses_a" } } });
  hook({ event: { type: "session.idle", properties: { sessionID: "ses_b" } } });
  assert.deepEqual(order, ["session.idle before the continuation"], "another session's events are not held");
  await tick();
  assert.deepEqual(order, ["session.idle before the continuation", "autocontinue", "session.compacted after the continuation"], "the compaction run's own idle is not heard: the session continues");
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].output, { enabled: true });
  assert.equal(asked[0].input.sessionID, "ses_a");
  assert.equal(asked[0].input.agent, "build");
  assert.deepEqual(asked[0].input.model, { id: "m1", providerID: "scripted" });
  assert.deepEqual(asked[0].input.message, { id: "msg_compaction", sessionID: "ses_a", role: "user", agent: "build", model: { providerID: "scripted", modelID: "m1" } });
  assert.equal(asked[0].input.overflow, false);
  assert.deepEqual(calls.at(-1), { synthetic: { sessionID: "ses_a", text: CONTINUE_TEXT, metadata: { compaction_continue: true }, resume: true } });
  assert.ok(logs.includes("session ses_a continues after the compaction oh-my-openagent asked for"), logs.join("\n"));
  // The next compaction was not asked for automatically: no second continuation.
  hook({ event: { type: "session.compacted", properties: { sessionID: "ses_a" } } });
  await tick();
  assert.equal(calls.filter((call) => call.synthetic).length, 1);
  assert.equal(asked.length, 1);
});

test("the autocontinue hook's message names the session's model with its variant inside, as OpenCode 1.19.6 gave it", async () => {
  const { ctx } = sessionContext();
  /** @type {any[]} */
  const asked = [];
  const compaction = createCompaction(ctx, transcriptWithReply("high"), () => {});
  await compaction.use({ "experimental.compaction.autocontinue": async (/** @type {any} */ input) => void asked.push(structuredClone(input)) });
  const hook = compaction.events(() => {});
  await compaction.summarize({ path: { id: "ses_a" }, body: { providerID: "scripted", modelID: "m1", auto: true } });
  hook({ event: { type: "session.compacted", properties: { sessionID: "ses_a" } } });
  await tick();
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].message.model, { providerID: "scripted", modelID: "m1", variant: "high" });
  assert.equal("variant" in asked[0].message, false, "nothing beside the model");
});

test("an autocontinue hook that turns the continuation off, or fails, leaves the session stopped", async () => {
  for (const [behaviour, expected] of /** @type {const} */ ([["off", "its autocontinue hook turned the continuation off"], ["throws", "experimental.compaction.autocontinue failed"]])) {
    const { ctx, calls } = sessionContext();
    /** @type {string[]} */
    const logs = [];
    /** @type {string[]} */
    const heard = [];
    const compaction = createCompaction(ctx, transcriptWithReply(), (line) => logs.push(line));
    await compaction.use({
      "experimental.compaction.autocontinue": async (/** @type {any} */ _input, /** @type {any} */ output) => {
        if (behaviour === "throws") throw new Error("boom");
        output.enabled = false;
      },
    });
    const hook = compaction.events(({ event }) => void heard.push(event.type));
    await compaction.summarize({ path: { id: "ses_a" }, body: { auto: true } });
    hook({ event: { type: "session.compacted", properties: { sessionID: "ses_a" } } });
    await tick();
    assert.deepEqual(heard, ["session.compacted"], `${behaviour}: the event hook still hears the compaction`);
    assert.equal(calls.filter((call) => call.synthetic).length, 0, `${behaviour}: no continuation`);
    assert.ok(logs.some((line) => line.includes(expected)), `${behaviour}: ${logs.join("\n")}`);
  }
});

test("a compaction not asked for automatically, or one that failed, does not continue the session, and its events pass at once", async () => {
  const { ctx, calls } = sessionContext();
  /** @type {string[]} */
  const heard = [];
  let asked = 0;
  const compaction = createCompaction(ctx, transcriptWithReply(), () => {});
  await compaction.use({ "experimental.compaction.autocontinue": async () => void (asked += 1) });
  const hook = compaction.events(({ event }) => void heard.push(event.type));
  // OpenCode's own compaction, and oh-my-openagent's summarize without `auto`.
  hook({ event: { type: "session.compacted", properties: { sessionID: "ses_a" } } });
  await compaction.summarize({ path: { id: "ses_a" }, body: {} });
  hook({ event: { type: "session.compacted", properties: { sessionID: "ses_a" } } });
  assert.deepEqual(heard, ["session.compacted", "session.compacted"], "heard at once, without waiting");
  // An automatic one that fails, then an unrelated compaction.
  await compaction.summarize({ path: { id: "ses_a" }, body: { auto: true } });
  hook({ event: { type: "session.compaction.failed", properties: { sessionID: "ses_a", error: { name: "UnknownError", data: { message: "x" } } } } });
  hook({ event: { type: "session.compacted", properties: { sessionID: "ses_a" } } });
  await tick();
  assert.deepEqual(heard, ["session.compacted", "session.compacted", "session.compaction.failed", "session.compacted"]);
  assert.equal(asked, 0, "the autocontinue hook is not asked");
  assert.equal(calls.filter((call) => call.synthetic).length, 0, "no continuation");
});

/** The 1.x events of a session's run end, as the bridge gives them. @param {string} sessionID */
const runEnd = (sessionID) => [
  { type: "session.status", properties: { sessionID, status: { type: "idle" } } },
  { type: "session.idle", properties: { sessionID } },
];
/** The continuation's message as the bridge gives it once OpenCode delivers it. @param {string} sessionID */
const continuationMessage = (sessionID) => ({ type: "message.updated", properties: { info: { id: "msg_continue", sessionID, role: "user", agent: "build" } } });

test("a session that continues after oh-my-openagent's compaction gives its event hook no idle between the compaction and the continued run, whichever comes first", async () => {
  /**
   * One compaction oh-my-openagent asked for, with `deliver` sending OpenCode's events for the compaction run's end and
   * the continued run in some order; gives the events the hook heard, as `type` or `type:status`.
   * @param {(hook: (input: { event: any }) => unknown) => Promise<void>} deliver
   */
  const heardWhen = async (deliver, { enabled = true } = {}) => {
    const { ctx } = sessionContext();
    /** @type {string[]} */
    const heard = [];
    /** @type {string[]} */
    const logs = [];
    const compaction = createCompaction(ctx, transcriptWithReply(), (line) => logs.push(line));
    await compaction.use({ "experimental.compaction.autocontinue": async (/** @type {any} */ _input, /** @type {any} */ output) => void (output.enabled = enabled) });
    const hook = compaction.events(({ event }) => void heard.push(event.type === "session.status" ? `session.status:${event.properties.status.type}` : event.type));
    await compaction.summarize({ path: { id: "ses_a" }, body: { auto: true } });
    await deliver(hook);
    await tick();
    return { heard, logs };
  };
  const continued = ["session.compacted", "session.status:busy", "message.updated", "session.status:idle", "session.idle"];
  const busy = { type: "session.status", properties: { sessionID: "ses_a", status: { type: "busy" } } };
  // The compaction run's end arrives while the continuation is still being decided.
  const whileHeld = await heardWhen(async (hook) => {
    for (const event of [{ type: "session.compacted", properties: { sessionID: "ses_a" } }, ...runEnd("ses_a")]) hook({ event });
    await tick();
    for (const event of [busy, continuationMessage("ses_a"), ...runEnd("ses_a")]) hook({ event });
  });
  assert.deepEqual(whileHeld.heard, continued);
  assert.ok(whileHeld.logs.includes("session ses_a's compaction run ended without an idle for oh-my-openagent: the session continues, as OpenCode 1.x continued it within the same run"), whileHeld.logs.join("\n"));
  // The compaction run's end arrives after the continuation was sent.
  const afterSent = await heardWhen(async (hook) => {
    hook({ event: { type: "session.compacted", properties: { sessionID: "ses_a" } } });
    await tick();
    for (const event of [...runEnd("ses_a"), busy, continuationMessage("ses_a"), ...runEnd("ses_a")]) hook({ event });
  });
  assert.deepEqual(afterSent.heard, continued);
  // OpenCode delivers the continuation within the compaction's own run: the one idle there is its end, and is heard.
  const withinRun = await heardWhen(async (hook) => {
    hook({ event: { type: "session.compacted", properties: { sessionID: "ses_a" } } });
    await tick();
    for (const event of [continuationMessage("ses_a"), ...runEnd("ses_a")]) hook({ event });
  });
  assert.deepEqual(withinRun.heard, ["session.compacted", "message.updated", "session.status:idle", "session.idle"]);
  // A session that does not continue stops at the compaction run's end, which is heard as on OpenCode 1.x.
  const stopped = await heardWhen(async (hook) => {
    for (const event of [{ type: "session.compacted", properties: { sessionID: "ses_a" } }, ...runEnd("ses_a")]) hook({ event });
  }, { enabled: false });
  assert.deepEqual(stopped.heard, ["session.compacted", "session.status:idle", "session.idle"]);
});
