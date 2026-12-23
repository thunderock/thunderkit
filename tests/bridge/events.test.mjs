// @ts-check
// OpenCode 2's events as the OpenCode 1.x events oh-my-openagent receives, replayed from recorded event streams, and the
// session, agent, model and provider reads the bridge's client answers from the transcript and OpenCode's domains.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createTranslator, registerEvents, v1Error } from "../../opencode/bridge/events.js";
import { createTranscript } from "../../opencode/bridge/transcript.js";
import { messagePage, v1Client } from "../../opencode/bridge/v1-input.js";

const fixture = (/** @type {string} */ name) => JSON.parse(readFileSync(fileURLToPath(new URL(`../e2e/fixtures/${name}`, import.meta.url)), "utf8"));
const location = { directory: "<sandbox>/work", worktree: "<sandbox>/work" };

/** Translate a recorded stream; the transcript records every 1.x event, as the bridge does. @param {any[]} events */
function replay(events) {
  const translate = createTranslator(location);
  const transcript = createTranscript();
  const v1 = events.flatMap((event) => translate(event));
  for (const event of v1) transcript.record(event);
  return { v1, transcript };
}

test("a recorded build prompt reaches oh-my-openagent as OpenCode 1.x session, message, part and status events", () => {
  const events = fixture("b0-build-prompt.events.json");
  const { v1, transcript } = replay(events);
  const sessionID = events[1].data.sessionID;
  const user = events.find((/** @type {any} */ event) => event.type === "session.inbox.delivered").data.inboxID;
  const assistant = events.find((/** @type {any} */ event) => event.type === "session.step.started").data.assistantMessageID;
  const kinds = v1.map((event) => (event.type === "message.updated" ? `${event.type}:${event.properties.info.role}` : event.type === "message.part.updated" ? `${event.type}:${event.properties.part.type}` : event.type));
  assert.deepEqual(kinds, [
    "session.created",
    "session.status",
    "message.updated:user",
    "message.part.updated:text",
    "session.updated",
    "message.updated:assistant",
    "message.part.updated:step-start",
    "message.part.updated:text",
    "message.part.delta",
    "message.part.updated:text",
    "message.part.updated:step-finish",
    "message.updated:assistant",
    "session.status",
    "session.idle",
  ]);
  const [created, busy, userInfo, userText, renamed, started, , , delta, text, finish, completed, idleStatus, idle] = v1;
  assert.deepEqual(created.properties.info, { id: sessionID, slug: "sunny-mountain", projectID: events[1].data.projectID, directory: "<sandbox>/work", title: "", version: "2.6.6", time: { created: events[1].created, updated: events[1].created } });
  assert.deepEqual(busy.properties, { sessionID, status: { type: "busy" } });
  assert.deepEqual(userInfo.properties.info, { id: user, sessionID, role: "user", time: { created: events[2].created }, agent: "build" });
  assert.equal(userText.properties.part.text, "Say hello from the build agent.");
  assert.equal(userText.properties.part.messageID, user);
  assert.equal(renamed.properties.info.title, "Scripted session");
  assert.deepEqual(started.properties.info, { id: assistant, sessionID, role: "assistant", time: { created: 1797921482440 }, parentID: user, modelID: "m1", providerID: "scripted", mode: "build", agent: "build", path: { cwd: "<sandbox>/work", root: "<sandbox>/work" }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } });
  assert.deepEqual(delta.properties, { sessionID, messageID: assistant, partID: text.properties.part.id, field: "text", delta: "SCRIPTED-REPLY-1" });
  assert.equal(text.properties.part.text, "SCRIPTED-REPLY-1");
  assert.equal(finish.properties.part.reason, "stop");
  assert.equal(completed.properties.info.finish, "stop");
  assert.deepEqual(completed.properties.info.tokens, { input: 3, output: 2, reasoning: 0, cache: { read: 0, write: 0 } });
  assert.equal(completed.properties.info.time.completed, events.find((/** @type {any} */ event) => event.type === "session.step.ended").created);
  assert.deepEqual(idleStatus.properties, { sessionID, status: { type: "idle" } });
  assert.deepEqual(idle.properties, { sessionID });
  const messages = transcript.messages(sessionID);
  assert.deepEqual(messages.map((message) => [message.info.role, message.info.id]), [["user", user], ["assistant", assistant]]);
  assert.deepEqual(messages[1].parts.map((part) => [part.type, part.text]), [["step-start", undefined], ["text", "SCRIPTED-REPLY-1"], ["step-finish", undefined]]);
  assert.deepEqual(transcript.statuses(), {});
});

