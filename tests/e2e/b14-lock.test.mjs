// @ts-check
// Thunderkit's lock tool on OpenCode 2. A scripted session first calls thunderkit_lock without consent (false, then
// no input at all), and no lock appears in the project; tk-plan's resolver, run as the skill runs it from the installed
// package with the session's capability snapshot, then falls back with peer_unlocked, and with a stale lock with
// version_mismatch. The session then calls thunderkit_lock with { consent: true }: the stale lock is replaced by one
// that records the oh-my-openagent release OpenCode loaded (its version, its gitHead and every file of each skill
// Thunderkit delegates to), and the resolver with that lock delegates to oh-my-openagent's ulw-plan: neither
// peer_unlocked nor a provenance mismatch. The skills of that release still name every role the registry gives the
// skills Thunderkit delegates to (`tools/omo_roles.py`), other than their own sessions.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
const registry = JSON.parse(readFileSync(join(repo, "skills/references/dependencies.json"), "utf8"));
const catalog = JSON.parse(readFileSync(join(repo, "skills/references/models.json"), "utf8"));
const pin = manifest.dependencies["oh-my-openagent"];
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const LOADED = /\[thunderkit\] oh-my-openagent (\S+) loaded: /;
const WROTE = /\[thunderkit\] wrote the project's oh-my-openagent lock (\S+): oh-my-openagent (\S+) \(gitHead ([0-9a-f]{40})\), (\d+) files of (\d+) skills/;
/** Turn one: the status tool, then the lock tool without consent, twice; turn two: the lock tool with consent. */
const REPLIES = [
  { tool: "thunderkit_status", input: {} },
  { tool: "thunderkit_lock", input: { consent: false } },
  { tool: "thunderkit_lock", input: {} },
  { text: "Nothing recorded: the user has not agreed." },
  { tool: "thunderkit_lock", input: { consent: true } },
  { text: "Recorded the project's oh-my-openagent lock." },
];
const TURNS = ["Check Thunderkit's status, but do not record the project's lock: I have not agreed.", "I agree: record the project's oh-my-openagent lock."];
/** The model classes the project's configuration selects, as Thunderkit's resolver tests select them. */
const CLASSES = /** @type {Record<string, string | string[]>} */ ({ planner: "opus5", executors: ["fable51"], reviewers: ["fable51", "opus5"] });
/** The variables that would choose model classes ahead of that configuration; the resolver runs without them. */
const CLASS_VARIABLES = ["THUNDERKIT_PLANNER", "THUNDERKIT_EXECUTORS", "THUNDERKIT_REVIEWERS"];
const PLAN = registry.skills["tk-plan"].targets.find((/** @type {any} */ target) => target.ecosystem === "omo");
const OMO_TARGETS = Object.values(registry.skills).flatMap((/** @type {any} */ skill) => skill.targets ?? []).filter((/** @type {any} */ target) => target.ecosystem === "omo");

/** @type {any} */ let run = {};

/** @param {string} path */
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Every file under a directory, by path relative to it. @param {string} directory @returns {string[]} */
const listed = (directory) => (existsSync(directory) ? readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)) : []);

/**
 * The capability snapshot tk-plan gathers in this session: host, the tools OpenCode listed, oh-my-openagent's loaded
 * package (version, root, ulw-plan's loaded file and its digest, the gitHead the status reports) and the role bindings
 * the project's configuration selects.
 */
function snapshot() {
  const slots = PLAN.native_roles;
  const bindings = Object.fromEntries(Object.entries(slots).map(([slot, cls]) => {
    const members = [CLASSES[/** @type {string} */ (cls)]].flat().map((key) => {
      const row = catalog.models[key].harnesses.find((/** @type {any} */ harness) => harness.harness === "opencode");
      return { catalog_key: key, provider: row.provider, model_id: row.model_id };
    });
    return [slot, { descriptor: `opencode:${slot}`, method: "configured", members }];
  }));
  const entry = join(run.skillsPackage, PLAN.provenance.entrypoint);
  const peer = { package: registry.ecosystems.omo.package, version: run.installed, source: registry.ecosystems.omo.source, root: run.peerRoot, source_commit: run.status.omo.gitHead, loaded_skills: { [PLAN.selector]: { path: entry, sha256: sha256(entry) } } };
  return { schema_version: 1, host: "opencode", tools: run.tools, consents: [], peers: { omo: peer }, model_bindings: bindings, runtime_home: null };
}

