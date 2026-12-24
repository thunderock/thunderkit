// @ts-check
// oh-my-openagent's OpenCode 1.x tool hooks without a host: each OpenCode 2 tool call reaches them under its 1.x
// tool and field names, their changes carry back to the call, and a call that failed reaches the after-hooks as 1.x
// tools reported failure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { afterCall, beforeCall, registerToolHooks, resultText, v1ErrorMessage } from "../../opencode/bridge/tool-hooks.js";

/** A call as OpenCode 2's tool hooks pass it. @param {string} tool @param {unknown} input */
const call = (tool, input) => ({ tool, sessionID: "ses_1", agent: "build", messageID: "msg_1", id: "call_1", codemode: false, input });

/** OpenCode 2's tool error: a class of its own, with a message, metadata and the error it wraps, if any. */
class ToolError extends Error {
  /** @param {{ message: string, metadata?: Record<string, unknown>, error?: unknown }} fields */
  constructor(fields) {
    super(fields.message);
    this._tag = "Tool.Error";
    this.metadata = fields.metadata;
    this.error = fields.error;
  }
}

/** What OpenCode 2.6.6 showed the model for a failed call: the tool error's own message. @param {ToolError} error */
const shownBy266 = (error) => error.message;

/**
 * What OpenCode 2.6.7 shows: the message of the error a tool error wraps, through tool errors wrapped in turn, unless
 * that message is empty, then the tool error's own.
 * @param {ToolError} error @returns {string}
 */
const shownBy267 = (error) => {
  if (error.error === undefined) return error.message;
  const inner = error.error instanceof ToolError ? shownBy267(error.error) : /** @type {Error} */ (error.error).message;
  return inner === "" ? error.message : inner;
};

test("the before-hooks see a native call under its 1.x names and the call runs with the arguments they leave", async () => {
  /** @type {any[]} */
  const seen = [];
  const shell = call("shell", { command: "git status", workdir: "src" });
  await beforeCall(async (input, output) => {
    seen.push({ input, args: structuredClone(output.args) });
    Object.assign(/** @type {any} */ (output.args), { command: `export GIT_PAGER=cat; ${/** @type {any} */ (output.args).command}` });
  }, shell);
  assert.deepEqual(seen, [{ input: { tool: "bash", sessionID: "ses_1", callID: "call_1" }, args: { command: "git status", workdir: "src" } }]);
  assert.deepEqual(shell.input, { command: "export GIT_PAGER=cat; git status", workdir: "src" });
  const write = call("write", { path: "notes.md", content: "x", overwrite: true });
  await beforeCall(async (input, output) => {
    assert.equal(input.tool, "write");
    const { overwrite, ...rest } = /** @type {any} */ (output.args);
    output.args = rest;
  }, write);
  assert.deepEqual(write.input, { path: "notes.md", content: "x" }, "replaced arguments go back under OpenCode 2's field names");
  await assert.rejects(beforeCall(async () => { throw new Error("File already exists. Use edit tool instead."); }, call("write", { path: "notes.md", content: "y" })), /File already exists/);
});

test("the after-hooks see a completed call as a 1.x result, and their changes reach the result", async () => {
  /** @type {any[]} */
  const seen = [];
  const read = { ...call("read", { path: "sub/x.txt" }), status: /** @type {const} */ ("completed"), result: { output: { type: "text" }, content: [{ type: /** @type {const} */ ("text"), text: "1: x" }, { type: /** @type {const} */ ("file"), uri: "data:,x", mime: "text/plain" }], metadata: { truncated: false } } };
  await afterCall(async (input, output) => {
    seen.push({ input, output: structuredClone(output) });
    output.output += "\n\n[Project README: /work/sub/README.md]\n# Sub";
  }, read, () => {});
  assert.deepEqual(seen, [{ input: { tool: "read", sessionID: "ses_1", callID: "call_1", args: { filePath: "sub/x.txt" } }, output: { title: "sub/x.txt", output: "1: x", metadata: { truncated: false } } }]);
  assert.deepEqual(read.result.content, [{ type: "text", text: "1: x\n\n[Project README: /work/sub/README.md]\n# Sub" }, { type: "file", uri: "data:,x", mime: "text/plain" }]);
  assert.deepEqual(read.result.metadata, { truncated: false });
  const untouched = { ...call("glob", { pattern: "*.md" }), status: /** @type {const} */ ("completed"), result: { content: "Found 1 file(s)", metadata: { title: "Glob" } } };
  const before = untouched.result;
  await afterCall(async (_input, output) => { assert.equal(output.title, "Glob"); }, untouched, () => {});
  assert.equal(untouched.result, before, "a result the hooks leave alone stays the same object");
  const titled = { ...call("subagent", { agent: "explore", description: "Find the notes", prompt: "Find" }), status: /** @type {const} */ ("completed"), result: { content: "found" } };
  await afterCall(async (input, output) => {
    assert.equal(input.tool, "task");
    assert.equal(output.title, "Find the notes");
    output.title = "Explored";
    output.metadata = { sessionId: "ses_child" };
  }, titled, () => {});
  assert.deepEqual(titled.result, { content: "found", metadata: { sessionId: "ses_child", title: "Explored" } });
  assert.equal(resultText({ output: { exitCode: 0 } }), "{\"exitCode\":0}");
});

