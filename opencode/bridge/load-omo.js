// @ts-check
// Load oh-my-openagent's OpenCode 1.x runtime and report what it returned; nothing is registered with OpenCode yet.
import { createRequire } from "node:module";
import { presentHost, withoutUpdateChecker } from "./host-facts.js";

const require = createRequire(import.meta.url);

/**
 * @param {Record<string, unknown>} input the 1.x plugin input (`v1-input.js`)
 * @param {(message: string) => void} log
 */
export async function loadOmo(input, log) {
  presentHost();
  const { version } = require("oh-my-openagent/package.json");
  const omo = await import("oh-my-openagent");
  if (typeof omo.omoPlugin !== "function") throw new Error(`oh-my-openagent ${version} exports no omoPlugin runtime`);
  const hooks = (await withoutUpdateChecker(() => omo.omoPlugin(input))) ?? {};
  const kinds = Object.keys(hooks);
  const tools = Object.keys(hooks.tool ?? {});
  log(`oh-my-openagent ${version} loaded: ${kinds.length} hook kinds [${kinds.join(", ")}]; ${tools.length} tools; registered with OpenCode: none`);
  return {
    version,
    hooks,
    kinds,
    /** OMO's `dispose` stops its background work; OpenCode 2 calls it through the cleanup `setup` returns. */
    dispose: async () => {
      if (typeof hooks.dispose === "function") await hooks.dispose();
    },
  };
}
