// @ts-check
// Thunderkit's status tool on OpenCode 2, with oh-my-openagent also listed as a plugin and OpenCode's skill.use policy
// denying one of oh-my-openagent's skills. The status reports the release the bridge runs (its version, and the gitHead
// the registry gave it when it was pinned), no unmapped surface, a warning about the second plugin entry, which
// registers nothing a second time, and each known difference from OpenCode 1.x and each log report under its own key.
// oh-my-openagent's skill tool refuses the skill the policy denies.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const mapping = JSON.parse(readFileSync(join(repo, "opencode/bridge/mapping.json"), "utf8"));
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b12-status.json"), "utf8"));
const pin = manifest.dependencies["oh-my-openagent"];
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const LOADED = /\[thunderkit\] oh-my-openagent (\S+) loaded: (\d+) hook kinds \[([^\]]*)\]; (\d+) tools/;
const OMO_ENTRY = new RegExp(`msg="loading plugin" id=oh-my-openagent@${pin.replaceAll(".", "\\.")} `);

/** @type {any} */ let run = {};

/** @param {() => Promise<boolean>} done @param {number} timeoutMs @param {string} what */
async function until(done, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${what} within ${timeoutMs} ms`);
}

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b12-status-"));
  run.provider = await startScriptedProvider({ port: base, replies: scenario.replies });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  run.sandbox = createSandbox({
    plugins: [`thunderkit@${manifest.version}`, `oh-my-openagent@${pin}`],
    providerUrl: run.provider.url,
    registry: run.registry.url,
    omo: scenario.omo,
    config: { policies: scenario.policies, mcp: { servers: scenario.mcp } },
  });
  // OpenCode 1.x's credential file, left in OpenCode's data directory (synthetic, empty).
  mkdirSync(join(run.sandbox.data, "opencode"), { recursive: true });
  writeFileSync(join(run.sandbox.data, "opencode", "auth.json"), "{}\n");
  run.server = await startServer(run.sandbox, { port: base + 2 });
  run.loaded = await waitForLog(run.server.log, LOADED, 600_000);
  await waitForLog(run.server.log, OMO_ENTRY, 600_000);
  run.client = connect(run.server);
  // OpenCode adds its own browser skill seconds after it starts, after Thunderkit's registrations.
  await until(async () => (await run.client.request("GET", "/api/skill")).data.some((/** @type {any} */ skill) => skill.id === "browser" && skill.path.startsWith("skill://")), 60_000, "OpenCode never listed its own browser skill");
  const stream = run.client.events();
  run.stream = stream;
  await stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  const session = (await run.client.createSession({ agent: scenario.agent })).data;
  await run.client.prompt(session.id, scenario.prompt);
  run.ended = await run.client.waitIdle(session.id, stream);
  await stream.close();
  run.agents = /** @type {any[]} */ ((await run.client.request("GET", "/api/agent")).data);
  run.commands = /** @type {any[]} */ ((await run.client.request("GET", "/api/command")).data);
  run.skills = /** @type {any[]} */ ((await run.client.request("GET", "/api/skill")).data);
  run.mcp = /** @type {any[]} */ ((await run.client.request("GET", "/api/mcp")).data);
  run.gitHead = execFileSync("npm", ["view", `oh-my-openagent@${pin}`, "gitHead"], { encoding: "utf8" }).trim();
  const entry = run.server.log().match(/msg="loading plugin" id=thunderkit@\S+ entrypoint=file:\/\/(\S+)/)[1];
  run.omoPackage = createRequire(entry).resolve("oh-my-openagent/package.json");
  const runtime = createRequire(run.omoPackage).resolve("oh-my-opencode/package.json");
  run.skillsDir = join(dirname(runtime), "packages", "shared-skills", "skills");
  run.status = JSON.parse(answer(0));
  run.tools = JSON.parse(answer(1));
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

/** The tool message answering the n-th scripted call, from the last chat request. @param {number} index */
function answer(index) {
  const messages = run.provider.chats().at(-1).body.messages;
  const call = messages.flatMap((/** @type {any} */ message) => message.tool_calls ?? []).find((/** @type {any} */ c) => c.id === `call_${index + 1}`);
  assert.ok(call, `the scripted call ${index + 1} is in the history`);
  assert.equal(call.function.name, scenario.replies[index].tool);
  const result = messages.find((/** @type {any} */ message) => message.role === "tool" && message.tool_call_id === call.id);
  assert.ok(result, `call ${index + 1} is answered`);
  return /** @type {string} */ (result.content);
}

/** The bridge's lines in the server log, without their prefix. */
const bridgeLines = () => [...run.server.log().matchAll(/\[thunderkit\] (.*)$/gm)].map((match) => match[1]);

/** The names of a bridge registration line's list. @param {RegExp} pattern */
const registered = (pattern) => {
  const line = bridgeLines().find((text) => pattern.test(text));
  assert.ok(line, `the server log has ${pattern}`);
  return /** @type {RegExpExecArray} */ (pattern.exec(line))[1].split(", ");
};

/** Each value that occurs more than once. @param {readonly string[]} values */
const repeated = (values) => values.filter((value, index) => values.indexOf(value) !== index);

test("the status tool answers within what OpenCode returns from one call, after the session ran", () => {
  assert.equal(run.ended.type, "session.execution.succeeded");
  assert.equal(run.provider.chats().length, scenario.replies.length);
  assert.ok(answer(0).length < 25_000, `the bridge section is ${answer(0).length} characters`);
});

test("the status reports the release Thunderkit pins: its version, and the gitHead the registry gave it at pin time", () => {
  const [, version, count, kinds] = run.loaded;
  assert.equal(run.status.omo.version, pin);
  assert.equal(version, pin);
  assert.equal(run.status.omo.mapping, pin);
  assert.match(run.status.omo.gitHead, /^[0-9a-f]{40}$/);
  assert.equal(run.status.omo.gitHead, run.gitHead, "the gitHead is the registry's for the pinned release");
  const installed = JSON.parse(readFileSync(run.omoPackage, "utf8"));
  assert.equal(installed.version, pin);
  assert.equal(installed.gitHead, undefined, "the installed package carries no gitHead of its own");
  assert.deepEqual([...run.status.omo.hookKinds].sort(), kinds.split(", ").sort());
  assert.equal(run.status.omo.hookKinds.length, Number(count));
});

test("the status reports no unmapped surface, and every surface of the mapping under its state", () => {
  const { surfaces } = run.status;
  assert.deepEqual(surfaces.unmapped, []);
  assert.equal(surfaces.counts.unmapped, 0);
  const named = [
    ...Object.keys(mapping.surfaces.hooks).map((name) => `hooks.${name}`),
    ...Object.keys(mapping.surfaces.client).map((name) => `client.${name}`),
    ...Object.keys(mapping.surfaces.events).map((name) => `events.${name}`),
    ...["unscannedClient", "toolOutput", "tmux", "updateChecker"].flatMap((section) => Object.keys(mapping[section]).map((name) => `${section}.${name}`)),
  ].sort();
  const reported = [...surfaces.bridged, ...Object.keys(surfaces.partial), ...Object.keys(surfaces.unavailable), ...Object.keys(surfaces.absent)].sort();
  assert.deepEqual(reported, named);
  assert.ok(!run.status.warnings.some((/** @type {string} */ warning) => /unmapped/.test(warning)), run.status.warnings.join("\n"));
});

test("oh-my-openagent listed as a plugin beside Thunderkit is warned about in the status and, once, in the server log", () => {
  const warning = `oh-my-openagent is also listed as an OpenCode plugin (oh-my-openagent@${pin}); Thunderkit already runs oh-my-openagent ${pin} through its bridge, so remove that entry from OpenCode's plugins`;
  assert.ok(run.status.warnings.includes(warning), run.status.warnings.join("\n"));
  assert.deepEqual(run.status.plugins.omo.map((/** @type {any} */ plugin) => plugin.source), [`oh-my-openagent@${pin}`]);
  assert.equal(bridgeLines().filter((line) => line === warning).length, 1);
});

