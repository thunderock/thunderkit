// @ts-check
// Thunderkit's status: the oh-my-openagent release the bridge runs and what the bridge carries of that release's
// OpenCode 1.x surfaces. `mapping.json` gives each surface a state (`STATES`), a reason for each one it does not carry
// fully and the known differences from OpenCode 1.x. A surface the release has and the mapping does not name is
// unmapped: the server log and the status tool report it, it is never dropped silently. The status tool
// (`thunderkit_status`) answers that with warnings (oh-my-openagent listed as a plugin beside Thunderkit, or
// oh-my-opencode-slim listed without the `orchestrator` option so that both orchestrators load, each of which the
// server log also shows once, when OpenCode has loaded its plugins; unmapped surfaces) and what the bridge logged that
// a user needs to know (MCP servers, the loopback responder, prompts not sent, replaced tools and commands, skills);
// asked for its `tools` section, it lists every tool OpenCode serves with digests of its definition. OpenCode cuts a
// tool result at about 25 KB, so each answer stays well within that. It also says whether oh-my-openagent's npm
// `latest` is the release Thunderkit pins (`follow`), read from npm when the tool runs and never waited for beyond a
// few seconds.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The states `mapping.json` gives a surface:
 * - `bridged`: OpenCode 2 carries it the way OpenCode 1.19.6 did;
 * - `partial`: carried, with the differences its reason names;
 * - `unavailable`: oh-my-openagent uses it, and the bridge cannot carry it on OpenCode 2; its reason says what is lost;
 * - `absent`: OpenCode 1.19.6 did not offer it either and the bridge leaves it out the same way, so oh-my-openagent
 *   takes its 1.19.6 path;
 * - `unmapped`: nothing decided: the status tool reports it and the conformance check fails on it.
 */
export const STATES = /** @type {const} */ (["bridged", "partial", "unavailable", "absent", "unmapped"]);

/** The sections of `mapping.json` whose values are states, under the names the status reports them by. */
export const STATE_SECTIONS = /** @type {const} */ ({
  hooks: ["surfaces", "hooks"],
  client: ["surfaces", "client"],
  events: ["surfaces", "events"],
  unscannedClient: ["unscannedClient"],
  toolOutput: ["toolOutput"],
  tmux: ["tmux"],
  updateChecker: ["updateChecker"],
});

/** @typedef {typeof STATES[number]} State */
/** @typedef {keyof typeof STATE_SECTIONS} Section */
/** @typedef {{ omo: string, gitHead?: string, surfaces: Record<string, Record<string, string>>, reasons?: Record<string, string>, differences?: Record<string, string>, renamedNativeTools?: Record<string, string>, [section: string]: unknown }} Mapping */
/** @typedef {{ version: string, kinds: readonly string[], hooks: { tool?: Record<string, unknown> } }} Release */
/** @typedef {{ id?: string, source?: { type: string, target?: string, version?: string, path?: string }, state?: { status: string } }} PluginInfo */
/** @typedef {{ compare: () => Promise<{ removed: { id: string }[], replaced: { id: string, path: string }[] }> }} SkillsSeen */
/** @typedef {{ id: string, description: string, input: unknown, options?: Record<string, unknown> }} Listed */
/** @typedef {{ tool: { list: () => Promise<readonly Listed[]>, transform: (edit: (editor: { add: (tool: any) => void }) => void) => Promise<unknown> }, plugin?: { list: () => Promise<{ data?: readonly PluginInfo[] }> } }} StatusContext */

/** The bridge's mapping of oh-my-openagent's surfaces, shipped beside this module. @returns {Mapping} */
export function readMapping() {
  return JSON.parse(readFileSync(new URL("./mapping.json", import.meta.url), "utf8"));
}

/**
 * Every surface the mapping names, by state, with the reason of each that is not bridged; surfaces found (a release's
 * hook kinds, client calls the bridge did not serve) that the mapping does not name are unmapped. `invalid` lists what
 * breaks the mapping's own rules: a state outside `STATES`, a surface not bridged without a reason, a reason for a
 * surface the mapping does not name.
 * @param {Mapping} mapping @param {Partial<Record<Section, readonly string[]>>} [found]
 */
