// @ts-check
// Thunderkit's skills load from the installed plugin: OpenCode 2 lists every skill the package ships, and when the
// scripted model calls OpenCode's own `skill` tool for tk-plan, the follow-up request carries that skill's text.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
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
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "47010");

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
