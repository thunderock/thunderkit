// @ts-check
// Thunderkit's status says whether oh-my-openagent's npm `latest` is the release Thunderkit pins, with only Thunderkit
// installed. Against a registry whose `latest` is newer than the pin, the status tool says latest X, running Y and that
// Thunderkit adopts X only once its follow job's checks pass, and it reads npm only when it runs. Against a registry
// that never answers, it answers within its bound and says the latest is unknown.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LATEST_BOUND_MS } from "../../opencode/bridge/status.js";
import { createSandbox, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const pin = manifest.dependencies["oh-my-openagent"];
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const LOADED = /\[thunderkit\] oh-my-openagent (\S+) loaded/;
/** The release after the pin, which npm's `latest` names in the test registry. */
const NEWER = pin.replace(/\d+$/, (/** @type {string} */ patch) => String(Number(patch) + 1));
const DIST_TAGS = "GET /-/package/oh-my-openagent/dist-tags";
/** What OpenCode may add around a tool call on a busy machine. */
const SLACK_MS = 2000;
const REPLIES = [{ tool: "thunderkit_status", input: {} }, { tool: "thunderkit_status", input: {} }, { text: "Reported Thunderkit's status twice." }];

/** @type {any} */ let run = {};

/**
 * A registry that takes connections and never answers. @param {number} port
 * @returns {Promise<{ url: string, connections: () => number, close: () => Promise<void> }>}
 */
async function startSilentRegistry(port) {
  /** @type {Set<import("node:net").Socket>} */
  const sockets = new Set();
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    // The status hangs up once its bound has passed: the reset that brings is expected.
    socket.on("error", () => socket.destroy());
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(undefined));
  });
  return {
    url: `http://127.0.0.1:${port}/`,
    connections: () => connections,
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve(undefined));
    }),
  };
}

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "omo-latest-status-"));
  run.provider = await startScriptedProvider({
    port: base,
    reply: (_request, chatIndex) => {
      // The user's registry stops answering between the two status calls.
      if (chatIndex === 2) writeFileSync(join(run.sandbox.home, ".npmrc"), `registry=${run.silent.url}\n`);
      return REPLIES[chatIndex - 1] ?? { text: "Scenario finished." };
    },
  });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }], distTags: { "oh-my-openagent": { latest: NEWER } } });
  run.silent = await startSilentRegistry(base + 3);
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url });
  run.server = await startServer(run.sandbox, { port: base + 2 });
  run.loaded = await waitForLog(run.server.log, LOADED, 600_000);
  run.client = connect(run.server);
  run.stream = run.client.events();
  await run.stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  run.askedBefore = run.registry.requests.filter((/** @type {string} */ request) => request === DIST_TAGS).length;
  const session = (await run.client.createSession({ agent: "build" })).data;
  await run.client.prompt(session.id, "Report Thunderkit's status twice.");
  run.ended = await run.client.waitIdle(session.id, run.stream);
  run.events = run.stream.recorded.filter((/** @type {any} */ event) => event.data?.sessionID === session.id);
  await run.stream.close();
});

after(async () => {
  await run.stream?.close();
  await run.server?.stop();
  await run.provider?.close();
  await run.registry?.close();
  await run.silent?.close();
  if (process.env.THUNDERKIT_E2E_KEEP === undefined) {
    for (const path of [run.sandbox?.root, run.scratch]) if (path) rmSync(path, { recursive: true, force: true });
  }
});

/** The status the n-th scripted call answered, from the last chat request. @param {number} n */
function status(n) {
  const messages = run.provider.chats().at(-1).body.messages;
  const call = messages.flatMap((/** @type {any} */ message) => message.tool_calls ?? []).find((/** @type {any} */ c) => c.id === `call_${n}`);
  assert.ok(call, `the scripted call ${n} is in the history`);
  assert.equal(call.function.name, "thunderkit_status");
  const result = messages.find((/** @type {any} */ message) => message.role === "tool" && message.tool_call_id === call.id);
  assert.ok(result, `call ${n} is answered`);
  return JSON.parse(result.content);
}

/** The session's event of a type for the n-th scripted call. @param {string} type @param {number} n */
function event(type, n) {
  const found = run.events.find((/** @type {any} */ e) => e.type === type && e.data?.id === `call_${n}`);
  assert.ok(found, `${type} for call ${n}`);
  return found;
}

test("against a registry whose latest is newer than the pin, the status says latest X, running Y and that Thunderkit adopts X only once its follow job's checks pass", (t) => {
  const first = status(1);
  t.diagnostic(`follow: ${JSON.stringify(first.follow)}`);
  assert.equal(run.loaded[1], pin, "the bridge runs the pinned release");
  assert.equal(first.omo.version, pin);
  assert.notEqual(NEWER, pin);
  assert.deepEqual(first.follow, {
    latest: NEWER,
    registry: run.registry.url,
    line: `oh-my-openagent latest ${NEWER}, running ${pin}: Thunderkit adopts ${NEWER} only once its follow job's checks pass on it; when they fail, an open issue in Thunderkit's repository says why`,
  });
  assert.ok(!first.warnings.some((/** @type {string} */ warning) => warning.includes(NEWER)), "a newer latest is not a warning");
});

test("the status reads npm's latest only when it runs", () => {
  assert.equal(run.askedBefore, 0, "nothing asked npm's latest before the status ran");
  assert.equal(run.registry.requests.filter((/** @type {string} */ request) => request === DIST_TAGS).length, 1, "the first status call asked once; the second asked the registry that took its place");
});

test("against a registry that never answers, the status answers within its bound and says the latest is unknown", (t) => {
  const second = status(2);
  const took = event("session.tool.success", 2).created - event("session.tool.called", 2).created;
  t.diagnostic(`follow: ${JSON.stringify(second.follow)}; the call took ${took} ms`);
  assert.equal(run.ended.type, "session.execution.succeeded");
  assert.equal(run.silent.connections(), 1, "the status asked the registry");
  assert.deepEqual(second.follow, {
    latest: null,
    registry: run.silent.url,
    line: `oh-my-openagent latest unknown (${run.silent.url} gave no answer within ${LATEST_BOUND_MS / 1000} s), running ${pin}`,
  });
  assert.equal(second.omo.version, pin, "the rest of the status is there");
  assert.ok(took >= LATEST_BOUND_MS - 100 && took < LATEST_BOUND_MS + SLACK_MS, `the status call took ${took} ms`);
});
