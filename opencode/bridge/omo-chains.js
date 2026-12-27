// @ts-check
// The fallback chains oh-my-openagent's configuration gives agents its runtime fallback does not name. That runtime
// fallback looks a session's chain up under the session's agent, but resolves the agent through its own list of names
// (OpenCode's `build`, `plan` and `general`, and its own agents; a name that holds one of them as a word reads as
// that one), so a session of any other agent (an agent of OpenCode's configuration, an agent file) gets no chain,
// although oh-my-openagent's configuration keeps one under `agents.<name>`. The bridge walks those chains itself
// (`fallback-guard.js`), read here as oh-my-openagent reads its configuration: its user file and the project files
// from the farthest directory to the nearest, each file's top level, then each file's `[opencode]` block, then the
// selected profile's, merged agent by agent; an agent's `models` list is its model and fallbacks; models of a disabled
// provider leave the chain. Only what a chain needs is read. A configuration the bridge does not read the way
// oh-my-openagent does (an agent directory set in the environment, a round-robin model distribution) gives no chain,
// and says why.
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";

/** The agent names oh-my-openagent's runtime fallback resolves a session's agent to (its `AGENT_NAMES`). */
export const OMO_FALLBACK_AGENTS = Object.freeze(["sisyphus", "oracle", "explore", "prometheus", "atlas", "metis", "momus", "hephaestus", "sisyphus-junior", "build", "plan", "multimodal-looker", "general"]);

const WORD = new RegExp(`\\b(${[...OMO_FALLBACK_AGENTS].sort((a, b) => b.length - a.length).map((name) => name.replace(/-/g, "\\-")).join("|")})\\b`, "i");

/** Environment variables that move oh-my-openagent's user configuration to an agent directory. */
const AGENT_DIR_ENV = ["OMO_CODING_AGENT_DIR", "SENPI_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR"];

/** How far up from the working directory oh-my-openagent looks for project files. */
const MAX_DEPTH = 256;

/** oh-my-openagent's runtime fallback defaults: off, three attempts. */
const RUNTIME_FALLBACK = { enabled: false, max_fallback_attempts: 3 };

/**
 * The name oh-my-openagent's runtime fallback reads an agent as, or undefined when it reads none and so walks no
 * chain for its sessions.
 * @param {string | undefined} agent
 */
export function omoFallbackAgent(agent) {
  if (typeof agent !== "string") return undefined;
  const normalized = agent.toLowerCase().trim();
  if (OMO_FALLBACK_AGENTS.includes(normalized)) return normalized;
  return normalized.match(WORD)?.[1]?.toLowerCase();
}

/** @param {unknown} value @returns {value is Record<string, any>} */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** Keys a configuration merge never copies. */
const UNSAFE = new Set(["__proto__", "constructor", "prototype"]);

/**
 * JSON with comments and trailing commas, as oh-my-openagent reads its files.
 * @param {string} text
 */
export function parseJsonc(text) {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let out = "";
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    if (char === '"') {
      let end = i + 1;
      while (end < source.length && source[end] !== '"') end += source[end] === "\\" ? 2 : 1;
      out += source.slice(i, end + 1);
      i = end + 1;
    } else if (char === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
    } else if (char === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
    } else if (char === ",") {
      let next = i + 1;
      while (next < source.length && /\s/.test(source[next])) next += 1;
      if (source[next] !== "}" && source[next] !== "]") out += char;
      i += 1;
    } else {
      out += char;
      i += 1;
    }
  }
  return JSON.parse(out);
}

/**
 * The files oh-my-openagent reads its configuration from, the user file first, then the project files from the
 * farthest directory to the nearest (`.omo/omo.jsonc`, else `.omo/omo.json`; a linked `.omo` or file is skipped; the
 * home directory ends the search).
 * @param {string} cwd @param {Record<string, string | undefined>} env
 * @returns {{ path: string, scope: "user" | "project" }[]}
 */
