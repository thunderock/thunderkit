// @ts-check
// oh-my-openagent's synchronous prompts through the bridge. With only Thunderkit installed, in a session of
// oh-my-openagent's Sisyphus-Junior (its rules allow `call_omo_agent`, which Sisyphus's deny):
// - the scripted model calls `call_omo_agent` for `explore` in the foreground: a child session under the parent runs
//   explore's scripted reply, offered neither `task` nor `subagent`, and the call's result carries that reply to the
//   parent's model once the child's run has ended;
// - the scripted model calls `look_at` on a small PNG: a child session of the multimodal looker gets the image as an
//   attachment of its prompt, and the looker's scripted reply reaches the parent's model.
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
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b9-sync-prompts.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
/** The child session a `call_omo_agent` result names. */
const SESSION_ID = /session_id: (ses_\S+)/;

/** @param {any} content */
const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((/** @type {any} */ part) => part.text ?? "").join(""));
/** The last message of a role in a recorded chat request. @param {any} body @param {string} role */
const lastMessage = (body, role) => body.messages.filter((/** @type {any} */ message) => message.role === role).at(-1);
/** The text of the last message of a role in a recorded chat request. @param {any} body @param {string} role */
const lastOf = (body, role) => textOf(lastMessage(body, role)?.content);
/** The names of the tools a recorded chat request offers. @param {any} chat */
const offered = (chat) => (chat.body.tools ?? []).map((/** @type {any} */ tool) => tool.function.name);

/** @type {any} */ let run = {};

/**
 * The scripted model, by what each chat request carries: the children by their prompts, the parent by its last
 * message.
 * @param {{ body: any }} request
 */
function reply({ body }) {
  const user = lastOf(body, "user");
  if (user.includes("EXPLORE-SYNC")) return { text: scenario.replies.explore };
  if (user.includes("LOOK-GOAL")) return { text: scenario.replies.looked };
  const tail = body.messages.at(-1);
  const text = textOf(tail?.content);
  if (tail?.role === "user") {
    if (text.includes(scenario.prompts.sync)) return { tool: "call_omo_agent", input: scenario.calls.sync };
    if (text.includes(scenario.prompts.look)) return { tool: "look_at", input: { ...scenario.calls.look, file_path: run.png } };
  }
  if (tail?.role === "tool") {
    if (text.includes(scenario.replies.explore)) return { text: scenario.replies.found };
    if (text.includes(scenario.replies.looked)) return { text: scenario.replies.seen };
  }
  return { text: scenario.replies.noted };
}

/** oh-my-openagent's user configuration: every agent and category on the scripted model. */
const userConfig = {
  agents: Object.fromEntries(scenario.agents.map((/** @type {string} */ name) => [name, { model: scenario.model }])),
  categories: Object.fromEntries(scenario.categories.map((/** @type {string} */ name) => [name, { model: scenario.model }])),
};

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

/** @param {number} ms */
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** @param {string} id */
const active = async (id) => JSON.stringify(await run.client.request("GET", "/api/session/active")).includes(id);
/**
 * Wait until a session has been out of the active list for a whole turn gap: oh-my-openagent ignores a second idle of
 * a session within 500 ms, and OpenCode's notice of a finished child wakes its parent.
 * @param {string} id @param {string} what
 */
