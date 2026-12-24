#!/usr/bin/env node
// @ts-check
// Scan an oh-my-openagent release for the OpenCode 1.x surfaces the bridge must carry: the keys its runtime
// returns, the client methods its bundle calls and the event types its handlers compare. `--check` holds the scan
// against the bridge's mapping (`opencode/bridge/mapping.json`) and fails on a surface the mapping does not name or
// leaves unmapped, on a mapping that breaks its own rules (a state outside its vocabulary, a surface not bridged without
// a reason) and on a gitHead other than the registry's for the release the mapping describes; surfaces the mapping
// names that the release no longer has are listed, not failed. `--pin` records a release's version and the gitHead the
// registry gives it (the installed package carries none) in the mapping.
// usage: node tools/omo_conformance.mjs [--version <x.y.z|latest>] [--registry <url>] [--out <file>]
//        node tools/omo_conformance.mjs --check <mapping.json> [--version <x.y.z|latest>] [--registry <url>] [--json]
//        node tools/omo_conformance.mjs --pin <mapping.json> [--version <x.y.z|latest>] [--registry <url>]
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { surfaceReport } from "../opencode/bridge/status.js";

const PACKAGE = "oh-my-openagent";
const CLIENT_CALL = /\bclient\??\.([a-z]+)\??\.([a-zA-Z]+)\s*\(/g;
const EVENT_COMPARE = /(?:event\.type|eventType|type)\s*===\s*"([a-z]+\.[a-z0-9_.]+)"/g;
const EVENT_CASE = /case\s+"((?:session|message|tui|todo|permission|command|file|server|installation|lsp|ide|storage|vcs|pty)\.[a-z0-9_.]+)"/g;

/** @typedef {{ package: string, version: string, hooks: string[], tools: string[], client: string[], events: string[], named?: Record<string, boolean> }} Surfaces */
/** @typedef {import("../opencode/bridge/status.js").Mapping} Mapping */

/** @param {{ registry?: string }} options */
const registryArgs = ({ registry }) => (registry === undefined ? [] : ["--registry", registry]);

/** @param {string} version @param {{ registry?: string }} [options] */
export function resolveVersion(version, options = {}) {
  if (version !== "latest") return version;
  return execFileSync("npm", ["view", `${PACKAGE}@latest`, "version", ...registryArgs(options)], { encoding: "utf8" }).trim();
}

/** The gitHead the registry records for a release; empty when it records none. @param {string} version @param {{ registry?: string }} [options] */
export function registryGitHead(version, options = {}) {
  return execFileSync("npm", ["view", `${PACKAGE}@${version}`, "gitHead", ...registryArgs(options)], { encoding: "utf8" }).trim();
}

/** Client methods and event types named in the runtime bundle. @param {string} bundle */
export function scanBundle(bundle) {
  const client = new Set([...bundle.matchAll(CLIENT_CALL)].map((match) => `${match[1]}.${match[2]}`));
  const events = new Set([...bundle.matchAll(EVENT_COMPARE), ...bundle.matchAll(EVENT_CASE)].map((match) => match[1] ?? ""));
  return { client: [...client].sort(), events: [...events].sort() };
}

/**
 * Whether the bundle still names each client method the call scan misses (one it binds rather than calls, such as
 * `session.prompt.bind(session)`).
 * @param {string} bundle @param {readonly string[]} names `<namespace>.<method>`
 */
export function bundleNames(bundle, names) {
  return Object.fromEntries(names.map((name) => {
    const [namespace = "", method = ""] = name.split(".");
    return [name, new RegExp(`\\b${namespace}\\??\\.${method}\\b`).test(bundle)];
  }));
}

/** Keys and tools the runtime returns, from a child process with a private home, since OMO writes files as it starts. @param {string} prefix */
function scanRuntime(prefix) {
  const home = join(prefix, "home");
  const dirs = ["home", "config", "data", "cache", "state", "tmp", "work"].map((name) => join(home, name));
  for (const dir of dirs) mkdirSync(dir, { recursive: true });
  const [HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME, XDG_STATE_HOME, TMPDIR, work] = dirs;
  const driver = `
    const omo = await import(process.env.OMO_ENTRY);
    const client = (path = []) => new Proxy(async () => ({ data: ["agents", "list", "messages", "skills"].includes(path.at(-1)) ? [] : {} }),
      { get: (_t, key) => (typeof key === "symbol" ? undefined : client([...path, key])) });
    const hooks = await omo.omoPlugin({ client: client(), project: { id: "scan", worktree: process.cwd() }, directory: process.cwd(), worktree: process.cwd(), serverUrl: new URL("http://127.0.0.1:1") });
    console.log(JSON.stringify({ hooks: Object.keys(hooks), tools: Object.keys(hooks.tool ?? {}) }));
    await hooks.dispose?.();
    process.exit(0);`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", driver], {
    cwd: work, encoding: "utf8", timeout: 120_000,
    env: { PATH: process.env.PATH ?? "", HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME, XDG_STATE_HOME, TMPDIR, OMO_DISABLE_TELEMETRY: "1",
      OMO_ENTRY: pathToFileURL(join(prefix, "node_modules", PACKAGE, "index.js")).href },
  });
  if (result.status !== 0) throw new Error(`${PACKAGE} runtime scan failed: ${result.stderr.slice(-2000)}`);
  const scanned = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}");
  return { hooks: [...scanned.hooks].sort(), tools: [...scanned.tools].sort() };
}

/**
 * Install the release into a scratch prefix and scan it; `named` tells which of the `also` names its bundle has.
 * @param {string} requested @param {{ registry?: string, also?: readonly string[] }} [options]
 * @returns {Surfaces}
 */
