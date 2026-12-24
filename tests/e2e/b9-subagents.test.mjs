// @ts-check
// oh-my-openagent delegates to subagents and background tasks through the bridge. With only Thunderkit installed, in a
// session of oh-my-openagent's default agent (Sisyphus):
// - the scripted model calls oh-my-openagent's `task` for `explore` in the background (it replaces OpenCode's own
//   `subagent`, as it replaced 1.x's `task`); a child session whose parent is the Sisyphus session runs explore's
//   scripted reply, with explore's prompt, the skill the task loads as system text, and without the tools
//   oh-my-openagent switches off for it;
// - when the child finishes, oh-my-openagent wakes the parent, whose `background_output` call returns the child's text;
// - a second background task whose model request stalls is cancelled with `background_cancel`: the child's work ends
//   interrupted and its model request is dropped;
// - a quick task in the foreground runs in a child session whose permission rules (oh-my-openagent's own and its tool
//   switches) reach oh-my-openagent as on OpenCode 1.19.6, so the child's native prompt frame leaves the denied tools out;
//   the child runs on its category's `high` variant, and continuing the task with its `task_id` keeps that variant;
// - oh-my-openagent's tmux integration stays off: no pane is opened for either child.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b9-subagents.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const ENDED = /^session\.execution\.(succeeded|failed|interrupted)$/;
const TASK_ID = /\bbg_[0-9a-f]{6,}\b/g;

/** @param {any} content */
const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((/** @type {any} */ part) => part.text ?? "").join(""));
/** The text of the last message of a role in a recorded chat request. @param {any} body @param {string} role */
const lastOf = (body, role) => textOf(body.messages.filter((/** @type {any} */ message) => message.role === role).at(-1)?.content);
/** The background task ids a request's history names, oldest first. @param {any} body */
const taskIDs = (body) => [...new Set(body.messages.filter((/** @type {any} */ message) => message.role !== "system").map((/** @type {any} */ message) => textOf(message.content)).join("\n").match(TASK_ID) ?? [])];
/** The names of the tools a recorded chat request offers. @param {any} chat */
const offered = (chat) => (chat.body.tools ?? []).map((/** @type {any} */ tool) => tool.function.name);
/** Whether an OpenCode permission wildcard matches a value. @param {string} pattern @param {string} value */
const matches = (pattern, value) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "s").test(value);

/**
 * The scripted model, by what each chat request carries: the children by their task prompts, the parent by its last
 * message.
 * @param {{ body: any }} request
 */
function reply({ body }) {
  const user = lastOf(body, "user");
  if (user.includes("EXPLORE-FIND")) return { text: scenario.replies.explore };
  if (user.includes("EXPLORE-STALL")) return { stall: true };
  if (user.includes("QUICK-CHECK")) return { text: scenario.replies.quick };
  if (user.includes("QUICK-AGAIN")) return { text: scenario.replies.again };
  const tail = body.messages.at(-1);
  const text = textOf(tail?.content);
  if (tail?.role === "user") {
    if (text.includes(scenario.prompts.delegate)) return { tool: "task", input: scenario.tasks.find };
    if (text.includes(scenario.prompts.slow)) return { tool: "task", input: scenario.tasks.slow };
    if (text.includes(scenario.prompts.cancel)) return { tool: "background_cancel", input: { taskId: taskIDs(body).at(-1) } };
    if (text.includes(scenario.prompts.quick)) return { tool: "task", input: scenario.tasks.quick };
    if (text.includes(scenario.prompts.again)) return { tool: "task", input: { ...scenario.tasks.again, task_id: run.quick } };
    if (text.includes("[BACKGROUND TASK COMPLETED]")) return { tool: "background_output", input: { task_id: taskIDs(body)[0] } };
  }
  if (tail?.role === "tool") {
    if (text.includes("EXPLORE-RESULT")) return { text: scenario.replies.found };
    if (text.includes("Background task launched")) return { text: taskIDs(body).length > 1 ? scenario.replies.launched : scenario.replies.waiting };
    if (text.includes("Task cancelled successfully")) return { text: scenario.replies.cancelled };
    if (text.includes("QUICK-RECHECKED")) return { text: scenario.replies.rechecked };
    if (text.includes("QUICK-RESULT")) return { text: scenario.replies.confirmed };
  }
  return { text: scenario.replies.noted };
}

