// @ts-check
// oh-my-openagent sees OpenCode 2's sessions through the bridge's events and client reads. With only Thunderkit
// installed:
// - oh-my-openagent's own HTTP clients reach only the bridge's loopback responder, whose 404s send them back to the
//   bridge, and no OpenCode 1.x route reaches the scripted provider or the OpenCode 2 server;
// - after a scripted two-turn session, oh-my-openagent's `session_read` returns both turns, and the bridge log shows
//   them served from the transcript built from OpenCode's events;
// - `session_list` lists the session, and an OpenCode 1.x session left in the data directory appears beside it;
// - oh-my-openagent's provider reads come from OpenCode's model and provider domains (its ultrawork variant override
//   validates a variant only OpenCode's model list declares), and no `auth.json` is read.
// `THUNDERKIT_E2E_RECORD=1` rewrites the recorded event stream the event translation unit tests replay.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { SCRIPTED_MODELS, startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b5-events.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const EVENTS = /\[thunderkit\] OpenCode events reach oh-my-openagent as OpenCode 1\.x events/;
const { prompts, replies, leftover } = scenario;

/** The scripted model with a second variant, `max`, that only OpenCode's model list declares. */
const MODELS = { m1: { ...SCRIPTED_MODELS.m1, variants: [...SCRIPTED_MODELS.m1.variants, { id: "max", body: { scripted_variant: "max" } }] } };

/**
 * oh-my-openagent's user configuration: every agent and category on the scripted model; its default agent's ultrawork
 * variant (an OpenCode-only agent key, so under `[opencode]`).
 */
const userConfig = {
  agents: Object.fromEntries(scenario.agents.map((/** @type {string} */ name) => [name, { model: scenario.model }])),
  categories: Object.fromEntries(scenario.categories.map((/** @type {string} */ name) => [name, { model: scenario.model }])),
  "[opencode]": { agents: { [scenario.ultrawork.agent]: { ultrawork: { variant: scenario.ultrawork.variant } } } },
};

/** @type {any} */ let run = {};

/** The scripted replies, in the order the chat requests arrive. */
const PLAN = [
  () => ({ text: replies.first }),
  () => ({ tool: "session_read", input: { session_id: run.session.id } }),
  () => ({ text: replies.read }),
  () => ({ tool: "session_list", input: {} }),
  () => ({ text: replies.list }),
  () => ({ text: replies.ultrawork }),
];

/**
 * An OpenCode 1.x session left in the data directory: session, message and part files as OpenCode 1.x stored them.
 * @param {string} data the sandbox's data directory @param {string} work the project directory
 */