/** tk-plan's resolver as the skill runs it, from the installed skill, with or without the project lock. @param {boolean} lock */
function resolvePlan(lock) {
  const project = run.sandbox.work;
  const args = [join(run.skillRoot, "scripts", "tk-resolve.py"), "--skill", "tk-plan", "--operation", "plan", "--project-root", project,
    "--config", join(project, ".thunderkit", "config.json"), "--capabilities", run.snapshotPath, ...(lock ? ["--lock", run.lockPath] : []), "--json"];
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !CLASS_VARIABLES.includes(name)));
  const result = spawnSync("python3", ["-B", ...args], { encoding: "utf8", env });
  assert.ok(result.stdout, `the resolver answered: ${result.stderr}`);
  return { exit: result.status, record: JSON.parse(result.stdout) };
}

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "lock-e2e-"));
  run.provider = await startScriptedProvider({ port: base, replies: REPLIES });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url });
  run.lockPath = join(run.sandbox.work, ".thunderkit", "peers.lock.json");
  run.server = await startServer(run.sandbox, { port: base + 2 });
  run.loaded = await waitForLog(run.server.log, LOADED, 600_000);
  run.client = connect(run.server);
  const entry = run.server.log().match(/msg="loading plugin" id=thunderkit@\S+ entrypoint=file:\/\/(\S+)/)[1];
  run.skillRoot = join(dirname(dirname(entry)), "skills", "tk-plan");
  run.omoPackage = createRequire(entry).resolve("oh-my-openagent/package.json");
  run.installed = JSON.parse(readFileSync(run.omoPackage, "utf8")).version;
  run.skillsPackage = dirname(createRequire(run.omoPackage).resolve("oh-my-opencode/package.json"));
  run.peerRoot = dirname(dirname(run.skillsPackage));
  const stream = run.client.events();
  run.stream = stream;
  await stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  // The session runs on OpenCode's default agent, which is oh-my-openagent's: the one a user's tk-plan session gets, and
  // one that oh-my-openagent's task tool, which tk-plan's target requires, is offered to.
  const session = (await run.client.createSession({})).data;
  // Turn one: no consent. Nothing may appear in the project.
  await run.client.prompt(session.id, TURNS[0]);
  run.first = await run.client.waitIdle(session.id, stream);
  run.agent = [...new Set(stream.recorded.filter((/** @type {any} */ event) => event.data?.sessionID === session.id && typeof event.data?.agent === "string").map((/** @type {any} */ event) => `${event.type}: ${event.data.agent}`))];
  run.refused = { lock: existsSync(run.lockPath), files: listed(join(run.sandbox.work, ".thunderkit")) };
  run.status = JSON.parse(answer(0));
  run.tools = run.provider.chats().at(-1).body.tools.map((/** @type {any} */ tool) => tool.function.name);
  run.lockTool = run.provider.chats().at(-1).body.tools.find((/** @type {any} */ tool) => tool.function.name === "thunderkit_lock");
  // What tk-plan reads before it asks to lock: the project's configuration and this run's capability snapshot.
  mkdirSync(join(run.sandbox.work, ".thunderkit", "runs", "lock-run"), { recursive: true });
  writeFileSync(join(run.sandbox.work, ".thunderkit", "config.json"), `${JSON.stringify({ schema_version: 2, classes: CLASSES })}\n`);
  run.snapshotPath = join(run.sandbox.work, ".thunderkit", "runs", "lock-run", "capabilities.json");
  writeFileSync(run.snapshotPath, `${JSON.stringify(snapshot(), null, 1)}\n`);
  run.unlocked = resolvePlan(false);
  // A lock recorded for an earlier release, which the consented call replaces.
  const stale = { schema_version: 2, host: "opencode", peer: "omo", package: "oh-my-openagent", channel: "dist-tag:latest", version: "0.0.1", git_head: "0".repeat(40), registry_integrity: "", locked_at: "2026-01-01T00:00:00Z", root: run.peerRoot, files: { [PLAN.provenance.entrypoint]: "0".repeat(64) } };
  writeFileSync(run.lockPath, `${JSON.stringify(stale)}\n`);
  run.stale = resolvePlan(true);
  // OpenCode's next idle of a session within 500 ms of the last is dropped by oh-my-openagent; leave more.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await run.client.prompt(session.id, TURNS[1]);
  run.second = await run.client.waitIdle(session.id, stream);
  await stream.close();
  run.lock = JSON.parse(readFileSync(run.lockPath, "utf8"));
  run.answer = JSON.parse(answer(4));
  run.locked = resolvePlan(true);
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

/** The answer to the scripted call of the n-th reply, from the last chat request's history. @param {number} index */
function answer(index) {
  const messages = run.provider.chats().at(-1).body.messages;
  const call = messages.flatMap((/** @type {any} */ message) => message.tool_calls ?? []).find((/** @type {any} */ c) => c.id === `call_${index + 1}`);
  assert.ok(call, `the scripted call ${index + 1} is in the history`);
  assert.equal(call.function.name, REPLIES[index].tool);
  const result = messages.find((/** @type {any} */ message) => message.role === "tool" && message.tool_call_id === call.id);
  assert.ok(result, `call ${index + 1} is answered`);
  return /** @type {string} */ (result.content);
}

test("both turns ran every scripted request", () => {
  assert.equal(run.first.type, "session.execution.succeeded");
  assert.equal(run.second.type, "session.execution.succeeded");
  assert.equal(run.provider.chats().length, REPLIES.length);
});

