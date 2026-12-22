// @ts-check
// oh-my-openagent's commands run through the bridge. With only Thunderkit installed:
// - OpenCode's command list holds every command oh-my-openagent's `config` hook returns, with its description (an
//   OpenCode command of the same name is replaced, and the server log names it);
// - `session.command` for init-deep sends that command's template, with the arguments in place, to the model, after
//   oh-my-openagent's `command.execute.before` hooks ran on it (their auto-slash-command block comes first);
// - after `session.command` for stop-continuation, the todo continuation stays off: the model writes two pending todos
//   and stops, and no further chat request arrives within the harness wait (without the stop, oh-my-openagent's
//   `todo-continuation-enforcer` prompts the session again two seconds after idle).
//
// The reference for oh-my-openagent's commands is its own `config` hook, run against the installed package in the
// server's Bun runtime (the OpenCode binary runs scripts with BUN_BE_BUN=1), with the same home and project.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, opencodeBinary, sandboxEnv, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b7-commands.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "47010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const REGISTERED = /\[thunderkit\] registered (\d+) oh-my-openagent commands \(replacing ([^)]*)\)/;
const ENDED = /^session\.execution\.(succeeded|failed|interrupted)$/;
/** oh-my-openagent drops a session's idle that comes within 500 ms of the last one it handled; steps wait longer. */
const IDLE_GAP_MS = 1000;

/** Runs oh-my-openagent's `config` hook through the installed bridge's loader and writes the commands it returns. */
const DRIVER = `
const { loadOmo } = await import(process.env.BRIDGE + "/load-omo.js");
const { v1Input } = await import(process.env.BRIDGE + "/v1-input.js");
const omo = await loadOmo(v1Input({ location: { directory: process.env.WORK } }, () => {}), () => {});
const config = { agent: {}, command: {}, mcp: {}, provider: {} };
await omo.hooks.config(config);
await Bun.write(process.env.OUT, JSON.stringify(config.command));
await omo.dispose();
process.exit(0);
`;

const pending = scenario.todos.map((/** @type {any} */ todo) => ({ content: todo.content, status: "pending", priority: todo.priority }));

/** The scripted replies, in the order the chat requests arrive; a request after the last gets a closing text. */
const PLAN = [
  { text: scenario.replies.mapped },
  { text: scenario.replies.stopped },
  { tool: "todowrite", input: { todos: pending } },
  { text: scenario.replies.stop },
];

/** oh-my-openagent's user configuration: every agent and category on the scripted model. */
const userConfig = {
  agents: Object.fromEntries(scenario.agents.map((/** @type {string} */ name) => [name, { model: scenario.model }])),
  categories: Object.fromEntries(scenario.categories.map((/** @type {string} */ name) => [name, { model: scenario.model }])),
};

/**
 * A template as OpenCode 1.x expanded it for a one-word argument: `$1` is the word (the highest placeholder takes the
 * rest, which is the same word), higher placeholders are empty, `$ARGUMENTS` is the word, and a template with neither
 * has the word after a blank line.
 * @param {string} template @param {string} word
 */
function expandedFor(template, word) {
  const positional = /\$(\d+)/g;
  const uses = positional.test(template) || template.includes("$ARGUMENTS");
  const text = template.replace(positional, (_match, index) => (Number(index) === 1 ? word : "")).replaceAll("$ARGUMENTS", word);
  return (uses || word.trim() === "" ? text : `${text}\n\n${word}`).trim();
}

/** @type {any} */ let run = {};

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b7-commands-"));
  run.provider = await startScriptedProvider({ port: base, replies: PLAN });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url, omo: userConfig });
  run.server = await startServer(run.sandbox, { port: base + 2 });
  await waitForLog(run.server.log, LOADED, 600_000);
  run.registered = await waitForLog(run.server.log, REGISTERED, 30_000);
  // The reference: oh-my-openagent's own `config` hook, run by the installed package in the binary's Bun runtime.
  const entry = run.server.log().match(/msg="loading plugin" id=\S+ entrypoint=file:\/\/(\S+)/)[1];
  const dirs = Object.fromEntries(["data", "cache", "state", "tmp"].map((name) => [name, join(run.scratch, `driver-${name}`)]));
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const driver = join(run.scratch, "omo-commands.mjs");
  writeFileSync(driver, DRIVER);
  const out = join(run.scratch, "omo-commands.json");
  const reference = spawnSync(opencodeBinary(), [driver], {
    cwd: run.sandbox.work, encoding: "utf8", timeout: 120_000,
    env: { ...sandboxEnv({ ...run.sandbox, ...dirs }, "unused"), BUN_BE_BUN: "1", BRIDGE: join(dirname(entry), "bridge"), WORK: run.sandbox.work, OUT: out },
  });
  assert.equal(reference.status, 0, reference.stderr);
  run.reference = JSON.parse(readFileSync(out, "utf8"));
  run.client = connect(run.server);
  run.listed = (await run.client.request("GET", "/api/command")).data;
  run.stream = run.client.events();
  await run.stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  run.session = (await run.client.createSession({ agent: scenario.agent })).data;
  const id = run.session.id;
  const ends = () => run.stream.recorded.filter((/** @type {any} */ event) => event.data?.sessionID === id && ENDED.test(event.type));
  /** @param {number} count */
  const settled = async (count) => {
    await run.stream.waitFor(() => ends().length >= count);
    await run.client.waitIdle(id, run.stream);
    await new Promise((resolve) => setTimeout(resolve, IDLE_GAP_MS));
    return ends()[count - 1];
  };
  /** @param {{ name: string, arguments: string }} command */
  const command = (command) => run.client.request("POST", `/api/session/${encodeURIComponent(id)}/command`, { name: command.name, text: command.arguments });
  // init-deep: its template goes to the model, which answers in text; the session goes idle without todos.
  await command(scenario.initDeep);
  run.initEnd = await settled(1);
  // stop-continuation: its template goes to the model, and oh-my-openagent stops continuation for the session.
  await command(scenario.stop);
  run.stopEnd = await settled(2);
  // The todo scenario: the model writes two pending todos and stops; the session goes idle with both open.
  await run.client.prompt(id, scenario.prompt);
  run.todoEnd = await settled(3);
  run.chatsAtIdle = run.provider.chats().length;
  // The harness wait: oh-my-openagent's continuation would prompt two seconds after idle; nothing may arrive.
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

