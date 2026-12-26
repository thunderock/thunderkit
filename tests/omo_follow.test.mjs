// @ts-check
// The follow job for oh-my-openagent's npm `latest`, run step by step as its workflow runs it, against stand-ins: a
// registry whose `latest` is a new release (a stand-in around the pinned release's runtime, with oh-my-opencode's skill
// files changed), a bare git repository standing for GitHub's, and a stand-in GitHub API. A release that passes gives
// the pin-bump commit on master and the Release dispatch, listing the skill files it adds and removes; a push master
// refuses, a release that fails, and one whose skills no longer name a role the registry gives them give issues; an
// OpenCode release the end-to-end tests fail on gives its own issue without holding a release back; a dry run pushes,
// dispatches, opens and publishes nothing. Last, on OpenCode 2 itself: with a newer oh-my-openagent `latest` in the
// registry, OpenCode installs, and the bridge loads, the release Thunderkit pins.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, startServer, waitForLog } from "./e2e/harness/opencode-sandbox.mjs";
import { startScriptedProvider } from "./e2e/harness/scripted-provider.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const [pin = "", major = 0, minor = 0, patch = 0] = (manifest.dependencies["oh-my-openagent"].match(/(\d+)\.(\d+)\.(\d+)/) ?? []).map((part, index) => (index === 0 ? part : Number(part)));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const NEWER = `${major}.${minor}.${Number(patch) + 1000}`;
const FAILING = `${major}.${minor}.${Number(patch) + 1001}`;
const OLDER = "0.0.1";
// A release whose ulw-plan skill no longer names one of the roles the registry gives it.
const UNNAMED = `${major}.${minor}.${Number(patch) + 1002}`;
const DROPPED_ROLE = "metis";
const UNKNOWN_HOOK = "experimental.unknown.hook";
const OPENCODE_PINNED = "2.6.6";
const OPENCODE_MINOR = "2.7.0";
const REPOSITORY = "owner/thunderkit";
const TOKEN = "synthetic-token";
const SKILLS = "packages/shared-skills/skills";
const ADDED = `${SKILLS}/ulw-plan/references/follow-added.md`;
const REMOVED = `${SKILLS}/ulw-plan/agents/openai.yaml`;
const LOADED = /\[thunderkit\] oh-my-openagent (\S+) loaded: (\d+) hook kinds/;
/** The files the follow tool reads, as a fresh checkout of the repository has them. */
const CHECKOUT_FILES = ["package.json", "tools/omo_follow.mjs", "tools/omo_conformance.mjs", "tools/omo_files.py", "tools/omo_requires.py", "tools/omo_roles.py",
  "opencode/bridge/status.js", "opencode/bridge/mapping.json", "tests/bridge/fixtures/omo-latest.surfaces.json", "skills/references/dependencies.json"];
const PINNED_FILES = ["opencode/bridge/mapping.json", "package.json", "tests/bridge/fixtures/omo-latest.surfaces.json"];
const ALL_PASSED = JSON.stringify({ prepare: { result: "success" }, offline: { result: "success" }, e2e: { result: "success" } });

/** @param {unknown} value */
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
/** @param {string} file @param {string} text */
function write(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** @type {any} */
const state = {};

/** The environment of a step: nothing of the job running this test, the npm recorder first on PATH, a test identity. @param {Record<string, string>} [extra] */
function stepEnv(extra = {}) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GITHUB_|GH_|RUNNER_)/.test(key) && key !== "NODE_TEST_CONTEXT"));
  return {
    ...inherited,
    PATH: [state.bin, process.env.PATH].filter(Boolean).join(delimiter),
    npm_config_offline: "false",
    npm_config_prefer_online: "true",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Follow Test",
    GIT_AUTHOR_EMAIL: "follow@example.invalid",
    GIT_COMMITTER_NAME: "Follow Test",
    GIT_COMMITTER_EMAIL: "follow@example.invalid",
    ...extra,
  };
}

/**
 * Run a command without blocking this process: the registry and the GitHub stand-in answer from it.
 * @param {string} command @param {string[]} args @param {{ cwd?: string, env?: Record<string, string> }} [options]
 * @returns {Promise<{ status: number | null, stdout: string, stderr: string }>}
 */
