// @ts-check
// oh-my-openagent's `config` hook sees OpenCode's default model and providers. With only Thunderkit installed:
// - agents: the scripted provider as the configured default model and a deepseek provider beside it, two starts
//   of one sandbox, so oh-my-openagent's provider cache exists at the second. Once OpenCode lists its providers, the
//   bridge runs the hook again with the default model and providers, and every agent's model and variant equals what
//   oh-my-openagent gives it on OpenCode 1.x for the same configuration (the scenario's reference);
// - the first prompt: at a third start a prompt sent as soon as the server answers, and then an `opencode run`
//   one-shot, run Sisyphus on the model it gets on OpenCode 1.x, with the agents of the hook's second run; a user
//   command naming Sisyphus, sent with that prompt in another session, runs Sisyphus on that model too;
// - preemptive compaction: a second sandbox gives the default model a small context limit and turns oh-my-openagent's
//   preemptive compaction on. A session whose steps report 78% of that limit (oh-my-openagent's threshold, the same
//   code on OpenCode 1.x) is compacted through oh-my-openagent's `summarize`; one just below it is not;
// - the user's rules for `subagent` govern oh-my-openagent's `task`, which replaces OpenCode's `subagent`: the second
//   sandbox's OpenCode configuration denies `subagent` to an agent oh-my-openagent lets use its `task`, whose requests
//   then offer no `task`, and allows it to one whose `task` oh-my-openagent's global rule denies, whose requests then
//   offer `task`.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, opencodeBinary, sandboxEnv, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { SCRIPTED_MODELS, startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b1c-host-config.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "23010");
const LOADED = /\[thunderkit\] oh-my-openagent \S+ loaded/;
const RERUN = /\[thunderkit\] oh-my-openagent's configuration hook ran again with OpenCode's default model (\S+) and providers ([^;\n]*); its agents were applied again/;
const compaction = scenario.compaction;

/** @param {any} content */
const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((/** @type {any} */ part) => part.text ?? "").join(""));
/** The texts of a recorded chat request's messages of a role. @param {any} chat @param {string} role */
const textsOf = (chat, role) => chat.body.messages.filter((/** @type {any} */ message) => message.role === role).map((/** @type {any} */ message) => textOf(message.content));
/** The names of the tools a recorded chat request offers. @param {any} chat */
const offered = (chat) => (chat.body.tools ?? []).map((/** @type {any} */ tool) => tool.function.name);
/** OpenCode's summary request ends with its summary instruction and template. @param {any} chat */
const isSummary = (chat) => (textsOf(chat, "user").at(-1) ?? "").includes(compaction.summaryTemplate);
/** The compaction prompt of a session, marked with the usage its steps report. @param {"below" | "at"} level */
const compactionPrompt = (level) => `${compaction.prompt} [${level}]`;

/**
 * The scripted model. A summary request gets OpenCode's template filled; the compaction sessions read the notes twice,
 * every step reporting the prompt tokens their prompt names; everything else gets a short text.
 * @param {any} chat
 */
function reply(chat) {
  if (isSummary(chat)) {
    const template = /<template>\n([\s\S]*?)<\/template>/.exec(textsOf(chat, "user").at(-1) ?? "")?.[1] ?? "";
    return { text: template.replace(/\[[^\]]*\]/g, "(none)") };
  }
  const users = textsOf(chat, "user");
  if ((users.at(-1) ?? "").includes(compaction.continuation)) return { text: compaction.continued };
  const level = users.some((text) => text.includes(compactionPrompt("at"))) ? "at" : users.some((text) => text.includes(compactionPrompt("below"))) ? "below" : undefined;
  if (level === undefined) return { text: scenario.permissions.reply };
  const usage = { prompt_tokens: compaction[level], completion_tokens: 10 };
  const reads = chat.body.messages.filter((/** @type {any} */ message) => message.role === "tool").length;
  if (reads < 2) return { tool: "read", input: { path: compaction.file }, usage };
  return { text: compaction.done, usage };
}

