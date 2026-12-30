// Serves the built web app (packages/web/dist) from the game server, so one process and one port
// can host the table screen (/), the phone controller (/play/) and the WebSocket (/ws).
import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, normalize, sep } from "node:path";

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

/**
 * The file inside `root` a URL path maps to, or null if it would leave `root`.
 * Paths ending in "/" map to that folder's index.html; "/play" is redirected by the caller.
 */
export function resolveStaticPath(root: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const relative = decoded.endsWith("/") ? `${decoded}index.html` : decoded;
  const full = normalize(join(root, relative));
  if (full !== root && !full.startsWith(root.endsWith(sep) ? root : root + sep)) return null;
  return full;
}

/** Handle a GET/HEAD request for a static file. Returns false if it isn't one (so the caller can 404). */
export async function serveStatic(root: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const url = req.url ?? "";
  const queryAt = url.indexOf("?");
  const path = queryAt === -1 ? url : url.slice(0, queryAt);
  if (path === "/play") {
    // Keep the query (e.g. ?code=WXYZ) so the join link still pre-fills the room code.
    // Only the query is echoed, so the Location always starts with /play/.
    const query = queryAt === -1 ? "" : url.slice(queryAt + 1);
    res.writeHead(301, { location: query === "" ? "/play/" : `/play/?${query}` });
    res.end();
    return true;
  }
  const file = resolveStaticPath(root, path);
  if (file === null) return false;
  try {
    if (!(await stat(file)).isFile()) return false;
    const body = await readFile(file);
    const hashed = file.includes(`${sep}assets${sep}`);
    res.writeHead(200, {
      "content-type": TYPES[extname(file)] ?? "application/octet-stream",
      "content-length": body.length,
      "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
    });
    res.end(req.method === "HEAD" ? undefined : body);
    return true;
  } catch {
    return false;
  }
}