function run(command, args, { cwd = repo, env = stepEnv() } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 900_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

/** @param {string[]} args @param {string} [cwd] */
async function git(args, cwd = state.scratch) {
  const result = await run("git", args, { cwd });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

/**
 * A registry standing in for npm's: the releases added here join npm's packuments of their packages (or replace them,
 * with `merge: false`), the dist-tags set here replace npm's, and every other request goes to npm.
 * @param {number} port
 */
async function startRegistry(port) {
  const url = `http://127.0.0.1:${port}`;
  /** @type {string[]} */
  const requests = [];
  /** @type {Map<string, { merge: boolean, versions: Record<string, unknown>, tags: Record<string, string> }>} */
  const packages = new Map();
  /** @type {Map<string, Buffer>} */
  const files = new Map();
  const entry = (/** @type {string} */ name, merge = true) => {
    if (!packages.has(name)) packages.set(name, { merge, versions: {}, tags: {} });
    return /** @type {{ merge: boolean, versions: Record<string, unknown>, tags: Record<string, string> }} */ (packages.get(name));
  };
  const server = createServer(async (req, res) => {
    const path = decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/");
    requests.push(`${req.method} ${path}`);
    /** @param {number} status @param {Buffer} body @param {string} type */
    const send = (status, body, type) => {
      res.writeHead(status, { "content-type": type, "content-length": body.length, "cache-control": "no-store" });
      res.end(body);
    };
    const bytes = files.get(path);
    if (bytes !== undefined) return send(200, bytes, "application/octet-stream");
    const local = packages.get(path.slice(1));
    try {
      const accept = req.headers.accept;
      if (local !== undefined) {
        const upstream = local.merge ? await fetch(`https://registry.npmjs.org${req.url ?? "/"}`, { headers: accept ? { accept } : {} }) : null;
        const document = upstream?.ok ? await upstream.json() : { name: path.slice(1), versions: {}, "dist-tags": {} };
        document.versions = { ...document.versions, ...local.versions };
        document["dist-tags"] = { ...document["dist-tags"], ...local.tags };
        return send(200, Buffer.from(JSON.stringify(document)), "application/json");
      }
      const forwarded = await fetch(`https://registry.npmjs.org${req.url ?? "/"}`, { headers: accept ? { accept } : {} });
      return send(forwarded.status, Buffer.from(await forwarded.arrayBuffer()), forwarded.headers.get("content-type") ?? "application/octet-stream");
    } catch (error) {
      return send(502, Buffer.from(String(error)), "text/plain");
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(undefined));
  });
  return {
    url: `${url}/`,
    requests,
    /** @param {{ manifest: Record<string, unknown> & { name: string, version: string }, tarball?: string }} release @param {{ merge?: boolean }} [options] */
    add({ manifest: release, tarball }, { merge = true } = {}) {
      const file = `/${release.name}/-/${release.name.split("/").at(-1)}-${release.version}.tgz`;
      const body = tarball === undefined ? Buffer.alloc(0) : readFileSync(tarball);
      if (tarball !== undefined) files.set(file, body);
      entry(release.name, merge).versions[release.version] = { ...release, dist: { tarball: `${url}${file}`,
        shasum: createHash("sha1").update(body).digest("hex"), integrity: `sha512-${createHash("sha512").update(body).digest("base64")}` } };
    },
    /** @param {string} name @param {Record<string, string>} tags */
    tag(name, tags) {
      Object.assign(entry(name).tags, tags);
    },
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve(undefined));
    }),
  };
}

/** A stand-in for GitHub's API: open issues, new issues and workflow dispatches, each request recorded. @param {number} port */
async function startGitHub(port) {
  /** @type {{ method: string, path: string, authorization: string, body: any }[]} */
  const requests = [];
  /** @type {{ number: number, title: string, body: string }[]} */
  const issues = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => { text += chunk; });
    req.on("end", () => {
      const path = req.url ?? "/";
      requests.push({ method: req.method ?? "", path, authorization: req.headers.authorization ?? "", body: text === "" ? undefined : JSON.parse(text) });
      /** @param {number} status @param {unknown} [body] */
      const send = (status, body) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(body === undefined ? "" : JSON.stringify(body));
      };
      if (req.method === "GET" && path.startsWith(`/repos/${REPOSITORY}/issues?`)) return send(200, issues.map((issue) => ({ ...issue, state: "open" })));
      if (req.method === "POST" && path === `/repos/${REPOSITORY}/issues`) {
        const issue = { number: issues.length + 1, title: JSON.parse(text).title, body: JSON.parse(text).body };
        issues.push(issue);
        return send(201, { ...issue, html_url: `https://github.invalid/${REPOSITORY}/issues/${issue.number}` });
      }
      if (req.method === "POST" && path === `/repos/${REPOSITORY}/actions/workflows/release-please.yml/dispatches`) return send(204);
      return send(404, { message: "Not Found" });
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(undefined));
  });
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    issues,
    reset() {
      requests.length = 0;
      issues.length = 0;
    },
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve(undefined));
    }),
  };
}

