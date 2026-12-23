// @ts-check
// The project's oh-my-openagent lock, `.thunderkit/peers.lock.json`, which Thunderkit's skills pass to their resolver
// (`skills/references/tk-resolve.py --lock`) before they hand work to one of oh-my-openagent's skills. It records the
// release OpenCode loaded through the bridge (its version, and the gitHead the registry gave that release when
// Thunderkit pinned it) and the SHA-256 of every file of each oh-my-openagent skill Thunderkit's registry delegates to,
// keyed by its path in the package that ships them, in the format `skills/references/peer_lock.py` reads; the
// resolver then checks the skill it is about to trust against those bytes. The lock tool (`thunderkit_lock`) writes it
// only when called with `{ consent: true }`, which a skill sends once the user has agreed; any other call writes
// nothing.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix, relative, sep } from "node:path";
import { readMapping } from "./status.js";

const require = createRequire(import.meta.url);

/** Where a project keeps its lock, as Thunderkit's skills name it. */
export const LOCK_FILE = ".thunderkit/peers.lock.json";

/** The host the bridge runs on, as Thunderkit's registry names it. */
const HOST = "opencode";

/** The tool's answer to a call without the user's consent. */
export const NO_CONSENT = `No lock written: thunderkit_lock records the oh-my-openagent release OpenCode loaded in ${LOCK_FILE} only when called with {"consent": true}, once the user has agreed to it.`;

/**
 * @typedef {{ identity_root: string, identity_file: string, identity_fields: Record<string, string | number>, entrypoint_pattern: string }} Identity
 * @typedef {{ package: string, channel: string, provenance_root: Identity }} Pin
 * @typedef {{ hosts: Record<string, string>, ecosystems: Record<string, Pin>, skills: Record<string, { targets?: readonly { ecosystem: string, selector: string }[] }> }} Registry
 * @typedef {{ omo: string, gitHead?: string }} Pinned
 * @typedef {{ directory: string, project?: { id: string, directory: string } }} Location
 * @typedef {{ loaded?: string, omoPackage?: string, registry?: Registry, mapping?: Pinned, now?: () => Date }} LockOptions
 */

/** Thunderkit's registry of the peer it delegates to and of its skills' targets, shipped with its skills. @returns {Registry} */
export function readRegistry() {
  return JSON.parse(readFileSync(new URL("../../skills/references/dependencies.json", import.meta.url), "utf8"));
}

/** @param {string} path */
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

/** @param {string} path */
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

/**
 * Every regular file under a directory, by its path relative to `base` with `/` separators; links are not followed.
 * @param {string} base @param {string} directory @returns {string[]}
 */
function filesUnder(base, directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return filesUnder(base, path);
    return entry.isFile() ? [relative(base, path).split(sep).join("/")] : [];
  });
}

/**
 * The lock for the oh-my-openagent release installed beside the bridge, the one OpenCode loaded (`loaded`, the version
 * the bridge reported when it loaded it). It throws, so nothing is written, when the installed release is not the
 * loaded one, the package that ships its skills is not that release, the bridge's mapping describes another release
 * (whose gitHead is then unknown here), or none of the skills Thunderkit delegates to is installed.
 * @param {LockOptions} [options]
 */
