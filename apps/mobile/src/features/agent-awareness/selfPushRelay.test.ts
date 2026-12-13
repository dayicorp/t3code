import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("expo-constants", () => ({ default: { expoConfig: { extra: {} } } }));

import { makeSelfPushRelayClient, resolveSelfPushRelayConfig } from "./selfPushRelay";

const config = { urls: ["http://lan.test:3774", "https://remote.test/t3push"], token: "secret" };

const ok = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));

describe("resolveSelfPushRelayConfig", () => {
  it("is null outside a self build or without a relay", () => {
    expect(resolveSelfPushRelayConfig({ selfPushRelay: config })).toBeNull();
    expect(resolveSelfPushRelayConfig({ selfBuild: true })).toBeNull();
    expect(
      resolveSelfPushRelayConfig({ selfBuild: true, selfPushRelay: { urls: [], token: "x" } }),
    ).toBeNull();
    expect(
      resolveSelfPushRelayConfig({
        selfBuild: true,
        selfPushRelay: { urls: ["ftp://x"], token: "x" },
      }),
    ).toBeNull();
  });

  it("keeps http(s) addresses and trims trailing slashes", () => {
    expect(
      resolveSelfPushRelayConfig({
        selfBuild: true,
        selfPushRelay: {
          urls: ["http://lan.test:3774/", 5, "https://remote.test/t3push"],
          token: " secret ",
        },
      }),
    ).toEqual(config);
  });
});

describe("makeSelfPushRelayClient", () => {
  it("sends the bearer secret and the payload", async () => {
    const fetchImpl = vi.fn((_url: RequestInfo | URL, _init?: RequestInit) => ok({ ok: true }));
    const client = makeSelfPushRelayClient(config, fetchImpl as typeof fetch);
    await client.registerLiveActivity({ deviceId: "device-1", activityPushToken: "abcd" } as never);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("http://lan.test:3774/v1/live-activities");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
    expect(JSON.parse(String(init?.body))).toEqual({
      deviceId: "device-1",
      activityPushToken: "abcd",
    });
  });

  it("falls back to the next address and then prefers the one that answered", async () => {
    const fetchImpl = vi.fn((url: RequestInfo | URL, _init?: RequestInit) =>
      String(url).startsWith("http://lan.test")
        ? Promise.reject(new TypeError("Network request failed"))
        : ok({ aggregate: null }),
    );
    const client = makeSelfPushRelayClient(config, fetchImpl as typeof fetch);
    await expect(client.getAgentActivitySnapshot()).resolves.toEqual({ aggregate: null });
    await client.getAgentActivitySnapshot();
    expect(fetchImpl.mock.calls.map((call) => String(call[0]))).toEqual([
      "http://lan.test:3774/v1/agent-activity",
      "https://remote.test/t3push/v1/agent-activity",
      "https://remote.test/t3push/v1/agent-activity",
    ]);
  });

  it("stops at a refusal from the relay itself", async () => {
    const fetchImpl = vi.fn((_url: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(new Response("{}", { status: 401 })),
    );
    const client = makeSelfPushRelayClient(config, fetchImpl as typeof fetch);
    await expect(client.unregisterDevice("device 1")).rejects.toMatchObject({ status: 401 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0]![0])).toBe("http://lan.test:3774/v1/devices/device%201");
  });
});
