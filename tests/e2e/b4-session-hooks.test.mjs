// @ts-check
// oh-my-openagent's prompt and request hooks shape what OpenCode 2 sends to the model. With only Thunderkit installed
// and oh-my-openagent's default ultrawork mode on, in a session on its default agent and in one on OpenCode's own
// `build` agent:
// - a prompt with `think` is served by the model's `high` variant (think-mode), and the next prompt by the session's
//   own selection again;
// - a prompt with `hyperplan ultrawork` reaches the model with keyword-detector's `<hyperplan-ultrawork-mode>` text;
// - the system text carries the ultrawork guidance oh-my-openagent's system transform adds.
// oh-my-openagent also learns each session's agent from its prompts, so agent-usage-reminder extends a glob result in
// a Sisyphus-Junior session and leaves the build session's alone, as under OpenCode 1.x; and edit-error-recovery
// recognises OpenCode 2's wording of a failed edit, while the model reads OpenCode's own wording.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { SCRIPTED_MODELS, startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b4-session-hooks.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "47010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const HOOKED = /\[thunderkit\] oh-my-openagent prompt and request hooks run on every session: chat\.message, chat\.params, chat\.headers, experimental\.chat\.system\.transform, experimental\.chat\.messages\.transform/;
const { markers, prompts, replies } = scenario;

/** oh-my-openagent's user configuration: every agent and category on the scripted model, plus the scenario's. */
const userConfig = {
  ...scenario.user,
  agents: Object.fromEntries(scenario.agents.map((/** @type {string} */ name) => [name, { model: scenario.model }])),
  categories: Object.fromEntries(scenario.categories.map((/** @type {string} */ name) => [name, { model: scenario.model }])),
};

/** The sessions, in the order they run: agent (none: oh-my-openagent's default) and prompts. */
const SESSIONS = /** @type {const} */ ([
  ["omo", undefined, ["first", "think", "plain", "keyword"]],
  ["build", "build", ["first", "think", "plain", "keyword", "search", "edit"]],
  ["junior", "Sisyphus-Junior", ["search"]],
]);
/** The scripted replies of each prompt. */
const REPLIES = { first: [replies.text], think: [replies.text], plain: [replies.text], keyword: [replies.text], search: [replies.glob, replies.text], edit: [replies.read, replies.edit, replies.text] };

/** @type {any} */ let run = {};

/**
 * The end of a session's execution, from the events recorded after a given point, once the server no longer lists
 * the session as active.
 * @param {string} sessionID @param {number} from
 */
