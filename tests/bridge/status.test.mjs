// @ts-check
// Thunderkit's status without a host: the mapping's vocabulary and reasons, surfaces a release has that the mapping
// does not name, the bridge log lines the status reports under their keys, the warning for oh-my-openagent listed as a
// plugin beside Thunderkit, a 1.x auth.json's presence, the status tool's two sections, and npm's latest
// oh-my-openagent against the pinned release, read only when the tool runs and within its bound.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LATEST_BOUND_MS, STATES, STATE_SECTIONS, canonicalJson, createStatus, followLine, listedOmo, npmLatest, npmRegistry, readMapping, registerStatusTool, surfaceReport } from "../../opencode/bridge/status.js";

const mapping = readMapping();
const RELEASE = { version: mapping.omo, kinds: Object.keys(mapping.surfaces.hooks), hooks: { tool: { glob: {}, task: {} } } };

/** A fetch on a host without a network: npm's `latest` reads as unknown at once. */
const offline = async () => {
  throw new Error("offline");
};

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

test("1.x's newer session events are absent, as OpenCode 1.19.6 does not publish them by default, and the mapping's counts follow", () => {
  const report = surfaceReport(mapping);
  for (const name of ["retried", "synthetic", "tool.called"]) assert.match(report.absent[`events.session.next.${name}`], /OpenCode 1\.19\.6 does not publish by default/);
  assert.deepEqual(report.counts, { bridged: 46, partial: 7, unavailable: 7, absent: 5, unmapped: 0 });
});

test("a hook kind the mapping does not name is unmapped: logged when the release loads, and reported with a warning", async () => {
  /** @type {string[]} */
  const logged = [];
  const status = createStatus((message) => logged.push(message), { mapping, env: {}, fetch: offline });
  status.loaded({ ...RELEASE, kinds: [...RELEASE.kinds, "experimental.unknown.hook"] });
  assert.deepEqual(logged, [`oh-my-openagent ${mapping.omo} has surfaces the bridge's mapping does not name, which the bridge does not carry (thunderkit_status lists them): hooks.experimental.unknown.hook`]);
  const report = await status.report(fakeContext([]).ctx);
  assert.deepEqual(report.surfaces.unmapped, ["hooks.experimental.unknown.hook"]);
  assert.equal(report.surfaces.counts.unmapped, 1);
  assert.match(report.warnings.join("\n"), /1 oh-my-openagent surfaces are unmapped, so the bridge does not carry them: hooks\.experimental\.unknown\.hook/);
  const quiet = createStatus(() => {}, { mapping, env: {}, fetch: offline });
  quiet.loaded(RELEASE);
  assert.deepEqual((await quiet.report(fakeContext([]).ctx)).surfaces.unmapped, [], "the release the mapping describes has none");
});

test("a client call the bridge did not serve is unmapped, and another release than the mapping's has no gitHead", async () => {
  /** @type {string[]} */
  const logged = [];
  const status = createStatus((message) => logged.push(message), { mapping, env: {}, fetch: offline });
  status.loaded({ ...RELEASE, version: "9.9.9" });
  status.log("unmapped oh-my-openagent client call: find.files");
  const report = await status.report(fakeContext([]).ctx);
  assert.deepEqual(report.surfaces.unmapped, ["client.find.files"]);
  assert.deepEqual([report.omo.version, report.omo.mapping, report.omo.gitHead], ["9.9.9", mapping.omo, null]);
  assert.ok(logged.includes(`oh-my-openagent 9.9.9 runs, but the bridge's mapping describes ${mapping.omo}: its gitHead is not known here`));
  const pinned = createStatus(() => {}, { mapping, env: {}, fetch: offline });
  pinned.loaded(RELEASE);
  assert.equal((await pinned.report(fakeContext([]).ctx)).omo.gitHead, mapping.gitHead);
});

test("the status reports what the bridge logged under stable keys", async () => {
  const status = createStatus(() => {}, { mapping, env: {}, fetch: offline });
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
  assert.deepEqual(Object.keys(report), ["omo", "follow", "warnings", "plugins", "surfaces", "replaced", "commands", "skills", "mcp", "responder", "promptAsync", "authJson", "differences", "log"]);
  assert.ok(!JSON.stringify(report).includes("ses_1"), "per-session lines are not kept");
});

test("oh-my-openagent listed as a plugin beside Thunderkit gets a warning in the status and, once, in the log", async () => {
  /** @type {string[]} */
  const logged = [];
  const status = createStatus((message) => logged.push(message), { mapping, env: {}, fetch: offline });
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
  const alone = createStatus(() => {}, { mapping, env: {}, fetch: offline });
  alone.loaded(RELEASE);
  assert.deepEqual((await alone.report(fakeContext([], plugins.slice(0, 1)).ctx)).warnings, []);
});

