// @ts-check
// Thunderkit's OpenCode 2 terminal-UI plugin: it shows oh-my-openagent's toasts from the location it is in, which the
// server plugin publishes as RPC events because OpenCode 2 lets only terminal-UI plugins show toasts.
import { showToasts } from "./bridge/toasts.js";

export default {
  id: "thunderkit",
  /** @param {Parameters<typeof showToasts>[0]} ctx */
  setup(ctx) {
    return showToasts(ctx);
  },
};