export function configPaths(cwd, env) {
  const home = resolve(env.HOME ?? env.USERPROFILE ?? cwd);
  const omoHome = env.OMO_HOME?.trim() ? resolve(env.OMO_HOME.trim()) : join(home, ".omo");
  const userJsonc = join(omoHome, "omo.jsonc");
  const userJson = join(omoHome, "omo.json");
  const user = existsSync(userJsonc) ? userJsonc : existsSync(userJson) ? userJson : userJsonc;
  let account = home;
  try {
    account = resolve(userInfo().homedir);
  } catch {}
  const real = (/** @type {string} */ path) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  const boundaries = [...new Set([home, account])];
  const realBoundaries = new Set(boundaries.map(real));
  const linked = (/** @type {string} */ path) => {
    try {
      return lstatSync(path).isSymbolicLink();
    } catch {
      return true;
    }
  };
  const loadable = (/** @type {string} */ path) => existsSync(path) && !linked(path);
  /** @type {string[]} */
  const nearestFirst = [];
  let dir = resolve(cwd);
  for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
    const atHome = boundaries.includes(dir) || realBoundaries.has(real(dir));
    if (!atHome) {
      const omoDir = join(dir, ".omo");
      if (!(existsSync(omoDir) && linked(omoDir))) {
        const jsonc = join(omoDir, "omo.jsonc");
        const json = join(omoDir, "omo.json");
        if (loadable(jsonc)) nearestFirst.push(jsonc);
        else if (loadable(json)) nearestFirst.push(json);
      }
    }
    if (atHome) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [{ path: user, scope: "user" }, ...nearestFirst.reverse().map((path) => ({ path, scope: /** @type {const} */ ("project") }))];
}

/**
 * A configuration merged into another: records key by key, anything else replaced (oh-my-openagent's `deepMerge`).
 * @param {any} base @param {any} override @returns {any}
 */
function deepMerge(base, override) {
  if (override === undefined) return base;
  if (!isRecord(base) || !isRecord(override)) return override;
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (UNSAFE.has(key) || value === undefined) continue;
    result[key] = deepMerge(base[key], value);
  }
  return result;
}

/** The part of a configuration view a chain needs. @param {Record<string, any>} view */
function chainKeys(view) {
  return {
    ...(isRecord(view.agents) ? { agents: view.agents } : {}),
    ...(isRecord(view.categories) ? { categories: view.categories } : {}),
    ...(view.runtime_fallback !== undefined ? { runtime_fallback: view.runtime_fallback } : {}),
    ...(Array.isArray(view.disabled_providers) ? { disabled_providers: view.disabled_providers } : {}),
  };
}

/** The model fields of an agent and of a category oh-my-openagent takes from every level of its configuration. */
const AGENT_MODEL_FIELDS = ["model", "models", "models_distribution"];
const CATEGORY_MODEL_FIELDS = ["model", "models", "models_distribution", "fallback_models"];

/**
 * Two configuration levels merged: records key by key, anything else replaced (oh-my-openagent's
 * `mergeOmoConfigRecords`).
 * @param {Record<string, any>} base @param {Record<string, any>} override @returns {Record<string, any>}
 */
function mergeRecords(base, override) {
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (UNSAFE.has(key)) continue;
    result[key] = isRecord(result[key]) && isRecord(value) ? mergeRecords(result[key], value) : value;
  }
  return result;
}

/** A configuration level without its profiles and harness blocks. @param {Record<string, any>} config */
function withoutBlocks(config) {
  return Object.fromEntries(Object.entries(config).filter(([key]) => key !== "profiles" && !(key.startsWith("[") && key.endsWith("]"))));
}

/**
 * Each named record's listed fields, for the records that have any.
 * @param {unknown} records @param {readonly string[]} names
 */
function fields(records, names) {
  if (!isRecord(records)) return undefined;
  /** @type {Record<string, any>} */
  const result = {};
  for (const [name, record] of Object.entries(records)) {
    if (!isRecord(record)) continue;
    const kept = Object.fromEntries(names.filter((field) => field in record).map((field) => [field, record[field]]));
    if (Object.keys(kept).length > 0) result[name] = kept;
  }
  return result;
}

/**
 * The profile oh-my-openagent selects: `OMO_PROFILE`, `OCX_PROFILE`, or a `profiles/<name>` OpenCode configuration
 * directory.
 * @param {Record<string, string | undefined>} env
 */
function profileName(env) {
  const named = (/** @type {string | undefined} */ value) => (value === undefined || value === "" ? undefined : value);
  return named(env.OMO_PROFILE) ?? named(env.OCX_PROFILE) ?? named(env.OPENCODE_CONFIG_DIR?.match(/(?:^|[\\/])profiles[\\/]([^\\/]+)[\\/]*$/)?.[1]);
}

/**
 * oh-my-openagent's configuration as a chain reads it, with the reason when it reads none.
 * @param {string} cwd @param {Record<string, string | undefined>} env
 * @returns {{ config?: { agents: Record<string, any>, categories: Record<string, any>, runtime_fallback: { enabled: boolean, max_fallback_attempts: number }, disabled_providers: string[], allowed_providers: boolean }, files: string[], skipped?: string }}
 */
