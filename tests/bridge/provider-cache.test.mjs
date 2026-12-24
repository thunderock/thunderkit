// @ts-check
// oh-my-openagent's provider cache: the bridge writes the two files oh-my-openagent's update checker wrote under
// OpenCode 1.x, in their shape, from the provider list the bridge serves oh-my-openagent, whenever OpenCode says its
// providers or models changed (it first does once the plugin's setup has returned).
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHANGES, cacheFiles, omoCacheDir, registerProviderCache } from "../../opencode/bridge/provider-cache.js";
import { createTranscript } from "../../opencode/bridge/transcript.js";
import { v1Client } from "../../opencode/bridge/v1-input.js";

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** An OpenCode 2 model as the model domain lists it, its provider's settings with it. @param {string} providerID @param {string} id @param {object} [extra] */
const model = (providerID, id, extra = {}) => ({
  id,
  modelID: id,
  providerID,
  type: "chat",
  name: id,
  family: `${id}-family`,
  settings: { apiKey: SECRET, baseURL: "http://127.0.0.1:1/v1" },
  capabilities: { tools: true, input: ["text"], output: ["text"], temperature: true },
  variants: [{ id: "high", settings: { reasoningEffort: "high" }, body: { thinking: { type: "enabled" } } }],
  cost: [{ input: 1, output: 2 }],
  status: "active",
  enabled: true,
  limit: { context: 128000, output: 8192 },
  ...extra,
});

/** A synthetic credential that must never reach the cache files. */
const SECRET = "synthetic-key-never-in-the-cache";

/**
 * A plugin context with OpenCode 2's provider and model domains, whose lists a test can change, and an event domain
 * whose subscriptions a test feeds: `push(event)` reaches every open subscription, `fail(error)` ends them with it.
 * @param {{ providers: any[], models: any[] }} state
 */
function context(state) {
  /** @type {{ types?: readonly string[], push: (event: any) => void, fail: (error: Error) => void }[]} */
  const subscriptions = [];
  const ctx = {
    provider: { list: async () => ({ location: { directory: "/work" }, data: state.providers }) },
    model: {
      list: async () => ({ location: { directory: "/work" }, data: state.models }),
      default: async () => ({ location: { directory: "/work" }, data: state.models[0] }),
    },
    event: {
      subscribe: (/** @type {{ types?: readonly string[], signal?: AbortSignal }} */ options = {}) => ({
        async *[Symbol.asyncIterator]() {
          /** @type {any[]} */
          const queue = [];
          /** @type {Error | undefined} */
          let failure;
          /** @type {() => void} */
          let wake = () => {};
          const subscription = {
            types: options.types,
            push: (/** @type {any} */ event) => {
              queue.push(event);
              wake();
            },
            fail: (/** @type {Error} */ error) => {
              failure = error;
              wake();
            },
          };
          subscriptions.push(subscription);
          options.signal?.addEventListener("abort", () => wake());
          try {
            while (!options.signal?.aborted) {
              if (queue.length > 0) {
                yield queue.shift();
                continue;
              }
              if (failure !== undefined) throw failure;
              await new Promise((resolve) => (wake = () => resolve(undefined)));
            }
          } finally {
            subscriptions.splice(subscriptions.indexOf(subscription), 1);
          }
        },
      }),
    },
  };
  return { ctx, subscriptions };
}

/** @param {string} dir */
const readCache = (dir) => Object.fromEntries(readdirSync(dir).sort().map((name) => [name, JSON.parse(readFileSync(join(dir, name), "utf8"))]));

