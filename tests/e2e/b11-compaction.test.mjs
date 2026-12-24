// @ts-check
// Compaction keeps oh-my-openagent's context and continues. With only Thunderkit installed, one `build` session:
// - the scripted model writes two todos; a compaction the user asks for (`session.compact`) sends OpenCode's summary
//   request with oh-my-openagent's `compaction-context-injector` text in it, before OpenCode's own instruction, and
//   leaves the session idle, as OpenCode 1.x left a compaction nobody asked to continue;
// - the todos survive it: `compaction-todo-preserver` finds them in place, and `todoread` afterwards lists both;
// - a provider error naming a token limit makes oh-my-openagent's context-window recovery call `summarize`, which the
//   bridge runs as `session.compact`; its autocontinue hook leaves the continuation on, so the session continues with
//   OpenCode 1.x's continuation message: the next chat request is recorded, and its `todoread` still lists both todos.
// oh-my-openagent's todo continuation is switched off here, so only the compaction continues the session.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b11-compaction.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const COMPACTING = /\[thunderkit\] oh-my-openagent's experimental\.session\.compacting adds its context to OpenCode's compaction requests/;
const ENDED = /^session\.execution\.(succeeded|failed|interrupted)$/;

const pending = scenario.todos.map((/** @type {any} */ todo) => ({ content: todo.content, status: "pending", priority: todo.priority }));

/** @param {any} content */
const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((/** @type {any} */ part) => part.text ?? "").join(""));
/** The text of the last message of a role in a recorded chat request. @param {any} chat @param {string} role */
const lastOf = (chat, role) => textOf(chat.body.messages.filter((/** @type {any} */ message) => message.role === role).at(-1)?.content);
/**
 * OpenCode's summary request, which ends with its own summary instruction and template (a first summary, or an update
 * of the checkpoint an earlier compaction left).
 * @param {any} chat
 */
const isSummary = (chat) => lastOf(chat, "user").includes(scenario.summaryTemplate);
/** A chat request in the turn OpenCode 1.x's continuation started. @param {any} chat */
const continues = (chat) => lastOf(chat, "user").includes(scenario.continuation);
/** The chat request the continuation itself sent (the turn's first). @param {any} chat */
const isContinuation = (chat) => continues(chat) && chat.body.messages.at(-1)?.role === "user";

/**
 * OpenCode's summary template, filled: every placeholder becomes "(none)", so the summary passes OpenCode's check of
 * the template's headings.
 * @param {any} chat
 */
function filledTemplate(chat) {
  const template = /<template>\n([\s\S]*?)<\/template>/.exec(lastOf(chat, "user"))?.[1];
  if (template === undefined) throw new Error("OpenCode's summary instruction carries no template");
  return template.replace(/\[[^\]]*\]/g, "(none)");
}

/**
 * The scripted model: it answers each chat request by what it asks. The summary request gets the filled template; the
 * plan prompt writes the todos, the check prompt and the continuation read them, and the resume prompt gets a
 * token-limit error.
 * @param {any} chat
 */
function reply(chat) {
  if (isSummary(chat)) return { text: filledTemplate(chat) };
  const messages = chat.body.messages;
  const user = lastOf(chat, "user");
  if (messages.at(-1)?.role === "tool") {
    if (user === scenario.prompts.plan) return { text: scenario.replies.planned };
    if (user === scenario.prompts.check) return { text: scenario.replies.checked };
    if (continues(chat)) return { text: scenario.replies.continued };
    return { text: scenario.replies.other };
  }
  if (user === scenario.prompts.plan) return { tool: "todowrite", input: { todos: pending } };
  if (user === scenario.prompts.check || continues(chat)) return { tool: "todoread", input: {} };
  if (user === scenario.prompts.resume) return { error: { status: 400, message: scenario.tokenLimitError } };
  return { text: scenario.replies.other };
}

/** oh-my-openagent's user configuration: every agent and category on the scripted model, its todo continuation off. */
const userConfig = {
  agents: Object.fromEntries(scenario.agents.map((/** @type {string} */ name) => [name, { model: scenario.model }])),
  categories: Object.fromEntries(scenario.categories.map((/** @type {string} */ name) => [name, { model: scenario.model }])),
  "[opencode]": { disabled_hooks: scenario.disabledHooks },
};

/** @type {any} */ let run = {};

/**
 * Poll until `check` gives a value other than undefined.
 * @template T @param {() => T | undefined | Promise<T | undefined>} check @param {string} what @param {number} [timeoutMs]
 * @returns {Promise<T>}
 */
