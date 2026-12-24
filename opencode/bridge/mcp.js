// @ts-check
// oh-my-openagent's MCP servers in OpenCode 2. Its OpenCode 1.x `config` hook writes MCP server entries into the host
// configuration: its own servers and those it loads from `.mcp.json` files and plugins, without the servers its
// disabled list names. The bridge turns each entry into an OpenCode 2 server configuration and adds it through the MCP
// editor outside Code Mode, so the model calls the servers' tools directly, as it did on OpenCode 1.x. Both hosts name
// an MCP tool `<server>_<tool>`, so oh-my-openagent's permission rules for them (`agents.js`) apply unchanged. A
// server OpenCode's own configuration defines under the same name keeps that definition, as the host's entry took
// precedence over oh-my-openagent's on OpenCode 1.x.

/** @typedef {Record<string, any>} Entry an MCP server entry of the 1.x configuration */
/** @typedef {Record<string, any>} Server an OpenCode 2 MCP server configuration */
/** @typedef {{ get(name: string): Server | undefined, set(name: string, config: Server): void }} MCPEditor */

/** OpenCode 1.x OAuth settings and their OpenCode 2 names. */
const OAUTH = { clientId: "client_id", clientSecret: "client_secret", scope: "scope", callbackPort: "callback_port", redirectUri: "redirect_uri" };

/** Entry fields of each server type that carry over; `enabled` and `timeout` change shape. */
const FIELDS = {
  local: ["type", "command", "cwd", "environment", "enabled", "timeout"],
  remote: ["type", "url", "headers", "oauth", "enabled", "timeout"],
};

/**
 * One 1.x MCP server entry as an OpenCode 2 server configuration, outside Code Mode: `enabled: false` becomes
 * `disabled: true`, the OAuth settings take OpenCode 2's names, and the one 1.x timeout (milliseconds, for starting the
 * server, listing its tools and each call) becomes each of OpenCode 2's three. Fields with no OpenCode 2 destination are
 * returned; an entry of an unknown type has no OpenCode 2 form.
 * @param {Entry} entry
 * @returns {{ server: Server | undefined, unmapped: string[] }}
 */
export function v2Server(entry) {
  const type = entry.type;
  if (type !== "local" && type !== "remote") return { server: undefined, unmapped: [] };
  const unmapped = Object.keys(entry).filter((field) => !FIELDS[type].includes(field));
  /** @type {Server} */
  const server = { type };
  if (type === "local") {
    server.command = entry.command;
    if (entry.cwd !== undefined) server.cwd = entry.cwd;
    if (entry.environment !== undefined) server.environment = entry.environment;
  } else {
    server.url = entry.url;
    if (entry.headers !== undefined) server.headers = entry.headers;
    if (entry.oauth === false) server.oauth = false;
    else if (entry.oauth !== undefined) {
      /** @type {Record<string, unknown>} */
      const oauth = {};
      for (const [field, value] of Object.entries(entry.oauth)) {
        if (Object.hasOwn(OAUTH, field)) oauth[OAUTH[/** @type {keyof typeof OAUTH} */ (field)]] = value;
        else unmapped.push(`oauth.${field}`);
      }
      server.oauth = oauth;
    }
  }
  if (entry.enabled === false) server.disabled = true;
  if (entry.timeout !== undefined) server.timeout = { startup: entry.timeout, catalog: entry.timeout, execution: entry.timeout };
  server.codemode = false;
  return { server, unmapped };
}

/**
 * Register oh-my-openagent's MCP servers with OpenCode and report what has no destination. OpenCode runs the edit
 * whenever it rebuilds its server list from its configuration, possibly after setup returns, so the edit itself
 * reports the servers it added (once) and each configuration entry it kept (once).
 * @param {{ mcp: { transform: (edit: (editor: MCPEditor) => void) => Promise<unknown> } }} ctx
 * @param {Record<string, Entry> | undefined} servers the `mcp` map after oh-my-openagent's `config` hook
 * @param {(message: string) => void} log
 */
export async function registerMcpServers(ctx, servers, log) {
  /** @type {[string, Server][]} */
  const converted = [];
  /** @type {Map<string, number>} */
  const unmapped = new Map();
  for (const [name, entry] of Object.entries(servers ?? {})) {
    const { server, unmapped: fields } = v2Server(entry);
    for (const field of fields) unmapped.set(field, (unmapped.get(field) ?? 0) + 1);
    if (server === undefined) log(`oh-my-openagent's MCP server ${name} has no OpenCode 2 form (type ${entry.type ?? "missing"}); not registered`);
    else converted.push([name, server]);
  }
  if (unmapped.size > 0) log(`oh-my-openagent MCP server fields with no OpenCode 2 destination: ${[...unmapped].map(([field, count]) => `${field} (${count} servers)`).join(", ")}`);
  /** @type {Set<string>} */
  const kept = new Set();
  let reported = false;
  await ctx.mcp.transform((editor) => {
    /** @type {string[]} */
    const added = [];
    for (const [name, server] of converted) {
      if (editor.get(name) === undefined) {
        editor.set(name, server);
        added.push(name);
      } else if (!kept.has(name)) {
        kept.add(name);
        log(`kept the OpenCode configuration's MCP server ${name}; oh-my-openagent's ${name} is not registered`);
      }
    }
    if (reported) return;
    reported = true;
    log(`registered ${added.length} oh-my-openagent MCP servers outside Code Mode${added.length > 0 ? `: ${added.join(", ")}` : ""}`);
  });
}