test("nothing registers twice with oh-my-openagent also listed: OpenCode lists each of its agents, tools, commands, skills and MCP servers once", (t) => {
  assert.match(run.server.log(), OMO_ENTRY, "oh-my-openagent's own entry loaded");
  assert.doesNotMatch(run.server.log(), /"failed to load plugin"/);
  assert.match(readFileSync(join(run.sandbox.tmp, "oh-my-opencode.log"), "utf8"), /\[opencode-v2\] loaded without the V1 runtime/, "its own entry ran its OpenCode 2 setup");
  const agents = run.agents.map((/** @type {any} */ agent) => agent.id);
  const tools = run.tools.tools.map((/** @type {any} */ tool) => tool.id);
  const commands = run.commands.map((/** @type {any} */ command) => command.name);
  const skills = run.skills.map((/** @type {any} */ skill) => skill.id);
  const servers = run.mcp.map((/** @type {any} */ server) => server.name);
  t.diagnostic(`agents ${agents.length}, tools ${tools.length}, commands ${commands.length}, skills ${skills.length}, MCP servers ${servers.join(", ")}`);
  for (const [what, listed] of /** @type {[string, string[]][]} */ ([["agents", agents], ["tools", tools], ["commands", commands], ["skills", skills], ["MCP servers", servers]])) assert.deepEqual(repeated(listed), [], `${what} listed once each`);
  for (const id of registered(/^registered \d+ oh-my-openagent agents \(default [^)]*\): (.*)$/)) assert.equal(agents.filter((agent) => agent === id).length, 1, `agent ${id}`);
  for (const name of run.status.omo.tools) assert.equal(tools.filter((tool) => tool === name).length, 1, `tool ${name}`);
  for (const name of registered(/^registered \d+ oh-my-openagent commands \(replacing [^)]*\): (.*)$/)) assert.equal(commands.filter((command) => command === name).length, 1, `command ${name}`);
  for (const id of registered(/^registered \d+ oh-my-openagent skills \([^)]*\): (.*)$/).filter((id) => id !== scenario.denied)) assert.equal(skills.filter((skill) => skill === id).length, 1, `skill ${id}`);
  assert.equal(servers.filter((name) => name === "lsp").length, 1);
});

