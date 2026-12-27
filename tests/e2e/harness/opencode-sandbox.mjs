// @ts-check
// An isolated OpenCode 2 server for end-to-end tests: private HOME and XDG directories, the scripted provider as the
// only model, the given plugin list, its own npm configuration and a generated password. stdin is closed.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, openSync, readFileSync, closeSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SCRIPTED_MODELS } from "./scripted-provider.mjs";

/** @typedef {ReturnType<typeof createSandbox>} Sandbox */

const repository = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * oh-my-openagent's MCP servers on the internet. Sandboxes put them in oh-my-openagent's disabled list unless a test's
 * oh-my-openagent configuration gives its own list, so no test depends on reaching them.
 */
export const REMOTE_MCP_SERVERS = ["websearch", "context7", "grep_app"];

/** The OpenCode 2 binary under test; `make e2e` and the bridge-e2e workflow set it. */
export function opencodeBinary() {
  const bin = process.env.OPENCODE2_BIN ?? "";
  if (bin === "") throw new Error("OPENCODE2_BIN must name the OpenCode 2 binary under test");
  return bin;
}

/**
 * Where sandboxes live. Inside this checkout OpenCode resolves a `thunderkit@<version>` plugin to the checkout itself
 * (the package's own name resolves within its directory) and never installs the packed build, so that is refused.
 */
export function sandboxBase() {
  const base = resolve(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir());
  const inside = relative(repository, base);
  if (inside === "" || (!inside.startsWith("..") && !isAbsolute(inside))) {
    throw new Error(`end-to-end sandboxes must live outside the repository, not in ${base}: OpenCode would load the checkout instead of the packed build`);
  }
  return base;
}

/**
 * The scripted provider's models default to `SCRIPTED_MODELS` (model `m1` with its `high` variant). oh-my-openagent's
 * user configuration is `omo` with `REMOTE_MCP_SERVERS` as its disabled MCP servers unless `omo` lists its own.
 * `config` adds top-level keys to OpenCode's configuration (`policies`, for one).
 * @param {{ plugins: readonly (string | { package: string, options?: unknown })[], providerUrl: string, registry?: string, omo?: Record<string, unknown>, models?: Record<string, unknown>, config?: Record<string, unknown> }} options
 */
export function createSandbox({ plugins, providerUrl, registry, omo, models = SCRIPTED_MODELS, config = {} }) {
  const root = mkdtempSync(join(sandboxBase(), "opencode-sandbox-"));
  const dirs = Object.fromEntries(["home", "config", "data", "cache", "state", "tmp", "work"].map((name) => [name, join(root, name)]));
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  mkdirSync(join(dirs.config, "opencode"), { recursive: true });
  writeFileSync(join(dirs.config, "opencode", "opencode.json"), `${JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    autoupdate: false,
    share: "disabled",
    providers: {
      scripted: {
        package: "aisdk:@ai-sdk/openai-compatible",
        settings: { baseURL: providerUrl, apiKey: "scripted" },
        models,
      },
    },
    model: "scripted/m1",
    plugins,
    ...config,
  }, null, 2)}\n`);
  if (registry !== undefined) writeFileSync(join(dirs.home, ".npmrc"), `registry=${registry}\n`);
  // OpenCode-only settings such as the disabled MCP servers sit under "[opencode]" in oh-my-openagent's configuration.
  const opencodeOnly = { disabled_mcps: REMOTE_MCP_SERVERS, .../** @type {Record<string, unknown>} */ (omo?.["[opencode]"] ?? {}) };
  mkdirSync(join(dirs.home, ".omo"), { recursive: true });
  writeFileSync(join(dirs.home, ".omo", "omo.jsonc"), `${JSON.stringify({ ...omo, "[opencode]": opencodeOnly }, null, 2)}\n`);
  spawnSync("git", ["init", "--quiet", "."], { cwd: dirs.work, stdio: "ignore" });
  return { root, ...dirs };
}

/** The environment every OpenCode process in the sandbox runs with; nothing is inherited. @param {Sandbox} sandbox @param {string} password */
export function sandboxEnv(sandbox, password) {
  return {
    PATH: [dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
    HOME: sandbox.home,
    XDG_CONFIG_HOME: sandbox.config,
    XDG_DATA_HOME: sandbox.data,
    XDG_CACHE_HOME: sandbox.cache,
    XDG_STATE_HOME: sandbox.state,
    TMPDIR: sandbox.tmp,
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_SHARE: "1",
    OPENCODE_PASSWORD: password,
    OMO_DISABLE_TELEMETRY: "1",
  };
}

/** @param {string} pattern */
function running(pattern) {
  return spawnSync("pgrep", ["-f", "--", pattern], { encoding: "utf8" }).stdout.trim() !== "";
}

/**
 * Start `opencode serve` and wait until it answers authenticated requests.
 * @param {Sandbox} sandbox @param {{ port: number, timeoutMs?: number }} options
 */
export async function startServer(sandbox, { port, timeoutMs = 120_000 }) {
  const password = randomBytes(16).toString("hex");
  const logPath = join(sandbox.root, "server.log");
  const fd = openSync(logPath, "a");
  const args = ["serve", "--hostname", "127.0.0.1", "--port", String(port), "--print-logs", "--log-level", "debug"];
  const child = spawn(opencodeBinary(), args, { cwd: sandbox.work, env: sandboxEnv(sandbox, password), stdio: ["ignore", fd, fd], detached: true });
  closeSync(fd);
  const url = `http://127.0.0.1:${port}`;
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const pattern = `serve --hostname 127.0.0.1 --port ${port}`;
  const log = () => readFileSync(logPath, "utf8");
  const stop = async () => {
    if (child.exitCode === null) child.kill("SIGTERM");
    for (let attempt = 0; attempt < 50 && running(pattern); attempt += 1) {
      if (attempt === 20) spawnSync("pkill", ["-KILL", "-f", "--", pattern]);
      else spawnSync("pkill", ["-f", "--", pattern]);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (running(pattern)) throw new Error(`OpenCode server on port ${port} did not stop`);
  };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`OpenCode server exited with ${child.exitCode}:\n${log().slice(-4000)}`);
    try {
      const response = await fetch(`${url}/api/agent`, { headers: { authorization } });
      if (response.ok) return { url, password, authorization, logPath, log, stop };
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  await stop();
  throw new Error(`OpenCode server on port ${port} did not answer within ${timeoutMs} ms:\n${log().slice(-4000)}`);
}

/**
 * Wait until the server log matches, e.g. a plugin's load line after its package install. A plugin that fails to
 * load ends the wait at once with OpenCode's reason.
 * @param {() => string} log @param {RegExp} pattern @param {number} [timeoutMs]
 */
export async function waitForLog(log, pattern, timeoutMs = 300_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = log();
    const match = text.match(pattern);
    if (match) return match;
    const failed = text.match(/[^\n]*"failed to load plugin"[^\n]*/);
    if (failed) throw new Error(`a plugin failed to load before the server log matched ${pattern}:\n${failed[0]}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`server log never matched ${pattern}:\n${log().slice(-4000)}`);
}
