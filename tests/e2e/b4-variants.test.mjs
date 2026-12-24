// @ts-check
// oh-my-openagent's `chat.message` hooks and a prompt's variant. With only Thunderkit installed, on OpenCode's `build`
// agent with oh-my-openagent's ultrawork override for it (`agents.build.ultrawork.variant` in its configuration's
// `[opencode]` block, where its OpenCode agent settings go), and the scripted model's `high`, `max` and `xhigh` variants:
// - in a session on `max`, a prompt with `think` stays on `max` (think mode leaves a variant it finds), and a prompt with
//   `ultrawork` runs on the override's `xhigh`;
// - in a session without a variant, the `ultrawork` prompt runs on `xhigh` (the override replaces the `high` think mode
//   sets for the ultrawork text oh-my-openagent adds).
// oh-my-openagent keeps a session in ultrawork mode once a prompt asked for it, so it would apply the override to the
// session's later prompts too; these sessions end with their ultrawork prompt.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b4-variants.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const HOOKED = /\[thunderkit\] oh-my-openagent prompt and request hooks run on every session: chat\.message/;
const { prompts } = scenario;

/** The sessions, in the order they run: the variant each is created on (none: the model's default) and its prompts. */
const SESSIONS = /** @type {const} */ ([
  ["max", "max", ["think", "ultrawork"]],
  ["none", undefined, ["ultrawork"]],
]);

/** @type {any} */ let run = {};

/**
 * The end of a session's execution, from the events recorded after a given point, once the server no longer lists
 * the session as active.
 * @param {string} sessionID @param {number} from
 */
async function ended(sessionID, from) {
  const deadline = Date.now() + 120_000;
  /** @type {any} */
  let event;
  while (event === undefined) {
    if (Date.now() > deadline) throw new Error(`session ${sessionID} did not end`);
    event = run.stream.recorded.slice(from).find((/** @type {any} */ e) => e.data?.sessionID === sessionID && /^session\.execution\.(succeeded|failed|interrupted)$/.test(e.type));
    if (event === undefined) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  while (JSON.stringify(await run.client.request("GET", "/api/session/active")).includes(sessionID)) {
    if (Date.now() > deadline) throw new Error(`session ${sessionID} still active`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return event;
}

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b4-variants-"));
  const replies = SESSIONS.flatMap(([, , keys]) => keys.map(() => scenario.reply));
  run.provider = await startScriptedProvider({ port: base, replies });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url, omo: scenario.omo, models: scenario.models });
  run.server = await startServer(run.sandbox, { port: base + 2 });
  await waitForLog(run.server.log, LOADED, 600_000);
  await waitForLog(run.server.log, HOOKED, 30_000);
  run.client = connect(run.server);
  run.stream = run.client.events();
  await run.stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  run.sessions = {};
  for (const [name, variant, keys] of SESSIONS) {
    const model = variant === undefined ? {} : { model: { ...scenario.model, variant } };
    const session = (await run.client.createSession({ agent: "build", ...model })).data;
    run.sessions[name] = {};
    for (const key of keys) {
      const chats = run.provider.chats().length;
      const mark = run.stream.recorded.length;
      await run.client.prompt(session.id, prompts[key]);
      const end = await ended(session.id, mark);
      run.sessions[name][key] = { ended: end.type, chats: run.provider.chats().slice(chats) };
    }
  }
  await run.stream.close();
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

/** The variants a session's prompt ran on, from its recorded requests. @param {string} name @param {string} key */
const variants = (name, key) => run.sessions[name][key].chats.map((/** @type {any} */ chat) => chat.body.scripted_variant ?? null);

test("every prompt ran to its end with one model request", () => {
  for (const [name, , keys] of SESSIONS) {
    for (const key of keys) {
      assert.equal(run.sessions[name][key].ended, "session.execution.succeeded", `${name} ${key}`);
      assert.equal(run.sessions[name][key].chats.length, 1, `${name} ${key}`);
    }
  }
});

test("a think prompt in a session on the max variant stays on max: think mode leaves a variant it finds", (t) => {
  t.diagnostic(`max session: think ${JSON.stringify(variants("max", "think"))}`);
  assert.deepEqual(variants("max", "think"), ["max"]);
});

test("oh-my-openagent's ultrawork override replaces the session's max with its xhigh", (t) => {
  t.diagnostic(`max session: ultrawork ${JSON.stringify(variants("max", "ultrawork"))}`);
  assert.deepEqual(variants("max", "ultrawork"), ["xhigh"]);
});

test("oh-my-openagent's ultrawork override gives its xhigh to a prompt without a variant", (t) => {
  t.diagnostic(`session without a variant: ultrawork ${JSON.stringify(variants("none", "ultrawork"))}`);
  assert.deepEqual(variants("none", "ultrawork"), ["xhigh"]);
});
