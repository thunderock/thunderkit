// @ts-check
// Thunderkit's OpenCode 2 terminal-UI plugin: it shows oh-my-openagent's toasts from the location it is in, which the
// server plugin publishes as RPC events because OpenCode 2 lets only terminal-UI plugins show toasts. Only the server
// plugin without the `orchestrator` option, or with "omo", loads oh-my-openagent: with "slim" it never does, and with a
// value the option does not take it refuses to load, so in both cases there are no toasts to show and none is listened
// for.
import { showToasts } from "./bridge/toasts.js";

export default {
  id: "thunderkit",
  /** @param {Parameters<typeof showToasts>[0] & { options?: Readonly<Record<string, unknown>> }} ctx */
  setup(ctx) {
    const orchestrator = ctx.options?.orchestrator;
    if (orchestrator !== undefined && orchestrator !== "omo") return () => {};
    return showToasts(ctx);
  },
};
