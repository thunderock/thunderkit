// @ts-check
// The packed build installs into an OpenCode 2 sandbox through a local npm registry, loads oh-my-openagent's
// OpenCode 1.x runtime behind the bridge without registering anything, and a native build prompt still runs.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, sandboxEnv, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const mapping = JSON.parse(readFileSync(join(repo, "opencode/bridge/mapping.json"), "utf8"));
const pin = manifest.dependencies["oh-my-openagent"];
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "47010");
const prompt = "Say hello from the build agent.";

/** @type {any} */ let run = {};

before(async () => {
  const scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b0-load-"));
  run.scratch = scratch;
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", scratch], { cwd: repo, encoding: "utf8" }));
  const provider = await startScriptedProvider({ port: base });
  run.provider = provider;
  const registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(scratch, packed[0].filename) }] });
  run.registry = registry;
  const sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: provider.url, registry: registry.url });
  run.sandbox = sandbox;
  const server = await startServer(sandbox, { port: base + 2 });
  run.server = server;
  run.loaded = await waitForLog(server.log, /\[thunderkit\] oh-my-openagent (\S+) loaded: (\d+) hook kinds \[([^\]]*)\]; (\d+) tools; registered with OpenCode: (\w+)/, 600_000);
  const client = connect(server);
  const stream = client.events();
  run.stream = stream;
  await stream.waitFor((event) => event.type === "server.connected");
  const session = (await client.createSession({ agent: "build" })).data;
  run.session = session;
  await client.prompt(session.id, prompt);
  run.ended = await client.waitIdle(session.id, stream);
  await stream.close();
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

test("an unpublished build installs through the local registry and loads as the thunderkit plugin", () => {
  const line = run.server.log().match(/msg="loading plugin" id=(\S+) entrypoint=(\S+)/);
  assert.ok(line, "the server logs a plugin load");
  assert.equal(line[1], `thunderkit@${manifest.version}`);
  assert.match(line[2], /\/node_modules\/thunderkit\/opencode\/server\.js$/);
  const tarball = `/thunderkit/-/thunderkit-${manifest.version}.tgz`;
  assert.ok(run.registry.requests.includes(`GET ${tarball}`), "the package came from the local registry");
});

test("the server log shows oh-my-openagent's version and hook kinds, and nothing is registered", () => {
  const [, version, count, kinds, , registered] = run.loaded;
  assert.equal(version, pin);
  const reported = kinds.split(", ");
  assert.equal(reported.length, Number(count));
  assert.deepEqual([...reported].sort(), Object.keys(mapping.surfaces.hooks).sort());
  assert.equal(registered, "none");
});

test("oh-my-openagent sees OpenCode 1.19.6 through the version stub", () => {
  const omoLog = readFileSync(join(run.sandbox.tmp, "oh-my-opencode.log"), "utf8");
  assert.match(omoLog, /directory-agents-injector auto-disabled due to native OpenCode support \{"currentVersion":"1\.19\.6"/);
});

test("a build prompt sends exactly its chat request and its title request, and the session goes idle", () => {
  assert.equal(run.provider.chats().length, 1);
  assert.equal(run.provider.titles().length, 1);
  const messages = run.provider.chats()[0].body.messages;
  assert.ok(JSON.stringify(messages.at(-1)).includes(prompt), "the chat request carries the prompt");
  assert.equal(run.ended.type, "session.execution.succeeded");
  const types = run.stream.recorded.filter((event) => event.data?.sessionID === run.session.id).map((event) => event.type);
  for (const type of ["session.created", "session.execution.started", "session.text.delta", "session.execution.succeeded"]) assert.ok(types.includes(type), type);
  if (process.env.THUNDERKIT_E2E_RECORD !== undefined) {
    const fixture = join(repo, "tests/e2e/fixtures/b0-build-prompt.events.json");
    mkdirSync(dirname(fixture), { recursive: true });
    writeFileSync(fixture, `${JSON.stringify(run.stream.recorded, null, 2).replaceAll(run.sandbox.root, "<sandbox>")}\n`);
  }
});

test("oh-my-openagent's auto-update checker stays off under the bridge", () => {
  const entry = run.server.log().match(/msg="loading plugin" id=\S+ entrypoint=file:\/\/(\S+)/)[1];
  const home = join(run.sandbox.root, "update-check");
  const dirs = Object.fromEntries(["home", "config", "data", "cache", "state", "tmp"].map((name) => [name, join(home, name)]));
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  // The installed bridge loads OMO with a recording client, then OMO sees a new top-level session; its update
  // checker would query providers and show toasts five seconds later.
  const driver = `
    const bridge = process.env.BRIDGE;
    const { loadOmo } = await import(bridge + "/load-omo.js");
    const { v1Input } = await import(bridge + "/v1-input.js");
    const calls = [];
    const client = (path = []) => new Proxy(async () => { calls.push(path.join(".")); return { data: ["agents", "list", "messages", "skills"].includes(path.at(-1)) ? [] : {} }; },
      { get: (_t, key) => (typeof key === "symbol" ? undefined : client([...path, key])) });
    const omo = await loadOmo({ ...v1Input({ location: { directory: process.env.WORK } }, () => {}), client: client() }, () => {});
    const before = calls.length;
    await omo.hooks.event({ event: { type: "session.created", properties: { info: { id: "ses_update_check", title: "update check" } } } });
    await new Promise((resolve) => setTimeout(resolve, 7000));
    console.log(JSON.stringify({ after: calls.slice(before) }));
    process.exit(0);`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", driver], {
    cwd: run.sandbox.work, encoding: "utf8", timeout: 120_000,
    env: { ...sandboxEnv({ ...run.sandbox, ...dirs }, "unused"), BRIDGE: join(dirname(entry), "bridge"), WORK: run.sandbox.work },
  });
  assert.equal(result.status, 0, result.stderr);
  const { after: calls } = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}");
  assert.deepEqual(calls.filter((/** @type {string} */ call) => call === "provider.list" || call === "tui.showToast"), []);
  assert.equal(existsSync(join(dirs.cache, "oh-my-opencode", "connected-providers.json")), false);
});