async function quiet(id, what) {
  await until(async () => {
    if (await active(id)) return undefined;
    await pause(scenario.turnGapMs);
    return (await active(id)) ? undefined : true;
  }, what);
}
/** The text of the first tool result carrying a text, in the first chat request that has one. @param {string} text */
function toolResult(text) {
  for (const chat of run.provider.chats()) {
    const found = chat.body.messages.find((/** @type {any} */ message) => message.role === "tool" && textOf(message.content).includes(text));
    if (found !== undefined) return textOf(found.content);
  }
  return undefined;
}
/** The chat requests of a child, found by its prompt. @param {string} marker */
const childChats = (marker) => run.provider.chats().filter((/** @type {any} */ chat) => lastOf(chat.body, "user").includes(marker));
/** The child sessions OpenCode created under a session, as its events announced them. @param {string} parentID */
const children = (parentID) => run.stream.recorded.filter((/** @type {any} */ event) => event.type === "session.created" && event.data?.parentID === parentID).map((/** @type {any} */ event) => event.data);

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b9-sync-prompts-"));
  run.provider = await startScriptedProvider({ port: base, reply });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url, omo: userConfig });
  run.png = join(run.sandbox.work, scenario.png.name);
  writeFileSync(run.png, Buffer.from(scenario.png.base64, "base64"));
  run.server = await startServer(run.sandbox, { port: base + 2 });
  await waitForLog(run.server.log, LOADED, 600_000);
  run.client = connect(run.server);
  run.stream = run.client.events();
  await run.stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  run.agents = (await run.client.request("GET", "/api/agent")).data;
  run.parentAgent = run.agents.find((/** @type {any} */ agent) => agent.id.toLowerCase().includes(scenario.parent.toLowerCase()));
  run.session = (await run.client.createSession({ agent: run.parentAgent.id })).data;
  const parent = run.session.id;
  // The parent's model asks explore in the foreground; the call returns once explore's run has ended.
  await run.client.prompt(parent, scenario.prompts.sync);
  run.synced = await until(() => toolResult(scenario.replies.explore), "call_omo_agent's result reaches the parent's model");
  await quiet(parent, "the parent's foreground call");
  // The parent's model looks at the PNG through the multimodal looker.
  await run.client.prompt(parent, scenario.prompts.look);
  run.looked = await until(() => toolResult(scenario.replies.looked), "look_at's result reaches the parent's model");
  await quiet(parent, "the parent's look_at call");
  run.syncChild = SESSION_ID.exec(run.synced)?.[1];
  run.syncInfo = run.syncChild === undefined ? undefined : (await run.client.request("GET", `/api/session/${run.syncChild}`)).data;
  run.lookChild = children(parent).find((/** @type {any} */ child) => String(child.title).startsWith("look_at:"))?.sessionID;
  run.lookInfo = run.lookChild === undefined ? undefined : (await run.client.request("GET", `/api/session/${run.lookChild}`)).data;
  await run.stream.close();
});

after(async () => {
  // A kept run also keeps the model requests and events, for reading what each session sent.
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

test("call_omo_agent in the foreground returns explore's scripted reply from a child session under the parent", (t) => {
  t.diagnostic(`the parent (${run.parentAgent.id}) first offers: ${offered(run.provider.chats()[0]).join(", ")}`);
  t.diagnostic(`call_omo_agent: ${JSON.stringify(run.synced.slice(0, 400))}`);
  assert.ok(run.synced.includes(scenario.replies.explore), "the call's result carries the child's reply");
  assert.ok(run.syncChild, "the result names the child session");
  assert.equal(run.syncInfo.parentID, run.session.id, "the child's parent is the calling session");
  assert.equal(run.syncInfo.agent, "explore");
  const [chat] = childChats("EXPLORE-SYNC");
  assert.ok(chat, "the child's model request carries the prompt");
  const tools = offered(chat);
  t.diagnostic(`the child's request offers: ${tools.join(", ")}`);
  for (const name of ["task", "subagent"]) assert.ok(!tools.includes(name), `${name} is not offered to explore`);
  assert.ok(tools.includes("read"), "tools explore keeps are offered");
  const log = run.server.log();
  assert.match(log, new RegExp(`\\[thunderkit\\] oh-my-openagent created session ${run.syncChild} under ${run.session.id}`));
  assert.match(log, new RegExp(`\\[thunderkit\\] oh-my-openagent's prompt to session ${run.syncChild} answered after its run, with reply msg_`), "the prompt is answered once the child's run ended, with its reply");
});

test("look_at gives the multimodal looker the PNG as an attachment, and the looker's scripted reply reaches the parent's model", (t) => {
  const [chat] = childChats("LOOK-GOAL");
  assert.ok(chat, "the looker's model request carries look_at's prompt");
  const content = lastMessage(chat.body, "user").content;
  t.diagnostic(`the looker's prompt: ${JSON.stringify(content).slice(0, 600)}`);
  const images = (Array.isArray(content) ? content : []).filter((/** @type {any} */ part) => part.type === "image_url");
  assert.equal(images.length, 1, "the prompt carries one image");
  assert.equal(images[0].image_url.url, `data:image/png;base64,${scenario.png.base64}`, "the PNG itself");
  assert.equal(run.lookInfo.parentID, run.session.id, "the looker's session is a child of the calling session");
  assert.equal(run.lookInfo.agent, run.agents.find((/** @type {any} */ agent) => agent.id.includes("multimodal-looker"))?.id, "it runs the multimodal looker");
  t.diagnostic(`look_at: ${JSON.stringify(run.looked.slice(0, 300))}`);
  assert.ok(run.looked.includes(scenario.replies.looked), "the looker's reply reaches the parent's model");
  assert.match(run.server.log(), /\[thunderkit\] oh-my-openagent's prompt reaches OpenCode as a prompt with attachments/);
});
