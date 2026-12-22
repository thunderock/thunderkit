// @ts-check
// oh-my-openagent's provider cache. oh-my-openagent picks its agents' and categories' models among the models of the
// providers OpenCode has connected, which it reads from two files in its cache directory: `connected-providers.json`
// and `provider-models.json`. Without them it shows "Provider Cache Missing" on every prompt and picks models without
// that filter. Under OpenCode 1.x its update checker wrote them from OpenCode's provider list once OpenCode had started;
// the bridge keeps that checker off (it would also update oh-my-openagent), so the bridge writes them itself from the
// provider list it serves oh-my-openagent (`v1Providers`), whenever OpenCode says its providers or models changed.
import { accessSync, constants, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { v1Providers } from "./v1-input.js";

/** The OpenCode events after which the bridge writes the cache again. */
export const CHANGES = ["provider.updated", "model.updated"];

/** How long the bridge waits before following OpenCode's changes again when their stream fails. */
const RESUBSCRIBE_MS = 1000;

/**
 * oh-my-openagent's cache directory, found as it finds it: `oh-my-opencode` under `XDG_CACHE_HOME`, else under
 * `<home>/.cache`, else, when that cannot be written, under `<tmp>/opencode-cache`.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function omoCacheDir(env = process.env) {
  const preferred = env.XDG_CACHE_HOME ?? join(env.HOME || homedir(), ".cache");
  try {
    mkdirSync(preferred, { recursive: true });
    accessSync(preferred, constants.W_OK);
    return join(preferred, "oh-my-opencode");
  } catch {
    return join(tmpdir(), "opencode-cache", "oh-my-opencode");
  }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** The parts of a model, besides its id and its variants' ids, that the cache keeps: what oh-my-openagent reads of one. */
const MODEL_FIELDS = ["providerID", "name", "family", "capabilities", "limit", "status"];

/**
 * A model as the cache holds it: what oh-my-openagent reads of a cached model (its id, capabilities, limits and variant
 * names, with its name, family and status), as its update checker kept them from OpenCode 1.x's provider list. The
 * rest stays out of the file: OpenCode 2 gives each model its provider's settings, credentials among them.
 * @param {string} modelID @param {unknown} model
 */
function cachedModel(modelID, model) {
  if (!isRecord(model)) return { id: modelID };
  /** @type {Record<string, unknown>} */
  const entry = { id: typeof model.id === "string" ? model.id : modelID };
  for (const field of MODEL_FIELDS) if (model[field] !== undefined) entry[field] = model[field];
  if (isRecord(model.variants)) entry.variants = Object.fromEntries(Object.keys(model.variants).map((variant) => [variant, {}]));
  return entry;
}

/**
 * The two files, as oh-my-openagent's update checker wrote them from OpenCode 1.x's provider list: the connected
 * providers, and each connected provider's models, in the list's order. Nothing of an earlier cache is kept: OpenCode
 * 2 lists only the providers it can use, so a provider an earlier cache had and the list lacks has gone.
 * @param {{ all: readonly { id: string, models?: Record<string, unknown> }[], connected: readonly string[] }} list
 * @param {Date} [now]
 */
export function cacheFiles(list, now = new Date()) {
  const updatedAt = now.toISOString();
  const connected = [...list.connected];
  /** @type {Record<string, Record<string, unknown>[]>} */
  const models = {};
  for (const id of connected) {
    const entries = Object.entries(list.all.find((provider) => provider.id === id)?.models ?? {}).map(([modelID, model]) => cachedModel(modelID, model));
    if (entries.length > 0) models[id] = entries;
  }
  return {
    "connected-providers.json": { connected, updatedAt },
    "provider-models.json": { models, connected, updatedAt },
  };
}

/**
 * Write each file whole: a reader never sees part of one.
 * @param {string} dir @param {Record<string, unknown>} files
 */
function writeFiles(dir, files) {
  mkdirSync(dir, { recursive: true });
  for (const [name, value] of Object.entries(files)) {
    const path = join(dir, name);
    const partial = `${path}.${process.pid}.tmp`;
    writeFileSync(partial, JSON.stringify(value, null, 2));
    renameSync(partial, path);
  }
}

/**
 * Write oh-my-openagent's provider cache whenever OpenCode says its providers or models changed: OpenCode lists the
 * providers of the user's configuration only once the plugin's setup has returned, and says so with these events, so a
 * cache written during setup would lack them. oh-my-openagent reads each file once a process, while it loads, so it
 * takes the cache written for the start before, as under OpenCode 1.x, whose update checker wrote the cache after
 * oh-my-openagent had loaded. A write is logged when what it holds differs from the last one; a write that fails is
 * logged, and the files keep what they had.
 * @param {Parameters<typeof v1Providers>[0] & { event: { subscribe: (options?: { types?: readonly string[], signal?: AbortSignal }) => AsyncIterable<any> } }} ctx
 * @param {(message: string) => void} log
 * @param {{ dir?: string }} [options] the cache directory (default: oh-my-openagent's)
 * @returns {() => Promise<void>} what stops following OpenCode's changes
 */
export function registerProviderCache(ctx, log, { dir = omoCacheDir() } = {}) {
  let last = "";
  /** @param {string} type the OpenCode event */
  const write = async (type) => {
    try {
      const files = cacheFiles(await v1Providers(ctx));
      writeFiles(dir, files);
      const { models, connected } = files["provider-models.json"];
      const count = Object.values(models).reduce((sum, entries) => sum + entries.length, 0);
      const summary = `${connected.length} connected providers (${connected.join(", ")}) with ${count} models`;
      if (summary !== last) log(`oh-my-openagent's provider cache in ${dir} written after OpenCode's ${type}: ${summary}`);
      last = summary;
    } catch (error) {
      log(`oh-my-openagent's provider cache not written: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const controller = new AbortController();
  let writing = Promise.resolve();
  const following = (async () => {
    while (!controller.signal.aborted) {
      try {
        for await (const event of ctx.event.subscribe({ types: CHANGES, signal: controller.signal })) {
          if (!CHANGES.includes(event?.type)) continue;
          writing = writing.then(() => write(event.type));
        }
        return;
      } catch (error) {
        if (controller.signal.aborted) return;
        log(`OpenCode's provider and model changes stopped reaching oh-my-openagent's provider cache: ${error instanceof Error ? error.message : String(error)}; following them again in ${RESUBSCRIBE_MS} ms`);
        await delay(RESUBSCRIBE_MS, undefined, { signal: controller.signal }).catch(() => {});
      }
    }
  })();
  return async () => {
    controller.abort();
    await following;
    await writing;
  };
}
