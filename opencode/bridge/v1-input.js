// @ts-check
// The OpenCode 1.x plugin input oh-my-openagent's runtime expects, built from the OpenCode 2 plugin context.
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";
import { createSessionControl, v1Session, withPermission } from "./subagents.js";
import { v1Variant } from "./names.js";

/** Where oh-my-openagent's own HTTP clients go when no loopback responder can listen: nothing listens there. */
export const SERVER_URL = "http://127.0.0.1:1";
const LISTS = new Set(["agents", "list", "messages", "skills"]);
/**
 * Namespaces OpenCode 1.19.6's plugin client did not have. oh-my-openagent checks for them before it calls them, so the
 * client answers `undefined`, as 1.19.6's did, and oh-my-openagent takes the path it took there; they are never reported
 * as unmapped calls.
 */
export const ABSENT_ON_V1 = new Set(["model"]);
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

/** @param {unknown} value @returns {value is Record<string, any>} */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** The fields OpenCode 1.x's provider list gave each provider, and nothing else. */
export const V1_PROVIDER_FIELDS = ["id", "name", "source", "env", "options", "models"];

/** The fields OpenCode 1.x's provider list gave each model (`family` only when the model has one), and nothing else. */
export const V1_MODEL_FIELDS = ["id", "providerID", "api", "name", "family", "capabilities", "cost", "limit", "status", "options", "headers", "release_date", "variants"];

/** @param {unknown} list @param {string} kind */
const takes = (list, kind) => Array.isArray(list) && list.some((entry) => typeof entry === "string" && entry.startsWith(kind));

/** @param {unknown} list OpenCode 2's media types, as OpenCode 1.x's flags */
const media = (list) => ({ text: takes(list, "text"), audio: takes(list, "audio"), image: takes(list, "image"), video: takes(list, "video"), pdf: takes(list, "pdf") });

/**
 * An OpenCode 2 model as OpenCode 1.x's provider list gave it: its API model and package, capabilities as flags, the
 * first price, its limits (0 where none is known, as 1.x reported), the settings of its own beyond its provider's (the
 * provider's settings, credentials among them, sit on the provider, as under 1.x), its release day and its variants
 * keyed by id with their settings.
 * @param {any} model @param {any} [provider]
 */
export function v1Model(model, provider) {
  const settings = isRecord(model.settings) ? model.settings : {};
  const shared = isRecord(provider?.settings) ? provider.settings : {};
  const capabilities = isRecord(model.capabilities) ? model.capabilities : {};
  const reasoningField = model.compatibility?.reasoningField;
  const cost = Array.isArray(model.cost) ? model.cost[0] : undefined;
  const released = model.time?.released;
  const variants = Array.isArray(model.variants) ? model.variants : [];
  return {
    id: model.id,
    providerID: model.providerID,
    api: { id: model.modelID ?? model.id, url: typeof settings.baseURL === "string" ? settings.baseURL : "", npm: typeof model.package === "string" ? model.package : "" },
    name: model.name ?? model.id,
    ...(typeof model.family === "string" ? { family: model.family } : {}),
    capabilities: {
      temperature: capabilities.temperature === true,
      reasoning: typeof reasoningField === "string" || variants.some((variant) => variant?.settings?.reasoningEffort !== undefined),
      attachment: takes(capabilities.input, "image") || takes(capabilities.input, "pdf"),
      toolcall: capabilities.tools !== false,
      input: media(capabilities.input),
      output: media(capabilities.output),
      interleaved: typeof reasoningField === "string" ? { field: reasoningField } : false,
    },
    cost: { input: cost?.input ?? 0, output: cost?.output ?? 0, cache: { read: cost?.cache?.read ?? 0, write: cost?.cache?.write ?? 0 } },
    limit: { context: model.limit?.context ?? 0, output: model.limit?.output ?? 0 },
    status: model.status ?? "active",
    options: Object.fromEntries(Object.entries(settings).filter(([key, value]) => JSON.stringify(shared[key]) !== JSON.stringify(value))),
    headers: isRecord(model.headers) ? { ...model.headers } : {},
    release_date: typeof released === "number" && released > 0 ? new Date(released).toISOString().slice(0, 10) : "",
    variants: Object.fromEntries(variants.map((/** @type {any} */ variant) => [variant.id, isRecord(variant.settings) ? { ...variant.settings } : {}])),
  };
}

