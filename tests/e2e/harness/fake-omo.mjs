// @ts-check
// A stand-in for an oh-my-openagent release with a hook kind no release has: a package named oh-my-openagent whose
// runtime returns the hooks of the real runtime it depends on (oh-my-opencode, at the same version) plus that kind.
// A local registry (`registry.mjs`) serves it in place of the real package.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The hook kind the stand-in adds. */
export const UNKNOWN_HOOK = "experimental.unknown.hook";

/**
 * Pack the stand-in under `dir` as release `version`; the manifest returned for the registry records `gitHead`.
 * @param {string} dir @param {{ version: string, gitHead?: string }} release
 * @returns {{ manifest: { name: string, version: string, [key: string]: unknown }, tarball: string }}
 */
export function packFakeOmo(dir, { version, gitHead }) {
  const root = join(dir, "fake-oh-my-openagent");
  mkdirSync(root, { recursive: true });
  const manifest = {
    name: "oh-my-openagent",
    version,
    type: "module",
    main: "./index.js",
    exports: { ".": "./index.js", "./package.json": "./package.json" },
    dependencies: { "oh-my-opencode": version },
  };
  writeFileSync(join(root, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(root, "index.js"), [
    "import { omoPlugin as runtime } from \"oh-my-opencode\";",
    "",
    "export async function omoPlugin(input) {",
    `  return { ...(await runtime(input)), ${JSON.stringify(UNKNOWN_HOOK)}: async () => {} };`,
    "}",
    "",
  ].join("\n"));
  const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", dir], { cwd: root, encoding: "utf8" }));
  return { manifest: { ...manifest, ...(gitHead === undefined ? {} : { gitHead }) }, tarball: join(dir, packed[0].filename) };
}
