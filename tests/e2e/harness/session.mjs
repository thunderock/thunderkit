// @ts-check
// Client helpers for an OpenCode 2 server: the authenticated HTTP API, the recorded event stream and sessions.

/** @param {{ url: string, authorization: string }} server */
export function connect(server) {
  /** @param {string} method @param {string} path @param {unknown} [body] */
  async function request(method, path, body) {
    const response = await fetch(`${server.url}${path}`, {
      method,
      headers: { authorization: server.authorization, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path} -> ${response.status}: ${text.slice(0, 2000)}`);
    return text === "" ? null : JSON.parse(text);
  }

  /** Record every server event from now on. */
  function events() {
    /** @type {any[]} */
    const recorded = [];
    const controller = new AbortController();
    const done = (async () => {
      const response = await fetch(`${server.url}/api/event`, { headers: { authorization: server.authorization, accept: "text/event-stream" }, signal: controller.signal });
      if (!response.ok || response.body === null) throw new Error(`event stream -> ${response.status}`);
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let end;
        while ((end = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
          if (data !== "") recorded.push(JSON.parse(data));
        }
      }
    })().catch((error) => {
      if (!controller.signal.aborted) throw error;
    });
    return {
      recorded,
      /** @param {(event: any) => boolean} predicate @param {number} [timeoutMs] */
      async waitFor(predicate, timeoutMs = 120_000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const found = recorded.find(predicate);
          if (found !== undefined) return found;
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        throw new Error(`no matching event within ${timeoutMs} ms; saw ${[...new Set(recorded.map((event) => event.type))].join(", ")}`);
      },
      async close() {
        controller.abort();
        await done;
      },
    };
  }

  return {
    request,
    events,
    /** @param {Record<string, unknown>} [body] */
    createSession: (body = {}) => request("POST", "/api/session", body),
    /** @param {string} sessionID @param {string} text */
    prompt: (sessionID, text) => request("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, { text }),
    /**
     * A session is idle once its execution has ended and the server no longer lists it as active.
     * @param {string} sessionID @param {ReturnType<typeof events>} stream @param {number} [timeoutMs]
     */
    async waitIdle(sessionID, stream, timeoutMs = 120_000) {
      const deadline = Date.now() + timeoutMs;
      const ended = await stream.waitFor((event) => event.data?.sessionID === sessionID && /^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type), timeoutMs);
      while (Date.now() < deadline) {
        if (!JSON.stringify(await request("GET", "/api/session/active")).includes(sessionID)) return ended;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      throw new Error(`session ${sessionID} still active after ${timeoutMs} ms`);
    },
  };
}