async function until(check, what, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`${what}: not within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b11-compaction-"));
  run.provider = await startScriptedProvider({ port: base, reply });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url, omo: userConfig });
  run.server = await startServer(run.sandbox, { port: base + 2 });
  await waitForLog(run.server.log, LOADED, 600_000);
  await waitForLog(run.server.log, COMPACTING, 30_000);
  run.client = connect(run.server);
  run.stream = run.client.events();
  await run.stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  run.session = (await run.client.createSession({ agent: scenario.agent })).data;
  const id = run.session.id;
  /** @param {RegExp} type */
  const events = (type) => run.stream.recorded.filter((/** @type {any} */ event) => event.data?.sessionID === id && type.test(event.type));
  const ends = () => events(ENDED);
  const active = async () => JSON.stringify(await run.client.request("GET", "/api/session/active")).includes(id);
  const settled = () => until(async () => ((await active()) ? undefined : true), "the session leaves the active list");

  // The model writes the two todos and stops.
  await run.client.prompt(id, scenario.prompts.plan);
  await until(() => ends()[0], "the plan turn ends");
  await settled();
  await sleep(scenario.turnGapMs);

  // A compaction the user asks for.
  run.chatsBeforeManual = run.provider.chats().length;
  run.manualItem = (await run.client.request("POST", `/api/session/${id}/compact`, {})).data;
  run.manualEnd = await until(() => events(/^session\.compaction\.(ended|failed)$/)[0], "the compaction the user asked for ends");
  await until(() => ends()[1], "the compaction's run ends");
  await settled();
  run.chatsAfterManual = run.provider.chats().length;
  await sleep(scenario.quietMs);
  run.chatsAfterQuiet = run.provider.chats().length;

  // The todos after the compaction.
  await run.client.prompt(id, scenario.prompts.check);
  run.checkEnd = await until(() => ends()[2], "the check turn ends");
  await settled();
  await sleep(scenario.turnGapMs);

  // A token-limit error: oh-my-openagent compacts the session and the session continues.
  run.chatsBeforeResume = run.provider.chats().length;
  await run.client.prompt(id, scenario.prompts.resume);
  run.continuation = await until(() => run.provider.chats().find(isContinuation), "a chat request continues the session after oh-my-openagent's compaction", 90_000);
  await until(() => run.provider.chats().slice(run.provider.chats().indexOf(run.continuation) + 1).find((/** @type {any} */ chat) => continues(chat) && chat.body.messages.at(-1)?.role === "tool"), "the continued turn reads the todos");
  await until(() => (ends().length > 3 && ends().length === events(/^session\.execution\.started$/).length ? true : undefined), "the continued run ends");
  await settled();
  run.compactionStarts = events(/^session\.compaction\.started$/);
  await run.stream.close();
  // oh-my-openagent writes its log every half second: wait for the lines of the second compaction.
  const omoLog = () => readFileSync(join(run.sandbox.tmp, "oh-my-opencode.log"), "utf8");
  run.omoLog = await until(() => {
    const text = omoLog();
    return text.includes("[auto-compact] session.error received") && text.split("[compaction-todo-preserver] Captured todo snapshot").length > 2 ? text : undefined;
  }, "oh-my-openagent's log shows its context-window recovery and both compactions", 30_000).catch(() => omoLog());
});

after(async () => {
  await run.stream?.close();
  await run.server?.stop();
  await run.provider?.close();
  await run.registry?.close();
  if (process.env.THUNDERKIT_E2E_KEEP === undefined) {
    for (const path of [run.sandbox?.root, run.scratch]) if (path) rmSync(path, { recursive: true, force: true });
  }
});

/** oh-my-openagent's own log lines that name the session. @param {RegExp} pattern */
const omoLines = (pattern) => run.omoLog.split("\n").filter((/** @type {string} */ line) => pattern.test(line) && line.includes(run.session.id));
/** The summary requests, in order. */
const summaries = () => run.provider.chats().filter(isSummary);
/**
 * Where oh-my-openagent's compaction context sits in a summary request: the index of the message carrying it, and of
 * OpenCode's instruction.
 * @param {any} chat
 */
function contextPlace(chat) {
  const messages = chat.body.messages;
  return {
    context: messages.findIndex((/** @type {any} */ message) => message.role === "user" && scenario.contextMarkers.every((/** @type {string} */ marker) => textOf(message.content).includes(marker))),
    instruction: messages.findIndex((/** @type {any} */ message) => message.role === "user" && textOf(message.content).includes(scenario.summaryTemplate)),
  };
}

test("session.compact sends OpenCode's summary request with compaction-context-injector's text in it, before OpenCode's own instruction", (t) => {
  assert.equal(run.manualItem.type, "compaction");
  assert.equal(run.manualEnd.type, "session.compaction.ended", `the compaction succeeded: ${JSON.stringify(run.manualEnd.data).slice(0, 300)}`);
  assert.equal(run.manualEnd.data.reason, "manual");
  const manual = run.provider.chats()[run.chatsBeforeManual];
  assert.ok(manual !== undefined && isSummary(manual), "the first chat request after the compaction was asked for is OpenCode's summary request");
  const place = contextPlace(manual);
  t.diagnostic(`summary request: ${manual.body.messages.length} messages; oh-my-openagent's context at ${place.context}, OpenCode's instruction at ${place.instruction}`);
  assert.ok(place.context !== -1, "a user message carries oh-my-openagent's compaction context");
  assert.ok(place.context < place.instruction, "and comes before OpenCode's summary instruction");
  assert.match(run.server.log(), new RegExp(`\\[thunderkit\\] oh-my-openagent's context joined the compaction request of session ${run.session.id}`));
  assert.ok(omoLines(/\[compaction-context-injector\] Captured agent checkpoint before compaction/).length > 0, "compaction-context-injector captured the session's agent before the compaction");
});

