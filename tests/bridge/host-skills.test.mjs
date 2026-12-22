// @ts-check
// OpenCode's skills as oh-my-openagent's runtime reads the host's skills: each skill with a file, by its OpenCode 2
// id; skills without a file (`skill://` paths: OpenCode 2's built-in skills, skills a plugin adds with their contents)
// are left out, since oh-my-openagent loads a host skill from its file and drops one it cannot open with a toast.
import { test } from "node:test";
import assert from "node:assert/strict";
import { hostSkills } from "../../opencode/bridge/v1-input.js";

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
