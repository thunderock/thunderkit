// @ts-check
// The OpenCode 1.x plugin input oh-my-openagent's runtime expects, built from the OpenCode 2 plugin context.
import { createServer } from "node:http";

/** Where oh-my-openagent's own HTTP clients go when no loopback responder can listen: nothing listens there. */
export const SERVER_URL = "http://127.0.0.1:1";
const LISTS = new Set(["agents", "list", "messages", "skills"]);
const NOT_FOUND = JSON.stringify({ name: "NotFoundError" });

/**
 * A loopback responder for oh-my-openagent's own HTTP clients, which it builds from `serverUrl`: every request gets 404
 * with `{"name":"NotFoundError"}`, which oh-my-openagent reads as "nothing here" and then asks its in-process client
 * (the bridge) instead; nothing it sends reaches OpenCode. Request bodies are left unread, each distinct method and path
 * is logged once, and `close` stops it. When it cannot listen, the clients get `SERVER_URL`, where nothing listens.
 * @param {(message: string) => void} log
 * @param {{ host?: string, port?: number }} [options] where to listen (default: an ephemeral loopback port)
 * @returns {Promise<{ url: URL, close: () => Promise<void> }>}
 */
export async function startResponder(log, { host = "127.0.0.1", port = 0 } = {}) {
  /** @type {Set<string>} */
  const seen = new Set();
  const server = createServer((request, response) => {
    const route = `${request.method} ${new URL(request.url ?? "/", "http://responder").pathname}`;
    if (!seen.has(route)) {
      seen.add(route);
      log(`oh-my-openagent's own HTTP client called ${route}: answered 404, so it uses the bridge`);
    }
    response.writeHead(404, { "content-type": "application/json", "content-length": Buffer.byteLength(NOT_FOUND) });
    response.end(NOT_FOUND);
  });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => resolve(undefined));
    });
  } catch (error) {
    log(`no loopback responder for oh-my-openagent's own HTTP clients (${error instanceof Error ? error.message : String(error)}); they get ${SERVER_URL}, where nothing listens`);
    return { url: new URL(SERVER_URL), close: async () => {} };
  }
  const address = /** @type {import("node:net").AddressInfo} */ (server.address());
  const url = new URL(`http://${host}:${address.port}`);
  log(`oh-my-openagent's own HTTP clients get ${url.origin}, a loopback responder that answers 404 to every route`);
  return {
    url,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve(undefined));
    }),
  };
}

/**
 * A 1.x SDK client stand-in for the calls the bridge does not serve: each method answers with empty data and is
 * reported once, so an unbridged call is never dropped silently.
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

/** @param {unknown} response a client response, or its data */
const dataOf = (response) => /** @type {any} */ (response !== null && typeof response === "object" && "data" in response ? /** @type {any} */ (response).data : response);

/**
 * An OpenCode 2 session as OpenCode 1.x listed it.
 * @param {any} session
 */
export function v1Session(session) {
  return {
    id: session.id,
    ...(typeof session.slug === "string" ? { slug: session.slug } : {}),
    projectID: session.projectID,
    directory: session.location?.directory ?? session.directory,
    ...(typeof session.parentID === "string" ? { parentID: session.parentID } : {}),
    title: session.title ?? "",
    version: session.version,
    time: { created: session.time?.created ?? 0, updated: session.time?.updated ?? session.time?.created ?? 0 },
  };
}

/**
 * An OpenCode 2 model as OpenCode 1.x's provider list named it: variants keyed by id.
 * @param {any} model
 */
const v1Model = (model) => ({ ...model, variants: Object.fromEntries((model.variants ?? []).map((/** @type {any} */ variant) => [variant.id, variant])) });

/**
 * One page of a session's messages, as OpenCode 1.x's message list answered: the newest `limit` messages before the
 * `before` message, oldest first, and the cursor of the next older page in the `x-next-cursor` header.
 * @param {readonly { info: { id: string } }[]} messages @param {{ limit?: number, before?: string }} [query]
 */
export function messagePage(messages, query = {}) {
  const end = query.before === undefined ? messages.length : Math.max(0, messages.findIndex((message) => message.info.id === query.before));
  const start = typeof query.limit === "number" && query.limit > 0 ? Math.max(0, end - query.limit) : 0;
  const page = messages.slice(start, end);
  const headers = new Headers(start > 0 && page.length > 0 ? { "x-next-cursor": page[0].info.id } : {});
  return { data: page, response: new Response(null, { headers }) };
}

