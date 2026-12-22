// @ts-check
// Thunderkit's skills load from the installed plugin: OpenCode 2 lists every skill the package ships, and when the
// scripted model calls OpenCode's own `skill` tool for tk-plan, the follow-up request carries that skill's text.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const scenario = JSON.parse(readFileSync(join(repo, "tests/e2e/scenarios/k1-skill-tk-plan.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "47010");

/** What each shipped SKILL.md states: its directory, its quoted description and the first heading of its body. */
const shipped = readdirSync(join(repo, "skills"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name.startsWith("tk-"))
  .map((entry) => {
    const text = readFileSync(join(repo, "skills", entry.name, "SKILL.md"), "utf8");
    const description = text.match(/^description: (".*")$/m)?.[1];
    const body = text.slice(text.indexOf("\n---\n", 3) + 5);
    return { id: entry.name, description: description && JSON.parse(description), heading: body.match(/^#{1,6} .+$/m)?.[0] };
  });

/**
 * A scripted OpenAI-compatible chat endpoint that plays a scenario: the n-th chat request gets the n-th reply,
 * streamed as text (`{ text }`) or as one call of a tool (`{ tool, input }`). OpenCode's separate title request
 * gets its own answer. Every request is recorded.
 * @param {{ port: number, replies: readonly { text?: string, tool?: string, input?: unknown }[] }} options
 */
async function startScenarioProvider({ port, replies }) {
  /** @type {{ kind: "chat" | "title" | "other", body: any }[]} */
  const requests = [];
  const chats = () => requests.filter((request) => request.kind === "chat");
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const body = raw === "" ? null : JSON.parse(raw);
      const first = body?.messages?.[0];
      const title = first?.role === "system" && JSON.stringify(first.content ?? "").includes("You name conversations");
      const completion = req.method === "POST" && (req.url ?? "").endsWith("/chat/completions");
      requests.push({ kind: completion ? (title ? "title" : "chat") : "other", body });
      if (!completion) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "m1", object: "model", created: 0, owned_by: "scripted" }] }));
        return;
      }
      const reply = title ? { text: "Scripted session" } : (replies[chats().length - 1] ?? { text: "Scenario finished." });
      const call = { id: `call_${chats().length}`, type: "function", function: { name: reply.tool, arguments: JSON.stringify(reply.input ?? {}) } };
      const message = reply.tool === undefined ? { role: "assistant", content: reply.text } : { role: "assistant", content: null, tool_calls: [call] };
      const finish = reply.tool === undefined ? "stop" : "tool_calls";
      const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
      const head = { id: "scripted", created: 0, model: "m1" };
      if (body?.stream !== true) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ...head, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finish }], usage }));
        return;
      }
      const delta = reply.tool === undefined ? message : { role: "assistant", tool_calls: [{ index: 0, ...call }] };
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify({ ...head, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...head, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(undefined));
  });
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    chats,
    titles: () => requests.filter((request) => request.kind === "title"),
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve(undefined));
    }),
  };
}

/** @type {any} */ let run = {};

before(async () => {
  const scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "skills-e2e-"));
  run.scratch = scratch;
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", scratch], { cwd: repo, encoding: "utf8" }));
  const provider = await startScenarioProvider({ port: base, replies: scenario.replies });
  run.provider = provider;
  const registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(scratch, packed[0].filename) }] });
  run.registry = registry;
  const sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: provider.url, registry: registry.url });
  run.sandbox = sandbox;
  const server = await startServer(sandbox, { port: base + 2 });
  run.server = server;
  // The plugin registers its skills before it loads oh-my-openagent, whose load line ends its setup.
  await waitForLog(server.log, /\[thunderkit\] oh-my-openagent \S+ loaded/, 600_000);
  run.registered = server.log().match(/\[thunderkit\] registered (\d+) Thunderkit skills/);
  const client = connect(server);
  run.skills = await client.request("GET", "/api/skill");
  const stream = client.events();
  run.stream = stream;
  await stream.waitFor((event) => event.type === "server.connected");
  const session = (await client.createSession({ agent: scenario.agent })).data;
  run.session = session;
  await client.prompt(session.id, scenario.prompt);
  run.ended = await client.waitIdle(session.id, stream);
  await stream.close();
});

after(async () => {
  await run.stream?.close();
  await run.server?.stop();
  await run.provider?.close();
  await run.registry?.close();
  if (process.env.THUNDERKIT_E2E_KEEP === undefined) {
    for (const path of [run.sandbox?.root, run.scratch]) if (path) rmSync(path, { recursive: true, force: true });
  }
});

test("OpenCode lists every skill the package ships, read from the installed package", () => {
  assert.ok(shipped.length > 0, "the package ships tk-* skills");
  assert.ok(run.registered, "the server log reports the skill registration");
  assert.equal(Number(run.registered[1]), shipped.length);
  /** @type {Map<string, any>} */
  const listed = new Map(run.skills.data.map((/** @type {any} */ skill) => [skill.id, skill]));
  for (const { id, description } of shipped) {
    const skill = listed.get(id);
    assert.ok(skill, `${id} is listed`);
    assert.equal(skill.name, id);
    assert.equal(skill.description, description);
    assert.match(skill.path, new RegExp(`/node_modules/thunderkit/skills/${id}/SKILL\\.md$`));
  }
});

test("the scripted model's skill call for tk-plan brings the skill's first heading into the follow-up request", () => {
  const chats = run.provider.chats();
  assert.equal(chats.length, scenario.replies.length);
  assert.ok(chats[0].body.tools.some((/** @type {any} */ tool) => tool.function?.name === "skill"), "the model is offered the skill tool");
  const messages = chats[1].body.messages;
  const call = messages.flatMap((/** @type {any} */ message) => message.tool_calls ?? []).find((/** @type {any} */ c) => c.function.name === "skill");
  assert.ok(call, "the follow-up request carries the scripted skill call");
  assert.deepEqual(JSON.parse(call.function.arguments), scenario.replies[0].input);
  const result = messages.find((/** @type {any} */ message) => message.role === "tool" && message.tool_call_id === call.id);
  assert.ok(result, "the follow-up request answers the skill call");
  const heading = shipped.find((skill) => skill.id === "tk-plan")?.heading;
  assert.ok(heading, "skills/tk-plan/SKILL.md has a heading");
  assert.equal(typeof result.content, "string");
  assert.ok(result.content.includes(heading), `the skill result carries "${heading}":\n${result.content.slice(0, 2000)}`);
  assert.equal(run.ended.type, "session.execution.succeeded");
});
