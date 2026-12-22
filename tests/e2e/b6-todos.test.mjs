// @ts-check
// Todo lists drive oh-my-openagent's todo continuation through the bridge. With only Thunderkit installed:
// - the scripted model's first request offers `todowrite` (outside Code Mode, with the description oh-my-openagent's
//   `tool.definition` hook gives it) and `todoread`; the model writes two pending todos and stops;
// - when the session goes idle, oh-my-openagent's `todo-continuation-enforcer` reads the open todos and prompts the
//   session again: a new chat request, recorded after the title request, carries its continuation with both todos;
// - the model completes both todos and stops, and no further chat request arrives within the harness wait.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TODOWRITE_DESCRIPTION } from "../../opencode/bridge/todos.js";
import { createSandbox, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b6-todos.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "47010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const TODO_TOOLS = /\[thunderkit\] todo lists kept for oh-my-openagent: registered todowrite and todoread/;
const ENDED = /^session\.execution\.(succeeded|failed|interrupted)$/;

const pending = scenario.todos.map((/** @type {any} */ todo) => ({ content: todo.content, status: "pending", priority: todo.priority }));
const completed = pending.map((/** @type {any} */ todo) => ({ ...todo, status: "completed" }));

/** The scripted replies, in the order the chat requests arrive; a request after the last gets a closing text. */
const PLAN = [
  { tool: "todowrite", input: { todos: pending } },
  { text: scenario.replies.stop },
  { tool: "todowrite", input: { todos: completed } },
  { text: scenario.replies.done },
];

/** oh-my-openagent's user configuration: every agent and category on the scripted model. */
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
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b6-todos-"));
  run.provider = await startScriptedProvider({ port: base, replies: PLAN });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url, omo: userConfig });
  run.server = await startServer(run.sandbox, { port: base + 2 });
  await waitForLog(run.server.log, LOADED, 600_000);
  await waitForLog(run.server.log, TODO_TOOLS, 30_000);
  run.client = connect(run.server);
  run.stream = run.client.events();
  await run.stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  run.session = (await run.client.createSession({ agent: scenario.agent })).data;
  const id = run.session.id;
  const ends = () => run.stream.recorded.filter((/** @type {any} */ event) => event.data?.sessionID === id && ENDED.test(event.type));
  const active = async () => JSON.stringify(await run.client.request("GET", "/api/session/active")).includes(id);
  await run.client.prompt(id, scenario.prompt);
  // The model writes the todos and stops; the session goes idle.
  run.firstEnd = await until(() => ends()[0], "the first execution ends");
  run.chatsAtFirstEnd = run.provider.chats().length;
  // At idle, oh-my-openagent's continuation prompts the session: a second execution, in which the model completes both.
  run.secondEnd = await until(() => ends()[1], "an execution started by the continuation ends");
  await until(async () => ((await active()) ? undefined : true), "the session leaves the active list");
  run.chatsAtSecondIdle = run.provider.chats().length;
  // The harness wait: oh-my-openagent's continuation waits two seconds after idle; nothing more may arrive.
  await new Promise((resolve) => setTimeout(resolve, scenario.quietMs));
  run.endsAfterWait = ends().length;
  await run.stream.close();
  run.omoLog = readFileSync(join(run.sandbox.tmp, "oh-my-opencode.log"), "utf8");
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

/** @param {any} content */
const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((/** @type {any} */ part) => part.text ?? "").join(""));
/** The text of the last message of a role in a recorded chat request. @param {any} chat @param {string} role */
const lastOf = (chat, role) => textOf(chat.body.messages.filter((/** @type {any} */ message) => message.role === role).at(-1)?.content);
/** oh-my-openagent's own log lines that name the session. @param {RegExp} pattern */
const omoLines = (pattern) => run.omoLog.split("\n").filter((/** @type {string} */ line) => pattern.test(line) && line.includes(run.session.id));

test("the first request offers todowrite outside Code Mode, with the description oh-my-openagent gives it, and todoread", (t) => {
  const offered = run.provider.chats()[0].body.tools.map((/** @type {any} */ tool) => tool.function);
  const todowrite = offered.find((/** @type {any} */ tool) => tool.name === "todowrite");
  assert.ok(todowrite, `todowrite is offered to the model (offered: ${offered.map((/** @type {any} */ tool) => tool.name).join(", ")})`);
  assert.ok(offered.some((/** @type {any} */ tool) => tool.name === "todoread"), "todoread is offered to the model");
  assert.equal(todowrite.parameters.properties.todos.type, "array");
  assert.deepEqual(todowrite.parameters.required, ["todos"]);
  t.diagnostic(`todowrite description: ${JSON.stringify(todowrite.description.slice(0, 160))}`);
  assert.notEqual(todowrite.description, TODOWRITE_DESCRIPTION, "oh-my-openagent's tool.definition hook rewrote the description");
  assert.match(run.server.log(), /\[thunderkit\] oh-my-openagent rewrote the definitions of [^\n]*\btodowrite\b/);
});

test("the scripted model writes two pending todos with todowrite and stops; the result is OpenCode 1.x's JSON list", () => {
  assert.equal(run.firstEnd.type, "session.execution.succeeded");
  assert.equal(run.chatsAtFirstEnd, 2, "the todo write and the stop");
  assert.equal(lastOf(run.provider.chats()[1], "tool"), JSON.stringify(pending, null, 2));
});

test("at idle, todo-continuation-enforcer prompts the session again: a chat request after the title request carries both open todos", (t) => {
  const requests = run.provider.requests;
  const chats = run.provider.chats();
  assert.ok(chats.length >= 3, "a chat request arrives after the session stopped");
  const continuation = chats[2];
  const title = requests.findIndex((/** @type {any} */ request) => request.kind === "title");
  assert.ok(title !== -1 && requests.indexOf(continuation) > title, "the continuation's chat request is recorded after the title request");
  assert.ok(requests.indexOf(continuation) > requests.indexOf(chats[1]), "and after the request the model stopped in");
  const prompt = lastOf(continuation, "user");
  t.diagnostic(`continuation: ${JSON.stringify(prompt.slice(0, 400))}`);
  assert.notEqual(prompt, scenario.prompt);
  for (const todo of pending) assert.ok(prompt.includes(todo.content), `the continuation names the open todo "${todo.content}"`);
  assert.ok(prompt.includes(scenario.marker), "the continuation is oh-my-openagent's internal prompt");
  assert.match(run.server.log(), /\[thunderkit\] oh-my-openagent's promptAsync reaches OpenCode as a synthetic message/);
  assert.match(run.server.log(), /\[thunderkit\] oh-my-openagent's session\.todo served from the todo lists the bridge keeps/);
  assert.ok(omoLines(/\[todo-continuation-enforcer\] Injection successful/).length > 0, "oh-my-openagent's log shows its continuation sent for the session");
});

test("once every todo is completed, no further chat request arrives within the harness wait", (t) => {
  assert.equal(run.secondEnd.type, "session.execution.succeeded");
  assert.equal(run.chatsAtSecondIdle, 4, "the continuation, the completing write and the closing text");
  assert.equal(lastOf(run.provider.chats()[3], "tool"), JSON.stringify(completed, null, 2));
  t.diagnostic(`chat requests after a ${scenario.quietMs} ms wait: ${run.provider.chats().length}`);
  assert.equal(run.provider.chats().length, run.chatsAtSecondIdle, "no chat request after the session went idle with every todo completed");
  assert.equal(run.endsAfterWait, 2, "no further execution started");
  assert.ok(omoLines(/\[todo-continuation-enforcer\] All todos complete/).length > 0, "oh-my-openagent read the completed list at idle");
});