export function scan(requested, { registry, also = [] } = {}) {
  const version = resolveVersion(requested, { registry });
  const prefix = mkdtempSync(join(tmpdir(), "omo-conformance-"));
  try {
    execFileSync("npm", ["install", "--prefix", prefix, "--no-save", "--no-package-lock", "--ignore-scripts", "--no-audit", "--no-fund", ...registryArgs({ registry }), `${PACKAGE}@${version}`], { stdio: ["ignore", "ignore", "pipe"] });
    const installed = JSON.parse(readFileSync(join(prefix, "node_modules", PACKAGE, "package.json"), "utf8")).version;
    if (installed !== version) throw new Error(`asked for ${PACKAGE} ${version}, installed ${installed}`);
    const bundle = readFileSync(join(prefix, "node_modules", "oh-my-opencode", "dist", "index.js"), "utf8");
    return { package: PACKAGE, version, ...scanRuntime(prefix), ...scanBundle(bundle), ...(also.length > 0 ? { named: bundleNames(bundle, also) } : {}) };
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
}

/**
 * A release's scan held against the bridge's mapping. `unmapped`: surfaces the release has that the mapping does not
 * name, or names as unmapped; `problems`: the mapping's own rules broken, and a gitHead other than the registry's when
 * the mapping describes this release; `stale`: surfaces the mapping names that the release no longer has (its
 * `unscannedClient` names checked against the bundle's text).
 * @param {Mapping} mapping @param {Surfaces} surfaces @param {{ gitHead?: string }} [registry] what the registry records for the release
 */
export function check(mapping, surfaces, { gitHead } = {}) {
  const report = surfaceReport(mapping, { hooks: surfaces.hooks, client: surfaces.client, events: surfaces.events });
  /** @type {string[]} */
  const stale = [];
  for (const section of /** @type {const} */ (["hooks", "client", "events"])) {
    for (const name of Object.keys(mapping.surfaces[section] ?? {})) if (!surfaces[section].includes(name)) stale.push(`${section}.${name}`);
  }
  const unscanned = /** @type {Record<string, unknown>} */ (mapping.unscannedClient ?? {});
  for (const name of Object.keys(unscanned)) if (surfaces.named?.[name] === false) stale.push(`unscannedClient.${name}`);
  const problems = [...report.invalid];
  if (surfaces.version === mapping.omo && gitHead !== undefined && mapping.gitHead !== gitHead) {
    problems.push(`gitHead: the mapping records ${mapping.gitHead ?? "none"} for ${mapping.omo}, the registry ${gitHead || "none"}`);
  }
  return { package: PACKAGE, version: surfaces.version, mapping: mapping.omo, gitHead: mapping.gitHead ?? null, counts: report.counts, unmapped: report.unmapped, problems, stale, ok: report.unmapped.length === 0 && problems.length === 0 };
}

/**
 * Record a release in the mapping: its version and the gitHead the registry gives it.
 * @param {string} file @param {string} requested @param {{ registry?: string }} [options]
 */
export function pin(file, requested, options = {}) {
  const version = resolveVersion(requested, options);
  const gitHead = registryGitHead(version, options);
  if (gitHead === "") throw new Error(`the registry records no gitHead for ${PACKAGE} ${version}`);
  const { omo: _omo, gitHead: _gitHead, ...rest } = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, `${JSON.stringify({ omo: version, gitHead, ...rest }, null, 2)}\n`);
  return { version, gitHead };
}

/** @param {ReturnType<typeof check>} result @param {string} file */
function describe(result, file) {
  const list = (/** @type {string[]} */ items) => (items.length === 0 ? "none" : items.join(", "));
  const counts = Object.entries(result.counts).map(([state, count]) => `${state} ${count}`).join(", ");
  return [
    `${result.package} ${result.version} against ${file} (which describes ${result.mapping}, gitHead ${result.gitHead ?? "none"})`,
    `surfaces: ${counts}`,
    `unmapped: ${list(result.unmapped)}`,
    `problems: ${list(result.problems)}`,
    `no longer in the release: ${list(result.stale)}`,
    `conformance: ${result.ok ? "ok" : "failed"}`,
  ].join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { values } = parseArgs({ options: { version: { type: "string", default: "latest" }, registry: { type: "string" }, out: { type: "string" }, check: { type: "string" }, pin: { type: "string" }, json: { type: "boolean", default: false } } });
  const requested = values.version ?? "latest";
  const options = values.registry === undefined ? {} : { registry: values.registry };
  if (values.pin !== undefined) {
    const pinned = pin(values.pin, requested, options);
    console.error(`${values.pin}: ${PACKAGE} ${pinned.version}, gitHead ${pinned.gitHead}`);
  } else if (values.check !== undefined) {
    const mapping = /** @type {Mapping} */ (JSON.parse(readFileSync(values.check, "utf8")));
    const surfaces = scan(requested, { ...options, also: Object.keys(/** @type {Record<string, unknown>} */ (mapping.unscannedClient ?? {})) });
    const result = check(mapping, surfaces, surfaces.version === mapping.omo ? { gitHead: registryGitHead(surfaces.version, options) } : {});
    process.stdout.write(`${values.json ? JSON.stringify(result, null, 2) : describe(result, values.check)}\n`);
    process.exitCode = result.ok ? 0 : 1;
  } else {
    const surfaces = scan(requested, options);
    const text = `${JSON.stringify(surfaces, null, 2)}\n`;
    if (values.out === undefined) process.stdout.write(text);
    else writeFileSync(values.out, text);
    console.error(`${PACKAGE} ${surfaces.version}: ${surfaces.hooks.length} keys, ${surfaces.client.length} client methods, ${surfaces.events.length} event types`);
  }
}