test("metadata the after-hooks leave reaches the result as JSON, without the fields left undefined", async () => {
  const delegated = { ...call("task", { subagent_type: "explore", prompt: "Find" }), status: /** @type {const} */ ("completed"), result: { content: "Task completed.", metadata: { sessionId: "ses_child" } } };
  // oh-my-openagent's after-hook copies the metadata it stored for the call, absent fields included.
  await afterCall(async (_input, output) => { output.metadata = { ...output.metadata, category: undefined, agent: "explore" }; }, delegated, () => {});
  assert.deepEqual(delegated.result.metadata, { sessionId: "ses_child", agent: "explore" });
});

test("a failed call, a stopped one included, reaches the after-hooks as a 1.x error and their text becomes the error's message", async () => {
  /** @type {any[]} */
  const seen = [];
  const error = new ToolError({ message: "Command interrupted by the user.", metadata: { interrupted: true } });
  const stopped = { ...call("shell", { command: "sleep 30" }), status: /** @type {const} */ ("error"), error };
  await afterCall(async (input, output) => {
    seen.push({ input, output: structuredClone(output) });
    output.output += "\n[reminder]";
  }, stopped, () => {});
  assert.deepEqual(seen, [{ input: { tool: "bash", sessionID: "ses_1", callID: "call_1", args: { command: "sleep 30" } }, output: { title: "", output: "Error: Command interrupted by the user.", metadata: { interrupted: true } } }]);
  assert.equal(stopped.error, error, "the error keeps OpenCode's own class");
  assert.equal(error.message, "Command interrupted by the user.\n[reminder]");
  assert.deepEqual(error.metadata, { interrupted: true });
  const same = new ToolError({ message: "Could not find oldString" });
  await afterCall(async () => {}, { ...call("edit", { path: "a.md" }), status: "error", error: same }, () => {});
  assert.equal(same.message, "Could not find oldString");
});

test("the after-hooks' text reaches a stopped call's error whether OpenCode shows the tool error's message or the error it wraps", async () => {
  // OpenCode wraps what a plugin's tool throws in a tool error with the same message, as it wraps the bridge's stop.
  const thrown = new Error("Tool execution interrupted");
  const stopped = new ToolError({ message: thrown.message, error: thrown });
  /** @type {string[]} */
  const seen = [];
  await afterCall(async (_input, output) => {
    seen.push(output.output);
    output.output += "\n[Agent Usage Reminder]";
  }, { ...call("grep", { pattern: "x" }), status: "error", error: stopped }, () => {});
  assert.deepEqual(seen, ["Error: Tool execution interrupted"]);
  assert.equal(stopped.error, thrown, "the wrapped error keeps its class");
  assert.equal(shownBy266(stopped), "Tool execution interrupted\n[Agent Usage Reminder]");
  assert.equal(shownBy267(stopped), "Tool execution interrupted\n[Agent Usage Reminder]");
  // A wrapped error with its own wording keeps it, with what the hooks added.
  const failed = new ToolError({ message: "Unable to execute command: echo hi", error: new ToolError({ message: "spawn failed", error: new Error("Working directory does not exist: /w/missing") }) });
  await afterCall(async (_input, output) => { output.output += "\n[reminder]"; }, { ...call("shell", { command: "echo hi" }), status: "error", error: failed }, () => {});
  assert.equal(shownBy266(failed), "Unable to execute command: echo hi\n[reminder]");
  assert.equal(shownBy267(failed), "Working directory does not exist: /w/missing\n[reminder]");
  // Text the hooks replace whole replaces every message; a wrapped error without a message stays without one.
  const empty = new Error("");
  const replaced = new ToolError({ message: "Tool execution interrupted", error: new ToolError({ message: "Tool execution interrupted", error: empty }) });
  await afterCall(async (_input, output) => { output.output = "Error: stopped by the user"; }, { ...call("glob", { pattern: "*" }), status: "error", error: replaced }, () => {});
  assert.equal(shownBy266(replaced), "stopped by the user");
  assert.equal(shownBy267(replaced), "stopped by the user");
  assert.equal(empty.message, "");
  // Hooks that change nothing leave every message as it was.
  const untouched = new Error("Tool execution interrupted");
  await afterCall(async () => {}, { ...call("grep", { pattern: "x" }), status: "error", error: new ToolError({ message: untouched.message, error: untouched }) }, () => {});
  assert.equal(untouched.message, "Tool execution interrupted");
});