async function ended(sessionID, from) {
  const deadline = Date.now() + 120_000;
  /** @type {any} */
  let event;
  while (event === undefined) {
    if (Date.now() > deadline) throw new Error(`session ${sessionID} did not end`);
    event = run.stream.recorded.slice(from).find((/** @type {any} */ e) => e.data?.sessionID === sessionID && /^session\.execution\.(succeeded|failed|interrupted)$/.test(e.type));
    if (event === undefined) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  while (JSON.stringify(await run.client.request("GET", "/api/session/active")).includes(sessionID)) {
    if (Date.now() > deadline) throw new Error(`session ${sessionID} still active`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return event;
}

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b4-session-hooks-"));
  const scripted = SESSIONS.flatMap(([, , keys]) => keys.flatMap((key) => REPLIES[key]));
  run.provider = await startScriptedProvider({ port: base, replies: scripted });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url, omo: userConfig });
  // The scripted model declares a `high` variant.
  const configPath = join(run.sandbox.config, "opencode", "opencode.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  config.providers.scripted.models = SCRIPTED_MODELS;
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  for (const [path, text] of Object.entries(scenario.files)) writeFileSync(join(run.sandbox.work, path), text);
  run.server = await startServer(run.sandbox, { port: base + 2 });
  await waitForLog(run.server.log, LOADED, 600_000);
  await waitForLog(run.server.log, HOOKED, 30_000);
  run.client = connect(run.server);
  run.stream = run.client.events();
  await run.stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  run.sessions = {};
  for (const [name, agent, keys] of SESSIONS) {
    const session = (await run.client.createSession(agent === undefined ? {} : { agent })).data;
    run.sessions[name] = {};
    for (const key of keys) {
      const chats = run.provider.chats().length;
      const mark = run.stream.recorded.length;
      await run.client.prompt(session.id, prompts[key]);
      const end = await ended(session.id, mark);
      run.sessions[name][key] = { ended: end.type, chats: run.provider.chats().slice(chats) };
    }
  }
  await run.stream.close();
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
const textOf = (content) => (typeof content === "string" ? content : content.map((/** @type {any} */ part) => part.text ?? "").join(""));
/** The system text of a recorded chat request. @param {any} chat */
const systemText = (chat) => chat.body.messages.filter((/** @type {any} */ m) => m.role === "system").map((/** @type {any} */ m) => textOf(m.content)).join("\n");
/** The last user message of a recorded chat request. @param {any} chat */
const lastUser = (chat) => textOf(chat.body.messages.filter((/** @type {any} */ m) => m.role === "user").at(-1).content);
/** The result of the last tool call in a recorded chat request. @param {any} chat */
const lastResult = (chat) => textOf(chat.body.messages.filter((/** @type {any} */ m) => m.role === "tool").at(-1).content);

test("a prompt with hyperplan ultrawork reaches the model with keyword-detector's text, on oh-my-openagent's default agent and on build", (t) => {
  for (const name of ["omo", "build"]) {
    const { ended: end, chats } = run.sessions[name].keyword;
    assert.equal(end, "session.execution.succeeded", name);
    assert.equal(chats.length, 1, name);
    const text = lastUser(chats[0]);
    t.diagnostic(`${name} prompt as sent: ${JSON.stringify(text.slice(0, 300))}`);
    assert.ok(text.startsWith(prompts.keyword), `${name}: the prompt stays first`);
    assert.ok(text.includes(markers.keyword), `${name}: the request carries ${markers.keyword}`);
  }
});

test("a think prompt is served by the high variant, and the next prompt by the session's own selection again", (t) => {
  for (const name of ["omo", "build"]) {
    const variants = (/** @type {string} */ key) => run.sessions[name][key].chats.map((/** @type {any} */ chat) => chat.body.scripted_variant ?? null);
    t.diagnostic(`${name}: first ${JSON.stringify(variants("first"))}, think ${JSON.stringify(variants("think"))}, plain ${JSON.stringify(variants("plain"))}`);
    assert.deepEqual(variants("first"), [null], `${name}: no variant before`);
    assert.deepEqual(variants("think"), ["high"], `${name}: the think prompt uses the high variant`);
    assert.deepEqual(variants("plain"), [null], `${name}: the next prompt is back on the session's selection`);
    assert.equal(run.sessions[name].plain.ended, "session.execution.succeeded");
  }
});

test("the system text carries the ultrawork guidance oh-my-openagent's system transform adds, on both agents", () => {
  for (const name of ["omo", "build"]) {
    for (const key of ["first", "think", "plain", "keyword"]) {
      for (const chat of run.sessions[name][key].chats) assert.ok(systemText(chat).includes(markers.system), `${name} ${key}: the system text carries ${markers.system}`);
    }
  }
});

test("oh-my-openagent knows each session's agent: agent-usage-reminder extends Sisyphus-Junior's glob result and not build's", (t) => {
  const junior = run.sessions.junior.search.chats;
  const build = run.sessions.build.search.chats;
  assert.equal(junior.length, 2);
  assert.equal(build.length, 2);
  t.diagnostic(`build glob result: ${JSON.stringify(lastResult(build[1]))}`);
  assert.match(lastResult(junior[1]), /Found 1 file/);
  assert.ok(lastResult(junior[1]).includes(markers.reminder), "an orchestrator agent gets the reminder");
  assert.match(lastResult(build[1]), /Found 1 file/);
  assert.ok(!lastResult(build[1]).includes(markers.reminder), "build does not");
});

test("edit-error-recovery recognises OpenCode 2's wording of a failed edit, and the model reads OpenCode's own wording", (t) => {
  const { ended: end, chats } = run.sessions.build.edit;
  assert.equal(end, "session.execution.succeeded");
  assert.equal(chats.length, 3);
  const error = JSON.parse(lastResult(chats[2])).error;
  t.diagnostic(`edit error: ${JSON.stringify(error.message).slice(0, 400)}`);
  assert.ok(error.message.startsWith(markers.notFound), "OpenCode's own wording stays");
  assert.ok(error.message.includes(markers.editError), "edit-error-recovery's reminder follows");
  assert.ok(!error.message.includes("oldString not found"), "the 1.x wording stays with the hooks");
  assert.equal(readFileSync(join(run.sandbox.work, "notes.md"), "utf8"), scenario.files["notes.md"]);
});
