#!/usr/bin/env node
// @ts-check
// Follow oh-my-openagent's npm `latest`. The omo-follow workflow runs these steps in order:
//   prepare  reads the pinned release and the registry's `latest`, and OpenCode 2's `latest` beside the version CI pins;
//            a `latest` other than the pin is the candidate: it is pinned in this checkout (package.json, the bridge's
//            mapping with the gitHead the registry gives the release, the scan fixture) and reported on: the
//            conformance check, the files added to or removed from the wrapped oh-my-openagent skills, the tool
//            requirements that changed, and the roles the registry gives those skills that the release no longer
//            names (any such role fails the candidate, as a failed check does). The pinned files and the report go to
//            `--out` for the jobs after it.
//   apply    writes a prepared pin into this checkout, refusing files that change anything but the pin.
//   gate     runs one suite and records its exit status, its failing tests and its last lines.
//   finish   lands a candidate whose every check passed (the pin-bump commit pushed to master, then the Release
//            workflow dispatched on master) or opens an issue: for a candidate that failed, a push master refused or a
//            dispatch GitHub refused, and for an OpenCode release the bridge's end-to-end tests fail on (that one does
//            not hold a candidate back: the pinned OpenCode decides). A dry run, and on GitHub every run other than a
//            schedule or a dispatch on master, prints what it would do and pushes, dispatches and opens nothing.
// The job never publishes: the Release workflow does, under its own identity.
// usage: node tools/omo_follow.mjs prepare --opencode <pinned OpenCode> --out <dir> [--registry <url>] [--github-output <file>]
//        node tools/omo_follow.mjs apply --from <dir>
//        node tools/omo_follow.mjs gate --name <suite> --out <dir> -- <command...>
//        node tools/omo_follow.mjs finish --from <dir> --results <dir> [--jobs <json>] [--dry-run] [--registry <url>]
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { check, pin as pinMapping, registryGitHead, scan } from "./omo_conformance.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const PACKAGE = "oh-my-openagent";
const RUNTIME = "oh-my-opencode";
const OPENCODE = "@opencode/cli-linux-x64";
const RELEASE_WORKFLOW = "release-please.yml";
const BRANCH = "master";
const MANIFEST = "package.json";
const MAPPING = "opencode/bridge/mapping.json";
const FIXTURE = "tests/bridge/fixtures/omo-latest.surfaces.json";
/** The files a pin bump changes, and nothing else. */
export const PINNED_FILES = [MANIFEST, MAPPING, FIXTURE];
const VERSION = /^\d+\.\d+\.\d+$/;
const GIT_HEAD = /^[0-9a-f]{40}$/;
const NAME = /^[A-Za-z0-9_.-]+$/;
const OFFLINE = "offline";
/** @param {string} version */
export const e2eSuite = (version) => `e2e-opencode-${version}`;

/** @typedef {{ name: string, command: string, status: number | null, failing: string[], tail: string, note?: string }} Gate */
/** @typedef {{ pinned: string, latest: string, test: string[] }} Hosts */
/** @typedef {{ package: string, pin: string, latest: string, candidate: string, direction: string, opencode: Hosts, bumped: boolean, error?: string, gitHead?: string, conformance?: ReturnType<typeof check>, skillFiles?: Record<string, { added: string[], removed: string[] }>, toolRequirements?: Record<string, { missing: string[], extra: string[] }>, roles?: Record<string, string[]> }} Report */

