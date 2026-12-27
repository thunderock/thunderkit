// @ts-check
// Every kind of agent walks the fallback chain oh-my-openagent's configuration gives it, on OpenCode 2. Two scripted
// providers (`scripted` with m1 and m2, `backup` with b1 and b2); `runtime_fallback` on with three attempts; every
// agent below gets the chain m1 -> b1 -> m2 -> b2 under `agents.<name>` (`model` m1 and three `fallback_models`):
// OpenCode's built-ins `general`, `build` and `plan`, an agent of the configuration's `agents` entries, and agents
// defined by agent files (a subagent, a subagent without a model line, a primary agent). oh-my-openagent's own agents
// walk in b16.
// - a session of each agent whose model and first two fallbacks are refused (HTTP 429) is answered by the third
//   fallback, and the providers see one request per model, in the chain's order;
// - a session of each agent every model refuses asks each model of the chain once, in order, and nothing more: the
//   turn ends with an error naming the models tried;
// - a child session the task tool spawns for a file-defined subagent and for a configuration agent walks the same way,
//   and its parent gets the answer;
// - every agent OpenCode lists is of a kind these tests cover.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { omoFallbackAgent } from "../../opencode/bridge/omo-chains.js";
import { createSandbox, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b20-every-agent-fallback.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const RERUN = /\[thunderkit\] oh-my-openagent's configuration hook ran again/;
const REGISTERED = /\[thunderkit\] registered \d+ oh-my-openagent agents \(default [^)]*\): (.*)$/m;
const SPENT = "runtime fallback is spent";
const CHAIN_NAMED = /runtime fallback is spent: tried scripted\/m1, backup\/b1, scripted\/m2, backup\/b2; none answered/;

/** @type {any} */ let run = {};

/** The provider and model a recorded chat request went to: `backup/b1` for `/backup/v1/chat/completions`. @param {any} request */
const modelOf = (request) => `${request.path.startsWith("/backup/") ? "backup" : "scripted"}/${request.body?.model}`;

/** The text of a chat message's content. @param {any} content */
const textOf = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part?.text ?? "").join("") : "");

/** The text of every user message of a chat request. @param {any} body */
const usersOf = (body) => (body?.messages ?? []).filter((/** @type {any} */ message) => message.role === "user").map((/** @type {any} */ message) => textOf(message.content)).join("\n");

const pause = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A session's prompt for an agent; its requests carry the marker. @param {string} agent */
const markerOf = (agent) => `KIND:${agent}:`;
/** A session's prompt for an agent while every model refuses; its requests carry the marker. @param {string} agent */
const spentMarkerOf = (agent) => `SPENT:${agent}:`;
/** A child's task prompt; its requests carry the marker. @param {string} agent */
const childMarkerOf = (agent) => `CHILD:${agent}:`;
/** A parent's prompt asking for a child of `agent`. @param {string} agent */
const parentMarkerOf = (agent) => `PARENT:${agent}:`;

/**
 * The scripted models: a parent delegates its child through the task tool once and answers with the tool's result
 * once its conversation holds one; any other request is refused on a refused model of the current phase and answered
 * otherwise.
 * @param {any} request
 */
function reply(request) {
  const body = request.body;
  const messages = /** @type {any[]} */ (body?.messages ?? []);
  const users = usersOf(body);
  const parent = scenario.children.find((/** @type {string} */ child) => users.includes(parentMarkerOf(child)) && !users.includes(childMarkerOf(child)));
  if (parent !== undefined) {
    // The roles closing each parent request, to show where the task tool's result sits.
    run.parentTails.push(messages.slice(-2).map((message) => message.role));
    const result = messages.findLast((message) => message.role === "tool");
    if (result !== undefined) return { text: `Parent done: ${textOf(result.content).slice(0, 200)}` };
    return { tool: "task", input: { subagent_type: parent, run_in_background: false, load_skills: [], description: `Delegate to ${parent}`, prompt: `${childMarkerOf(parent)} answer with whichever model can.` } };
  }
  const refused = run.refuseAll === true ? true : scenario.refused.includes(modelOf(request));
  return refused ? { error: scenario.refusal } : { text: scenario.answer };
}

