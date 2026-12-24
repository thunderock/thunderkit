// @ts-check
// Todo lists for oh-my-openagent: `todowrite` and `todoread` in OpenCode 1.x's shape, each session's list kept in the
// plugin's storage and published as `todo.updated`, the client's `session.todo` read, and a deleted session's list
// forgotten.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createTodoStore, eventPublisher, forgetDeletedTodos, registerTodoTools, todoList, TODOWRITE_INPUT } from "../../opencode/bridge/todos.js";
import { createTranscript } from "../../opencode/bridge/transcript.js";
import { v1Client } from "../../opencode/bridge/v1-input.js";

/** Plugin storage as OpenCode 2 gives it: JSON values by key. */
function memoryStorage() {
  /** @type {Map<string, unknown>} */
  const values = new Map();
  return {
    values,
    get: async (/** @type {string} */ key) => structuredClone(values.get(key)),
    set: async (/** @type {string} */ key, /** @type {unknown} */ value) => void values.set(key, structuredClone(value)),
    remove: async (/** @type {string} */ key) => void values.delete(key),
  };
}

/**
 * A plugin context with a tool editor, a permission check that records what it was asked and refuses the actions
 * named in `deny`, and plugin storage.
 * @param {{ existing?: string[], deny?: string[] }} [options]
 */
function toolContext({ existing = [], deny = [] } = {}) {
  /** @type {Map<string, any>} */
  const tools = new Map(existing.map((id) => [id, { id, description: `OpenCode's own ${id}`, input: { type: "object" } }]));
  /** @type {any[]} */
  const asked = [];
  const editor = {
    get: (/** @type {string} */ id) => tools.get(id),
    add: (/** @type {any} */ tool) => void tools.set(tool.name, { id: tool.name, ...tool }),
    remove: (/** @type {string} */ id) => void tools.delete(id),
  };
  return {
    tools,
    asked,
    storage: memoryStorage(),
    ctx: {
      tool: { list: async () => [...tools.values()], transform: async (/** @type {(editor: typeof editor) => void} */ edit) => edit(editor) },
      permission: {
        assert: async (/** @type {any} */ input) => {
          asked.push(input);
          if (deny.includes(input.action)) throw new Error(`Permission denied: ${input.action}`);
        },
      },
    },
  };
}

const call = (/** @type {string} */ sessionID, /** @type {string} */ id) => ({ sessionID, messageID: `msg_${id}`, agent: "build", id: `call_${id}`, signal: new AbortController().signal, progress: async () => {} });
const PLAN = [
  { content: "Write the parser", status: "pending", priority: "high" },
  { content: "Test the parser", status: "in_progress", priority: "medium" },
  { content: "Read the spec", status: "completed", priority: "low" },
];

/** @param {ReturnType<typeof toolContext>} setup */
async function registered(setup) {
  const store = createTodoStore(setup.storage);
  /** @type {any[]} */
  const published = [];
  /** @type {string[]} */
  const logged = [];
  await registerTodoTools(/** @type {any} */ (setup.ctx), store, (event) => published.push(event), (message) => logged.push(message));
  return { store, published, logged, todowrite: setup.tools.get("todowrite"), todoread: setup.tools.get("todoread") };
}

test("todowrite and todoread are registered outside Code Mode, todowrite with OpenCode 1.x's input", async () => {
  const setup = toolContext();
  const { todowrite, todoread, logged } = await registered(setup);
  assert.deepEqual(todowrite.options, { codemode: false });
  assert.deepEqual(todoread.options, { codemode: false });
  assert.deepEqual(todowrite.input, TODOWRITE_INPUT);
  assert.deepEqual(TODOWRITE_INPUT.properties.todos.items.required, ["content", "status", "priority"]);
  assert.deepEqual(todoread.input, { type: "object", properties: {} });
  assert.deepEqual(logged, ["todo lists kept for oh-my-openagent: registered todowrite and todoread (replacing none)"]);
});

test("todowrite replaces the session's list, answers as OpenCode 1.x did and publishes todo.updated", async () => {
  const setup = toolContext();
  const { todowrite, published, store } = await registered(setup);
  const given = PLAN.map((todo, index) => ({ ...todo, id: `t${index}` }));
  const result = await todowrite.execute({ todos: given }, call("ses_a", "1"));
  assert.equal(result.content, JSON.stringify(PLAN, null, 2), "the model reads the list as OpenCode 1.x's JSON, without fields it did not keep");
  assert.deepEqual(result.metadata, { title: "2 todos", todos: PLAN });
  assert.deepEqual(published, [{ type: "todo.updated", properties: { sessionID: "ses_a", todos: PLAN } }]);
  assert.deepEqual(await store.get("ses_a"), PLAN);
  assert.deepEqual([...setup.storage.values.keys()], ["todo/ses_a"]);
  assert.deepEqual(setup.asked, [{ sessionID: "ses_a", agent: "build", action: "todowrite", resources: ["*"], save: ["*"], metadata: {}, source: { type: "tool", messageID: "msg_1", id: "call_1" } }]);
  await todowrite.execute({ todos: [PLAN[0]] }, call("ses_a", "2"));
  assert.deepEqual(await store.get("ses_a"), [PLAN[0]], "a write replaces the whole list");
});

