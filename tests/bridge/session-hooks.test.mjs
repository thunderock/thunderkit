// @ts-check
// oh-my-openagent's OpenCode 1.x prompt and request hooks without a host: each prompt reaches `chat.message` with the
// session's agent and model, the text and model the hooks leave carry back, and each request's options, system parts
// and messages go through `chat.params` and the two transforms after the agent's own settings.
import { test } from "node:test";
import assert from "node:assert/strict";
import { requestMessages, v1Messages } from "../../opencode/bridge/messages.js";
import { askedFor } from "../../opencode/bridge/model-override.js";
import { hooksAsked, registerSessionHooks } from "../../opencode/bridge/session-hooks.js";
import { v1Variant } from "../../opencode/bridge/names.js";

/**
 * A plugin context whose session hooks are kept by name, with a session store, an agent list (the default agent
 * first) and a default model.
 * @param {{ sessions?: Record<string, any>, agents?: any[] }} [state]
 */
function host({ sessions = {}, agents = [{ id: "Sisyphus", model: { providerID: "p", id: "m1" } }, { id: "build" }] } = {}) {
  /** @type {Record<string, any>} */
  const hooks = {};
  const ctx = {
    session: {
      hook: async (/** @type {string} */ name, /** @type {any} */ callback) => { hooks[name] = callback; },
      get: async (/** @type {{ sessionID: string }} */ input) => sessions[input.sessionID] ?? { id: input.sessionID },
    },
    agent: { list: async () => ({ data: agents }) },
    model: { default: async () => ({ data: { id: "m0", modelID: "m0", providerID: "p" } }) },
  };
  return { ctx, hooks };
}

/** @param {string} sessionID @param {string} text */
const prompt = (sessionID, text) => ({ sessionID, messageID: `msg_${text.length}`, prompt: { text }, delivery: "steer" });
/** @param {string} sessionID @param {any} model @param {string} [kind] */
const resolve = (sessionID, model, kind = "primary") => ({ sessionID, agent: "build", kind, model });

test("chat.message gets the session's agent, model and prompt, and the text the hooks leave becomes the prompt", async () => {
  /** @type {any[]} */
  const seen = [];
  const { ctx, hooks } = host({ sessions: { ses_b: { id: "ses_b", agent: "build" } } });
  await registerSessionHooks(ctx, new Map(), {
    "chat.message": async (input, output) => {
      seen.push({ input, message: structuredClone(output.message), parts: structuredClone(output.parts) });
      output.parts[0].text += "\n\n---\n\nGUIDANCE";
      output.parts.push({ id: "prt_x", sessionID: input.sessionID, messageID: input.messageID, type: "text", text: "MARKER", synthetic: true });
    },
  });
  assert.deepEqual(Object.keys(hooks).sort(), ["context", "experimental.model.resolve", "prompt"]);
  const build = prompt("ses_b", "ultrawork please");
  await hooks.prompt(build);
  assert.equal(build.prompt.text, "ultrawork please\n\n---\n\nGUIDANCE\n\nMARKER");
  assert.deepEqual(seen[0].input, { sessionID: "ses_b", agent: "build", messageID: build.messageID, model: { providerID: "p", modelID: "m0" } }, "build has no model of its own: the default model");
  assert.equal(seen[0].message.role, "user");
  assert.equal(seen[0].message.agent, "build");
  assert.deepEqual(seen[0].parts.map((/** @type {any} */ part) => [part.type, part.text, part.messageID]), [["text", "ultrawork please", build.messageID]]);
  const fresh = prompt("ses_d", "hello");
  await hooks.prompt(fresh);
  assert.equal(seen[1].input.agent, "Sisyphus", "a session without an agent runs the default agent, listed first");
  assert.deepEqual(seen[1].input.model, { providerID: "p", modelID: "m1" }, "with that agent's model");
});