test("OpenCode's skill.use policy reaches oh-my-openagent's skill tool: the skill it denies is refused, one it allows is served", () => {
  const heading = (/** @type {string} */ id) => readFileSync(join(run.skillsDir, id, "SKILL.md"), "utf8").split("\n---\n").slice(1).join("\n---\n").match(/^#{1,6} .+$/m)?.[0] ?? "(no heading)";
  assert.ok(!run.skills.some((/** @type {any} */ skill) => skill.id === scenario.denied), "OpenCode does not list the denied skill");
  const refused = answer(2);
  assert.match(refused, new RegExp(`Skill \\\\?"${scenario.denied}\\\\?" is not available: OpenCode no longer lists it`), refused);
  assert.ok(!refused.includes(heading(scenario.denied)), "the denied skill's content does not reach the model");
  assert.ok(answer(3).includes(heading(scenario.allowed)), "an allowed skill of oh-my-openagent's is served");
  assert.deepEqual(run.status.skills.removedByOpenCode, [scenario.denied]);
  assert.equal(bridgeLines().filter((line) => line.startsWith(`oh-my-openagent's skill tool refused ${scenario.denied},`)).length, 1);
  assert.match(run.status.differences.skillPolicy, /skill\.use policies apply to oh-my-openagent's skill tool/);
});

// Each report the status carries, under its own key.

test("client.model.list is absent, as on OpenCode 1.19.6, and not counted as unmapped (surfaces.absent)", () => {
  assert.match(run.status.surfaces.absent["client.model.list"], /no model namespace/);
});

test("1.x's newer session events are absent, as OpenCode 1.19.6 does not publish them by default (surfaces.absent[events.session.next.*])", () => {
  for (const name of ["retried", "synthetic", "tool.called"]) {
    assert.match(run.status.surfaces.absent[`events.session.next.${name}`], /OpenCode 1\.19\.6 does not publish by default/);
    assert.equal(run.status.surfaces.unavailable[`events.session.next.${name}`], undefined);
  }
  assert.deepEqual(run.status.surfaces.counts, { bridged: 46, partial: 7, unavailable: 7, absent: 5, unmapped: 0 });
});

test("the config hook is partial, with what it carries and what not (surfaces.partial[hooks.config])", () => {
  assert.match(run.status.surfaces.partial["hooks.config"], /Carried: .*default model.*Not carried: the shell and formatter inputs, and the user's own agent, command, MCP and skill entries/);
});

test("OpenCode's own commands run in the first moments after start keep the model resolved before the config hook's second run (differences.startupCommands)", () => {
  assert.match(run.status.differences.startupCommands, /OpenCode's own configured commands that name one of oh-my-openagent's agents cannot be held/);
});

test("OpenCode's mcp.use policies cover oh-my-openagent's MCP servers (differences.mcpPolicy)", () => {
  assert.match(run.status.differences.mcpPolicy, /mcp\.use policies apply to oh-my-openagent's MCP servers/);
});

test("OpenCode's own skills are served through oh-my-openagent's skill tool (differences.openCodeSkills)", () => {
  assert.match(run.status.differences.openCodeSkills, /OpenCode's own skills that have no file \(opencode, report\) are served through oh-my-openagent's skill tool/);
});

test("oh-my-openagent's skill tool description does not list OpenCode's own skills (differences.skillToolDescription)", () => {
  assert.match(run.status.differences.skillToolDescription, /not OpenCode's own skills without one/);
});

test("a configured model not on models.dev gets OpenCode 2's default limits and capabilities, and configuring them restores 1.x (differences.modelLimits)", () => {
  assert.match(run.status.differences.modelLimits, /200000 context and 32000 output tokens.*image input on.*Configuring the model's limit and modalities restores OpenCode 1\.x's behaviour/);
});

test("model-capabilities.json is not refreshed under the bridge (surfaces.unavailable[updateChecker.model capabilities])", () => {
  assert.match(run.status.surfaces.unavailable["updateChecker.model capabilities"], /model-capabilities\.json.*snapshot its release bundles/);
});

test("on a first start oh-my-openagent's model filtering stays off until the next start (surfaces.partial[updateChecker.provider cache])", () => {
  assert.match(run.status.surfaces.partial["updateChecker.provider cache"], /first start in a fresh environment its model filtering stays off until the next start/);
});

test("the compaction autocontinue hook is partial (surfaces.partial[hooks.experimental.compaction.autocontinue])", () => {
  assert.match(run.status.surfaces.partial["hooks.experimental.compaction.autocontinue"], /OpenCode 2 continues its own automatic compactions without asking it/);
});

test("session.summarize is partial: an agent's compaction model is noted, not applied (surfaces.partial[client.session.summarize])", () => {
  assert.match(run.status.surfaces.partial["client.session.summarize"], /compaction model .* is noted once and not applied/);
});

test("the compacting hook's prompt is not used (differences.compactionPrompt)", () => {
  assert.match(run.status.differences.compactionPrompt, /not used \(logged once\)/);
});

test("synchronous prompts end on oh-my-openagent's signal and answer with the run's final message (differences.syncPrompts)", () => {
  assert.match(run.status.differences.syncPrompts, /at most 10 seconds.*ends the wait, not the run/);
});

test("session.prompt, which the scan misses, is bridged (surfaces.bridged)", () => {
  assert.ok(run.status.surfaces.bridged.includes("unscannedClient.session.prompt"));
});

test("oh-my-openagent's task replaces OpenCode's subagent (replaced.tools, replaced.renamedNativeTools)", () => {
  assert.equal(run.status.replaced.tools.subagent, "task");
  assert.deepEqual(run.status.replaced.renamedNativeTools, { subagent: "replaced by task" });
  for (const name of ["glob", "grep", "skill"]) assert.equal(run.status.replaced.tools[name], name);
  assert.match(run.status.differences.taskRules, /every subagent permission rule, the user's included, is followed by the same rule for task/);
});

test("tmux child-session panes are unavailable (surfaces.unavailable[tmux.child session panes])", () => {
  assert.match(run.status.surfaces.unavailable["tmux.child session panes"], /opencode attach, which OpenCode 2 lacks/);
});

test("team-mode panes are unavailable (surfaces.unavailable[tmux.team mode panes])", () => {
  assert.match(run.status.surfaces.unavailable["tmux.team mode panes"], /Team mode .* opencode attach/);
});

test("subtask commands are refused with a logged reason (differences.subtaskCommands, commands.refused)", () => {
  assert.match(run.status.differences.subtaskCommands, /refused with a logged reason/);
  assert.deepEqual(run.status.commands.refused, bridgeLines().filter((line) => line.includes("runs as a subtask")));
});

test("OpenCode 2 sends its own child notice and wake beside oh-my-openagent's (differences.childWake)", () => {
  assert.match(run.status.differences.childWake, /\[BACKGROUND TASK COMPLETED\] wake/);
});

test("the MCP registration lines: servers registered, configuration entries kept, fields with no destination (mcp)", () => {
  const lines = bridgeLines().filter((line) => /MCP server/.test(line));
  assert.deepEqual(run.status.mcp, lines);
  assert.ok(lines.includes("registered 1 oh-my-openagent MCP servers outside Code Mode: lsp"), lines.join("\n"));
  assert.ok(lines.includes("kept the OpenCode configuration's MCP server context7; oh-my-openagent's context7 is not registered"), lines.join("\n"));
});

test("oh-my-openagent's goal replaces OpenCode's own (replaced.commands)", () => {
  assert.equal(run.status.replaced.commands.goal, "goal");
});

test("command.execute.before is partial: OpenCode's own commands never reach it (surfaces.partial[hooks.command.execute.before])", () => {
  assert.match(run.status.surfaces.partial["hooks.command.execute.before"], /OpenCode 2's own commands .* never reach it/);
});

test("prompts oh-my-openagent sends that are not sent are reported with their logged reasons (promptAsync)", () => {
  assert.equal(run.status.promptAsync.state, "bridged");
  assert.deepEqual(run.status.promptAsync.notSent, bridgeLines().filter((line) => /^oh-my-openagent's (?:promptAsync|prompt) not sent: /.test(line)));
  assert.match(run.status.differences.promptAsync, /is not sent, and the reason is logged once/);
});

test("OpenCode 1.x's auth.json in OpenCode's data directory is reported (authJson)", () => {
  assert.deepEqual(run.status.authJson, { path: join(run.sandbox.data, "opencode", "auth.json"), present: true });
  assert.match(run.status.differences.authJson, /the bridge cannot stop that/);
});

test("session transcripts start when the server starts (differences.transcripts)", () => {
  assert.match(run.status.differences.transcripts, /Session not found/);
});

test("the loopback responder's address and the routes oh-my-openagent called on it (responder)", () => {
  const origin = bridgeLines().map((line) => /^oh-my-openagent's own HTTP clients get (\S+), /.exec(line)?.[1]).find((url) => url !== undefined);
  assert.equal(run.status.responder.url, origin);
  assert.match(origin ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
  const routes = bridgeLines().flatMap((line) => /^oh-my-openagent's own HTTP client called (\S+ \S+):/.exec(line)?.[1] ?? []);
  assert.ok(run.status.responder.routes.length > 0, "oh-my-openagent called its responder");
  for (const route of run.status.responder.routes) assert.ok(routes.includes(route), route);
});

test("oh-my-openagent's prompt frames list tools reached only through Code Mode (differences.promptFrames)", () => {
  assert.match(run.status.differences.promptFrames, /only through Code Mode/);
});

test("hooks keyed on OpenCode 1.x tool output: read's layout is not translated (surfaces.unavailable[toolOutput.read: 1.x line layout])", () => {
  assert.match(run.status.surfaces.unavailable["toolOutput.read: 1.x line layout"], /hashline read enhancer/);
  assert.match(run.status.differences.toolOutputText, /edit failures in 1\.x wording/);
});

test("OpenCode denies the browser skill by default (differences.browserSkill)", () => {
  assert.match(run.status.differences.browserSkill, /"Permission denied" even where the user allows it/);
  assert.match(run.status.differences.browserSkill, /"-opencode\.browser" in the plugins list/);
});

test("the tools section lists every tool OpenCode serves with digests, the status tool among them as a direct tool", () => {
  const listed = new Map(run.tools.tools.map((/** @type {any} */ tool) => [tool.id, tool]));
  assert.deepEqual(run.tools.omo, { version: pin, tools: run.status.omo.tools });
  assert.deepEqual(listed.get("thunderkit_status")?.options, { codemode: false });
  for (const tool of listed.values()) assert.match(tool.descriptionSha256, /^[0-9a-f]{64}$/);
});

test("a skill of oh-my-openagent's whose id OpenCode's own browser took is reported (skills.heldElsewhere)", () => {
  const listed = new Map(run.skills.map((/** @type {any} */ skill) => [skill.id, skill]));
  const expected = registered(/^registered \d+ oh-my-openagent skills \([^)]*\): (.*)$/).flatMap((id) => {
    const own = join(run.skillsDir, id, "SKILL.md");
    const path = listed.get(id)?.path;
    return existsSync(own) && path !== undefined && path !== own ? [{ id, path }] : [];
  });
  assert.ok(expected.some((skill) => skill.id === "browser"), JSON.stringify(expected));
  assert.deepEqual(run.status.skills.heldElsewhere, expected);
  assert.match(run.status.differences.skillIds, /holds that id in OpenCode's skill list/);
});

test("oh-my-openagent's default agent replaces the user's (differences.defaultAgent)", () => {
  assert.match(run.status.differences.defaultAgent, /replaces the default agent the user configured/);
});
