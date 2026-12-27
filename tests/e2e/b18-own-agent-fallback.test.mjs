// @ts-check
// oh-my-openagent's runtime fallback for OpenCode's own `general` agent on OpenCode 2. oh-my-openagent's configuration
// takes a chain under any agent name, so `agents.general` gives `general` the chain m1 -> b1 -> m2 -> b2 (two scripted
// providers, `scripted` with m1 and m2, `backup` with b1 and b2), with `runtime_fallback` on and three attempts. Its
// `model` names m1, the configured model OpenCode runs `general` on: oh-my-openagent reads an agent's `model` and
// `fallback_models` as one list whose first entry is the agent's model, so a list without `model` would make b1 the
// model and leave m2 and b2 as the fallbacks.
// - a prompt to `general` whose model and first two fallbacks are refused (HTTP 429) is answered by the third
//   fallback, and the providers see one request per model, in the chain's order;
// - a prompt to `general` that every model refuses asks each model of the chain once, in order, and nothing more: the
//   turn ends with an error naming the models tried;
// - with the chain taken out of the configuration (the server started again on the same sandbox), a refused prompt to
//   `general` keeps OpenCode's own retry of its model: the model is asked again, no other model is asked, and the turn
//   is not ended for it.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b18-own-agent-fallback.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const RERUN = /\[thunderkit\] oh-my-openagent's configuration hook ran again/;
const SPENT = "runtime fallback is spent";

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

/** The ends of a session's executions among the events recorded since `mark`. @param {string} sessionID @param {number} mark */
const ends = (sessionID, mark) =>
  run.stream.recorded.slice(mark).filter((/** @type {any} */ event) => event.data?.sessionID === sessionID && /^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type)).map((/** @type {any} */ event) => event.type);

/**
 * Start OpenCode on the sandbox and wait until oh-my-openagent is loaded; `from` skips the log of an earlier server.
 * @param {number} port @param {number} from
 */
