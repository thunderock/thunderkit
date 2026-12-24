// @ts-check
// The skill bridge without a host: oh-my-openagent's shipped skills are registered unless its configuration disables
// them, and what cannot be bridged is reported: a skill source that cannot be read, and `skills` settings other
// than `urls`.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerOmoSkills } from "../../opencode/bridge/omo-skills.js";

/** @type {{ dir: string, server: import("node:http").Server, url: string }} */
const run = /** @type {any} */ ({});

before(async () => {
  run.dir = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "omo-skills-"));
  for (const id of ["alpha", "beta"]) {
    mkdirSync(join(run.dir, id));
    writeFileSync(join(run.dir, id, "SKILL.md"), `---\nname: ${id}\ndescription: "The ${id} skill"\n---\n# ${id}\n`);
  }
  mkdirSync(join(run.dir, "not-a-skill"));
  // A skill source that answers nothing but errors.
  run.server = createServer((_req, res) => { res.writeHead(404); res.end(); });
  await new Promise((resolve) => run.server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const address = /** @type {import("node:net").AddressInfo} */ (run.server.address());
  run.url = `http://127.0.0.1:${address.port}/`;
});

after(async () => {
  await new Promise((resolve) => run.server.close(() => resolve(undefined)));
  rmSync(run.dir, { recursive: true, force: true });
});

/** A skill editor with OpenCode 2's shape; records what is added. */
function fakeSkills() {
  /** @type {any[]} */
  const added = [];
  return { added, ctx: { skill: { transform: async (/** @type {(editor: any) => void} */ edit) => edit({ add: (/** @type {any} */ info) => added.push(info) }) } } };
}

test("a shipped skill oh-my-openagent does not serve is not registered, and is reported", async () => {
  const { added, ctx } = fakeSkills();
  /** @type {string[]} */
  const asked = [];
  /** @type {string[]} */
  const logged = [];
  await registerOmoSkills(ctx, {}, (message) => logged.push(message), { dir: run.dir, served: async (name) => { asked.push(name); return name !== "beta"; } });
  assert.deepEqual(asked, ["alpha", "beta"]);
  assert.deepEqual(added.map((info) => info.id), ["alpha"]);
  assert.deepEqual(added[0], { id: "alpha", name: "alpha", description: "The alpha skill", path: join(run.dir, "alpha", "SKILL.md"), content: "# alpha\n" });
  assert.deepEqual(logged, [
    "oh-my-openagent skills its configuration disables, not registered: beta",
    "registered 1 oh-my-openagent skills (1 from its package): alpha",
  ]);
});

test("a skill source that cannot be read is reported and the other skills still register", async () => {
  const { added, ctx } = fakeSkills();
  /** @type {string[]} */
  const logged = [];
  await registerOmoSkills(ctx, { skills: { urls: [run.url] } }, (message) => logged.push(message), { dir: run.dir });
  assert.deepEqual(added.map((info) => info.id), ["alpha", "beta"]);
  assert.deepEqual(logged, [
    `oh-my-openagent skill source ${run.url} not read: ${run.url}index.json answered 404`,
    `registered 2 oh-my-openagent skills (2 from its package and 0 from ${run.url}): alpha, beta`,
  ]);
});

test("skills settings other than urls are reported as not bridged", async () => {
  const { added, ctx } = fakeSkills();
  /** @type {string[]} */
  const logged = [];
  await registerOmoSkills(ctx, { skills: { urls: [], paths: ["/elsewhere"], enable: ["alpha"] } }, (message) => logged.push(message), { dir: run.dir });
  assert.deepEqual(added.map((info) => info.id), ["alpha", "beta"]);
  assert.equal(logged[0], "oh-my-openagent skill settings not bridged: paths, enable");
});
