// @ts-check
// oh-my-openagent's toasts: the server plugin publishes each `tui.showToast` as an RPC event, and the terminal-UI
// plugin shows each event from its location with OpenCode's toast.
import { test } from "node:test";
import assert from "node:assert/strict";
import tui from "../../opencode/tui.js";
import { registerToasts, TOAST_EVENT, TOASTS } from "../../opencode/bridge/toasts.js";
import { createTranscript } from "../../opencode/bridge/transcript.js";
import { v1Client } from "../../opencode/bridge/v1-input.js";

/**
 * A plugin context whose RPC domain records the registration and each event published through it; `refuse` makes
 * every publication fail with that message, as OpenCode fails an event whose data its schema rejects.
 * @param {{ refuse?: string }} [options]
 */
function rpcContext({ refuse } = {}) {
  /** @type {any[]} */
  const registered = [];
  /** @type {any[]} */
  const emitted = [];
  return {
    registered,
    emitted,
    ctx: {
      rpc: {
        register: async (/** @type {any} */ definition, /** @type {any} */ handlers) => {
          registered.push({ definition, handlers });
          return {
            dispose: async () => {},
            events: {
              emit: async (/** @type {string} */ name, /** @type {any} */ data) => {
                if (refuse !== undefined) throw new Error(refuse);
                emitted.push([name, data]);
              },
            },
          };
        },
      },
    },
  };
}

test("oh-my-openagent's tui.showToast publishes each toast as an RPC event with its title, message, variant and duration, and answers true", async () => {
  const { ctx, registered, emitted } = rpcContext();
  /** @type {string[]} */
  const logged = [];
  const toasts = await registerToasts(ctx, (message) => logged.push(message));
  assert.equal(registered.length, 1);
  assert.equal(registered[0].definition, TOASTS);
  assert.deepEqual(registered[0].handlers, {});
  assert.equal(TOAST_EVENT, "rpc.thunderkit.toast");
  const client = v1Client({}, createTranscript(), (message) => logged.push(message), { toasts });
  const countdown = { title: "Todo Continuation", message: "Resuming in 2s... (2 tasks remaining)", variant: "warning", duration: 900 };
  assert.deepEqual(await client.tui.showToast({ body: countdown }), { data: true });
  // Without a title or duration the toast carries none; fields OpenCode 1.x did not read are left out.
  assert.deepEqual(await client.tui.showToast({ body: { message: "Task done", variant: "success", sessionID: "ses_1" } }), { data: true });
  assert.deepEqual(emitted, [
    ["toast", countdown],
    ["toast", { message: "Task done", variant: "success" }],
  ]);
  assert.deepEqual(logged, [
    "oh-my-openagent's toasts reach OpenCode's terminal UI as rpc.thunderkit.toast events",
    `oh-my-openagent toast: ${JSON.stringify(countdown)}`,
    `oh-my-openagent toast: ${JSON.stringify({ message: "Task done", variant: "success" })}`,
  ]);
  assert.equal(logged.some((line) => line.startsWith("unmapped")), false, "tui.showToast is served, not reported as unmapped");
});

test("a toast OpenCode refuses is logged with the reason and answered with an error, never thrown", async () => {
  const { ctx, emitted } = rpcContext({ refuse: "Expected \"info\" | \"success\" | \"warning\" | \"error\", got \"loud\"" });
  /** @type {string[]} */
  const logged = [];
  const toasts = await registerToasts(ctx, (message) => logged.push(message));
  const answer = await toasts.showToast({ body: { title: "Odd", message: "A variant OpenCode does not show", variant: "loud" } });
  assert.equal(answer.data, undefined);
  assert.equal(answer.error?.name, "UnknownError");
  assert.match(answer.error?.data.message ?? "", /got "loud"/);
  assert.deepEqual(emitted, []);
  assert.deepEqual(logged.slice(1), [
    `oh-my-openagent toast: ${JSON.stringify({ title: "Odd", message: "A variant OpenCode does not show", variant: "loud" })}`,
    "oh-my-openagent's toast not shown: Expected \"info\" | \"success\" | \"warning\" | \"error\", got \"loud\"",
  ]);
});

test("the terminal-UI plugin shows each toast event from its location with OpenCode's toast and stops listening on cleanup", async () => {
  /** @type {any[]} */
  const subscribed = [];
  /** @type {any[]} */
  const shown = [];
  let stopped = 0;
  const ctx = {
    location: { directory: "/work", project: { id: "prj_work", directory: "/work", canonical: "/work" } },
    client: {
      rpc: (/** @type {any} */ definition) => ({
        events: {
          on: (/** @type {string} */ name, /** @type {(event: any) => void} */ handler) => {
            subscribed.push({ definition, name, handler });
            return () => {
              stopped += 1;
            };
          },
        },
      }),
    },
    ui: { toast: { show: (/** @type {any} */ options) => void shown.push(options) } },
  };
  const cleanup = await tui.setup(ctx);
  assert.equal(tui.id, "thunderkit");
  assert.equal(subscribed.length, 1);
  assert.equal(subscribed[0].definition, TOASTS);
  assert.equal(subscribed[0].name, "toast");
  const countdown = { title: "Todo Continuation", message: "Resuming in 1s... (2 tasks remaining)", variant: "warning", duration: 900 };
  subscribed[0].handler({ type: TOAST_EVENT, location: { directory: "/work" }, data: countdown });
  subscribed[0].handler({ type: TOAST_EVENT, location: { directory: "/work" }, data: { message: "Task done", variant: "success" } });
  assert.deepEqual(shown, [countdown, { message: "Task done", variant: "success" }]);
  assert.equal(typeof cleanup, "function");
  await /** @type {() => unknown} */ (cleanup)();
  assert.equal(stopped, 1);
});

test("a terminal UI shows no toast from another location, nor before it has a location, and reads its location as each toast arrives", async () => {
  /** @type {(event: any) => void} */
  let deliver = () => {};
  /** @type {any[]} */
  const shown = [];
  /** @type {{ directory: string } | undefined} the terminal UI's current location, which changes when it moves */
  let current;
  const ctx = {
    get location() {
      return current;
    },
    client: {
      rpc: () => ({
        events: {
          on: (/** @type {string} */ _name, /** @type {(event: any) => void} */ handler) => {
            deliver = handler;
            return () => {};
          },
        },
      }),
    },
    ui: { toast: { show: (/** @type {any} */ options) => void shown.push(options) } },
  };
  await tui.setup(ctx);
  /** @param {string | undefined} directory @param {string} message */
  const toast = (directory, message) => deliver({ type: TOAST_EVENT, ...(directory === undefined ? {} : { location: { directory } }), data: { message, variant: "info" } });
  toast("/a", "before the terminal UI has a location");
  current = { directory: "/a" };
  toast("/a", "from a");
  toast("/b", "from b");
  toast("/a/sub", "from a directory inside a");
  toast(undefined, "from no location");
  current = { directory: "/b" };
  toast("/a", "from a after the move");
  toast("/b", "from b after the move");
  assert.deepEqual(shown.map((options) => options.message), ["from a", "from b after the move"]);
});
