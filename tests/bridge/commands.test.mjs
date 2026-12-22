// @ts-check
// oh-my-openagent's commands as OpenCode 2 commands: each `config` entry is registered with its description, and
// running one expands its template as OpenCode 1.x did, runs `command.execute.before` on the 1.x parts, switches to
// the command's agent and model as OpenCode 2 does for a configured command, and prompts the session with the text the
// hooks leave. Commands OpenCode 1.x ran as subtasks are refused, with the reason logged once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHold } from "../../opencode/bridge/agents.js";
import { expandTemplate, registerCommands, shellOutput } from "../../opencode/bridge/commands.js";

/** @param {string} command */
const noShell = async (command) => {
  throw new Error(`no shell command expected: ${command}`);
};

/**
 * A plugin context for commands: the agents OpenCode lists (with mode and model), the sessions it knows (with their
 * agent), and every call the commands make.
 */
function commandContext() {
  /** @type {any[]} */
  const calls = [];
  /** @type {Map<string, any>} */
  const registered = new Map();
  /** @type {Record<string, any>} */
  const agents = {
    build: { id: "build", mode: "primary", model: { providerID: "scripted", id: "m1" } },
    "Atlas - Plan Executor": { id: "Atlas - Plan Executor", mode: "primary", model: { providerID: "scripted", id: "m2", variant: "high" } },
    explore: { id: "explore", mode: "subagent" },
  };
  const ctx = {
    location: { directory: "/work" },
    command: {
      list: async () => ({ location: {}, data: [{ name: "init" }, { name: "goal", description: "OpenCode's own goal" }] }),
      transform: async (/** @type {any} */ callback) => {
        callback({ add: (/** @type {any} */ definition) => registered.set(definition.name, definition) });
      },
    },
    agent: {
      get: async (/** @type {any} */ input) => {
        const agent = agents[input.agentID];
        if (agent === undefined) throw new Error(`Agent not found: ${input.agentID}`);
        return { location: {}, data: agent };
      },
    },
    session: {
      get: async (/** @type {any} */ input) => ({ id: input.sessionID, agent: "build" }),
      switchAgent: async (/** @type {any} */ input) => calls.push(["switchAgent", input]),
      switchModel: async (/** @type {any} */ input) => calls.push(["switchModel", input]),
      prompt: async (/** @type {any} */ input) => calls.push(["prompt", input]),
    },
  };
  /** @type {string[]} */
  const logged = [];
  return { ctx, calls, registered, logged, log: (/** @type {string} */ message) => logged.push(message) };
}

test("a template takes the command's arguments as OpenCode 1.x expanded them", async () => {
  assert.equal(await expandTemplate("Review $1, then $2.", 'a "b c" d', noShell), "Review a, then b c d.", "the highest placeholder takes the rest; quotes group words");
  assert.equal(await expandTemplate("Go to $1 and $2", "here", noShell), "Go to here and", "a placeholder without an argument is empty");
  assert.equal(await expandTemplate("<request>\n$ARGUMENTS\n</request>", ' x  "y" ', noShell), '<request>\n x  "y" \n</request>', "$ARGUMENTS takes the arguments as typed");
  assert.equal(await expandTemplate("Use $1 in `awk '{print $1}'`; ask $ARGUMENTS", "--deep", noShell), "Use --deep in `awk '{print --deep}'`; ask --deep");
  assert.equal(await expandTemplate("Plain template.", "extra words", noShell), "Plain template.\n\nextra words", "arguments follow a template that names none");
  assert.equal(await expandTemplate("  Plain template.\n", "   ", noShell), "Plain template.");
});