export function readChainConfig(cwd, env) {
  const agentDir = AGENT_DIR_ENV.find((name) => env[name]?.trim());
  if (agentDir !== undefined) return { files: [], skipped: `${agentDir} is set: oh-my-openagent may read its configuration from that agent directory` };
  /** @type {{ config: Record<string, any>, path: string }[]} */
  const layers = [];
  for (const { path } of configPaths(cwd, env)) {
    if (!existsSync(path)) continue;
    try {
      const parsed = parseJsonc(readFileSync(path, "utf8"));
      if (isRecord(parsed)) layers.push({ config: parsed, path });
    } catch (error) {
      return { files: layers.map((layer) => layer.path), skipped: `${path} does not parse: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  const profile = profileName(env);
  const pick = (/** @type {Record<string, any>} */ config) => (profile === undefined || !isRecord(config.profiles) || !isRecord(config.profiles[profile]) ? {} : config.profiles[profile]);
  const block = (/** @type {Record<string, any>} */ config) => (isRecord(config["[opencode]"]) ? config["[opencode]"] : {});
  // The top level of each file is oh-my-openagent's configuration for every harness, whose fallback settings it does
  // not take for OpenCode: the `[opencode]` blocks, the files' then the selected profile's, give a chain. The model
  // fields of agents and categories it takes from every level, merged file by file with each block over its file's
  // top level and the profile over both; they come last.
  /** @type {Record<string, any>[]} */
  const views = [...layers.map((layer) => block(layer.config)), ...layers.map((layer) => block(pick(layer.config)))].map(chainKeys);
  let resolved = layers.reduce((config, layer) => mergeRecords(config, layer.config), /** @type {Record<string, any>} */ ({}));
  resolved = [block(resolved), withoutBlocks(pick(resolved)), block(pick(resolved))].reduce(mergeRecords, withoutBlocks(resolved));
  if (isRecord(resolved.models)) return { files: layers.map((layer) => layer.path), skipped: "the configuration names models through its `models` catalog, which the bridge does not resolve" };
  views.push({ agents: fields(resolved.agents, AGENT_MODEL_FIELDS), categories: fields(resolved.categories, CATEGORY_MODEL_FIELDS) });
  /** @type {Record<string, any>} */
  let merged = {};
  for (const view of views) {
    merged = {
      ...merged,
      ...view,
      agents: deepMerge(merged.agents, view.agents),
      categories: deepMerge(merged.categories, view.categories),
      disabled_providers: [...new Set([...(merged.disabled_providers ?? []), ...(view.disabled_providers ?? [])].map((provider) => String(provider).toLowerCase()))],
    };
  }
  const fallback = merged.runtime_fallback;
  const runtime = isRecord(fallback) ? { ...RUNTIME_FALLBACK, ...fallback } : { ...RUNTIME_FALLBACK };
  // oh-my-openagent keeps a delegated session's chain to the providers `task.allowedProviders` allows, from any level.
  const allows = (/** @type {Record<string, any>} */ config) => isRecord(config.task) && Object.hasOwn(config.task, "allowedProviders");
  const allowedProviders = layers.some((layer) => [layer.config, block(layer.config), pick(layer.config), block(pick(layer.config))].some(allows));
  return {
    files: layers.map((layer) => layer.path),
    config: { agents: merged.agents ?? {}, categories: merged.categories ?? {}, runtime_fallback: { enabled: runtime.enabled === true, max_fallback_attempts: Number(runtime.max_fallback_attempts) || RUNTIME_FALLBACK.max_fallback_attempts }, disabled_providers: merged.disabled_providers ?? [], allowed_providers: allowedProviders },
  };
}

/** A fallback entry as the runtime fallback names it: `provider/model`, `provider/model(variant)`. @param {unknown} entry */
function entryName(entry) {
  if (typeof entry === "string") return entry;
  if (!isRecord(entry) || typeof entry.model !== "string") return undefined;
  return typeof entry.variant === "string" && entry.variant !== "" ? `${entry.model.replace(/\([^()]+\)\s*$/, "").trim()}(${entry.variant})` : entry.model;
}

/** @param {unknown} models @returns {string[] | undefined} */
function entryNames(models) {
  if (models === undefined || models === null) return undefined;
  const list = typeof models === "string" ? [models] : Array.isArray(models) ? models : undefined;
  if (list === undefined) return undefined;
  return list.map(entryName).filter((/** @type {string | undefined} */ name) => typeof name === "string");
}

/**
 * The chain oh-my-openagent's configuration gives an agent its runtime fallback does not name: the fallback models
 * after the agent's model, in order, without those of a disabled provider; undefined when it gives none, and why
 * when it gives one the bridge does not walk.
 * @param {NonNullable<ReturnType<typeof readChainConfig>["config"]>} config @param {string} agent
 * @returns {{ fallbacks?: string[], skipped?: string }}
 */
export function chainOf(config, agent) {
  const entry = config.agents[agent];
  if (!isRecord(entry)) return {};
  if (entry.models_distribution === "round_robin") return { skipped: `agents.${agent} distributes its models round robin, which only oh-my-openagent's delegated sessions follow` };
  /** @type {string[] | undefined} */
  let fallbacks;
  if (Array.isArray(entry.models)) fallbacks = entryNames(entry.models.slice(1));
  else fallbacks = entryNames(entry.fallback_models);
  if (fallbacks === undefined && typeof entry.category === "string") fallbacks = entryNames(config.categories[entry.category]?.fallback_models);
  if (fallbacks === undefined || fallbacks.length === 0) return {};
  const disabled = new Set(config.disabled_providers);
  const allowed = fallbacks.filter((model) => !disabled.has(model.split("/")[0].toLowerCase()));
  return allowed.length === 0 ? {} : { fallbacks: allowed };
}

/**
 * The chains the bridge walks, read once as oh-my-openagent reads its configuration once when it loads: for an agent
 * its runtime fallback does not name, the chain its configuration gives, while `runtime_fallback` is on. Each reason a
 * chain is not walked is logged once.
 * @param {string} directory @param {Record<string, string | undefined>} env @param {(message: string) => void} log
 */
export function createChains(directory, env, log) {
  const read = readChainConfig(directory, env);
  if (read.skipped !== undefined) log(`the fallback chains of agents oh-my-openagent's runtime fallback does not name are not walked: ${read.skipped}`);
  /** @type {Set<string>} */
  const noted = new Set();
  return {
    /**
     * @param {string} agent @param {{ child?: boolean }} [session] whether the session is a delegated one
     * @returns {{ fallbacks: string[], attempts: number } | undefined}
     */
    chainOf: (agent, { child = false } = {}) => {
      const config = read.config;
      if (config === undefined || !config.runtime_fallback.enabled || omoFallbackAgent(agent) !== undefined) return undefined;
      if (child && config.allowed_providers) {
        if (!noted.has(`child:${agent}`)) {
          noted.add(`child:${agent}`);
          log(`${agent}'s delegated sessions keep OpenCode's own retry: task.allowedProviders is set, which oh-my-openagent applies to a delegated session's chain`);
        }
        return undefined;
      }
      const chain = chainOf(config, agent);
      if (chain.skipped !== undefined && !noted.has(agent)) {
        noted.add(agent);
        log(`${agent}'s fallback chain is not walked: ${chain.skipped}`);
      }
      return chain.fallbacks === undefined ? undefined : { fallbacks: chain.fallbacks, attempts: config.runtime_fallback.max_fallback_attempts };
    },
  };
}

/**
 * A model of a chain as a prompt names it: `provider/model(variant)` as its provider, model and variant.
 * @param {string} model
 */
export function promptModel(model) {
  const variant = model.match(/\(([^()]+)\)\s*$/)?.[1];
  const name = model.replace(/\([^()]*\)\s*$/, "").trim();
  const slash = name.indexOf("/");
  return { providerID: name.slice(0, slash), modelID: name.slice(slash + 1), ...(variant === undefined ? {} : { variant }) };
}

/**
 * The bridge's step down a chain: stop the session's run, then prompt the session again on `model` with the turn's
 * last user message (its text and files) and the session's agent, through oh-my-openagent's prompt call, as its
 * runtime fallback does.
 * @param {any} ctx the OpenCode 2 plugin context
 * @param {import("./transcript.js").Transcript} transcript
 * @param {{ promptAsync: (input: any) => Promise<any> }} sessions
 * @param {string} sessionID @param {{ agent: string, model: string }} step
 */
export async function walkTo(ctx, transcript, sessions, sessionID, { agent, model }) {
  const last = transcript.messages(sessionID).findLast((message) => message.info?.role === "user");
  const parts = (last?.parts ?? []).filter((/** @type {any} */ part) => (part.type === "text" && typeof part.text === "string" && part.text !== "" && part.synthetic !== true) || part.type === "file").map((/** @type {any} */ part) => (part.type === "text" ? { type: "text", text: part.text } : { type: "file", mime: part.mime, url: part.url, ...(part.filename === undefined ? {} : { filename: part.filename }) }));
  if (parts.length === 0) throw new Error("the turn has no user message to send again");
  await ctx.session.interrupt({ sessionID });
  const { variant, ...chosen } = promptModel(model);
  const answer = await sessions.promptAsync({ path: { id: sessionID }, body: { agent, model: chosen, ...(variant === undefined ? {} : { variant }), parts } });
  if (answer?.error !== undefined) throw new Error(typeof answer.error === "string" ? answer.error : JSON.stringify(answer.error));
}
