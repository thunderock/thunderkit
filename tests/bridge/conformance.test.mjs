// @ts-check
// The conformance scan of oh-my-openagent's npm `latest` lists the keys its runtime returns, the client methods its
// bundle calls and the event types its handlers compare, and writes them to a fixture. Its check holds a release
// against the bridge's mapping: it passes `latest` and fails a release with a hook kind the mapping does not name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundleNames, check, scanBundle } from "../../tools/omo_conformance.mjs";
import { UNKNOWN_HOOK, packFakeOmo } from "../e2e/harness/fake-omo.mjs";
import { startRegistry } from "../e2e/harness/registry.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const tool = join(repo, "tools/omo_conformance.mjs");
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const mapping = JSON.parse(readFileSync(join(repo, "opencode/bridge/mapping.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");

/**
 * Run the conformance tool and collect its output, without blocking this process.
 * @param {string[]} args @returns {Promise<{ status: number | null, stdout: string, stderr: string }>}
 */
function runTool(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tool, ...args], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), 600_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

test("the bundle scan finds client calls and compared event types, and nothing else", () => {
  const bundle = `await ctx.client.session.messages({ path });
    client?.tui?.showToast({ body });
    const session = client.session;
    if (event.type === "session.idle") {}
    if (event.type !== "session.error") {}
    if (part.type === "text") {}
    switch (type) { case "message.part.updated": break; case "tool": break; }`;
  assert.deepEqual(scanBundle(bundle), { client: ["session.messages", "tui.showToast"], events: ["message.part.updated", "session.idle"] });
  assert.deepEqual(bundleNames("const send = session.prompt.bind(session); session.promptAsync(x);", ["session.prompt", "session.fork"]), { "session.prompt": true, "session.fork": false });
});

test("the check fails a release whose surfaces the mapping does not name or leaves unmapped, and a mapping that breaks its rules", () => {
  /** @type {any} */
  const small = {
    omo: "1.0.0",
    gitHead: "a".repeat(40),
    surfaces: { hooks: { config: "partial", event: "bridged" }, client: { "model.list": "absent", "session.stop": "unmapped" }, events: { "session.idle": "bridged" } },
    unscannedClient: { "session.prompt": "bridged" },
    reasons: { "hooks.config": "Some of it.", "client.model.list": "Not on 1.x." },
  };
  const scanned = { package: "oh-my-openagent", version: "1.0.0", hooks: ["config", "event"], tools: [], client: ["model.list", "session.stop"], events: ["session.idle"], named: { "session.prompt": true } };
  const ok = { ...scanned, client: ["model.list"] };
  const clean = check({ ...small, surfaces: { ...small.surfaces, client: { "model.list": "absent" } } }, ok, { gitHead: "a".repeat(40) });
  assert.equal(clean.ok, true, JSON.stringify(clean));
  assert.deepEqual(clean.counts, { bridged: 3, partial: 1, unavailable: 0, absent: 1, unmapped: 0 });
  const marked = check(small, scanned, { gitHead: "a".repeat(40) });
  assert.deepEqual([marked.ok, marked.unmapped], [false, ["client.session.stop"]], "a surface the mapping leaves unmapped fails");
  const added = check({ ...small, surfaces: { ...small.surfaces, client: { "model.list": "absent" } } }, { ...ok, hooks: ["config", "event", UNKNOWN_HOOK] }, { gitHead: "a".repeat(40) });
  assert.deepEqual([added.ok, added.unmapped], [false, [`hooks.${UNKNOWN_HOOK}`]], "a hook kind the mapping does not name fails");
  const gone = check({ ...small, surfaces: { ...small.surfaces, client: { "model.list": "absent" } } }, { ...ok, events: [], named: { "session.prompt": false } }, { gitHead: "a".repeat(40) });
  assert.deepEqual([gone.ok, gone.stale], [true, ["events.session.idle", "unscannedClient.session.prompt"]], "surfaces the release no longer has are listed, not failed");
  const broken = check({ ...small, surfaces: { hooks: { config: "partly", event: "unavailable" }, client: { "model.list": "absent" }, events: { "session.idle": "bridged" } } }, ok, { gitHead: "b".repeat(40) });
  assert.equal(broken.ok, false);
  assert.deepEqual(broken.problems, [
    "hooks.config: unknown state \"partly\"",
    "hooks.event: unavailable without a reason",
    `gitHead: the mapping records ${"a".repeat(40)} for 1.0.0, the registry ${"b".repeat(40)}`,
  ]);
  assert.equal(check(small, { ...ok, version: "1.0.1" }, {}).problems.length, 0, "a gitHead is checked only for the release the mapping describes");
});

test("the scan of oh-my-openagent latest lists its runtime keys, client methods and event types", () => {
  const scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "conformance-"));
  try {
    const out = join(scratch, "surfaces.json");
    const fixture = process.env.THUNDERKIT_E2E_RECORD === undefined ? out : join(repo, "tests/bridge/fixtures/omo-latest.surfaces.json");
    mkdirSync(dirname(fixture), { recursive: true });
    execFileSync(process.execPath, [tool, "--version", "latest", "--out", fixture], { cwd: repo, stdio: ["ignore", "ignore", "inherit"] });
    const surfaces = JSON.parse(readFileSync(fixture, "utf8"));
    assert.equal(surfaces.version, execFileSync("npm", ["view", "oh-my-openagent@latest", "version"], { encoding: "utf8" }).trim());
    for (const key of ["tool", "dispose", "config", "event", "chat.message", "tool.execute.before", "tool.execute.after"]) assert.ok(surfaces.hooks.includes(key), key);
    for (const method of ["session.messages", "tui.showToast", "config.get"]) assert.ok(surfaces.client.includes(method), method);
    for (const type of ["session.idle", "session.created", "message.updated", "todo.updated"]) assert.ok(surfaces.events.includes(type), type);
    assert.ok(surfaces.tools.length > 0, "the runtime returns tools");
    if (surfaces.version === manifest.dependencies["oh-my-openagent"]) {
      assert.deepEqual(Object.keys(mapping.surfaces.hooks).sort(), surfaces.hooks);
      assert.deepEqual(Object.keys(mapping.surfaces.client).sort(), surfaces.client);
      assert.deepEqual(Object.keys(mapping.surfaces.events).sort(), surfaces.events);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("the mapping describes the release Thunderkit pins, with the gitHead the registry gives it", () => {
  assert.equal(mapping.omo, manifest.dependencies["oh-my-openagent"]);
  assert.match(mapping.gitHead, /^[0-9a-f]{40}$/);
  assert.equal(mapping.gitHead, execFileSync("npm", ["view", `oh-my-openagent@${mapping.omo}`, "gitHead"], { encoding: "utf8" }).trim());
});

test("the check passes oh-my-openagent latest against the bridge's mapping", async (t) => {
  const result = await runTool(["--check", "opencode/bridge/mapping.json"]);
  t.diagnostic(result.stdout);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr.slice(-2000)}`);
  assert.match(result.stdout, /^unmapped: none$/m);
  assert.match(result.stdout, /^surfaces: bridged 46, partial 7, unavailable 7, absent 5, unmapped 0$/m);
  assert.match(result.stdout, /^conformance: ok$/m);
});

test("the check fails a release with a hook kind the bridge's mapping does not name, and names it", async (t) => {
  const scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "conformance-fake-"));
  const fake = packFakeOmo(scratch, { version: mapping.omo, gitHead: mapping.gitHead });
  const registry = await startRegistry({ port: base + 1, packages: [fake] });
  try {
    // The registry answers from this process, so the check runs without blocking it.
    const result = await runTool(["--check", "opencode/bridge/mapping.json", "--registry", registry.url]);
    t.diagnostic(result.stdout);
    assert.ok(registry.requests.includes("GET /oh-my-openagent"), "the check resolved oh-my-openagent through the registry serving the stand-in");
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr.slice(-2000)}`);
    assert.match(result.stdout, new RegExp(`^unmapped: hooks\\.${UNKNOWN_HOOK.replaceAll(".", "\\.")}$`, "m"));
    assert.match(result.stdout, /^problems: none$/m, "the stand-in fails for its hook kind alone");
    assert.match(result.stdout, /^conformance: failed$/m);
  } finally {
    await registry.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("pinning a release records its version and the gitHead its registry gives it, and keeps the rest of the mapping", async () => {
  const scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "conformance-pin-"));
  const gitHead = "c".repeat(40);
  const release = packFakeOmo(scratch, { version: "9.9.9", gitHead });
  const registry = await startRegistry({ port: base + 1, packages: [release] });
  try {
    const file = join(scratch, "mapping.json");
    writeFileSync(file, `${JSON.stringify({ ...mapping, omo: "0.0.1", gitHead: "d".repeat(40) }, null, 2)}\n`);
    const result = await runTool(["--pin", file, "--registry", registry.url]);
    assert.equal(result.status, 0, result.stderr.slice(-2000));
    const pinned = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual([pinned.omo, pinned.gitHead], ["9.9.9", gitHead]);
    assert.deepEqual({ ...pinned, omo: mapping.omo, gitHead: mapping.gitHead }, mapping);
    assert.deepEqual(Object.keys(pinned).slice(0, 2), ["omo", "gitHead"]);
    const none = packFakeOmo(join(scratch, "none"), { version: "9.9.8" });
    const bare = await startRegistry({ port: base + 2, packages: [none] });
    try {
      const refused = await runTool(["--pin", file, "--registry", bare.url]);
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /the registry records no gitHead for oh-my-openagent 9\.9\.8/);
      assert.equal(JSON.parse(readFileSync(file, "utf8")).omo, "9.9.9", "nothing is recorded without a gitHead");
    } finally {
      await bare.close();
    }
  } finally {
    await registry.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});
