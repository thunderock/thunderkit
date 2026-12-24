// @ts-check
// oh-my-openagent's tool hooks act on OpenCode 2's own tools. With only Thunderkit installed:
// - a `write` to an existing file the session has not read is refused with write-existing-file-guard's message;
// - a `shell` command running git gets non-interactive-env's environment prefix and one without git does not, which
//   needs the call under its 1.x name `bash`;
// - a `read` of `sub/x.txt` brings `sub/README.md` through directory-readme-injector, which needs the 1.x title;
// - a call stopped while oh-my-openagent's grep reads a pipe that never ends reaches the after-hooks as an error (the
//   error the model gets carries what agent-usage-reminder adds after a grep call), and the session goes on.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b3-tool-hooks.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const HOOKED = /\[thunderkit\] oh-my-openagent tool hooks run on every OpenCode tool call: tool\.execute\.before, tool\.execute\.after/;
/** oh-my-openagent's messages and markers this test looks for. */
const GUARD = "File already exists. Use edit tool instead.";
const REMINDER = "[Agent Usage Reminder]";
/** What OpenCode 2 and the bridge tell the model about a stopped call. */
const STOPPED = "Tool execution interrupted";

/** @type {any} */ let run = {};

/** @param {() => boolean} check @param {string} what @param {number} [timeoutMs] */
async function until(check, what, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`timed out waiting until ${what}`);
}

/** Let whatever still reads the pipe finish: opening it for writing and closing it ends the read. @param {string} pipe */
function release(pipe) {
  try {
    closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK));
  } catch {
    // nothing reads it any more
  }
}

/**
 * The end of a session's execution, from the events recorded after a given point, once the server no longer lists
 * the session as active.
 * @param {string} sessionID @param {number} from
 */
async function ended(sessionID, from) {
  /** @type {any} */
  let event;
  await until(() => (event = run.stream.recorded.slice(from).find((/** @type {any} */ e) => e.data?.sessionID === sessionID && /^session\.execution\.(succeeded|failed|interrupted)$/.test(e.type))) !== undefined, `session ${sessionID} ends`, 120_000);
  for (let attempt = 0; attempt < 600 && JSON.stringify(await run.client.request("GET", "/api/session/active")).includes(sessionID); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return event;
}

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b3-tool-hooks-"));
  run.provider = await startScriptedProvider({ port: base, replies: [...scenario.replies, ...scenario.stop.replies] });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url });
  for (const [path, text] of Object.entries(scenario.files)) {
    mkdirSync(dirname(join(run.sandbox.work, path)), { recursive: true });
    writeFileSync(join(run.sandbox.work, path), text);
  }
  run.pipe = join(run.sandbox.work, scenario.stop.pipe);
  execFileSync("mkfifo", [run.pipe]);
  run.server = await startServer(run.sandbox, { port: base + 2 });
  await waitForLog(run.server.log, LOADED, 600_000);
  await waitForLog(run.server.log, HOOKED, 30_000);
  run.client = connect(run.server);
  run.stream = run.client.events();
  await run.stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  // OpenCode's own tools, called by a native agent.
  const native = (await run.client.createSession({ agent: scenario.agent })).data;
  await run.client.prompt(native.id, scenario.prompt);
  run.nativeEnd = await ended(native.id, 0);
  run.nativeChat = run.provider.chats().at(-1);
  // A call stopped while it runs, then the same session prompted again.
  const stopped = (await run.client.createSession({ agent: scenario.stop.agent })).data;
  run.stoppedID = stopped.id;
  const mark = run.stream.recorded.length;
  await run.client.prompt(stopped.id, scenario.stop.prompt);
  await until(() => spawnSync("pgrep", ["-f", "--", run.pipe]).status === 0, "oh-my-openagent's grep reads the pipe");
  run.interrupt = await run.client.request("POST", `/api/session/${encodeURIComponent(stopped.id)}/interrupt`);
  run.stopEnd = await ended(stopped.id, mark);
  run.failed = run.stream.recorded.slice(mark).find((/** @type {any} */ e) => e.type === "session.tool.failed" && e.data?.sessionID === stopped.id);
  release(run.pipe);
  const next = run.stream.recorded.length;
  await run.client.prompt(stopped.id, scenario.stop.next);
  run.resumedEnd = await ended(stopped.id, next);
  await run.stream.close();
});