function plantLeftover(data, work) {
  const storage = join(data, "opencode", "storage");
  const time = Date.parse("2026-01-02T03:04:05Z");
  const files = {
    [join(storage, "session", "global", `${leftover.session}.json`)]: { id: leftover.session, slug: "left-over", projectID: "global", directory: work, title: leftover.title, version: "1.19.6", time: { created: time, updated: time } },
    [join(storage, "message", leftover.session, `${leftover.message}.json`)]: { id: leftover.message, sessionID: leftover.session, role: "user", time: { created: time }, agent: "build", model: { providerID: "scripted", modelID: "m1" } },
    [join(storage, "part", leftover.message, `${leftover.part}.json`)]: { id: leftover.part, sessionID: leftover.session, messageID: leftover.message, type: "text", text: leftover.text },
  };
  for (const [path, value] of Object.entries(files)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(value)}\n`);
  }
}

/**
 * Prompt a session and wait until its execution ends and the server no longer lists it as active.
 * @param {string} sessionID @param {string} text
 */
async function turn(sessionID, text) {
  const mark = run.stream.recorded.length;
  const chats = run.provider.chats().length;
  const prompted = await run.client.prompt(sessionID, text);
  const deadline = Date.now() + 120_000;
  /** @type {any} */
  let end;
  while (end === undefined) {
    if (Date.now() > deadline) throw new Error(`session ${sessionID} did not end`);
    end = run.stream.recorded.slice(mark).find((/** @type {any} */ e) => e.data?.sessionID === sessionID && /^session\.execution\.(succeeded|failed|interrupted)$/.test(e.type));
    if (end === undefined) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  while (JSON.stringify(await run.client.request("GET", "/api/session/active")).includes(sessionID)) {
    if (Date.now() > deadline) throw new Error(`session ${sessionID} still active`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return { id: prompted?.data?.id, ended: end.type, chats: run.provider.chats().slice(chats) };
}

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b5-events-"));
  run.provider = await startScriptedProvider({ port: base, reply: (_request, chatIndex) => (PLAN[chatIndex - 1] ?? (() => ({ text: "Scenario finished." })))() });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url, omo: userConfig, models: MODELS });
  plantLeftover(run.sandbox.data, run.sandbox.work);
  run.server = await startServer(run.sandbox, { port: base + 2 });
  await waitForLog(run.server.log, LOADED, 600_000);
  await waitForLog(run.server.log, EVENTS, 30_000);
  // oh-my-openagent serves two of its skills from a local source of its own (`config` hook `skills.urls`).
  run.skillSource = (await waitForLog(run.server.log, /oh-my-openagent skills \(\d+ from its package and \d+ from (http:\/\/127\.0\.0\.1:\d+)\//, 30_000))[1];
  run.client = connect(run.server);
  run.stream = run.client.events();
  await run.stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  run.session = (await run.client.createSession({ agent: "build" })).data;
  run.first = await turn(run.session.id, prompts.first);
  run.second = await turn(run.session.id, prompts.second);
  run.third = await turn(run.session.id, prompts.third);
  run.child = (await run.client.createSession({ agent: "build", parentID: run.session.id })).data;
  run.ultra = (await run.client.createSession({})).data;
  run.ultrawork = await turn(run.ultra.id, prompts.ultrawork);
  await run.stream.close();
  if (process.env.THUNDERKIT_E2E_RECORD !== undefined) {
    const fixture = join(repo, "tests/e2e/fixtures/b5-two-turns.events.json");
    const recorded = run.stream.recorded.filter((/** @type {any} */ event) => [run.session.id, run.child.id].includes(event.data?.sessionID));
    writeFileSync(fixture, `${JSON.stringify(recorded, null, 2).replaceAll(run.sandbox.root, "<sandbox>")}\n`);
  }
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

/** @param {any} content */
const textOf = (content) => (typeof content === "string" ? content : content.map((/** @type {any} */ part) => part.text ?? "").join(""));
/** The result of the last tool call in a recorded chat request. @param {any} chat */
const lastResult = (chat) => textOf(chat.body.messages.filter((/** @type {any} */ m) => m.role === "tool").at(-1).content);
/** The OpenCode 1.x routes a log line names as a request path (at the start of a value or after an address). */
const v1Routes = (/** @type {string} */ text) => scenario.routes.filter((/** @type {string} */ route) => new RegExp(`(?:^|[\\s"'=]|:\\d+)${route.replaceAll("/", "\\/")}(?![\\w-])`).test(text));

/** Whether a request path is one of the OpenCode 1.x routes oh-my-openagent's own clients call. @param {string} path */
const isV1Route = (path) => scenario.routes.some((/** @type {string} */ route) => path === route || path.startsWith(`${route}/`));

test("oh-my-openagent's own HTTP clients reach only the bridge's loopback responder, and no OpenCode 1.x route reaches the scripted provider or the OpenCode 2 server", (t) => {
  const responder = run.server.log().match(/\[thunderkit\] oh-my-openagent's own HTTP clients get (http:\/\/127\.0\.0\.1:\d+), a loopback responder that answers 404 to every route/);
  assert.ok(responder, "the bridge starts its loopback responder");
  assert.notEqual(responder[1], run.server.url);
  const routes = [...run.server.log().matchAll(/\[thunderkit\] oh-my-openagent's own HTTP client called (\S+) (\S+): answered 404, so it uses the bridge/g)].map((match) => [match[1], match[2]]);
  t.diagnostic(`routes the responder answered: ${routes.map((route) => route.join(" ")).join(", ")}`);
  assert.ok(routes.some(([method, path]) => method === "GET" && path === "/experimental/session"), "session_list's own session client asked the responder");
  assert.deepEqual(routes.filter(([, path]) => !isV1Route(path)), [], "the responder answered only oh-my-openagent's OpenCode 1.x routes");
  const providerPaths = [...new Set(run.provider.requests.map((/** @type {any} */ request) => request.path))];
  t.diagnostic(`scripted provider paths: ${providerPaths.join(", ")}`);
  assert.deepEqual(providerPaths, ["/v1/chat/completions"]);
  // OpenCode 2.6.6 logs bus events, not HTTP requests: no line of its log names an OpenCode 1.x route, and
  // oh-my-openagent's own log names no address but the responder's and its own skill source's.
  const serverLines = run.server.log().split("\n").filter((line) => !line.startsWith("[thunderkit]") && v1Routes(line).length > 0);
  assert.deepEqual(serverLines, [], "the OpenCode 2 server log names no OpenCode 1.x route");
  const omoLog = readFileSync(join(run.sandbox.tmp, "oh-my-opencode.log"), "utf8");
  const addresses = [...new Set([...omoLog.matchAll(/https?:\/\/(?:127\.0\.0\.1|localhost):\d+/g)].map((match) => match[0]))];
  t.diagnostic(`addresses in oh-my-openagent's log: ${addresses.join(", ")}; responder ${responder[1]}; skill source ${run.skillSource}`);
  assert.deepEqual(addresses.filter((address) => address !== responder[1] && address !== run.skillSource), []);
  assert.ok(!omoLog.includes(run.server.url), "oh-my-openagent never addressed the OpenCode 2 server");
});

test("after a scripted two-turn session, oh-my-openagent's session_read returns both turns, served from the event-built transcript", (t) => {
  assert.equal(run.first.ended, "session.execution.succeeded");
  assert.equal(run.second.ended, "session.execution.succeeded");
  assert.equal(run.second.chats.length, 2);
  const result = lastResult(run.second.chats[1]);
  t.diagnostic(`session_read: ${JSON.stringify(result.slice(0, 600))}`);
  const first = result.indexOf(prompts.first);
  const answer = result.indexOf(replies.first);
  const second = result.indexOf(prompts.second);
  assert.ok(first !== -1 && answer > first && second > answer, "the first prompt, its answer and the second prompt, in order");
  assert.match(result, /\[user \(build\)\]/);
  assert.match(result, /\[assistant \(build\)\]/);
  const served = [...run.server.log().matchAll(new RegExp(`\\[thunderkit\\] session ${run.session.id}: (\\d+) messages served from the event-built transcript \\(([^)]*)\\)`, "g"))];
  assert.ok(served.length > 0, "the bridge log shows the transcript it served");
  const ids = served.map((match) => match[2]).join(" ");
  t.diagnostic(`served: ${served.map((match) => match[0].slice(0, 300)).join(" | ")}`);
  for (const id of [run.first.id, run.second.id]) assert.ok(typeof id === "string" && ids.includes(`user ${id}`), `the prompt ${id} was served from the transcript`);
  assert.match(ids, /assistant msg_/);
});

test("session_list lists the session, and an OpenCode 1.x session left in the data directory appears beside it", (t) => {
  assert.equal(run.third.ended, "session.execution.succeeded");
  assert.equal(run.third.chats.length, 2);
  const result = lastResult(run.third.chats[1]);
  t.diagnostic(`session_list: ${JSON.stringify(result.slice(0, 600))}`);
  assert.ok(result.includes(run.session.id), "the session appears");
  // oh-my-openagent merges the sessions OpenCode 1.x stored as files into its list: a leftover appears too.
  assert.ok(result.includes(leftover.session), "the OpenCode 1.x session appears");
});

test("oh-my-openagent's provider reads come from OpenCode's model and provider domains, and no auth.json is read", (t) => {
  assert.equal(run.ultrawork.ended, "session.execution.succeeded");
  const variants = run.ultrawork.chats.map((/** @type {any} */ chat) => chat.body.scripted_variant ?? null);
  t.diagnostic(`ultrawork prompt variants: ${JSON.stringify(variants)}`);
  assert.deepEqual(variants, [scenario.ultrawork.variant], "the variant only OpenCode's model list declares was validated and served");
  assert.match(run.server.log(), /\[thunderkit\] oh-my-openagent's provider\.list served from OpenCode's agent, model and provider domains/);
  assert.equal(existsSync(join(run.sandbox.data, "opencode", "auth.json")), false, "OpenCode 2 keeps no auth.json");
  const omoLog = readFileSync(join(run.sandbox.tmp, "oh-my-opencode.log"), "utf8");
  assert.doesNotMatch(omoLog, /Failed to read auth\.json/);
});
