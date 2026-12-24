// @ts-check
// oh-my-openagent's skills load in OpenCode 2. With only Thunderkit installed, OpenCode lists every skill the
// installed oh-my-openagent ships and every skill its `config` hook publishes through `skills.urls` (where OpenCode
// registers a skill of its own under the same id after the plugin, OpenCode's keeps the id); when the scripted
// model calls the `skill` tool for ulw-plan (shipped) and security-review (published), each follow-up request
// carries that skill's text.
//
// The reference for what oh-my-openagent publishes is its own `config` hook, run against the installed package in
// the server's Bun runtime (the OpenCode binary runs scripts with BUN_BE_BUN=1), and the skill sources it names;
// the reference for OpenCode's own skills is a server with no plugins, read after the session ends.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b1b-skills.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const REGISTERED = /\[thunderkit\] registered (\d+) oh-my-openagent skills/;

/** Runs oh-my-openagent's `config` hook through the installed bridge's loader and writes the skill sources it
 * publishes, with the SKILL.md of every skill each source serves. */
const DRIVER = `
const { loadOmo } = await import(process.env.BRIDGE + "/load-omo.js");
const { v1Input } = await import(process.env.BRIDGE + "/v1-input.js");
const omo = await loadOmo(v1Input({ location: { directory: process.env.WORK } }, () => {}), () => {});
const config = { agent: {}, command: {}, mcp: {}, provider: {} };
await omo.hooks.config(config);
const urls = config.skills?.urls ?? [];
const served = [];
for (const url of urls) {
  const index = await (await fetch(new URL("index.json", url))).json();
  for (const skill of index.skills) served.push({ name: skill.name, markdown: await (await fetch(new URL(skill.name + "/SKILL.md", url))).text() });
}
await Bun.write(process.env.OUT, JSON.stringify({ urls, served }));
await omo.dispose();
process.exit(0);
`;

/** What a SKILL.md states: its name, its quoted description, its body and the body's first heading. @param {string} text */
function readSkill(text) {
  const end = text.indexOf("\n---\n", 3);
  const front = text.slice(0, end);
  const body = text.slice(end + 5);
  const description = front.match(/^description: (".*")$/m)?.[1];
  return { name: front.match(/^name: (.+)$/m)?.[1], description: description && JSON.parse(description), body, heading: body.match(/^#{1,6} .+$/m)?.[0] };
}

/** @type {any} */ let run = {};

/** @param {any} server */
async function listSkills(server) {
  return new Map((await connect(server).request("GET", "/api/skill")).data.map((/** @type {any} */ skill) => [skill.id, skill]));
}

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b1b-skills-"));
  run.provider = await startScriptedProvider({ port: base, replies: scenario.replies });
  // OpenCode's own skills come from a server with no plugins; some register seconds after it starts, so it is
  // read once the session below has ended.
  run.control = createSandbox({ plugins: [], providerUrl: run.provider.url });
  run.controlServer = await startServer(run.control, { port: base + 3 });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url });
  run.server = await startServer(run.sandbox, { port: base + 2 });
  // The bridge registers oh-my-openagent's skills right after its load line, which ends the package install.
  await waitForLog(run.server.log, LOADED, 600_000);
  run.registered = await waitForLog(run.server.log, REGISTERED, 30_000);
  // The installed packages: Thunderkit's server entry, and the oh-my-opencode runtime its oh-my-openagent depends on.
  const entry = run.server.log().match(/msg="loading plugin" id=\S+ entrypoint=file:\/\/(\S+)/)[1];
  const runtime = createRequire(createRequire(entry).resolve("oh-my-openagent/package.json")).resolve("oh-my-opencode/package.json");
  run.skillsDir = join(dirname(runtime), "packages", "shared-skills", "skills");
  run.shipped = new Map(readdirSync(run.skillsDir)
    .filter((id) => existsSync(join(run.skillsDir, id, "SKILL.md")))
    .map((id) => [id, { path: join(run.skillsDir, id, "SKILL.md"), ...readSkill(readFileSync(join(run.skillsDir, id, "SKILL.md"), "utf8")) }]));
  const dirs = Object.fromEntries(["data", "cache", "state", "tmp"].map((name) => [name, join(run.scratch, `driver-${name}`)]));
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const driver = join(run.scratch, "omo-skills.mjs");
  writeFileSync(driver, DRIVER);
  const out = join(run.scratch, "omo-skill-sources.json");
  const reference = spawnSync(opencodeBinary(), [driver], {
    cwd: run.sandbox.work, encoding: "utf8", timeout: 120_000,
    env: { ...sandboxEnv({ ...run.sandbox, ...dirs }, "unused"), BUN_BE_BUN: "1", BRIDGE: join(dirname(entry), "bridge"), WORK: run.sandbox.work, OUT: out },
  });
  assert.equal(reference.status, 0, reference.stderr);
  const { urls, served } = JSON.parse(readFileSync(out, "utf8"));
  run.urls = urls;
  run.published = new Map(served.map((/** @type {any} */ skill) => [skill.name, { path: `skill://${skill.name}/SKILL.md`, ...readSkill(skill.markdown) }]));
  run.skills = await listSkills(run.server);
  const client = connect(run.server);
  const stream = client.events();
  run.stream = stream;
  await stream.waitFor((event) => event.type === "server.connected");
  const session = (await client.createSession({ agent: scenario.agent })).data;
  await client.prompt(session.id, scenario.prompt);
  run.ended = await client.waitIdle(session.id, stream);
  await stream.close();
  run.native = await listSkills(run.controlServer);
});