test("a template's shell commands become their standard output, a failing one included", async () => {
  /** @type {string[]} */
  const ran = [];
  const run = async (/** @type {string} */ command) => {
    ran.push(command);
    return command === "git branch --show-current" ? "main\n" : "a b";
  };
  assert.equal(await expandTemplate("Branch: !`git branch --show-current` files: !`ls`", "", run), "Branch: main\n files: a b");
  assert.deepEqual(ran, ["git branch --show-current", "ls"]);
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "commands-shell-"));
  try {
    assert.equal(await shellOutput("printf 'out:%s' \"$(pwd)\"; echo err >&2; exit 3", dir), `out:${dir}`, "run in the directory; stdout only; a failing exit keeps its output");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every command oh-my-openagent's config returns is registered with its description, replacing OpenCode's of the same name", async () => {
  const { ctx, registered, logged, log } = commandContext();
  await registerCommands(ctx, { "init-deep": { description: "Initializes AGENTS.md", template: "Map $ARGUMENTS" }, "omo-mcp-env-grant": { template: "$ARGUMENTS" }, goal: { description: "(builtin) goal", template: "$ARGUMENTS" } }, undefined, log, { run: noShell });
  assert.deepEqual([...registered.keys()], ["init-deep", "omo-mcp-env-grant", "goal"]);
  assert.equal(registered.get("init-deep").description, "Initializes AGENTS.md");
  assert.equal(registered.get("goal").description, "(builtin) goal");
  assert.equal("description" in registered.get("omo-mcp-env-grant"), false);
  assert.deepEqual(logged, ["registered 3 oh-my-openagent commands (replacing goal): init-deep, omo-mcp-env-grant, goal"]);
});

test("running a command gives command.execute.before the 1.x input and parts, then prompts the session with the text they leave", async () => {
  const { ctx, calls, registered, logged, log } = commandContext();
  /** @type {any[]} */
  const seen = [];
  const hook = async (/** @type {any} */ input, /** @type {any} */ output) => {
    seen.push(structuredClone({ input, output }));
    output.parts.unshift({ type: "text", text: "<auto-slash-command>\n# /init-deep Command\n</auto-slash-command>" });
    output.parts.push({ type: "text", text: "marker", synthetic: true });
  };
  await registerCommands(ctx, { "init-deep": { description: "d", template: "Map the repository.\n<user-request>$ARGUMENTS</user-request>" } }, hook, log, { run: noShell });
  const files = [{ uri: "file:///work/a.md" }];
  await registered.get("init-deep").execute({ sessionID: "ses_1", prompt: { text: "--max-depth=2", files }, delivery: "steer" });
  assert.deepEqual(seen, [{
    input: { command: "init-deep", sessionID: "ses_1", arguments: "--max-depth=2" },
    output: { parts: [{ type: "text", text: "Map the repository.\n<user-request>--max-depth=2</user-request>" }] },
  }]);
  assert.deepEqual(calls, [["prompt", {
    text: "<auto-slash-command>\n# /init-deep Command\n</auto-slash-command>\n\nMap the repository.\n<user-request>--max-depth=2</user-request>\n\nmarker",
    files,
    sessionID: "ses_1",
    delivery: "steer",
  }]], "no agent or model switch for a command that names neither; the files given with the command go along");
  assert.ok(logged.includes("oh-my-openagent's command init-deep sent its template to session ses_1"));
});

test("a command's agent and model become the session's, as OpenCode 2 runs a configured command", async () => {
  const { ctx, calls, registered, log } = commandContext();
  await registerCommands(ctx, {
    "ulw-execute": { template: "Execute.", agent: "Atlas - Plan Executor" },
    pinned: { template: "Pinned.", agent: "build", model: "scripted/m3" },
  }, undefined, log, { run: noShell });
  await registered.get("ulw-execute").execute({ sessionID: "ses_1", prompt: { text: "" } });
  await registered.get("pinned").execute({ sessionID: "ses_1", prompt: { text: "" } });
  assert.deepEqual(calls, [
    ["switchAgent", { sessionID: "ses_1", agent: "Atlas - Plan Executor" }],
    ["switchModel", { sessionID: "ses_1", model: { providerID: "scripted", id: "m2", variant: "high" } }],
    ["prompt", { text: "Execute.", sessionID: "ses_1" }],
    ["switchModel", { sessionID: "ses_1", model: { providerID: "scripted", id: "m3" } }],
    ["prompt", { text: "Pinned.", sessionID: "ses_1" }],
  ], "the session already runs build, so only its model changes for the second command");
});

