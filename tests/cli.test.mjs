import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as cli from "../bin/thunderkit.js";

const entry = new URL("../bin/thunderkit.js", import.meta.url);
const bin = fileURLToPath(entry);
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const manifest = JSON.parse(readFileSync(new URL("../skills/references/dependencies.json", import.meta.url), "utf8"));
const evidenceRoot = process.env.THUNDERKIT_TEST_TMPDIR
  || fileURLToPath(new URL("../.omo/evidence/cli/", import.meta.url));
mkdirSync(evidenceRoot, { recursive: true });
const sandbox = mkdtempSync(join(evidenceRoot, "cli-"));
after(() => rmSync(sandbox, { recursive: true, force: true }));

/** @param {string[]} args @param {Record<string, string>} env */
function runNode(args, env = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd: sandbox,
    env: { ...process.env, PATH: sandbox, THUNDERKIT_DEPS_MANIFEST: "", ...env },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.ifError(result.error);
  return result;
}

/** @param {string[]} args @param {Record<string, string>} env */
function runCli(args, env = {}) {
  return runNode([bin, ...args], env);
}

/** A fake executable on PATH that records its argv; it never reaches a real installer or OpenCode config. @param {string} name */
function commandStub(name) {
  const directory = mkdtempSync(join(sandbox, `${name}-`));
  const log = join(directory, "argv.txt");
  writeFileSync(join(directory, name), `#!/bin/sh
printf '%s\\n' "$@" > "$THUNDERKIT_ARGV_LOG"
if [ -n "\${THUNDERKIT_CHILD_SIGNAL:-}" ]; then
  kill -"$THUNDERKIT_CHILD_SIGNAL" "$$"
fi
exit "\${THUNDERKIT_CHILD_EXIT:-0}"
`, { mode: 0o755 });
  return { log, env: { PATH: directory, THUNDERKIT_ARGV_LOG: log } };
}
const npxStub = () => commandStub("npx");
const opencodeStub = () => commandStub("opencode");

for (const [version, expected] of [
  ["22.20.0", true], ["22.19.9", false], ["18.20.4", false], ["23.0.0", true],
  ["22.3.0", false], ["9.99.99", false], ["22.20.1", true],
]) {
  test(`nodeSatisfies compares ${version} numerically`, () => {
    assert.equal(cli.nodeSatisfies(version, ">=22.20.0"), expected);
  });
}

test("nodeSatisfies compares patch floors and rejects incomplete versions", () => {
  assert.equal(cli.nodeSatisfies("22.20.0", ">=22.20.1"), false);
  assert.equal(cli.nodeSatisfies("22.20", ">=22.20.0"), false);
});

test("renderDeps returns only the dependency JSON contract", () => {
  const output = JSON.parse(cli.renderDeps(manifest, { json: true }));
  assert.deepEqual(Object.keys(output).sort(), ["distribution_cli", "ecosystems", "hosts", "note", "schema_version"]);
  assert.equal(output.schema_version, 2);
  assert.deepEqual(output.hosts, { hermes: "omh", opencode: "omo", default: "gsd" });
  assert.deepEqual(Object.keys(output.ecosystems), ["omo", "omh", "gsd"]);
  assert.deepEqual(Object.values(output.ecosystems).map(({ package: name, channel }) => `${name} ${channel}`), [
    "oh-my-openagent max-prerelease:5.x:beta", "oh-my-hermes dist-tag:latest", "get-shit-done-cc dist-tag:latest",
  ]);
  assert.ok(Object.values(output.ecosystems).every((peer) => !("version" in peer) && !("integrity" in peer)));
  assert.deepEqual(output.ecosystems, manifest.ecosystems);
  assert.deepEqual(output.distribution_cli, manifest.distribution_cli);
  assert.match(output.note, /Thunderkit never runs/);
});

test("renderDeps describes requirements and hints without executing them", () => {
  const output = cli.renderDeps(manifest, { json: false });
  for (const peer of Object.values(manifest.ecosystems)) {
    for (const value of [`${peer.package} (channel ${peer.channel})`, peer.license, ...peer.hosts, peer.install_hint, peer.doctor_hint ?? "none"]) {
      assert.ok(output.includes(value), `missing dependency detail: ${value}`);
    }
  }
  assert.match(output, /runtime:.*host-managed/i);
  assert.match(output, /node >=18/i);
  assert.match(output, /python >=3\.11/i);
  assert.match(output, /Thunderkit never runs[^\n]+\n(?:\n)?distribution_cli: skills@1\.7\.0.*Node >=22\.20\.0/);
});

