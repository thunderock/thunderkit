// @ts-check
// oh-my-openagent's toasts reach OpenCode's terminal UI through the bridge. With only Thunderkit installed:
// - OpenCode lists Thunderkit with a terminal-UI entry, and the server plugin registers the toast event;
// - an RPC subscriber (OpenCode's client protocol: the event stream asked for `rpc.thunderkit.toast` only) sees each
//   toast oh-my-openagent sends, with its title, message and variant, from its load on: an ultrawork prompt's toast
//   from its keyword detector and the countdown toasts of its todo continuation among them;
// - Thunderkit's terminal-UI plugin, taken from the installed package and given that subscription as its client,
//   shows each of them with OpenCode's toast. How OpenCode's terminal UI draws a toast is checked by hand.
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
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b10-toasts.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "47010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const REGISTERED = /\[thunderkit\] oh-my-openagent's toasts reach OpenCode's terminal UI as rpc\.thunderkit\.toast events/;
const PLUGIN = new RegExp(`msg="loading plugin" id=thunderkit@${manifest.version.replaceAll(".", "\\.")} entrypoint=(\\S+)`);
const ENDED = /^session\.execution\.(succeeded|failed|interrupted)$/;
const TOAST = "rpc.thunderkit.toast";
const VARIANTS = ["info", "success", "warning", "error"];

const pending = scenario.todos.map((/** @type {any} */ todo) => ({ content: todo.content, status: "pending", priority: todo.priority }));
const completed = pending.map((/** @type {any} */ todo) => ({ ...todo, status: "completed" }));

/** The scripted replies, in the order the chat requests arrive. */
const PLAN = [
  { text: scenario.replies.outlined },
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

/**
 * Subscribe to one event type as OpenCode's client (`@opencode/client` 2.6.6) subscribes an RPC event: the server's
 * event stream asked for that type only (`/api/event?types=<type>`), keeping the events of that type. Each one is
 * recorded and handed to `onEvent`; `ready` resolves once the server has answered the subscription.
 * @param {{ url: string, authorization: string }} server @param {string} type @param {(event: any) => void} [onEvent]
 */
function subscribe(server, type, onEvent) {
  /** @type {any[]} */
  const recorded = [];
  const controller = new AbortController();
  /** @type {(value?: unknown) => void} */
  let opened = () => {};
  const ready = new Promise((resolve) => (opened = resolve));
  const done = (async () => {
    const url = new URL("/api/event", server.url);
    url.searchParams.append("types", type);
    const response = await fetch(url, { headers: { authorization: server.authorization, accept: "text/event-stream" }, signal: controller.signal });
    if (!response.ok || response.body === null) throw new Error(`event stream for ${type} -> ${response.status}`);
    opened();
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let end;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
        if (data === "") continue;
        const event = JSON.parse(data);
        if (event.type !== type) continue;
        recorded.push(event);
        onEvent?.(event);
      }
    }
  })().catch((error) => {
    if (!controller.signal.aborted) throw error;
  });
  return {
    recorded,
    ready,
    async close() {
      controller.abort();
      await done;
    },
  };
}

/** @type {any} */ let run = { subscriptions: [] };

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
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** The toasts the bridge logged as oh-my-openagent sent them, in order. */
const loggedToasts = () => [...run.server.log().matchAll(/\[thunderkit\] oh-my-openagent toast: (\{[^\n]*\})\n/g)].map((match) => JSON.parse(match[1]));

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b10-toasts-"));
  run.provider = await startScriptedProvider({ port: base, replies: PLAN });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url, omo: userConfig });
  run.server = await startServer(run.sandbox, { port: base + 2 });
  // The RPC subscriber listens before the plugin has loaded, so it sees the toasts oh-my-openagent sends while it loads.
  run.toasts = subscribe(run.server, TOAST);
  run.subscriptions.push(run.toasts);
  await run.toasts.ready;
  run.registeredBeforeSubscribing = REGISTERED.test(run.server.log());
  await waitForLog(run.server.log, LOADED, 600_000);
  // Thunderkit's terminal-UI plugin from the installed package, given OpenCode's RPC client protocol over the server and,
  // as its current location, the server's information about the project, as OpenCode's terminal UI holds it.
  const entry = (await waitForLog(run.server.log, PLUGIN, 30_000))[1];
  run.tui = (await import(new URL("tui.js", entry).href)).default;
  run.location = await connect(run.server).request("GET", "/api/location");
  run.shown = [];
  run.tuiStreams = [];
  const rpc = (/** @type {any} */ definition) => ({
    events: {
      on: (/** @type {string} */ name, /** @type {(event: any) => void} */ handler) => {
        const stream = subscribe(run.server, `rpc.${definition.id}.${name}`, handler);
        run.subscriptions.push(stream);
        run.tuiStreams.push(stream);
        return () => void stream.close();
      },
    },
  });
  run.stopTui = await run.tui.setup({ location: run.location, client: { rpc }, ui: { toast: { show: (/** @type {any} */ options) => void run.shown.push(options) } } });
  await Promise.all(run.tuiStreams.map((/** @type {any} */ stream) => stream.ready));
  run.client = connect(run.server);
  run.stream = run.client.events();
  await run.stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  await pause(scenario.turnGapMs);
  run.session = (await run.client.createSession({ agent: scenario.agent })).data;
  const id = run.session.id;
  const ends = () => run.stream.recorded.filter((/** @type {any} */ event) => event.data?.sessionID === id && ENDED.test(event.type));
  const idle = async () => (JSON.stringify(await run.client.request("GET", "/api/session/active")).includes(id) ? undefined : true);
  // An ultrawork prompt: oh-my-openagent's keyword detector announces ultrawork mode with a toast.
  await run.client.prompt(id, scenario.prompts.ultrawork);
  await until(() => ends()[0], "the ultrawork turn ends");
  await until(idle, "the session leaves the active list after the ultrawork turn");
  await pause(scenario.turnGapMs);
  // The model writes two pending todos and stops; at idle, oh-my-openagent's todo continuation counts down with
  // toasts, then prompts the session, whose model completes both todos.
  await run.client.prompt(id, scenario.prompts.todos);
  await until(() => ends()[2], "the turn started by the todo continuation ends");
  await until(idle, "the session leaves the active list after the continuation");
  await pause(scenario.quietMs);
  // OpenCode lists a plugin once its setup has finished, which goes on after oh-my-openagent has loaded.
  run.plugins = await run.client.request("GET", "/api/plugin");
  await run.stream.close();
  for (const subscription of run.subscriptions) await subscription.close();
  run.omoLog = readFileSync(join(run.sandbox.tmp, "oh-my-opencode.log"), "utf8");
});

