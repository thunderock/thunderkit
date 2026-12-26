// @ts-check
// oh-my-openagent's provider cache, host skills and skill-load toasts under the bridge. With only Thunderkit installed
// and a deepseek provider beside the scripted one, two starts of one sandbox:
// - first start (no cache yet): once OpenCode lists its providers (after the plugin's setup), the bridge writes
//   oh-my-openagent's two provider cache files in its shape, with the providers and models OpenCode lists; a prompt
//   then shows no "Provider Cache Missing" toast; no "Skill load error" toast names a skill:// path although OpenCode
//   lists such skills, and the only ones name user skill folders the sandbox lacks, each no more often than on
//   OpenCode 1.x (the scenario's reference);
// - second start: oh-my-openagent's own reader reads both files while it loads, and explore, whose fallback chain the
//   providers cover in part, gets the model oh-my-openagent gives it on OpenCode 1.x once its cache exists, while the
//   agents OpenCode 1.x does not list stay absent (the scenario's reference); connecting another provider rewrites the
//   files with it and its models.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b10c-provider-cache.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const REGISTERED = /\[thunderkit\] registered \d+ oh-my-openagent agents/;
/** The bridge's line for a cache write that names a provider. @param {string} provider */
const WRITTEN = (provider) => new RegExp(`\\[thunderkit\\] oh-my-openagent's provider cache in (\\S+) written after OpenCode's (?:provider|model)\\.updated: [^\\n]*\\b${provider}\\b[^\\n]*`);
const TOAST = "rpc.thunderkit.toast";
const FILES = ["connected-providers.json", "provider-models.json"];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** @type {any} */ let run = {};

/** @param {number} ms */
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Subscribe to one event type as OpenCode's client subscribes an RPC event (`/api/event?types=<type>`).
 * @param {{ url: string, authorization: string }} server @param {string} type
 */
function subscribe(server, type) {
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
        if (event.type === type) recorded.push(event);
      }
    }
  })().catch((error) => {
    if (!controller.signal.aborted) throw error;
  });
  return { recorded, ready, close: async () => { controller.abort(); await done; } };
}

/** oh-my-openagent's cache files as they are now. */
function readCache() {
  const dir = join(run.sandbox.cache, "oh-my-opencode");
  return Object.fromEntries(FILES.filter((name) => existsSync(join(dir, name))).map((name) => [name, JSON.parse(readFileSync(join(dir, name), "utf8"))]));
}

/** The providers and models OpenCode lists now: each provider with models, and their ids in OpenCode's order. @param {any} client */
async function listed(client) {
  const models = /** @type {any[]} */ ((await client.request("GET", "/api/model")).data);
  const providers = /** @type {any[]} */ ((await client.request("GET", "/api/provider")).data).map((provider) => provider.id);
  /** @type {Record<string, string[]>} */
  const byProvider = {};
  for (const model of models) (byProvider[model.providerID] ??= []).push(model.id);
  return { providers, byProvider };
}

/** What the cache files say: connected providers and their model ids. @param {Record<string, any>} files */
const cached = (files) => ({
  connected: files["connected-providers.json"]?.connected,
  byProvider: Object.fromEntries(Object.entries(files["provider-models.json"]?.models ?? {}).map(([id, entries]) => [id, /** @type {any[]} */ (entries).map((entry) => entry.id)])),
});

/** Whether the files hold what OpenCode lists. @param {Record<string, any>} files @param {Awaited<ReturnType<typeof listed>>} now */
const matches = (files, now) => {
  const cache = cached(files);
  const sameProviders = JSON.stringify([...(cache.connected ?? [])].sort()) === JSON.stringify(Object.keys(now.byProvider).sort());
  return sameProviders && Object.keys(now.byProvider).every((id) => JSON.stringify(cache.byProvider[id]) === JSON.stringify(now.byProvider[id]));
};

/** The cache files and what OpenCode lists, once they agree (or after a minute). @param {any} client */
async function settled(client) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const files = readCache();
    const now = await listed(client);
    if ((FILES.every((name) => files[name] !== undefined) && matches(files, now)) || Date.now() > deadline) return { files, now };
    await pause(500);
  }
}

/** The toasts the bridge logged as oh-my-openagent sent them, from a point of the server log on. @param {number} from */
const loggedToasts = (from) => [...run.server.log().slice(from).matchAll(/\[thunderkit\] oh-my-openagent toast: (\{[^\n]*\})\n/g)].map((match) => JSON.parse(match[1]));
const omoLog = () => readFileSync(join(run.sandbox.tmp, "oh-my-opencode.log"), "utf8");

/** Start the sandbox's server; the toast subscriber listens before the plugin loads. */
async function start() {
  const serverLog = existsSync(join(run.sandbox.root, "server.log")) ? readFileSync(join(run.sandbox.root, "server.log"), "utf8").length : 0;
  const omo = existsSync(join(run.sandbox.tmp, "oh-my-opencode.log")) ? omoLog().length : 0;
  run.server = await startServer(run.sandbox, { port: base + 2 });
  run.toasts = subscribe(run.server, TOAST);
  await run.toasts.ready;
  await waitForLog(run.server.log, LOADED, 600_000);
  run.client = connect(run.server);
  return { serverLog, omo };
}

