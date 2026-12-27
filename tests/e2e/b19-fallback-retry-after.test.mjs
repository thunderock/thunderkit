// @ts-check
// oh-my-openagent's runtime fallback on OpenCode 2 when a refusal tells OpenCode to retry at once. OpenCode 2 can take
// its retry delay from a provider's `retry-after-ms` (or `retry-after`) response header, and another plugin's `retry`
// hook can ask for a retry at once; on the scripted provider's path OpenCode keeps its own ~2 s backoff, so this case
// shows the walk is unchanged by such headers, and the guard's unit tests show the floor. With b16's providers and chain
// (m1 -> b1 -> m2 -> b2, `runtime_fallback` on, three attempts), for each of those headers:
// - a prompt whose model and first two fallbacks are refused is answered by the third fallback, and the providers see
//   one request per model, in the chain's order: the walk goes on to the end;
// - a prompt every model refuses asks each model of the chain once, in order, then nothing more for 15 seconds, and
//   the turn ends with an error naming the four models.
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
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b16-runtime-fallback.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const RERUN = /\[thunderkit\] oh-my-openagent's configuration hook ran again/;
const CHAIN = ["scripted/m1", "backup/b1", "scripted/m2", "backup/b2"];
const SPENT = /runtime fallback is spent: tried scripted\/m1, backup\/b1, scripted\/m2, backup\/b2; none answered/;
/** The `retry-after-ms` values the refusals carry. */
const DELAYS = ["0", "50"];

/** @type {any} */ let run = {};

/** The provider and model a recorded chat request went to: `backup/b1` for `/backup/v1/chat/completions`. @param {any} request */
const modelOf = (request) => `${request.path.startsWith("/backup/") ? "backup" : "scripted"}/${request.body?.model}`;

const pause = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Whether a session became quiet: not active, with no chat request for `quietMs`, within `timeoutMs`.
 * @param {string} sessionID @param {number} quietMs @param {number} timeoutMs
 */
async function quiet(sessionID, quietMs, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let count = -1;
  let since = Date.now();
  while (Date.now() < deadline) {
    const active = JSON.stringify(await run.client.request("GET", "/api/session/active")).includes(sessionID);
    const chats = run.provider.chats().length;
    if (active || chats !== count) {
      count = chats;
      since = Date.now();
    } else if (Date.now() - since >= quietMs) return true;
    await pause(250);
  }
  return false;
}

/**
 * One prompt on a new Sisyphus session, every refusal carrying `retry-after-ms: delay`; with `refuseAll` every model
 * refuses. What the providers saw, how the session's executions ended, the toasts and the guard's log lines.
 * @param {string} delay @param {boolean} refuseAll @param {number} quietMs
 */
async function walk(delay, refuseAll, quietMs) {
  run.delay = delay;
  run.refuseAll = refuseAll;
  const session = (await run.client.createSession({})).data;
  const first = run.provider.chats().length;
  const mark = run.stream.recorded.length;
  const logged = run.server.log().split("\n").length;
  await pause(600);
  await run.client.prompt(session.id, scenario.prompt);
  const settled = await quiet(session.id, quietMs, 180_000);
  if (!settled) await run.client.request("POST", `/api/session/${encodeURIComponent(session.id)}/abort`).catch(() => {});
  const events = run.stream.recorded.slice(mark);
  return {
    settled,
    asked: run.provider.chats().slice(first).map(modelOf),
    // How far ahead of each refusal OpenCode scheduled its own retry.
    retries: events.filter((/** @type {any} */ event) => event.type === "session.retry.scheduled" && event.data?.sessionID === session.id).map((/** @type {any} */ event) => ({ ...event, data: { attempt: event.data.attempt, at: event.data.at }, ahead: typeof event.created === "number" && typeof event.data.at === "number" ? event.data.at - event.created : null })),
    ends: events.filter((/** @type {any} */ event) => event.data?.sessionID === session.id && /^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type)).map((/** @type {any} */ event) => event.type),
    toasts: events.filter((/** @type {any} */ event) => event.type === "rpc.thunderkit.toast").map((/** @type {any} */ event) => event.data),
    active: JSON.stringify(await run.client.request("GET", "/api/session/active")).includes(session.id),
    log: run.server.log().split("\n").slice(logged - 1).filter((/** @type {string} */ line) => line.includes("runtime fallback is spent")),
  };
}

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b19-fallback-retry-after-"));
  run.provider = await startScriptedProvider({
    port: base,
    reply: (request) => (run.refuseAll === true || scenario.refused.includes(modelOf(request)) ? { error: { ...scenario.refusal, headers: { "retry-after-ms": run.delay } } } : { text: scenario.answer }),
  });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  const origin = run.provider.url.replace(/\/v1$/, "");
  /** @type {Record<string, unknown>} */
  const providers = {};
  for (const [id, provider] of Object.entries(/** @type {Record<string, { path: string, models: string[] }>} */ (scenario.providers))) {
    providers[id] = {
      package: "aisdk:@ai-sdk/openai-compatible",
      settings: { baseURL: `${origin}${provider.path}`, apiKey: "scripted" },
      models: Object.fromEntries(provider.models.map((model) => [model, { name: model, variants: scenario.variants }])),
    };
  }
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url, omo: scenario.omo, config: { providers } });
  run.server = await startServer(run.sandbox, { port: base + 2 });
  await waitForLog(run.server.log, LOADED, 600_000);
  await waitForLog(run.server.log, RERUN, 60_000);
  run.client = connect(run.server);
  run.stream = run.client.events();
  await run.stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  run.results = {};
  for (const delay of DELAYS) {
    run.results[`walk ${delay}`] = await walk(delay, false, 8_000);
    run.results[`spent ${delay}`] = await walk(delay, true, 15_000);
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

for (const delay of DELAYS) {
  test(`refusals asking a retry in ${delay} ms: the prompt goes down Sisyphus's chain, one request per model, in order, until one answers`, (t) => {
    const result = run.results[`walk ${delay}`];
    t.diagnostic(`settled ${result.settled}; executions ${JSON.stringify(result.ends)}; models asked ${JSON.stringify(result.asked.slice(0, 40))} (${result.asked.length} requests)`);
    t.diagnostic(`toasts ${JSON.stringify(result.toasts)}; log ${JSON.stringify(result.log)}`);
    t.diagnostic(`OpenCode's retries ${JSON.stringify(result.retries)}`);
    assert.deepEqual(result.asked, CHAIN);
    assert.equal(result.settled, true);
    assert.equal(result.ends.at(-1), "session.execution.succeeded");
    assert.deepEqual(result.log, [], "no error ends the walk");
  });

  test(`refusals asking a retry in ${delay} ms: a prompt every model refuses asks each model once, then ends with an error naming them`, (t) => {
    const result = run.results[`spent ${delay}`];
    t.diagnostic(`settled ${result.settled}; executions ${JSON.stringify(result.ends)}; models asked ${JSON.stringify(result.asked.slice(0, 40))} (${result.asked.length} requests)`);
    t.diagnostic(`toasts ${JSON.stringify(result.toasts)}; log ${JSON.stringify(result.log)}`);
    t.diagnostic(`OpenCode's retries ${JSON.stringify(result.retries)}`);
    assert.deepEqual(result.asked, CHAIN);
    assert.equal(result.settled, true);
    assert.equal(result.active, false);
    assert.ok(result.log.some((/** @type {string} */ line) => SPENT.test(line) && line.includes("the turn ends")), "the server log names the chain");
  });
}
