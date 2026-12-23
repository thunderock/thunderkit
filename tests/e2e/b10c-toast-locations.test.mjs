// @ts-check
// oh-my-openagent's toasts reach only the terminal UI of their location. One OpenCode server runs two locations (two
// projects), each with Thunderkit loaded and oh-my-openagent toasting there (while it loads, and at an ultrawork
// prompt); the server's event stream carries the toasts of both. Thunderkit's terminal-UI plugin, taken from the
// installed package and given each location as a terminal UI's current location (the server's location info, as
// OpenCode's terminal UI holds it), shows that location's toasts and none of the other's.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
// The ultrawork prompt and its toast, and oh-my-openagent's agents on the scripted model, as the toast test has them.
const toasts = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b10-toasts.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/g;
const PLUGIN = new RegExp(`msg="loading plugin" id=thunderkit@${manifest.version.replaceAll(".", "\\.")} entrypoint=(\\S+)`);
const TOAST = "rpc.thunderkit.toast";
const ENDED = /^session\.execution\.(succeeded|failed|interrupted)$/;

/** oh-my-openagent's user configuration: every agent and category on the scripted model. */
const userConfig = {
  agents: Object.fromEntries(toasts.agents.map((/** @type {string} */ name) => [name, { model: toasts.model }])),
  categories: Object.fromEntries(toasts.categories.map((/** @type {string} */ name) => [name, { model: toasts.model }])),
};

/**
 * Subscribe to one event type as OpenCode's client subscribes an RPC event (`/api/event?types=<type>`), handing each
 * event to `onEvent`.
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
  return { recorded, ready, close: async () => { controller.abort(); await done; } };
}

/** @type {any} */ let run = { subscriptions: [], stops: [] };

/** @param {number} ms */
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    await pause(200);
  }
}

/**
 * Thunderkit's terminal-UI plugin, set up as a terminal UI in `location` sets it up: its client's RPC events come from
 * the server's event stream, and its toasts are recorded.
 * @param {any} location the terminal UI's current location
 */
async function terminalUi(location) {
  /** @type {any[]} */
  const shown = [];
  /** @type {any[]} */
  const streams = [];
  const rpc = (/** @type {any} */ definition) => ({
    events: {
      on: (/** @type {string} */ name, /** @type {(event: any) => void} */ handler) => {
        const stream = subscribe(run.server, `rpc.${definition.id}.${name}`, handler);
        run.subscriptions.push(stream);
        streams.push(stream);
        return () => void stream.close();
      },
    },
  });
  run.stops.push(await run.tui.setup({ location, client: { rpc }, ui: { toast: { show: (/** @type {any} */ options) => void shown.push(options) } } }));
  await Promise.all(streams.map((stream) => stream.ready));
  return { shown, streams };
}

/** Run one ultrawork turn in a session and wait until it has ended and the session is idle. @param {string} sessionID */
async function ultrawork(sessionID) {
  await run.client.prompt(sessionID, toasts.prompts.ultrawork);
  await until(() => run.stream.recorded.find((/** @type {any} */ event) => event.data?.sessionID === sessionID && ENDED.test(event.type)), `the turn of ${sessionID} ends`);
  await until(async () => (JSON.stringify(await run.client.request("GET", "/api/session/active")).includes(sessionID) ? undefined : true), `${sessionID} leaves the active list`);
}

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b10c-toast-locations-"));
  run.provider = await startScriptedProvider({ port: base });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url, omo: userConfig });
  // A second project beside the sandbox's own: the server runs it as a second location once a session names it.
  run.projectB = join(run.sandbox.root, "project-b");
  mkdirSync(run.projectB);
  spawnSync("git", ["init", "--quiet", "."], { cwd: run.projectB, stdio: "ignore" });
  run.server = await startServer(run.sandbox, { port: base + 2 });
  // Every location's toasts, as the server's event stream carries them.
  run.all = subscribe(run.server, TOAST);
  run.subscriptions.push(run.all);
  await run.all.ready;
  await waitForLog(run.server.log, new RegExp(LOADED.source), 600_000);
  const entry = (await waitForLog(run.server.log, PLUGIN, 30_000))[1];
  run.tui = (await import(new URL("tui.js", entry).href)).default;
  run.client = connect(run.server);
  run.stream = run.client.events();
  await run.stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  // Each location as a terminal UI there holds it: the server's information about it, which is also how OpenCode's
  // terminal UI opens a location. The second location's first session then loads Thunderkit there too.
  /** @param {string} directory */
  const info = async (directory) => {
    const answer = await run.client.request("GET", `/api/location?${new URLSearchParams({ "location[directory]": directory })}`);
    return answer?.data ?? answer;
  };
  run.locationA = await info(run.sandbox.work);
  run.locationB = await info(run.projectB);
  // The terminal UIs listen before Thunderkit loads in the second location, so the toasts oh-my-openagent sends while it
  // loads there reach both of their event streams too.
  run.tuiA = await terminalUi(run.locationA);
  run.tuiB = await terminalUi(run.locationB);
  run.sinceTuis = run.all.recorded.length;
  run.sessionB = (await run.client.createSession({ agent: toasts.agent, location: { directory: run.projectB } })).data;
  await until(() => ([...run.server.log().matchAll(LOADED)].length >= 2 ? true : undefined), "Thunderkit loads in the second location", 600_000);
  run.sessionA = (await run.client.createSession({ agent: toasts.agent })).data;
  await pause(toasts.turnGapMs);
  await ultrawork(run.sessionA.id);
  await ultrawork(run.sessionB.id);
  await pause(toasts.quietMs);
  await run.stream.close();
  for (const subscription of run.subscriptions) await subscription.close();
});