/** @type {any} */ let run = {};

/** @param {number} ms */
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    await pause(200);
  }
}

/** Add to a sandbox's OpenCode configuration. @param {any} sandbox @param {(config: any) => void} edit */
function configure(sandbox, edit) {
  const path = join(sandbox.config, "opencode", "opencode.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  edit(config);
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
}

/** Start a sandbox's server and wait until the bridge ran oh-my-openagent's `config` hook again. @param {any} sandbox */
async function start(sandbox) {
  const logPath = join(sandbox.root, "server.log");
  const offset = existsSync(logPath) ? readFileSync(logPath, "utf8").length : 0;
  run.server = await startServer(sandbox, { port: base + 2 });
  run.servers.push(run.server);
  const log = () => run.server.log().slice(offset);
  await waitForLog(log, LOADED, 600_000);
  const rerun = await waitForLog(log, RERUN, 60_000);
  return { client: connect(run.server), rerun, log };
}

/** Stop the running server. */
async function stop() {
  await run.server?.stop();
  run.server = undefined;
}

/** An oh-my-openagent prompt frame: its reference, its opening line, and the rest, which lists the host's tools. */
const FRAME = /<omo-model-core ref="[0-9a-f]{16}">\n([^\n]*)[\s\S]*?<\/omo-model-core>/g;
/** Text with each prompt frame cut to its opening line: the frames are rendered again for each request. @param {string} text */
const framed = (text) => text.replace(FRAME, (_frame, first) => `<omo-model-core>\n${first}</omo-model-core>`);
/** How a request's system text starts: the agent's prompt, then OpenCode's section naming scripted/m1. */
const [systemHead, systemTail] = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/b1-default-agent.golden.json"), "utf8")).systemStart.split("{prompt}");

/**
 * Start a sandbox's server and, as soon as it answers, prompt one new session without an agent and send one of
 * oh-my-openagent's commands to another, both at once; wait until both sessions are idle, then read the agents the
 * server lists.
 * @param {any} sandbox @param {string} text @param {string} command
 */
async function promptAtStart(sandbox, text, command) {
  const logPath = join(sandbox.root, "server.log");
  const offset = existsSync(logPath) ? readFileSync(logPath, "utf8").length : 0;
  run.server = await startServer(sandbox, { port: base + 2 });
  run.servers.push(run.server);
  const client = connect(run.server);
  const stream = client.events();
  try {
    await stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
    const session = (await client.createSession({})).data;
    const commandSession = (await client.createSession({})).data;
    const from = run.provider.chats().length;
    const sent = Date.now();
    // OpenCode answers the prompt request once it has admitted the prompt (after the plugins have loaded and the prompt
    // hooks have run), and the command request once the command's `execute` has returned.
    const [admittedMs, commandMs] = await Promise.all([
      client.prompt(session.id, text).then(() => Date.now() - sent),
      client.request("POST", `/api/session/${encodeURIComponent(commandSession.id)}/command`, { name: command, text: "" }).then(() => Date.now() - sent),
    ]);
    const ended = await client.waitIdle(session.id, stream, 600_000);
    const commandEnded = await client.waitIdle(commandSession.id, stream, 600_000);
    await pause(scenario.quietMs);
    const agents = /** @type {any[]} */ ((await client.request("GET", "/api/agent")).data);
    return { session, admittedMs, ended: ended.type, commandSession, commandMs, commandEnded: commandEnded.type, chats: run.provider.chats().slice(from), log: run.server.log().slice(offset), agents };
  } finally {
    await stream.close();
  }
}

/**
 * An `opencode run` one-shot in a sandbox: its own server, and one prompt without an agent, sent as soon as that server
 * answers. Its standard input is closed (from a pipe it would read the message).
 * @param {any} sandbox @param {string} text
 */
async function oneShot(sandbox, text) {
  const from = run.provider.chats().length;
  const child = spawn(opencodeBinary(), ["run", "--standalone", "--print-logs", "--format", "json", text], { cwd: sandbox.work, env: sandboxEnv(sandbox, "unused"), stdio: ["ignore", "pipe", "pipe"] });
  run.children.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exit = await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve("killed after 600 s"); }, 600_000);
    child.on("exit", (code) => { clearTimeout(timer); resolve(code); });
  });
  writeFileSync(join(run.scratch, "one-shot.stderr.log"), stderr);
  return { exit, stdout, stderr, chats: run.provider.chats().slice(from) };
}