/** oh-my-openagent's user configuration: every agent and category on the scripted model. */
const userConfig = {
  agents: Object.fromEntries(scenario.agents.map((/** @type {string} */ name) => [name, { model: scenario.model }])),
  categories: Object.fromEntries(scenario.categories.map((/** @type {string} */ name) => [name, { model: scenario.model, ...(scenario.variants[name] === undefined ? {} : { variant: scenario.variants[name] }) }])),
};

/** @type {any} */ let run = {};

/**
 * Poll until `check` gives a value other than undefined.
 * @template T @param {() => T | undefined | Promise<T | undefined>} check @param {string} what @param {number} [timeoutMs]
 * @returns {Promise<T>}
 */
async function until(check, what, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`${what}: not within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** The executions of a session that ended, in order. @param {string} id */
const ends = (id) => run.stream.recorded.filter((/** @type {any} */ event) => event.data?.sessionID === id && ENDED.test(event.type));
/** @param {string} id */
const active = async (id) => JSON.stringify(await run.client.request("GET", "/api/session/active")).includes(id);
/** Wait until a session has ended `count` executions and left the active list. @param {string} id @param {number} count @param {string} what */
async function settled(id, count, what) {
  await until(() => (ends(id).length >= count ? true : undefined), what);
  await until(async () => ((await active(id)) ? undefined : true), `${what}: the session leaves the active list`);
}
/**
 * Wait until a session has been out of the active list for a whole turn gap: oh-my-openagent ignores a second idle of
 * a session within 500 ms, and a wake-up it sends starts another turn.
 * @param {string} id @param {string} what
 */
async function quiet(id, what) {
  await until(async () => {
    if (await active(id)) return undefined;
    await pause(scenario.turnGapMs);
    return (await active(id)) ? undefined : true;
  }, what);
}
/**
 * The first chat request with a tool result carrying a text (OpenCode's own notice of a child that stopped can follow
 * the result in the same request).
 * @param {string} text
 */
const answered = (text) => run.provider.chats().find((/** @type {any} */ chat) => chat.body.messages.some((/** @type {any} */ message) => message.role === "tool" && textOf(message.content).includes(text)));
/** The child sessions of a session, in the order OpenCode created them. @param {string} parentID */
const children = (parentID) => run.stream.recorded.filter((/** @type {any} */ event) => event.type === "session.created" && event.data?.parentID === parentID).map((/** @type {any} */ event) => event.data.sessionID);
/** @param {number} ms */
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b9-subagents-"));
  run.provider = await startScriptedProvider({ port: base, reply });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url, omo: userConfig });
  run.server = await startServer(run.sandbox, { port: base + 2 });
  await waitForLog(run.server.log, LOADED, 600_000);
  run.client = connect(run.server);
  run.stream = run.client.events();
  await run.stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  run.agents = (await run.client.request("GET", "/api/agent")).data;
  // A session of oh-my-openagent's default agent; its model delegates the search to explore in the background.
  run.session = (await run.client.createSession({})).data;
  const parent = run.session.id;
  await run.client.prompt(parent, scenario.prompts.delegate);
  // The child's reply finishes the task; oh-my-openagent wakes the parent, whose model reads it with background_output.
  run.found = await until(() => answered("EXPLORE-RESULT"), "background_output's result reaches the parent's model");
  [run.child] = await until(() => (children(parent).length >= 1 ? children(parent) : undefined), "the explore child session");
  await settled(run.child, 1, "the explore child's turn");
  await quiet(parent, "the parent's turns after the first task");
  // A second background task whose model request stalls, then cancelled from the parent's next turn.
  await run.client.prompt(parent, scenario.prompts.slow);
  run.stalled = await until(() => run.provider.stalled()[0], "the second child's model request stalls");
  run.slow = await until(() => children(parent)[1], "the second child session");
  await until(() => (run.provider.chats().filter((/** @type {any} */ chat) => lastOf(chat.body, "tool").includes("Background task launched")).length >= 2 ? true : undefined), "the second launch reaches the parent's model");
  await quiet(parent, "the parent's second launch turn");
  await run.client.prompt(parent, scenario.prompts.cancel);
  run.cancelled = await until(() => answered("Task cancelled successfully"), "background_cancel's result reaches the parent's model");
  await settled(run.slow, 1, "the cancelled child's turn");
  await until(() => (run.stalled.aborted === true ? true : undefined), "the stalled model request is dropped", 30_000);
  await quiet(parent, "the parent's cancelling turn");
  // A quick task in the foreground: oh-my-openagent creates its child (Sisyphus-Junior, whose prompt has a native
  // frame) with permission rules and switches tools off for it.
  await run.client.prompt(parent, scenario.prompts.quick);
  run.confirmed = await until(() => answered("QUICK-RESULT"), "the quick task's result reaches the parent's model");
  await quiet(parent, "the parent's quick task turn");
  run.quick = children(parent).find((/** @type {string} */ id) => id !== run.child && id !== run.slow);
  run.quickInfo = (await run.client.request("GET", `/api/session/${run.quick}`)).data;
  // The same task continued with its task_id: oh-my-openagent prompts the child again with the model and variant it reads
  // back from the child's messages.
  await run.client.prompt(parent, scenario.prompts.again);
  run.rechecked = await until(() => answered("QUICK-RECHECKED"), "the continued quick task's result reaches the parent's model");
  await quiet(parent, "the parent's continuation turn");
  run.childInfo = (await run.client.request("GET", `/api/session/${run.child}`)).data;
  [run.skillFile] = globSync(join(run.sandbox.cache, "opencode/npm/**/node_modules/oh-my-opencode/packages/shared-skills/skills", scenario.tasks.find.load_skills[0], "SKILL.md"));
  run.slowInfo = (await run.client.request("GET", `/api/session/${run.slow}`)).data;
  await run.stream.close();
  run.omoLog = readFileSync(join(run.sandbox.tmp, "oh-my-opencode.log"), "utf8");
});

after(async () => {
  // A kept run also keeps the model requests, for reading what each session sent.
  if (process.env.THUNDERKIT_E2E_KEEP !== undefined && run.provider !== undefined) {
    writeFileSync(join(run.scratch, "requests.json"), JSON.stringify(run.provider.requests, null, 1));
    writeFileSync(join(run.scratch, "events.json"), JSON.stringify(run.stream?.recorded ?? [], null, 1));
  }
  await run.stream?.close();
  await run.server?.stop();
  await run.provider?.close();
  await run.registry?.close();
  if (process.env.THUNDERKIT_E2E_KEEP === undefined) {
    for (const path of [run.sandbox?.root, run.scratch]) if (path) rmSync(path, { recursive: true, force: true });
  }
});

/** The chat requests of a child, found by its task prompt. @param {string} marker */
const childChats = (marker) => run.provider.chats().filter((/** @type {any} */ chat) => lastOf(chat.body, "user").includes(marker));
/** oh-my-openagent's native prompt frame in a recorded request's system text. @param {any} chat */
const frameOf = (chat) => chat.body.messages.filter((/** @type {any} */ message) => message.role === "system").map((/** @type {any} */ message) => textOf(message.content)).join("\n").match(/<omo-model-core ref="[0-9a-f]{16}">\n([\s\S]*?)<\/omo-model-core>/)?.[1];
/** The tools a native prompt frame lists under its available tools. @param {string} frame */
const frameTools = (frame) => [...(frame.split("## Available Tools")[1]?.split(/\n## /)[0] ?? "").matchAll(/^- ([\w-]+): /gm)].map((match) => match[1]);

test("Sisyphus's model gets oh-my-openagent's task in place of OpenCode's subagent and launches explore in the background", (t) => {
  const first = run.provider.chats()[0];
  const tools = offered(first);
  t.diagnostic(`the parent's first request offers: ${tools.join(", ")}`);
  const task = first.body.tools.find((/** @type {any} */ tool) => tool.function.name === "task");
  assert.ok(task, "oh-my-openagent's task is offered");
  for (const field of ["subagent_type", "run_in_background", "load_skills", "prompt"]) assert.ok(field in task.function.parameters.properties, `task takes ${field}`);
  assert.ok(!tools.includes("subagent"), "OpenCode's own subagent is not offered: oh-my-openagent's task replaces it");
  assert.match(run.server.log(), /\[thunderkit\] oh-my-openagent's task replaces OpenCode's subagent, OpenCode 2's name for OpenCode 1\.x's task tool\n/);
  assert.equal(run.server.log().split("oh-my-openagent's task replaces OpenCode's subagent").length, 2, "the replacement is logged once");
  const sisyphus = run.agents[0];
  assert.match(sisyphus.id, /Sisyphus/, "oh-my-openagent's default agent is Sisyphus");
  const step = run.stream.recorded.find((/** @type {any} */ event) => event.type === "session.step.started" && event.data?.sessionID === run.session.id);
  assert.equal(step.data.agent, sisyphus.id, "the session runs it");
  const launched = run.provider.chats().find((/** @type {any} */ chat) => lastOf(chat.body, "tool").includes("Background task launched"));
  assert.ok(launched, "the task call launched a background task");
  assert.match(lastOf(launched.body, "tool"), /Agent: explore/);
});

