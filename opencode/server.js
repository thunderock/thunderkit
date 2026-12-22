// @ts-check
// Thunderkit's OpenCode 2 server plugin: registers Thunderkit's skills and runs oh-my-openagent's OpenCode 1.x
// runtime behind a bridge.
import { loadOmo } from "./bridge/load-omo.js";
import { v1Input } from "./bridge/v1-input.js";
import { registerSkills } from "./skills.js";

/** @param {string} message */
const log = (message) => console.error(`[thunderkit] ${message}`);

export default {
  id: "thunderkit",
  /** @param {Parameters<typeof v1Input>[0] & Parameters<typeof registerSkills>[0]} ctx */
  async setup(ctx) {
    await registerSkills(ctx, log);
    const omo = await loadOmo(v1Input(ctx, log), log);
    return () => omo.dispose();
  },
};