test("a plugin list that cannot be read leaves no Slim warning from an earlier read that listed oh-my-opencode-slim", async () => {
  const status = createStatus(() => {}, { mapping, env: {}, fetch: offline });
  status.loaded(RELEASE);
  /** @type {any[] | Error} */
  let answer = [
    { id: "thunderkit", source: { type: "package", target: "thunderkit@0.1.1", version: "0.1.1" }, state: { status: "active" } },
    { id: "oh-my-opencode-slim", source: { type: "package", target: "oh-my-opencode-slim@latest", version: "3.0.10" }, state: { status: "active" } },
  ];
  const ctx = { ...fakeContext([]).ctx, plugin: { list: async () => (answer instanceof Error ? Promise.reject(answer) : { data: answer }) } };
  const readable = await status.report(ctx);
  assert.equal(readable.warnings.length, 1);
  assert.match(readable.warnings[0], /^oh-my-opencode-slim is also listed as an OpenCode plugin/);
  answer = new Error("plugin list unavailable");
  assert.deepEqual((await status.report(ctx)).warnings, ["OpenCode's plugin list could not be read: plugin list unavailable"]);
});

test("oh-my-opencode-slim listed beside the oh-my-openagent Thunderkit runs gets a warning in the status and, once, in the log", async () => {
  /** @type {string[]} */
  const logged = [];
  const status = createStatus((message) => logged.push(message), { mapping, env: {}, fetch: offline });
  status.loaded(RELEASE);
  const { ctx } = fakeContext([], [
    { id: "thunderkit", source: { type: "package", target: "thunderkit@0.1.1", version: "0.1.1" }, state: { status: "active" } },
    { id: "oh-my-opencode-slim", source: { type: "package", target: "oh-my-opencode-slim@latest", version: "3.0.10" }, state: { status: "active" } },
  ]);
  // The read the setup makes once OpenCode has loaded the plugins, then two status reports.
  await status.plugins(ctx);
  const report = await status.report(ctx);
  await status.report(ctx);
  const warning = `oh-my-opencode-slim is also listed as an OpenCode plugin, beside the oh-my-openagent Thunderkit runs: to run Slim instead, give Thunderkit's entry the option {"orchestrator": "slim"}; otherwise remove oh-my-opencode-slim`;
  assert.deepEqual(report.warnings, [warning]);
  assert.deepEqual(logged, [warning], "logged once");
});

test("the status tells whether OpenCode 1.x's auth.json is in OpenCode's data directory, without reading it", async () => {
  const data = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "status-data-"));
  try {
    const status = createStatus(() => {}, { mapping, env: { XDG_DATA_HOME: data }, fetch: offline });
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
  const status = createStatus(() => {}, { mapping, env: {}, fetch: offline });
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
  const status = createStatus(() => {}, { mapping, env: {}, fetch: offline });
  status.loaded({ ...RELEASE, hooks: { tool: Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`tool_${index}`, {}])) } });
  for (let index = 0; index < 40; index += 1) {
    status.log(`kept the OpenCode configuration's MCP server server_${index}; oh-my-openagent's server_${index} is not registered`);
    status.log(`oh-my-openagent's own HTTP client called GET /route/${index}: answered 404, so it uses the bridge`);
    status.log(`oh-my-openagent's model override in session ses_${index} is not applied, which OpenCode 2 cannot switch to`);
  }
  const { ctx, tools } = fakeContext([]);
  await registerStatusTool(/** @type {any} */ (ctx), status);
  const { content } = await tools.get("thunderkit_status").execute({});
  assert.ok(content.length < 21_000, `the bridge section is ${content.length} characters`);
});

/**
 * A local npm registry for the read of `latest`: it answers every request with `answer`, or never when there is none,
 * and records each request it gets.
 * @param {{ status: number, body: unknown }} [answer]
 */
