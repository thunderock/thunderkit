// @ts-check
// OpenCode's skills as oh-my-openagent's runtime reads the host's skills: each skill with a file, by its OpenCode 2
// id; skills without a file (`skill://` paths: OpenCode 2's built-in skills, skills a plugin adds with their contents)
// are left out, since oh-my-openagent loads a host skill from its file and drops one it cannot open with a toast. A
// read it makes while it loads waits until OpenCode lists its sources' skills (the first prompt), as OpenCode 1.19.6
// listed them when it loaded, without the skills the bridge registered for it meanwhile.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSkillListing, hostSkills } from "../../opencode/bridge/v1-input.js";

const listed = [
  { id: "tk-plan", name: "tk-plan", description: "Plan in lanes.", path: "/install/node_modules/thunderkit/skills/tk-plan/SKILL.md", content: "# tk-plan\n" },
  { id: "opencode", name: "opencode", description: "About OpenCode.", path: "skill://opencode/SKILL.md", content: "# OpenCode\n" },
  { id: "security-review", name: "security-review", description: "Review.", path: "skill://security-review/SKILL.md", content: "# Security\n" },
  { id: "ulw-plan", name: "ulw-plan", path: "/install/node_modules/oh-my-opencode/packages/shared-skills/skills/ulw-plan/SKILL.md", content: "# ulw-plan\n" },
];

test("oh-my-openagent gets OpenCode's skills that have a file, in its host-skill shape, and none without one", async () => {
  let reads = 0;
  const skills = hostSkills({
    skill: {
      list: async () => {
        reads += 1;
        return { data: listed };
      },
    },
  });
  assert.deepEqual(await skills.all(), [
    { name: "tk-plan", description: "Plan in lanes.", location: "/install/node_modules/thunderkit/skills/tk-plan/SKILL.md", content: "# tk-plan\n" },
    { name: "ulw-plan", description: "", location: "/install/node_modules/oh-my-opencode/packages/shared-skills/skills/ulw-plan/SKILL.md", content: "# ulw-plan\n" },
  ]);
  assert.equal((await skills.get("tk-plan"))?.location, listed[0].path);
  assert.equal(await skills.get("opencode"), undefined);
  assert.equal(await skills.get("security-review"), undefined);
  assert.deepEqual(skills.dirs(), []);
  assert.equal(reads, 4, "the list is read whenever oh-my-openagent asks");
});

const project = { id: "heron-notes", name: "heron-notes", description: "Notes.", path: "/work/.agents/skills/heron-notes/SKILL.md", content: "# heron\n" };
const omoOwn = { id: "ulw-plan", name: "ulw-plan", description: "Plan.", path: "/install/node_modules/oh-my-opencode/packages/shared-skills/skills/ulw-plan/SKILL.md", content: "# ulw-plan\n" };
const setupList = [listed[0], listed[1]];

/** A host whose skill list the test changes, and a skill domain that records what is registered through it. */
function host() {
  const state = { data: setupList, added: /** @type {any[]} */ ([]) };
  return {
    state,
    ctx: { skill: { list: async () => ({ data: state.data }) } },
    domain: { transform: async (/** @type {(editor: any) => void} */ edit) => edit({ add: (/** @type {any} */ info) => state.added.push(info.id) }) },
  };
}

test("a read oh-my-openagent makes while it loads waits for the first prompt and is answered without the skills the bridge registered for it meanwhile; other reads are answered at once", async () => {
  const listing = createSkillListing({ waitMs: 60_000 });
  const { state, ctx, domain } = host();
  const skills = hostSkills(ctx, listing);
  /** @type {string[] | undefined} */
  let described;
  // oh-my-openagent's skill tool, as it loads: it reads the host's skills and builds its description from them.
  await listing.load(async () => {
    void skills.all().then((list) => { described = list.map((skill) => skill.name); });
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(described, undefined, "the read made while loading waits");
  assert.deepEqual((await skills.all()).map((skill) => skill.name), ["tk-plan"], "a read made outside the load is answered at once");
  await listing.registering(domain).transform((editor) => editor.add(omoOwn));
  assert.deepEqual(state.added, ["ulw-plan"], "the registration reaches OpenCode");
  // Once setup has returned, OpenCode lists its sources' skills and those registered during setup.
  state.data = [...setupList, omoOwn, project];
  await listing.listed();
  assert.deepEqual(described, ["tk-plan", "heron-notes"], "answered once the first prompt came, before it goes on, without oh-my-openagent's own");
  await listing.listed();
  assert.deepEqual((await listing.load(() => skills.all())).map((skill) => skill.name), ["tk-plan", "ulw-plan", "heron-notes"], "after the first prompt every read is answered at once with what OpenCode lists");
});

test("a project skill that takes the id of one the bridge registered stays in the answer", async () => {
  const listing = createSkillListing({ waitMs: 60_000 });
  const { state, ctx, domain } = host();
  const skills = hostSkills(ctx, listing);
  const read = listing.load(() => skills.all());
  await listing.registering(domain).transform((editor) => editor.add(omoOwn));
  const own = { ...omoOwn, path: "/work/.claude/skills/ulw-plan/SKILL.md", content: "# project ulw-plan\n" };
  state.data = [...setupList, own];
  await listing.listed();
  assert.deepEqual((await read).map((skill) => skill.location), [listed[0].path, own.path]);
});

test("a read made while loading goes ahead without a prompt after the wait runs out", async () => {
  const listing = createSkillListing({ waitMs: 20 });
  const { state, ctx } = host();
  const skills = hostSkills(ctx, listing);
  const read = listing.load(() => skills.all());
  state.data = [...setupList, project];
  assert.deepEqual((await read).map((skill) => skill.name), ["tk-plan", "heron-notes"]);
});
