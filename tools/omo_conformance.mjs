#!/usr/bin/env node
// @ts-check
// Scan an oh-my-openagent release for the OpenCode 1.x surfaces the bridge must carry: the keys its runtime
// returns, the client methods its bundle calls and the event types its handlers compare.
// usage: node tools/omo_conformance.mjs [--version <x.y.z|latest>] [--out <file>]
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const PACKAGE = "oh-my-openagent";
const CLIENT_CALL = /\bclient\??\.([a-z]+)\??\.([a-zA-Z]+)\s*\(/g;
const EVENT_COMPARE = /(?:event\.type|eventType|type)\s*===\s*"([a-z]+\.[a-z0-9_.]+)"/g;
const EVENT_CASE = /case\s+"((?:session|message|tui|todo|permission|command|file|server|installation|lsp|ide|storage|vcs|pty)\.[a-z0-9_.]+)"/g;

/** @param {string} version */
export function resolveVersion(version) {
  if (version !== "latest") return version;
  return execFileSync("npm", ["view", `${PACKAGE}@latest`, "version"], { encoding: "utf8" }).trim();
}

/** Client methods and event types named in the runtime bundle. @param {string} bundle */
export function scanBundle(bundle) {
  const client = new Set([...bundle.matchAll(CLIENT_CALL)].map((match) => `${match[1]}.${match[2]}`));
  const events = new Set([...bundle.matchAll(EVENT_COMPARE), ...bundle.matchAll(EVENT_CASE)].map((match) => match[1] ?? ""));
  return { client: [...client].sort(), events: [...events].sort() };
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

/** Install the release into a scratch prefix and scan it. @param {string} requested */
export function scan(requested) {
  const version = resolveVersion(requested);
  const prefix = mkdtempSync(join(tmpdir(), "omo-conformance-"));
  try {
    execFileSync("npm", ["install", "--prefix", prefix, "--no-save", "--no-package-lock", "--ignore-scripts", "--no-audit", "--no-fund", `${PACKAGE}@${version}`], { stdio: ["ignore", "ignore", "pipe"] });
    const installed = JSON.parse(readFileSync(join(prefix, "node_modules", PACKAGE, "package.json"), "utf8")).version;
    if (installed !== version) throw new Error(`asked for ${PACKAGE} ${version}, installed ${installed}`);
    const bundle = readFileSync(join(prefix, "node_modules", "oh-my-opencode", "dist", "index.js"), "utf8");
    return { package: PACKAGE, version, ...scanRuntime(prefix), ...scanBundle(bundle) };
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { values } = parseArgs({ options: { version: { type: "string", default: "latest" }, out: { type: "string" } } });
  const surfaces = scan(values.version ?? "latest");
  const text = `${JSON.stringify(surfaces, null, 2)}\n`;
  if (values.out === undefined) process.stdout.write(text);
  else writeFileSync(values.out, text);
  console.error(`${PACKAGE} ${surfaces.version}: ${surfaces.hooks.length} keys, ${surfaces.client.length} client methods, ${surfaces.events.length} event types`);
}