/** Stop the sandbox's server. */
async function stop() {
  await run.toasts?.close();
  await run.server?.stop();
  run.server = undefined;
}

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b10c-provider-cache-"));
  run.provider = await startScriptedProvider({ port: base, replies: [{ text: scenario.reply }] });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url });
  // The scenario's providers beside the scripted one, each answered by the scripted provider.
  const configPath = join(run.sandbox.config, "opencode", "opencode.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  for (const [id, models] of Object.entries(scenario.providers)) {
    config.providers[id] = { package: "aisdk:@ai-sdk/openai-compatible", settings: { baseURL: run.provider.url, apiKey: "scripted" }, models };
  }
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const provider = Object.keys(scenario.providers)[0];

  // First start: no cache yet.
  const first = await start();
  await waitForLog(() => run.server.log().slice(first.serverLog), WRITTEN(provider), 60_000);
  run.first = { settled: await settled(run.client) };
  run.first.written = run.server.log().slice(first.serverLog).match(WRITTEN(provider));
  run.first.writtenAfterLoad = run.server.log().slice(first.serverLog).search(WRITTEN(provider)) > run.server.log().slice(first.serverLog).search(LOADED);
  run.skills = /** @type {any[]} */ ((await run.client.request("GET", "/api/skill")).data);
  const stream = run.client.events();
  await stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  const session = (await run.client.createSession({ agent: scenario.agent })).data;
  await run.client.prompt(session.id, scenario.prompt);
  run.first.ended = await run.client.waitIdle(session.id, stream);
  await pause(scenario.quietMs);
  await stream.close();
  run.first.toasts = loggedToasts(first.serverLog);
  run.first.subscribed = run.toasts.recorded;
  run.first.omoLog = omoLog().slice(first.omo);
  await stop();

  // Second start: oh-my-openagent loads with the cache the first start left.
  run.second = { cacheAtLoad: readCache() };
  const second = await start();
  await waitForLog(() => run.server.log().slice(second.serverLog), REGISTERED, 30_000);
  await pause(1000);
  run.second.agents = /** @type {any[]} */ ((await run.client.request("GET", "/api/agent")).data);
  run.second.omoLog = omoLog().slice(second.omo);
  // The user connects another provider.
  await run.client.request("POST", `/api/integration/${encodeURIComponent(scenario.connect.integration)}/connect/key`, { key: scenario.connect.key });
  await waitForLog(() => run.server.log().slice(second.serverLog), WRITTEN(scenario.connect.integration), 60_000);
  run.second.afterConnect = await settled(run.client);
  await stop();
});

after(async () => {
  await stop();
  await run.provider?.close();
  await run.registry?.close();
  if (process.env.THUNDERKIT_E2E_KEEP === undefined) {
    for (const path of [run.sandbox?.root, run.scratch]) if (path) rmSync(path, { recursive: true, force: true });
  }
});

test("once OpenCode lists its providers, the bridge writes oh-my-openagent's provider cache in its shape, with the providers and models OpenCode lists", (t) => {
  const { files, now } = run.first.settled;
  t.diagnostic(`OpenCode lists ${JSON.stringify(Object.fromEntries(Object.entries(now.byProvider).map(([id, ids]) => [id, /** @type {string[]} */ (ids).length])))}`);
  assert.ok(run.first.written, "the bridge logs the cache it wrote");
  assert.ok(run.first.writtenAfterLoad, "the cache is written after oh-my-openagent has loaded");
  assert.equal(run.first.written[1], join(run.sandbox.cache, "oh-my-opencode"), "the cache is in oh-my-openagent's cache directory");
  assert.deepEqual(Object.keys(files).sort(), FILES);
  assert.deepEqual(Object.keys(files["connected-providers.json"]), ["connected", "updatedAt"]);
  assert.deepEqual(Object.keys(files["provider-models.json"]), ["models", "connected", "updatedAt"]);
  for (const name of FILES) assert.match(files[name].updatedAt, ISO, `${name} says when it was written`);
  assert.deepEqual(files["provider-models.json"].connected, files["connected-providers.json"].connected);
  assert.ok(matches(files, now), `the files hold what OpenCode lists: ${JSON.stringify(cached(files))} against ${JSON.stringify(now.byProvider)}`);
  for (const id of ["scripted", ...Object.keys(scenario.providers)]) assert.ok(files["connected-providers.json"].connected.includes(id), `${id} is connected`);
  for (const id of files["connected-providers.json"].connected) assert.ok(now.providers.includes(id), `OpenCode lists ${id}`);
  for (const entries of Object.values(files["provider-models.json"].models)) {
    for (const entry of /** @type {any[]} */ (entries)) assert.equal(entry.settings, undefined, `the cache keeps no settings of ${entry.id}`);
  }
  assert.ok(!JSON.stringify(files).includes("\"apiKey\""), "the cache holds no credential");
});