/** Poll until `check` holds. @param {() => boolean} check @param {string} what */
async function until(check, what) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`${what}: not within 5 s`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("once OpenCode says its providers changed, the cache files hold, in oh-my-openagent's shape, the connected providers and their models from the provider list oh-my-openagent is served", async () => {
  const root = mkdtempSync(join(tmpdir(), "provider-cache-"));
  try {
    const dir = join(root, "oh-my-opencode");
    const state = {
      providers: [{ id: "scripted", name: "scripted" }, { id: "deepseek", name: "DeepSeek" }, { id: "opencode", name: "OpenCode" }],
      models: [model("scripted", "m1"), model("deepseek", "deepseek-flash"), model("deepseek", "deepseek-v4-pro"), model("opencode", "big-pickle")],
    };
    const { ctx, subscriptions } = context(state);
    /** @type {string[]} */
    const logged = [];
    const stop = registerProviderCache(ctx, (message) => logged.push(message), { dir });
    await until(() => subscriptions.length === 1, "the cache follows OpenCode's changes");
    subscriptions[0].push({ type: "provider.updated", data: {} });
    await until(() => logged.length === 1, "the write is logged");
    const files = readCache(dir);
    assert.deepEqual(Object.keys(files), ["connected-providers.json", "provider-models.json"], "only the two files, no partial file left");
    // The provider list oh-my-openagent's own `provider.list` call gets from the bridge.
    const served = (await v1Client(ctx, createTranscript(), () => {}).provider.list()).data;
    const connected = files["connected-providers.json"];
    assert.deepEqual(Object.keys(connected), ["connected", "updatedAt"]);
    assert.deepEqual(connected.connected, served.connected);
    assert.deepEqual(connected.connected, ["scripted", "deepseek", "opencode"]);
    assert.match(connected.updatedAt, ISO);
    const models = files["provider-models.json"];
    assert.deepEqual(Object.keys(models), ["models", "connected", "updatedAt"]);
    assert.deepEqual(models.connected, served.connected);
    assert.match(models.updatedAt, ISO);
    // Each connected provider's models in the list's order, each with what oh-my-openagent reads of a cached model: its
    // id, name, family, capabilities (as OpenCode 1.x's provider list gave them), limits, status and variant names;
    // nothing else, its provider's settings (with their credentials) least of all.
    for (const provider of served.all) {
      assert.deepEqual(models.models[provider.id].map((/** @type {any} */ entry) => entry.id), Object.keys(provider.models));
    }
    assert.deepEqual(models.models.deepseek.map((/** @type {any} */ entry) => entry.id), ["deepseek-flash", "deepseek-v4-pro"]);
    const textOnly = { text: true, audio: false, image: false, video: false, pdf: false };
    assert.deepEqual(models.models.deepseek[0], {
      id: "deepseek-flash",
      providerID: "deepseek",
      name: "deepseek-flash",
      family: "deepseek-flash-family",
      capabilities: { temperature: true, reasoning: true, attachment: false, toolcall: true, input: textOnly, output: textOnly, interleaved: false },
      limit: { context: 128000, output: 8192 },
      status: "active",
      variants: { high: {} },
    });
    for (const name of Object.keys(files)) assert.ok(!readFileSync(join(dir, name), "utf8").includes(SECRET), `${name} holds no credential`);
    // Written as oh-my-openagent writes them: two-space JSON.
    assert.equal(readFileSync(join(dir, "provider-models.json"), "utf8"), JSON.stringify(models, null, 2));
    assert.deepEqual(logged, [`oh-my-openagent's provider cache in ${dir} written after OpenCode's provider.updated: 3 connected providers (scripted, deepseek, opencode) with 4 models`]);
    await stop();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("nothing is written before OpenCode says its providers or models changed, so oh-my-openagent loads with the cache of the start before", async () => {
  const root = mkdtempSync(join(tmpdir(), "provider-cache-"));
  try {
    const dir = join(root, "oh-my-opencode");
    mkdirSync(dir);
    const before = JSON.stringify({ connected: ["deepseek"], updatedAt: "2026-12-01T00:00:00.000Z" }, null, 2);
    writeFileSync(join(dir, "connected-providers.json"), before);
    // During a plugin's setup OpenCode lists none of the providers of the user's configuration.
    const { ctx, subscriptions } = context({ providers: [{ id: "opencode", name: "OpenCode" }], models: [model("opencode", "big-pickle")] });
    /** @type {string[]} */
    const logged = [];
    const stop = registerProviderCache(ctx, (message) => logged.push(message), { dir });
    await until(() => subscriptions.length === 1, "the cache follows OpenCode's changes");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(readFileSync(join(dir, "connected-providers.json"), "utf8"), before);
    assert.deepEqual(readdirSync(dir), ["connected-providers.json"]);
    assert.deepEqual(logged, []);
    await stop();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("only connected providers get models, and a model entry that is not a record keeps its id", () => {
  const files = cacheFiles({
    all: [{ id: "scripted", models: { m1: { id: "m1", name: "m1", settings: { apiKey: SECRET } } } }, { id: "unlisted", models: { u1: { id: "u1" } } }, { id: "legacy", models: { old: "not a record" } }],
    connected: ["scripted", "legacy"],
  }, new Date("2026-12-22T00:00:00.000Z"));
  assert.deepEqual(files, {
    "connected-providers.json": { connected: ["scripted", "legacy"], updatedAt: "2026-12-22T00:00:00.000Z" },
    "provider-models.json": { models: { scripted: [{ id: "m1", name: "m1" }], legacy: [{ id: "old" }] }, connected: ["scripted", "legacy"], updatedAt: "2026-12-22T00:00:00.000Z" },
  });
});

test("a provider an earlier cache names and OpenCode no longer lists is dropped", async () => {
  const root = mkdtempSync(join(tmpdir(), "provider-cache-"));
  try {
    const dir = join(root, "oh-my-opencode");
    mkdirSync(dir);
    const earlier = "2026-12-01T00:00:00.000Z";
    writeFileSync(join(dir, "connected-providers.json"), JSON.stringify({ connected: ["gone", "scripted"], updatedAt: earlier }, null, 2));
    writeFileSync(join(dir, "provider-models.json"), JSON.stringify({ models: { gone: [{ id: "g1" }], scripted: [{ id: "m0" }] }, connected: ["gone", "scripted"], updatedAt: earlier }, null, 2));
    const { ctx, subscriptions } = context({ providers: [{ id: "scripted", name: "scripted" }], models: [model("scripted", "m1")] });
    /** @type {string[]} */
    const logged = [];
    const stop = registerProviderCache(ctx, (message) => logged.push(message), { dir });
    await until(() => subscriptions.length === 1, "the cache follows OpenCode's changes");
    subscriptions[0].push({ type: "provider.updated", data: {} });
    await until(() => logged.length === 1, "the write is logged");
    const files = readCache(dir);
    assert.deepEqual(files["connected-providers.json"].connected, ["scripted"]);
    assert.deepEqual(files["provider-models.json"].connected, ["scripted"]);
    assert.deepEqual(Object.keys(files["provider-models.json"].models), ["scripted"]);
    assert.deepEqual(files["provider-models.json"].models.scripted.map((/** @type {any} */ entry) => entry.id), ["m1"]);
    assert.notEqual(files["provider-models.json"].updatedAt, earlier);
    await stop();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("each change to OpenCode's providers or models rewrites the files, and a change in what they hold is logged", async () => {
  const root = mkdtempSync(join(tmpdir(), "provider-cache-"));
  try {
    const dir = join(root, "oh-my-opencode");
    const state = { providers: [{ id: "scripted", name: "scripted" }], models: [model("scripted", "m1")] };
    const { ctx, subscriptions } = context(state);
    /** @type {string[]} */
    const logged = [];
    const stop = registerProviderCache(ctx, (message) => logged.push(message), { dir });
    await until(() => subscriptions.length === 1, "the cache follows OpenCode's changes");
    assert.deepEqual(subscriptions[0].types, CHANGES);
    assert.deepEqual(CHANGES, ["provider.updated", "model.updated"]);
    subscriptions[0].push({ type: "provider.updated", data: {} });
    await until(() => logged.length === 1, "the first write is logged");
    // The user connects a provider: OpenCode lists it and its models, and says so.
    state.providers = [...state.providers, { id: "openai", name: "OpenAI" }];
    state.models = [...state.models, model("openai", "gpt-5.6-sol")];
    subscriptions[0].push({ type: "provider.updated", data: {} });
    await until(() => readCache(dir)["connected-providers.json"].connected.includes("openai"), "the files name the new provider");
    assert.deepEqual(readCache(dir)["provider-models.json"].models.openai.map((/** @type {any} */ entry) => entry.id), ["gpt-5.6-sol"]);
    // Another model of a listed provider.
    state.models = [...state.models, model("openai", "gpt-6-luna")];
    subscriptions[0].push({ type: "model.updated", data: {} });
    await until(() => readCache(dir)["provider-models.json"].models.openai.length === 2, "the files hold the new model");
    // The same lists again: written, not logged again.
    const updatedAt = readCache(dir)["provider-models.json"].updatedAt;
    await new Promise((resolve) => setTimeout(resolve, 5));
    subscriptions[0].push({ type: "model.updated", data: {} });
    await until(() => readCache(dir)["provider-models.json"].updatedAt !== updatedAt, "the files are written again");
    // An event of another type (the stream's own `server.connected`) writes nothing.
    subscriptions[0].push({ type: "server.connected", data: {} });
    await stop();
    assert.deepEqual(logged, [
      `oh-my-openagent's provider cache in ${dir} written after OpenCode's provider.updated: 1 connected providers (scripted) with 1 models`,
      `oh-my-openagent's provider cache in ${dir} written after OpenCode's provider.updated: 2 connected providers (scripted, openai) with 2 models`,
      `oh-my-openagent's provider cache in ${dir} written after OpenCode's model.updated: 2 connected providers (scripted, openai) with 3 models`,
    ]);
    assert.equal(subscriptions.length, 0, "stopping ends the subscription");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("when the change stream fails, the failure is logged and the cache follows OpenCode's changes again", async () => {
  const root = mkdtempSync(join(tmpdir(), "provider-cache-"));
  try {
    const dir = join(root, "oh-my-opencode");
    const state = { providers: [{ id: "scripted", name: "scripted" }], models: [model("scripted", "m1")] };
    const { ctx, subscriptions } = context(state);
    /** @type {string[]} */
    const logged = [];
    const stop = registerProviderCache(ctx, (message) => logged.push(message), { dir });
    await until(() => subscriptions.length === 1, "the cache follows OpenCode's changes");
    subscriptions[0].fail(new Error("Expected JSON value at [\"data\"]"));
    await until(() => logged.length === 1, "the failure is logged");
    assert.equal(logged[0], "OpenCode's provider and model changes stopped reaching oh-my-openagent's provider cache: Expected JSON value at [\"data\"]; following them again in 1000 ms");
    await until(() => subscriptions.length === 1, "the cache subscribes again");
    subscriptions[0].push({ type: "model.updated", data: {} });
    await until(() => existsSync(join(dir, "provider-models.json")), "a change after the failure is written");
    assert.deepEqual(readCache(dir)["provider-models.json"].models.scripted.map((/** @type {any} */ entry) => entry.id), ["m1"]);
    await stop();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a write that fails is logged and the plugin goes on", async () => {
  const root = mkdtempSync(join(tmpdir(), "provider-cache-"));
  try {
    // The cache directory's place is taken by a file.
    const dir = join(root, "oh-my-opencode");
    writeFileSync(dir, "not a directory");
    const { ctx, subscriptions } = context({ providers: [{ id: "scripted", name: "scripted" }], models: [model("scripted", "m1")] });
    /** @type {string[]} */
    const logged = [];
    const stop = registerProviderCache(ctx, (message) => logged.push(message), { dir });
    await until(() => subscriptions.length === 1, "the cache follows OpenCode's changes");
    subscriptions[0].push({ type: "provider.updated", data: {} });
    await until(() => logged.length === 1, "the failure is logged");
    assert.match(logged[0], /^oh-my-openagent's provider cache not written: EEXIST/);
    assert.equal(readFileSync(dir, "utf8"), "not a directory");
    await stop();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the cache directory is oh-my-openagent's: under XDG_CACHE_HOME, else under the home's .cache, else under the temporary directory", () => {
  const root = mkdtempSync(join(tmpdir(), "provider-cache-"));
  try {
    assert.equal(omoCacheDir({ XDG_CACHE_HOME: join(root, "xdg"), HOME: join(root, "home") }), join(root, "xdg", "oh-my-opencode"));
    assert.equal(omoCacheDir({ HOME: join(root, "home") }), join(root, "home", ".cache", "oh-my-opencode"));
    const locked = join(root, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o500);
    assert.equal(omoCacheDir({ XDG_CACHE_HOME: locked }), join(tmpdir(), "opencode-cache", "oh-my-opencode"));
    chmodSync(locked, 0o700);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
