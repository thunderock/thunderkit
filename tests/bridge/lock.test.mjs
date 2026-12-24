// @ts-check
// Thunderkit's lock tool without a host: it writes the project's oh-my-openagent lock only when called with
// { consent: true }, records the installed release (the one OpenCode loaded), its gitHead from the bridge's mapping and
// the SHA-256 of every file of each skill Thunderkit's registry delegates to, in the format peer_lock.py reads, and
// refuses, writing nothing, an install it cannot vouch for.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LOCK_FILE, NO_CONSENT, projectDirectory, projectLock, readRegistry, registerLockTool } from "../../opencode/bridge/lock.js";

const references = fileURLToPath(new URL("../../skills/references/", import.meta.url));
const registry = readRegistry();
const GIT_HEAD = "0123456789abcdef0123456789abcdef01234567";
const SKILLS = "packages/shared-skills/skills";
/** Two delegated skills, one of them not installed, and a skill without a target. */
const SMALL = { ...registry, skills: { "tk-a": { targets: [{ ecosystem: "omo", selector: "alpha" }] }, "tk-b": { targets: [{ ecosystem: "omo", selector: "beta" }, { ecosystem: "omo", selector: "alpha" }] }, "tk-c": { targets: [] } } };
const FILES = { [`${SKILLS}/alpha/SKILL.md`]: "# alpha\n", [`${SKILLS}/alpha/references/deep/notes.md`]: "notes\n", [`${SKILLS}/gamma/SKILL.md`]: "# gamma, not delegated\n" };
const NOW = () => new Date("2026-12-23T01:02:03.456Z");

/** @param {string} text */
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/**
 * A scratch directory with an oh-my-openagent install under `root/node_modules` and a project directory.
 * @param {{ version?: string, identity?: Record<string, unknown>, files?: Record<string, string> }} [options]
 */
function scratch({ version = "1.2.3", identity = {}, files = FILES } = {}) {
  const base = mkdtempSync(join(tmpdir(), "lock-"));
  const root = join(base, "install");
  const wrapper = join(root, "node_modules", "oh-my-openagent", "package.json");
  const skillsPackage = join(root, "node_modules", "oh-my-opencode");
  mkdirSync(dirname(wrapper), { recursive: true });
  writeFileSync(wrapper, JSON.stringify({ name: "oh-my-openagent", version, dependencies: { "oh-my-opencode": version } }));
  mkdirSync(skillsPackage, { recursive: true });
  writeFileSync(join(skillsPackage, "package.json"), JSON.stringify({ name: "oh-my-opencode", version, ...identity }));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(skillsPackage, path)), { recursive: true });
    writeFileSync(join(skillsPackage, path), content);
  }
  const project = join(base, "project");
  mkdirSync(project);
  return { base, root, wrapper, project, lockPath: join(project, LOCK_FILE), done: () => rmSync(base, { recursive: true, force: true }) };
}

/** The lock tool registered for a project, with the options given and the lines it logs. @param {string} project @param {Parameters<typeof registerLockTool>[2]} options @param {Record<string, unknown>} [location] */
async function lockTool(project, options, location = { directory: project, project: { id: "p1", directory: project } }) {
  /** @type {any} */
  let added;
  /** @type {string[]} */
  const lines = [];
  await registerLockTool({ location: /** @type {any} */ (location), tool: { transform: async (edit) => edit({ add: (tool) => (added = tool) }) } }, (line) => lines.push(line), options);
  return { tool: added, lines };
}

test("the lock tool is a direct tool whose input requires consent", async () => {
  const { tool } = await lockTool("/nowhere", {});
  assert.equal(tool.name, "thunderkit_lock");
  assert.deepEqual(tool.options, { codemode: false });
  assert.deepEqual(tool.input.required, ["consent"]);
  assert.equal(tool.input.properties.consent.type, "boolean");
  assert.match(tool.description, /consent/);
});

test("without consent the lock tool writes nothing", async () => {
  const run = scratch();
  try {
    const { tool, lines } = await lockTool(run.project, { omoPackage: run.wrapper, registry: SMALL, mapping: { omo: "1.2.3", gitHead: GIT_HEAD } });
    for (const input of [{ consent: false }, {}, undefined, { consent: "true" }, { consent: 1 }]) {
      await assert.rejects(tool.execute(input), (/** @type {Error} */ error) => error.message === NO_CONSENT, JSON.stringify(input));
    }
    assert.equal(existsSync(join(run.project, ".thunderkit")), false);
    assert.deepEqual(lines, []);
  } finally {
    run.done();
  }
});

