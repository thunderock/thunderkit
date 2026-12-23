// @ts-check
// Thunderkit's status without a host: the mapping's vocabulary and reasons, surfaces a release has that the mapping
// does not name, the bridge log lines the status reports under their keys, the warning for oh-my-openagent listed as a
// plugin beside Thunderkit, a 1.x auth.json's presence, and the status tool's two sections.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STATES, STATE_SECTIONS, canonicalJson, createStatus, listedOmo, readMapping, registerStatusTool, surfaceReport } from "../../opencode/bridge/status.js";

const mapping = readMapping();
const RELEASE = { version: mapping.omo, kinds: Object.keys(mapping.surfaces.hooks), hooks: { tool: { glob: {}, task: {} } } };

/** A tool domain holding the given tools, and a plugin list. @param {any[]} tools @param {any[]} [plugins] */
function fakeContext(tools, plugins = []) {
  const listed = new Map(tools.map((tool) => [tool.id, tool]));
  return {
    tools: listed,
    ctx: {
      tool: {
        list: async () => [...listed.values()],
        transform: async (/** @type {(editor: any) => void} */ edit) => edit({ add: (/** @type {any} */ tool) => listed.set(tool.name, { ...tool, id: tool.name }) }),
      },
      plugin: { list: async () => ({ data: plugins }) },
    },
  };
}

test("the mapping gives every surface a state from the vocabulary and every one not bridged a reason, and leaves none unmapped", () => {
  const report = surfaceReport(mapping);
  assert.deepEqual(report.invalid, []);
  assert.deepEqual(report.unmapped, []);
  assert.equal(report.counts.unmapped, 0);
  let entries = 0;
  for (const path of Object.values(STATE_SECTIONS)) {
    const values = path.reduce((/** @type {any} */ value, key) => value?.[key], mapping);
    for (const state of Object.values(values)) assert.ok(STATES.includes(/** @type {any} */ (state)), `${state} is a state`);
    entries += Object.keys(values).length;
  }
  assert.equal(Object.values(report.counts).reduce((sum, count) => sum + count, 0), entries, "each surface is counted once");
  assert.equal(report.absent["client.model.list"], mapping.reasons["client.model.list"], "a surface OpenCode 1.19.6 lacked too is absent, not unmapped");
});

test("a hook kind the mapping does not name is unmapped: logged when the release loads, and reported with a warning", async () => {
  /** @type {string[]} */
  const logged = [];
  const status = createStatus((message) => logged.push(message), { mapping, env: {} });
  status.loaded({ ...RELEASE, kinds: [...RELEASE.kinds, "experimental.unknown.hook"] });
  assert.deepEqual(logged, [`oh-my-openagent ${mapping.omo} has surfaces the bridge's mapping does not name, which the bridge does not carry (thunderkit_status lists them): hooks.experimental.unknown.hook`]);
  const report = await status.report(fakeContext([]).ctx);
  assert.deepEqual(report.surfaces.unmapped, ["hooks.experimental.unknown.hook"]);
  assert.equal(report.surfaces.counts.unmapped, 1);
  assert.match(report.warnings.join("\n"), /1 oh-my-openagent surfaces are unmapped, so the bridge does not carry them: hooks\.experimental\.unknown\.hook/);
  const quiet = createStatus(() => {}, { mapping, env: {} });
  quiet.loaded(RELEASE);
  assert.deepEqual((await quiet.report(fakeContext([]).ctx)).surfaces.unmapped, [], "the release the mapping describes has none");
});

test("a client call the bridge did not serve is unmapped, and another release than the mapping's has no gitHead", async () => {
  /** @type {string[]} */
  const logged = [];
  const status = createStatus((message) => logged.push(message), { mapping, env: {} });
  status.loaded({ ...RELEASE, version: "9.9.9" });
  status.log("unmapped oh-my-openagent client call: find.files");
  const report = await status.report(fakeContext([]).ctx);
  assert.deepEqual(report.surfaces.unmapped, ["client.find.files"]);
  assert.deepEqual([report.omo.version, report.omo.mapping, report.omo.gitHead], ["9.9.9", mapping.omo, null]);
  assert.ok(logged.includes(`oh-my-openagent 9.9.9 runs, but the bridge's mapping describes ${mapping.omo}: its gitHead is not known here`));
  const pinned = createStatus(() => {}, { mapping, env: {} });
  pinned.loaded(RELEASE);
  assert.equal((await pinned.report(fakeContext([]).ctx)).omo.gitHead, mapping.gitHead);
});