/**
 * An agent name as oh-my-openagent compares agent names: without invisible characters or a list sort prefix, in lower
 * case.
 * @param {string} name
 */
const agentKey = (name) => name.replace(/\p{Cf}/gu, "").trim().replace(/^\d+\|/, "").trim().toLowerCase();

/**
 * The 1.x SDK client oh-my-openagent calls, answered in-process: session reads from the transcript built from
 * OpenCode's events, agents, models and providers from OpenCode 2's domains, never from files OpenCode 1.x kept
 * (`auth.json`, its storage). With a todo store, `session.todo` reads each session's todo list from it. Prompts
 * oh-my-openagent sends (`promptAsync`) reach the session when they ask for nothing OpenCode 2 cannot give a prompt;
 * any other is not sent, and each reason is logged once. Calls it does not serve go to `unmappedClient`.
 * @param {any} ctx the OpenCode 2 plugin context
 * @param {import("./transcript.js").Transcript} transcript
 * @param {(message: string) => void} log
 * @param {{ todos?: import("./todos.js").TodoStore }} [options]
 */
export function v1Client(ctx, transcript, log, { todos } = {}) {
  /** @type {Map<string, string>} the last transcript served per session, so each one is logged once */
  const served = new Map();
  /** @param {string} sessionID @param {readonly { info: Record<string, any> }[]} messages */
  const report = (sessionID, messages) => {
    const summary = messages.map((message) => `${message.info.role} ${message.info.id}`).join(", ");
    if (served.get(sessionID) === summary) return;
    served.set(sessionID, summary);
    log(`session ${sessionID}: ${messages.length} messages served from the event-built transcript (${summary})`);
  };
  /** @type {Set<string>} */
  const reads = new Set();
  /** @param {string} name */
  const domainRead = (name) => {
    if (reads.has(name)) return;
    reads.add(name);
    log(`oh-my-openagent's ${name} served from OpenCode's agent, model and provider domains`);
  };
  /** @param {string} sessionID */
  const notFound = (sessionID) => ({ data: undefined, error: { name: "NotFoundError", data: { message: `Session not found: ${sessionID}` } } });
  /** @param {string} sessionID */
  const sessionInfo = async (sessionID) => {
    const known = transcript.session(sessionID);
    if (known !== undefined) return known;
    try {
      const session = dataOf(await ctx.session.get({ sessionID }));
      return session?.id === undefined ? undefined : v1Session(session);
    } catch {
      return undefined;
    }
  };
  const providers = async () => {
    const models = /** @type {any[]} */ (dataOf(await ctx.model.list()) ?? []);
    const listed = /** @type {any[]} */ (dataOf(await ctx.provider.list()) ?? []);
    const fallback = dataOf(await ctx.model.default());
    const all = listed.map((provider) => ({ ...provider, models: Object.fromEntries(models.filter((model) => model.providerID === provider.id).map((model) => [model.id, v1Model(model)])) }));
    return { all, default: fallback === undefined ? {} : { [fallback.providerID]: fallback.id }, connected: [...new Set(models.map((model) => model.providerID))] };
  };
  /** @type {Set<string>} */
  const notes = new Set();
  /** @param {string} note */
  const noteOnce = (note) => {
    if (notes.has(note)) return;
    notes.add(note);
    log(note);
  };
  /**
   * What OpenCode 2 runs a session's next prompt with: the session's agent (else the default agent), the model it last
   * ran (else the one selected for it) and the variant selected for it. Undefined for a session OpenCode does not know.
   * @param {string} sessionID
   */
  const selection = async (sessionID) => {
    let session;
    try {
      session = dataOf(await ctx.session.get({ sessionID }));
    } catch {
      return undefined;
    }
    if (session?.id === undefined) return undefined;
    const agent = typeof session.agent === "string" ? session.agent : /** @type {any[]} */ (dataOf(await ctx.agent.list()) ?? [])[0]?.id;
    const last = transcript.messages(sessionID).findLast((message) => message.info.role === "assistant");
    const model = last !== undefined ? { providerID: last.info.providerID, modelID: last.info.modelID } : session.model === undefined ? undefined : { providerID: session.model.providerID, modelID: session.model.id };
    return { agent: typeof agent === "string" ? agent : undefined, model, variant: session.model?.variant };
  };
  /**
   * oh-my-openagent's prompt to a session, as OpenCode 1.x's `promptAsync` took it: text parts, sent as one prompt (as
   * a synthetic message when every part is synthetic, which OpenCode 1.x kept from the transcript too). A prompt that
   * asks for something an OpenCode 2 prompt cannot carry (no reply, other parts, a system prompt or tool switches)
   * or another agent, model or variant than the session runs is not sent: the reason is logged once and the answer is
   * the empty one calls the bridge does not serve get.
   * @param {any} input
   */
  const promptAsync = async (input) => {
    const sessionID = input?.path?.id;
    const body = input?.body ?? {};
    /** @param {string} reason */
    const notSent = (reason) => {
      noteOnce(`oh-my-openagent's promptAsync not sent: ${reason}`);
      return { data: {} };
    };
    if (body.noReply === true) return notSent("it asks for no reply, and an OpenCode 2 prompt always starts a turn");
    const parts = /** @type {any[]} */ (Array.isArray(body.parts) ? body.parts : []);
    if (parts.length === 0 || parts.some((part) => part?.type !== "text" || typeof part.text !== "string")) return notSent("it carries parts other than text");
    for (const key of ["system", "tools"]) if (body[key] !== undefined) return notSent(`it sets ${key}, which an OpenCode 2 prompt does not carry`);
    const own = await selection(sessionID);
    if (own === undefined) return notFound(sessionID);
    if (typeof body.agent === "string" && (own.agent === undefined || agentKey(body.agent) !== agentKey(own.agent))) return notSent(`it asks for agent ${body.agent}, not the one the session runs`);
    if (body.model !== undefined && (own.model === undefined || own.model.providerID !== body.model.providerID || own.model.modelID !== body.model.modelID)) return notSent(`it asks for model ${body.model.providerID}/${body.model.modelID}, not the one the session runs`);
    if (body.variant !== undefined && body.variant !== own.variant) return notSent(`it asks for variant ${body.variant}, not the one the session runs`);
    const text = parts.map((part) => part.text).join("\n\n");
    const synthetic = parts.every((part) => part.synthetic === true);
    try {
      if (synthetic) await ctx.session.synthetic({ sessionID, text, resume: true });
      else await ctx.session.prompt({ sessionID, text });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`oh-my-openagent's promptAsync to session ${sessionID} failed: ${message}`);
      return { data: undefined, error: { name: "UnknownError", data: { message } } };
    }
    noteOnce(`oh-my-openagent's promptAsync reaches OpenCode as ${synthetic ? "a synthetic message" : "a prompt"}`);
    return { data: {} };
  };

  const methods = {
    session: {
      ...(todos === undefined
        ? {}
        : {
            todo: async (/** @type {any} */ input) => {
              noteOnce("oh-my-openagent's session.todo served from the todo lists the bridge keeps");
              return { data: await todos.get(input?.path?.id) };
            },
          }),
      promptAsync,
      list: async () => {
        const listed = /** @type {any[]} */ (dataOf(await ctx.session.list()) ?? []).map(v1Session);
        const known = transcript.sessions();
        const ids = new Set(known.map((session) => session.id));
        return { data: [...known, ...listed.filter((session) => !ids.has(session.id))] };
      },
      get: async (/** @type {any} */ input) => {
        const info = await sessionInfo(input?.path?.id);
        return info === undefined ? notFound(input?.path?.id) : { data: info };
      },
      messages: async (/** @type {any} */ input) => {
        const sessionID = input?.path?.id;
        const page = messagePage(transcript.messages(sessionID), input?.query);
        report(sessionID, page.data);
        return page;
      },
      message: async (/** @type {any} */ input) => {
        const found = transcript.message(input?.path?.id, input?.path?.messageID);
        return found === undefined ? { data: undefined, error: { name: "NotFoundError", data: { message: `Message not found: ${input?.path?.messageID}` } } } : { data: found };
      },
      status: async () => ({ data: transcript.statuses() }),
      update: async (/** @type {any} */ input) => {
        const sessionID = input?.path?.id;
        const title = input?.body?.title;
        if (typeof title === "string") await ctx.session.update({ sessionID, title });
        const info = await sessionInfo(sessionID);
        return info === undefined ? notFound(sessionID) : { data: typeof title === "string" ? { ...info, title } : info };
      },
    },
    app: {
      agents: async () => {
        domainRead("app.agents");
        const agents = /** @type {any[]} */ (dataOf(await ctx.agent.list()) ?? []);
        return {
          data: agents.map((agent) => ({
            name: agent.id,
            ...(typeof agent.description === "string" ? { description: agent.description } : {}),
            mode: agent.mode,
            ...(agent.hidden === true ? { hidden: true } : {}),
            ...(agent.model === undefined ? {} : { model: { providerID: agent.model.providerID, modelID: agent.model.id } }),
            ...(agent.model?.variant === undefined ? {} : { variant: agent.model.variant }),
          })),
        };
      },
    },
    config: {
      get: async () => {
        domainRead("config.get");
        const fallback = dataOf(await ctx.model.default());
        return { data: fallback === undefined ? {} : { model: `${fallback.providerID}/${fallback.id}` } };
      },
    },
    provider: {
      list: async () => {
        domainRead("provider.list");
        return { data: await providers() };
      },
    },
    model: {
      list: async () => {
        domainRead("model.list");
        const models = /** @type {any[]} */ (dataOf(await ctx.model.list()) ?? []);
        return { data: models.map((model) => ({ ...model, provider: model.providerID })) };
      },
    },
  };
  const fallback = unmappedClient(log);
  return new Proxy(/** @type {Record<string, any>} */ (methods), {
    get: (target, namespace) => {
      if (typeof namespace === "symbol") return undefined;
      const domain = target[namespace];
      if (domain === undefined) return fallback[namespace];
      return new Proxy(domain, { get: (inner, name) => (typeof name === "symbol" ? undefined : inner[name] ?? fallback[namespace][name]) });
    },
  });
}