export function surfaceReport(mapping, found = {}) {
  const reasons = mapping.reasons ?? {};
  const counts = /** @type {Record<State, number>} */ (Object.fromEntries(STATES.map((state) => [state, 0])));
  /** @type {string[]} */
  const bridged = [];
  /** @type {{ partial: Record<string, string>, unavailable: Record<string, string>, absent: Record<string, string> }} */
  const explained = { partial: {}, unavailable: {}, absent: {} };
  /** @type {string[]} */
  const unmapped = [];
  /** @type {string[]} */
  const invalid = [];
  /** @type {Set<string>} */
  const named = new Set();
  for (const [section, path] of /** @type {[Section, readonly string[]][]} */ (Object.entries(STATE_SECTIONS))) {
    const values = /** @type {Record<string, unknown>} */ (path.reduce((value, key) => value?.[key], /** @type {any} */ (mapping)) ?? {});
    for (const name of [...new Set([...Object.keys(values), ...(found[section] ?? [])])].sort()) {
      const key = `${section}.${name}`;
      named.add(key);
      const state = /** @type {State} */ (Object.hasOwn(values, name) ? values[name] : "unmapped");
      if (!STATES.includes(state)) {
        invalid.push(`${key}: unknown state ${JSON.stringify(state)}`);
        continue;
      }
      counts[state] += 1;
      if (state === "bridged") bridged.push(key);
      else if (state === "unmapped") unmapped.push(key);
      else if (typeof reasons[key] === "string") explained[state][key] = reasons[key];
      else invalid.push(`${key}: ${state} without a reason`);
    }
  }
  for (const key of Object.keys(reasons)) if (!named.has(key)) invalid.push(`${key}: a reason for a surface the mapping does not name`);
  return { counts, bridged, ...explained, unmapped, invalid };
}

/**
 * Entries of OpenCode's plugin list, other than Thunderkit, that load oh-my-openagent's own package.
 * @param {readonly PluginInfo[]} plugins
 */
export function listedOmo(plugins) {
  return plugins
    .filter((plugin) => plugin.id !== "thunderkit" && (plugin.id === "oh-my-openagent" || /^(?:oh-my-openagent|oh-my-opencode)(?:@|$)/.test(plugin.source?.target ?? "")))
    .map((plugin) => ({ id: plugin.id ?? null, source: plugin.source?.target ?? plugin.source?.path ?? plugin.source?.type ?? null, version: plugin.source?.version ?? null, state: plugin.state?.status ?? null }));
}

/**
 * Entries of OpenCode's plugin list that load oh-my-opencode-slim.
 * @param {readonly PluginInfo[]} plugins
 */
export function listedSlim(plugins) {
  return plugins
    .filter((plugin) => plugin.id === "oh-my-opencode-slim" || /^oh-my-opencode-slim(?:@|$)/.test(plugin.source?.target ?? ""))
    .map((plugin) => ({ id: plugin.id ?? null, source: plugin.source?.target ?? plugin.source?.path ?? plugin.source?.type ?? null, version: plugin.source?.version ?? null, state: plugin.state?.status ?? null }));
}

/** JSON with every object's keys in order, so equal values give equal text. @param {unknown} value */
export function canonicalJson(value) {
  return JSON.stringify(value, (_key, item) => (item !== null && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : item));
}

/** @param {string} text */
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/**
 * Every tool OpenCode serves with the definition OpenCode holds for it: the description's first line, SHA-256 digests
 * of the description and of the input (as canonical JSON; none for an input with no JSON form), and the options.
 * @param {StatusContext} ctx
 */
export async function toolDigests(ctx) {
  return (await ctx.tool.list()).map(({ id, description, input, options }) => {
    const json = canonicalJson(input);
    return { id, summary: description.split("\n")[0], descriptionSha256: sha256(description), inputSha256: json === undefined ? null : sha256(json), options };
  });
}

