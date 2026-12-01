// Which IP address a connection comes from (CLB-73), for per-IP limits.
import type { IncomingMessage } from "node:http";

export interface ClientIpOptions {
  /**
   * Trust the X-Forwarded-For header and use its first entry as the client's address. Turn this on
   * only behind a proxy that sets the header (Render does): without a proxy, any client can fake it.
   */
  readonly trustProxy: boolean;
}

/** Drop the "::ffff:" prefix Node puts on IPv4 addresses on a dual-stack socket, so both forms count as one. */
function normalise(ip: string): string {
  const trimmed = ip.trim();
  return trimmed.toLowerCase().startsWith("::ffff:") && trimmed.includes(".") ? trimmed.slice(7) : trimmed;
}

/**
 * The client's IP address for an incoming request (the WebSocket upgrade request). With trustProxy,
 * the first X-Forwarded-For entry if there is one; otherwise the socket's remote address. Returns
 * "unknown" if neither is available, so such connections still share one limit.
 */
export function clientIp(
  req: Pick<IncomingMessage, "headers"> & { readonly socket: { readonly remoteAddress?: string | undefined } },
  options: ClientIpOptions,
): string {
  if (options.trustProxy) {
    const header = req.headers["x-forwarded-for"];
    const value = Array.isArray(header) ? header[0] : header;
    const first = value?.split(",")[0]?.trim();
    if (first) return normalise(first);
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