test("a variant the hooks ask for serves that prompt's requests, and the next prompt is back on the session's own selection", async () => {
  /** @type {string[]} */
  const lines = [];
  const sessions = { ses_t: { id: "ses_t", agent: "build" }, ses_x: { id: "ses_x", agent: "build", model: { providerID: "p", id: "m0", variant: "high" } } };
  const { ctx, hooks } = host({ sessions });
  await registerSessionHooks(ctx, new Map(), {
    "chat.message": async (input, output) => {
      const text = output.parts[0].text;
      if (text.includes("think") && output.message.variant === undefined) output.message.variant = "high";
      if (text.includes("other provider")) output.message.model = { providerID: "q", modelID: "big" };
    },
  }, (line) => lines.push(line));
  const own = { providerID: "p", id: "m0" };
  await hooks.prompt(prompt("ses_t", "plain"));
  const first = resolve("ses_t", { ...own });
  hooks["experimental.model.resolve"](first);
  assert.deepEqual(first.model, own, "nothing asked for, nothing changes");
  await hooks.prompt(prompt("ses_t", "think hard"));
  const thinking = resolve("ses_t", { ...own });
  hooks["experimental.model.resolve"](thinking);
  assert.deepEqual(thinking.model, { ...own, variant: "high" });
  const step = resolve("ses_t", { ...own, variant: "high" });
  hooks["experimental.model.resolve"](step);
  assert.deepEqual(step.model, { ...own, variant: "high" }, "every request of that prompt");
  const title = resolve("ses_t", { ...own }, "title");
  hooks["experimental.model.resolve"](title);
  assert.deepEqual(title.model, own, "the title request keeps its own model");
  await hooks.prompt(prompt("ses_t", "and now"));
  const after = resolve("ses_t", { ...own, variant: "high" });
  hooks["experimental.model.resolve"](after);
  assert.deepEqual(after.model, own, "OpenCode carries the variant forward; the bridge puts the session's own model back");
  // A session that selected the high variant itself keeps it.
  await hooks.prompt(prompt("ses_x", "think again"));
  await hooks.prompt(prompt("ses_x", "plain"));
  const chosen = resolve("ses_x", { ...own, variant: "high" });
  hooks["experimental.model.resolve"](chosen);
  assert.deepEqual(chosen.model, { ...own, variant: "high" });
  // Another provider's model cannot be served: reported once, the request stays.
  await hooks.prompt(prompt("ses_t", "use the other provider"));
  for (let i = 0; i < 2; i += 1) {
    const other = resolve("ses_t", { ...own });
    hooks["experimental.model.resolve"](other);
    assert.deepEqual(other.model, own);
  }
  assert.equal(lines.filter((line) => line.includes("cannot switch to")).length, 1, lines.join("\n"));
  assert.deepEqual(askedFor(own, { model: { providerID: "p", modelID: "m0" } }), undefined);
  assert.deepEqual(askedFor(own, { model: { providerID: "p", modelID: "m2" }, variant: "max" }), { model: { providerID: "p", id: "m2" }, variant: "max" });
});

test("the hooks see a prompt's variant where they read it: beside the model in the input and the message, inside it in the message as on OpenCode 1.19.6, and only inside it in chat.params' message and the messages transform's entries", async () => {
  /** @type {Record<string, any>} */
  const seen = {};
  const sessions = { ses_v: { id: "ses_v", agent: "build", model: { providerID: "p", id: "m0", variant: "high" } } };
  const { ctx, hooks } = host({ sessions });
  await registerSessionHooks(ctx, new Map(), {
    "chat.message": async (input, output) => { seen.message = structuredClone({ input, message: output.message }); },
    "chat.params": async (input) => { seen.params = structuredClone(input.message); },
    "experimental.chat.messages.transform": async (_input, output) => { seen.entries = structuredClone(output.messages.map((/** @type {any} */ entry) => entry.info)); },
  });
  await hooks.prompt(prompt("ses_v", "plain"));
  assert.deepEqual(seen.message.input.model, { providerID: "p", modelID: "m0" });
  assert.equal(seen.message.input.variant, "high", "the input names the variant beside the model");
  assert.deepEqual(seen.message.message.model, { providerID: "p", modelID: "m0", variant: "high" }, "the message keeps it inside the model");
  assert.equal(seen.message.message.variant, "high", "and beside it, where oh-my-openagent's hooks read it");
  const context = { sessionID: "ses_v", agent: "build", model: { providerID: "p", id: "m0", variant: "high" }, system: [], options: {}, messages: [{ id: "msg_u", role: "user", content: "hi" }, { id: "msg_a", role: "assistant", content: "hello" }] };
  await hooks.context(context);
  assert.deepEqual(seen.params.model, { providerID: "p", modelID: "m0", variant: "high" });
  assert.equal("variant" in seen.params, false);
  assert.deepEqual(seen.entries.map((/** @type {any} */ info) => [info.role, info.model ?? null, info.variant ?? null]), [["user", { providerID: "p", modelID: "m0", variant: "high" }, null], ["assistant", null, "high"]]);
});