test("a child session under the Sisyphus session runs explore's scripted reply, without the tools switched off for it", (t) => {
  assert.equal(run.childInfo.parentID, run.session.id, "the child's parent is the Sisyphus session");
  assert.equal(run.childInfo.agent, "explore", "the child runs explore");
  // The tools oh-my-openagent's prompt switches off for explore are the child's permission rules.
  for (const action of ["task", "subagent", "call_omo_agent", "question", "write", "edit"]) {
    assert.ok(run.childInfo.permissions?.some((/** @type {any} */ rule) => rule.action === action && rule.resource === "*" && rule.effect === "deny"), `the child's rules deny ${action}`);
  }
  assert.equal(ends(run.child)[0].type, "session.execution.succeeded");
  const [chat] = childChats("EXPLORE-FIND");
  assert.ok(chat, "the child's model request carries the task prompt");
  assert.ok(lastOf(chat.body, "user").includes(scenario.marker), "as oh-my-openagent's internal prompt");
  const explore = run.agents.find((/** @type {any} */ agent) => agent.id === "explore");
  assert.ok(lastOf(chat.body, "system").includes(explore.system.split("\n")[0]), "the child's request carries explore's prompt");
  // oh-my-openagent's own rules for explore deny its `task`, under the action its task tool is checked by.
  const taskRule = explore.permissions.findLast((/** @type {any} */ rule) => matches(rule.action, "task") && matches(rule.resource, "*"));
  t.diagnostic(`explore's last rule for task: ${JSON.stringify(taskRule)}`);
  assert.equal(taskRule?.effect, "deny", "explore's own rules deny oh-my-openagent's task");
  // The skill the task loads (`load_skills`) reaches the child as the prompt's system text.
  const heading = readFileSync(run.skillFile, "utf8").split("\n").find((line) => line.startsWith("# "));
  t.diagnostic(`loaded skill heading: ${JSON.stringify(heading)}`);
  assert.ok(heading !== undefined && lastOf(chat.body, "system").includes(heading), "the child's request carries the loaded skill as system text");
  const tools = offered(chat);
  t.diagnostic(`the child's request offers: ${tools.join(", ")}`);
  for (const name of ["task", "subagent", "call_omo_agent", "question", "write", "edit"]) assert.ok(!tools.includes(name), `${name} is switched off in the child`);
  assert.ok(tools.includes("read"), "tools explore keeps are offered");
  assert.match(run.server.log(), new RegExp(`\\[thunderkit\\] oh-my-openagent created session ${run.child} under ${run.session.id}`));
});

