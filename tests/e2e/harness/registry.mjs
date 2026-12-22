// @ts-check
// A local npm registry for installing an unpublished build: it serves the given package tarballs and forwards every
// other request to the public registry, so the build's own dependencies resolve as users get them.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";

/** @typedef {{ manifest: Record<string, unknown> & { name: string, version: string }, tarball: string }} Hosted */

/**
 * @param {{ port: number, packages: readonly Hosted[], upstream?: string }} options
 */
export async function startRegistry({ port, packages, upstream = "https://registry.npmjs.org" }) {
  const url = `http://127.0.0.1:${port}`;
  /** @type {string[]} */
  const requests = [];
  /** @type {Map<string, Buffer>} */
  const files = new Map();
  /** @type {Map<string, Record<string, unknown>>} */
  const documents = new Map();
  for (const { manifest, tarball } of packages) {
    const bytes = readFileSync(tarball);
    const file = `${manifest.name.split("/").at(-1)}-${manifest.version}.tgz`;
    files.set(`/${manifest.name}/-/${file}`, bytes);
    documents.set(`/${manifest.name}`, {
      name: manifest.name,
      "dist-tags": { latest: manifest.version },
      versions: {
        [manifest.version]: {
          ...manifest,
          dist: {
            tarball: `${url}/${manifest.name}/-/${file}`,
            shasum: createHash("sha1").update(bytes).digest("hex"),
            integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
          },
        },
      },
    });
  }
  const server = createServer(async (req, res) => {
    const path = decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/");
    requests.push(`${req.method} ${path}`);
    const document = documents.get(path);
    const bytes = files.get(path);
    if (document !== undefined || bytes !== undefined) {
      const body = bytes ?? Buffer.from(JSON.stringify(document));
      res.writeHead(200, { "content-type": bytes ? "application/octet-stream" : "application/json", "content-length": body.length });
      res.end(body);
      return;
    }
    try {
      const accept = req.headers.accept;
      const forwarded = await fetch(`${upstream}${req.url ?? "/"}`, { headers: accept ? { accept } : {} });
      const body = Buffer.from(await forwarded.arrayBuffer());
      res.writeHead(forwarded.status, { "content-type": forwarded.headers.get("content-type") ?? "application/octet-stream", "content-length": body.length });
      res.end(body);
    } catch (error) {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end(String(error));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(undefined));
  });
  return {
    url: `${url}/`,
    requests,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve(undefined));
    }),
  };
}
