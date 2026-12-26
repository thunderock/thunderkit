// @ts-check
// An oh-my-openagent agent keeps its own denies when OpenCode's configuration has a global rule matching the same
// call. OpenCode 2 judges a call by the last matching rule of the agent's rules, and its configuration adds the global
// `permissions` to every agent after the rules the agent already has, then the agent's own `agents.<id>.permissions`;
// OpenCode 1.x put an agent entry's own rules after the global ones. With a global rule that asks for every call:
// - a session opened directly on oracle, and one on explore, is not offered `edit` or has its call refused: no
//   permission request is raised and the file stays as it was;
// - OpenCode's own build agent, which oh-my-openagent gives no rules, still asks for the same call;
// - a rule the user gives oracle in OpenCode's configuration still comes after oracle's own rules.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b17-agent-permissions.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const ENDED = /^session\.execution\.(succeeded|failed|interrupted)$/;

/** @type {any} */ let run = {};

/** Whether an OpenCode permission wildcard matches a value. @param {string} pattern @param {string} value */
const matches = (pattern, value) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "s").test(value);

/** The effect an agent's rules give an action on a resource: the last matching rule, else ask. @param {any[]} rules @param {string} action @param {string} resource */
const effect = (rules, action, resource) => rules.findLast((rule) => matches(rule.action, action) && matches(rule.resource, resource))?.effect ?? "ask";

/** @param {() => Promise<boolean>} check @param {string} what @param {number} [timeoutMs] */
async function until(check, what, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`timed out waiting until ${what}`);
}

/** The permission requests OpenCode holds for a session. @param {string} sessionID @returns {Promise<any[]>} */
async function pending(sessionID) {
  const listed = await run.client.request("GET", "/api/permission/request");
  return (listed?.data ?? []).filter((/** @type {any} */ request) => request.sessionID === sessionID);
}

/**
 * Open a session on an agent and prompt it once: the scripted model calls `edit` on the notes, then answers. The run
 * is over when the session's execution ends, or once the session waits on a permission request, which is then
 * interrupted.
 * @param {string} agent
 */
async function attempt(agent) {
  const session = (await run.client.createSession({ agent })).data;
  const from = run.stream.recorded.length;
  const chats = run.provider.chats().length;
  await run.client.prompt(session.id, scenario.prompt);
  const end = () => run.stream.recorded.slice(from).find((/** @type {any} */ e) => e.data?.sessionID === session.id && ENDED.test(e.type));
  /** @type {any[]} */
  let requests = [];
  await until(async () => {
    if (end() !== undefined) return true;
    requests = await pending(session.id);
    return requests.length > 0;
  }, `the ${agent} session ends or asks`);
  const asked = requests.length > 0;
  if (asked) await run.client.request("POST", `/api/session/${encodeURIComponent(session.id)}/interrupt`);
  await until(async () => end() !== undefined && !JSON.stringify(await run.client.request("GET", "/api/session/active")).includes(session.id), `the ${agent} session is idle`);
  if (!asked) requests = await pending(session.id);
  return { agent, end: end(), requests, chats: run.provider.chats().slice(chats), notes: readFileSync(join(run.sandbox.work, "notes.txt"), "utf8") };
}

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b17-agent-permissions-"));
  // Each session's first request gets the edit call; a request that follows a call gets the closing text.
  const reply = (/** @type {any} */ request) => ((request.body?.messages ?? []).some((/** @type {any} */ message) => (message.tool_calls ?? []).length > 0) ? scenario.done : scenario.edit);
  run.provider = await startScriptedProvider({ port: base, reply });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url, config: scenario.config });
  for (const [path, text] of Object.entries(scenario.files)) writeFileSync(join(run.sandbox.work, path), text);
  run.server = await startServer(run.sandbox, { port: base + 2 });
  await waitForLog(run.server.log, LOADED, 600_000);
  run.client = connect(run.server);
  run.stream = run.client.events();
  await run.stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  run.attempts = [];
  for (const agent of [...scenario.agents, scenario.native]) {
    run.attempts.push(await attempt(agent));
    // oh-my-openagent ignores a second idle within 500 ms; the next session starts after that.
    await new Promise((resolve) => setTimeout(resolve, 600));
  }
  run.agents = /** @type {any[]} */ ((await run.client.request("GET", "/api/agent")).data);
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

