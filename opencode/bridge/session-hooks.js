// @ts-check
// Session hooks of the bridge: the request settings of oh-my-openagent's agents (temperature, output limit,
// reasoning) apply to every model request of a session that runs one of them.

/**
 * @param {{ session: { hook: (name: "context", callback: (context: { agent: string, options: Record<string, unknown> }) => void) => Promise<unknown> } }} ctx
 * @param {Map<string, Record<string, unknown>>} settings request settings per agent id (`agents.js`)
 */
export async function registerSessionHooks(ctx, settings) {
  await ctx.session.hook("context", (context) => {
    const agent = settings.get(context.agent);
    if (agent !== undefined) Object.assign(context.options, structuredClone(agent));
  });
}