/**
 * Prompt a new session and wait until it is idle and the requests stopped; its events are recorded until `close`.
 * @param {any} client @param {string} agent @param {string} text
 */
async function prompted(client, agent, text) {
  const stream = client.events();
  run.streams.push(stream);
  await stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  const session = (await client.createSession({ agent })).data;
  const from = run.provider.chats().length;
  await client.prompt(session.id, text);
  await client.waitIdle(session.id, stream);
  await pause(scenario.quietMs);
  return {
    session,
    chats: run.provider.chats().slice(from),
    events: () => stream.recorded.filter((/** @type {any} */ event) => event.data?.sessionID === session.id),
  };
}

before(async () => {
  run.servers = [];
  run.streams = [];
  run.children = [];
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b1c-host-config-"));
  run.provider = await startScriptedProvider({ port: base, reply });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });

  // Agents: the scripted provider as the default model, deepseek beside it, two starts.
  run.agentsSandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url });
  configure(run.agentsSandbox, (config) => {
    for (const [id, models] of Object.entries(scenario.providers)) {
      config.providers[id] = { package: "aisdk:@ai-sdk/openai-compatible", settings: { baseURL: run.provider.url, apiKey: "scripted" }, models };
    }
  });
  await start(run.agentsSandbox);
  await stop();
  const warm = await start(run.agentsSandbox);
  run.rerun = warm.rerun;
  run.agents = /** @type {any[]} */ ((await warm.client.request("GET", "/api/agent")).data);
  run.agentsLog = run.server.log();
  await stop();
  // A third start: a prompt and a command as soon as the server answers, then a one-shot. OpenCode's own opencode
  // provider answers through the scripted provider here, so a request on the model of the hook's first run stays on the
  // machine. The command is the user's, from ~/.claude/commands, where oh-my-openagent finds it.
  configure(run.agentsSandbox, (config) => {
    config.providers.opencode = { settings: { baseURL: run.provider.url } };
  });
  mkdirSync(join(run.agentsSandbox.home, ".claude", "commands"), { recursive: true });
  writeFileSync(join(run.agentsSandbox.home, ".claude", "commands", scenario.early.command.file), scenario.early.command.content);
  run.early = await promptAtStart(run.agentsSandbox, scenario.early.prompt, scenario.early.command.name);
  await stop();
  run.oneShot = await oneShot(run.agentsSandbox, scenario.early.oneShot);

  // Preemptive compaction and subagent rules: the default model's context limit set small, oh-my-openagent's
  // preemptive compaction on, and the user's rules for subagent.
  run.sandbox = createSandbox({
    plugins: [`thunderkit@${manifest.version}`],
    providerUrl: run.provider.url,
    registry: run.registry.url,
    models: { ...SCRIPTED_MODELS, m1: { ...SCRIPTED_MODELS.m1, limit: compaction.limit } },
    omo: { "[opencode]": { ...compaction.omo, disabled_hooks: compaction.disabledHooks } },
  });
  configure(run.sandbox, (config) => {
    config.agents = {
      [scenario.permissions.denied]: { permissions: [{ action: "subagent", resource: "*", effect: "deny" }] },
      [scenario.permissions.allowed]: { permissions: [{ action: "subagent", resource: "*", effect: "allow" }] },
    };
    // OpenCode's own automatic compaction keeps a larger reserve than OpenCode 1.x did and would compact first: off,
    // so only oh-my-openagent's preemptive compaction compacts.
    config.compaction = compaction.opencode;
  });
  writeFileSync(join(run.sandbox.work, compaction.file), `${compaction.note}\n`);
  const { client } = await start(run.sandbox);
  run.denied = await prompted(client, scenario.permissions.denied, scenario.permissions.prompt);
  run.allowed = await prompted(client, scenario.permissions.allowed, scenario.permissions.prompt);
  run.below = await prompted(client, compaction.agent, compactionPrompt("below"));
  run.at = await prompted(client, compaction.agent, compactionPrompt("at"));
  run.at.compacted = await until(() => (run.server.log().match(new RegExp(`\\[thunderkit\\] oh-my-openagent's summarize of session ${run.at.session.id} runs as OpenCode's compaction (\\S+?)[;\\n]`)) ?? undefined), "oh-my-openagent's summarize reaches OpenCode", 60_000);
  await until(() => run.at.events().find((/** @type {any} */ event) => event.type === "session.compaction.started" && event.data.inputID === run.at.compacted[1]), "OpenCode starts that compaction", 60_000);
  await pause(scenario.quietMs);
  run.log = run.server.log();
  run.omoLog = readFileSync(join(run.sandbox.tmp, "oh-my-opencode.log"), "utf8");
  for (const stream of run.streams) await stream.close();
  run.streams = [];
  await stop();
});

