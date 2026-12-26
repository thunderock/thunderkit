// @ts-check
// OpenCode 1.x and OpenCode 2 name some native tools and their inputs differently. One map holds the differences;
// permission rules, permission requests, tool hooks and the tools that replace native ones each read it in their
// direction.

/**
 * A model reference's variant as OpenCode 1.x named it: OpenCode 2 names a model run without a variant `default`,
 * where OpenCode 1.x named none, so `default` is no variant.
 * @param {unknown} variant
 * @returns {string | undefined}
 */
export const v1Variant = (variant) => (typeof variant === "string" && variant !== "default" ? variant : undefined);

/**
 * OpenCode 2's native tools whose OpenCode 1.x name or input fields differ, by OpenCode 2 name: `v1` is the 1.x tool
 * and permission name, `fields` maps 1.x input fields to OpenCode 2's. oh-my-openagent's own `task` tool keeps the
 * 1.x name `task` (`kept`), so 1.x rules and requests for `task` also mean that tool; while it is registered it
 * replaces `subagent`, as it replaced 1.x's native `task` (`renamedTools`). `patch` takes `patchText`, as 1.x's
 * `apply_patch` did, so only its name differs.
 * @type {Record<string, { v1?: string, kept?: boolean, fields?: Record<string, string> }>}
 */
const NATIVE = {
  shell: { v1: "bash" },
  subagent: { v1: "task", kept: true, fields: { subagent_type: "agent" } },
  patch: { v1: "apply_patch" },
  read: { fields: { filePath: "path" } },
  write: { fields: { filePath: "path" } },
  edit: { fields: { filePath: "path" } },
};

/** @param {string} name a 1.x tool or permission name */
const renamedFrom = (name) => Object.entries(NATIVE).filter(([, native]) => native.v1 === name);

/**
 * The OpenCode 2 permission actions a 1.x permission name covers: the renamed tool's, and the 1.x name itself where
 * a tool keeps it.
 * @param {string} name
 * @returns {string[]}
 */
export function v2Actions(name) {
  const renamed = renamedFrom(name);
  if (renamed.length === 0) return [name];
  return [...renamed.map(([id]) => id), ...(renamed.some(([, native]) => native.kept) ? [name] : [])];
}

/**
 * The OpenCode 2 action a 1.x permission request asks under. A request comes from a tool of oh-my-openagent's own, so
 * a 1.x name that a tool keeps stays that tool's.
 * @param {string} name
 */
export function v2Action(name) {
  const [renamed] = renamedFrom(name);
  return renamed === undefined || renamed[1].kept ? name : renamed[0];
}

/**
 * The 1.x name of the tool OpenCode 2 calls `id`.
 * @param {string} id
 */
export const v1Tool = (id) => NATIVE[id]?.v1 ?? id;

/**
 * The OpenCode 2 native tools renamed from a 1.x tool name (1.x's `task` is `subagent`); a tool registered under the
 * 1.x name replaces them, as it replaced the 1.x native tool of its name.
 * @param {string} name
 * @returns {string[]}
 */
export const renamedTools = (name) => renamedFrom(name).map(([id]) => id);

/**
 * Rename an object's keys; keys the map does not name stay.
 * @param {Record<string, unknown>} value @param {Record<string, string>} names
 */
const renamed = (value, names) => Object.fromEntries(Object.entries(value).map(([key, item]) => [names[key] ?? key, item]));

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * A tool call's OpenCode 2 input with the field names the 1.x tool used.
 * @param {string} id @param {unknown} input
 */
export function v1Args(id, input) {
  const fields = NATIVE[id]?.fields;
  if (fields === undefined || !isRecord(input)) return input;
  return renamed(input, Object.fromEntries(Object.entries(fields).map(([v1, v2]) => [v2, v1])));
}

/**
 * 1.x arguments back as the OpenCode 2 tool's input.
 * @param {string} id @param {unknown} args
 */
export function v2Input(id, args) {
  const fields = NATIVE[id]?.fields;
  if (fields === undefined || !isRecord(args)) return args;
  return renamed(args, fields);
}