test("the status reports what the bridge logged under stable keys", async () => {
  const status = createStatus(() => {}, { mapping, env: {} });
  status.loaded(RELEASE);
  const lines = [
    "oh-my-openagent's own HTTP clients get http://127.0.0.1:40001, a loopback responder that answers 404 to every route",
    "oh-my-openagent's own HTTP client called GET /global/health: answered 404, so it uses the bridge",
    "registered 16 oh-my-openagent tools (replacing grep, glob, skill): grep, glob, skill, task",
    "oh-my-openagent's task replaces OpenCode's subagent, OpenCode 2's name for OpenCode 1.x's task tool",
    "registered 17 oh-my-openagent commands (replacing goal): goal, init-deep",
    "oh-my-openagent's command review runs as a subtask of oracle, which the bridge does not run",
    "kept the OpenCode configuration's MCP server context7; oh-my-openagent's context7 is not registered",
    "registered 1 oh-my-openagent MCP servers outside Code Mode: lsp",
    "oh-my-openagent MCP server fields with no OpenCode 2 destination: oauth.extra (1 servers)",
    "oh-my-openagent's promptAsync not sent: it carries parts other than text and files, or none",
    "registered 3 oh-my-openagent skills (3 from its package): browser, ulw-plan, ulw-research",
    "oh-my-openagent skills its configuration disables, not registered: ulw-loop",
    "oh-my-openagent's skill tool serves OpenCode's own skill opencode, which has no file oh-my-openagent could load",
    "oh-my-openagent's skill tool refused ulw-plan, which OpenCode no longer lists (its skill.use policy denies it, or another plugin removed it)",
    "oh-my-openagent's compaction prompt not used: OpenCode 2 asks for its own summary after the context",
    "session ses_1: 4 messages served from the event-built transcript (2 user, 2 assistant)",
  ];
  for (const line of lines) status.log(line);
  status.log(lines[1]);
  const skills = { compare: async () => ({ removed: [{ id: "ulw-plan" }], replaced: [{ id: "browser", path: "skill://browser/SKILL.md" }] }) };
  const report = await status.report(fakeContext([]).ctx, { skills, responder: { url: new URL("http://127.0.0.1:40001") } });
  assert.deepEqual(report.responder, { url: "http://127.0.0.1:40001", routes: ["GET /global/health"], log: lines.slice(0, 2) }, "each line once");
  assert.deepEqual(report.replaced.tools, { grep: "grep", glob: "glob", skill: "skill", subagent: "task" });
  assert.deepEqual(report.replaced.commands, { goal: "goal" });
  assert.deepEqual(report.replaced.renamedNativeTools, mapping.renamedNativeTools);
  assert.deepEqual(report.commands.refused, [lines[5]]);
  assert.deepEqual(report.mcp, lines.slice(6, 9));
  assert.deepEqual(report.promptAsync, { state: mapping.surfaces.client["session.promptAsync"], notSent: [lines[9]] });
  assert.deepEqual(report.skills, {
    registered: ["browser", "ulw-plan", "ulw-research"],
    disabled: ["ulw-loop"],
    removedByOpenCode: ["ulw-plan"],
    heldElsewhere: [{ id: "browser", path: "skill://browser/SKILL.md" }],
    servedFromOpenCode: ["opencode"],
    refused: ["ulw-plan"],
  });
  assert.deepEqual(report.log.notCarried, [lines[8], lines[14]]);
  assert.deepEqual(report.differences, mapping.differences);
  assert.deepEqual(Object.keys(report), ["omo", "warnings", "plugins", "surfaces", "replaced", "commands", "skills", "mcp", "responder", "promptAsync", "authJson", "differences", "log"]);
  assert.ok(!JSON.stringify(report).includes("ses_1"), "per-session lines are not kept");
});