test("after-hooks that throw leave the call as it ended, so the session goes on", async () => {
  /** @type {string[]} */
  const logged = [];
  const error = new ToolError({ message: "Tool execution interrupted" });
  const stopped = { ...call("grep", { pattern: "x" }), status: /** @type {const} */ ("error"), error };
  await afterCall(async (_input, output) => { output.output = "changed"; throw new Error("hook broke"); }, stopped, (message) => logged.push(message));
  assert.equal(error.message, "Tool execution interrupted");
  const result = { content: "ok" };
  const completed = { ...call("read", { path: "a.md" }), status: /** @type {const} */ ("completed"), result };
  await afterCall(async (_input, output) => { /** @type {any} */ (output).output = undefined; }, completed, (message) => logged.push(message));
  assert.equal(completed.result, result);
  assert.deepEqual(logged, [
    "oh-my-openagent's after-hooks failed on grep call call_1, which stays as it ended: hook broke",
    "oh-my-openagent's after-hooks failed on read call call_1, which stays as it ended: the output is no longer text",
  ]);
});

test("the hooks are registered with OpenCode's tool domain, which runs them on every call", async () => {
  /** @type {Map<string, (call: any) => Promise<void>>} */
  const registered = new Map();
  const ctx = { tool: { hook: async (/** @type {string} */ name, /** @type {any} */ callback) => { registered.set(name, callback); } } };
  /** @type {string[]} */
  const logged = [];
  /** @type {string[]} */
  const ran = [];
  await registerToolHooks(/** @type {any} */ (ctx), {
    "tool.execute.before": async (input) => { ran.push(`before ${input.tool}`); },
    "tool.execute.after": async (input) => { ran.push(`after ${input.tool}`); },
  }, (message) => logged.push(message));
  assert.deepEqual([...registered.keys()], ["execute.before", "execute.after"]);
  await registered.get("execute.before")?.(call("patch", { patchText: "*** Begin Patch" }));
  await registered.get("execute.after")?.({ ...call("patch", {}), status: "completed", result: { content: "Success" } });
  assert.deepEqual(ran, ["before apply_patch", "after apply_patch"]);
  assert.deepEqual(logged, ["oh-my-openagent tool hooks run on every OpenCode tool call: tool.execute.before, tool.execute.after"]);
});

test("a failed edit reaches the after-hooks in OpenCode 1.x's wording, and the model keeps OpenCode 2's", async () => {
  const notFound = "Could not find oldString in src/a.ts. It must match exactly, including whitespace and indentation.";
  const cases = [
    [notFound, "oldString not found in content"],
    [`${notFound}\n\nDid you mean line 3?`, "oldString not found in content"],
    ["Found 2 matches for oldString, but expected exactly one. Add more surrounding context to make oldString unique, or set replaceAll to true to replace every occurrence.", "oldString found multiple times and requires more code context to uniquely identify the intended match"],
    ["No changes to apply: oldString and newString are identical.", "oldString and newString must be different"],
  ];
  for (const [own, v1] of cases) {
    assert.equal(v1ErrorMessage("edit", own), v1);
    /** @type {string[]} */
    const seen = [];
    const edit = { ...call("edit", { path: "src/a.ts", oldString: "x", newString: "y" }), status: /** @type {const} */ ("error"), error: new ToolError({ message: own }) };
    await afterCall(async (_input, output) => {
      seen.push(output.output);
      if (output.output.includes(v1)) output.output += "\n[EDIT ERROR]";
    }, edit, () => {});
    assert.deepEqual(seen, [`Error: ${v1}`]);
    assert.equal(edit.error.message, `${own}\n[EDIT ERROR]`, "the model reads OpenCode's own wording and what the hooks added");
  }
  assert.equal(v1ErrorMessage("shell", notFound), notFound, "only the tool that says it");
  assert.equal(v1ErrorMessage("edit", "File not found: a.ts"), "File not found: a.ts");
});