export function projectLock({ loaded, omoPackage = require.resolve("oh-my-openagent/package.json"), registry = readRegistry(), mapping = readMapping(), now = () => new Date() } = {}) {
  const peer = registry.hosts[HOST];
  const pin = registry.ecosystems[peer];
  const identity = pin.provenance_root;
  const wrapper = readJson(omoPackage);
  const version = String(wrapper.version);
  if (wrapper.name !== pin.package) throw new Error(`${omoPackage} is not ${pin.package}'s package.json`);
  if (loaded !== undefined && version !== loaded) throw new Error(`${pin.package} ${version} is installed, but OpenCode loaded ${loaded}: restart OpenCode before locking`);
  // The skills ship in the identity package, which the registry expects at <root>/node_modules/<name>.
  const identityPath = createRequire(omoPackage).resolve(`${identity.identity_fields.name}/${identity.identity_file}`);
  const packageDir = dirname(identityPath);
  const suffix = sep + identity.identity_root.split("/").join(sep);
  if (!packageDir.endsWith(suffix)) throw new Error(`${pin.package}'s skills package is at ${packageDir}, not under a ${identity.identity_root} directory`);
  const document = readJson(identityPath);
  for (const [key, value] of Object.entries(identity.identity_fields)) {
    if (document[key] !== value) throw new Error(`${identityPath} has ${key} ${JSON.stringify(document[key])}, not ${JSON.stringify(value)}`);
  }
  if (document.version !== version) throw new Error(`${pin.package} ${version} loads ${document.name} ${document.version}: reinstall Thunderkit before locking`);
  if (version !== mapping.omo || !/^[0-9a-f]{40}$/.test(mapping.gitHead ?? "")) {
    throw new Error(`${pin.package} ${version} runs, but the bridge's mapping describes ${mapping.omo}: its gitHead is not known here, so no lock is written`);
  }
  const selectors = [...new Set(Object.values(registry.skills).flatMap((skill) => (skill.targets ?? []).filter((target) => target.ecosystem === peer).map((target) => target.selector)))].sort();
  /** @type {[string, string][]} */
  const files = [];
  /** @type {Record<string, number>} */
  const skills = {};
  /** @type {string[]} */
  const notInstalled = [];
  for (const selector of selectors) {
    const directory = join(packageDir, ...posix.dirname(identity.entrypoint_pattern.replace("<skill_name>", selector)).split("/"));
    let found;
    try {
      found = filesUnder(packageDir, directory);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") throw error;
      notInstalled.push(selector);
      continue;
    }
    skills[selector] = found.length;
    for (const path of found) files.push([path, sha256(join(packageDir, ...path.split("/")))]);
  }
  if (files.length === 0) throw new Error(`${pin.package} ${version} has none of the skills Thunderkit delegates to (${selectors.join(", ")})`);
  files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const lock = {
    schema_version: 2,
    host: HOST,
    peer,
    package: pin.package,
    channel: pin.channel,
    version,
    git_head: mapping.gitHead,
    registry_integrity: "",
    locked_at: now().toISOString().replace(/\.\d{3}Z$/, "Z"),
    root: packageDir.slice(0, -suffix.length),
    files: Object.fromEntries(files),
  };
  return { lock, skills, notInstalled };
}

/**
 * The directory a location's lock belongs in: its project's (the repository it is in), or outside a repository, where
 * OpenCode files the location under its global project, the location's own.
 * @param {Location} location
 */
export function projectDirectory(location) {
  return location.project !== undefined && location.project.id !== "global" ? location.project.directory : location.directory;
}

/**
 * Write a lock into a project's `.thunderkit` directory through a temporary file renamed into place, so a reader finds
 * the previous lock or the new one, never part of one.
 * @param {string} project @param {Record<string, unknown>} lock @returns {string} the lock's path
 */
export function writeLock(project, lock) {
  const path = join(project, ...LOCK_FILE.split("/"));
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(lock, null, 2)}\n`, { flag: "wx" });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  return path;
}

/**
 * Register Thunderkit's lock tool, a direct tool (outside Code Mode, where the model would not see it). Called with
 * `{ consent: true }` it writes the project's lock for the release OpenCode loaded (`projectLock`), replacing a stale
 * one, and answers what it recorded; any other call is refused with `NO_CONSENT` and writes nothing.
 * @param {{ location: Location, tool: { transform: (edit: (editor: { add: (tool: any) => void }) => void) => Promise<unknown> } }} ctx
 * @param {(message: string) => void} log
 * @param {LockOptions} [options]
 */
export async function registerLockTool(ctx, log, options = {}) {
  await ctx.tool.transform((editor) => {
    editor.add({
      name: "thunderkit_lock",
      description: `Record the oh-my-openagent release OpenCode loaded as this project's lock (${LOCK_FILE}), which Thunderkit's skills pass to their resolver: its version, its gitHead and the SHA-256 of every file of the oh-my-openagent skills Thunderkit delegates to. A stale lock is replaced. Call it only once the user has agreed, with {"consent": true}; without that it writes nothing.`,
      input: { type: "object", properties: { consent: { type: "boolean", description: "true once the user has agreed to record the lock; anything else writes nothing" } }, required: ["consent"] },
      options: { codemode: false },
      execute: async (/** @type {{ consent?: unknown } | undefined} */ input) => {
        if (input?.consent !== true) throw new Error(NO_CONSENT);
        const { lock, skills, notInstalled } = projectLock(options);
        const path = writeLock(projectDirectory(ctx.location), lock);
        const count = Object.keys(lock.files).length;
        log(`wrote the project's oh-my-openagent lock ${path}: ${lock.package} ${lock.version} (gitHead ${lock.git_head}), ${count} files of ${Object.keys(skills).length} skills`);
        return { content: JSON.stringify({ written: path, package: lock.package, version: lock.version, gitHead: lock.git_head, root: lock.root, files: count, skills, notInstalled }, null, 1) };
      },
    });
  });
}