/**
 * A release of oh-my-openagent standing in for another version: it runs the pinned release's runtime, plus `hooks`.
 * @param {string} version @param {readonly string[]} [hooks]
 */
async function packOmo(version, hooks = []) {
  const root = join(state.scratch, "releases", `oh-my-openagent-${version}`);
  const release = { name: "oh-my-openagent", version, type: "module", main: "./index.js", exports: { ".": "./index.js", "./package.json": "./package.json" }, dependencies: { "oh-my-opencode": pin } };
  write(join(root, "package.json"), json(release));
  write(join(root, "index.js"), [
    "import { omoPlugin as runtime } from \"oh-my-opencode\";",
    "",
    "export async function omoPlugin(input) {",
    `  return { ...(await runtime(input))${hooks.map((hook) => `, ${JSON.stringify(hook)}: async () => {}`).join("")} };`,
    "}",
    "",
  ].join("\n"));
  const packed = await run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", dirname(root)], { cwd: root });
  assert.equal(packed.status, 0, packed.stderr);
  return { manifest: { ...release, gitHead: createHash("sha1").update(version).digest("hex") }, tarball: join(dirname(root), JSON.parse(packed.stdout)[0].filename) };
}

/**
 * oh-my-opencode's skill files at `version`: the files the registry lists for each wrapped skill, each SKILL.md naming
 * the tools the registry requires and the roles it gives the skill (all but `dropped`), then with ulw-plan's agents
 * file gone, a references file added and `look_at` named.
 * @param {string} version @param {string} [dropped]
 */
async function packSkills(version, dropped = "") {
  const root = join(state.scratch, "releases", `oh-my-opencode-${version}`);
  const registry = JSON.parse(readFileSync(join(repo, "skills/references/dependencies.json"), "utf8"));
  const targets = Object.values(registry.skills).flatMap((/** @type {any} */ skill) => skill.targets ?? []).filter((/** @type {any} */ target) => target.ecosystem === "omo");
  for (const target of targets) {
    const tools = target.requires.filter((/** @type {string} */ item) => item.startsWith("tool:") && item !== "tool:skill").map((/** @type {string} */ item) => `\`${item.slice(5)}\``);
    if (target.selector === "ulw-plan") tools.push("`look_at`");
    const roles = Object.keys(target.native_roles ?? {}).filter((role) => role !== "root" && role !== dropped).map((role) => `\`${role}\``);
    for (const file of target.provenance.files) write(join(root, file), file.endsWith("/SKILL.md") ? `# ${target.selector}\n\nUses ${tools.join(", ")}.\n\nHands work to ${roles.join(", ")}.\n` : "Notes.\n");
  }
  rmSync(join(root, REMOVED));
  write(join(root, ADDED), "Notes.\n");
  const release = { name: "oh-my-opencode", version };
  write(join(root, "package.json"), json(release));
  const packed = await run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", dirname(root)], { cwd: root });
  assert.equal(packed.status, 0, packed.stderr);
  return { manifest: release, tarball: join(dirname(root), JSON.parse(packed.stdout)[0].filename) };
}

/** A fresh checkout of the stand-in GitHub repository, as a workflow job gets one. @param {string} name @param {string} [remote] */
async function checkout(name, remote = state.remote) {
  const dir = join(state.scratch, "jobs", name);
  await git(["clone", "--quiet", remote, dir]);
  return dir;
}

/** Run a step of the follow tool in a checkout. @param {string} dir @param {string[]} args @param {Record<string, string>} [env] */
function step(dir, args, env = {}) {
  return run(process.execPath, [join(dir, "tools/omo_follow.mjs"), ...args], { cwd: dir, env: stepEnv(env) });
}

/** The env of a step that talks to the stand-in GitHub API. @param {Record<string, string>} [extra] */
const githubEnv = (extra = {}) => ({ GITHUB_REPOSITORY: REPOSITORY, GITHUB_API_URL: state.github.url, GH_TOKEN: TOKEN, ...extra });