test("with consent it records the loaded release, its gitHead and every file of each delegated skill, as peer_lock.py reads it", async () => {
  const run = scratch();
  try {
    const { tool, lines } = await lockTool(run.project, { loaded: "1.2.3", omoPackage: run.wrapper, registry: SMALL, mapping: { omo: "1.2.3", gitHead: GIT_HEAD }, now: NOW });
    const answer = JSON.parse((await tool.execute({ consent: true })).content);
    const lock = JSON.parse(readFileSync(run.lockPath, "utf8"));
    assert.deepEqual(lock, {
      schema_version: 2, host: "opencode", peer: "omo", package: "oh-my-openagent", channel: "dist-tag:latest", version: "1.2.3",
      git_head: GIT_HEAD, registry_integrity: "", locked_at: "2026-12-23T01:02:03Z", root: run.root,
      files: { [`${SKILLS}/alpha/SKILL.md`]: sha256("# alpha\n"), [`${SKILLS}/alpha/references/deep/notes.md`]: sha256("notes\n") },
    });
    assert.deepEqual(answer, { written: run.lockPath, package: "oh-my-openagent", version: "1.2.3", gitHead: GIT_HEAD, root: run.root, files: 2, skills: { alpha: 2 }, notInstalled: ["beta"] });
    assert.deepEqual(lines, [`wrote the project's oh-my-openagent lock ${run.lockPath}: oh-my-openagent 1.2.3 (gitHead ${GIT_HEAD}), 2 files of 1 skills`]);
    const read = spawnSync("python3", ["-B", "-c", "import sys; sys.path.insert(0, sys.argv[1]); import peer_lock; peer_lock.load_lock(sys.argv[2])", references, run.lockPath], { encoding: "utf8" });
    assert.equal(read.status, 0, read.stderr);
  } finally {
    run.done();
  }
});

test("the lock covers every file each of the registry's oh-my-openagent targets requires", () => {
  const targets = Object.values(registry.skills).flatMap((skill) => /** @type {any[]} */ (skill.targets ?? [])).filter((target) => target.ecosystem === "omo");
  const required = [...new Set(targets.flatMap((target) => target.provenance.files))];
  assert.ok(required.length > 0);
  const run = scratch({ files: Object.fromEntries(required.map((path) => [path, `${path}\n`])) });
  try {
    const { lock, notInstalled } = projectLock({ omoPackage: run.wrapper, mapping: { omo: "1.2.3", gitHead: GIT_HEAD } });
    assert.deepEqual(notInstalled, []);
    for (const path of required) assert.equal(lock.files[path], sha256(`${path}\n`), path);
  } finally {
    run.done();
  }
});

test("a stale lock is replaced whole, and nothing is left beside it", async () => {
  const run = scratch();
  try {
    mkdirSync(dirname(run.lockPath), { recursive: true });
    writeFileSync(run.lockPath, `${JSON.stringify({ schema_version: 2, version: "1.0.0", files: { stale: "0".repeat(64) } })}\n`);
    const { tool } = await lockTool(run.project, { omoPackage: run.wrapper, registry: SMALL, mapping: { omo: "1.2.3", gitHead: GIT_HEAD } });
    await tool.execute({ consent: true });
    const lock = JSON.parse(readFileSync(run.lockPath, "utf8"));
    assert.equal(lock.version, "1.2.3");
    assert.deepEqual(Object.keys(lock.files), [`${SKILLS}/alpha/SKILL.md`, `${SKILLS}/alpha/references/deep/notes.md`]);
    assert.deepEqual(readdirSync(dirname(run.lockPath)), ["peers.lock.json"]);
  } finally {
    run.done();
  }
});

test("the lock goes into the project's directory, or the location's own outside a repository", async () => {
  assert.equal(projectDirectory({ directory: "/work/sub", project: { id: "abc", directory: "/work" } }), "/work");
  assert.equal(projectDirectory({ directory: "/work/sub", project: { id: "global", directory: "/" } }), "/work/sub");
  assert.equal(projectDirectory({ directory: "/work/sub" }), "/work/sub");
  const run = scratch();
  try {
    const sub = join(run.project, "sub");
    mkdirSync(sub);
    const { tool } = await lockTool(run.project, { omoPackage: run.wrapper, registry: SMALL, mapping: { omo: "1.2.3", gitHead: GIT_HEAD } }, { directory: sub, project: { id: "abc", directory: run.project } });
    await tool.execute({ consent: true });
    assert.ok(existsSync(run.lockPath));
    assert.equal(existsSync(join(sub, ".thunderkit")), false);
  } finally {
    run.done();
  }
});

test("it refuses, writing nothing, an install it cannot vouch for", async () => {
  const cases = [
    { name: "a release other than the one OpenCode loaded", install: {}, options: { loaded: "1.2.2" }, message: /oh-my-openagent 1\.2\.3 is installed, but OpenCode loaded 1\.2\.2/ },
    { name: "a skills package of another release", install: { identity: { version: "1.2.4" } }, options: {}, message: /oh-my-openagent 1\.2\.3 loads oh-my-opencode 1\.2\.4/ },
    { name: "a skills package of another name", install: { identity: { name: "something-else" } }, options: {}, message: /has name "something-else", not "oh-my-opencode"/ },
    { name: "a release the mapping does not describe", install: {}, options: { mapping: { omo: "1.2.2", gitHead: GIT_HEAD } }, message: /mapping describes 1\.2\.2: its gitHead is not known here/ },
    { name: "none of the delegated skills installed", install: { files: { [`${SKILLS}/gamma/SKILL.md`]: "# gamma\n" } }, options: {}, message: /has none of the skills Thunderkit delegates to \(alpha, beta\)/ },
  ];
  for (const { name, install, options, message } of cases) {
    const run = scratch(install);
    try {
      const { tool, lines } = await lockTool(run.project, { omoPackage: run.wrapper, registry: SMALL, mapping: { omo: "1.2.3", gitHead: GIT_HEAD }, ...options });
      await assert.rejects(tool.execute({ consent: true }), message, name);
      assert.equal(existsSync(join(run.project, ".thunderkit")), false, name);
      assert.deepEqual(lines, [], name);
    } finally {
      run.done();
    }
  }
});
