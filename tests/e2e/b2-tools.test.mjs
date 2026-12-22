// @ts-check
// oh-my-openagent's tools are callable in OpenCode 2. With only Thunderkit installed, the model is offered
// oh-my-openagent's `glob` as a direct tool with its own definition; a call returns oh-my-openagent's output, a call
// with invalid arguments returns a tool error and the session goes on; OpenCode's tool list (read through
// Thunderkit's status tool) holds oh-my-openagent's definitions of grep, glob, skill and task in place of
// OpenCode's own; oh-my-openagent's `skill` tool answers for its own browser skill under the permission rule
// OpenCode keeps for that name, and refuses a skill its configuration disables, which OpenCode no longer lists.
//
// The reference for oh-my-openagent's definitions is its own runtime, loaded through the installed bridge's loader
// in the server's Bun runtime (the OpenCode binary runs scripts with BUN_BE_BUN=1), with each tool's input as zod
// describes the object its arguments form.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, opencodeBinary, sandboxEnv, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b2-tools.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "47010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const REGISTERED = /\[thunderkit\] registered (\d+) oh-my-openagent tools \(replacing ([^)]*)\): (.*)/;
const COMPARED = ["grep", "glob", "skill", "task"];

/** Loads oh-my-openagent through the installed bridge's loader and writes each tool's description and input. */
const DRIVER = `
const { createRequire } = await import("node:module");
const { loadOmo } = await import(process.env.BRIDGE + "/load-omo.js");
const { v1Input } = await import(process.env.BRIDGE + "/v1-input.js");
const omo = await loadOmo(v1Input({ location: { directory: process.env.WORK } }, () => {}), () => {});
const runtime = createRequire(createRequire(process.env.BRIDGE + "/load-omo.js").resolve("oh-my-openagent/package.json")).resolve("oh-my-opencode/package.json");
const { z } = await import(createRequire(runtime).resolve("zod"));
const tools = {};
for (const [name, tool] of Object.entries(omo.hooks.tool)) {
  const { $schema, ...input } = z.toJSONSchema(z.object(tool.args), { io: "input" });
  tools[name] = { description: tool.description, input };
}
await Bun.write(process.env.OUT, JSON.stringify(tools));
await omo.dispose();
process.exit(0);
`;

/** @type {any} */ let run = {};

/** The first heading of a SKILL.md body. @param {string} text */
const heading = (text) => text.slice(text.indexOf("\n---\n", 3) + 5).match(/^#{1,6} .+$/m)?.[0];

/** A value with every object's keys in order. @param {any} value @returns {any} */
const sorted = (value) => (Array.isArray(value) ? value.map(sorted) : value !== null && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])])) : value);

/** The SHA-256 of a description, or of an input as JSON with ordered keys. @param {unknown} value */
const digest = (value) => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(sorted(value))).digest("hex");