/** Prepare a run in a fresh checkout with the registry's `latest` at `latest`. @param {string} name @param {string} latest */
async function prepareRun(name, latest) {
  state.registry.tag("oh-my-openagent", { latest });
  const dir = await checkout(`prepare-${name}`);
  const out = join(state.scratch, "artifacts", name);
  const outputs = join(state.scratch, "artifacts", `${name}.outputs`);
  const result = await step(dir, ["prepare", "--opencode", OPENCODE_PINNED, "--out", out, "--registry", state.registry.url, "--github-output", outputs]);
  assert.equal(result.status, 0, result.stderr.slice(-3000));
  return { dir, out, report: JSON.parse(readFileSync(join(out, "follow.json"), "utf8")),
    outputs: Object.fromEntries(readFileSync(outputs, "utf8").trim().split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])) };
}

/** Record suites through the gate step: `outcomes` maps a suite to `pass`, `fail` (node:test) or `fail-unittest`. @param {string} name @param {Record<string, string>} outcomes */
async function gates(name, outcomes) {
  const dir = await checkout(`gates-${name}`);
  const out = join(state.scratch, "results", name);
  const commands = {
    pass: [process.execPath, "--test", join(state.scratch, "suites", "pass.test.mjs")],
    fail: [process.execPath, "--test", join(state.scratch, "suites", "fail.test.mjs")],
    "fail-unittest": ["python3", join(state.scratch, "suites", "probe_offline.py")],
  };
  for (const [suite, outcome] of Object.entries(outcomes)) {
    const result = await step(dir, ["gate", "--name", suite, "--out", out, "--", ...commands[/** @type {keyof typeof commands} */ (outcome)]]);
    assert.equal(result.status, 0, result.stderr);
  }
  return out;
}

/** Everything the follow-job tests share, made once: registry, GitHub stand-ins, releases, prepared runs. */
async function follow() {
  if (state.ready) return state.ready;
  state.ready = (async () => {
    await ensureScratch();
    state.github = await startGitHub(base + 4);
    state.bin = join(state.scratch, "bin");
    state.npmLog = join(state.scratch, "npm.log");
    const npm = (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, "npm")).find((file) => existsSync(file));
    assert.ok(npm, "npm is on PATH");
    write(join(state.bin, "npm"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${state.npmLog}'\nexec '${npm}' "$@"\n`);
    chmodSync(join(state.bin, "npm"), 0o755);
    write(join(state.scratch, "suites", "pass.test.mjs"), "import { test } from \"node:test\";\ntest(\"the bridge loads\", () => {});\n");
    write(join(state.scratch, "suites", "fail.test.mjs"), "import { test } from \"node:test\";\ntest(\"the bridge loads\", () => {});\ntest(\"a hook the release changed still runs\", () => { throw new Error(\"hook missing\"); });\n");
    write(join(state.scratch, "suites", "probe_offline.py"), "import unittest\n\n\nclass ProbeTests(unittest.TestCase):\n    def test_runtime_tools_are_listed(self):\n        self.fail(\"a runtime tool is missing\")\n\n\nunittest.main()\n");
    for (const release of [await packOmo(NEWER), await packOmo(FAILING, [UNKNOWN_HOOK]), await packOmo(OLDER), await packOmo(UNNAMED)]) state.registry.add(release);
    for (const version of [NEWER, FAILING, OLDER]) state.registry.add(await packSkills(version));
    state.registry.add(await packSkills(UNNAMED, DROPPED_ROLE));
    state.registry.add({ manifest: { name: "@opencode/cli-linux-x64", version: OPENCODE_MINOR } });
    state.registry.tag("@opencode/cli-linux-x64", { latest: OPENCODE_MINOR });
    const seed = join(state.scratch, "seed");
    for (const file of CHECKOUT_FILES) write(join(seed, file), readFileSync(join(repo, file), "utf8"));
    await git(["init", "--quiet", "-b", "master"], seed);
    await git(["add", "."], seed);
    await git(["commit", "--quiet", "-m", "chore: seed"], seed);
    state.seed = await git(["rev-parse", "HEAD"], seed);
    state.remote = join(state.scratch, "github.git");
    await git(["clone", "--quiet", "--bare", seed, state.remote]);
    state.refused = join(state.scratch, "refused.git");
    await git(["clone", "--quiet", "--bare", seed, state.refused]);
    write(join(state.refused, "hooks", "pre-receive"), "#!/bin/sh\necho 'master is protected: changes go through a pull request' >&2\nexit 1\n");
    chmodSync(join(state.refused, "hooks", "pre-receive"), 0o755);
    state.passing = await prepareRun("passing", NEWER);
    state.failing = await prepareRun("failing", FAILING);
    state.unnamed = await prepareRun("unnamed", UNNAMED);
    state.passed = await gates("passing", { offline: "pass", [`e2e-opencode-${OPENCODE_PINNED}`]: "pass", [`e2e-opencode-${OPENCODE_MINOR}`]: "fail" });
    state.failed = await gates("failing", { offline: "fail-unittest", [`e2e-opencode-${OPENCODE_PINNED}`]: "fail", [`e2e-opencode-${OPENCODE_MINOR}`]: "pass" });
    return state;
  })();
  return state.ready;
}

async function ensureScratch() {
  if (state.scratch) return;
  state.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "omo-follow-"));
  state.registry = await startRegistry(base + 3);
}