after(async () => {
  await run.stream?.close();
  await run.controlServer?.stop();
  await run.server?.stop();
  await run.provider?.close();
  await run.registry?.close();
  if (process.env.THUNDERKIT_E2E_KEEP === undefined) {
    for (const path of [run.control?.root, run.sandbox?.root, run.scratch]) if (path) rmSync(path, { recursive: true, force: true });
  }
});

/** The fields OpenCode lists for a skill. @param {any} skill */
const fields = (skill) => ({ name: skill.name, description: skill.description, path: skill.path, content: skill.content });

/**
 * Each expected skill is listed as oh-my-openagent's; where OpenCode registers a skill of its own under the same id,
 * the listed one is that skill, unchanged. Returns the ids OpenCode's own skills keep.
 * @param {Map<string, any>} expected
 */
function assertListed(expected) {
  /** @type {string[]} */
  const kept = [];
  for (const [id, skill] of expected) {
    const listed = run.skills.get(id);
    assert.ok(listed, `${id} is listed`);
    const omo = { name: skill.name ?? id, description: skill.description, path: skill.path, content: skill.body };
    if (run.native.has(id) && listed.path !== omo.path) {
      assert.deepEqual(fields(listed), fields(run.native.get(id)), `${id} is OpenCode's own skill`);
      kept.push(id);
    } else assert.deepEqual(fields(listed), omo, `${id} is oh-my-openagent's`);
  }
  return kept;
}

test("OpenCode lists every skill the installed oh-my-openagent ships, read from its package", (t) => {
  assert.ok(run.shipped.has("ulw-plan"), `oh-my-openagent ships ulw-plan in ${run.skillsDir}`);
  t.diagnostic(`ids OpenCode's own skills keep: ${assertListed(run.shipped).join(", ") || "none"}`);
});

test("OpenCode lists every skill oh-my-openagent's config hook publishes through skills.urls", (t) => {
  assert.ok(run.urls.length > 0, "oh-my-openagent publishes a skill source");
  assert.ok(run.published.size > 0, `its sources serve skills: ${run.urls.join(", ")}`);
  t.diagnostic(`ids OpenCode's own skills keep: ${assertListed(run.published).join(", ") || "none"}`);
  assert.equal(Number(run.registered[1]), new Set([...run.shipped.keys(), ...run.published.keys()]).size, "the server log counts every registered skill");
  const pending = run.server.log().match(/oh-my-openagent configuration not bridged: (.*)/)?.[1].split(", ") ?? [];
  assert.ok(!pending.includes("skills"), `skills is bridged: ${pending.join(", ")}`);
});

test("the scripted model's skill calls bring each skill's first heading into the follow-up request", (t) => {
  const chats = run.provider.chats();
  assert.equal(chats.length, scenario.replies.length);
  assert.ok(chats[0].body.tools.some((/** @type {any} */ tool) => tool.function?.name === "skill"), "the model is offered the skill tool");
  scenario.replies.forEach((/** @type {any} */ reply, /** @type {number} */ index) => {
    if (reply.tool !== "skill") return;
    const id = reply.input.id ?? reply.input.name;
    const skill = run.shipped.get(id) ?? run.published.get(id);
    assert.ok(skill?.heading, `${id} is an oh-my-openagent skill with a heading`);
    const messages = chats[index + 1].body.messages;
    const call = messages.flatMap((/** @type {any} */ message) => message.tool_calls ?? []).find((/** @type {any} */ c) => c.id === `call_${index + 1}`);
    assert.ok(call, `the follow-up request carries the scripted ${id} call`);
    assert.deepEqual(JSON.parse(call.function.arguments), reply.input);
    const result = messages.find((/** @type {any} */ message) => message.role === "tool" && message.tool_call_id === call.id);
    assert.ok(result, `the follow-up request answers the ${id} call`);
    assert.equal(typeof result.content, "string");
    assert.ok(result.content.includes(skill.heading), `the ${id} result carries "${skill.heading}":\n${result.content.slice(0, 2000)}`);
    assert.equal(run.skills.get(id)?.path, skill.path, `OpenCode lists oh-my-openagent's ${id}`);
    if (run.shipped.has(id)) assert.ok(result.content.includes(dirname(skill.path)), `the ${id} result names its directory in the installed package`);
    t.diagnostic(`${id} result: ${result.content.split("\n").filter((line) => line.includes(id) || line === skill.heading).slice(0, 4).map((line) => line.slice(0, 160)).join(" | ")}`);
  });
  assert.equal(run.ended.type, "session.execution.succeeded");
});