test("todoread returns the session's own list, and each session keeps its own", async () => {
  const setup = toolContext();
  const { todowrite, todoread } = await registered(setup);
  await todowrite.execute({ todos: PLAN }, call("ses_a", "1"));
  const own = await todoread.execute({}, call("ses_a", "2"));
  assert.equal(own.content, JSON.stringify(PLAN, null, 2));
  assert.equal(own.metadata.title, "2 todos");
  const other = await todoread.execute({}, call("ses_b", "3"));
  assert.equal(other.content, "[]");
  assert.deepEqual(other.metadata, { title: "0 todos", todos: [] });
  assert.deepEqual(setup.asked.map((input) => [input.action, input.sessionID]), [["todowrite", "ses_a"], ["todoread", "ses_a"], ["todoread", "ses_b"]]);
});

test("a write the permission rules refuse, or a list without every field, changes nothing and publishes nothing", async () => {
  const setup = toolContext({ deny: ["todowrite"] });
  const { todowrite, published, store } = await registered(setup);
  await assert.rejects(todowrite.execute({ todos: PLAN }, call("ses_a", "1")), /Permission denied: todowrite/);
  await assert.rejects(todowrite.execute({ todos: [{ content: "No status", priority: "high" }] }, call("ses_a", "2")), /string content, status and priority/);
  assert.throws(() => todoList("not a list"), /takes `todos`/);
  assert.deepEqual(published, []);
  assert.deepEqual(await store.get("ses_a"), []);
});

test("an empty list removes the session's stored list, and a tool OpenCode lists under the same name is replaced", async () => {
  const setup = toolContext({ existing: ["todowrite"] });
  const { todowrite, logged, store } = await registered(setup);
  assert.equal(logged[0], "todo lists kept for oh-my-openagent: registered todowrite and todoread (replacing todowrite)");
  assert.notEqual(todowrite.description, "OpenCode's own todowrite");
  await todowrite.execute({ todos: PLAN }, call("ses_a", "1"));
  const cleared = await todowrite.execute({ todos: [] }, call("ses_a", "2"));
  assert.equal(cleared.content, "[]");
  assert.equal(setup.storage.values.has("todo/ses_a"), false);
  assert.deepEqual(await store.get("ses_a"), []);
});

test("the client answers oh-my-openagent's session.todo from the store, and says so once", async () => {
  const storage = memoryStorage();
  const store = createTodoStore(storage);
  await store.set("ses_a", PLAN);
  /** @type {string[]} */
  const logged = [];
  const client = v1Client({}, createTranscript(), (message) => logged.push(message), { todos: store });
  assert.deepEqual(await client.session.todo({ path: { id: "ses_a" } }), { data: PLAN });
  assert.deepEqual(await client.session.todo({ path: { id: "ses_b" } }), { data: [] });
  assert.deepEqual(logged, ["oh-my-openagent's session.todo served from the todo lists the bridge keeps"]);
});

test("a deleted session's list is forgotten after oh-my-openagent's hook has seen the deletion, even when the hook fails", async () => {
  const store = createTodoStore(memoryStorage());
  await store.set("ses_a", PLAN);
  await store.set("ses_b", PLAN);
  /** @type {string[]} */
  const seen = [];
  const hook = forgetDeletedTodos(async ({ event }) => {
    seen.push(`${event.type}:${(await store.get("ses_a")).length}`);
    if (event.properties.info?.id === "ses_b") throw new Error("hook failed");
  }, store, () => {});
  await hook({ event: { type: "session.updated", properties: { info: { id: "ses_a" } } } });
  assert.deepEqual(await store.get("ses_a"), PLAN, "other events keep the list");
  await hook({ event: { type: "session.deleted", properties: { info: { id: "ses_a" } } } });
  assert.deepEqual(seen, ["session.updated:3", "session.deleted:3"], "the hook sees the list before it goes");
  assert.deepEqual(await store.get("ses_a"), []);
  await assert.rejects(hook({ event: { type: "session.deleted", properties: { info: { id: "ses_b" } } } }), /hook failed/);
  assert.deepEqual(await store.get("ses_b"), []);
});

test("published events reach oh-my-openagent's hook without being waited for, and a failing hook is logged", async () => {
  /** @type {string[]} */
  const logged = [];
  /** @type {string[]} */
  const seen = [];
  /** @type {(value?: unknown) => void} */
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  const publish = eventPublisher(async ({ event }) => {
    seen.push(event.type);
    await gate;
    if (event.properties.fail) throw new Error("rejected");
  }, (message) => logged.push(message));
  publish({ type: "todo.updated", properties: { fail: true } });
  assert.deepEqual(seen, ["todo.updated"], "the hook runs at once and is not awaited");
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  eventPublisher(() => { throw new Error("thrown"); }, (message) => logged.push(message))({ type: "todo.updated", properties: {} });
  assert.deepEqual(logged, ["oh-my-openagent's event hook failed on todo.updated: rejected", "oh-my-openagent's event hook failed on todo.updated: thrown"]);
});