test("oh-my-openagent listed as a plugin beside Thunderkit gets a warning in the status and, once, in the log", async () => {
  /** @type {string[]} */
  const logged = [];
  const status = createStatus((message) => logged.push(message), { mapping, env: {} });
  status.loaded(RELEASE);
  const plugins = [
    { id: "thunderkit", source: { type: "package", target: "thunderkit@0.1.1", version: "0.1.1" }, state: { status: "active" } },
    { id: "oh-my-openagent", source: { type: "package", target: "oh-my-openagent@latest", version: "5.1.164" }, state: { status: "active" } },
    { id: "other", source: { type: "package", target: "other-plugin" }, state: { status: "active" } },
  ];
  const { ctx } = fakeContext([], plugins);
  await status.plugins(ctx);
  const report = await status.report(ctx);
  const warning = `oh-my-openagent is also listed as an OpenCode plugin (oh-my-openagent@latest); Thunderkit already runs oh-my-openagent ${mapping.omo} through its bridge, so remove that entry from OpenCode's plugins`;
  assert.deepEqual(report.warnings, [warning]);
  assert.deepEqual(report.plugins.omo, [{ id: "oh-my-openagent", source: "oh-my-openagent@latest", version: "5.1.164", state: "active" }]);
  assert.deepEqual(logged, [warning], "logged once");
  assert.deepEqual(listedOmo([{ source: { type: "package", target: "oh-my-opencode@5.1.164" } }]).map((plugin) => plugin.source), ["oh-my-opencode@5.1.164"], "its runtime package too");
  const alone = createStatus(() => {}, { mapping, env: {} });
  alone.loaded(RELEASE);
  assert.deepEqual((await alone.report(fakeContext([], plugins.slice(0, 1)).ctx)).warnings, []);
});

test("the status tells whether OpenCode 1.x's auth.json is in OpenCode's data directory, without reading it", async () => {
  const data = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "status-data-"));
  try {
    const status = createStatus(() => {}, { mapping, env: { XDG_DATA_HOME: data } });
    status.loaded(RELEASE);
    const path = join(data, "opencode", "auth.json");
    assert.deepEqual((await status.report(fakeContext([]).ctx)).authJson, { path, present: false });
    mkdirSync(join(data, "opencode"), { recursive: true });
    writeFileSync(path, "not json", { mode: 0o000 });
    assert.deepEqual((await status.report(fakeContext([]).ctx)).authJson, { path, present: true });
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("the status tool is a direct tool whose tools section lists every tool OpenCode serves with digests of its definition", async () => {
  const { ctx, tools } = fakeContext([
    { id: "read", description: "Read a file\nwith offsets", input: { type: "object", properties: { path: { type: "string" } } }, options: { codemode: false } },
    { id: "freeform", description: "Takes raw text", input: undefined },
  ]);
  const status = createStatus(() => {}, { mapping, env: {} });
  status.loaded(RELEASE);
  await registerStatusTool(/** @type {any} */ (ctx), status);
  const tool = tools.get("thunderkit_status");
  assert.deepEqual(tool.options, { codemode: false });
  const sha = (/** @type {string} */ text) => createHash("sha256").update(text).digest("hex");
  const input = { type: "object", properties: { section: { type: "string", enum: ["bridge", "tools"], description: "bridge (the default) or tools" } } };
  assert.deepEqual(tool.input, input);
  assert.deepEqual(JSON.parse((await tool.execute({ section: "tools" })).content), {
    omo: { version: mapping.omo, tools: ["glob", "task"] },
    tools: [
      { id: "read", summary: "Read a file", descriptionSha256: sha("Read a file\nwith offsets"), inputSha256: sha('{"properties":{"path":{"type":"string"}},"type":"object"}'), options: { codemode: false } },
      { id: "freeform", summary: "Takes raw text", descriptionSha256: sha("Takes raw text"), inputSha256: null },
      { id: "thunderkit_status", summary: tool.description, descriptionSha256: sha(tool.description), inputSha256: sha(canonicalJson(input)), options: { codemode: false } },
    ],
  });
  const bridge = JSON.parse((await tool.execute({})).content);
  assert.equal(bridge.omo.gitHead, mapping.gitHead);
  assert.deepEqual(bridge.omo.tools, ["glob", "task"]);
  assert.deepEqual(bridge.surfaces.unmapped, []);
  assert.equal(canonicalJson({ b: [{ d: 1, c: 2 }], a: null }), '{"a":null,"b":[{"c":2,"d":1}]}');
});

test("the bridge section stays well within the 25 KB OpenCode returns from one tool call", async () => {
  const status = createStatus(() => {}, { mapping, env: {} });
  status.loaded({ ...RELEASE, hooks: { tool: Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`tool_${index}`, {}])) } });
  for (let index = 0; index < 40; index += 1) {
    status.log(`kept the OpenCode configuration's MCP server server_${index}; oh-my-openagent's server_${index} is not registered`);
    status.log(`oh-my-openagent's own HTTP client called GET /route/${index}: answered 404, so it uses the bridge`);
    status.log(`oh-my-openagent's model override in session ses_${index} is not applied, which OpenCode 2 cannot switch to`);
  }
  const { ctx, tools } = fakeContext([]);
  await registerStatusTool(/** @type {any} */ (ctx), status);
  const { content } = await tools.get("thunderkit_status").execute({});
  assert.ok(content.length < 20_000, `the bridge section is ${content.length} characters`);
});