test("a recorded two-turn session gives oh-my-openagent the child session's parent and each tool call as a 1.x tool part", () => {
  const events = fixture("b5-two-turns.events.json");
  const { v1, transcript } = replay(events);
  const created = v1.filter((event) => event.type === "session.created").map((event) => event.properties.info);
  assert.equal(created.length, 2);
  const [main, child] = created;
  assert.equal(main.parentID, undefined);
  assert.equal(child.parentID, main.id, "the child session names its parent");
  const tools = v1.filter((event) => event.type === "message.part.updated" && event.properties.part.type === "tool").map((event) => event.properties.part);
  const read = tools.filter((part) => part.tool === "session_read");
  assert.deepEqual(read.map((part) => part.state.status), ["pending", "running", "completed"]);
  assert.deepEqual(read[1].state.input, { session_id: main.id });
  assert.ok(read[2].state.output.includes("First turn: remember the word heron."), "the completed call carries the tool's output");
  assert.ok(read[2].state.time.end >= read[2].state.time.start);
  assert.equal(new Set(read.map((part) => part.id)).size, 1, "every update names the same part");
  const messages = transcript.messages(main.id);
  assert.deepEqual(messages.map((message) => message.info.role), ["user", "assistant", "user", "assistant", "assistant", "user", "assistant", "assistant"]);
  const texts = messages.flatMap((message) => message.parts.filter((part) => part.type === "text").map((part) => part.text));
  assert.deepEqual(texts, ["First turn: remember the word heron.", "Noted: heron.", "Second turn: read this session back.", "Read both turns.", "Third turn: list the sessions.", "Listed the sessions."]);
  for (const message of messages.filter((entry) => entry.info.role === "assistant")) assert.equal(message.info.parentID, messages.filter((entry) => entry.info.role === "user" && entry.info.id < message.info.id).at(-1)?.info.id);
  assert.equal(v1.filter((event) => event.type === "session.idle" && event.properties.sessionID === main.id).length, 3, "each turn ends idle");
});

test("OpenCode 2's tool names and input fields reach oh-my-openagent in OpenCode 1.x form", () => {
  const translate = createTranslator(location);
  const data = { sessionID: "ses_a", assistantMessageID: "msg_b" };
  translate({ type: "session.step.started", data: { ...data, agent: "build", model: { id: "m1", providerID: "scripted" }, started: 1 } });
  const [pending] = translate({ type: "session.tool.input.started", data: { ...data, id: "call_1", name: "shell" } });
  const [running] = translate({ type: "session.tool.called", data: { ...data, id: "call_1", input: { command: "ls" }, executed: true } });
  translate({ type: "session.tool.input.started", data: { ...data, id: "call_2", name: "read" } });
  const [read] = translate({ type: "session.tool.called", data: { ...data, id: "call_2", input: { path: "a.txt" }, executed: true } });
  const [failed] = translate({ type: "session.tool.failed", data: { ...data, id: "call_2", error: { type: "unknown", message: "no such file" }, executed: true } });
  assert.equal(pending.properties.part.tool, "bash");
  assert.deepEqual(running.properties.part.state, { status: "running", input: { command: "ls" }, time: { start: running.properties.part.state.time.start } });
  assert.deepEqual(read.properties.part.state.input, { filePath: "a.txt" });
  assert.equal(failed.properties.part.state.status, "error");
  assert.equal(failed.properties.part.state.error, "no such file");
});

