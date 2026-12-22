// @ts-check
// The bridge's loopback responder for oh-my-openagent's own HTTP clients: 404 with `{"name":"NotFoundError"}` for every
// method and path, each route logged once, the port released on close, and the unroutable address when it cannot
// listen.
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import { SERVER_URL, startResponder } from "../../opencode/bridge/v1-input.js";

/** Listen on a loopback port, or fail with the listen error. @param {number} port */
async function listen(port) {
  const server = createServer();
  server.listen(port, "127.0.0.1");
  await Promise.race([once(server, "listening"), once(server, "error").then(([error]) => Promise.reject(error))]);
  return server;
}

test("every method and path gets 404 with NotFoundError, and each route is logged once", async () => {
  /** @type {string[]} */
  const logged = [];
  const responder = await startResponder((message) => logged.push(message));
  try {
    assert.equal(responder.url.hostname, "127.0.0.1");
    assert.notEqual(responder.url.port, "", "an ephemeral port");
    const calls = [
      ["GET", "/global/health"],
      ["GET", "/experimental/session?roots=true&limit=100"],
      ["POST", "/session/ses_a/prompt_async"],
      ["DELETE", "/session/ses_a"],
      ["GET", "/global/health"],
    ];
    for (const [method, path] of calls) {
      const response = await fetch(new URL(path, responder.url), { method, ...(method === "POST" ? { body: JSON.stringify({ parts: [{ type: "text", text: "x".repeat(100_000) }] }), headers: { "content-type": "application/json" } } : {}) });
      assert.equal(response.status, 404, `${method} ${path}`);
      assert.equal(response.headers.get("content-type"), "application/json");
      assert.equal(await response.text(), '{"name":"NotFoundError"}');
    }
    const routes = logged.filter((line) => line.startsWith("oh-my-openagent's own HTTP client called"));
    assert.deepEqual(routes, [
      "oh-my-openagent's own HTTP client called GET /global/health: answered 404, so it uses the bridge",
      "oh-my-openagent's own HTTP client called GET /experimental/session: answered 404, so it uses the bridge",
      "oh-my-openagent's own HTTP client called POST /session/ses_a/prompt_async: answered 404, so it uses the bridge",
      "oh-my-openagent's own HTTP client called DELETE /session/ses_a: answered 404, so it uses the bridge",
    ]);
    assert.ok(logged.includes(`oh-my-openagent's own HTTP clients get ${responder.url.origin}, a loopback responder that answers 404 to every route`));
  } finally {
    await responder.close();
  }
});

test("close releases the port", async () => {
  const responder = await startResponder(() => {});
  const port = Number(responder.url.port);
  await fetch(new URL("/global/health", responder.url));
  await responder.close();
  await assert.rejects(fetch(new URL("/global/health", responder.url)), "nothing answers after close");
  const reused = await listen(port);
  reused.close();
});

test("when it cannot listen, oh-my-openagent's clients get the unroutable address and the bridge says so", async () => {
  const taken = await listen(0);
  const port = /** @type {import("node:net").AddressInfo} */ (taken.address()).port;
  /** @type {string[]} */
  const logged = [];
  try {
    const responder = await startResponder((message) => logged.push(message), { port });
    assert.equal(responder.url.href, new URL(SERVER_URL).href);
    await responder.close();
    assert.equal(logged.length, 1);
    assert.match(logged[0], new RegExp(`^no loopback responder for oh-my-openagent's own HTTP clients \\(.*EADDRINUSE.*\\); they get http://127\\.0\\.0\\.1:1, where nothing listens$`));
  } finally {
    taken.close();
  }
});