after(async () => {
  for (const child of run.children ?? []) if (child.exitCode === null) child.kill("SIGKILL");
  for (const stream of run.streams ?? []) await stream.close();
  for (const server of run.servers ?? []) await server.stop();
  await run.provider?.close();
  await run.registry?.close();
  if (process.env.THUNDERKIT_E2E_KEEP === undefined) {
    for (const path of [run.agentsSandbox?.root, run.sandbox?.root, run.scratch]) if (path) rmSync(path, { recursive: true, force: true });
  }
});

/** An agent's model as OpenCode lists it, in the reference's form. @param {any} agent */
const modelOf = (agent) => (agent?.model === undefined ? null : { providerID: agent.model.providerID, id: agent.model.id, ...(agent.model.variant === undefined ? {} : { variant: agent.model.variant }) });

test("once OpenCode lists its providers, the config hook runs again with OpenCode's default model and every agent gets the model and variant it gets on OpenCode 1.x", (t) => {
  assert.equal(run.rerun[1], "scripted/m1", "the hook got the configured default model");
  assert.match(run.rerun[2], /\bdeepseek\b/);
  assert.match(run.rerun[2], /\bscripted\b/);
  const byId = new Map(run.agents.map((/** @type {any} */ agent) => [agent.id, agent]));
  /** @type {Record<string, unknown>} */
  const bridge = {};
  for (const [id, expected] of Object.entries(scenario.reference.models)) {
    assert.ok(byId.has(id), `${id} is an agent`);
    bridge[id] = modelOf(byId.get(id));
    assert.deepEqual(bridge[id], expected, `${id}: the bridge's model beside OpenCode 1.x's`);
  }
  for (const id of scenario.reference.absent) assert.ok(!byId.has(id), `${id} is absent, as on OpenCode 1.x`);
  t.diagnostic(`agent | OpenCode 1.x | bridge\n${Object.entries(scenario.reference.models).map(([id, expected]) => `${id} | ${JSON.stringify(expected)} | ${JSON.stringify(bridge[id])}`).join("\n")}`);
});

/** The default agent's listing after the third start: the request's system text starts with its prompt. */
const defaultAgent = () => run.early.agents.find((/** @type {any} */ agent) => agent.id === scenario.early.agent);
/** The text a request's system text starts with when it runs the default agent on scripted/m1. */
const expectedStart = () => framed(`${systemHead}${defaultAgent().system}${systemTail}`);

