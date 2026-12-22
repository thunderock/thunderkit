// @ts-check
// oh-my-openagent's toasts. OpenCode 1.x showed a plugin's `tui.showToast` in its terminal UI; OpenCode 2 gives server
// plugins no toast and terminal-UI plugins `ui.toast.show`. So the server plugin publishes each toast as an RPC event,
// `rpc.thunderkit.toast`, and the terminal-UI plugin (`opencode/tui.js`) shows each one that comes from its location.

/** The RPC definition both plugins use: no methods, one event that carries an OpenCode 1.x toast. */
export const TOASTS = {
  id: "thunderkit",
  methods: {},
  events: {
    toast: {
      // OpenCode 1.x's toast (its `tui.toast.show` event): an optional title, a message, a variant, and an optional
      // duration in milliseconds.
      schema: {
        type: "object",
        properties: {
          title: { type: "string" },
          message: { type: "string" },
          variant: { type: "string", enum: ["info", "success", "warning", "error"] },
          duration: { type: "number" },
        },
        required: ["message", "variant"],
        additionalProperties: false,
      },
    },
  },
};

/** The type OpenCode publishes each toast event under. */
export const TOAST_EVENT = `rpc.${TOASTS.id}.toast`;

const FIELDS = ["title", "message", "variant", "duration"];

/**
 * Register the toast event with OpenCode and return oh-my-openagent's `tui.showToast`. It takes the 1.x client's input
 * (`{ body: { title?, message, variant, duration? } }`), keeps the fields OpenCode 1.x read, publishes the toast and
 * answers as OpenCode 1.x did (`true`). Each toast is logged, so a server without a terminal UI still shows it. A toast
 * OpenCode refuses to publish (OpenCode checks each event's data against its schema) is logged with the reason and
 * answered with an error, never thrown.
 * @param {{ rpc: { register: (definition: typeof TOASTS, handlers: {}) => Promise<{ events: { emit: (name: "toast", data: Record<string, unknown>) => Promise<void> } }> } }} ctx
 * @param {(message: string) => void} log
 */
export async function registerToasts(ctx, log) {
  const registration = await ctx.rpc.register(TOASTS, {});
  log(`oh-my-openagent's toasts reach OpenCode's terminal UI as ${TOAST_EVENT} events`);
  return {
    /** @param {any} input */
    showToast: async (input) => {
      const body = input?.body ?? {};
      const toast = Object.fromEntries(FIELDS.filter((field) => body[field] !== undefined).map((field) => [field, body[field]]));
      log(`oh-my-openagent toast: ${JSON.stringify(toast)}`);
      try {
        await registration.events.emit("toast", toast);
        return { data: true };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        log(`oh-my-openagent's toast not shown: ${reason}`);
        return { data: undefined, error: { name: "UnknownError", data: { message: reason } } };
      }
    },
  };
}

/** @typedef {Awaited<ReturnType<typeof registerToasts>>} Toasts */

/**
 * The terminal-UI side: show each toast event the server plugin publishes with OpenCode's own toast, when the event
 * comes from the location the terminal UI is in (its current location, read as each toast arrives), as OpenCode 1.x
 * showed a toast only in the terminal UI of the instance that sent it. One server can run several locations, and its
 * event stream carries every location's toasts. Returns the cleanup that stops listening.
 * @param {{ location?: { directory: string }, client: { rpc: (definition: typeof TOASTS) => { events: { on: (name: "toast", handler: (event: { location?: { directory: string }, data: any }) => void) => () => void } } }, ui: { toast: { show: (options: any) => void } } }} ctx
 */
export function showToasts(ctx) {
  const stop = ctx.client.rpc(TOASTS).events.on("toast", (event) => {
    const here = ctx.location;
    if (here !== undefined && event.location?.directory === here.directory) ctx.ui.toast.show(event.data);
  });
  return () => stop();
}
