// @ts-check
// Thunderkit's skills load from the installed plugin: OpenCode 2 lists every skill the package ships, and when the
// scripted model calls the `skill` tool for tk-plan, the follow-up request carries that skill's text. The first request
// carries oh-my-openagent's `skill` description as oh-my-openagent built it when it loaded, as on OpenCode 1.19.6: it
// leaves out the project's skills only the oracle agent may load, and the project's other skills, which OpenCode lists
// itself (OpenCode 2 lists them only after setup). The call rebuilds that description, which then also leaves out the
// other skills OpenCode lists itself; the follow-up request carries the rebuilt description, not the copy OpenCode took
// at setup.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/k1-skill-tk-plan.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
/** Project skills only the oracle agent may load, one in each project folder OpenCode and oh-my-openagent read. */
const ORACLE_SKILLS = [[".agents", "oracle-notes"], [".claude", "oracle-review"]];
/** Project skills any agent may load, one in each of those folders. */
const OPEN_SKILLS = [[".agents", "heron-notes"], [".claude", "heron-guide"]];

/** What each shipped SKILL.md states: its directory, its quoted description and the first heading of its body. */
const shipped = readdirSync(join(repo, "skills"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name.startsWith("tk-"))
  .map((entry) => {
    const text = readFileSync(join(repo, "skills", entry.name, "SKILL.md"), "utf8");
    const description = text.match(/^description: (".*")$/m)?.[1];
    const body = text.slice(text.indexOf("\n---\n", 3) + 5);
    return { id: entry.name, description: description && JSON.parse(description), heading: body.match(/^#{1,6} .+$/m)?.[0] };
  });

/** @type {any} */ let run = {};

before(async () => {
  const scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "skills-e2e-"));
  run.scratch = scratch;
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", scratch], { cwd: repo, encoding: "utf8" }));
  const provider = await startScriptedProvider({ port: base, replies: scenario.replies });
  run.provider = provider;
  const registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(scratch, packed[0].filename) }] });
  run.registry = registry;
  const sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: provider.url, registry: registry.url });
  run.sandbox = sandbox;
  for (const [folder, name] of ORACLE_SKILLS) {
    mkdirSync(join(sandbox.work, folder, "skills", name), { recursive: true });
    writeFileSync(join(sandbox.work, folder, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: A project skill only the oracle agent may load.\nagent: oracle\n---\n\n# ${name}\n`);
  }
  for (const [folder, name] of OPEN_SKILLS) {
    mkdirSync(join(sandbox.work, folder, "skills", name), { recursive: true });
    writeFileSync(join(sandbox.work, folder, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: A project skill any agent may load.\n---\n\n# ${name}\n`);
  }
  const server = await startServer(sandbox, { port: base + 2 });
  run.server = server;
  // The plugin registers its skills before it loads oh-my-openagent, whose load line ends its setup.
  await waitForLog(server.log, /\[thunderkit\] oh-my-openagent \S+ loaded/, 600_000);
  run.registered = server.log().match(/\[thunderkit\] registered (\d+) Thunderkit skills/);
  const client = connect(server);
  run.skills = await client.request("GET", "/api/skill");
  const stream = client.events();
  run.stream = stream;
  await stream.waitFor((event) => event.type === "server.connected");
  const session = (await client.createSession({ agent: scenario.agent })).data;
  run.session = session;
  await client.prompt(session.id, scenario.prompt);
  run.ended = await client.waitIdle(session.id, stream);
  // OpenCode lists the project's skills once it has read the project's folders.
  run.projectSkills = (await client.request("GET", "/api/skill")).data.map((/** @type {any} */ skill) => skill.id);
  await stream.close();
});

after(async () => {
  if (process.env.THUNDERKIT_E2E_KEEP !== undefined && run.provider !== undefined) writeFileSync(join(run.scratch, "requests.json"), JSON.stringify(run.provider.requests, null, 1));
  await run.stream?.close();
  await run.server?.stop();
  await run.provider?.close();
  await run.registry?.close();
  if (process.env.THUNDERKIT_E2E_KEEP === undefined) {
    for (const path of [run.sandbox?.root, run.scratch]) if (path) rmSync(path, { recursive: true, force: true });
  }
});

test("OpenCode lists every skill the package ships, read from the installed package", () => {
  assert.ok(shipped.length > 0, "the package ships tk-* skills");
  assert.ok(run.registered, "the server log reports the skill registration");
  assert.equal(Number(run.registered[1]), shipped.length);
  /** @type {Map<string, any>} */
  const listed = new Map(run.skills.data.map((/** @type {any} */ skill) => [skill.id, skill]));
  for (const { id, description } of shipped) {
    const skill = listed.get(id);
    assert.ok(skill, `${id} is listed`);
    assert.equal(skill.name, id);
    assert.equal(skill.description, description);
    assert.match(skill.path, new RegExp(`/node_modules/thunderkit/skills/${id}/SKILL\\.md$`));
  }
});

/** The description of the `skill` tool a recorded chat request offers. @param {any} chat */
const skillDescription = (chat) => chat.body.tools.find((/** @type {any} */ tool) => tool.function?.name === "skill")?.function.description;
/** The skills and commands oh-my-openagent's skill description lists. @param {string} text */
const listed = (text) => [...text.matchAll(/<name>\/([^<]+)<\/name>/g)].map((match) => match[1]);

test("the first request's skill description is oh-my-openagent's own, as on OpenCode 1.19.6: no skill only the oracle agent may load", (t) => {
  const [first] = run.provider.chats().map(skillDescription);
  t.diagnostic(`the first request's skill description (${first.length} characters) lists: ${listed(first).join(", ")}`);
  for (const [, name] of ORACLE_SKILLS) {
    assert.ok(run.projectSkills.includes(name), `OpenCode lists the project skill ${name}`);
    assert.ok(!listed(first).includes(name), `the first request's skill description leaves out ${name}, which only the oracle agent may load`);
  }
  assert.ok(listed(first).includes("ulw-plan"), "it lists oh-my-openagent's skills");
});

test("the first request's skill description leaves out the project's skills OpenCode lists itself, as on OpenCode 1.19.6, which listed them when oh-my-openagent loaded", () => {
  const [first] = run.provider.chats().map(skillDescription);
  for (const [, name] of OPEN_SKILLS) {
    assert.ok(run.projectSkills.includes(name), `OpenCode lists the project skill ${name}`);
    assert.ok(!listed(first).includes(name), `the first request's skill description leaves out ${name}`);
  }
  for (const { id } of shipped) assert.ok(!listed(first).includes(id), `and Thunderkit's ${id}`);
});

test("after the skill call rebuilds oh-my-openagent's skill description, the follow-up request carries the rebuilt one, not the copy OpenCode took at setup", (t) => {
  const [first, followUp] = run.provider.chats().map(skillDescription);
  t.diagnostic(`skill descriptions: first request ${first.length} characters, follow-up ${followUp.length}; the follow-up lists: ${listed(followUp).join(", ")}`);
  // The call's rebuild leaves out the skills OpenCode lists itself, oh-my-openagent's own among them (the bridge
  // registers them with OpenCode), which the description from setup still listed.
  assert.ok(run.projectSkills.includes("ulw-plan"), "OpenCode lists oh-my-openagent's ulw-plan");
  assert.ok(listed(first).includes("ulw-plan"));
  assert.ok(!listed(followUp).includes("ulw-plan"), "the follow-up request carries the rebuilt description");
  for (const [, name] of ORACLE_SKILLS) assert.ok(!listed(followUp).includes(name), `the follow-up request's skill description leaves out ${name}`);
  const rebuilt = run.server.log().split("\n").filter((line) => line.includes("[thunderkit] oh-my-openagent rebuilt the description of skill: OpenCode's tool list rebuilt, so the model reads the current one"));
  assert.ok(rebuilt.length >= 1, "the bridge rebuilt OpenCode's tool list for the new description");
});

test("the scripted model's skill call for tk-plan brings the skill's first heading into the follow-up request", () => {
  const chats = run.provider.chats();
  assert.equal(chats.length, scenario.replies.length);
  assert.ok(chats[0].body.tools.some((/** @type {any} */ tool) => tool.function?.name === "skill"), "the model is offered the skill tool");
  const messages = chats[1].body.messages;
  const call = messages.flatMap((/** @type {any} */ message) => message.tool_calls ?? []).find((/** @type {any} */ c) => c.function.name === "skill");
  assert.ok(call, "the follow-up request carries the scripted skill call");
  assert.deepEqual(JSON.parse(call.function.arguments), scenario.replies[0].input);
  const result = messages.find((/** @type {any} */ message) => message.role === "tool" && message.tool_call_id === call.id);
  assert.ok(result, "the follow-up request answers the skill call");
  const heading = shipped.find((skill) => skill.id === "tk-plan")?.heading;
  assert.ok(heading, "skills/tk-plan/SKILL.md has a heading");
  assert.equal(typeof result.content, "string");
  assert.ok(result.content.includes(heading), `the skill result carries "${heading}":\n${result.content.slice(0, 2000)}`);
  assert.equal(run.ended.type, "session.execution.succeeded");
});