/** @param {{ registry?: string }} options */
const registryArgs = ({ registry }) => (registry === undefined ? [] : ["--registry", registry]);
/** @param {string[]} args */
const npm = (args) => execFileSync("npm", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
/** @param {unknown} value */
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

/** @param {string} left @param {string} right */
export function compareVersions(left, right) {
  const [a, b] = [left, right].map((version) => version.split(".").map(Number));
  for (let index = 0; index < 3; index += 1) if (a[index] !== b[index]) return (a[index] ?? 0) < (b[index] ?? 0) ? -1 : 1;
  return 0;
}

/** The oh-my-openagent release the checkout pins. @param {string} [root] */
export function pinned(root = ROOT) {
  return JSON.parse(readFileSync(join(root, MANIFEST), "utf8")).dependencies[PACKAGE];
}

/**
 * The pin, the registry's `latest` and the candidate (a `latest` other than the pin, newer or older), and the OpenCode
 * releases whose end-to-end tests the run needs: the pinned one for a candidate, and OpenCode's `latest` when it moved.
 * @param {{ opencode: string, registry?: string }} options
 */
export function resolve({ opencode, registry }) {
  const pin = pinned();
  const latest = npm(["view", `${PACKAGE}@latest`, "version", ...registryArgs({ registry })]);
  const opencodeLatest = npm(["view", `${OPENCODE}@latest`, "version", ...registryArgs({ registry })]);
  for (const [what, value] of [["the pin", pin], [`${PACKAGE} latest`, latest], [`${OPENCODE} latest`, opencodeLatest], ["the pinned OpenCode", opencode]]) {
    if (!VERSION.test(value ?? "")) throw new Error(`${what} is not a release version: ${JSON.stringify(value)}`);
  }
  const candidate = latest === pin ? "" : latest;
  const direction = candidate === "" ? "" : compareVersions(candidate, pin) > 0 ? "newer" : "older";
  return { package: PACKAGE, pin, latest, candidate, direction, opencode: { pinned: opencode, latest: opencodeLatest, test: /** @type {string[]} */ ([]) } };
}

/**
 * The files the release's runtime package adds to or removes from each wrapped skill, the tool requirements that
 * changed, and the roles the registry gives each wrapped skill that no file of the skill names any longer, against the
 * registry (`tools/omo_files.py --check`, `tools/omo_requires.py --check`, `tools/omo_roles.py --check`).
 * @param {string} version @param {{ registry?: string }} options
 */
function skillChanges(version, options) {
  const dir = mkdtempSync(join(tmpdir(), "omo-follow-"));
  try {
    const packed = JSON.parse(npm(["pack", `${RUNTIME}@${version}`, "--json", "--ignore-scripts", "--pack-destination", dir, ...registryArgs(options)]));
    execFileSync("tar", ["-xzf", join(dir, packed[0].filename), "-C", dir]);
    /** @param {string} tool */
    const run = (tool) => {
      const result = spawnSync("python3", [join(ROOT, "tools", tool), join(dir, "package"), "--check"], { encoding: "utf8" });
      if (result.status !== 0 && result.status !== 1) throw new Error(`${tool} failed: ${result.stderr.trim()}`);
      return JSON.parse(result.stdout);
    };
    return { files: run("omo_files.py"), tools: run("omo_requires.py"), roles: run("omo_roles.py") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Pin `version` in the checkout: the dependency, the mapping's release and gitHead, and the scan fixture.
 * @param {string} version @param {{ registry?: string }} options
 */
function bump(version, options) {
  const file = join(ROOT, MANIFEST);
  const text = readFileSync(file, "utf8");
  const manifest = JSON.parse(text);
  if (json(manifest) !== text) throw new Error(`${MANIFEST} is not laid out as the bump writes it back`);
  manifest.dependencies[PACKAGE] = version;
  writeFileSync(file, json(manifest));
  const { gitHead } = pinMapping(join(ROOT, MAPPING), version, options);
  const mapping = JSON.parse(readFileSync(join(ROOT, MAPPING), "utf8"));
  const surfaces = scan(version, { ...options, also: Object.keys(mapping.unscannedClient ?? {}) });
  const { named: _named, ...fixture } = surfaces;
  writeFileSync(join(ROOT, FIXTURE), json(fixture));
  const skills = skillChanges(version, options);
  return { gitHead, conformance: check(mapping, surfaces, { gitHead }), skillFiles: skills.files, toolRequirements: skills.tools, roles: skills.roles };
}

/**
 * Resolve, pin a candidate and copy the pinned files and the report to `out`. A candidate that cannot be pinned is
 * recorded (`error`), not thrown: finish opens its issue.
 * @param {{ opencode: string, out: string, registry?: string }} options @returns {Report}
 */
export function prepare({ opencode, out, registry }) {
  const resolved = resolve({ opencode, registry });
  /** @type {Report} */
  const report = { ...resolved, bumped: false };
  if (resolved.candidate !== "") {
    try {
      Object.assign(report, bump(resolved.candidate, registry === undefined ? {} : { registry }), { bumped: true });
    } catch (error) {
      report.error = error instanceof Error ? error.message : String(error);
    }
  }
  const moved = resolved.opencode.latest !== opencode;
  report.opencode.test = [...(report.bumped ? [opencode] : []), ...(moved ? [resolved.opencode.latest] : [])];
  mkdirSync(join(out, "files"), { recursive: true });
  if (report.bumped) {
    for (const file of PINNED_FILES) {
      mkdirSync(dirname(join(out, "files", file)), { recursive: true });
      copyFileSync(join(ROOT, file), join(out, "files", file));
    }
  }
  writeFileSync(join(out, "follow.json"), json(report));
  return report;
}

/** The GitHub step outputs of a prepared run. @param {Report} report */
export function outputs(report) {
  return {
    candidate: report.candidate,
    bumped: String(report.bumped),
    offline: String(report.bumped),
    e2e: JSON.stringify(report.opencode.test.length > 0 ? report.opencode.test : [report.opencode.pinned]),
    e2e_run: String(report.opencode.test.length > 0),
    finish: String(report.candidate !== "" || report.opencode.test.length > 0),
  };
}

/** @param {string} from @returns {Report} */
function readReport(from) {
  const report = JSON.parse(readFileSync(join(from, "follow.json"), "utf8"));
  if (report.package !== PACKAGE || !VERSION.test(report.pin) || !VERSION.test(report.opencode?.pinned ?? "")
      || (report.candidate !== "" && !VERSION.test(report.candidate)) || (report.bumped && !GIT_HEAD.test(report.gitHead ?? ""))) {
    throw new Error(`${join(from, "follow.json")} is not a prepared report`);
  }
  return report;
}

/**
 * Write a prepared pin into the checkout. package.json may change only the oh-my-openagent dependency, the mapping only
 * its release and gitHead, and the fixture must be a scan of that release; anything else is refused.
 * @param {{ from: string }} options
 */
export function apply({ from }) {
  const report = readReport(from);
  if (!report.bumped) throw new Error(`${PACKAGE} ${report.candidate || report.pin} was not pinned: nothing to apply`);
  const read = (/** @type {string} */ base, /** @type {string} */ file) => readFileSync(join(base, file), "utf8");
  /** @type {Record<string, string>} */
  const files = Object.fromEntries(PINNED_FILES.map((file) => [file, read(join(from, "files"), file)]));
  const manifest = JSON.parse(read(ROOT, MANIFEST));
  if (manifest.dependencies[PACKAGE] !== report.pin) throw new Error(`this checkout pins ${manifest.dependencies[PACKAGE]}, the report ${report.pin}`);
  manifest.dependencies[PACKAGE] = report.candidate;
  if (files[MANIFEST] !== json(manifest)) throw new Error(`the prepared ${MANIFEST} changes more than the ${PACKAGE} pin`);
  const { omo: _omo, gitHead: _gitHead, ...mapping } = JSON.parse(read(ROOT, MAPPING));
  if (files[MAPPING] !== json({ omo: report.candidate, gitHead: report.gitHead, ...mapping })) {
    throw new Error(`the prepared ${MAPPING} changes more than the release and its gitHead`);
  }
  const fixture = JSON.parse(files[FIXTURE] ?? "");
  const lists = ["hooks", "tools", "client", "events"];
  if (JSON.stringify(Object.keys(fixture)) !== JSON.stringify(["package", "version", ...lists]) || fixture.package !== PACKAGE
      || fixture.version !== report.candidate || files[FIXTURE] !== json(fixture)
      || !lists.every((key) => Array.isArray(fixture[key]) && fixture[key].every((/** @type {unknown} */ name) => typeof name === "string" && NAME.test(name)))) {
    throw new Error(`the prepared ${FIXTURE} is not a scan of ${PACKAGE} ${report.candidate}`);
  }
  for (const file of PINNED_FILES) writeFileSync(join(ROOT, file), files[file] ?? "");
  return report;
}

/**
 * The failing tests a suite's output names: node:test's spec summary ("test at <file>:<line>:<column>" then "✖ <name>"),
 * TAP's "not ok" lines and unittest's FAIL and ERROR lines.
 * @param {string} text
 */
export function failingTests(text) {
  const failing = new Set();
  for (const block of text.split("\n✖ failing tests:\n").slice(1)) {
    const lines = block.split("\n");
    for (const [index, line] of lines.entries()) {
      const at = line.match(/^test at (.+?):\d+:\d+$/);
      const name = (lines[index + 1] ?? "").match(/^\s*✖ (.*?)(?: \([\d.]+m?s\))?$/);
      if (at && name) failing.add(`${at[1]}: ${name[1]}`);
    }
  }
  for (const match of text.matchAll(/^\s*not ok \d+ - (.+)$/gm)) failing.add(match[1]);
  for (const match of text.matchAll(/^(?:FAIL|ERROR): (\S+) \(([^)\s]+)\)$/gm)) {
    failing.add(match[2]?.endsWith(`.${match[1]}`) ? match[2] : `${match[2]}.${match[1]}`);
  }
  return [...failing].sort();
}

/**
 * Run one suite in the checkout, mirror its output, and record `<out>/<name>.json`.
 * @param {{ name: string, out: string, command: string[] }} options @returns {Promise<Gate>}
 */
export async function gate({ name, out, command }) {
  if (!NAME.test(name) || command.length === 0) throw new Error("gate needs a suite name and a command");
  mkdirSync(out, { recursive: true });
  const log = createWriteStream(join(out, `${name}.log`));
  const child = spawn(command[0] ?? "", command.slice(1), { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  let text = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      process.stdout.write(chunk);
      log.write(chunk);
      text += chunk;
    });
  }
  /** @type {number | null} */
  const status = await new Promise((done) => {
    child.on("error", (error) => {
      text += `\n${error.message}\n`;
      done(null);
    });
    child.on("close", (code) => done(code));
  });
  await new Promise((done) => log.end(done));
  /** @type {Gate} */
  const result = { name, command: command.join(" "), status, failing: failingTests(text), tail: text.split("\n").slice(-60).join("\n") };
  writeFileSync(join(out, `${name}.json`), json(result));
  return result;
}

/** @param {string} dir @returns {Map<string, Gate>} */
function readGates(dir) {
  const gates = new Map();
  for (const file of existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")).sort() : []) {
    const gate = JSON.parse(readFileSync(join(dir, file), "utf8"));
    if (typeof gate.name === "string" && NAME.test(gate.name)) gates.set(gate.name, gate);
  }
  return gates;
}

/**
 * Whether this run may push, dispatch and open issues: on GitHub only a schedule or a dispatch on master may.
 * @param {NodeJS.ProcessEnv} env
 */
export function mayWrite(env) {
  if (env.GITHUB_ACTIONS !== "true") return true;
  return ["schedule", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME ?? "") && env.GITHUB_REF === `refs/heads/${BRANCH}`;
}

/** @param {string[]} args */
function git(args) {
  return spawnSync("git", ["-C", ROOT, ...args], { encoding: "utf8" });
}

/** @param {string[]} args */
function gitOk(args) {
  const result = git(args);
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

/** @param {string} title @param {string[]} items */
const listed = (title, items) => (items.length === 0 ? [] : [title, ...items.map((item) => `- ${item}`)]);

/** @param {Report} report */
function changeLines(report) {
  const files = Object.entries(report.skillFiles ?? {});
  const tools = Object.entries(report.toolRequirements ?? {});
  const added = files.flatMap(([skill, change]) => change.added.map((path) => `${skill}: ${path}`));
  const removed = files.flatMap(([skill, change]) => change.removed.map((path) => `${skill}: ${path}`));
  const requirements = tools.flatMap(([target, change]) => [
    ...change.missing.map((tool) => `${target}: now needs ${tool}`),
    ...change.extra.map((tool) => `${target}: no longer needs ${tool}`),
  ]);
  const unnamed = Object.entries(report.roles ?? {}).flatMap(([target, roles]) => roles.map((role) => `${target}: ${role}`));
  return [
    ...(added.length + removed.length === 0 ? ["Files of the wrapped oh-my-openagent skills: unchanged."] : [
      ...listed("Skill files added (the registry does not list them yet):", added),
      ...listed("Skill files removed (the registry still lists them):", removed),
    ]),
    ...(requirements.length === 0 ? ["Tool requirements of the wrapped skills: unchanged."] : listed("Tool requirements changed (the registry does not say so yet):", requirements)),
    ...(unnamed.length === 0 ? ["Roles the registry gives the wrapped skills: each one still named."] : listed("Roles the registry gives a wrapped skill that the release no longer names:", unnamed)),
  ];
}

/** @param {Report} report */
function conformanceLines(report) {
  const result = report.conformance;
  if (result === undefined) return [];
  const counts = Object.entries(result.counts).map(([state, count]) => `${state} ${count}`).join(", ");
  return [`Conformance: ${result.ok ? "ok" : "failed"} (${counts}); no longer in the release: ${result.stale.length === 0 ? "none" : result.stale.join(", ")}.`];
}

/** @param {Gate} gate @param {string} label */
function gateLines(gate, label) {
  const shown = gate.failing.slice(0, 100);
  return [
    `- ${label}: ${gate.status === 0 ? "passed" : gate.status === null ? gate.note ?? "did not finish" : `exit ${gate.status}`}`,
    ...shown.map((name) => `  - ${name}`),
    ...(gate.failing.length > shown.length ? [`  - and ${gate.failing.length - shown.length} more`] : []),
  ];
}

/** @param {Gate} gate @param {string} label */
function tailLines(gate, label) {
  return gate.status === 0 || gate.tail === "" ? [] : ["", `<details><summary>Last lines of ${label}</summary>`, "", "```", gate.tail.slice(-6000), "```", "</details>"];
}

/** @param {NodeJS.ProcessEnv} env */
function runLink(env) {
  return env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID ? [`Run: ${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`, ""] : [];
}

/**
 * The GitHub API for this repository, with the token GitHub gives the job.
 * @param {NodeJS.ProcessEnv} env
 */
function github(env) {
  const api = env.GITHUB_API_URL ?? "https://api.github.com";
  const repository = env.GITHUB_REPOSITORY ?? "";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || (env.GH_TOKEN ?? "") === "") throw new Error("GITHUB_REPOSITORY and GH_TOKEN must name the repository and its token");
  const headers = { accept: "application/vnd.github+json", authorization: `Bearer ${env.GH_TOKEN}`, "x-github-api-version": "2022-11-28", "content-type": "application/json" };
  /** @param {string} path @param {{ method?: string, body?: unknown }} [request] */
  return (path, { method = "GET", body } = {}) => fetch(`${api}/repos/${repository}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

/**
 * Land a candidate whose checks passed, or open the issues the run calls for. Returns what it did (or, in a dry run,
 * would do).
 * @param {{ from: string, results: string, jobs?: Record<string, { result?: string }>, dryRun?: boolean, registry?: string, env?: NodeJS.ProcessEnv }} options
 */
export async function finish({ from, results, jobs = {}, dryRun = false, registry, env = process.env }) {
  const dry = dryRun || !mayWrite(env);
  const report = readReport(from);
  const gates = readGates(results);
  const jobResult = (/** @type {string} */ name) => jobs[name]?.result ?? "unknown";
  /** @param {string} name @param {string} job @returns {Gate} */
  const gateOf = (name, job) => gates.get(name) ?? { name, command: "", status: null, failing: [], tail: "", note: `no result recorded (the ${job} job ended ${jobResult(job)})` };
  const pinnedHost = report.opencode.pinned;
  /** @type {{ title: string, body: string }[]} */
  const issues = [];
  /** @type {string[]} */
  const done = [];
  const tested = report.bumped ? report.candidate : report.pin;

  if (report.candidate !== "") {
    const offline = report.bumped ? gateOf(OFFLINE, "offline") : null;
    const e2e = report.bumped ? gateOf(e2eSuite(pinnedHost), "e2e") : null;
    // Every role the registry gives a wrapped skill is still named in the release: a role it dropped fails the
    // candidate, so the registry and the skills that hand work to it are updated before the pin moves.
    const rolesNamed = report.roles !== undefined && Object.keys(report.roles).length === 0;
    const passed = report.bumped && report.conformance?.ok === true && rolesNamed && offline?.status === 0 && e2e?.status === 0;
    const moved = report.direction === "older" ? `moved back from ${report.pin} to ${report.candidate}` : `moved from ${report.pin} to ${report.candidate}`;
    if (passed) {
      apply({ from });
      const gitHead = registryGitHead(report.candidate, registry === undefined ? {} : { registry });
      if (gitHead !== report.gitHead) throw new Error(`the registry gives ${PACKAGE} ${report.candidate} gitHead ${gitHead}, the prepared pin ${report.gitHead}`);
      const subject = `fix(deps): follow ${PACKAGE} ${report.candidate}`;
      const body = [
        `${PACKAGE}'s npm latest ${moved} (gitHead ${report.gitHead}). The offline suite, the bridge's end-to-end`,
        `tests on OpenCode ${pinnedHost} and the conformance check passed.`,
        "",
        ...changeLines(report),
        ...conformanceLines(report),
      ].join("\n");
      gitOk(["add", "--", ...PINNED_FILES]);
      gitOk(["commit", "--quiet", "-m", subject, "-m", body]);
      const sha = gitOk(["rev-parse", "HEAD"]);
      const push = dry ? null : git(["push", "origin", `HEAD:refs/heads/${BRANCH}`]);
      if (push === null) {
        done.push(`would push ${sha} to ${BRANCH}: ${subject}`, `would dispatch ${RELEASE_WORKFLOW} on ${BRANCH}`);
      } else if (push.status !== 0) {
        issues.push({
          title: `${PACKAGE} ${report.candidate} passed, but ${BRANCH} refused its pin bump`,
          body: [...runLink(env), `${PACKAGE}'s npm latest ${moved}. Every check passed, but pushing the pin bump ${sha} to ${BRANCH} failed, so Thunderkit stays on ${report.pin} and no release was made:`, "", "```", push.stderr.trim().slice(-4000), "```", "", ...changeLines(report)].join("\n"),
        });
      } else {
        done.push(`pushed ${sha} to ${BRANCH}: ${subject}`);
        const dispatched = await github(env)(`/actions/workflows/${RELEASE_WORKFLOW}/dispatches`, { method: "POST", body: { ref: BRANCH } });
        if (dispatched.ok) done.push(`dispatched ${RELEASE_WORKFLOW} on ${BRANCH}`);
        else {
          issues.push({
            title: `${PACKAGE} ${report.candidate} is pinned on ${BRANCH}, but the Release workflow was not dispatched`,
            body: [...runLink(env), `The pin bump ${sha} is on ${BRANCH}, but dispatching ${RELEASE_WORKFLOW} failed (HTTP ${dispatched.status}), so no release carries it yet. Dispatch the Release workflow on ${BRANCH} to publish it.`, "", "```", (await dispatched.text()).slice(0, 2000), "```"].join("\n"),
          });
        }
      }
      done.push(...[subject, "", body].map((line) => `    ${line}`.trimEnd()));
    } else {
      const lines = report.bumped
        ? [
          ...(offline ? gateLines(offline, "offline suite") : []),
          ...(e2e ? gateLines(e2e, `bridge end-to-end tests on OpenCode ${pinnedHost}`) : []),
          `- conformance check: ${report.conformance?.ok ? "passed" : "failed"}`,
          `- roles check: ${rolesNamed ? "passed" : "failed"}`,
        ]
        : [`- pinning ${report.candidate} failed: ${report.error ?? "unknown error"}`];
      const diff = report.conformance === undefined ? [] : [
        "", "### Conformance diff", "", "```json",
        JSON.stringify({ unmapped: report.conformance.unmapped, problems: report.conformance.problems, stale: report.conformance.stale }, null, 2), "```",
      ];
      issues.push({
        title: `${PACKAGE} ${report.candidate} is blocked: Thunderkit stays on ${report.pin}`,
        body: [
          ...runLink(env),
          `${PACKAGE}'s npm latest ${moved}. Thunderkit keeps ${report.pin} until ${report.candidate} passes every check.`,
          "", "### Failing checks", "", ...lines, ...diff, "", "### What the release changes", "", ...changeLines(report),
          ...(offline ? tailLines(offline, "the offline suite") : []), ...(e2e ? tailLines(e2e, `the end-to-end tests on OpenCode ${pinnedHost}`) : []),
        ].join("\n"),
      });
    }
  }

  for (const version of report.opencode.test.filter((host) => host !== pinnedHost)) {
    const result = gateOf(e2eSuite(version), "e2e");
    if (result.status === 0) {
      done.push(`the bridge's end-to-end tests pass on OpenCode ${version} with ${PACKAGE} ${tested}`);
      continue;
    }
    issues.push({
      title: `OpenCode ${version} fails the bridge's end-to-end tests`,
      body: [
        ...runLink(env),
        `OpenCode's npm latest is ${version}; CI tests the bridge on ${pinnedHost}. With ${PACKAGE} ${tested}, the bridge's end-to-end tests fail on ${version}:`,
        "", ...gateLines(result, `bridge end-to-end tests on OpenCode ${version}`), ...tailLines(result, `the end-to-end tests on OpenCode ${version}`),
      ].join("\n"),
    });
  }

  let failed = false;
  for (const issue of issues) {
    const body = issue.body.length > 60_000 ? `${issue.body.slice(0, 60_000)}\n\n(cut)` : issue.body;
    if (dry) {
      done.push(`would open the issue "${issue.title}":`, ...body.split("\n").map((line) => `    ${line}`.trimEnd()));
      continue;
    }
    const api = github(env);
    const open = await api(`/issues?state=open&per_page=100`);
    const existing = open.ok ? (/** @type {{ title: string, number: number, pull_request?: unknown }[]} */ (await open.json())).find((item) => item.title === issue.title && item.pull_request === undefined) : undefined;
    if (existing) {
      done.push(`the issue "${issue.title}" is already open (#${existing.number})`);
      continue;
    }
    const created = await api("/issues", { method: "POST", body: { title: issue.title, body } });
    if (created.ok) done.push(`opened the issue "${issue.title}" (#${(await created.json()).number})`);
    else {
      failed = true;
      done.push(`could not open the issue "${issue.title}": HTTP ${created.status} ${(await created.text()).slice(0, 500)}`);
    }
  }
  if (done.length === 0) done.push(`nothing to do: ${PACKAGE} ${report.pin} is npm's latest and OpenCode's latest is ${report.opencode.latest}`);
  const summary = [dry ? "Dry run: nothing was pushed, dispatched or opened." : "", ...done].filter((line) => line !== "").join("\n");
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `## oh-my-openagent follow\n\n\`\`\`\n${summary}\n\`\`\`\n`);
  return { dry, done, issues: issues.map((issue) => issue.title), failed, summary };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [step, ...rest] = process.argv.slice(2);
  const split = rest.indexOf("--");
  const { values } = parseArgs({
    args: split === -1 ? rest : rest.slice(0, split),
    options: {
      opencode: { type: "string" }, out: { type: "string" }, registry: { type: "string" }, "github-output": { type: "string" },
      from: { type: "string" }, name: { type: "string" }, results: { type: "string" }, jobs: { type: "string" }, "dry-run": { type: "boolean", default: false },
    },
  });
  const required = (/** @type {string | undefined} */ value, /** @type {string} */ flag) => {
    if (value === undefined || value === "") throw new Error(`${step} needs --${flag}`);
    return value;
  };
  const registry = values.registry === undefined ? {} : { registry: values.registry };
  if (step === "prepare") {
    const report = prepare({ opencode: required(values.opencode, "opencode"), out: required(values.out, "out"), ...registry });
    const lines = Object.entries(outputs(report)).map(([key, value]) => `${key}=${value}\n`).join("");
    if (values["github-output"] !== undefined) appendFileSync(values["github-output"], lines);
    process.stdout.write(json(report));
  } else if (step === "apply") {
    const report = apply({ from: required(values.from, "from") });
    console.log(`pinned ${PACKAGE} ${report.candidate} (was ${report.pin}) in ${PINNED_FILES.join(", ")}`);
  } else if (step === "gate") {
    const result = await gate({ name: required(values.name, "name"), out: required(values.out, "out"), command: split === -1 ? [] : rest.slice(split + 1) });
    console.log(`\n${result.name}: ${result.status === 0 ? "passed" : `exit ${result.status}`}${result.failing.length > 0 ? `; failing: ${result.failing.length}` : ""}`);
  } else if (step === "finish") {
    const result = await finish({ from: required(values.from, "from"), results: required(values.results, "results"), jobs: JSON.parse(values.jobs ?? "{}"), dryRun: values["dry-run"], ...registry });
    console.log(result.summary);
    process.exitCode = result.failed ? 1 : 0;
  } else {
    throw new Error("usage: node tools/omo_follow.mjs prepare|apply|gate|finish [options]");
  }
}