/**
 * The tools a session's first request offered, and what the model was told about the edit call it made there (the
 * scripted provider names a call after the request it answered, `call_<n>`).
 * @param {any} attempt
 */
function outcome(attempt) {
  const first = attempt.chats[0];
  const offered = (first?.body?.tools ?? []).map((/** @type {any} */ tool) => tool.function?.name);
  const call = `call_${run.provider.chats().indexOf(first) + 1}`;
  const result = attempt.chats.flatMap((/** @type {any} */ chat) => chat.body.messages).find((/** @type {any} */ message) => message.role === "tool" && message.tool_call_id === call);
  return { offered, result: typeof result?.content === "string" ? result.content : JSON.stringify(result?.content ?? null) };
}

for (const agent of ["oracle", "explore"]) {
  test(`a session opened on ${agent} keeps oh-my-openagent's edit deny over the global ask: no permission request, the notes unchanged`, (t) => {
    const attempt = run.attempts.find((/** @type {any} */ a) => a.agent === agent);
    const { offered, result } = outcome(attempt);
    t.diagnostic(`end ${attempt.end?.type}; requests ${JSON.stringify(attempt.requests)}; edit offered ${offered.includes("edit")}; call result ${result.slice(0, 300)}`);
    assert.ok(attempt.chats.length > 0, "the model was asked");
    assert.deepEqual(attempt.requests, [], "no permission request is raised");
    assert.equal(attempt.end?.type, "session.execution.succeeded", "the session ends without waiting on a permission");
    assert.equal(attempt.notes, scenario.files["notes.txt"], "the notes are unchanged");
    assert.ok(!offered.includes("edit") || /error|denied|not allowed|rejected/i.test(result), "edit is not offered, or its call is refused");
  });
}

test("OpenCode's own build agent, which oh-my-openagent gives no rules, still asks for the same edit", (t) => {
  const attempt = run.attempts.find((/** @type {any} */ a) => a.agent === scenario.native);
  t.diagnostic(`end ${attempt.end?.type}; requests ${JSON.stringify(attempt.requests.map((/** @type {any} */ r) => ({ action: r.action, resources: r.resources })))}`);
  assert.equal(attempt.requests.length, 1, "the edit waits on one permission request");
  assert.equal(attempt.requests[0].action, "edit");
  assert.deepEqual(attempt.requests[0].resources, ["notes.txt"]);
  assert.equal(attempt.notes, scenario.files["notes.txt"], "the notes are unchanged");
});

test("the agents OpenCode lists judge the edit the same way: the global ask, then oracle's own edit deny, then the rule the user gives oracle", () => {
  const rules = (/** @type {string} */ id) => /** @type {any[]} */ (run.agents.find((/** @type {any} */ agent) => agent.id === id)?.permissions ?? []);
  assert.equal(effect(rules("oracle"), "edit", "notes.txt"), "deny");
  assert.equal(effect(rules("explore"), "edit", "notes.txt"), "deny");
  assert.equal(effect(rules("build"), "edit", "notes.txt"), "ask");
  assert.equal(effect(rules("oracle"), "read", "notes.txt"), "ask", "the global rule still governs what oracle's own rules do not name");
  const given = scenario.config.agents.oracle.permissions[0];
  const at = (/** @type {(rule: any) => boolean} */ found) => rules("oracle").findLastIndex(found);
  const global = at((rule) => rule.action === "*" && rule.resource === "*" && rule.effect === "ask");
  const own = at((rule) => rule.action === "edit" && rule.resource === "*" && rule.effect === "deny");
  const user = at((rule) => rule.action === given.action && rule.resource === given.resource && rule.effect === given.effect);
  assert.ok(global >= 0 && global < own && own < user, `oracle's rules: the global ask at ${global}, its own edit deny at ${own}, the user's rule at ${user}`);
  assert.equal(effect(rules("oracle"), given.action, "https://example.com"), given.effect, "the user's rule for oracle keeps the last word");
});