test("a command run before oh-my-openagent's config hook has run again waits for it before it reads its agent, then takes that run's model; later commands do not wait", async () => {
  const { ctx, calls, registered, logged, log } = commandContext();
  /** @type {string[]} */
  const reads = [];
  const agentGet = ctx.agent.get;
  let secondRun = false;
  // After the hook's second run OpenCode lists Atlas with the model that run gave it.
  ctx.agent.get = async (/** @type {any} */ input) => {
    reads.push(input.agentID);
    const response = /** @type {any} */ (await agentGet(input));
    return secondRun ? { ...response, data: { ...response.data, model: { providerID: "scripted", id: "m9" } } } : response;
  };
  /** @type {() => void} */
  let settle = () => {};
  const ready = new Promise((resolve) => { settle = () => resolve(undefined); });
  let hooked = 0;
  const hold = createHold(/** @type {Promise<void>} */ (ready), log, { waitMs: 5000 });
  await registerCommands(ctx, { "ulw-execute": { template: "Execute.", agent: "Atlas - Plan Executor" } }, async () => { hooked += 1; }, log, { run: noShell, hold });
  const running = registered.get("ulw-execute").execute({ sessionID: "ses_1", prompt: { text: "" } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual({ reads, hooked, calls }, { reads: [], hooked: 0, calls: [] }, "no agent read, hook, switch or prompt before the hook's second run");
  secondRun = true;
  settle();
  await running;
  assert.deepEqual(reads, ["Atlas - Plan Executor"]);
  assert.equal(hooked, 1);
  assert.deepEqual(calls, [
    ["switchAgent", { sessionID: "ses_1", agent: "Atlas - Plan Executor" }],
    ["switchModel", { sessionID: "ses_1", model: { providerID: "scripted", id: "m9" } }],
    ["prompt", { text: "Execute.", sessionID: "ses_1" }],
  ]);
  assert.ok(logged.some((line) => /^the command ulw-execute of session ses_1 waited \d+ ms until oh-my-openagent's configuration hook had run again with OpenCode's default model and providers$/.test(line)), logged.join("\n"));
  const started = Date.now();
  await registered.get("ulw-execute").execute({ sessionID: "ses_2", prompt: { text: "" } });
  assert.ok(Date.now() - started < 50, "a later command does not wait");
  assert.equal(logged.filter((line) => line.includes(" waited ")).length, 1, "and is not logged");
});

test("a command OpenCode 1.x ran as a subtask is refused before any hook or prompt, and the reason is logged once", async () => {
  const { ctx, calls, registered, logged, log } = commandContext();
  let hooked = 0;
  await registerCommands(ctx, {
    marked: { template: "Marked.", subtask: true },
    scout: { template: "Scout.", agent: "explore" },
    inline: { template: "Inline.", agent: "explore", subtask: false },
  }, async () => {
    hooked += 1;
  }, log, { run: noShell });
  const invocation = { sessionID: "ses_1", prompt: { text: "" } };
  await assert.rejects(registered.get("marked").execute(invocation), /oh-my-openagent's command marked runs as a subtask, which the bridge does not run/);
  await assert.rejects(registered.get("marked").execute(invocation));
  await assert.rejects(registered.get("scout").execute(invocation), /command scout runs as a subtask of explore/);
  await registered.get("inline").execute(invocation);
  assert.equal(hooked, 1, "only the command that runs inline reaches the hooks");
  assert.deepEqual(calls.map(([kind]) => kind), ["switchAgent", "prompt"]);
  assert.equal(logged.filter((line) => line.includes("command marked runs as a subtask")).length, 1);
});

test("a hook that throws fails the command and nothing is prompted, as under OpenCode 1.x", async () => {
  const { ctx, calls, registered, log } = commandContext();
  await registerCommands(ctx, { "omo-mcp-env-grant": { template: "$ARGUMENTS" } }, async () => {
    throw new Error("Usage: /omo-mcp-env-grant <id> [NAME...]");
  }, log, { run: noShell });
  await assert.rejects(registered.get("omo-mcp-env-grant").execute({ sessionID: "ses_1", prompt: { text: "" } }), /Usage: \/omo-mcp-env-grant/);
  assert.deepEqual(calls, []);
});