test("a model's variant reaches oh-my-openagent's 1.x messages as OpenCode 1.19.6 gave it: in the user message's model and on the assistant message", () => {
  const translate = createTranslator(location);
  const transcript = createTranscript();
  const sessionID = "ses_v";
  /** @param {any} event */
  const play = (event) => { for (const v1 of translate(event)) transcript.record(v1); };
  /** A prompt delivered, then the step that answers it on a model. @param {string} user @param {string} assistant @param {any} model @param {number} at */
  const turn = (user, assistant, model, at) => {
    play({ type: "session.inbox.enqueued", created: at, data: { sessionID, inboxID: user, item: { type: "user", payload: { text: "Go on." } } } });
    play({ type: "session.inbox.delivered", created: at + 1, data: { sessionID, inboxID: user } });
    play({ type: "session.step.started", created: at + 2, data: { sessionID, assistantMessageID: assistant, agent: "build", model } });
  };
  const high = { providerID: "scripted", id: "m1", variant: "high" };
  play({ type: "session.created", created: 1, data: { sessionID, slug: "s", projectID: "p", version: "2.6.6", agent: "build", model: high } });
  turn("msg_u1", "msg_a1", high, 10);
  play({ type: "session.model.selected", created: 20, data: { sessionID, model: { providerID: "scripted", id: "m1", variant: "low" } } });
  turn("msg_u2", "msg_a2", { providerID: "scripted", id: "m1", variant: "low" }, 30);
  play({ type: "session.model.selected", created: 40, data: { sessionID, model: { providerID: "scripted", id: "m1" } } });
  turn("msg_u3", "msg_a3", { providerID: "scripted", id: "m1" }, 50);
  const info = (/** @type {string} */ id) => /** @type {any} */ (transcript.message(sessionID, id)?.info);
  assert.deepEqual(info("msg_u1").model, { providerID: "scripted", modelID: "m1", variant: "high" }, "the session's model from session.created");
  assert.equal(info("msg_a1").variant, "high", "the step's model from session.step.started");
  assert.deepEqual(info("msg_u2").model, { providerID: "scripted", modelID: "m1", variant: "low" }, "the model from session.model.selected");
  assert.equal(info("msg_a2").variant, "low");
  assert.deepEqual(info("msg_u3").model, { providerID: "scripted", modelID: "m1" }, "a model without a variant names none");
  assert.equal("variant" in info("msg_a3"), false);
  // What oh-my-openagent reads back when it continues a session: the newest message's variant (its task continuation),
  // the newest user model's variant (its boulder continuation) and either (resolveValidatedModel).
  const infos = transcript.messages(sessionID).slice(0, 2).map((message) => /** @type {any} */ (message.info));
  assert.deepEqual(infos.map((entry) => entry.model?.variant ?? entry.variant), ["high", "high"]);
});

test("failed and stopped executions reach oh-my-openagent as session.error, then idle", () => {
  const translate = createTranslator(location);
  const failed = translate({ type: "session.execution.failed", data: { sessionID: "ses_a", error: { type: "api", message: "overloaded", status: 529 } } });
  assert.deepEqual(failed.map((event) => event.type), ["session.error", "session.status", "session.idle"]);
  assert.deepEqual(failed[0].properties, { sessionID: "ses_a", error: { name: "APIError", data: { message: "overloaded", statusCode: 529, isRetryable: false } } });
  const stopped = translate({ type: "session.execution.interrupted", data: { sessionID: "ses_a", reason: "user" } });
  assert.deepEqual(stopped.map((event) => event.type), ["session.error", "session.status", "session.idle"]);
  assert.equal(stopped[0].properties.error.name, "MessageAbortedError");
  assert.equal(v1Error({ type: "provider_auth", message: "no key" }).name, "ProviderAuthError");
  assert.equal(v1Error({ type: "mystery", message: "?" }).name, "UnknownError");
});

test("compaction reaches oh-my-openagent as started, compacted or failed, once each", () => {
  const translate = createTranslator(location);
  const types = ["session.compaction.started", "session.compaction.ended", "session.compaction.failed"].flatMap((type) => translate({ type, data: { sessionID: "ses_a", reason: "auto", error: { type: "unknown", message: "x" } } }).map((event) => event.type));
  assert.deepEqual(types, ["session.compaction.started", "session.compacted", "session.compaction.failed"]);
});