test("a variant the hooks leave beside the model applies whenever it differs from the prompt's, and one they set inside it applies when they left the one beside it", () => {
  const plain = { providerID: "p", id: "m0" };
  const max = { ...plain, variant: "max" };
  /**
   * What a prompt asks for after hooks that change the message they get: the prompt's variant inside the model and
   * beside it.
   * @param {{ providerID: string, id: string, variant?: string }} model @param {(message: any) => void} hooks
   */
  const after = (model, hooks) => {
    const variant = model.variant === undefined ? {} : { variant: model.variant };
    const message = { model: { providerID: model.providerID, modelID: model.id, ...variant }, ...variant };
    hooks(message);
    return askedFor(model, hooksAsked(model, message));
  };
  /** oh-my-openagent's think mode: a variant beside the model, only where it finds none. @param {any} message */
  const think = (message) => {
    if (typeof message.variant !== "string") message.variant = "high";
  };
  /** oh-my-openagent's ultrawork override: its variant beside the model, always. @param {any} message */
  const ultrawork = (message) => {
    message.variant = "xhigh";
    message.thinking = "xhigh";
  };
  assert.equal(after(max, () => {}), undefined, "nothing changed");
  assert.equal(after(max, think), undefined, "think mode leaves the prompt's own variant");
  assert.deepEqual(after(plain, think), { variant: "high" }, "and gives one to a prompt without one");
  assert.deepEqual(after(max, ultrawork), { variant: "xhigh" }, "ultrawork's override replaces the prompt's variant");
  assert.deepEqual(after(plain, ultrawork), { variant: "xhigh" }, "and gives one to a prompt without one");
  assert.deepEqual(after(max, (message) => { message.model.variant = "low"; }), { variant: "low" }, "a variant set inside the model applies when the one beside it stayed");
  assert.deepEqual(after(max, (message) => { delete message.variant; }), {}, "a variant removed beside the model is gone");
  assert.deepEqual(after(max, (message) => { message.model = { providerID: "p", modelID: "m2" }; message.variant = "low"; }), { model: { providerID: "p", id: "m2" }, variant: "low" }, "a model the hooks switched to comes with the variant beside it");
  assert.deepEqual(after(max, (message) => { message.model = { providerID: "p", modelID: "m2" }; delete message.variant; }), { model: { providerID: "p", id: "m2" } }, "or without one, when they removed it");
  assert.equal(after(max, (message) => { delete message.model; }), undefined, "hooks that leave no model ask for nothing");
});

test("a request whose model names no variant runs on the one chat.params gives its agent, and a carried-forward one is resolved again", async () => {
  const { ctx, hooks } = host();
  await registerSessionHooks(ctx, new Map(), {
    "chat.params": async (input) => {
      if (input.agent === "Sisyphus-Junior" && input.message.variant === undefined && input.message.model.variant === undefined) input.message.variant = "max";
    },
  });
  const junior = { sessionID: "ses_j", agent: "Sisyphus-Junior", kind: "primary", model: { providerID: "p", id: "m1", variant: "default" } };
  await hooks["experimental.model.resolve"](junior);
  assert.deepEqual(junior.model, { providerID: "p", id: "m1", variant: "max" });
  const chosen = { sessionID: "ses_c", agent: "Sisyphus-Junior", kind: "primary", model: { providerID: "p", id: "m1", variant: "high" } };
  await hooks["experimental.model.resolve"](chosen);
  assert.deepEqual(chosen.model, { providerID: "p", id: "m1", variant: "high" }, "a variant of the session's own stays");
  const build = { sessionID: "ses_j", agent: "build", kind: "primary", model: { providerID: "p", id: "m1", variant: "max" } };
  await hooks["experimental.model.resolve"](build);
  assert.deepEqual(build.model, { providerID: "p", id: "m1" }, "the variant the bridge gave Sisyphus-Junior is not carried to build");
  const title = { sessionID: "ses_t", agent: "Sisyphus-Junior", kind: "title", model: { providerID: "p", id: "m1" } };
  await hooks["experimental.model.resolve"](title);
  assert.deepEqual(title.model, { providerID: "p", id: "m1" });
});

test("OpenCode 2's default variant is no variant in the 1.x view", () => {
  assert.equal(v1Variant("default"), undefined);
  assert.equal(v1Variant("max"), "max");
  assert.equal(v1Variant(undefined), undefined);
});

