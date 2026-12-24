// @ts-check
// A release of oh-my-openagent with a hook kind the bridge's mapping does not name (a stand-in served by the local
// registry in place of the pinned release): the server log names the kind when the release loads, and Thunderkit's
// status tool reports it as unmapped, with a warning, instead of dropping it silently.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { UNKNOWN_HOOK, packFakeOmo } from "./harness/fake-omo.mjs";
import { createSandbox, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const mapping = JSON.parse(readFileSync(join(repo, "opencode/bridge/mapping.json"), "utf8"));
const pin = manifest.dependencies["oh-my-openagent"];
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const LOADED = /\[thunderkit\] oh-my-openagent (\S+) loaded: (\d+) hook kinds \[([^\]]*)\]; (\d+) tools/;
const UNMAPPED = /\[thunderkit\] oh-my-openagent (\S+) has surfaces the bridge's mapping does not name, which the bridge does not carry \(thunderkit_status lists them\): (.*)$/m;
const REPLIES = [{ tool: "thunderkit_status", input: {} }, { text: "Reported Thunderkit's status." }];

/** @type {any} */ let run = {};

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b12-fake-omo-"));
  run.provider = await startScriptedProvider({ port: base, replies: REPLIES });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  const fake = packFakeOmo(run.scratch, { version: pin, gitHead: mapping.gitHead });
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }, fake] });
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url });
  run.server = await startServer(run.sandbox, { port: base + 2 });
  run.loaded = await waitForLog(run.server.log, LOADED, 600_000);
  const client = connect(run.server);
  const stream = client.events();
  run.stream = stream;
  await stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  const session = (await client.createSession({ agent: "build" })).data;
  await client.prompt(session.id, "Report Thunderkit's status.");
  run.ended = await client.waitIdle(session.id, stream);
  await stream.close();
  const messages = run.provider.chats().at(-1).body.messages;
  run.status = JSON.parse(messages.find((/** @type {any} */ message) => message.role === "tool" && message.tool_call_id === "call_1").content);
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

test("the stand-in release is the one OpenCode installed and the bridge loaded, with its extra hook kind", () => {
  assert.ok(run.registry.requests.includes(`GET /oh-my-openagent/-/oh-my-openagent-${pin}.tgz`), "the registry served the stand-in");
  const [, version, , kinds] = run.loaded;
  assert.equal(version, pin);
  assert.ok(kinds.split(", ").includes(UNKNOWN_HOOK), kinds);
  assert.equal(run.ended.type, "session.execution.succeeded");
});

test("the server log names the hook kind the bridge's mapping does not name", () => {
  const line = run.server.log().match(UNMAPPED);
  assert.ok(line, "the server log reports the unmapped surface");
  assert.equal(line[1], pin);
  assert.equal(line[2], `hooks.${UNKNOWN_HOOK}`);
});

test("the status tool reports the hook kind as unmapped, with a warning", () => {
  assert.deepEqual(run.status.surfaces.unmapped, [`hooks.${UNKNOWN_HOOK}`]);
  assert.equal(run.status.surfaces.counts.unmapped, 1);
  assert.ok(run.status.omo.hookKinds.includes(UNKNOWN_HOOK));
  assert.ok(run.status.warnings.includes(`1 oh-my-openagent surfaces are unmapped, so the bridge does not carry them: hooks.${UNKNOWN_HOOK}`), run.status.warnings.join("\n"));
});
