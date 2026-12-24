// @ts-check
// The prompts oh-my-openagent sends to sessions through its client (`promptAsync`): sent to the session, as a
// synthetic message when every part is synthetic; a prompt with parts other than text and files, or none, is not sent,
// and the reason is logged once. Agent, model, variant, system prompt, tool switches, files, no-reply and synchronous
// prompts: `subagents.test.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createTranscript } from "../../opencode/bridge/transcript.js";
import { v1Client } from "../../opencode/bridge/v1-input.js";

/**
 * A plugin context for the client's prompts: sessions OpenCode knows (with the agent and model a session was created or
 * selected with), the agent list (default first), and the prompts and synthetic messages it was given.
 * @param {{ fail?: boolean }} [options]
 */
function promptContext({ fail = false } = {}) {
  /** @type {any[]} */
  const sent = [];
  /** @type {Record<string, any>} */
  const sessions = {
    ses_build: { id: "ses_build", agent: "build" },
    ses_default: { id: "ses_default" },
    ses_selected: { id: "ses_selected", agent: "build", model: { providerID: "scripted", id: "m1", variant: "high" } },
  };
  const ctx = {
    session: {
      get: async (/** @type {any} */ input) => {
        const session = sessions[input.sessionID];
        if (session === undefined) throw new Error(`Session not found: ${input.sessionID}`);
        return session;
      },
      prompt: async (/** @type {any} */ input) => {
        if (fail) throw new Error("session is busy");
        sent.push(["prompt", input]);
        return { id: "inbox_1" };
      },
      synthetic: async (/** @type {any} */ input) => {
        sent.push(["synthetic", input]);
        return { id: "inbox_2" };
      },
    },
    agent: { list: async () => [{ id: "\u200bSisyphus - ultraworker" }, { id: "build" }] },
  };
  const transcript = createTranscript();
  // The model the session last ran, as the bridge's events record an assistant step.
  transcript.record({ type: "message.updated", properties: { info: { id: "msg_1", sessionID: "ses_build", role: "assistant", providerID: "scripted", modelID: "m1", agent: "build", mode: "build" } } });
  transcript.record({ type: "message.updated", properties: { info: { id: "msg_2", sessionID: "ses_default", role: "assistant", providerID: "scripted", modelID: "m1", agent: "Sisyphus - ultraworker", mode: "Sisyphus - ultraworker" } } });
  /** @type {string[]} */
  const logged = [];
  return { ctx, sent, logged, client: v1Client(ctx, transcript, (message) => logged.push(message)) };
}

/** A continuation as oh-my-openagent's todo continuation sends it: one synthetic text part, the session's agent and model. */
const continuation = (/** @type {string} */ id, /** @type {Record<string, unknown>} */ body = {}) => ({
  path: { id },
  body: { agent: "build", model: { providerID: "scripted", modelID: "m1" }, parts: [{ type: "text", text: "Incomplete tasks remain.\n<!-- OMO_INTERNAL_INITIATOR -->", synthetic: true, metadata: { compaction_continue: true } }], ...body },
  query: { directory: "/work" },
});

test("oh-my-openagent's prompt for a session's own agent and model reaches the session, synthetic parts as a synthetic message", async () => {
  const { client, sent, logged } = promptContext();
  assert.deepEqual(await client.session.promptAsync(continuation("ses_build")), { data: {} });
  assert.deepEqual(sent, [["synthetic", { sessionID: "ses_build", text: "Incomplete tasks remain.\n<!-- OMO_INTERNAL_INITIATOR -->", resume: true }]]);
  await client.session.promptAsync({ path: { id: "ses_build" }, body: { agent: "build", parts: [{ type: "text", text: "First." }, { type: "text", text: "Second.", synthetic: true }] } });
  assert.deepEqual(sent[1], ["prompt", { sessionID: "ses_build", text: "First.\n\nSecond." }], "text parts join as one prompt, visible unless every part is synthetic");
  await client.session.promptAsync(continuation("ses_build"));
  assert.deepEqual(logged, ["oh-my-openagent's promptAsync reaches OpenCode as a synthetic message", "oh-my-openagent's promptAsync reaches OpenCode as a prompt"]);
});

test("agent names compare as oh-my-openagent compares them, and a session without an agent runs the default agent", async () => {
  const { client, sent } = promptContext();
  await client.session.promptAsync(continuation("ses_default", { agent: "sisyphus - ULTRAWORKER" }));
  await client.session.promptAsync(continuation("ses_build", { agent: "1|Build" }));
  await client.session.promptAsync(continuation("ses_selected", { variant: "high" }));
  await client.session.promptAsync({ path: { id: "ses_build" }, body: { parts: [{ type: "text", text: "No agent named." }] } });
  assert.deepEqual(sent.map(([, input]) => input.sessionID), ["ses_default", "ses_build", "ses_selected", "ses_build"]);
});

test("a prompt with parts other than text and files, or none, is not sent, and the reason is logged once", async () => {
  const { client, sent, logged } = promptContext();
  const refused = [
    continuation("ses_build", { parts: [{ type: "text", text: "Ask explore." }, { type: "agent", name: "explore" }] }),
    continuation("ses_build", { parts: [] }),
  ];
  for (const input of [...refused, ...refused]) assert.deepEqual(await client.session.promptAsync(input), { data: {} });
  assert.deepEqual(sent, []);
  assert.deepEqual(logged, ["oh-my-openagent's promptAsync not sent: it carries parts other than text and files, or none"]);
});

test("a prompt for a session OpenCode does not know gets NotFoundError, and a prompt OpenCode refuses comes back as an error", async () => {
  const missing = promptContext();
  const notFound = await missing.client.session.promptAsync(continuation("ses_missing"));
  assert.equal(notFound.error.name, "NotFoundError");
  assert.deepEqual(missing.sent, []);
  const refusing = promptContext({ fail: true });
  const failed = await refusing.client.session.promptAsync({ path: { id: "ses_build" }, body: { agent: "build", parts: [{ type: "text", text: "Go on." }] } });
  assert.deepEqual(failed, { data: undefined, error: { name: "UnknownError", data: { message: "session is busy" } } });
  assert.deepEqual(refusing.logged, ["oh-my-openagent's promptAsync to session ses_build failed: session is busy"]);
});