after(async () => {
  await run.stopTui?.();
  await run.stream?.close();
  for (const subscription of run.subscriptions) await subscription.close();
  await run.server?.stop();
  await run.provider?.close();
  await run.registry?.close();
  if (process.env.THUNDERKIT_E2E_KEEP === undefined) {
    for (const path of [run.sandbox?.root, run.scratch]) if (path) rmSync(path, { recursive: true, force: true });
  }
});

/** oh-my-openagent's own log lines that name the session. @param {string} text */
const omoLines = (text) => run.omoLog.split("\n").filter((/** @type {string} */ line) => line.includes(text) && line.includes(run.session.id));
const seen = () => run.toasts.recorded.map((/** @type {any} */ event) => event.data);

test("OpenCode lists Thunderkit with its terminal-UI entry, and the server plugin registers the toast event", (t) => {
  const listed = (run.plugins?.data ?? run.plugins ?? []).find((/** @type {any} */ plugin) => plugin.id === "thunderkit");
  t.diagnostic(`plugin entry: ${JSON.stringify(listed)}`);
  assert.ok(listed, "OpenCode lists the thunderkit plugin");
  assert.equal(listed.features?.server, true);
  assert.equal(listed.features?.tui, true, "the terminal UI loads Thunderkit's terminal-UI entry");
  assert.match(run.server.log(), REGISTERED);
});

test("an RPC subscriber sees each toast oh-my-openagent sends, with its title, message and variant", (t) => {
  assert.equal(run.registeredBeforeSubscribing, false, "the subscriber listened before the server plugin registered the toast event");
  const logged = loggedToasts();
  t.diagnostic(`toasts: ${JSON.stringify(seen())}`);
  assert.ok(logged.length >= 3, `oh-my-openagent sent toasts (${logged.length})`);
  assert.deepEqual(seen(), logged, "every toast oh-my-openagent sent reached the subscriber, in order, as it was sent");
  for (const event of run.toasts.recorded) {
    assert.equal(event.type, TOAST);
    assert.equal(event.location?.directory, run.sandbox.work, "the toast belongs to the project oh-my-openagent runs in");
    assert.equal(typeof event.data.message, "string");
    assert.ok(VARIANTS.includes(event.data.variant), `variant ${event.data.variant}`);
    if (event.data.title !== undefined) assert.equal(typeof event.data.title, "string");
  }
  assert.ok(new Set(seen().map((/** @type {any} */ toast) => toast.variant)).size >= 2, "the variants differ as oh-my-openagent set them");
  assert.doesNotMatch(run.server.log(), /oh-my-openagent's toast not shown|unmapped oh-my-openagent client call: tui\.showToast/);
});

test("the ultrawork prompt's toast arrives as oh-my-openagent's keyword detector sent it", () => {
  assert.ok(omoLines(scenario.omoLog.ultrawork).length > 0, "oh-my-openagent's log shows ultrawork mode activated for the session");
  assert.ok(seen().some((/** @type {any} */ toast) => JSON.stringify(toast) === JSON.stringify(scenario.toasts.ultrawork)), `the subscriber saw ${JSON.stringify(scenario.toasts.ultrawork)}`);
});

test("the todo continuation's countdown toasts arrive in order, one per second it counts down", () => {
  const started = omoLines(scenario.omoLog.countdown);
  assert.equal(started.length, 1, "oh-my-openagent's log shows one countdown for the session");
  assert.match(started[0], /"seconds":2,"incompleteCount":2/);
  const countdown = seen().filter((/** @type {any} */ toast) => toast.title === scenario.toasts.countdown[0].title);
  assert.deepEqual(countdown, scenario.toasts.countdown);
});

test("Thunderkit's terminal-UI plugin, installed from the packed build, shows each toast with OpenCode's toast", (t) => {
  t.diagnostic(`shown by the terminal-UI plugin: ${run.shown.length} of the ${seen().length} the subscriber saw`);
  assert.equal(run.location.directory, run.sandbox.work, "the terminal UI is in the project oh-my-openagent runs in");
  // It listened after the subscriber did, so it shows the toasts sent since then: the end of the subscriber's list.
  assert.deepEqual(run.shown, seen().slice(seen().length - run.shown.length));
  for (const toast of [scenario.toasts.ultrawork, ...scenario.toasts.countdown]) {
    assert.ok(run.shown.some((/** @type {any} */ shown) => JSON.stringify(shown) === JSON.stringify(toast)), `it shows ${JSON.stringify(toast)}`);
  }
  assert.ok(run.tuiStreams.length === 1 && run.tuiStreams[0].recorded.every((/** @type {any} */ event) => event.type === TOAST), "it listens to the toast event only");
});
