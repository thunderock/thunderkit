// @ts-check
// oh-my-openagent's skills in OpenCode 2. Under OpenCode 1.x its own `skill` tool served the skills its package
// ships, and its `config` hook published more through `skills.urls` (a local server answering `index.json` and
// each skill's files). The bridge adds both to OpenCode's skill list, so OpenCode's skill listing and `skill` tool
// serve them in every session.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

/** @typedef {{ id: string, name: string, description?: string, path: string, content: string }} SkillInfo */
/** @typedef {{ info: SkillInfo, files: Record<string, Uint8Array> }} OmoSkill */
/** @typedef {{ add(skill: SkillInfo, files?: Record<string, Uint8Array>): void }} SkillEditor */

/**
 * A frontmatter value: bare, single-quoted, or double-quoted with JSON escapes.
 * @param {string} raw
 * @returns {string}
 */
function scalar(raw) {
  if (raw.startsWith('"')) return JSON.parse(raw);
  if (raw.startsWith("'")) return raw.slice(1, -1).replaceAll("''", "'");
  return raw;
}

/**
 * A SKILL.md as OpenCode 2 reads a skill: the frontmatter gives the name (else the id) and the description, and
 * the content is the body after the frontmatter.
 * @param {string} id @param {string} path @param {string} text
 * @returns {SkillInfo}
 */
function skillInfo(id, path, text) {
  const end = text.startsWith("---\n") ? text.indexOf("\n---\n", 3) : -1;
  if (end === -1) throw new Error(`${path} has no frontmatter block`);
  /** @type {Record<string, string>} */
  const fields = {};
  for (const line of text.slice(4, end).split("\n")) {
    const entry = /^(\w[\w.-]*):[ \t]+(.*)$/.exec(line);
    if (entry) fields[entry[1]] = scalar(entry[2].trim());
  }
  const description = fields.description === undefined ? {} : { description: fields.description };
  return { id, name: fields.name ?? id, ...description, path, content: text.slice(end + 5) };
}

/**
 * The skills directory of the oh-my-opencode runtime that the installed oh-my-openagent depends on.
 * @returns {string}
 */
function packagedDir() {
  const runtime = createRequire(require.resolve("oh-my-openagent/package.json")).resolve("oh-my-opencode/package.json");
  return join(dirname(runtime), "packages", "shared-skills", "skills");
}

/**
 * Every skill oh-my-openagent's package ships: each directory with a SKILL.md under its skills directory.
 * @param {string} dir
 * @returns {OmoSkill[]}
 */
function packagedSkills(dir) {
  return readdirSync(dir)
    .filter((id) => existsSync(join(dir, id, "SKILL.md")))
    .map((id) => {
      const path = join(dir, id, "SKILL.md");
      return { info: skillInfo(id, path, readFileSync(path, "utf8")), files: {} };
    });
}

/** @param {URL} url */
async function get(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response;
}

/**
 * The skills a `skills.urls` source serves, read as OpenCode reads one: `index.json` lists each skill's name and
 * files, served under `<name>/`. They have no directory on this machine, so OpenCode keeps their other files.
 * @param {string} url
 * @returns {Promise<OmoSkill[]>}
 */
async function sourceSkills(url) {
  const base = new URL(url.endsWith("/") ? url : `${url}/`);
  /** @type {{ skills: { name: string, files: string[] }[] }} */
  const index = await (await get(new URL("index.json", base))).json();
  /** @type {OmoSkill[]} */
  const skills = [];
  for (const { name, files } of index.skills) {
    const dir = new URL(`${encodeURIComponent(name)}/`, base);
    const info = skillInfo(name, `skill://${name}/SKILL.md`, await (await get(new URL("SKILL.md", dir))).text());
    /** @type {Record<string, Uint8Array>} */
    const rest = {};
    for (const file of files) if (file !== "SKILL.md") rest[file] = new Uint8Array(await (await get(new URL(file, dir))).arrayBuffer());
    skills.push({ info, files: rest });
  }
  return skills;
}

/**
 * Register oh-my-openagent's skills with OpenCode: those its package ships, less those its configuration disables
 * (as under OpenCode 1.x, where only its own `skill` tool served them), and those its `config` hook publishes
 * through `skills.urls`. A source that cannot be read and any other `skills` setting are reported. A skill with the
 * id of one registered earlier replaces it; one OpenCode registers later replaces oh-my-openagent's.
 * @param {{ skill: { transform: (edit: (editor: SkillEditor) => void) => Promise<unknown> } }} ctx
 * @param {{ skills?: { urls?: string[], [key: string]: unknown } }} config the 1.x configuration after oh-my-openagent's `config` hook
 * @param {(message: string) => void} log
 * @param {{ dir?: string, served?: (name: string) => Promise<boolean> }} [options] the shipped skills directory (default: the installed package's), and whether oh-my-openagent serves a skill
 */
export async function registerOmoSkills(ctx, config, log, { dir = packagedDir(), served = async () => true } = {}) {
  const { urls = [], ...other } = config.skills ?? {};
  if (Object.keys(other).length > 0) log(`oh-my-openagent skill settings not bridged: ${Object.keys(other).join(", ")}`);
  /** @type {OmoSkill[]} */
  const packaged = [];
  /** @type {string[]} */
  const disabled = [];
  for (const skill of packagedSkills(dir)) {
    if (await served(skill.info.name)) packaged.push(skill);
    else disabled.push(skill.info.id);
  }
  if (disabled.length > 0) log(`oh-my-openagent skills its configuration disables, not registered: ${disabled.join(", ")}`);
  /** @type {OmoSkill[]} */
  const published = [];
  for (const url of urls) {
    try {
      published.push(...(await sourceSkills(url)));
    } catch (error) {
      log(`oh-my-openagent skill source ${url} not read: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const skills = [...packaged, ...published].sort((a, b) => a.info.id.localeCompare(b.info.id));
  await ctx.skill.transform((editor) => {
    for (const { info, files } of skills) editor.add(info, files);
  });
  const sources = urls.length === 0 ? "" : ` and ${published.length} from ${urls.join(", ")}`;
  log(`registered ${skills.length} oh-my-openagent skills (${packaged.length} from its package${sources}): ${skills.map(({ info }) => info.id).join(", ")}`);
}