test("each request takes its agent's settings, then chat.params, the system transform and the messages transform", async () => {
  /** @type {any[]} */
  const seen = [];
  const { ctx, hooks } = host();
  const settings = new Map([["build", { temperature: 0.2, reasoningEffort: "high" }]]);
  await registerSessionHooks(ctx, settings, {
    "chat.params": async (input, output) => {
      seen.push({ input, output: structuredClone(output) });
      output.topP = 0.9;
      delete output.options.reasoningEffort;
      output.options.custom = 1;
    },
    "experimental.chat.system.transform": async (input, output) => {
      seen.push({ system: input });
      output.system[0] += "!";
      output.system.push("ADDED");
    },
    "experimental.chat.messages.transform": async (_input, output) => {
      const last = output.messages.findLast((/** @type {any} */ m) => m.info.role === "user");
      last.parts.splice(0, 0, { id: "prt_s", sessionID: last.info.sessionID, messageID: last.info.id, type: "text", text: "INJECTED", synthetic: true });
    },
  });
  const call = { type: "tool-call", id: "call_1", name: "glob", input: { pattern: "*" } };
  const result = { type: "tool-result", id: "call_1", name: "glob", result: { type: "text", value: "a.md" } };
  const context = {
    sessionID: "ses_c", agent: "build", model: { providerID: "p", id: "m0" },
    system: [{ type: "text", text: "base", metadata: { key: 1 } }],
    messages: [
      { id: "msg_1", role: "user", content: [{ type: "text", text: "find" }] },
      { id: "msg_2", role: "assistant", content: [call] },
      { id: "msg_3", role: "tool", content: [result] },
      { id: "msg_4", role: "user", content: [{ type: "text", text: "question" }] },
    ],
    options: { maxTokens: 32000, seed: 1 },
  };
  await hooks.context(context);
  assert.deepEqual(seen[0].output, { options: { reasoningEffort: "high" }, temperature: 0.2, topP: undefined, topK: undefined, maxOutputTokens: 32000 }, "chat.params sees the agent's settings");
  assert.equal(seen[0].input.agent, "build");
  assert.deepEqual(seen[0].input.message, { id: "msg_4", sessionID: "ses_c", role: "user", agent: "build", model: { providerID: "p", modelID: "m0" } });
  assert.deepEqual(seen[1].system, { sessionID: "ses_c", model: { id: "m0", providerID: "p", modelID: "m0" } });
  assert.deepEqual(context.options, { maxTokens: 32000, seed: 1, temperature: 0.2, topP: 0.9, custom: 1 });
  assert.deepEqual(context.system, [{ type: "text", text: "base!", metadata: { key: 1 } }, { type: "text", text: "ADDED" }]);
  assert.deepEqual(context.messages.at(-1)?.content, [{ type: "text", text: "INJECTED" }, { type: "text", text: "question" }]);
  assert.equal(context.messages[1].content[0], call, "tool calls travel unchanged");
  assert.equal(context.messages[2].content[0], result, "tool results travel unchanged");
});

test("messages the hooks leave alone are not rebuilt, and text the hooks add as entries becomes messages", () => {
  const messages = [{ id: "msg_1", role: "user", content: [{ type: "text", text: "hi" }] }, { id: "msg_2", role: "assistant", content: [{ type: "reasoning", text: "r" }, { type: "text", text: "ok" }] }];
  const origins = v1Messages("ses_m", messages, { agent: "build", model: { providerID: "p", id: "m0" } });
  assert.deepEqual(origins.entries.map((entry) => [entry.info.role, entry.parts.map((part) => part.type)]), [["user", ["text"]], ["assistant", ["opencode:reasoning", "text"]]]);
  assert.deepEqual(requestMessages(origins.entries, origins), messages);
  origins.entries.push({ info: { id: "msg_new", sessionID: "ses_m", role: "user" }, parts: [{ id: "prt_n", sessionID: "ses_m", messageID: "msg_new", type: "text", text: "[internal] Continue." }] });
  origins.entries[1].parts.splice(1, 1);
  assert.deepEqual(requestMessages(origins.entries, origins), [messages[0], { ...messages[1], content: [messages[1].content[0]] }, { role: "user", content: [{ type: "text", text: "[internal] Continue." }] }]);
});

test("chat.headers sets the headers of the session's model requests", async () => {
  const { ctx, hooks } = host();
  await registerSessionHooks(ctx, new Map(), {
    "chat.headers": async (input, output) => {
      assert.equal(input.provider.info.id, "p");
      output.headers["x-initiator"] = "agent";
      delete output.headers["x-drop"];
    },
  });
  const request = { sessionID: "ses_h", agent: "build", model: { providerID: "p", id: "m0" }, kind: "primary", headers: { "x-keep": "1", "x-drop": "1" } };
  await hooks["model.request"](request);
  assert.deepEqual(request.headers, { "x-keep": "1", "x-initiator": "agent" });
});