test("each 1.x event is in the transcript before oh-my-openagent's hook sees it, in OpenCode's order", async () => {
  const events = fixture("b0-build-prompt.events.json");
  const transcript = createTranscript();
  /** @type {string[]} */
  const seen = [];
  const ctx = {
    event: {
      async *subscribe(/** @type {any} */ options) {
        for (const event of events) {
          if (options?.signal?.aborted) return;
          yield event;
        }
      },
    },
  };
  const hook = (/** @type {any} */ { event }) => {
    if (event.type === "message.updated") assert.ok(transcript.message(event.properties.info.sessionID, event.properties.info.id), "recorded first");
    seen.push(event.type);
  };
  const stop = registerEvents(ctx, hook, transcript, location, () => {});
  for (let attempt = 0; attempt < 50 && seen.length < 14; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  await stop();
  assert.equal(seen.length, 14);
  assert.equal(seen[0], "session.created");
  assert.equal(seen.at(-1), "session.idle");
});

/**
 * An event domain whose n-th subscription serves the n-th list of events, then, for the last list, stays open until
 * the bridge stops it; a list ending in an Error throws it, as a stream that fails.
 * @param {any[][]} streams
 */
function eventDomain(streams) {
  const state = { subscriptions: 0 };
  return {
    state,
    ctx: {
      event: {
        async *subscribe(/** @type {any} */ options) {
          const served = streams[state.subscriptions] ?? [];
          state.subscriptions += 1;
          for (const event of served) {
            if (event instanceof Error) throw event;
            yield event;
          }
          if (state.subscriptions === streams.length) await new Promise((resolve) => options.signal.addEventListener("abort", resolve, { once: true }));
        },
      },
    },
  };
}

/** Feed a domain's events to a recording hook until it has seen `count` 1.x events, then stop. @param {any} ctx @param {number} count */
async function deliverAll(ctx, count) {
  /** @type {string[]} */
  const seen = [];
  /** @type {string[]} */
  const logged = [];
  const stop = registerEvents(ctx, ({ event }) => { seen.push(event.type); }, createTranscript(), location, (message) => logged.push(message));
  for (let attempt = 0; attempt < 200 && seen.length < count; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  await stop();
  return { seen, logged };
}

test("an event stream that fails is logged and subscribed again, and the events served afterwards reach oh-my-openagent", async () => {
  const events = fixture("b0-build-prompt.events.json");
  const cut = events.findIndex((event) => event.type === "session.step.started");
  const undecodable = new Error('Expected JSON value at ["data"]["metadata"]["category"]');
  const { ctx, state } = eventDomain([[...events.slice(0, cut), undecodable], events.slice(cut)]);
  const { seen, logged } = await deliverAll(ctx, 14);
  assert.equal(state.subscriptions, 2, "subscribed again once");
  assert.equal(seen.length, 14, "every 1.x event reaches the hook once");
  assert.equal(seen.at(-1), "session.idle", "including those served after the failure");
  assert.ok(logged.includes(`OpenCode events stopped reaching oh-my-openagent, which may have missed some: ${undecodable.message}; subscribing again in 100 ms`), logged.join("\n"));
});

test("an OpenCode event the bridge cannot translate is logged and skipped alone", async () => {
  const events = fixture("b0-build-prompt.events.json");
  const cut = events.findIndex((event) => event.type === "session.step.started");
  // A model selection without its model.
  const broken = { type: "session.model.selected", data: { sessionID: events[cut].data.sessionID } };
  const { ctx } = eventDomain([[...events.slice(0, cut), broken, ...events.slice(cut)]]);
  const { seen, logged } = await deliverAll(ctx, 14);
  assert.equal(seen.length, 14, "the events around it reach the hook");
  assert.equal(seen.at(-1), "session.idle");
  assert.equal(logged.filter((message) => message.startsWith("OpenCode's session.model.selected event skipped on its way to oh-my-openagent: ")).length, 1, logged.join("\n"));
});

/** A plugin context whose domains answer like OpenCode 2.6.6's. */
function domains() {
  const model = { id: "m1", providerID: "scripted", name: "m1", variants: [{ id: "high", body: { scripted_variant: "high" } }] };
  return {
    session: {
      list: async () => ({ data: [{ id: "ses_old", projectID: "p", slug: "old", location: { directory: "/w" }, title: "older", version: "2.6.6", time: { created: 5, updated: 6 } }], cursor: {} }),
      get: async (/** @type {any} */ { sessionID }) => (sessionID === "ses_old" ? { id: "ses_old", projectID: "p", location: { directory: "/w" }, title: "older", version: "2.6.6", time: { created: 5, updated: 6 } } : undefined),
      update: async () => undefined,
    },
    agent: { list: async () => ({ data: [{ id: "Sisyphus - ultraworker", mode: "primary", model: { providerID: "scripted", id: "m1", variant: "high" }, description: "orchestrates" }, { id: "explore", mode: "subagent", hidden: true }] }) },
    model: { list: async () => ({ location: {}, data: [model] }), default: async () => ({ location: {}, data: model }) },
    provider: { list: async () => ({ location: {}, data: [{ id: "scripted", name: "Scripted" }] }) },
  };
}

test("the client serves oh-my-openagent's session reads from the transcript, a page at a time", async () => {
  const { transcript } = replay(fixture("b5-two-turns.events.json"));
  const [main] = transcript.sessions();
  /** @type {string[]} */
  const logged = [];
  const client = v1Client(domains(), transcript, (message) => logged.push(message));
  const all = await client.session.messages({ path: { id: main.id } });
  assert.equal(all.data.length, 8);
  assert.equal(all.response.headers.get("x-next-cursor"), null);
  const newest = await client.session.messages({ path: { id: main.id }, query: { limit: 3 } });
  assert.deepEqual(newest.data.map((/** @type {any} */ message) => message.info.id), all.data.slice(5).map((/** @type {any} */ message) => message.info.id));
  const cursor = newest.response.headers.get("x-next-cursor");
  assert.equal(cursor, all.data[5].info.id);
  const older = await client.session.messages({ path: { id: main.id }, query: { limit: 3, before: cursor } });
  assert.deepEqual(older.data.map((/** @type {any} */ message) => message.info.id), all.data.slice(2, 5).map((/** @type {any} */ message) => message.info.id));
  assert.deepEqual(messagePage(all.data, { limit: 3, before: all.data[2].info.id }).data.map((message) => message.info.id), all.data.slice(0, 2).map((/** @type {any} */ message) => message.info.id));
  assert.ok(logged.some((line) => line.startsWith(`session ${main.id}: 8 messages served from the event-built transcript (user ${all.data[0].info.id}`)));
  const one = await client.session.message({ path: { id: main.id, messageID: all.data[1].info.id } });
  assert.equal(one.data.parts.find((/** @type {any} */ part) => part.type === "text").text, "Noted: heron.");
  assert.equal((await client.session.get({ path: { id: main.id } })).data.id, main.id);
  assert.equal((await client.session.get({ path: { id: "ses_old" } })).data.title, "older", "a session from before the bridge started comes from OpenCode");
  assert.equal((await client.session.get({ path: { id: "ses_missing" } })).error.name, "NotFoundError");
  const listed = (await client.session.list()).data.map((/** @type {any} */ session) => session.id);
  assert.deepEqual(listed.sort(), [...transcript.sessions().map((session) => session.id), "ses_old"].sort());
  assert.deepEqual((await client.session.status()).data, {});
});

test("the client serves agents, models, providers and the default model from OpenCode's domains, and reports what it does not serve", async () => {
  /** @type {string[]} */
  const logged = [];
  const client = v1Client(domains(), createTranscript(), (message) => logged.push(message));
  const providers = (await client.provider.list()).data;
  assert.deepEqual(providers.connected, ["scripted"]);
  assert.deepEqual(providers.default, { scripted: "m1" });
  assert.ok(Object.hasOwn(providers.all[0].models.m1.variants, "high"), "variants are keyed by id, as OpenCode 1.x listed them");
  assert.equal(/** @type {any} */ (client).model, undefined, "no model list: OpenCode 1.19.6's plugin client had none");
  assert.deepEqual((await client.app.agents()).data, [
    { name: "Sisyphus - ultraworker", description: "orchestrates", mode: "primary", model: { providerID: "scripted", modelID: "m1" }, variant: "high" },
    { name: "explore", mode: "subagent", hidden: true },
  ]);
  assert.deepEqual((await client.config.get()).data, { model: "scripted/m1" });
  assert.deepEqual(await client.session.todo({ path: { id: "ses_a" } }), { data: {} });
  await client.session.todo({ path: { id: "ses_a" } });
  assert.deepEqual(logged.filter((line) => line.includes("session.todo")), ["unmapped oh-my-openagent client call: session.todo"]);
  assert.ok(logged.includes("oh-my-openagent's provider.list served from OpenCode's agent, model and provider domains"));
});