after(async () => {
  for (const stop of run.stops) await stop?.();
  await run.stream?.close();
  for (const subscription of run.subscriptions) await subscription.close();
  await run.server?.stop();
  await run.provider?.close();
  await run.registry?.close();
  if (process.env.THUNDERKIT_E2E_KEEP === undefined) {
    for (const path of [run.sandbox?.root, run.scratch]) if (path) rmSync(path, { recursive: true, force: true });
  }
});

/** The toasts of one location the server's stream carried since the terminal UIs listened. @param {any} location */
const toastsOf = (location) => run.all.recorded.slice(run.sinceTuis).filter((/** @type {any} */ event) => event.location?.directory === location.directory).map((/** @type {any} */ event) => event.data);
const ultraworkToast = JSON.stringify(toasts.toasts.ultrawork);

test("the server runs both locations, and its event stream carries oh-my-openagent's toasts of each", (t) => {
  assert.notEqual(run.locationA.directory, run.locationB.directory);
  assert.equal(run.sessionB.location?.directory ?? run.locationB.directory, run.locationB.directory);
  const directories = [...new Set(run.all.recorded.map((/** @type {any} */ event) => event.location?.directory))];
  t.diagnostic(`toast locations: ${JSON.stringify(directories)}; since the terminal UIs listened: A ${toastsOf(run.locationA).length}, B ${toastsOf(run.locationB).length}`);
  for (const location of [run.locationA, run.locationB]) {
    assert.ok(toastsOf(location).some((/** @type {any} */ toast) => JSON.stringify(toast) === ultraworkToast), `the stream carries the ultrawork toast of ${location.directory}`);
  }
});

test("a terminal UI in the first location shows that location's toasts and none of the second's", () => {
  assert.deepEqual(run.tuiA.shown, toastsOf(run.locationA));
  assert.ok(run.tuiA.shown.some((/** @type {any} */ toast) => JSON.stringify(toast) === ultraworkToast), "it shows its location's ultrawork toast");
  assert.equal(run.tuiA.streams.length, 1);
  // Its stream carried the other location's toasts too; the plugin showed none of them.
  const fromB = run.tuiA.streams[0].recorded.filter((/** @type {any} */ event) => event.location?.directory === run.locationB.directory);
  assert.ok(fromB.length > 0, "the terminal UI's event stream carried the second location's toasts");
  assert.equal(run.tuiA.shown.length, run.tuiA.streams[0].recorded.length - fromB.length);
});

test("a terminal UI in the second location shows that location's toasts and none of the first's", () => {
  assert.deepEqual(run.tuiB.shown, toastsOf(run.locationB));
  assert.ok(run.tuiB.shown.some((/** @type {any} */ toast) => JSON.stringify(toast) === ultraworkToast), "it shows its location's ultrawork toast");
  const fromA = run.tuiB.streams[0].recorded.filter((/** @type {any} */ event) => event.location?.directory === run.locationA.directory);
  assert.ok(fromA.length > 0, "the terminal UI's event stream carried the first location's toasts");
  assert.equal(run.tuiB.shown.length, run.tuiB.streams[0].recorded.length - fromA.length);
});