/** How many distinct lines the status keeps for each of its log keys. */
const KEPT = 20;

/**
 * The warning for oh-my-opencode-slim listed as a plugin while Thunderkit runs oh-my-openagent (no `orchestrator`
 * option, or "omo"): both orchestrators then load side by side.
 */
const SLIM_WARNING = `oh-my-opencode-slim is also listed as an OpenCode plugin, beside the oh-my-openagent Thunderkit runs: to run Slim instead, give Thunderkit's entry the option {"orchestrator": "slim"}; otherwise remove oh-my-opencode-slim`;

/** oh-my-openagent's npm package, whose `latest` dist-tag Thunderkit follows. */
const OMO_PACKAGE = "oh-my-openagent";

/** How long the status tool waits for npm's `latest` before it reports it unknown. */
export const LATEST_BOUND_MS = 3000;

/** npm's public registry, where npm reads packages unless configured otherwise. */
const NPM_REGISTRY = "https://registry.npmjs.org/";

/** @param {string} url */
const withSlash = (url) => (url.endsWith("/") ? url : `${url}/`);

/**
 * The npm registry OpenCode installs plugins from, as npm finds it: `npm_config_registry` in the environment, else the
 * `registry` line of the user's `.npmrc`, else npm's public registry.
 * @param {Record<string, string | undefined>} env
 */
export function npmRegistry(env) {
  const set = env.npm_config_registry ?? env.NPM_CONFIG_REGISTRY;
  if (set !== undefined && set !== "") return withSlash(set);
  const npmrc = join(env.HOME ?? homedir(), ".npmrc");
  const line = existsSync(npmrc) ? readFileSync(npmrc, "utf8").split(/\r?\n/).map((text) => /^\s*registry\s*=\s*(\S+)\s*$/.exec(text)?.[1]).find((url) => url !== undefined) : undefined;
  return withSlash(line ?? NPM_REGISTRY);
}

/**
 * A package's npm `latest`, from the registry's dist-tags, or why it is unknown: the registry failed, answered without
 * a `latest`, or gave no answer within `boundMs`, which the read never outlasts (a late answer is dropped).
 * @param {string} registry @param {string} name
 * @param {{ fetch?: typeof globalThis.fetch, boundMs?: number }} [options]
 * @returns {Promise<{ latest: string } | { unknown: string }>}
 */
export async function npmLatest(registry, name, { fetch = globalThis.fetch, boundMs = LATEST_BOUND_MS } = {}) {
  const stop = new AbortController();
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {Promise<{ unknown: string }>} */
  const bound = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ unknown: `${registry} gave no answer within ${boundMs / 1000} s` }), boundMs);
  });
  const read = (async () => {
    const response = await fetch(new URL(`-/package/${encodeURIComponent(name)}/dist-tags`, registry), { headers: { accept: "application/json" }, signal: stop.signal });
    if (!response.ok) return { unknown: `${registry} answered ${response.status}` };
    const tags = await response.json();
    return typeof tags?.latest === "string" ? { latest: tags.latest } : { unknown: `${registry} has no latest for ${name}` };
  })().catch((/** @type {unknown} */ error) => ({ unknown: `${registry} could not be read: ${error instanceof Error ? error.message : String(error)}` }));
  try {
    return await Promise.race([read, bound]);
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}

/**
 * Whether Thunderkit runs oh-my-openagent's npm `latest`, in one line: the latest, the release that runs and, when the
 * latest is not the release Thunderkit pins, that Thunderkit adopts it only once its follow job's checks pass.
 * @param {{ latest: string } | { unknown: string }} npm @param {string | null} running @param {string} pinned
 */
export function followLine(npm, running, pinned) {
  const runs = `running ${running ?? "nothing yet"}`;
  if (!("latest" in npm)) return `oh-my-openagent latest unknown (${npm.unknown}), ${runs}`;
  if (npm.latest === pinned) return `oh-my-openagent latest ${npm.latest}, ${runs}`;
  return `oh-my-openagent latest ${npm.latest}, ${runs}: Thunderkit adopts ${npm.latest} only once its follow job's checks pass on it; when they fail, an open issue in Thunderkit's repository says why`;
}