/** Whether a permission pattern (`*` and `?` wildcards) matches a value. @param {string} pattern @param {string} value */
const matches = (pattern, value) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "s").test(value);

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b2-tools-"));
  run.provider = await startScriptedProvider({ port: base, replies: scenario.replies });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url, omo: scenario.omo });
  for (const [path, text] of Object.entries(scenario.files)) {
    mkdirSync(dirname(join(run.sandbox.work, path)), { recursive: true });
    writeFileSync(join(run.sandbox.work, path), text);
  }
  run.server = await startServer(run.sandbox, { port: base + 2 });
  await waitForLog(run.server.log, LOADED, 600_000);
  run.registered = await waitForLog(run.server.log, REGISTERED, 30_000);
  const entry = run.server.log().match(/msg="loading plugin" id=\S+ entrypoint=file:\/\/(\S+)/)[1];
  const runtime = createRequire(createRequire(entry).resolve("oh-my-openagent/package.json")).resolve("oh-my-opencode/package.json");
  run.skillsDir = join(dirname(runtime), "packages", "shared-skills", "skills");
  const dirs = Object.fromEntries(["data", "cache", "state", "tmp"].map((name) => [name, join(run.scratch, `driver-${name}`)]));
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const driver = join(run.scratch, "omo-tools.mjs");
  writeFileSync(driver, DRIVER);
  const out = join(run.scratch, "omo-tools.json");
  const reference = spawnSync(opencodeBinary(), [driver], {
    cwd: run.sandbox.work, encoding: "utf8", timeout: 120_000,
    env: { ...sandboxEnv({ ...run.sandbox, ...dirs }, "unused"), BUN_BE_BUN: "1", BRIDGE: join(dirname(entry), "bridge"), WORK: run.sandbox.work, OUT: out },
  });
  assert.equal(reference.status, 0, reference.stderr);
  run.omo = JSON.parse(readFileSync(out, "utf8"));
  const client = connect(run.server);
  const stream = client.events();
  run.stream = stream;
  await stream.waitFor((event) => event.type === "server.connected");
  const session = (await client.createSession({ agent: scenario.agent })).data;
  await client.prompt(session.id, scenario.prompt);
  run.ended = await client.waitIdle(session.id, stream);
  await stream.close();
  // OpenCode registers some skills and rules of its own seconds after it starts: both are read after the session.
  run.skills = new Map((await client.request("GET", "/api/skill")).data.map((/** @type {any} */ skill) => [skill.id, skill]));
  const listing = spawnSync(opencodeBinary(), ["debug", "agents", "--server", run.server.url], { cwd: run.sandbox.work, encoding: "utf8", timeout: 120_000, env: sandboxEnv(run.sandbox, run.server.password) });
  assert.equal(listing.status, 0, listing.stderr);
  run.agents = new Map(JSON.parse(listing.stdout.slice(listing.stdout.indexOf("["))).map((/** @type {any} */ agent) => [agent.id, agent]));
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

/** The scripted call the n-th reply makes and the tool message answering it, from the last chat request. @param {number} index */
function answer(index) {
  const chats = run.provider.chats();
  const messages = chats.at(-1).body.messages;
  const call = messages.flatMap((/** @type {any} */ message) => message.tool_calls ?? []).find((/** @type {any} */ c) => c.id === `call_${index + 1}`);
  assert.ok(call, `the scripted call ${index + 1} is in the history`);
  assert.equal(call.function.name, scenario.replies[index].tool);
  const result = messages.find((/** @type {any} */ message) => message.role === "tool" && message.tool_call_id === call.id);
  assert.ok(result, `call ${index + 1} is answered`);
  assert.equal(typeof result.content, "string");
  return /** @type {string} */ (result.content);
}

/** The definition a request offers for a tool. @param {any} body @param {string} name */
const offered = (body, name) => body.tools.find((/** @type {any} */ tool) => tool.function?.name === name)?.function;

test("the model is offered oh-my-openagent's glob as a direct tool with its own definition", (t) => {
  const chats = run.provider.chats();
  assert.equal(chats.length, scenario.replies.length);
  const glob = offered(chats[0].body, "glob");
  assert.ok(glob, `glob is offered: ${chats[0].body.tools.map((/** @type {any} */ tool) => tool.function?.name).join(", ")}`);
  assert.equal(glob.description, run.omo.glob.description);
  t.diagnostic(`offered glob parameters: ${JSON.stringify(glob.parameters)}`);
  assert.deepEqual(glob.parameters.properties, run.omo.glob.input.properties);
  assert.deepEqual(glob.parameters.required, run.omo.glob.input.required);
  const [, count, replaced, names] = run.registered;
  assert.equal(Number(count), Object.keys(run.omo).length, "every oh-my-openagent tool is registered");
  assert.deepEqual(names.split(", ").sort(), Object.keys(run.omo).sort());
  t.diagnostic(`tools the bridge replaced: ${replaced}`);
  for (const name of ["glob", "grep", "skill"]) assert.ok(replaced.split(", ").includes(name), `${name} replaces OpenCode's own`);
});