/**
 * An OpenCode 2 provider as OpenCode 1.x's provider list gave it. Its settings are 1.x's provider options (the API key
 * among them, where 1.x kept it), with its headers there too. OpenCode 2 names no source and no environment variables
 * for a provider: every one comes from OpenCode's own provider setup (1.x's `custom`), with no variable named.
 * @param {any} provider @param {readonly any[]} models the provider's models
 */
export function v1Provider(provider, models) {
  const settings = isRecord(provider.settings) ? provider.settings : {};
  return {
    id: provider.id,
    name: provider.name ?? provider.id,
    source: "custom",
    env: [],
    options: { ...settings, ...(isRecord(provider.headers) ? { headers: { ...provider.headers } } : {}) },
    models: Object.fromEntries(models.map((model) => [model.id, v1Model(model, provider)])),
  };
}

/**
 * OpenCode's providers as OpenCode 1.x's provider list answered them: every provider with its models, in 1.x's fields
 * (`v1Provider`, `v1Model`), the default model, and the connected providers (those with models). oh-my-openagent's
 * `provider.list` and its provider cache (`provider-cache.js`) both come from this answer.
 * @param {any} ctx the OpenCode 2 plugin context
 */
export async function v1Providers(ctx) {
  const models = /** @type {any[]} */ (dataOf(await ctx.model.list()) ?? []);
  const listed = /** @type {any[]} */ (dataOf(await ctx.provider.list()) ?? []);
  const fallback = dataOf(await ctx.model.default());
  const all = listed.map((provider) => v1Provider(provider, models.filter((model) => model.providerID === provider.id)));
  return { all, default: fallback === undefined ? {} : { [fallback.providerID]: fallback.id }, connected: [...new Set(models.map((model) => model.providerID))] };
}

/**
 * The host configuration oh-my-openagent's `config` hook reads, as OpenCode 1.x handed it the user's configuration:
 * `model`, the default model the configuration names, as its system default and its primary agents' selected model,
 * and `provider`, each connected provider with its models' names and limits, from which it takes each model's context
 * limit (its preemptive compaction counts against it), and with its headers, where it looks for Anthropic's beta.
 * @param {string | undefined} model "provider/model"
 * @param {Awaited<ReturnType<typeof v1Providers>>} list
 */
export function hostConfig(model, list) {
  /** @type {Record<string, any>} */
  const provider = {};
  for (const entry of list.all) {
    if (!list.connected.includes(entry.id)) continue;
    const models = Object.fromEntries(Object.entries(entry.models).map(([id, row]) => [id, { name: row.name, limit: { ...row.limit } }]));
    provider[entry.id] = { name: entry.name, ...(isRecord(entry.options.headers) ? { options: { headers: entry.options.headers } } : {}), models };
  }
  return { ...(model === undefined ? {} : { model }), provider };
}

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
 * The 1.x SDK client oh-my-openagent calls, answered in-process: session reads from the transcript built from
 * OpenCode's events, agents, models and providers from OpenCode 2's domains, never from files OpenCode 1.x kept
 * (`auth.json`, its storage). With a todo store, `session.todo` reads each session's todo list from it. Sessions
 * oh-my-openagent creates, prompts (`promptAsync`, and `prompt`, which answers once the run ended) and stops go through
 * the session control (`subagents.js`). With toasts (`toasts.js`), `tui.showToast` publishes each toast for OpenCode's
 * terminal UI. With compactions (`compaction.js`), `session.summarize` compacts the session. Calls it does not serve go
 * to `unmappedClient`.
 * @param {any} ctx the OpenCode 2 plugin context
 * @param {import("./transcript.js").Transcript} transcript
 * @param {(message: string) => void} log
 * @param {{ todos?: import("./todos.js").TodoStore, sessions?: import("./subagents.js").SessionControl, toasts?: import("./toasts.js").Toasts, compaction?: import("./compaction.js").Compaction, quiet?: { active: boolean } }} [options]
 */
