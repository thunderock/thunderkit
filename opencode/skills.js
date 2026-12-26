// @ts-check
// Thunderkit's skills, registered with OpenCode 2 from the installed package: OpenCode's skill list and its own
// `skill` tool then serve them in every session, whatever directory the session works in.
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The package's `skills/` directory, located from this file rather than the working directory. */
const SKILLS_DIR = fileURLToPath(new URL("../skills/", import.meta.url));

/**
 * A frontmatter value in Thunderkit's SKILL.md dialect: bare, single-quoted, or double-quoted with `\"` and `\\`.
 * @param {string} raw
 */
function scalar(raw) {
  if (raw.startsWith("'")) return raw.slice(1, -1);
  if (raw.startsWith('"')) return raw.slice(1, -1).replace(/\\(["\\])/g, "$1");
  return raw;
}

/**
 * One skill in OpenCode 2's `Skill.Info` shape, read the way OpenCode reads a skill directory: the directory names
 * the id, the frontmatter gives the name and description, and the content is the body after the frontmatter.
 * @param {string} dir absolute path of a skill directory
 */
function readSkill(dir) {
  const path = join(dir, "SKILL.md");
  const text = readFileSync(path, "utf8");
  const end = text.startsWith("---\n") ? text.indexOf("\n---\n", 3) : -1;
  if (end === -1) throw new Error(`${path} has no frontmatter block`);
  /** @type {Record<string, string>} */
  const fields = {};
  for (const line of text.slice(4, end).split("\n")) {
    const entry = /^(\w[\w.-]*):[ \t]+(.*)$/.exec(line);
    if (entry) fields[entry[1]] = scalar(entry[2].trim());
  }
  const id = basename(dir);
  const description = fields.description === undefined ? {} : { description: fields.description };
  return { id, name: fields.name ?? id, ...description, path, content: text.slice(end + 5) };
}

/** Every `tk-*` skill in the package, ordered by id. */
function thunderkitSkills() {
  return readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("tk-"))
    .map((entry) => readSkill(join(SKILLS_DIR, entry.name)))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Add the package's skills to OpenCode's skill list; returns their ids.
 * @param {{ skill: { transform: (edit: (editor: { add: (skill: ReturnType<typeof readSkill>) => void }) => void) => Promise<unknown> } }} ctx
 * @param {(message: string) => void} log
 */
export async function registerSkills(ctx, log) {
  const skills = thunderkitSkills();
  await ctx.skill.transform((editor) => {
    for (const skill of skills) editor.add(skill);
  });
  log(`registered ${skills.length} Thunderkit skills: ${skills.map((skill) => skill.id).join(", ")}`);
  return skills.map((skill) => skill.id);
}