test("background_output returns the child's text to the parent once oh-my-openagent wakes it", (t) => {
  const wake = run.provider.chats().find((/** @type {any} */ chat) => lastOf(chat.body, "user").includes("[BACKGROUND TASK COMPLETED]"));
  assert.ok(wake, "oh-my-openagent's completion notice reaches the parent's model");
  t.diagnostic(`notice: ${JSON.stringify(lastOf(wake.body, "user").slice(0, 300))}`);
  const result = textOf(run.found.body.messages.find((/** @type {any} */ message) => message.role === "tool" && textOf(message.content).includes("EXPLORE-RESULT")).content);
  t.diagnostic(`background_output: ${JSON.stringify(result.slice(0, 300))}`);
  assert.ok(result.includes(scenario.replies.explore), "the result carries the child's reply");
  assert.match(run.server.log(), /\[thunderkit\] oh-my-openagent's promptAsync reaches OpenCode as a prompt/);
});

test("background_cancel on a stalled child leaves it interrupted and drops its model request", (t) => {
  const cancel = run.cancelled;
  assert.ok(cancel, "background_cancel reports the task cancelled");
  const result = textOf(cancel.body.messages.find((/** @type {any} */ message) => message.role === "tool" && textOf(message.content).includes("Task cancelled successfully")).content);
  t.diagnostic(`background_cancel: ${JSON.stringify(result.slice(0, 300))}`);
  assert.ok(result.includes(run.slow), "for the stalled child's session");
  assert.equal(childChats("EXPLORE-STALL").length, 1, "the child's one model request stalled");
  assert.equal(run.stalled.aborted, true, "the stalled request was dropped");
  assert.equal(ends(run.slow)[0].type, "session.execution.interrupted");
  assert.equal(run.slowInfo.outcome, "interrupted");
  assert.match(run.server.log(), new RegExp(`\\[thunderkit\\] oh-my-openagent stopped session ${run.slow}`));
});

test("a child session gets oh-my-openagent's native prompt frame without the tools its session rules deny, as on OpenCode 1.19.6", (t) => {
  const [chat] = childChats("QUICK-CHECK");
  assert.ok(chat, "the quick task's child sent its model request");
  const frame = frameOf(chat);
  assert.ok(frame !== undefined, "the child's request carries oh-my-openagent's native prompt frame");
  const listed = frameTools(frame);
  t.diagnostic(`the child's frame lists: ${listed.join(", ")}`);
  // oh-my-openagent reads the child's rules through session.get and session.updated, in OpenCode 1.19.6's shape.
  const denied = run.quickInfo.permissions.filter((/** @type {any} */ rule) => rule.resource === "*" && rule.effect === "deny").map((/** @type {any} */ rule) => rule.action);
  t.diagnostic(`the child's session rules deny: ${denied.join(", ")}`);
  const parent = frameTools(frameOf(run.provider.chats()[0]));
  t.diagnostic(`the parent's frame lists: ${parent.join(", ")}`);
  const dropped = denied.filter((name) => parent.includes(name));
  assert.ok(dropped.includes("question"), "the child's rules deny a tool the parent's frame lists");
  for (const name of dropped) assert.ok(!listed.includes(name), `${name}, which the child's rules deny, is left out of its frame`);
  assert.ok(listed.includes("read"), "tools the child keeps stay in its frame");
  assert.match(run.server.log(), new RegExp(`\\[thunderkit\\] oh-my-openagent created session ${run.quick} under ${run.session.id}`));
});

test("a task continued with its task_id keeps the child's model variant, as oh-my-openagent reads it back from the child's messages", (t) => {
  const [first] = childChats("QUICK-CHECK");
  const [again] = childChats("QUICK-AGAIN");
  assert.ok(again, "the continuation reached the child's model");
  assert.equal(first.body.scripted_variant, "high", "the quick task's child runs on its category's high variant");
  assert.equal(again.body.scripted_variant, "high", "the continued child still runs on the high variant");
  const selected = run.stream.recorded.filter((/** @type {any} */ event) => event.type === "session.model.selected" && event.data?.sessionID === run.quick).map((/** @type {any} */ event) => event.data.model);
  t.diagnostic(`the child's model selections: ${JSON.stringify(selected)}`);
  assert.ok(selected.every((/** @type {any} */ model) => model.variant === "high"), "nothing switched the child to the model without its variant");
});

test("oh-my-openagent's tmux integration is off: no pane for either child", () => {
  assert.match(run.server.log(), /\[thunderkit\] oh-my-openagent's tmux panes for child sessions are off/);
  assert.match(run.omoLog, /\[tmux-session-manager\] initialized[^\n]*"configEnabled":false/);
  const skipped = run.omoLog.split("\n").filter((line) => line.includes("[background-agent] Skipping tmux callback - condition not met"));
  assert.ok(skipped.length >= 2, "both launches skip the tmux pane");
});
