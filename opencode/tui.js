// @ts-check
// Thunderkit's OpenCode 2 terminal-UI plugin: it shows oh-my-openagent's toasts from the location it is in, which the
// server plugin publishes as RPC events because OpenCode 2 lets only terminal-UI plugins show toasts. With the plugin
// option `{"orchestrator": "slim"}` the server plugin never loads oh-my-openagent, so there are no toasts to show.
import { showToasts } from "./bridge/toasts.js";

export default {
  id: "thunderkit",
  /** @param {Parameters<typeof showToasts>[0] & { options?: Readonly<Record<string, unknown>> }} ctx */
  setup(ctx) {
    if (ctx.options?.orchestrator === "slim") return () => {};
    return showToasts(ctx);
  },
};