async function registry(answer) {
  /** @type {string[]} */
  const asked = [];
  const server = createServer((req, res) => {
    asked.push(`${req.method} ${req.url} ${req.headers.accept}`);
    if (answer === undefined) return;
    res.writeHead(answer.status, { "content-type": "application/json" });
    res.end(JSON.stringify(answer.body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  const close = () => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve(undefined));
  });
  return { url: `http://127.0.0.1:${port}/`, port, asked, close };
}

test("npm's latest comes from the registry's dist-tags; a registry that fails, has no latest or cannot be reached says why it is unknown", async () => {
  const newer = await registry({ status: 200, body: { latest: "5.1.200", beta: "5.1.300" } });
  const missing = await registry({ status: 404, body: { error: "Not found" } });
  const tagless = await registry({ status: 200, body: { beta: "5.1.300" } });
  const gone = await registry();
  await gone.close();
  try {
    assert.deepEqual(await npmLatest(newer.url, "oh-my-openagent"), { latest: "5.1.200" });
    assert.deepEqual(newer.asked, ["GET /-/package/oh-my-openagent/dist-tags application/json"]);
    assert.deepEqual(await npmLatest(missing.url, "oh-my-openagent"), { unknown: `${missing.url} answered 404` });
    assert.deepEqual(await npmLatest(tagless.url, "oh-my-openagent"), { unknown: `${tagless.url} has no latest for oh-my-openagent` });
    const refused = await npmLatest(gone.url, "oh-my-openagent");
    assert.ok("unknown" in refused && refused.unknown.startsWith(`${gone.url} could not be read: `), JSON.stringify(refused));
  } finally {
    await Promise.all([newer.close(), missing.close(), tagless.close()]);
  }
});

test("a registry that never answers leaves npm's latest unknown once the bound has passed, and the read takes no longer", async () => {
  assert.equal(LATEST_BOUND_MS, 3000, "the status tool waits about three seconds");
  const silent = await registry();
  try {
    const started = performance.now();
    const npm = await npmLatest(silent.url, "oh-my-openagent", { boundMs: 300 });
    const took = performance.now() - started;
    assert.deepEqual(npm, { unknown: `${silent.url} gave no answer within 0.3 s` });
    assert.ok(took >= 290 && took < 800, `the read took ${Math.round(took)} ms`);
    assert.equal(silent.asked.length, 1, "the registry was asked");
  } finally {
    await silent.close();
  }
});

test("the registry is the one npm uses: npm_config_registry, else the user's .npmrc, else npm's public registry", () => {
  const home = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "status-home-"));
  try {
    assert.equal(npmRegistry({ HOME: home }), "https://registry.npmjs.org/");
    writeFileSync(join(home, ".npmrc"), "; a comment\n//127.0.0.1:4873/:_authToken=synthetic\nregistry = http://127.0.0.1:4873\n");
    assert.equal(npmRegistry({ HOME: home }), "http://127.0.0.1:4873/");
    assert.equal(npmRegistry({ HOME: home, npm_config_registry: "https://mirror.example/npm" }), "https://mirror.example/npm/");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the status tool reads npm's latest only when it runs, and says latest X, running Y and when Thunderkit adopts X", async () => {
  /** @type {string[]} */
  const asked = [];
  const fetch = async (/** @type {URL} */ url) => {
    asked.push(String(url));
    return new Response(JSON.stringify({ latest: "5.1.200" }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const status = createStatus(() => {}, { mapping, env: { npm_config_registry: "http://registry.test/" }, fetch: /** @type {any} */ (fetch) });
  status.loaded(RELEASE);
  const { ctx, tools } = fakeContext([]);
  await registerStatusTool(/** @type {any} */ (ctx), status);
  assert.deepEqual(asked, [], "nothing is read before the tool runs");
  await tools.get("thunderkit_status").execute({ section: "tools" });
  assert.deepEqual(asked, [], "the tools section does not read it");
  const bridge = JSON.parse((await tools.get("thunderkit_status").execute({})).content);
  assert.deepEqual(asked, ["http://registry.test/-/package/oh-my-openagent/dist-tags"]);
  const line = `oh-my-openagent latest 5.1.200, running ${mapping.omo}: Thunderkit adopts 5.1.200 only once its follow job's checks pass on it; when they fail, an open issue in Thunderkit's repository says why`;
  assert.deepEqual(bridge.follow, { latest: "5.1.200", registry: "http://registry.test/", line });
  assert.ok(!JSON.stringify(mapping).includes("follow job"), "the wording is not a surface of the mapping");
  assert.equal(followLine({ latest: mapping.omo }, mapping.omo, mapping.omo), `oh-my-openagent latest ${mapping.omo}, running ${mapping.omo}`, "nothing to adopt");
  assert.equal(followLine({ unknown: "no answer" }, mapping.omo, mapping.omo), `oh-my-openagent latest unknown (no answer), running ${mapping.omo}`);
});

test("a registry that never answers delays the status tool by its bound at most, and the status says latest unknown", async () => {
  // A read that never settles, whatever its signal says.
  const hanging = () => new Promise(() => {});
  const status = createStatus(() => {}, { mapping, env: { npm_config_registry: "http://registry.test/" }, fetch: /** @type {any} */ (hanging), boundMs: 300 });
  status.loaded(RELEASE);
  const { ctx, tools } = fakeContext([]);
  await registerStatusTool(/** @type {any} */ (ctx), status);
  const started = performance.now();
  const bridge = JSON.parse((await tools.get("thunderkit_status").execute({})).content);
  const took = performance.now() - started;
  assert.ok(took < 800, `the status took ${Math.round(took)} ms`);
  assert.equal(bridge.follow.latest, null);
  assert.equal(bridge.follow.line, `oh-my-openagent latest unknown (http://registry.test/ gave no answer within 0.3 s), running ${mapping.omo}`);
});
