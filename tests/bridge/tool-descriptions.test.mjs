// @ts-check
// OpenCode 2 copies a plugin tool's description when it builds its tool list (at setup and on a reload), never per
// request, while oh-my-openagent rebuilds its skill tool's description later. The bridge rebuilds OpenCode's tool list
// once when a description no longer matches OpenCode's copy, after a call of the tool and on a prompt, and never while
// they match.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerTools, skillServed } from "../../opencode/bridge/tools.js";

/**
 * OpenCode 2's tool list as it treats plugin tools: each build runs every transform and keeps a copy of each tool
 * added, its description read then; `reload` builds it again.
 */
function copyingTools() {
  /** @type {((editor: any) => void)[]} */
  const transforms = [];
  /** @type {Map<string, any>} */
  let held = new Map();
  const state = { reloads: 0 };
  const build = () => {
    held = new Map();
    const editor = {
      list: () => [...held.values()],
      get: (/** @type {string} */ id) => held.get(id),
      add: (/** @type {any} */ tool) => { held.set(tool.name, { ...tool, id: tool.name }); },
      update: () => {},
      remove: (/** @type {string} */ id) => { held.delete(id); },
    };
    for (const edit of transforms) edit(editor);
  };
  const ctx = {
    location: { directory: "/work" },
    tool: {
      list: async () => [...held.values()],
      transform: async (/** @type {(editor: any) => void} */ edit) => { transforms.push(edit); build(); },
      reload: async () => { state.reloads += 1; build(); },
    },
    permission: { assert: async () => {} },
  };
  return { ctx, state, held: () => held };
}

/** A call context with OpenCode 2's shape. */
const call = () => ({ sessionID: "ses_1", messageID: "msg_1", agent: "build", id: "call_1", signal: new AbortController().signal, progress: async () => {} });

/** A skill tool that rebuilds its description on each call, as oh-my-openagent's does. @param {{ text: string, next: string }} state */
const skillTool = (state) => ({
  get description() { return state.text; },
  args: {},
  execute: async () => {
    state.text = state.next;
    return "## Skill: tk-plan";
  },
});

test("OpenCode's tool list is not rebuilt while oh-my-openagent's descriptions match OpenCode's copies", async () => {
  const { ctx, state, held } = copyingTools();
  const skill = { text: "Skills: tk-plan, ulw-plan", next: "Skills: tk-plan, ulw-plan" };
  const descriptions = await registerTools(/** @type {any} */ (ctx), /** @type {any} */ ({ skill: skillTool(skill), glob: { description: "Find files", args: {}, execute: async () => "a.md" } }), () => {});
  await held().get("skill").execute({}, call());
  await held().get("glob").execute({}, call());
  await descriptions.sync();
  await Promise.all([descriptions.sync(), held().get("skill").execute({}, call())]);
  assert.equal(state.reloads, 0);
  assert.equal(held().get("skill").description, "Skills: tk-plan, ulw-plan");
});

test("a description oh-my-openagent rebuilds reaches OpenCode's copy through one rebuild of its tool list, after a call of the tool and on a prompt", async () => {
  const { ctx, state, held } = copyingTools();
  const skill = { text: "Skills: tk-plan, ulw-plan, browser", next: "Skills: tk-plan, ulw-plan" };
  /** @type {string[]} */
  const logged = [];
  const descriptions = await registerTools(/** @type {any} */ (ctx), /** @type {any} */ ({ skill: skillTool(skill) }), (message) => logged.push(message));
  assert.equal(held().get("skill").description, "Skills: tk-plan, ulw-plan, browser", "OpenCode copies the description it reads at setup");
  // The call rebuilds the description: OpenCode's list is rebuilt before the call's result goes back.
  assert.deepEqual(await held().get("skill").execute({}, call()), { content: "## Skill: tk-plan" });
  assert.equal(state.reloads, 1);
  assert.equal(held().get("skill").description, "Skills: tk-plan, ulw-plan", "OpenCode's copy is the rebuilt description");
  await held().get("skill").execute({}, call());
  assert.equal(state.reloads, 1, "a call that leaves it as it is rebuilds nothing");
  // oh-my-openagent rebuilds it outside a call; a prompt (sync) brings it to OpenCode, once for concurrent prompts.
  skill.text = "Skills: tk-plan";
  skill.next = "Skills: tk-plan";
  await Promise.all([descriptions.sync(), descriptions.sync()]);
  assert.equal(state.reloads, 2);
  assert.equal(held().get("skill").description, "Skills: tk-plan");
  assert.deepEqual(logged.filter((line) => line.startsWith("oh-my-openagent rebuilt the description")), [
    "oh-my-openagent rebuilt the description of skill: OpenCode's tool list rebuilt, so the model reads the current one",
    "oh-my-openagent rebuilt the description of skill: OpenCode's tool list rebuilt, so the model reads the current one",
  ]);
});

test("a rebuild OpenCode refuses is logged, and the call's result still goes back", async () => {
  const { ctx, held } = copyingTools();
  ctx.tool.reload = async () => { throw new Error("tool list busy"); };
  /** @type {string[]} */
  const logged = [];
  await registerTools(/** @type {any} */ (ctx), /** @type {any} */ ({ skill: skillTool({ text: "Skills: a, b", next: "Skills: a" }) }), (message) => logged.push(message));
  assert.deepEqual(await held().get("skill").execute({}, call()), { content: "## Skill: tk-plan" });
  assert.deepEqual(logged.filter((line) => line.startsWith("oh-my-openagent rebuilt")), ["oh-my-openagent rebuilt the description of skill, and OpenCode's tool list was not rebuilt: tool list busy"]);
});

test("the bridge's own check of oh-my-openagent's skill tool leaves OpenCode the description oh-my-openagent built; a call from a session brings its rebuilt one", async () => {
  const { ctx, state, held } = copyingTools();
  // oh-my-openagent's skill tool: the description it builds after loading leaves out a skill only the oracle agent may
  // load; each run of the tool rebuilds it, that skill included.
  const omo = { text: "Skills: ulw-plan" };
  const skill = {
    get description() { return omo.text; },
    args: {},
    execute: async (/** @type {any} */ _args, /** @type {any} */ context) => {
      omo.text = "Skills: ulw-plan, oracle-notes";
      await context.ask({ permission: "skill", patterns: ["ulw-plan"] });
      return "## Skill: ulw-plan";
    },
  };
  assert.equal(await skillServed(/** @type {any} */ (skill), { directory: "/work", worktree: "/work" })("ulw-plan"), true);
  assert.equal(omo.text, "Skills: ulw-plan, oracle-notes", "the check's run rebuilt oh-my-openagent's description");
  const descriptions = await registerTools(/** @type {any} */ (ctx), /** @type {any} */ ({ skill }), () => {});
  assert.equal(held().get("skill").description, "Skills: ulw-plan", "OpenCode copies the description from before the check");
  await descriptions.sync();
  assert.equal(state.reloads, 0, "the check's rebuild is not brought to OpenCode");
  assert.deepEqual(await held().get("skill").execute({}, call()), { content: "## Skill: ulw-plan" });
  assert.equal(state.reloads, 1);
  assert.equal(held().get("skill").description, "Skills: ulw-plan, oracle-notes", "a call from a session brings oh-my-openagent's rebuilt description");
});