test("a prompt sent as soon as the server answers runs Sisyphus on the model it gets on OpenCode 1.x, after the config hook has run again", (t) => {
  const { early } = run;
  const id = early.session.id;
  // The bridge holds a prompt that reaches the prompt hooks before the hook's second run has applied the agents; here
  // OpenCode admits it only after its plugins have loaded, so whether it still has to wait depends on how long the
  // second run takes. Either way the prompt must run with that run's agents.
  const waited = early.log.match(new RegExp(`\\[thunderkit\\] the prompt of session ${id} waited (\\d+) ms until oh-my-openagent's configuration hook had run again`));
  t.diagnostic(`prompt admitted ${early.admittedMs} ms after it was sent; ${waited ? `the bridge held it ${waited[1]} ms` : "it reached the prompt hooks after the hook had run again"}; requests: ${JSON.stringify(early.chats.map((/** @type {any} */ chat) => chat.body.model))}`);
  assert.equal(early.ended, "session.execution.succeeded");
  assert.ok(RERUN.test(early.log), "the hook ran again at this start");
  if (waited) assert.ok(early.log.indexOf(`the prompt of session ${id} waited`) > early.log.search(RERUN), "a hold ends after the hook has run again");
  assert.doesNotMatch(early.log, /the prompt of session \S+ went ahead after/, "no prompt went ahead without the hook's second run");
  assert.ok(defaultAgent()?.system, `${scenario.early.agent} is listed with its prompt`);
  const chat = early.chats.find((/** @type {any} */ request) => textsOf(request, "user").some((text) => text.includes(scenario.early.prompt)));
  assert.ok(chat, "the prompt reached the model");
  assert.equal(chat.body.model, scenario.early.model, "on the model OpenCode 1.x gives the default agent");
  assert.ok(framed(textsOf(chat, "system").join("\n")).startsWith(expectedStart()), "with the default agent's prompt, then OpenCode's section naming scripted/m1");
});

test("a command of oh-my-openagent's sent as soon as the server answers runs the agent it names on the model that agent gets on OpenCode 1.x, after the config hook has run again", (t) => {
  const { early } = run;
  const { name, text } = scenario.early.command;
  const id = early.commandSession.id;
  // The bridge holds the command before it reads its agent's model (OpenCode calls a command's `execute` without the
  // prompt hooks); whether it still has to wait depends on how long the hook's second run takes.
  const waited = early.log.match(new RegExp(`\\[thunderkit\\] the command ${name} of session ${id} waited (\\d+) ms until oh-my-openagent's configuration hook had run again`));
  const chat = early.chats.find((/** @type {any} */ request) => textsOf(request, "user").some((content) => content.includes(text)));
  t.diagnostic(`command answered ${early.commandMs} ms after it was sent; ${waited ? `the bridge held it ${waited[1]} ms` : "it reached the bridge after the hook had run again"}; request model: ${chat?.body.model}`);
  assert.match(early.log, new RegExp(`\\[thunderkit\\] registered \\d+ oh-my-openagent commands \\([^)]*\\): [^\\n]*\\b${name}\\b`), `oh-my-openagent's ${name}, from ~/.claude/commands, is registered`);
  assert.equal(early.commandEnded, "session.execution.succeeded");
  assert.match(early.log, new RegExp(`\\[thunderkit\\] oh-my-openagent's command ${name} sent its template to session ${id}`));
  if (waited) assert.ok(early.log.indexOf(`the command ${name} of session ${id} waited`) > early.log.search(RERUN), "a hold ends after the hook has run again");
  assert.doesNotMatch(early.log, /the command \S+ of session \S+ went ahead after/, "no command went ahead without the hook's second run");
  assert.ok(chat, "the command's template reached the model");
  assert.equal(chat.body.model, scenario.early.model, "on the model OpenCode 1.x gives the agent the command names");
  assert.ok(framed(textsOf(chat, "system").join("\n")).startsWith(expectedStart()), "with that agent's prompt, then OpenCode's section naming scripted/m1");
});

