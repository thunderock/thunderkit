// @ts-check
// The one map of names OpenCode 1.x and OpenCode 2 give native tools differently, read in each direction:
// permission rules, permission requests from oh-my-openagent's tools, tool calls handed to 1.x hooks, and the native
// tools a tool under a 1.x name replaces.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renamedTools, v1Args, v1Tool, v2Action, v2Actions, v2Input } from "../../opencode/bridge/names.js";

test("a 1.x permission name covers the OpenCode 2 actions of its tools", () => {
  assert.deepEqual(v2Actions("bash"), ["shell"]);
  assert.deepEqual(v2Actions("task"), ["subagent", "task"], "oh-my-openagent's own task tool keeps the 1.x name");
  assert.deepEqual(v2Actions("apply_patch"), ["patch"]);
  assert.deepEqual(v2Actions("edit"), ["edit"]);
});

test("a permission request from an oh-my-openagent tool asks under the OpenCode 2 action", () => {
  assert.deepEqual(["bash", "task", "apply_patch", "skill"].map(v2Action), ["shell", "task", "patch", "skill"]);
});

test("an OpenCode 2 tool call has a 1.x tool name and arguments, which map back", () => {
  assert.deepEqual(["shell", "subagent", "patch", "read", "skill"].map(v1Tool), ["bash", "task", "apply_patch", "read", "skill"]);
  assert.deepEqual(v1Args("read", { path: "a.md", offset: 2 }), { filePath: "a.md", offset: 2 });
  assert.deepEqual(v1Args("subagent", { agent: "explore", prompt: "Find it", description: "Find" }), { subagent_type: "explore", prompt: "Find it", description: "Find" });
  assert.deepEqual(v2Input("write", { filePath: "a.md", content: "x" }), { path: "a.md", content: "x" });
  assert.deepEqual(v2Input("subagent", v1Args("subagent", { agent: "explore", prompt: "p" })), { agent: "explore", prompt: "p" });
  assert.deepEqual(v1Args("shell", { command: "ls" }), { command: "ls" });
  assert.equal(v1Args("read", "freeform"), "freeform");
});

test("a tool under a 1.x name replaces the native tool OpenCode 2 renamed from it", () => {
  assert.deepEqual(["task", "bash", "apply_patch", "glob", "read"].map(renamedTools), [["subagent"], ["shell"], ["patch"], [], []]);
});
