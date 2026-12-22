// @ts-check
// Todo lists for oh-my-openagent in OpenCode 2, which keeps none. OpenCode 1.x kept one list per session: the model
// replaced it with `todowrite`, the SDK's `session.todo` read it, and every write published `todo.updated`.
// oh-my-openagent's todo continuation reads the list when a session goes idle and prompts the session again while items
// remain open. The bridge keeps each session's list in the plugin's storage, registers `todowrite` in OpenCode 1.x's
// shape (and `todoread`, which oh-my-openagent's prompts still call) outside Code Mode, tells oh-my-openagent about
// every write, and forgets a session's list when the session is deleted, as OpenCode 1.x did.

/** @typedef {{ content: string, status: string, priority: string }} Todo */
/** @typedef {{ get: (key: string) => Promise<unknown>, set: (key: string, value: any) => Promise<void>, remove: (key: string) => Promise<void> }} Storage */
/** @typedef {{ get: (sessionID: string) => Promise<Todo[]>, set: (sessionID: string, todos: readonly Todo[]) => Promise<void>, remove: (sessionID: string) => Promise<void> }} TodoStore */
/** @typedef {{ type: string, properties: Record<string, any> }} V1Event */
/** @typedef {{ sessionID: string, messageID: string, agent: string, id: string }} CallContext */
/** @typedef {(input: { sessionID: string, agent?: string, action: string, resources: string[], save?: string[], metadata?: Record<string, unknown>, source?: { type: "tool", messageID: string, id: string } }) => Promise<void>} Assert */

/** OpenCode 1.x's todo item: each field a string. */
const TODO_FIELDS = /** @type {const} */ ([
  ["content", "Brief description of the task"],
  ["status", "Current status of the task: pending, in_progress, completed, cancelled"],
  ["priority", "Priority level of the task: high, medium, low"],
]);

/** The input of `todowrite`, as OpenCode 1.x described it: the whole list, each item with every field. */
export const TODOWRITE_INPUT = {
  type: "object",
  properties: {
    todos: {
      type: "array",
      description: "The updated todo list",
      items: {
        type: "object",
        properties: Object.fromEntries(TODO_FIELDS.map(([name, description]) => [name, { type: "string", description }])),
        required: TODO_FIELDS.map(([name]) => name),
      },
    },
  },
  required: ["todos"],
};

/** The description `todowrite` has until oh-my-openagent's `tool.definition` hook rewrites it. */
export const TODOWRITE_DESCRIPTION = "Create and update the todo list of the current session. Pass the whole list on every call; each item has its content, its status (pending, in_progress, completed or cancelled) and its priority (high, medium or low). Use it to plan multi-step work and to keep each item's status current.";
const TODOREAD_DESCRIPTION = "Read the todo list of the current session.";

/** @param {string} sessionID */
const keyOf = (sessionID) => `todo/${sessionID}`;

/**
 * Each session's todo list in the plugin's storage, which OpenCode keeps for the plugin across restarts.
 * @param {Storage} storage
 * @returns {TodoStore}
 */
export function createTodoStore(storage) {
  return {
    async get(sessionID) {
      const stored = await storage.get(keyOf(sessionID));
      return Array.isArray(stored) ? structuredClone(stored) : [];
    },
    async set(sessionID, todos) {
      if (todos.length === 0) await storage.remove(keyOf(sessionID));
      else await storage.set(keyOf(sessionID), structuredClone(todos));
    },
    remove: (sessionID) => storage.remove(keyOf(sessionID)),
  };
}

/**
 * A call's todo list with only the fields OpenCode 1.x kept, in the order given.
 * @param {unknown} todos
 * @returns {Todo[]}
 */
export function todoList(todos) {
  const valid = Array.isArray(todos) && todos.every((todo) => todo !== null && typeof todo === "object" && TODO_FIELDS.every(([name]) => typeof todo[name] === "string"));
  if (!valid) throw new Error("todowrite takes `todos`, a list of items with a string content, status and priority each");
  return todos.map((todo) => ({ content: todo.content, status: todo.status, priority: todo.priority }));
}

/**
 * A list as OpenCode 1.x's todo tools returned it: the JSON text the model reads, titled by how many items are not
 * completed, with the list among the metadata.
 * @param {readonly Todo[]} todos
 */