/** The chat requests whose user messages carry one of `markers`. @param {string[]} markers */
const chatsOf = (markers) => run.provider.chats().filter((/** @type {any} */ request) => markers.some((marker) => usersOf(request.body).includes(marker)));

/**
 * Whether a session became quiet: not active, with no chat request carrying one of `markers` for `quietMs`, within
 * `timeoutMs`. Only the phase's own requests count, so another session's late retry cannot hold the phase open.
 * @param {string} sessionID @param {string[]} markers @param {number} quietMs @param {number} timeoutMs
 */
async function quiet(sessionID, markers, quietMs, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let count = -1;
  let since = Date.now();
  while (Date.now() < deadline) {
    const active = JSON.stringify(await run.client.request("GET", "/api/session/active")).includes(sessionID);
    const chats = chatsOf(markers).length;
    if (active || chats !== count) {
      count = chats;
      since = Date.now();
    } else if (Date.now() - since >= quietMs) return true;
    await pause(250);
  }
  return false;
}

/** The ends of a session's executions among the events recorded since `mark`. @param {string} sessionID @param {number} mark */
const ends = (sessionID, mark) =>
  run.stream.recorded.slice(mark).filter((/** @type {any} */ event) => event.data?.sessionID === sessionID && /^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type)).map((/** @type {any} */ event) => event.type);

/** The models asked by the chat requests since `from` whose user messages carry `marker`. @param {number} from @param {string} marker */
const askedSince = (from, marker) => run.provider.chats().slice(from).filter((/** @type {any} */ request) => usersOf(request.body).includes(marker)).map(modelOf);

/**
 * One prompt to a new session of `agent`, followed until it and the requests carrying `markers` are quiet: what the
 * providers were asked for `marker` and how it ended.
 * @param {string} agent @param {string} text @param {string} marker @param {string[]} markers
 * @param {{ quietMs: number, timeoutMs: number }} wait
 */
async function promptOnce(agent, text, marker, markers, wait) {
  const session = (await run.client.createSession({ agent })).data;
  const first = run.provider.chats().length;
  const mark = run.stream.recorded.length;
  const logFrom = run.server.log().length;
  await pause(600);
  await run.client.prompt(session.id, text);
  const settled = await quiet(session.id, markers, wait.quietMs, wait.timeoutMs);
  if (!settled) await run.client.request("POST", `/api/session/${encodeURIComponent(session.id)}/abort`).catch(() => {});
  return {
    id: session.id,
    agent: session.agent ?? null,
    settled,
    asked: askedSince(first, marker),
    ends: ends(session.id, mark),
    active: JSON.stringify(await run.client.request("GET", "/api/session/active")).includes(session.id),
    toasts: run.stream.recorded.slice(mark).filter((/** @type {any} */ event) => event.type === "rpc.thunderkit.toast").map((/** @type {any} */ event) => event.data),
    log: run.server.log().slice(logFrom).split("\n").filter((line) => line.includes(SPENT)),
  };
}

/** An agent file's text: its frontmatter, then its prompt. @param {Record<string, string>} fields @param {string} name */
const agentFile = (fields, name) => `---\n${Object.entries(fields).map(([key, value]) => `${key}: ${value}`).join("\n")}\n---\n\nYou are ${name}. Do what the prompt asks.\n`;

