// Which IP address a connection comes from (CLB-73), for per-IP limits.
import type { IncomingMessage } from "node:http";

export interface ClientIpOptions {
  /**
   * Trust the X-Forwarded-For header for the client's address. Turn this on only behind a proxy that
   * adds to the header (Render's does): without a proxy, any client can fake it.
   */
  readonly trustProxy: boolean;
  /**
   * How many trusted proxies sit in front of the server (default 1). Each proxy appends the address
   * it got the request from, so the client's address is this many entries from the right. Entries
   * further left were sent by the client itself and are never used, since anyone can fake them.
   */
  readonly proxyHops?: number;
}

/** Drop the "::ffff:" prefix Node puts on IPv4 addresses on a dual-stack socket, so both forms count as one. */
function normalise(ip: string): string {
  const trimmed = ip.trim();
  return trimmed.toLowerCase().startsWith("::ffff:") && trimmed.includes(".") ? trimmed.slice(7) : trimmed;
}

/**
 * The client's IP address for an incoming request (the WebSocket upgrade request). With trustProxy,
 * the X-Forwarded-For entry `proxyHops` from the right (the one the outermost trusted proxy added),
 * or the leftmost entry if there are fewer; otherwise the socket's remote address. Returns
 * "unknown" if neither is available, so such connections still share one limit.
 */
export function clientIp(
  req: Pick<IncomingMessage, "headers"> & { readonly socket: { readonly remoteAddress?: string | undefined } },
  options: ClientIpOptions,
): string {
  if (options.trustProxy) {
    const header = req.headers["x-forwarded-for"];
    const value = Array.isArray(header) ? header.join(",") : header;
    const entries = (value ?? "").split(",").map((e) => e.trim()).filter((e) => e !== "");
    const hops = Math.max(1, Math.floor(options.proxyHops ?? 1));
    const chosen = entries[Math.max(0, entries.length - hops)];
    if (chosen) return normalise(chosen);
  }
  const remote = req.socket.remoteAddress;
  return remote ? normalise(remote) : "unknown";
}

/**
 * Whether to trust X-Forwarded-For, from the environment: on when TRUST_PROXY is "1" or "true", or,
 * when TRUST_PROXY is unset, when running on Render (Render sets RENDER=true). Off otherwise.
 */
export function trustProxyFromEnv(env: Readonly<Record<string, string | undefined>>): boolean {
  const flag = env.TRUST_PROXY?.trim().toLowerCase();
  if (flag !== undefined && flag !== "") return flag === "1" || flag === "true";
  return env.RENDER?.trim().toLowerCase() === "true";
}

/**
 * How many trusted proxies are in front of the server, from TRUST_PROXY_HOPS (a whole number, at
 * least 1). Defaults to 1, one proxy as on Render, when unset or not a valid number.
 */
export function proxyHopsFromEnv(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env.TRUST_PROXY_HOPS?.trim();
  if (raw === undefined || !/^[0-9]+$/.test(raw)) return 1;
  const hops = Number(raw);
  return hops >= 1 ? hops : 1;
}