export function v1Client(ctx, transcript, log, { todos, sessions = createSessionControl(ctx, transcript, log), toasts, compaction, quiet } = {}) {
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
  /**
   * A session's 1.x info: the transcript's, else OpenCode's, with the permission rules OpenCode holds for the session
   * now, as OpenCode 1.x read them from its storage (the events that carry new rules can trail OpenCode's answer).
   * @param {string} sessionID
   */
  const sessionInfo = async (sessionID) => {
    const known = transcript.session(sessionID);
    let session;
    try {
      session = dataOf(await ctx.session.get({ sessionID }));
    } catch {
      session = undefined;
    }
    if (session?.id === undefined) return known;
    return known === undefined ? v1Session(session) : withPermission(known, session.permissions);
  };
  /** @type {Set<string>} */
  const notes = new Set();
  /** @param {string} note */
  const noteOnce = (note) => {
    if (notes.has(note)) return;
    notes.add(note);
    log(note);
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
      ...(compaction === undefined ? {} : { summarize: compaction.summarize }),
      create: sessions.create,
      promptAsync: sessions.promptAsync,
      prompt: sessions.prompt,
      abort: sessions.abort,
      list: async () => {
        const opencode = /** @type {any[]} */ (dataOf(await ctx.session.list()) ?? []);
        const rules = new Map(opencode.map((session) => [session.id, session.permissions]));
        const known = transcript.sessions().map((info) => (rules.has(info.id) ? withPermission(info, rules.get(info.id)) : info));
        const ids = new Set(known.map((session) => session.id));
        return { data: [...known, ...opencode.map(v1Session).filter((session) => !ids.has(session.id))] };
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
            ...(v1Variant(agent.model?.variant) === undefined ? {} : { variant: v1Variant(agent.model?.variant) }),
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
        return { data: await v1Providers(ctx) };
      },
    },
    ...(toasts === undefined ? {} : {
      tui: {
        // While oh-my-openagent's `config` hook runs again (`followHostConfig`), the notices it sends repeat the ones its
        // first run showed about the same configuration and skill folders: logged, not shown again.
        showToast: async (/** @type {any} */ input) => {
          if (quiet?.active !== true) return toasts.showToast(input);
          log(`oh-my-openagent toast repeated while its configuration hook ran again, not shown: ${JSON.stringify(input?.body ?? {})}`);
          return { data: true };
        },
      },
    }),
  };
  const fallback = unmappedClient(log);
  return new Proxy(/** @type {Record<string, any>} */ (methods), {
    get: (target, namespace) => {
      if (typeof namespace === "symbol" || ABSENT_ON_V1.has(namespace)) return undefined;
      const domain = target[namespace];
      if (domain === undefined) return fallback[namespace];
      return new Proxy(domain, { get: (inner, name) => (typeof name === "symbol" ? undefined : inner[name] ?? fallback[namespace][name]) });
    },
  });
}

/** @typedef {{ id: string, name: string, description?: string, path: string, content: string }} SkillInfo */

/** OpenCode 2 gives a skill with no file on disk (its own built-in skills, skills a plugin adds with their contents) a path under this scheme. */
const VIRTUAL_SKILL = "skill://";

/** @param {{ id: string, path: string }} skill */
const skillKey = (skill) => `${skill.id}\0${skill.path}`;

/** The longest a read oh-my-openagent made while it loaded waits for the first prompt, in ms. */
export const LISTING_WAIT_MS = 10_000;

/**
 * @typedef {{ add: (skill: SkillInfo, files?: Record<string, Uint8Array>) => void }} SkillAdder
 * @typedef {{ transform: (edit: (editor: SkillAdder) => void) => Promise<unknown> }} SkillRegistration
 * @typedef {{
 *   load: <T>(run: () => T) => T,
 *   registering: (skill: SkillRegistration) => SkillRegistration,
 *   read: (read: () => Promise<readonly SkillInfo[]>) => Promise<readonly SkillInfo[]>,
 *   listed: () => Promise<void>,
 * }} SkillListing
 */

/**
 * When OpenCode lists the skills of its own sources, for the reads oh-my-openagent makes of the host's skills while it
 * loads. During a plugin's setup OpenCode 2 lists only its own skills and those plugins registered before; the skills
 * of its sources (a project's `.agents/skills` and `.claude/skills`, the user's) it lists once setup has returned,
 * together with those plugins registered during setup. OpenCode 1.19.6 listed them when oh-my-openagent loaded, and
 * oh-my-openagent's `skill` tool builds the description it starts with from that read, leaving out what the host lists
 * itself. So a read oh-my-openagent starts while it loads (`load`) waits until OpenCode lists its sources' skills:
 * until the first prompt (`listed`), at most `waitMs`. It is answered with OpenCode's skills less those the bridge
 * registered with OpenCode after oh-my-openagent loaded (`registering`): oh-my-openagent's own, which no host listed
 * when it read. Every other read is answered at once, the bridge's own runs of oh-my-openagent's tools among them.
 * @param {{ waitMs?: number }} [options]
 * @returns {SkillListing}
 */