test("parseArgs accepts deps and rejects every option except --json", () => {
  assert.deepEqual(cli.parseArgs(["deps"]), { command: "deps", json: false });
  assert.deepEqual(cli.parseArgs(["deps", "--json"]), { command: "deps", json: true });
  for (const option of ["--bogus", "--help", "--json=true", "extra"]) {
    assert.throws(() => cli.parseArgs(["deps", option]), RangeError);
    assert.throws(() => cli.parseArgs(["deps", "--json", option]), RangeError);
  }
});

test("importing the entry point does not run the CLI", () => {
  const result = runNode(["--input-type=module", "--eval", `await import(${JSON.stringify(entry.href)});`]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
});

test("deps --json emits exactly one object from outside the package directory", () => {
  const result = runCli(["deps", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const output = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(output).sort(), ["distribution_cli", "ecosystems", "hosts", "note", "schema_version"]);
  assert.equal(output.schema_version, 2);
  assert.deepEqual(Object.keys(output.ecosystems), ["omo", "omh", "gsd"]);
  assert.equal(output.ecosystems.omo.channel, "max-prerelease:5.x:beta");
  assert.equal(output.ecosystems.omh.channel, "dist-tag:latest");
  assert.equal(output.ecosystems.gsd.channel, "dist-tag:latest");
  assert.equal(output.distribution_cli.version, "1.7.0");
});

test("deps prints every host peer with its release channel", () => {
  const result = runCli(["deps"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /oh-my-openagent \(channel max-prerelease:5\.x:beta\)/);
  assert.match(result.stdout, /oh-my-hermes \(channel dist-tag:latest\)/);
  assert.match(result.stdout, /get-shit-done-cc \(channel dist-tag:latest\)/);
});

test("deps rejects unknown options before reading the manifest", () => {
  const result = runCli(["deps", "--bogus"], { THUNDERKIT_DEPS_MANIFEST: join(sandbox, "missing.json") });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /--bogus/);
});

for (const command of ["help", "--help", "-h"]) {
  test(`${command} includes dependency help without loading the manifest`, () => {
    const result = runCli([command], { THUNDERKIT_DEPS_MANIFEST: join(sandbox, "missing.json") });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /deps/);
    assert.match(result.stdout, /skills@1\.7\.0/);
  });
}

for (const command of ["--version", "-v"]) {
  test(`${command} matches package.json`, () => {
    const result = runCli([command]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${pkg.version}\n`);
  });
}

for (const [name, contents] of [["corrupt", "{broken"], ["invalid", "{}"], ["missing", null]]) {
  test(`deps reports a ${name} manifest without a stack trace`, () => {
    const path = join(sandbox, `${name}.json`);
    if (contents !== null) writeFileSync(path, contents);
    for (const args of [["deps"], ["deps", "--json"]]) {
      const result = runCli(args, { THUNDERKIT_DEPS_MANIFEST: path });
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /dependency manifest/i);
      assert.equal(result.stderr.trim().split("\n").length, 1);
      assert.doesNotMatch(result.stderr, /^\s+at\s|node:internal/m);
    }
  });
}

/** Run the CLI as if under an older Node release. @param {string} command @param {Record<string, string>} env */
function runOnOldNode(command, env) {
  return runNode(["--input-type=module", "--eval", `
    Object.defineProperty(process.versions, "node", { value: "18.20.4" });
    process.argv = [process.execPath, ${JSON.stringify(bin)}, ${JSON.stringify(command)}];
    await import(${JSON.stringify(entry.href)});
  `], env);
}

for (const command of ["install", "add"]) {
  for (const exitCode of [0, 7]) {
    test(`${command} prints and runs opencode plugin add thunderkit@latest and propagates exit ${exitCode}`, () => {
      const stub = opencodeStub();
      const result = runCli([command], { ...stub.env, THUNDERKIT_CHILD_EXIT: String(exitCode) });
      assert.equal(result.status, exitCode, result.stderr);
      assert.equal(result.stdout, "opencode plugin add thunderkit@latest\n");
      assert.deepEqual(readFileSync(stub.log, "utf8").trimEnd().split("\n"), ["plugin", "add", "thunderkit@latest"]);
    });
  }

  test(`${command} runs on an older Node`, () => {
    const stub = opencodeStub();
    const result = runOnOldNode(command, stub.env);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readFileSync(stub.log, "utf8").trimEnd().split("\n"), ["plugin", "add", "thunderkit@latest"]);
  });
}

for (const command of ["list", "ls"]) {
  for (const exitCode of [0, 7]) {
    test(`${command} pins the skills CLI argv and propagates exit ${exitCode}`, () => {
      const stub = npxStub();
      const result = runCli([command], { ...stub.env, THUNDERKIT_CHILD_EXIT: String(exitCode) });
      if (cli.nodeSatisfies(process.versions.node, ">=22.20.0")) {
        assert.equal(result.status, exitCode, result.stderr);
        assert.deepEqual(readFileSync(stub.log, "utf8").trimEnd().split("\n"), [
          "-y", "skills@1.7.0", "add", "thunderock/thunderkit", "-l",
        ]);
      } else {
        assert.equal(result.status, 2);
        assert.equal(existsSync(stub.log), false);
      }
    });
  }

  test(`${command} rejects an old Node runtime before spawning`, () => {
    const stub = npxStub();
    const result = runOnOldNode(command, stub.env);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.equal(existsSync(stub.log), false);
    assert.equal(result.stderr, "list requires Node >=22.20.0 for skills@1.7.0 (current 18.20.4); the other commands work on Node >=18\n");
  });
}

test("an absent opencode cannot report a successful install", () => {
  const result = runCli(["install"]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "opencode plugin add thunderkit@latest\n");
  assert.match(result.stderr, /could not run opencode.*ENOENT/);
  assert.doesNotMatch(result.stderr, /^\s+at\s|node:internal/m);
});

test("an absent npx cannot report a successful list", () => {
  const result = runCli(["list"]);
  const canList = cli.nodeSatisfies(process.versions.node, ">=22.20.0");
  assert.equal(result.status, canList ? 1 : 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, canList ? /npx.*ENOENT/ : /requires Node >=22\.20\.0/);
  assert.doesNotMatch(result.stderr, /^\s+at\s|node:internal/m);
});

test("an install terminated by a signal cannot report success", () => {
  const stub = opencodeStub();
  const result = runCli(["install"], { ...stub.env, THUNDERKIT_CHILD_SIGNAL: "TERM" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /opencode terminated by SIGTERM/);
});


const registry = {
  "oh-my-openagent": { versions: ["4.5.12", "5.0.0-beta.9", "5.0.0-beta.10", "5.0.0-beta.90", "5.0.0", "5.0.1", "6.0.0-beta.1"], "dist-tags": { latest: "5.0.1", beta: "5.0.0" } },
  "oh-my-hermes": { versions: ["1.0.7", "2.0.3", "2.0.5"], "dist-tags": { latest: "2.0.5", beta: "1.0.7" } },
  "get-shit-done-cc": { versions: ["1.42.3", "1.43.0-rc2"], "dist-tags": { latest: "1.42.3", next: "1.43.0-rc2" } },
};
const registryFile = join(sandbox, "registry.json");
writeFileSync(registryFile, JSON.stringify(registry));

test("compareSemver orders numeric prerelease parts numerically", () => {
  assert.ok(cli.compareSemver("5.0.0-beta.10", "5.0.0-beta.9") > 0);
  assert.ok(cli.compareSemver("5.0.0-beta.90", "5.0.0") < 0);
  assert.equal(cli.compareSemver("1.2.3", "1.2.3"), 0);
  assert.throws(() => cli.compareSemver("v1.2.3", "1.2.3"), RangeError);
});

test("resolveChannel picks the highest major-series beta, not the beta or latest tags", () => {
  const omo = registry["oh-my-openagent"];
  assert.equal(cli.resolveChannel("max-prerelease:5.x:beta", omo.versions, omo["dist-tags"]), "5.0.0-beta.90");
  assert.throws(() => cli.resolveChannel("max-prerelease:7.x:beta", omo.versions, omo["dist-tags"]), RangeError);
});

test("resolveChannel follows a dist-tag only when it names a published version", () => {
  assert.equal(cli.resolveChannel("dist-tag:latest", ["2.0.5"], { latest: "2.0.5" }), "2.0.5");
  assert.throws(() => cli.resolveChannel("dist-tag:latest", ["2.0.3"], { latest: "2.0.5" }), RangeError);
  assert.throws(() => cli.resolveChannel("range:^2", ["2.0.5"], {}), RangeError);
});

test("installPlan maps each host to its required peer and a concrete command", () => {
  const cases = [["hermes", "omh", "2.0.5", "npm install -g oh-my-hermes@2.0.5 "], ["opencode", "omo", "5.0.0-beta.90", "oh-my-openagent@5.0.0-beta.90"],
    ["claude", "gsd", "1.42.3", "npx get-shit-done-cc@1.42.3 --claude --global"], ["copilot", "gsd", "1.42.3", "--copilot --global"]];
  for (const [host, peer, version, fragment] of cases) {
    const plan = cli.installPlan(manifest, host, version);
    assert.equal(plan.peer, peer);
    assert.equal(plan.version, version);
    assert.ok(plan.command.includes(fragment), plan.command);
    assert.ok(!/@latest|<[^>]*>|--<runtime>/.test(plan.command), plan.command);
  }
  assert.throws(() => cli.installPlan(manifest, "Bad Host", "1.0.0"), RangeError);
});

test("peers resolves offline, never prompts and never runs the install", () => {
  const stub = npxStub();
  for (const [host, fragment] of [["opencode", "oh-my-openagent@5.0.0-beta.90"], ["hermes", "oh-my-hermes@2.0.5"], ["codex", "get-shit-done-cc@1.42.3 --codex --global"]]) {
    const result = spawnSync(process.execPath, [bin, "peers", "--host", host, "--json"], {
      cwd: sandbox, input: "", encoding: "utf8", timeout: 10_000,
      env: { ...process.env, ...stub.env, THUNDERKIT_DEPS_MANIFEST: "", THUNDERKIT_PEER_REGISTRY: registryFile },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const plan = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(plan).sort(), ["channel", "command", "host", "package", "peer", "version"]);
    assert.ok(plan.command.includes(fragment), plan.command);
    assert.equal(existsSync(stub.log), false, "peers must not spawn npx");
  }
});

test("peers rejects missing or unknown options with exit 2", () => {
  for (const args of [["peers"], ["peers", "--host"], ["peers", "--host", "claude", "--bogus"], ["peers", "--host", "BAD"]]) {
    const result = runCli(args, { THUNDERKIT_PEER_REGISTRY: registryFile });
    assert.equal(result.status, 2, args.join(" "));
    assert.equal(result.stdout, "");
  }
});

test("peers fails closed on malformed registry facts", () => {
  const bad = join(sandbox, "bad-registry.json");
  writeFileSync(bad, JSON.stringify({ "get-shit-done-cc": { versions: "1.42.3" } }));
  const result = runCli(["peers", "--host", "claude"], { THUNDERKIT_PEER_REGISTRY: bad });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
});

/** A fake npm on PATH that records its argv and prints one `npm view` result. @param {unknown} output */
function npmStub(output) {
  const directory = mkdtempSync(join(sandbox, "npm-"));
  const log = join(directory, "argv.txt");
  writeFileSync(join(directory, "npm"), `#!/bin/sh
printf '%s\\n' "$@" > '${log}'
printf '%s\\n' '${JSON.stringify(output)}'
`, { mode: 0o755 });
  return { log, env: { PATH: directory } };
}

const latestManifest = join(sandbox, "latest-manifest.json");
writeFileSync(latestManifest, JSON.stringify({ schema_version: 2, hosts: { opencode: "omo" }, ecosystems: { omo: {
  package: "oh-my-openagent", channel: "dist-tag:latest", license: "SUL-1.0", hosts: ["opencode"],
  install_hint: "opencode plugin add thunderkit@latest" } } }));
const latestFacts = { versions: ["5.1.163", "5.1.164", "5.1.179"], "dist-tags": { latest: "5.1.164", beta: "5.1.179" } };

for (const [shape, output] of [["npm 11 object", latestFacts], ["npm 12 one-element array", [latestFacts]]]) {
  test(`peers reads the ${shape} that npm view prints`, () => {
    const stub = npmStub(output);
    const result = runCli(["peers", "--host", "opencode", "--json"], { ...stub.env, THUNDERKIT_DEPS_MANIFEST: latestManifest });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readFileSync(stub.log, "utf8").trimEnd().split("\n"), ["view", "oh-my-openagent", "versions", "dist-tags", "--json"]);
    assert.deepEqual(JSON.parse(result.stdout), { host: "opencode", peer: "omo", package: "oh-my-openagent", channel: "dist-tag:latest",
      version: "5.1.164", command: "opencode plugin add thunderkit@latest" });
  });
}

test("peers fails closed when npm view prints more than one result", () => {
  const result = runCli(["peers", "--host", "opencode"], { ...npmStub([latestFacts, latestFacts]).env, THUNDERKIT_DEPS_MANIFEST: latestManifest });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /malformed registry facts/);
});