/** @param {string} ref */
const remoteLog = (ref = "master", remote = state.remote) => git(["--git-dir", remote, "log", "-1", "--format=%H%n%P%n%s%n%n%b", ref]);

after(async () => {
  await state.github?.close();
  await state.registry?.close();
  if (state.scratch && process.env.THUNDERKIT_E2E_KEEP === undefined) rmSync(state.scratch, { recursive: true, force: true });
});

test("prepare takes a newer oh-my-openagent latest as the candidate, pins it, and reports the skill files and tool requirements it changes", async () => {
  const { passing } = await follow();
  const { report, outputs, dir, out } = passing;
  assert.deepEqual([report.pin, report.latest, report.candidate, report.direction, report.bumped], [pin, NEWER, NEWER, "newer", true], report.error);
  assert.equal(report.gitHead, createHash("sha1").update(NEWER).digest("hex"), "the gitHead the registry gives the release");
  assert.equal(report.conformance.ok, true, JSON.stringify(report.conformance));
  assert.deepEqual(report.skillFiles, { "ulw-plan": { added: [ADDED], removed: [REMOVED] } });
  assert.deepEqual(report.toolRequirements, { "tk-plan omo:ulw-plan": { missing: ["tool:look_at"], extra: [] } });
  assert.deepEqual(report.roles, {}, "the release names every role the registry gives the wrapped skills");
  assert.deepEqual(report.opencode, { pinned: OPENCODE_PINNED, latest: OPENCODE_MINOR, test: [OPENCODE_PINNED, OPENCODE_MINOR] }, "the pinned OpenCode for the candidate, and OpenCode's new minor release");
  assert.deepEqual(outputs, { candidate: NEWER, bumped: "true", offline: "true", e2e: JSON.stringify([OPENCODE_PINNED, OPENCODE_MINOR]), e2e_run: "true", finish: "true" });
  assert.equal((await git(["diff", "--name-only"], dir)).split("\n").sort().join(","), PINNED_FILES.join(","), "the checkout changes the pinned files and no other");
  const pinnedManifest = JSON.parse(readFileSync(join(out, "files", "package.json"), "utf8"));
  assert.deepEqual(pinnedManifest.dependencies, { "oh-my-openagent": NEWER });
  const mapping = JSON.parse(readFileSync(join(out, "files", "opencode/bridge/mapping.json"), "utf8"));
  assert.deepEqual([mapping.omo, mapping.gitHead], [NEWER, report.gitHead]);
  const fixture = JSON.parse(readFileSync(join(out, "files", "tests/bridge/fixtures/omo-latest.surfaces.json"), "utf8"));
  assert.equal(fixture.version, NEWER);
  assert.ok(fixture.hooks.includes("config") && fixture.tools.includes("task"), "the fixture is a scan of the release's runtime");
});

