// @ts-check
// Host facts the bridge presents to oh-my-openagent's OpenCode 1.x runtime.
import { fileURLToPath } from "node:url";

/** The last OpenCode 1.x release: the plugin surface the bridge emulates, so oh-my-openagent switches on that. */
export const OPENCODE_VERSION = "1.19.6";

/** oh-my-openagent reads the version from the package.json two directories above this binary. */
export const OPENCODE_BIN_PATH = fileURLToPath(new URL("../bin/opencode-version/bin/opencode", import.meta.url));

/** @param {NodeJS.ProcessEnv} [env] */
export function presentHost(env = process.env) {
  env.OPENCODE_BIN_PATH = OPENCODE_BIN_PATH;
}

/**
 * Run oh-my-openagent's initialisation with its auto-update checker off: the checker reads
 * OPENCODE_CLI_RUN_MODE once, when it is created, and then never checks, installs or toasts.
 * Later readers (the question permission in its config hook) see the caller's value again.
 * @template T @param {() => Promise<T>} initialise @param {NodeJS.ProcessEnv} [env] @returns {Promise<T>}
 */
export async function withoutUpdateChecker(initialise, env = process.env) {
  const previous = env.OPENCODE_CLI_RUN_MODE;
  env.OPENCODE_CLI_RUN_MODE = "true";
  try {
    return await initialise();
  } finally {
    if (previous === undefined) delete env.OPENCODE_CLI_RUN_MODE;
    else env.OPENCODE_CLI_RUN_MODE = previous;
  }
}