before(async () => {
  run.parentTails = [];
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b20-every-agent-fallback-"));
  run.provider = await startScriptedProvider({ port: base, reply });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  // npm can exit 0 with an error object instead of the packed tarball.
  assert.ok(Array.isArray(packed) && typeof packed[0]?.filename === "string", `npm pack gave no tarball: ${JSON.stringify(packed).slice(0, 400)}`);
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  const origin = run.provider.url.replace(/\/v1$/, "");
  /** @type {Record<string, unknown>} */
  const providers = {};
  for (const [id, provider] of Object.entries(/** @type {Record<string, { path: string, models: string[] }>} */ (scenario.providers))) {
    providers[id] = {
      package: "aisdk:@ai-sdk/openai-compatible",
      settings: { baseURL: `${origin}${provider.path}`, apiKey: "scripted" },
      models: Object.fromEntries(provider.models.map((model) => [model, { name: model, variants: scenario.variants }])),
    };
  }
  const chained = [...new Set([...scenario.kinds.map((/** @type {any} */ kind) => kind.agent), ...scenario.children])];
  const omo = { "[opencode]": { model_fallback: true, runtime_fallback: scenario.runtime_fallback, agents: Object.fromEntries(chained.map((agent) => [agent, scenario.chain])) } };
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url, omo, config: { providers, agents: scenario.configAgents } });
  const agentsDir = join(run.sandbox.config, "opencode", "agents");
  mkdirSync(agentsDir, { recursive: true });
  for (const [name, fields] of Object.entries(/** @type {Record<string, Record<string, string>>} */ (scenario.fileAgents))) writeFileSync(join(agentsDir, `${name}.md`), agentFile(fields, name));
  run.server = await startServer(run.sandbox, { port: base + 2 });
  await waitForLog(() => run.server.log(), LOADED, 600_000);
  await waitForLog(() => run.server.log(), RERUN, 60_000);
  run.client = connect(run.server);
  run.stream = run.client.events();
  await run.stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  run.agents = /** @type {any[]} */ ((await run.client.request("GET", "/api/agent")).data);
  // Every agent the bridge registered for oh-my-openagent across its configuration passes (the later pass adds some).
  run.registered = [...new Set([...run.server.log().matchAll(new RegExp(REGISTERED.source, "gm"))].flatMap((match) => match[1].split(", ").filter(Boolean)))];
  run.walks = {};
  for (const { agent } of scenario.kinds) run.walks[agent] = await promptOnce(agent, `${markerOf(agent)} answer with whichever model can.`, markerOf(agent), [markerOf(agent)], { quietMs: 8_000, timeoutMs: 45_000 });
  run.children = {};
  for (const child of scenario.children) {
    const mark = run.stream.recorded.length;
    const parent = await promptOnce(scenario.parent, `${parentMarkerOf(child)} delegate this to ${child}.`, childMarkerOf(child), [parentMarkerOf(child), childMarkerOf(child)], { quietMs: 8_000, timeoutMs: 60_000 });
    const answered = run.stream.recorded.slice(mark).some((/** @type {any} */ event) => JSON.stringify(event).includes("Parent done:") && JSON.stringify(event).includes(scenario.answer));
    const parents = chatsOf([parentMarkerOf(child)]).filter((/** @type {any} */ request) => !usersOf(request.body).includes(childMarkerOf(child))).length;
    const delegations = (await run.client.request("GET", `/api/session/${encodeURIComponent(parent.id)}/children`).catch(() => ({ data: undefined }))).data;
    run.children[child] = { ...parent, answered, parents, delegations: Array.isArray(delegations) ? delegations.length : null };
  }
  run.refuseAll = true;
  run.spent = {};
  for (const { agent } of scenario.kinds) run.spent[agent] = await promptOnce(agent, `${spentMarkerOf(agent)} answer with whichever model can.`, spentMarkerOf(agent), [spentMarkerOf(agent)], { quietMs: 15_000, timeoutMs: 60_000 });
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

