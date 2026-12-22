// @ts-check
// Thunderkit's OpenCode 2 server plugin: runs oh-my-openagent's OpenCode 1.x runtime behind a bridge.
import { loadOmo } from "./bridge/load-omo.js";
import { v1Input } from "./bridge/v1-input.js";

/** @param {string} message */
const log = (message) => console.error(`[thunderkit] ${message}`);

export default {
  id: "thunderkit",
  /** @param {{ location: { directory: string, project?: { id: string, directory: string } } }} ctx */
  async setup(ctx) {
    const omo = await loadOmo(v1Input(ctx, log), log);
    return () => omo.dispose();
  },
};