test("the lock tool reaches the model as a direct tool whose input requires consent", () => {
  assert.ok(run.tools.includes("thunderkit_lock"), `the request lists ${run.tools.join(", ")}`);
  assert.deepEqual(run.lockTool.function.parameters.required, ["consent"]);
  assert.equal(run.lockTool.function.parameters.properties.consent.type, "boolean");
});

test("without consent the lock tool writes nothing: no lock and no other file appears in the project", (t) => {
  t.diagnostic(`session agent: ${JSON.stringify(run.agent)}`);
  t.diagnostic(`consent false answered: ${answer(1)}`);
  t.diagnostic(`no input answered: ${answer(2)}`);
  assert.match(answer(1), /No lock written: thunderkit_lock records the oh-my-openagent release OpenCode loaded/);
  assert.match(answer(2), /consent/);
  assert.doesNotMatch(answer(2), /"written"/);
  assert.equal(run.refused.lock, false);
  assert.deepEqual(run.refused.files, []);
  assert.equal(run.server.log().match(/wrote the project's oh-my-openagent lock/g)?.length, 1, "only the consented call wrote");
});

test("before the lock tk-plan falls back with peer_unlocked, and with a stale lock with version_mismatch", () => {
  assert.equal(run.unlocked.exit, 0);
  assert.deepEqual([run.unlocked.record.decision, run.unlocked.record.reason_code], ["fallback", "peer_unlocked"]);
  assert.equal(run.stale.exit, 0);
  assert.deepEqual([run.stale.record.decision, run.stale.record.reason_code], ["fallback", "version_mismatch"]);
});

test("with consent the lock records the release OpenCode loaded: its version, its gitHead and every file of each delegated skill", (t) => {
  t.diagnostic(`lock: ${run.lock.version} ${run.lock.git_head}, ${Object.keys(run.lock.files).length} files; answer skills ${JSON.stringify(run.answer.skills)}`);
  const [, loaded] = run.loaded;
  assert.equal(loaded, pin);
  assert.equal(run.installed, pin);
  assert.deepEqual(Object.keys(run.lock).sort(), ["channel", "files", "git_head", "host", "locked_at", "package", "peer", "registry_integrity", "root", "schema_version", "version"]);
  assert.deepEqual([run.lock.schema_version, run.lock.host, run.lock.peer, run.lock.package, run.lock.channel], [2, "opencode", "omo", "oh-my-openagent", "dist-tag:latest"]);
  assert.equal(run.lock.version, loaded);
  assert.equal(run.lock.git_head, mapping.gitHead);
  assert.equal(run.lock.git_head, run.status.omo.gitHead, "the lock and the status report the same gitHead");
  assert.equal(run.lock.root, run.peerRoot);
  for (const target of OMO_TARGETS) {
    for (const path of target.provenance.files) assert.equal(run.lock.files[path], sha256(join(run.skillsPackage, path)), `${target.selector}: ${path}`);
  }
  for (const [path, digest] of Object.entries(run.lock.files)) assert.equal(digest, sha256(join(run.skillsPackage, path)), path);
  const [, written, version, gitHead, files] = /** @type {RegExpMatchArray} */ (run.server.log().match(WROTE));
  assert.deepEqual([written, version, gitHead, Number(files)], [run.lockPath, loaded, run.lock.git_head, Object.keys(run.lock.files).length]);
  assert.equal(run.answer.written, run.lockPath);
  assert.equal(run.answer.files, Object.keys(run.lock.files).length);
  assert.deepEqual(run.answer.notInstalled, []);
});

test("tk-plan's resolver with that lock delegates to ulw-plan: neither peer_unlocked nor a provenance mismatch", () => {
  const { exit, record } = run.locked;
  assert.ok(!["peer_unlocked", "source_mismatch", "version_mismatch"].includes(record.reason_code), `${record.reason_code}: ${record.detail}`);
  assert.equal(exit, 0, record.detail);
  assert.deepEqual([record.decision, record.reason_code], ["delegate", "compatible"], `${record.detail}; tools listed: ${run.tools.join(", ")}`);
  assert.equal(record.target.selector, PLAN.selector);
  assert.equal(record.target.version, pin);
  assert.ok(record.evidence_paths.includes(".thunderkit/peers.lock.json"), JSON.stringify(record.evidence_paths));
});

test("the release OpenCode loaded still names every role the registry gives a delegated skill, other than its own session", (t) => {
  const result = spawnSync("python3", ["-B", join(repo, "tools", "omo_roles.py"), run.skillsPackage], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const { version, skills } = JSON.parse(result.stdout);
  t.diagnostic(`${version}: ${JSON.stringify(skills)}`);
  assert.equal(version, pin);
  assert.ok(Object.values(skills).some((roles) => Object.keys(/** @type {object} */ (roles)).length > 0), "the registry gives roles to check");
  const unnamed = Object.entries(skills).flatMap(([target, roles]) => Object.entries(/** @type {Record<string, boolean>} */ (roles)).filter(([, found]) => !found).map(([role]) => `${target}: ${role}`));
  assert.deepEqual(unnamed, [], "a role the release no longer names leaves the registry asking for an agent the release lacks");
});