for (const { kind, agent } of scenario.kinds) {
  test(`${kind} (${agent}): a refused model hands the prompt down the chain, one request per model, in order, until one answers`, (t) => {
    const walk = run.walks[agent];
    t.diagnostic(`agent ${JSON.stringify(walk.agent)}; settled ${walk.settled}; executions ${JSON.stringify(walk.ends)}; models asked ${JSON.stringify(walk.asked.slice(0, 40))} (${walk.asked.length} requests)`);
    assert.deepEqual(walk.asked, scenario.walked);
    assert.equal(walk.settled, true);
    assert.equal(walk.ends.at(-1), "session.execution.succeeded");
  });
  test(`${kind} (${agent}): a prompt every model refuses asks each model of the chain once, then ends with an error naming them`, (t) => {
    const spent = run.spent[agent];
    t.diagnostic(`settled ${spent.settled}; executions ${JSON.stringify(spent.ends)}; models asked ${JSON.stringify(spent.asked.slice(0, 40))} (${spent.asked.length} requests); log ${JSON.stringify(spent.log)}`);
    assert.deepEqual(spent.asked, scenario.walked);
    assert.equal(spent.settled, true);
    assert.equal(spent.active, false);
    assert.equal(spent.ends.at(-1), "session.execution.interrupted");
    assert.ok(spent.log.some((/** @type {string} */ line) => CHAIN_NAMED.test(line) && line.includes("the turn ends")), "the server log names the chain");
  });
}

for (const child of scenario.children) {
  test(`a ${child} child spawned through the task tool walks its chain and its parent gets the answer`, (t) => {
    const parent = run.children[child];
    t.diagnostic(`parent settled ${parent.settled}; parent executions ${JSON.stringify(parent.ends)}; parent requests ${parent.parents}; child sessions ${parent.delegations}; child models asked ${JSON.stringify(parent.asked.slice(0, 40))} (${parent.asked.length} requests); answered ${parent.answered}; parent request tails ${JSON.stringify(run.parentTails.slice(0, 12))}`);
    assert.deepEqual(parent.asked, scenario.walked);
    assert.equal(parent.settled, true);
    assert.equal(parent.answered, true);
  });
}

test("every agent OpenCode lists is walked by oh-my-openagent or the bridge, of a kind a walk test prompts", (t) => {
  t.diagnostic(`listed ${JSON.stringify(run.agents.map((/** @type {any} */ agent) => ({ id: agent.id, mode: agent.mode, hidden: agent.hidden })))}; registered by the bridge ${JSON.stringify(run.registered)}`);
  const files = new Set(Object.keys(scenario.fileAgents));
  const configured = new Set(Object.keys(scenario.configAgents));
  const builtins = new Set(scenario.kinds.filter((/** @type {any} */ kind) => kind.kind === "OpenCode built-in").map((/** @type {any} */ kind) => kind.agent));
  const internal = new Set(scenario.internal);
  /** @type {Record<string, string>} */
  const kinds = {};
  for (const agent of run.agents) {
    const id = agent.id;
    // OpenCode's own hidden agents (compaction, title, summary) run no turn of a user's prompt: no chain applies.
    if (internal.has(id) && agent.hidden === true) kinds[id] = "OpenCode internal";
    // The agents oh-my-openagent's runtime fallback names walk by it: the built-ins here, its own agents in b16.
    else if (omoFallbackAgent(id) !== undefined && builtins.has(id)) kinds[id] = "OpenCode built-in, walked by oh-my-openagent";
    else if (omoFallbackAgent(id) !== undefined && !files.has(id) && !configured.has(id)) kinds[id] = "oh-my-openagent agent, walked by oh-my-openagent";
    // Every other agent walks by the bridge: the configuration's agents entries and agent files, prompted here.
    else if (omoFallbackAgent(id) === undefined && configured.has(id)) kinds[id] = "configuration agents entry, walked by the bridge";
    else if (omoFallbackAgent(id) === undefined && files.has(id)) kinds[id] = "agent file, walked by the bridge";
  }
  t.diagnostic(`kinds ${JSON.stringify(kinds)}`);
  const uncovered = run.agents.map((/** @type {any} */ agent) => agent.id).filter((/** @type {string} */ id) => kinds[id] === undefined);
  assert.deepEqual(uncovered, [], "an agent OpenCode lists is of a kind no walk test covers");
  const prompted = new Set(scenario.kinds.map((/** @type {any} */ kind) => kind.agent));
  const bridgeWalked = Object.entries(kinds).filter(([, kind]) => kind.endsWith("walked by the bridge")).map(([id]) => id);
  assert.deepEqual(bridgeWalked.filter((id) => !prompted.has(id)), [], "every agent the bridge walks is prompted by a walk test");
});