test("a glob call returns oh-my-openagent's output and an invalid call returns a tool error", (t) => {
  const found = answer(0);
  const md = Object.keys(scenario.files).filter((path) => path.endsWith(".md"));
  const lines = found.split("\n");
  assert.equal(lines[0], `Found ${md.length} file(s)`, found);
  for (const path of md) assert.ok(lines.some((line) => line.endsWith(path)), `${path} is listed:\n${found}`);
  const invalid = answer(1);
  t.diagnostic(`invalid glob call result: ${invalid.slice(0, 400)}`);
  assert.match(invalid, /error/i);
  assert.match(invalid, /pattern/);
  assert.equal(run.ended.type, "session.execution.succeeded");
});

test("OpenCode's tool list, read through the status tool, holds oh-my-openagent's grep, glob, skill and task", (t) => {
  const text = answer(2);
  const status = JSON.parse(text);
  assert.ok(status.omo, `the status tool reports the bridge:\n${text.slice(0, 2000)}`);
  assert.equal(status.omo.version, manifest.dependencies["oh-my-openagent"]);
  assert.deepEqual([...status.omo.tools].sort(), Object.keys(run.omo).sort());
  /** @type {Map<string, any>} */
  const listed = new Map(status.tools.map((/** @type {any} */ tool) => [tool.id, tool]));
  for (const name of COMPARED) {
    const tool = listed.get(name);
    assert.ok(tool, `${name} is listed`);
    assert.equal(tool.inputSha256, digest(run.omo[name].input), `${name} takes oh-my-openagent's arguments`);
    assert.deepEqual(tool.options, { codemode: false }, `${name} is a direct tool`);
    // The skill tool's description lists the skills it serves, which oh-my-openagent reads from the host.
    if (name === "skill") assert.equal(tool.summary, run.omo.skill.description.split("\n")[0]);
    else assert.equal(tool.descriptionSha256, digest(run.omo[name].description), `${name} has oh-my-openagent's description`);
  }
  t.diagnostic(`listed tools: ${[...listed.keys()].join(", ")}`);
  assert.ok(!listed.has("subagent"), "OpenCode's subagent is gone: oh-my-openagent's task replaces it, as it replaced 1.x's task");
});

test("oh-my-openagent's skill tool answers for its own browser skill under OpenCode's rule for that name, and refuses a skill its configuration disables", (t) => {
  const browser = answer(3);
  const rule = run.agents.get(scenario.agent).permissions.findLast((/** @type {any} */ rule) => matches(rule.action, "skill") && matches(rule.resource, "browser"));
  t.diagnostic(`${scenario.agent}'s last skill rule for browser: ${JSON.stringify(rule)}; browser OpenCode lists: ${run.skills.get("browser")?.path ?? "none"}`);
  const native = run.skills.get("browser");
  if (native !== undefined && native.path.startsWith("skill://")) assert.ok(!browser.includes(native.content.trim().slice(0, 200)), "the result is not OpenCode's in-app browser skill");
  if (rule?.effect === "deny") {
    assert.match(browser, /"type":"permission\.rejected"/, browser);
    assert.match(browser, /Permission denied: skill/);
  } else {
    const own = readFileSync(join(run.skillsDir, "browser", "SKILL.md"), "utf8");
    assert.ok(browser.includes(heading(own) ?? "(no heading)"), `the browser result carries oh-my-openagent's browser skill:\n${browser.slice(0, 600)}`);
    assert.ok(browser.includes(join(run.skillsDir, "browser")), "the browser result names its directory in the installed package");
  }
  const disabled = scenario.omo.disabled_skills[0];
  const refused = answer(4);
  t.diagnostic(`${disabled} result: ${refused.slice(0, 300)}`);
  assert.match(refused, /"error"/);
  assert.ok(!refused.includes(heading(readFileSync(join(run.skillsDir, disabled, "SKILL.md"), "utf8")) ?? "(no heading)"));
  assert.equal(run.skills.has(disabled), false, `OpenCode does not list ${disabled}`);
  assert.ok(run.skills.has("ulw-plan"), "OpenCode lists the skills oh-my-openagent serves");
  assert.match(run.server.log(), new RegExp(`oh-my-openagent skills its configuration disables, not registered: ${disabled}\\n`));
});
