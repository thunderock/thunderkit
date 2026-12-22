// @ts-check
// OpenCode's own configuration and skills reach oh-my-openagent's surfaces. With only Thunderkit installed and an
// OpenCode policy that denies the MCP server `lsp`:
// - the policy removes oh-my-openagent's `lsp`, which the bridge registers, as it removes a server of OpenCode's own
//   configuration: OpenCode lists no `lsp` and the model is offered none of its tools;
// - oh-my-openagent's `skill` tool, which replaces OpenCode's, serves OpenCode's own `opencode` skill (a skill with no
//   file, which oh-my-openagent cannot load itself) from OpenCode's skill domain, while oh-my-openagent's own
//   `security-review` keeps its answer although OpenCode lists a skill of that name too.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandbox, opencodeBinary, sandboxEnv, startServer, waitForLog } from "./harness/opencode-sandbox.mjs";
import { startRegistry } from "./harness/registry.mjs";
import { startScriptedProvider } from "./harness/scripted-provider.mjs";
import { connect } from "./harness/session.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const base = Number(process.env.THUNDERKIT_E2E_PORT_BASE ?? "47010");
const PROMPT = "Load OpenCode's own skill, then the security review skill.";
const MCP = /\[thunderkit\] registered \d+ oh-my-openagent MCP servers outside Code Mode[^\n]*/;
const POLICIES = [{ action: "mcp.use", resource: "lsp", effect: "deny" }];

/** @param {any} content */
const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((/** @type {any} */ part) => part.text ?? "").join(""));

/**
 * The scripted model: the prompt's first request calls `skill` for `opencode`, the next for `security-review`, the
 * last answers.
 * @param {any} chat
 */
function reply(chat) {
  const results = chat.body.messages.filter((/** @type {any} */ message) => message.role === "tool").length;
  if (results === 0) return { tool: "skill", input: { name: "opencode" } };
  if (results === 1) return { tool: "skill", input: { name: "security-review" } };
  return { text: "Loaded both skills." };
}

/** @type {any} */ let run = {};

before(async () => {
  run.scratch = mkdtempSync(join(process.env.THUNDERKIT_E2E_TMPDIR ?? tmpdir(), "b12p-policy-skills-"));
  run.provider = await startScriptedProvider({ port: base, reply });
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", run.scratch], { cwd: repo, encoding: "utf8" }));
  run.registry = await startRegistry({ port: base + 1, packages: [{ manifest, tarball: join(run.scratch, packed[0].filename) }] });
  run.sandbox = createSandbox({ plugins: [`thunderkit@${manifest.version}`], providerUrl: run.provider.url, registry: run.registry.url, config: { policies: POLICIES } });
  run.server = await startServer(run.sandbox, { port: base + 2 });
  await waitForLog(run.server.log, /\[thunderkit\] oh-my-openagent \S+ loaded/, 600_000);
  run.registered = (await waitForLog(run.server.log, MCP, 60_000))[0];
  run.client = connect(run.server);
  // OpenCode adds its own skills a few seconds after it starts.
  const deadline = Date.now() + 60_000;
  for (;;) {
    run.skills = /** @type {any[]} */ ((await run.client.request("GET", "/api/skill")).data);
    if (run.skills.some((skill) => skill.id === "opencode") || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  run.mcp = /** @type {any[]} */ ((await run.client.request("GET", "/api/mcp")).data);
  run.mcpList = spawnSync(opencodeBinary(), ["mcp", "list", "--server", run.server.url], { cwd: run.sandbox.work, encoding: "utf8", timeout: 120_000, env: sandboxEnv(run.sandbox, run.server.password) }).stdout;
  const stream = run.client.events();
  await stream.waitFor((/** @type {any} */ event) => event.type === "server.connected");
  const session = (await run.client.createSession({ agent: "build" })).data;
  await run.client.prompt(session.id, PROMPT);
  run.end = await run.client.waitIdle(session.id, stream);
  await stream.close();
});

after(async () => {
  await run.server?.stop();
  await run.provider?.close();
  await run.registry?.close();
  if (process.env.THUNDERKIT_E2E_KEEP === undefined) {
    for (const path of [run.scratch, run.sandbox?.root]) if (path) rmSync(path, { recursive: true, force: true });
  }
});

/** The tool result in the chat request after the n-th tool call. @param {number} n */
const toolResult = (n) => textOf(run.provider.chats()[n].body.messages.filter((/** @type {any} */ message) => message.role === "tool").at(-1)?.content);

test("an OpenCode policy that denies lsp removes oh-my-openagent's lsp: OpenCode lists no lsp, and the model is offered none of its tools", (t) => {
  t.diagnostic(run.registered);
  assert.match(run.registered, /: lsp$/, "the bridge registered oh-my-openagent's lsp");
  assert.deepEqual(run.mcp.map((/** @type {any} */ server) => server.name).filter((/** @type {string} */ name) => name === "lsp"), [], `GET /api/mcp: ${JSON.stringify(run.mcp)}`);
  t.diagnostic(`opencode mcp list: ${JSON.stringify(run.mcpList)}`);
  assert.doesNotMatch(run.mcpList, /\blsp\b/);
  const offered = run.provider.chats()[0].body.tools.map((/** @type {any} */ tool) => tool.function.name);
  assert.ok(offered.includes("skill") && !offered.some((/** @type {string} */ name) => name.startsWith("lsp_")), `offered: ${offered.join(", ")}`);
});

test("oh-my-openagent's skill tool serves OpenCode's own opencode skill from OpenCode's skill domain", (t) => {
  const opencode = run.skills.find((/** @type {any} */ skill) => skill.id === "opencode");
  assert.ok(opencode !== undefined && opencode.path.startsWith("skill://"), "OpenCode lists its own opencode skill, with no file");
  const result = toolResult(1);
  t.diagnostic(result.split("\n").slice(0, 4).join(" | "));
  assert.ok(result.startsWith(`## Skill: ${opencode.name}\n\n**Base directory**: skill://opencode\n\n`), "in oh-my-openagent's skill format");
  assert.ok(result.includes(opencode.content.trim()), "the follow-up request carries the skill's content");
  assert.match(run.server.log(), /\[thunderkit\] oh-my-openagent's skill tool serves OpenCode's own skill opencode, which has no file oh-my-openagent could load/);
  assert.equal(run.end.type, "session.execution.succeeded");
});

test("oh-my-openagent's own security-review keeps its answer although OpenCode lists a skill of that name", (t) => {
  const listed = run.skills.find((/** @type {any} */ skill) => skill.id === "security-review");
  assert.ok(listed !== undefined, "OpenCode lists security-review too");
  const result = toolResult(2);
  t.diagnostic(result.split("\n").slice(0, 3).join(" | "));
  assert.ok(result.startsWith("## Skill: security-review"), "oh-my-openagent's skill tool answered");
  assert.ok(!result.includes("**Base directory**: skill://"), "with its own skill, not OpenCode's");
  assert.doesNotMatch(run.server.log(), /serves OpenCode's own skill security-review/);
});
