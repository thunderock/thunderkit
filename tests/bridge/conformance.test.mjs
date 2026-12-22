// @ts-check
// The conformance scan of oh-my-openagent's npm `latest` lists the keys its runtime returns, the client methods its
// bundle calls and the event types its handlers compare, and writes them to a fixture.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { scanBundle } from "../../tools/omo_conformance.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const tool = join(repo, "tools/omo_conformance.mjs");
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const mapping = JSON.parse(readFileSync(join(repo, "opencode/bridge/mapping.json"), "utf8"));

test("the bundle scan finds client calls and compared event types, and nothing else", () => {
  const bundle = `await ctx.client.session.messages({ path });
    client?.tui?.showToast({ body });
    const session = client.session;
    if (event.type === "session.idle") {}
    if (event.type !== "session.error") {}
    if (part.type === "text") {}
    switch (type) { case "message.part.updated": break; case "tool": break; }`;
  assert.deepEqual(scanBundle(bundle), { client: ["session.messages", "tui.showToast"], events: ["message.part.updated", "session.idle"] });
});

test("the scan of oh-my-openagent latest lists its runtime keys, client methods and event types", () => {
  const scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "conformance-"));
  try {
    const out = join(scratch, "surfaces.json");
    const fixture = process.env.THUNDERKIT_E2E_RECORD === undefined ? out : join(repo, "tests/bridge/fixtures/omo-latest.surfaces.json");
    mkdirSync(dirname(fixture), { recursive: true });
    execFileSync(process.execPath, [tool, "--version", "latest", "--out", fixture], { cwd: repo, stdio: ["ignore", "ignore", "inherit"] });
    const surfaces = JSON.parse(readFileSync(fixture, "utf8"));
    assert.equal(surfaces.version, execFileSync("npm", ["view", "oh-my-openagent@latest", "version"], { encoding: "utf8" }).trim());
    for (const key of ["tool", "dispose", "config", "event", "chat.message", "tool.execute.before", "tool.execute.after"]) assert.ok(surfaces.hooks.includes(key), key);
    for (const method of ["session.messages", "tui.showToast", "config.get"]) assert.ok(surfaces.client.includes(method), method);
    for (const type of ["session.idle", "session.created", "message.updated", "todo.updated"]) assert.ok(surfaces.events.includes(type), type);
    assert.ok(surfaces.tools.length > 0, "the runtime returns tools");
    if (surfaces.version === manifest.dependencies["oh-my-openagent"]) {
      assert.deepEqual(Object.keys(mapping.surfaces.hooks).sort(), surfaces.hooks);
      assert.deepEqual(Object.keys(mapping.surfaces.client).sort(), surfaces.client);
      assert.deepEqual(Object.keys(mapping.surfaces.events).sort(), surfaces.events);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