/** @typedef {{ id: string, name: string, description?: string, path: string, content: string }} SkillInfo */

/**
 * OpenCode's skills as oh-my-openagent reads the host's skills (under OpenCode 1.x its `app.skills` call): its
 * runtime takes them from the input's `skills` before it builds a client of its own. Each skill goes by its
 * OpenCode 2 id; the list is read when oh-my-openagent asks, so it holds what OpenCode lists at that time.
 * @param {{ skill: { list: () => Promise<{ data: readonly SkillInfo[] }> } }} ctx
 */
export function hostSkills(ctx) {
  const all = async () => (await ctx.skill.list()).data.map((skill) => ({ name: skill.id, description: skill.description ?? "", location: skill.path, content: skill.content }));
  return {
    all,
    /** @param {string} name */
    get: async (name) => (await all()).find((skill) => skill.name === name),
    dirs: () => [],
  };
}

/**
 * @param {{ location: { directory: string, project?: { id: string, directory: string } }, skill: { list: () => Promise<{ data: readonly SkillInfo[] }> } }} ctx
 * @param {(message: string) => void} log
 * @param {{ transcript?: import("./transcript.js").Transcript, serverUrl?: URL, todos?: import("./todos.js").TodoStore }} [options] with a
 *   transcript, the client serves session reads from it and agent, model and provider reads from OpenCode's domains,
 *   and with a todo store too, `session.todo` from it; `serverUrl` is where oh-my-openagent's own HTTP clients go
 *   (`startResponder`), by default `SERVER_URL`
 */
export function v1Input(ctx, log, { transcript, serverUrl = new URL(SERVER_URL), todos } = {}) {
  const directory = ctx.location.directory;
  const worktree = ctx.location.project?.directory ?? directory;
  return {
    client: transcript === undefined ? unmappedClient(log) : v1Client(ctx, transcript, log, { todos }),
    project: { id: ctx.location.project?.id ?? "global", worktree, time: { created: Date.now() } },
    directory,
    worktree,
    skills: hostSkills(ctx),
    serverUrl,
    // @ts-ignore OpenCode 2 runs plugins on Bun, whose shell is the 1.x `$`.
    $: globalThis.Bun?.$,
  };
}
