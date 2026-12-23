// @ts-check
// A compaction oh-my-openagent asks for, with its todo continuation on, is followed by the chat requests OpenCode 1.x
// sent after it. With only Thunderkit installed, one `build` session: the scripted model writes two pending todos, and
// its next request fails with a provider error naming a token limit. oh-my-openagent's context-window recovery then
// calls `summarize`, which the bridge runs as OpenCode's compaction, and the session continues with OpenCode 1.x's
// continuation message. OpenCode 1.19.6 compacted and continued within one run, so oh-my-openagent heard the session go
// idle once, after the continued turn; its `todo-continuation-enforcer` then counted down and asked once for the open
// todos. The chat requests after the error are therefore the summary, the continued turn and the enforcer's turn, and
// no more.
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
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b12p-compaction-todos.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const COMPACTING = /\[thunderkit\] oh-my-openagent's experimental\.session\.compacting adds its context to OpenCode's compaction requests/;

const pending = scenario.todos.map((/** @type {any} */ todo) => ({ content: todo.content, status: "pending", priority: todo.priority }));

/** @param {any} content */
const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((/** @type {any} */ part) => part.text ?? "").join(""));
/** The text of the last message of a role in a recorded chat request. @param {any} chat @param {string} role */
const lastOf = (chat, role) => textOf(chat.body.messages.filter((/** @type {any} */ message) => message.role === role).at(-1)?.content);

/** OpenCode's summary template from its summary instruction, filled with "(none)" so the summary passes its check. @param {any} chat */
function filledTemplate(chat) {
  const template = /<template>\n([\s\S]*?)<\/template>/.exec(lastOf(chat, "user"))?.[1];
  if (template === undefined) throw new Error("OpenCode's summary instruction carries no template");
  return template.replace(/\[[^\]]*\]/g, "(none)");
}

/**
 * The scripted model, which names each chat request by what it asks (`answeredWith`): the prompt writes the todos and
 * then meets the token-limit error, the summary request gets the filled template after a pause, and the continuation
 * and the todo continuation each get a short text.
 * @param {any} chat
 */
function reply(chat) {
  const user = lastOf(chat, "user");
  const answer = (/** @type {string} */ kind, /** @type {any} */ value) => {
    chat.answeredWith = kind;
    return value;
  };
  if (user.includes(scenario.summaryTemplate)) return answer("summary", { text: filledTemplate(chat), delayMs: scenario.summaryDelayMs });
  if (user === scenario.prompt) {
    return chat.body.messages.at(-1)?.role === "tool"
      ? answer("token-limit-error", { error: { status: 400, message: scenario.tokenLimitError } })
      : answer("todowrite", { tool: "todowrite", input: { todos: pending } });
  }
  if (user.includes(scenario.continuation)) return answer("continuation", { text: scenario.replies.continued });
  if (user.includes(scenario.todoDirective)) return answer("todo-continuation", { text: scenario.replies.enforced });
  return answer("other", { text: scenario.replies.other });
}

/** oh-my-openagent's user configuration: every agent and category on the scripted model; its hooks all on. */
const userConfig = {
  agents: Object.fromEntries(scenario.agents.map((/** @type {string} */ name) => [name, { model: scenario.model }])),
  categories: Object.fromEntries(scenario.categories.map((/** @type {string} */ name) => [name, { model: scenario.model }])),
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

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b12p-compaction-todos-"));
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
  const chats = () => run.provider.chats();
  await run.client.prompt(id, scenario.prompt);
  run.failure = await run.stream.waitFor((/** @type {any} */ event) => event.data?.sessionID === id && event.type === "session.execution.failed", 120_000);
  await until(() => chats().find((/** @type {any} */ chat) => chat.answeredWith === "continuation"), "the session continues after oh-my-openagent's compaction", 90_000);
  // Then wait until no chat request has come for a while and the session is idle: the enforcer counts down two
  // seconds after the idle it acts on, and a second turn would follow within that.
  let seen = chats().length;
  let quietSince = Date.now();
  await until(async () => {
    if (chats().length !== seen) {
      seen = chats().length;
      quietSince = Date.now();
      return undefined;
    }
    const active = JSON.stringify(await run.client.request("GET", "/api/session/active")).includes(id);
    return !active && Date.now() - quietSince >= scenario.quietMs ? true : undefined;
  }, "the session settles", 120_000);
  await run.stream.close();
  // oh-my-openagent writes its log every half second.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  run.omoLog = readFileSync(join(run.sandbox.tmp, "oh-my-opencode.log"), "utf8");
});