test("a compaction the user asks for leaves the session idle: no chat request follows it", (t) => {
  t.diagnostic(`chat requests: ${run.chatsBeforeManual} before, ${run.chatsAfterManual} after the compaction, ${run.chatsAfterQuiet} after ${scenario.quietMs} ms`);
  assert.equal(run.chatsAfterManual, run.chatsBeforeManual + 1, "only the summary request");
  assert.equal(run.chatsAfterQuiet, run.chatsAfterManual, "nothing continues the session");
  assert.ok(!run.provider.chats().slice(0, run.chatsBeforeResume).some(isContinuation), "no continuation before oh-my-openagent's own compaction");
});

test("todos survive the compaction: compaction-todo-preserver finds both in place, and todoread afterwards lists them", (t) => {
  const captured = omoLines(/\[compaction-todo-preserver\] Captured todo snapshot/);
  t.diagnostic(captured[0] ?? "no snapshot line");
  assert.equal(captured.length, 2, "the preserver took a snapshot as each of the two compactions started");
  assert.ok(captured.every((/** @type {string} */ line) => line.includes('"count":2')), "each snapshot holds both todos");
  assert.ok(omoLines(/\[compaction-todo-preserver\] Skipped restore \(todos already present\)/).length >= 2, "after each compaction the preserver found them still there");
  const check = run.provider.chats().find((/** @type {any} */ chat) => lastOf(chat, "user") === scenario.prompts.check && chat.body.messages.at(-1)?.role === "tool");
  assert.ok(check, "the check turn read the todos");
  assert.equal(lastOf(check, "tool"), JSON.stringify(pending, null, 2));
  assert.equal(run.checkEnd.type, "session.execution.succeeded");
});

test("oh-my-openagent's summarize, called after a token-limit error, reaches session.compact", (t) => {
  const failure = run.stream.recorded.find((/** @type {any} */ event) => event.data?.sessionID === run.session.id && event.type === "session.execution.failed");
  assert.ok(failure, "the resume turn failed with the provider's error");
  assert.match(failure.data.error.message, /token limit/);
  assert.ok(omoLines(/\[auto-compact\] session\.error received/).length > 0, "oh-my-openagent's context-window recovery heard the error");
  const line = run.server.log().match(new RegExp(`\\[thunderkit\\] oh-my-openagent's summarize of session ${run.session.id} runs as OpenCode's compaction (\\S+); the session continues after it`));
  assert.ok(line, "the bridge ran oh-my-openagent's summarize as OpenCode's compaction");
  t.diagnostic(line[0]);
  const started = run.compactionStarts.map((/** @type {any} */ event) => event.data);
  assert.equal(started.length, 2, `two compactions: ${JSON.stringify(started)}`);
  assert.deepEqual({ reason: started[1].reason, inputID: started[1].inputID }, { reason: "manual", inputID: line[1] }, "the second compaction is the one session.compact admitted");
  const second = summaries()[1];
  assert.ok(second !== undefined && run.provider.chats().indexOf(second) >= run.chatsBeforeResume, "a second summary request follows the error");
  const place = contextPlace(second);
  assert.ok(place.context !== -1 && place.context < place.instruction, "it carries oh-my-openagent's compaction context too");
});

test("oh-my-openagent's autocontinue hook leaves the continuation on: the next chat request continues the session, and its todoread still lists both todos", (t) => {
  const chats = run.provider.chats();
  const second = summaries()[1];
  assert.ok(chats.indexOf(run.continuation) > chats.indexOf(second), "the continuation's request comes after the summary request");
  assert.equal(chats.indexOf(run.continuation), chats.indexOf(second) + 1, "it is the next chat request");
  t.diagnostic(`continuation: ${JSON.stringify(lastOf(run.continuation, "user"))}`);
  assert.match(run.server.log(), new RegExp(`\\[thunderkit\\] session ${run.session.id} continues after the compaction oh-my-openagent asked for`));
  const read = chats.slice(chats.indexOf(run.continuation) + 1).find((/** @type {any} */ chat) => continues(chat) && chat.body.messages.at(-1)?.role === "tool");
  assert.equal(lastOf(read, "tool"), JSON.stringify(pending, null, 2), "the todos survived oh-my-openagent's compaction");
  assert.equal(chats.filter(isContinuation).length, 1, "the session was continued once");
});