test("OpenCode's command list holds every command oh-my-openagent's config hook returns, with its description", (t) => {
  const names = Object.keys(run.reference);
  t.diagnostic(`oh-my-openagent's commands (${names.length}): ${names.join(", ")}`);
  t.diagnostic(`OpenCode lists ${run.listed.length} commands: ${run.listed.map((/** @type {any} */ command) => command.name).join(", ")}`);
  assert.ok(names.includes(scenario.initDeep.name) && names.includes(scenario.stop.name), "the reference has both commands the scenario runs");
  const listed = new Map(run.listed.map((/** @type {any} */ command) => [command.name, command]));
  for (const name of names) {
    assert.ok(listed.has(name), `${name} is listed`);
    assert.equal(listed.get(name).description, run.reference[name].description, `${name} has oh-my-openagent's description`);
  }
  assert.equal(Number(run.registered[1]), names.length, "the server log counts every command");
  const replaced = run.registered[2] === "none" ? [] : run.registered[2].split(", ");
  t.diagnostic(`OpenCode commands replaced by oh-my-openagent's: ${run.registered[2]}`);
  for (const name of replaced) assert.ok(names.includes(name), `${name}, replaced, is one of oh-my-openagent's commands`);
  assert.doesNotMatch(run.server.log().match(/oh-my-openagent configuration not bridged: (.*)/)?.[1] ?? "", /\bcommand\b/);
});

test("session.command for init-deep sends that command's template, with its argument, after command.execute.before ran", (t) => {
  assert.equal(run.initEnd.type, "session.execution.succeeded");
  const first = run.provider.chats()[0];
  const prompt = lastOf(first, "user");
  t.diagnostic(`init-deep prompt (${prompt.length} characters) starts: ${JSON.stringify(prompt.slice(0, 200))}`);
  const template = expandedFor(run.reference[scenario.initDeep.name].template, scenario.initDeep.arguments);
  assert.ok(prompt.includes(template), "the request carries init-deep's template with the argument in place");
  assert.ok(prompt.startsWith(scenario.slashBlock), "oh-my-openagent's auto-slash-command block, from command.execute.before, comes first");
  assert.ok(omoLines(/\[auto-slash-command\] command\.execute\.before - injected template/).length > 0, "oh-my-openagent's log shows its hook ran for the session");
  assert.match(run.server.log(), new RegExp(`\\[thunderkit\\] oh-my-openagent's command ${scenario.initDeep.name} sent its template to session ${run.session.id}`));
});

test("stop-continuation sends its template, and oh-my-openagent stops continuation for the session", () => {
  assert.equal(run.stopEnd.type, "session.execution.succeeded");
  const prompt = lastOf(run.provider.chats()[1], "user");
  assert.ok(prompt.includes(expandedFor(run.reference[scenario.stop.name].template, scenario.stop.arguments)), "the request carries stop-continuation's template");
  assert.ok(omoLines(/\[stop-continuation\] All continuation mechanisms stopped/).length > 0, "oh-my-openagent's log shows the stop for the session");
});

test("after stop-continuation, two pending todos at idle bring no continuation within the harness wait", (t) => {
  const chats = run.provider.chats();
  assert.equal(run.todoEnd.type, "session.execution.succeeded");
  assert.equal(lastOf(chats[2], "user"), scenario.prompt);
  assert.equal(lastOf(chats[3], "tool"), JSON.stringify(pending, null, 2), "the model wrote both todos as pending");
  assert.equal(run.chatsAtIdle, 4, "init-deep, stop-continuation, the todo write and the stop");
  t.diagnostic(`chat requests after a ${scenario.quietMs} ms wait: ${chats.length}`);
  assert.equal(chats.length, run.chatsAtIdle, "no chat request after the session went idle with open todos");
  assert.equal(run.endsAfterWait, 3, "no further execution started");
  assert.ok(omoLines(/\[todo-continuation-enforcer\] Skipped(?: injection)?: continuation stopped for session/).length > 0, "oh-my-openagent's continuation saw the stop at idle");
  assert.equal(omoLines(/\[todo-continuation-enforcer\] Injection successful/).length, 0, "and sent nothing");
});