after(async () => {
  await run.stream?.close();
  await run.server?.stop();
  await run.provider?.close();
  await run.registry?.close();
  if (process.env.THUNDERKIT_E2E_KEEP === undefined) {
    for (const path of [run.scratch, run.sandbox?.root]) if (path) rmSync(path, { recursive: true, force: true });
  }
});

/** oh-my-openagent's log lines that name the session. @param {RegExp} pattern */
const omoLines = (pattern) => run.omoLog.split("\n").filter((/** @type {string} */ line) => pattern.test(line) && line.includes(run.session.id));

test("after the compaction oh-my-openagent asked for, the chat requests are OpenCode 1.x's: the summary, the continued turn and the todo continuation", (t) => {
  const kinds = run.provider.chats().map((/** @type {any} */ chat) => chat.answeredWith);
  t.diagnostic(`chat requests: ${kinds.join(", ")}`);
  assert.match(run.failure.data.error.message, /token limit/, "the prompt's turn failed with the provider's token-limit error");
  const error = kinds.indexOf("token-limit-error");
  assert.deepEqual(kinds.slice(0, error + 1), ["todowrite", "token-limit-error"], "the prompt wrote the todos, then met the error");
  assert.deepEqual(kinds.slice(error + 1), scenario.expectedAfterError, "in order and in number");
});

test("the todo continuation asks once for both open todos, counted down from the continued turn's end", (t) => {
  const chats = run.provider.chats();
  const enforced = chats.filter((/** @type {any} */ chat) => chat.answeredWith === "todo-continuation");
  assert.equal(enforced.length, 1, "one todo continuation");
  const text = lastOf(enforced[0], "user");
  t.diagnostic(text.split("\n").slice(-4).join(" | "));
  assert.match(text, /\[Status: 0\/2 completed, 2 remaining\]/);
  for (const todo of scenario.todos) assert.ok(text.includes(`- [pending] ${todo.content}`), `it lists ${todo.content}`);
  assert.equal(omoLines(/\[todo-continuation-enforcer\] Injecting continuation/).length, 1, "oh-my-openagent's enforcer injected once");
  assert.equal(omoLines(/\[todo-continuation-enforcer\] Session compacted: armed compaction guard/).length, 1, "it heard the compaction once");
});

test("oh-my-openagent hears no idle between the compaction and the continued turn, as OpenCode 1.x ran both in one run", () => {
  assert.match(run.server.log(), new RegExp(`\\[thunderkit\\] session ${run.session.id} continues after the compaction oh-my-openagent asked for`));
  assert.match(run.server.log(), new RegExp(`\\[thunderkit\\] session ${run.session.id}'s compaction run ended without an idle for oh-my-openagent: the session continues, as OpenCode 1\\.x continued it within the same run`));
  // The enforcer still counts the token-limit error until the continuation's message arrives: an idle it heard between
  // the compaction and the continued turn would be skipped for that error, as the compaction run's idle was before.
  const enforcer = omoLines(/\[todo-continuation-enforcer\]/);
  const armed = enforcer.findIndex((/** @type {string} */ line) => line.includes("Session compacted: armed compaction guard"));
  assert.ok(armed !== -1, "the enforcer heard the compaction");
  const next = enforcer.slice(armed + 1);
  assert.ok(!next.some((/** @type {string} */ line) => line.includes("Skipped: token limit error detected")), `no idle before the continued turn's: ${next.map((/** @type {string} */ line) => line.slice(25, 110)).join(" | ")}`);
  assert.ok(next.some((/** @type {string} */ line) => line.includes("Countdown started")), "the continued turn's idle starts the countdown");
});