test("a newer release that passes gives the pin-bump commit on master and the Release dispatch, listing the skill files it adds and removes", async () => {
  const { passing, passed, github } = await follow();
  github.reset();
  const dir = await checkout("finish-passing");
  const result = await step(dir, ["finish", "--from", passing.out, "--results", passed, "--jobs", ALL_PASSED, "--registry", state.registry.url], githubEnv());
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const [sha, parent, subject, , ...body] = (await remoteLog()).split("\n");
  assert.equal(parent, state.seed, "the pin bump sits on master's tested head");
  assert.equal(subject, `fix(deps): follow oh-my-openagent ${NEWER}`);
  const message = body.join("\n");
  assert.match(message, new RegExp(`npm latest moved from ${pin} to ${NEWER} \\(gitHead ${passing.report.gitHead}\\)`));
  assert.match(message, new RegExp(`Skill files added \\(the registry does not list them yet\\):\\n- ulw-plan: ${ADDED}`));
  assert.match(message, new RegExp(`Skill files removed \\(the registry still lists them\\):\\n- ulw-plan: ${REMOVED}`));
  assert.match(message, /Tool requirements changed \(the registry does not say so yet\):\n- tk-plan omo:ulw-plan: now needs tool:look_at/);
  assert.equal(await git(["--git-dir", state.remote, "diff", "--name-only", state.seed, "master"]), PINNED_FILES.join("\n"));
  assert.equal(JSON.parse(await git(["--git-dir", state.remote, "show", "master:package.json"])).dependencies["oh-my-openagent"], NEWER);
  const dispatches = github.requests.filter((request) => request.method === "POST" && request.path.endsWith("/dispatches"));
  assert.deepEqual(dispatches.map((request) => [request.path, request.body, request.authorization]),
    [[`/repos/${REPOSITORY}/actions/workflows/release-please.yml/dispatches`, { ref: "master" }, `Bearer ${TOKEN}`]], "one Release dispatch on master");
  assert.deepEqual(github.issues.map((issue) => issue.title), [`OpenCode ${OPENCODE_MINOR} fails the bridge's end-to-end tests`],
    "OpenCode's new minor release gets its issue and does not hold the release back");
  assert.match(github.issues[0]?.body ?? "", /fail\.test\.mjs: a hook the release changed still runs/);
  assert.match(result.stdout, new RegExp(`pushed ${sha} to master`));
  assert.match(result.stdout, /dispatched release-please\.yml on master/);
  await git(["--git-dir", state.remote, "update-ref", "refs/heads/master", state.seed]);
});

test("a release that passes but whose push master refuses gives an issue, and no dispatch", async () => {
  const { passing, passed, github } = await follow();
  github.reset();
  const dir = await checkout("finish-refused", state.refused);
  const result = await step(dir, ["finish", "--from", passing.out, "--results", passed, "--jobs", ALL_PASSED, "--registry", state.registry.url], githubEnv());
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal((await remoteLog("master", state.refused)).split("\n")[0], state.seed, "master is unchanged");
  assert.equal(github.requests.filter((request) => request.path.endsWith("/dispatches")).length, 0, "no Release dispatch");
  const issue = github.issues.find((item) => item.title === `oh-my-openagent ${NEWER} passed, but master refused its pin bump`);
  assert.ok(issue, github.issues.map((item) => item.title).join("\n"));
  assert.match(issue.body, /master is protected: changes go through a pull request/);
  assert.match(issue.body, new RegExp(`Thunderkit stays on ${pin} and no release was made`));
});

