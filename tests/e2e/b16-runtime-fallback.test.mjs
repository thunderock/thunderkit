// @ts-check
// oh-my-openagent's runtime fallback and its per-agent reasoning on OpenCode 2. With only Thunderkit installed, two
// scripted providers (`scripted` with m1 and m2, `backup` with b1 and b2) and oh-my-openagent's configuration giving
// Sisyphus the chain m1 -> b1 -> m2 -> b2 with `runtime_fallback` on and three attempts:
// - a prompt whose model and first two fallbacks are refused (HTTP 429) is answered by the third fallback, and the
//   providers see one request per model, in the chain's order (OpenCode 2 runs a model without a variant as its
//   `default` one; handed to oh-my-openagent as a variant, it read each retry as a new model choice and started its
//   chain again at the first fallback, without end);
// - a prompt every model refuses asks each model of the chain once, in order, and nothing more: once
//   oh-my-openagent's attempts are spent, the turn ends with an error naming the models tried, where OpenCode's own
//   retry would ask the last model again and again;
// - Sisyphus-Junior, which oh-my-openagent's configuration gives `reasoning: "max"`, runs its prompt on b2's max, and
//   OpenCode lists it on that variant.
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

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b16-runtime-fallback-"));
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
  run.server = await startServer(run.sandbox, { port: base + 2 });
  await waitForLog(run.server.log, LOADED, 600_000);
  await waitForLog(run.server.log, RERUN, 60_000);
  run.client = connect(run.server);
  run.stream = run.client.events();
  await run.stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  run.agents = /** @type {any[]} */ ((await run.client.request("GET", "/api/agent")).data);
  const session = (await run.client.createSession({})).data;
  const chats = run.provider.chats().length;
  const mark = run.stream.recorded.length;
  await run.client.prompt(session.id, scenario.prompt);
  // oh-my-openagent aborts a refused request and prompts again on the next model, so the turn runs as several
  // executions: it is over once the session is idle and no request has come for a while.
  run.settled = await quiet(session.id, 8_000, 150_000);
  if (!run.settled) await run.client.request("POST", `/api/session/${encodeURIComponent(session.id)}/abort`).catch(() => {});
  run.ends = run.stream.recorded.slice(mark).filter((/** @type {any} */ event) => event.data?.sessionID === session.id && /^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type)).map((/** @type {any} */ event) => event.type);
  run.asked = run.provider.chats().slice(chats).map(modelOf);
  // A prompt run by Sisyphus-Junior, whose model answers.
  const junior = (await run.client.createSession({ agent: "Sisyphus-Junior" })).data;
  const before = run.provider.chats().length;
  await pause(600);
  await run.client.prompt(junior.id, scenario.prompt);
  run.juniorEnded = await quiet(junior.id, 3_000, 60_000);
  run.juniorChats = run.provider.chats().slice(before);
  // A prompt every model refuses: once the chain is spent nothing more is asked for at least 15 seconds.
  run.refuseAll = true;
  const spent = (await run.client.createSession({})).data;
  const first = run.provider.chats().length;
  const spentMark = run.stream.recorded.length;
  await pause(600);
  await run.client.prompt(spent.id, scenario.prompt);
  run.spentSettled = await quiet(spent.id, 15_000, 180_000);
  if (!run.spentSettled) await run.client.request("POST", `/api/session/${encodeURIComponent(spent.id)}/abort`).catch(() => {});
  run.spentAsked = run.provider.chats().slice(first).map(modelOf);
  run.spentEnds = run.stream.recorded.slice(spentMark).filter((/** @type {any} */ event) => event.data?.sessionID === spent.id && /^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type)).map((/** @type {any} */ event) => event.type);
  run.spentToasts = run.stream.recorded.slice(spentMark).filter((/** @type {any} */ event) => event.type === "rpc.thunderkit.toast").map((/** @type {any} */ event) => event.data);
  run.spentActive = JSON.stringify(await run.client.request("GET", "/api/session/active")).includes(spent.id);
  run.spentLog = run.server.log().split("\n").filter((line) => line.includes("runtime fallback is spent"));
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

test("a refused model hands the prompt down Sisyphus's chain: one request per model, in order, until one answers", (t) => {
  t.diagnostic(`settled ${run.settled}; executions ${JSON.stringify(run.ends)}; models asked ${JSON.stringify(run.asked.slice(0, 40))} (${run.asked.length} requests)`);
  assert.deepEqual(run.asked, ["scripted/m1", "backup/b1", "scripted/m2", "backup/b2"]);
  assert.equal(run.settled, true);
  assert.equal(run.ends.at(-1), "session.execution.succeeded");
});

test("a prompt every model refuses asks each model of the chain once, then ends with an error naming them", (t) => {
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

test("Sisyphus-Junior runs on the variant its reasoning names", (t) => {
  const junior = run.agents.filter((/** @type {any} */ agent) => /^sisyphus-junior$/i.test(agent.id));
  t.diagnostic(`Sisyphus-Junior agents ${JSON.stringify(junior.map((/** @type {any} */ agent) => ({ id: agent.id, model: agent.model })))}`);
  t.diagnostic(`Sisyphus-Junior's prompt: ${JSON.stringify(run.juniorChats.map((/** @type {any} */ chat) => ({ model: modelOf(chat), variant: chat.body.scripted_variant ?? null })))}`);
  assert.ok(junior.length > 0);
  assert.equal(run.juniorEnded, true);
  assert.deepEqual(run.juniorChats.map((/** @type {any} */ chat) => [modelOf(chat), chat.body.scripted_variant ?? null]), [["backup/b2", "max"]]);
  assert.deepEqual(junior.map((/** @type {any} */ agent) => agent.model?.variant ?? null), junior.map(() => "max"), "OpenCode lists Sisyphus-Junior on the variant its requests run on");
});