test("a prompt shows no Provider Cache Missing toast", () => {
  assert.match(run.first.omoLog, /\[connected-providers-cache\] Cache file not found/, "oh-my-openagent loaded before any cache existed");
  assert.equal(run.first.ended.type, "session.execution.succeeded");
  const missing = run.first.toasts.filter((/** @type {any} */ toast) => /Provider Cache Missing/.test(toast.title ?? ""));
  assert.deepEqual(missing, [], "no Provider Cache Missing toast");
  assert.ok(!run.first.subscribed.some((/** @type {any} */ event) => /Provider Cache Missing/.test(event.data.title ?? "")), "the toast subscriber saw none either");
});

test("no Skill load error toast names a skill:// path; the only ones name user skill folders the sandbox lacks, each no more often than on OpenCode 1.x", (t) => {
  const virtual = run.skills.filter((/** @type {any} */ skill) => skill.path.startsWith("skill://")).map((/** @type {any} */ skill) => skill.id);
  assert.ok(virtual.length > 0, "OpenCode lists skills without a file");
  t.diagnostic(`skills without a file: ${virtual.join(", ")}`);
  const errors = run.first.toasts.filter((/** @type {any} */ toast) => toast.title === "Skill load error");
  assert.ok(!errors.some((/** @type {any} */ toast) => toast.message.includes("skill://")), "no Skill load error names a skill:// path");
  const reference = Object.fromEntries(Object.entries(scenario.reference.skillLoadErrors).map(([folder, count]) => [folder.replace("<config>", run.sandbox.config), count]));
  /** @type {Record<string, number>} */
  const counts = {};
  for (const toast of errors) {
    const folder = /^Failed to load skill (\S+): ENOENT/.exec(toast.message)?.[1];
    assert.ok(folder !== undefined && folder in reference, `a Skill load error names a folder the sandbox lacks: ${toast.message}`);
    counts[folder] = (counts[folder] ?? 0) + 1;
  }
  t.diagnostic(`Skill load error toasts per folder: ${JSON.stringify(counts)} (OpenCode 1.x: ${JSON.stringify(reference)})`);
  for (const [folder, count] of Object.entries(counts)) assert.ok(count <= reference[folder], `${folder}: ${count} toasts, ${reference[folder]} on OpenCode 1.x`);
  assert.equal(run.first.subscribed.filter((/** @type {any} */ event) => event.data.title === "Skill load error").length, errors.length, "the subscriber saw the same Skill load error toasts");
});

test("at the next start oh-my-openagent's own reader reads both files while it loads", () => {
  const files = run.second.cacheAtLoad;
  const connected = files["connected-providers.json"].connected.length;
  const providers = Object.keys(files["provider-models.json"].models).length;
  assert.match(run.second.omoLog, new RegExp(`\\[connected-providers-cache\\] Read cache \\{"count":${connected},"updatedAt":"${files["connected-providers.json"].updatedAt}"`), "oh-my-openagent read connected-providers.json");
  assert.match(run.second.omoLog, new RegExp(`\\[connected-providers-cache\\] Read provider-models cache \\{"providerCount":${providers},"updatedAt":"${files["provider-models.json"].updatedAt}"`), "oh-my-openagent read provider-models.json");
  assert.doesNotMatch(run.second.omoLog, /\[connected-providers-cache\] (Cache|Provider-models cache) file not found|Error reading/);
});

test("explore, whose fallback chain the providers cover in part, gets the model oh-my-openagent gives it on OpenCode 1.x, and the agents OpenCode 1.x does not list are absent", (t) => {
  const agents = new Map(run.second.agents.map((/** @type {any} */ agent) => [agent.id, agent]));
  t.diagnostic(`agent models: ${JSON.stringify(Object.fromEntries(run.second.agents.map((/** @type {any} */ agent) => [agent.id, agent.model])))}`);
  for (const [id, model] of Object.entries(scenario.reference.models)) {
    assert.ok(agents.has(id), `OpenCode lists ${id}`);
    assert.deepEqual(agents.get(id).model, model, `${id} runs ${JSON.stringify(model)}`);
  }
  for (const id of scenario.reference.absent) assert.ok(!agents.has(id), `${id} is absent, as on OpenCode 1.x`);
});

test("connecting another provider rewrites the files with it and its models", () => {
  const { files, now } = run.second.afterConnect;
  const id = scenario.connect.integration;
  assert.ok(now.byProvider[id]?.length > 0, `OpenCode lists ${id}'s models`);
  assert.ok(files["connected-providers.json"].connected.includes(id), `${id} is connected in the cache`);
  assert.ok(matches(files, now), `the files hold what OpenCode lists: ${JSON.stringify(cached(files))} against ${JSON.stringify(now.byProvider)}`);
  assert.ok(!JSON.stringify(files).includes(scenario.connect.key), "the new provider's key is not in the cache");
});