export function todoResult(todos) {
  const title = `${todos.filter((todo) => todo.status !== "completed").length} todos`;
  return { content: JSON.stringify(todos, null, 2), metadata: { title, todos: structuredClone(todos) } };
}

/**
 * Deliver an OpenCode 1.x event to oh-my-openagent's `event` hook without waiting for it, as OpenCode 1.x did; a
 * failure is logged.
 * @param {((input: { event: V1Event }) => unknown) | undefined} hook @param {(message: string) => void} log
 * @returns {(event: V1Event) => void}
 */
export function eventPublisher(hook, log) {
  /** @param {V1Event} event @param {unknown} error */
  const failed = (event, error) => log(`oh-my-openagent's event hook failed on ${event.type}: ${error instanceof Error ? error.message : String(error)}`);
  return (event) => {
    try {
      Promise.resolve(hook?.({ event })).catch((error) => failed(event, error));
    } catch (error) {
      failed(event, error);
    }
  };
}

/**
 * oh-my-openagent's `event` hook, after which a deleted session's todo list is forgotten, as OpenCode 1.x deleted it
 * with the session.
 * @param {((input: { event: V1Event }) => unknown) | undefined} hook @param {TodoStore} store @param {(message: string) => void} log
 * @returns {(input: { event: V1Event }) => Promise<void>}
 */
export function forgetDeletedTodos(hook, store, log) {
  return async (input) => {
    try {
      await hook?.(input);
    } finally {
      const id = input.event.type === "session.deleted" ? input.event.properties?.info?.id : undefined;
      if (typeof id === "string") await store.remove(id).catch((error) => log(`todo list of deleted session ${id} not removed: ${error instanceof Error ? error.message : String(error)}`));
    }
  };
}

/**
 * Register `todowrite` and `todoread` with OpenCode, outside Code Mode, each in place of a tool OpenCode lists under
 * its name. Each call checks its permission first, as OpenCode 1.x asked for it; a write replaces the session's list
 * and publishes `todo.updated` to oh-my-openagent.
 * @param {{ tool: { list: () => Promise<readonly { id: string }[]>, transform: (edit: (editor: { get: (id: string) => unknown, add: (tool: any) => void, remove: (id: string) => void }) => void) => Promise<unknown> }, permission: { assert: Assert } }} ctx
 * @param {TodoStore} store
 * @param {(event: V1Event) => void} publish
 * @param {(message: string) => void} log
 */
export async function registerTodoTools(ctx, store, publish, log) {
  /** @param {string} action @param {CallContext} context */
  const allowed = (action, context) => ctx.permission.assert({ sessionID: context.sessionID, agent: context.agent, action, resources: ["*"], save: ["*"], metadata: {}, source: { type: "tool", messageID: context.messageID, id: context.id } });
  const tools = [
    {
      name: "todowrite",
      description: TODOWRITE_DESCRIPTION,
      input: TODOWRITE_INPUT,
      options: { codemode: false },
      /** @param {any} input @param {CallContext} context */
      execute: async (input, context) => {
        const todos = todoList(input?.todos);
        await allowed("todowrite", context);
        await store.set(context.sessionID, todos);
        publish({ type: "todo.updated", properties: { sessionID: context.sessionID, todos: structuredClone(todos) } });
        return todoResult(todos);
      },
    },
    {
      name: "todoread",
      description: TODOREAD_DESCRIPTION,
      input: { type: "object", properties: {} },
      options: { codemode: false },
      /** @param {unknown} _input @param {CallContext} context */
      execute: async (_input, context) => {
        await allowed("todoread", context);
        return todoResult(await store.get(context.sessionID));
      },
    },
  ];
  const before = new Set((await ctx.tool.list()).map((listed) => listed.id));
  await ctx.tool.transform((editor) => {
    for (const tool of tools) {
      if (editor.get(tool.name) !== undefined) editor.remove(tool.name);
      editor.add(tool);
    }
  });
  const replaced = tools.map((tool) => tool.name).filter((name) => before.has(name));
  log(`todo lists kept for oh-my-openagent: registered todowrite and todoread (replacing ${replaced.join(", ") || "none"})`);
}
