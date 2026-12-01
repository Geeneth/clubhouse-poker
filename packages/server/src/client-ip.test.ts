import { describe, expect, test } from "vitest";
import { clientIp, trustProxyFromEnv } from "./client-ip";

const req = (remoteAddress: string | undefined, headers: Record<string, string | string[]> = {}) => ({
  headers,
  socket: { remoteAddress },
});

describe("clientIp", () => {
  test("uses the socket address by default, ignoring X-Forwarded-For", () => {
    expect(clientIp(req("10.0.0.1", { "x-forwarded-for": "1.2.3.4" }), { trustProxy: false })).toBe("10.0.0.1");
  });

  test("with trustProxy, uses the first X-Forwarded-For entry", () => {
    expect(clientIp(req("10.0.0.1", { "x-forwarded-for": " 1.2.3.4 , 5.6.7.8" }), { trustProxy: true })).toBe("1.2.3.4");
    expect(clientIp(req("10.0.0.1", { "x-forwarded-for": ["9.9.9.9", "8.8.8.8"] }), { trustProxy: true })).toBe("9.9.9.9");
  });

  test("with trustProxy but no header, falls back to the socket address", () => {
    expect(clientIp(req("10.0.0.1"), { trustProxy: true })).toBe("10.0.0.1");
    expect(clientIp(req("10.0.0.1", { "x-forwarded-for": " , " }), { trustProxy: true })).toBe("10.0.0.1");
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