/** The bridge's log lines the status reports, by key; a line may serve several keys. */
const TOPICS = {
  mcp: /MCP server/,
  responder: /^oh-my-openagent's own HTTP client|^no loopback responder/,
  promptAsync: /^oh-my-openagent's (?:promptAsync|prompt) not sent: /,
  commands: /^registered \d+ oh-my-openagent commands |runs as a subtask|^oh-my-openagent's command\.execute\.before left parts/,
  tools: /^registered \d+ oh-my-openagent tools |^oh-my-openagent's \S+ replaces OpenCode's /,
  skills: /^registered \d+ oh-my-openagent skills |^oh-my-openagent skills its configuration disables|^oh-my-openagent skill (?:settings|source) |^oh-my-openagent's skill tool (?:serves|refused) /,
  unmappedClient: /^unmapped oh-my-openagent client call: /,
  notCarried: /not bridged|not used|not applied|noted once|no OpenCode 2 (?:destination|form)|cannot switch|is not an OpenCode agent/,
};

/** @param {readonly string[]} lines @param {RegExp} pattern @returns {string[]} the first group of each line that matches */
const captured = (lines, pattern) => lines.flatMap((line) => {
  const match = pattern.exec(line);
  return match?.[1] === undefined ? [] : [match[1]];
});

/** @param {string} list a comma-separated list from a log line @returns {string[]} */
const items = (list) => list.split(", ").filter((item) => item !== "" && item !== "none");

/**
 * The status of the bridge in one OpenCode location. `log` writes a message to the server log and keeps the lines the
 * status reports; `loaded` takes the oh-my-openagent release once it has loaded and logs the surfaces it has that the
 * mapping does not name, and a release other than the one the mapping describes; `plugins` reads OpenCode's plugin list
 * and logs, once each, an `oh-my-openagent` entry beside Thunderkit and an `oh-my-opencode-slim` entry (the setup calls
 * it once OpenCode has loaded the plugins: without the `orchestrator` option both orchestrators then load); `report`
 * answers the status tool, reading npm's `latest` for oh-my-openagent then (`fetch`), for at most `boundMs`.
 * @param {(message: string) => void} write the server log
 * @param {{ mapping?: Mapping, env?: Record<string, string | undefined>, fetch?: typeof globalThis.fetch, boundMs?: number }} [options]
 */