async function serve(port, from) {
  run.server = await startServer(run.sandbox, { port });
  const log = () => run.server.log().slice(from);
  await waitForLog(log, LOADED, 600_000);
  await waitForLog(log, RERUN, 60_000);
  run.client = connect(run.server);
  run.stream = run.client.events();
  await run.stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
}

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b18-own-agent-fallback-"));
  run.provider = await startScriptedProvider({
    port: base,
    reply: (request) => (run.refuseAll === true || scenario.refused.includes(modelOf(request)) ? { error: scenario.refusal } : { text: scenario.answer }),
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
  await serve(base + 2, 0);
  // A prompt to general: m1, b1 and m2 refuse, b2 answers.
  const walk = (await run.client.createSession({ agent: scenario.agent })).data;
  run.walkAgent = walk.agent ?? null;
  const chats = run.provider.chats().length;
  const mark = run.stream.recorded.length;
  await run.client.prompt(walk.id, scenario.prompt);
  // oh-my-openagent aborts a refused request and prompts again on the next model, so the turn runs as several
  // executions: it is over once the session is idle and no request has come for a while.
  run.settled = await quiet(walk.id, 8_000, 150_000);
  if (!run.settled) await run.client.request("POST", `/api/session/${encodeURIComponent(walk.id)}/abort`).catch(() => {});
  run.ends = ends(walk.id, mark);
  run.asked = run.provider.chats().slice(chats).map(modelOf);
  // A prompt to general every model refuses: once the chain is spent nothing more is asked for at least 15 seconds.
  run.refuseAll = true;
  const spent = (await run.client.createSession({ agent: scenario.agent })).data;
  const first = run.provider.chats().length;
  const spentMark = run.stream.recorded.length;
  await pause(600);
  await run.client.prompt(spent.id, scenario.prompt);
  run.spentSettled = await quiet(spent.id, 15_000, 180_000);
  if (!run.spentSettled) await run.client.request("POST", `/api/session/${encodeURIComponent(spent.id)}/abort`).catch(() => {});
  run.spentAsked = run.provider.chats().slice(first).map(modelOf);
  run.spentEnds = ends(spent.id, spentMark);
  run.spentToasts = run.stream.recorded.slice(spentMark).filter((/** @type {any} */ event) => event.type === "rpc.thunderkit.toast").map((/** @type {any} */ event) => event.data);
  run.spentActive = JSON.stringify(await run.client.request("GET", "/api/session/active")).includes(spent.id);
  run.spentLog = run.server.log().split("\n").filter((line) => line.includes(SPENT));
  await run.stream.close();
  await run.server.stop();
  // The same sandbox with general's chain taken out of oh-my-openagent's configuration; every model still refuses.
  const omoPath = join(run.sandbox.home, ".omo", "omo.jsonc");
  const omo = JSON.parse(readFileSync(omoPath, "utf8"));
  delete omo["[opencode]"].agents.general;
  writeFileSync(omoPath, `${JSON.stringify(omo, null, 2)}\n`);
  const from = run.server.log().length;
  await serve(base + 3, from);
  const own = (await run.client.createSession({ agent: scenario.agent })).data;
  const ownFirst = run.provider.chats().length;
  const ownMark = run.stream.recorded.length;
  await pause(600);
  await run.client.prompt(own.id, scenario.prompt);
  // OpenCode waits longer before each retry of a refused model; three requests come within a minute.
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && run.provider.chats().length - ownFirst < 3) await pause(250);
  run.ownAsked = run.provider.chats().slice(ownFirst).map(modelOf);
  run.ownActive = JSON.stringify(await run.client.request("GET", "/api/session/active")).includes(own.id);
  run.ownEnds = ends(own.id, ownMark);
  run.ownLog = run.server.log().slice(from).split("\n").filter((line) => line.includes(SPENT));
  await run.client.request("POST", `/api/session/${encodeURIComponent(own.id)}/abort`).catch(() => {});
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

test("a refused model hands general's prompt down the chain its configuration gives it: one request per model, in order, until one answers", (t) => {
  t.diagnostic(`agent ${JSON.stringify(run.walkAgent)}; settled ${run.settled}; executions ${JSON.stringify(run.ends)}; models asked ${JSON.stringify(run.asked.slice(0, 40))} (${run.asked.length} requests)`);
  assert.deepEqual(run.asked, ["scripted/m1", "backup/b1", "scripted/m2", "backup/b2"]);
  assert.equal(run.settled, true);
  assert.equal(run.ends.at(-1), "session.execution.succeeded");
});

test("a prompt to general every model refuses asks each model of its chain once, then ends with an error naming them", (t) => {
  t.diagnostic(`settled ${run.spentSettled}; executions ${JSON.stringify(run.spentEnds)}; models asked ${JSON.stringify(run.spentAsked.slice(0, 40))} (${run.spentAsked.length} requests)`);
  t.diagnostic(`toasts ${JSON.stringify(run.spentToasts)}; log ${JSON.stringify(run.spentLog)}`);
  assert.deepEqual(run.spentAsked, ["scripted/m1", "backup/b1", "scripted/m2", "backup/b2"]);
  assert.equal(run.spentSettled, true);
  assert.equal(run.spentActive, false);
  assert.equal(run.spentEnds.at(-1), "session.execution.interrupted");
  const named = /runtime fallback is spent: tried scripted\/m1, backup\/b1, scripted\/m2, backup\/b2; none answered/;
  assert.ok(run.spentLog.some((/** @type {string} */ line) => named.test(line) && line.includes("the turn ends")), "the server log names the chain");
  // The toast goes out as an RPC event; its channel logs each toast it publishes too.
  const toastLogged = run.spentLog.some((/** @type {string} */ line) => line.includes("toast:") && line.includes(`"variant":"error"`) && named.test(line));
  assert.ok(toastLogged || run.spentToasts.some((/** @type {any} */ toast) => toast?.variant === "error" && named.test(toast.message)), "a toast names the chain");
});

test("general without a chain keeps OpenCode's own retry of its model", (t) => {
  t.diagnostic(`active ${run.ownActive}; executions ${JSON.stringify(run.ownEnds)}; models asked ${JSON.stringify(run.ownAsked.slice(0, 40))} (${run.ownAsked.length} requests); log ${JSON.stringify(run.ownLog)}`);
  assert.ok(run.ownAsked.length >= 2, "OpenCode asks the refused model again");
  assert.deepEqual([...new Set(run.ownAsked)], [scenario.head]);
  assert.deepEqual(run.ownEnds, []);
  assert.deepEqual(run.ownLog, []);
});