export function createSkillListing({ waitMs = LISTING_WAIT_MS } = {}) {
  const loading = new AsyncLocalStorage();
  /** @type {Set<string>} */
  const registered = new Set();
  /** @type {() => void} */
  let release = () => {};
  /** @type {Promise<void>} */
  const opened = new Promise((resolve) => { release = () => resolve(); });
  let open = false;
  /** @type {Promise<unknown>[]} the answers of the reads that wait */
  const answers = [];
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const listed = async () => {
    if (open) return;
    open = true;
    clearTimeout(timer);
    release();
    if (answers.length === 0) return;
    await Promise.allSettled(answers);
    // oh-my-openagent goes on with each answer in the same turn: it has once the next one starts.
    await new Promise((resolve) => setImmediate(resolve));
  };
  return {
    load: (run) => loading.run(true, run),
    registering: (skill) => ({
      transform: (edit) =>
        skill.transform((editor) =>
          edit({
            add: (info, files) => {
              registered.add(skillKey(info));
              editor.add(info, files);
            },
          }),
        ),
    }),
    read: (read) => {
      if (open || loading.getStore() !== true) return read();
      if (answers.length === 0) timer = setTimeout(() => void listed(), waitMs);
      const answer = opened.then(read).then((skills) => skills.filter((skill) => !registered.has(skillKey(skill))));
      answers.push(answer);
      return answer;
    },
    listed,
  };
}

/**
 * OpenCode's skills as oh-my-openagent reads the host's skills (under OpenCode 1.x its `app.skills` call): its
 * runtime takes them from the input's `skills` before it builds a client of its own. Each skill goes by its
 * OpenCode 2 id; the list is read when oh-my-openagent asks, so it holds what OpenCode lists at that time, except for
 * the reads it makes while it loads (`createSkillListing`). Skills without a file (`skill://` paths) are left out:
 * oh-my-openagent loads a host skill from its file, which every host skill had under OpenCode 1.x, and drops one it
 * cannot open with a "Skill load error" toast.
 * @param {{ skill: { list: () => Promise<{ data: readonly SkillInfo[] }> } }} ctx
 * @param {SkillListing} [listing]
 */
export function hostSkills(ctx, listing) {
  const read = async () => (await ctx.skill.list()).data;
  const all = async () =>
    (await (listing === undefined ? read() : listing.read(read))).filter((skill) => !skill.path.startsWith(VIRTUAL_SKILL)).map((skill) => ({ name: skill.id, description: skill.description ?? "", location: skill.path, content: skill.content }));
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
 * @param {{ transcript?: import("./transcript.js").Transcript, serverUrl?: URL, todos?: import("./todos.js").TodoStore, sessions?: import("./subagents.js").SessionControl, toasts?: import("./toasts.js").Toasts, compaction?: import("./compaction.js").Compaction, quiet?: { active: boolean }, listing?: SkillListing }} [options] with a
 *   transcript, the client serves session reads from it and agent, model and provider reads from OpenCode's domains,
 *   with a todo store too, `session.todo` from it, with a session control, the sessions oh-my-openagent creates,
 *   prompts and stops, with toasts, its `tui.showToast`, and with compactions, its `session.summarize`; `serverUrl` is
 *   where oh-my-openagent's own HTTP clients go (`startResponder`), by default `SERVER_URL`; with a skill listing, the
 *   host's skills it reads while it loads wait for OpenCode's (`createSkillListing`)
 */
export function v1Input(ctx, log, { transcript, serverUrl = new URL(SERVER_URL), todos, sessions, toasts, compaction, quiet, listing } = {}) {
  const directory = ctx.location.directory;
  const worktree = ctx.location.project?.directory ?? directory;
  return {
    client: transcript === undefined ? unmappedClient(log) : v1Client(ctx, transcript, log, { todos, toasts, compaction, quiet, ...(sessions === undefined ? {} : { sessions }) }),
    project: { id: ctx.location.project?.id ?? "global", worktree, time: { created: Date.now() } },
    directory,
    worktree,
    skills: hostSkills(ctx, listing),
    serverUrl,
    // @ts-ignore OpenCode 2 runs plugins on Bun, whose shell is the 1.x `$`.
    $: globalThis.Bun?.$,
  };
}