export function createStatus(write, { mapping = readMapping(), env = process.env, fetch = globalThis.fetch, boundMs = LATEST_BOUND_MS } = {}) {
  const kept = /** @type {Record<keyof typeof TOPICS, string[]>} */ (Object.fromEntries(Object.keys(TOPICS).map((topic) => [topic, []])));
  /** @type {{ version: string, kinds: string[], tools: string[] } | undefined} */
  let release;
  let warned = false;
  let slimWarned = false;

  /** @param {string} message */
  const log = (message) => {
    write(message);
    for (const [topic, pattern] of /** @type {[keyof typeof TOPICS, RegExp][]} */ (Object.entries(TOPICS))) {
      const lines = kept[topic];
      if (pattern.test(message) && !lines.includes(message) && lines.length < KEPT) lines.push(message);
    }
  };

  /** Surfaces found at run time: the release's hook kinds and the client calls the bridge did not serve. */
  const surfaces = () => surfaceReport(mapping, { hooks: release?.kinds ?? [], client: captured(kept.unmappedClient, /^unmapped oh-my-openagent client call: (\S+)/) });

  /** @param {Release} omo */
  const loaded = (omo) => {
    release = { version: omo.version, kinds: [...omo.kinds], tools: Object.keys(omo.hooks.tool ?? {}) };
    if (omo.version !== mapping.omo) log(`oh-my-openagent ${omo.version} runs, but the bridge's mapping describes ${mapping.omo}: its gitHead is not known here`);
    const { unmapped } = surfaces();
    if (unmapped.length > 0) log(`oh-my-openagent ${omo.version} has surfaces the bridge's mapping does not name, which the bridge does not carry (thunderkit_status lists them): ${unmapped.join(", ")}`);
  };

  /** @param {readonly { source: string | null }[]} listed */
  const pluginWarning = (listed) => `oh-my-openagent is also listed as an OpenCode plugin (${listed.map((plugin) => plugin.source).join(", ")}); Thunderkit already runs oh-my-openagent ${release?.version ?? mapping.omo} through its bridge, so remove that entry from OpenCode's plugins`;

  /** npm's `latest` for oh-my-openagent against the release that runs and the one Thunderkit pins, read now. */
  const follow = async () => {
    const running = release?.version ?? null;
    /** @type {string | null} */
    let registry = null;
    /** @type {{ latest: string } | { unknown: string }} */
    let npm;
    try {
      registry = npmRegistry(env);
      npm = await npmLatest(registry, OMO_PACKAGE, { fetch, boundMs });
    } catch (error) {
      npm = { unknown: `npm's registry setting could not be read: ${error instanceof Error ? error.message : String(error)}` };
    }
    return { latest: "latest" in npm ? npm.latest : null, registry, line: followLine(npm, running, mapping.omo) };
  };

  /**
   * The oh-my-openagent and oh-my-opencode-slim entries of OpenCode's plugin list, both from one read of it, so a
   * read that fails reports neither. Logs, once each, an `oh-my-openagent` entry beside Thunderkit and an
   * `oh-my-opencode-slim` entry, which without the `orchestrator` option means both orchestrators load.
   * @param {StatusContext} ctx
   */
  const listedPlugins = async (ctx) => {
    if (ctx.plugin === undefined) return { omo: [], slim: [] };
    const all = (await ctx.plugin.list()).data ?? [];
    const omo = listedOmo(all);
    if (omo.length > 0 && !warned) {
      warned = true;
      log(pluginWarning(omo));
    }
    const slim = listedSlim(all);
    if (slim.length > 0 && !slimWarned) {
      slimWarned = true;
      log(SLIM_WARNING);
    }
    return { omo, slim };
  };

  /** @param {StatusContext} ctx */
  const plugins = async (ctx) => (await listedPlugins(ctx)).omo;

  /**
   * The bridge's status, as the status tool reports it.
   * @param {StatusContext} ctx
   * @param {{ skills?: SkillsSeen, responder?: { url: URL } }} [sources] the skills the bridge left in OpenCode's list, and the loopback responder
   */
  const report = async (ctx, { skills, responder } = {}) => {
    // npm is read beside the local reports and never waited for beyond its bound.
    const following = follow();
    const found = surfaces();
    /** @type {string[]} */
    const warnings = [];
    const { omo: listed, slim } = await listedPlugins(ctx).catch((/** @type {unknown} */ error) => {
      warnings.push(`OpenCode's plugin list could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return { omo: [], slim: [] };
    });
    if (listed.length > 0) warnings.push(pluginWarning(listed));
    if (slim.length > 0) warnings.push(SLIM_WARNING);
    if (release !== undefined && release.version !== mapping.omo) warnings.push(`oh-my-openagent ${release.version} runs, but the bridge's mapping describes ${mapping.omo}`);
    if (found.unmapped.length > 0) warnings.push(`${found.unmapped.length} oh-my-openagent surfaces are unmapped, so the bridge does not carry them: ${found.unmapped.join(", ")}`);
    if (found.invalid.length > 0) warnings.push(`the bridge's mapping breaks its own rules: ${found.invalid.join("; ")}`);
    const seen = skills === undefined ? undefined : await skills.compare().catch(() => undefined);
    const authJson = join(env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "opencode", "auth.json");
    const toolLines = kept.tools;
    return {
      omo: {
        version: release?.version ?? null,
        mapping: mapping.omo,
        gitHead: release !== undefined && release.version === mapping.omo ? (mapping.gitHead ?? null) : null,
        hookKinds: release?.kinds ?? [],
        tools: release?.tools ?? [],
      },
      follow: await following,
      warnings,
      plugins: { omo: listed },
      surfaces: { counts: found.counts, unmapped: found.unmapped, partial: found.partial, unavailable: found.unavailable, absent: found.absent, bridged: found.bridged },
      replaced: {
        tools: Object.fromEntries([
          ...captured(toolLines, /^registered \d+ oh-my-openagent tools \(replacing ([^)]*)\)/).flatMap(items).map((name) => [name, name]),
          ...toolLines.flatMap((line) => {
            const match = /^oh-my-openagent's (\S+) replaces OpenCode's (\S+?),/.exec(line);
            return match === null ? [] : [[match[2], match[1]]];
          }),
        ]),
        commands: Object.fromEntries(captured(kept.commands, /^registered \d+ oh-my-openagent commands \(replacing ([^)]*)\)/).flatMap(items).map((name) => [name, name])),
        renamedNativeTools: mapping.renamedNativeTools ?? {},
      },
      commands: { refused: kept.commands.filter((line) => line.includes("runs as a subtask")) },
      skills: {
        registered: captured(kept.skills, /^registered \d+ oh-my-openagent skills \([^)]*\): (.*)$/).flatMap(items),
        disabled: captured(kept.skills, /^oh-my-openagent skills its configuration disables, not registered: (.*)$/).flatMap(items),
        removedByOpenCode: seen?.removed.map((skill) => skill.id) ?? [],
        heldElsewhere: seen?.replaced ?? [],
        servedFromOpenCode: captured(kept.skills, /^oh-my-openagent's skill tool serves OpenCode's own skill (\S+),/),
        refused: captured(kept.skills, /^oh-my-openagent's skill tool refused (\S+),/),
      },
      mcp: kept.mcp,
      responder: { url: responder?.url.origin ?? null, routes: captured(kept.responder, /^oh-my-openagent's own HTTP client called (\S+ \S+):/), log: kept.responder },
      promptAsync: { state: mapping.surfaces.client?.["session.promptAsync"] ?? null, notSent: kept.promptAsync },
      authJson: { path: authJson, present: existsSync(authJson) },
      differences: mapping.differences ?? {},
      log: { notCarried: kept.notCarried },
    };
  };

  return {
    log,
    loaded,
    plugins,
    report,
    /** The release and the tools it registered, once it has loaded. */
    release: () => ({ version: release?.version ?? null, tools: release?.tools ?? [] }),
  };
}

/** @typedef {ReturnType<typeof createStatus>} Status */

/**
 * Register Thunderkit's status tool, a direct tool (outside Code Mode, where the model would not see it). Its default
 * section is the bridge's status (`createStatus().report`); its `tools` section is the oh-my-openagent release, the
 * tools it registered and every tool OpenCode serves with digests of its definition (`toolDigests`).
 * @param {StatusContext} ctx @param {Status} status
 * @param {{ skills?: SkillsSeen, responder?: { url: URL } }} [sources]
 */
export async function registerStatusTool(ctx, status, sources = {}) {
  await ctx.tool.transform((editor) => {
    editor.add({
      name: "thunderkit_status",
      description: "Report Thunderkit's oh-my-openagent bridge: the oh-my-openagent release it runs (version and gitHead) and npm's latest release of it, the state of each oh-my-openagent surface it carries (bridged, partial, unavailable, absent or unmapped, with reasons), warnings, known differences from OpenCode 1.x and what it logged. With section \"tools\": the tools it registered and every tool OpenCode serves, with a digest of its definition.",
      input: { type: "object", properties: { section: { type: "string", enum: ["bridge", "tools"], description: "bridge (the default) or tools" } } },
      options: { codemode: false },
      execute: async (/** @type {{ section?: string } | undefined} */ input) => {
        const body = input?.section === "tools" ? { omo: status.release(), tools: await toolDigests(ctx) } : await status.report(ctx, sources);
        return { content: JSON.stringify(body, null, 1) };
      },
    });
  });
}
