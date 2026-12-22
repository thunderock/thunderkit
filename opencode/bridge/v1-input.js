// @ts-check
// The OpenCode 1.x plugin input oh-my-openagent's runtime expects, built from the OpenCode 2 plugin context.

/** OMO builds its own HTTP clients from this URL; nothing listens there, so they fail fast. */
export const SERVER_URL = "http://127.0.0.1:1";
const LISTS = new Set(["agents", "list", "messages", "skills"]);

/**
 * A 1.x SDK client stand-in: no call reaches OpenCode yet. Each method answers with empty data and is reported
 * once, so an unbridged call is never dropped silently.
 * @param {(message: string) => void} log @param {Set<string>} [seen] @param {string[]} [path] @returns {any}
 */
export function unmappedClient(log, seen = new Set(), path = []) {
  const call = async () => {
    const name = path.join(".");
    if (!seen.has(name)) {
      seen.add(name);
      log(`unmapped oh-my-openagent client call: ${name}`);
    }
    return { data: LISTS.has(path.at(-1) ?? "") ? [] : {} };
  };
  return new Proxy(call, {
    get: (_target, key) => (typeof key === "symbol" ? undefined : unmappedClient(log, seen, [...path, key])),
  });
}

/**
 * @param {{ location: { directory: string, project?: { id: string, directory: string } } }} ctx
 * @param {(message: string) => void} log
 */
export function v1Input(ctx, log) {
  const directory = ctx.location.directory;
  const worktree = ctx.location.project?.directory ?? directory;
  return {
    client: unmappedClient(log),
    project: { id: ctx.location.project?.id ?? "global", worktree, time: { created: Date.now() } },
    directory,
    worktree,
    serverUrl: new URL(SERVER_URL),
    // @ts-ignore OpenCode 2 runs plugins on Bun, whose shell is the 1.x `$`.
    $: globalThis.Bun?.$,
  };
}