test("an `opencode run` one-shot, whose prompt comes as soon as its own server answers, runs Sisyphus on the model it gets on OpenCode 1.x", (t) => {
  const shot = run.oneShot;
  const chats = shot.chats.filter((/** @type {any} */ chat) => textsOf(chat, "user").some((text) => text.includes(scenario.early.oneShot)));
  const held = shot.stderr.match(/\[thunderkit\] the prompt of session \S+ waited (\d+) ms until oh-my-openagent's configuration hook had run again/);
  t.diagnostic(`exit ${shot.exit}; requests: ${JSON.stringify(chats.map((/** @type {any} */ chat) => chat.body.model))}; ${held ? `the bridge held its prompt ${held[1]} ms` : "its prompt reached the prompt hooks after the hook had run again"}`);
  assert.equal(shot.exit, 0, shot.stderr.slice(-3000));
  assert.ok(RERUN.test(shot.stderr), "the hook ran again in the one-shot's server");
  assert.doesNotMatch(shot.stderr, /the prompt of session \S+ went ahead after/, "its prompt did not go ahead without the hook's second run");
  assert.ok(chats.length > 0, "the one-shot's prompt reached the model");
  assert.equal(chats[0].body.model, scenario.early.model, "on the model OpenCode 1.x gives the default agent");
  assert.ok(framed(textsOf(chats[0], "system").join("\n")).startsWith(expectedStart()), "with the default agent's prompt, then OpenCode's section naming scripted/m1");
});

test("a session whose steps report 78% of the default model's small context limit is compacted through oh-my-openagent's summarize; one just below it is not", (t) => {
  const started = (/** @type {any[]} */ events) => events.filter((event) => event.type === "session.compaction.started");
  t.diagnostic(`below: ${started(run.below.events()).length} compactions; at: ${JSON.stringify(started(run.at.events()).map((event) => event.data))}`);
  assert.ok(!run.log.includes(`oh-my-openagent's summarize of session ${run.below.session.id}`), "no summarize below the threshold");
  assert.deepEqual(started(run.below.events()), [], "no compaction below the threshold");
  const inputID = run.at.compacted[1];
  const manual = started(run.at.events()).find((event) => event.data.reason === "manual" && event.data.inputID === inputID);
  assert.ok(manual !== undefined, `OpenCode started the compaction oh-my-openagent's summarize asked for (${inputID})`);
  assert.ok(run.provider.chats().some(isSummary), "OpenCode's summary request reached the model");
  assert.ok(!/Skipping preemptive compaction: unknown context limit/.test(run.omoLog), "oh-my-openagent knew the model's context limit");
  assert.match(run.omoLog, new RegExp(`\\[compaction-context-injector\\] Captured agent checkpoint before compaction[^\\n]*${run.at.session.id}`));
});

test("the user's rule denying subagent to an agent takes oh-my-openagent's task from it, and allowing it gives an agent task that oh-my-openagent's own rule denies", (t) => {
  const first = (/** @type {any} */ result) => result.chats.find((/** @type {any} */ chat) => !isSummary(chat));
  const denied = offered(first(run.denied));
  const allowed = offered(first(run.allowed));
  t.diagnostic(`${scenario.permissions.denied}: ${denied.join(", ")}\n${scenario.permissions.allowed}: ${allowed.join(", ")}`);
  assert.ok(!denied.includes("task"), `${scenario.permissions.denied} is offered no task`);
  assert.ok(allowed.includes("task"), `${scenario.permissions.allowed} is offered task`);
  for (const tools of [denied, allowed]) assert.ok(!tools.includes("subagent"), "OpenCode's subagent stays replaced");
  assert.ok(denied.includes("read"), "the denial takes only task");
});