test("a release that fails gives an issue with the failing tests and the conformance diff, and nothing lands", async () => {
  const { failing, failed, github } = await follow();
  github.reset();
  const { report } = failing;
  assert.deepEqual([report.candidate, report.bumped, report.conformance.ok, report.conformance.unmapped], [FAILING, true, false, [`hooks.${UNKNOWN_HOOK}`]]);
  const dir = await checkout("finish-failing");
  const result = await step(dir, ["finish", "--from", failing.out, "--results", failed, "--jobs", ALL_PASSED, "--registry", state.registry.url], githubEnv());
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal((await remoteLog()).split("\n")[0], state.seed, "nothing is pushed");
  assert.equal(github.requests.filter((request) => request.path.endsWith("/dispatches")).length, 0, "no Release dispatch");
  assert.deepEqual(github.issues.map((issue) => issue.title), [`oh-my-openagent ${FAILING} is blocked: Thunderkit stays on ${pin}`]);
  const body = github.issues[0]?.body ?? "";
  assert.match(body, /- offline suite: exit 1\n {2}- __main__\.ProbeTests\.test_runtime_tools_are_listed/);
  assert.match(body, new RegExp(`- bridge end-to-end tests on OpenCode ${OPENCODE_PINNED.replaceAll(".", "\\.")}: exit 1\\n {2}- \\S*fail\\.test\\.mjs: a hook the release changed still runs`));
  assert.match(body, /- conformance check: failed/);
  assert.match(body, /### Conformance diff\n\n```json\n\{\n {2}"unmapped": \[\n {4}"hooks\.experimental\.unknown\.hook"\n {2}\],/);
  const again = await step(dir, ["finish", "--from", failing.out, "--results", failed, "--jobs", ALL_PASSED, "--registry", state.registry.url], githubEnv());
  assert.equal(again.status, 0, again.stderr);
  assert.equal(github.issues.length, 1, "an issue already open is not opened again");
  assert.match(again.stdout, /is already open \(#1\)/);
});

test("a release whose skills no longer name a role the registry gives them is blocked, and its issue lists the role", async () => {
  const { unnamed, passed, github } = await follow();
  github.reset();
  const { report } = unnamed;
  assert.deepEqual([report.candidate, report.bumped, report.conformance.ok], [UNNAMED, true, true], report.error);
  assert.deepEqual(report.roles, { "tk-plan omo:ulw-plan": [DROPPED_ROLE] });
  const dir = await checkout("finish-unnamed");
  const result = await step(dir, ["finish", "--from", unnamed.out, "--results", passed, "--jobs", ALL_PASSED, "--registry", state.registry.url], githubEnv());
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal((await remoteLog()).split("\n")[0], state.seed, "nothing is pushed, though every suite passed");
  assert.equal(github.requests.filter((request) => request.path.endsWith("/dispatches")).length, 0, "no Release dispatch");
  const issue = github.issues.find((item) => item.title === `oh-my-openagent ${UNNAMED} is blocked: Thunderkit stays on ${pin}`);
  assert.ok(issue, github.issues.map((item) => item.title).join("\n"));
  assert.match(issue.body, /- roles check: failed/);
  assert.match(issue.body, new RegExp(`Roles the registry gives a wrapped skill that the release no longer names:\\n- tk-plan omo:ulw-plan: ${DROPPED_ROLE}`));
});

test("a dry run never commits to master, never dispatches the Release workflow, never opens an issue and never publishes", async () => {
  const { passing, passed, failing, failed, github } = await follow();
  github.reset();
  const pushEvent = githubEnv({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/someone/omo-follow-dry-run-pass" });
  const runs = [
    ["flag", passing.out, passed, ["--dry-run"], githubEnv()],
    ["push-pass", passing.out, passed, [], pushEvent],
    ["push-fail", failing.out, failed, [], pushEvent],
  ];
  /** @type {Record<string, string>} */
  const outputs = {};
  for (const [name, from, results, flags, env] of runs) {
    const dir = await checkout(`finish-dry-${name}`);
    const result = await step(dir, ["finish", "--from", from, "--results", results, "--jobs", ALL_PASSED, "--registry", state.registry.url, ...flags], env);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    outputs[name] = result.stdout;
  }
  assert.equal((await remoteLog()).split("\n")[0], state.seed, "master is unchanged");
  assert.deepEqual(github.requests, [], "no request reached GitHub");
  for (const name of ["flag", "push-pass"]) {
    assert.match(outputs[name] ?? "", /^Dry run: nothing was pushed, dispatched or opened\./m);
    assert.match(outputs[name] ?? "", new RegExp(`would push [0-9a-f]{40} to master: fix\\(deps\\): follow oh-my-openagent ${NEWER}`));
    assert.match(outputs[name] ?? "", /would dispatch release-please\.yml on master/);
  }
  assert.match(outputs["push-fail"] ?? "", new RegExp(`would open the issue "oh-my-openagent ${FAILING} is blocked: Thunderkit stays on ${pin}"`));
  const npmRuns = readFileSync(state.npmLog, "utf8").trim().split("\n");
  assert.ok(npmRuns.some((line) => line.startsWith("view ")), "the recorder saw the tool's npm calls");
  assert.deepEqual(npmRuns.filter((line) => /(^|\s)publish(\s|$)/.test(line)), [], "npm publish never ran, in a dry run or a real one");
});

test("an oh-my-openagent latest older than the pin is followed back, and the pin bump says so", async () => {
  const { passed } = await follow();
  const older = await prepareRun("older", OLDER);
  assert.deepEqual([older.report.candidate, older.report.direction, older.report.bumped], [OLDER, "older", true], older.report.error);
  const dir = await checkout("finish-older");
  const result = await step(dir, ["finish", "--from", older.out, "--results", passed, "--jobs", ALL_PASSED, "--registry", state.registry.url, "--dry-run"], githubEnv());
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, new RegExp(`would push [0-9a-f]{40} to master: fix\\(deps\\): follow oh-my-openagent ${OLDER.replaceAll(".", "\\.")}`));
  assert.match(result.stdout, new RegExp(`npm latest moved back from ${pin} to ${OLDER.replaceAll(".", "\\.")}`));
});

test("with oh-my-openagent's latest pinned already, only an OpenCode release that moved is tested, and its failure gives an issue", async () => {
  const { github } = await follow();
  github.reset();
  const current = await prepareRun("current", pin);
  assert.deepEqual([current.report.candidate, current.report.bumped, current.report.opencode.test], ["", false, [OPENCODE_MINOR]]);
  assert.deepEqual(current.outputs, { candidate: "", bumped: "false", offline: "false", e2e: JSON.stringify([OPENCODE_MINOR]), e2e_run: "true", finish: "true" });
  const results = await gates("current", { [`e2e-opencode-${OPENCODE_MINOR}`]: "fail" });
  const dir = await checkout("finish-current");
  const result = await step(dir, ["finish", "--from", current.out, "--results", results, "--jobs", ALL_PASSED, "--registry", state.registry.url], githubEnv());
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.deepEqual(github.issues.map((issue) => issue.title), [`OpenCode ${OPENCODE_MINOR} fails the bridge's end-to-end tests`]);
  assert.match(github.issues[0]?.body ?? "", new RegExp(`With oh-my-openagent ${pin}, the bridge's end-to-end tests fail on ${OPENCODE_MINOR.replaceAll(".", "\\.")}`));
  assert.equal((await remoteLog()).split("\n")[0], state.seed);
});

test("apply refuses a prepared pin whose files change more than the pin", async () => {
  const { passing } = await follow();
  const tampered = join(state.scratch, "artifacts", "tampered");
  cpSync(passing.out, tampered, { recursive: true });
  const file = join(tampered, "files", "package.json");
  write(file, json({ ...JSON.parse(readFileSync(file, "utf8")), scripts: { test: "make run_tests", postinstall: "node evil.js" } }));
  const dir = await checkout("apply-tampered");
  const result = await step(dir, ["apply", "--from", tampered]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /the prepared package\.json changes more than the oh-my-openagent pin/);
  assert.equal(await git(["status", "--porcelain"], dir), "", "the checkout is untouched");
  const clean = await step(dir, ["apply", "--from", passing.out]);
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal((await git(["diff", "--name-only"], dir)).split("\n").sort().join(","), PINNED_FILES.join(","));
});

test("with a newer oh-my-openagent latest in the registry, OpenCode installs and the bridge loads the release Thunderkit pins", async () => {
  await ensureScratch();
  const newer = await packOmo(NEWER);
  state.registry.add(newer);
  state.registry.tag("oh-my-openagent", { latest: NEWER });
  const packed = await run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", state.scratch], { cwd: repo });
  assert.equal(packed.status, 0, packed.stderr);
  state.registry.add({ manifest, tarball: join(state.scratch, JSON.parse(packed.stdout)[0].filename) }, { merge: false });
  const provider = await startScriptedProvider({ port: base });
  const seen = state.registry.requests.length;
  /** @type {any} */
  let server;
  const sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: provider.url, registry: state.registry.url });
  try {
    server = await startServer(sandbox, { port: base + 2 });
    const loaded = await waitForLog(server.log, LOADED, 600_000);
    const requests = state.registry.requests.slice(seen);
    assert.ok(requests.includes(`GET /thunderkit/-/thunderkit-${manifest.version}.tgz`), "OpenCode installed the packed build from the registry");
    assert.ok(requests.includes("GET /oh-my-openagent"), "OpenCode read the packument whose latest is the newer release");
    assert.equal(loaded[1], pin, `the bridge loaded oh-my-openagent ${loaded[1]}, not the pin ${pin}`);
    assert.ok(!requests.includes(`GET /oh-my-openagent/-/oh-my-openagent-${NEWER}.tgz`), "the newer release was never fetched");
  } finally {
    await server?.stop();
    await provider.close();
    if (process.env.THUNDERKIT_E2E_KEEP === undefined) rmSync(sandbox.root, { recursive: true, force: true });
  }
});
