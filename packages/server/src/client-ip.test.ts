import { describe, expect, test } from "vitest";
import { clientIp, proxyHopsFromEnv, trustProxyFromEnv } from "./client-ip";

const req = (remoteAddress: string | undefined, headers: Record<string, string | string[]> = {}) => ({
  headers,
  socket: { remoteAddress },
});

describe("clientIp", () => {
  test("uses the socket address by default, ignoring X-Forwarded-For", () => {
    expect(clientIp(req("10.0.0.1", { "x-forwarded-for": "1.2.3.4" }), { trustProxy: false })).toBe("10.0.0.1");
  });

  test("with trustProxy, uses the X-Forwarded-For entry the proxy added (the rightmost)", () => {
    expect(clientIp(req("10.0.0.1", { "x-forwarded-for": "1.2.3.4" }), { trustProxy: true })).toBe("1.2.3.4");
    expect(clientIp(req("10.0.0.1", { "x-forwarded-for": " 1.2.3.4 , 5.6.7.8" }), { trustProxy: true })).toBe("5.6.7.8");
    expect(clientIp(req("10.0.0.1", { "x-forwarded-for": ["9.9.9.9", "8.8.8.8"] }), { trustProxy: true })).toBe("8.8.8.8");
  });

  test("with trustProxy, a client-supplied leading entry can't change the address", () => {
    const real = "198.51.100.7";
    const ips = [1, 2, 3].map((n) =>
      clientIp(req("10.0.0.1", { "x-forwarded-for": `10.9.${n}.1, ${real}` }), { trustProxy: true }),
    );
    expect(ips).toEqual([real, real, real]);
    expect(clientIp(req("10.0.0.1", { "x-forwarded-for": `a, b, c, ${real}` }), { trustProxy: true })).toBe(real);
  });

  test("with proxyHops, counts that many entries from the right", () => {
    const header = { "x-forwarded-for": "6.6.6.6, 198.51.100.7, 172.16.0.5" };
    expect(clientIp(req("10.0.0.1", header), { trustProxy: true, proxyHops: 2 })).toBe("198.51.100.7");
    expect(clientIp(req("10.0.0.1", header), { trustProxy: true, proxyHops: 1 })).toBe("172.16.0.5");
    // Fewer entries than hops: every entry came from a trusted proxy, so the leftmost is the client.
    expect(clientIp(req("10.0.0.1", { "x-forwarded-for": "198.51.100.7" }), { trustProxy: true, proxyHops: 3 })).toBe(
      "198.51.100.7",
    );
  });

  test("with trustProxy but no header, falls back to the socket address", () => {
    expect(clientIp(req("10.0.0.1"), { trustProxy: true })).toBe("10.0.0.1");
    expect(clientIp(req("10.0.0.1", { "x-forwarded-for": " , " }), { trustProxy: true })).toBe("10.0.0.1");
    expect(clientIp(req("10.0.0.1", { "x-forwarded-for": "1.2.3.4, " }), { trustProxy: true })).toBe("1.2.3.4");
  });

  test("IPv4-mapped IPv6 addresses count as the IPv4 address", () => {
    expect(clientIp(req("::ffff:127.0.0.1"), { trustProxy: false })).toBe("127.0.0.1");
    expect(clientIp(req("::1"), { trustProxy: false })).toBe("::1");
  });

  test("no address at all is 'unknown'", () => {
    expect(clientIp(req(undefined), { trustProxy: false })).toBe("unknown");
  });
});

describe("trustProxyFromEnv", () => {
  test("off by default", () => expect(trustProxyFromEnv({})).toBe(false));
  test("on when running on Render", () => expect(trustProxyFromEnv({ RENDER: "true" })).toBe(true));
  test("TRUST_PROXY turns it on or off explicitly", () => {
    expect(trustProxyFromEnv({ TRUST_PROXY: "1" })).toBe(true);
    expect(trustProxyFromEnv({ TRUST_PROXY: "true" })).toBe(true);
    expect(trustProxyFromEnv({ TRUST_PROXY: "false", RENDER: "true" })).toBe(false);
  });
});

describe("proxyHopsFromEnv", () => {
  test("1 by default", () => expect(proxyHopsFromEnv({})).toBe(1));
  test("reads TRUST_PROXY_HOPS", () => expect(proxyHopsFromEnv({ TRUST_PROXY_HOPS: " 2 " })).toBe(2));
  test("invalid values fall back to 1", () => {
    for (const v of ["0", "-1", "abc", "1.5", ""]) expect(proxyHopsFromEnv({ TRUST_PROXY_HOPS: v })).toBe(1);
  });
});