after(async () => {
  if (run.pipe) release(run.pipe);
  await run.stream?.close();
  await run.server?.stop();
  await run.provider?.close();
  await run.registry?.close();
  if (process.env.THUNDERKIT_E2E_KEEP === undefined) {
    for (const path of [run.sandbox?.root, run.scratch]) if (path) rmSync(path, { recursive: true, force: true });
  }
});

/**
 * The tool message answering the scripted call `call_<n>` in a recorded chat request.
 * @param {any} chat @param {number} n
 */
function answer(chat, n) {
  const messages = chat.body.messages;
  const call = messages.flatMap((/** @type {any} */ message) => message.tool_calls ?? []).find((/** @type {any} */ c) => c.id === `call_${n}`);
  assert.ok(call, `the scripted call ${n} is in the history`);
  const result = messages.find((/** @type {any} */ message) => message.role === "tool" && message.tool_call_id === call.id);
  assert.ok(result, `call ${n} is answered`);
  assert.equal(typeof result.content, "string");
  return { name: call.function.name, content: /** @type {string} */ (result.content) };
}

test("a write to an existing file the session has not read is refused with write-existing-file-guard's message", (t) => {
  const { name, content } = answer(run.nativeChat, 1);
  t.diagnostic(`write result: ${content}`);
  assert.equal(name, "write");
  assert.equal(JSON.parse(content).error.message, GUARD);
  assert.equal(readFileSync(join(run.sandbox.work, "notes.txt"), "utf8"), scenario.files["notes.txt"], "the file is unchanged");
});

test("a shell command running git carries non-interactive-env's prefix, which acts only on the 1.x bash tool's git commands", (t) => {
  const plain = answer(run.nativeChat, 2).content;
  const git = answer(run.nativeChat, 3).content;
  t.diagnostic(`plain shell result: ${JSON.stringify(plain)}; git shell result: ${JSON.stringify(git)}`);
  // OpenCode's shell sets most of the prefix's variables itself (GIT_TERMINAL_PROMPT, PIP_NO_INPUT, ...); this one
  // only the prefix sets.
  assert.equal(plain.trim(), "plain: GCM_INTERACTIVE=[]", "a command without git runs as written");
  assert.match(git, /^git: GCM_INTERACTIVE=\[never\]$/m, "the git command ran after the prefix's exports");
  assert.match(git, /^\?\? notes\.txt$/m, "git status ran");
});

test("a read of sub/x.txt returns sub/README.md through directory-readme-injector", (t) => {
  const { name, content } = answer(run.nativeChat, 4);
  t.diagnostic(`read result: ${content}`);
  assert.equal(name, "read");
  assert.match(content, /x content/);
  assert.ok(content.includes(`[Project README: ${join(run.sandbox.work, "sub", "README.md")}]\n${scenario.files["sub/README.md"].trimEnd()}`), "the README follows the file");
  assert.equal(run.nativeEnd.type, "session.execution.succeeded");
});

test("a call stopped while oh-my-openagent's grep runs reaches the after-hooks as an error, and the session goes on", (t) => {
  t.diagnostic(`interrupt: ${JSON.stringify(run.interrupt)}; failed call: ${JSON.stringify(run.failed?.data?.error).slice(0, 300)}`);
  assert.equal(run.interrupt.interrupted, true);
  assert.equal(run.stopEnd.type, "session.execution.interrupted", "the stop interrupts the execution and fails nothing");
  assert.ok(run.failed, "the stopped call ends as a failed call");
  // OpenCode reports a call it stops itself as `aborted`, without running the after-hooks.
  assert.notEqual(run.failed.data.error.type, "aborted");
  assert.ok(run.failed.data.error.message.startsWith(STOPPED), run.failed.data.error.message);
  assert.ok(run.failed.data.error.message.includes(REMINDER), "the after-hooks extended the error");
  assert.equal(run.resumedEnd.type, "session.execution.succeeded", "the next prompt runs");
  const chat = run.provider.chats().at(-1);
  assert.equal(run.provider.chats().length, scenario.replies.length + scenario.stop.replies.length);
  const { name, content } = answer(chat, scenario.replies.length + 1);
  assert.equal(name, "grep");
  assert.deepEqual(JSON.parse(content).error, run.failed.data.error, "the model reads the error the after-hooks left");
  assert.equal(chat.body.messages.at(-1).content, scenario.stop.next);
});
