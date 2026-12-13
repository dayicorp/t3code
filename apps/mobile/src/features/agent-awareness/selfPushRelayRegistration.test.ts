import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const appState = vi.hoisted(() => ({
  currentState: "active",
  listeners: [] as Array<(state: string) => void>,
}));
const permission = vi.hoisted(() => ({ type: "granted" as "granted" | "denied", requests: 0 }));

vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return appState.currentState;
    },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      appState.listeners.push(listener);
      return {
        remove: () => {
          appState.listeners = appState.listeners.filter((entry) => entry !== listener);
        },
      };
    },
  },
}));

vi.mock("./notificationPermissions", async () => {
  const { sync } = await import("effect/Effect");
  return {
    requestAgentNotificationPermission: sync(() => {
      permission.requests += 1;
      return permission.type === "granted"
        ? { type: "granted" }
        : { type: "denied", canAskAgain: false };
    }),
  };
});

const RELAY_ENV = {
  urls: "EXPO_PUBLIC_T3_SELF_PUSH_RELAY_URLS",
  token: "EXPO_PUBLIC_T3_SELF_PUSH_RELAY_TOKEN",
} as const;

function configureRelay(configured: boolean): void {
  if (configured) {
    process.env[RELAY_ENV.urls] = "http://lan.test:3774/,https://remote.test/t3push";
    process.env[RELAY_ENV.token] = "relay-secret";
  } else {
    delete process.env[RELAY_ENV.urls];
    delete process.env[RELAY_ENV.token];
  }
}

// Lets the settled permission request reach its `then` callback.
const flushMicrotasks = async () => {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
};

beforeEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
  appState.currentState = "active";
  appState.listeners = [];
  permission.type = "granted";
  permission.requests = 0;
  configureRelay(false);
});

describe("self push relay session", () => {
  it("stays inert without a configured relay", async () => {
    const registration = await import("./selfPushRelayRegistration");
    const setTokenProvider = vi.fn();
    expect(registration.selfPushRelaySession).toBeNull();
    expect(
      registration.activateSelfPushRelaySession({
        setTokenProvider,
        onNotificationsGranted: vi.fn(),
      }),
    ).toBe(false);
    expect(setTokenProvider).not.toHaveBeenCalled();
  });

  it("installs the relay secret as the session and registers once permission is granted", async () => {
    configureRelay(true);
    const registration = await import("./selfPushRelayRegistration");
    const setTokenProvider = vi.fn();
    const onNotificationsGranted = vi.fn();
    expect(registration.selfPushRelaySession).toEqual({
      url: "http://lan.test:3774,https://remote.test/t3push",
    });
    expect(
      registration.activateSelfPushRelaySession({ setTokenProvider, onNotificationsGranted }),
    ).toBe(true);
    const [provider, identity] = setTokenProvider.mock.calls[0]!;
    await expect(provider()).resolves.toBe("relay-secret");
    expect(identity).toBe("self-push-relay");
    await vi.waitFor(() => expect(onNotificationsGranted).toHaveBeenCalledTimes(1));

    registration.activateSelfPushRelaySession({ setTokenProvider, onNotificationsGranted });
    await flushMicrotasks();
    expect(permission.requests).toBe(1);
    expect(onNotificationsGranted).toHaveBeenCalledTimes(1);
  });

  it("waits for the app to become active and skips registration when permission is denied", async () => {
    configureRelay(true);
    appState.currentState = "background";
    permission.type = "denied";
    const registration = await import("./selfPushRelayRegistration");
    const onNotificationsGranted = vi.fn();
    registration.activateSelfPushRelaySession({
      setTokenProvider: vi.fn(),
      onNotificationsGranted,
    });
    expect(permission.requests).toBe(0);
    expect(appState.listeners).toHaveLength(1);
    appState.listeners[0]!("active");
    await vi.waitFor(() => expect(permission.requests).toBe(1));
    await flushMicrotasks();
    expect(appState.listeners).toHaveLength(0);
    expect(onNotificationsGranted).not.toHaveBeenCalled();
  });
});

describe("self push relay layer", () => {
  const official = ManagedRelay.ManagedRelayClient.of({
    relayUrl: "http://relay.invalid",
    registerDevice: () => Effect.succeed({ ok: true as const }),
    listDevices: () => Effect.succeed([]),
  } as unknown as ManagedRelay.ManagedRelayClient["Service"]);
  const officialLayer = Layer.succeed(ManagedRelay.ManagedRelayClient, official);

  const loadLayer = Effect.promise(() => import("./selfPushRelayLayer"));

  effectIt.effect("returns the official layer untouched without a configured relay", () =>
    Effect.gen(function* () {
      const { layerSelfPushRelay } = yield* loadLayer;
      expect(layerSelfPushRelay(officialLayer)).toBe(officialLayer);
    }),
  );

  effectIt.effect("sends the four mobile registration calls to the relay and keeps the rest", () =>
    Effect.gen(function* () {
      configureRelay(true);
      const fetchMock = vi.fn((_url: RequestInfo | URL, _init?: RequestInit) =>
        Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 })),
      );
      vi.stubGlobal("fetch", fetchMock);
      const { layerSelfPushRelay } = yield* loadLayer;
      const client = yield* ManagedRelay.ManagedRelayClient.pipe(
        Effect.provide(layerSelfPushRelay(officialLayer)),
      );

      expect(client.listDevices).toBe(official.listDevices);
      yield* client.registerDevice({
        clerkToken: "ignored",
        payload: { deviceId: "device-1" } as never,
      });
      yield* client.unregisterDevice({ clerkToken: "ignored", deviceId: "d 1" });
      yield* client.registerLiveActivity({
        clerkToken: "ignored",
        payload: { deviceId: "device-1", activityPushToken: "abcd" } as never,
      });
      yield* client.getAgentActivitySnapshot({ clerkToken: "ignored" });
      expect(fetchMock.mock.calls.map(([url, init]) => `${init?.method} ${String(url)}`)).toEqual([
        "POST http://lan.test:3774/v1/devices",
        "DELETE http://lan.test:3774/v1/devices/d%201",
        "POST http://lan.test:3774/v1/live-activities",
        "GET http://lan.test:3774/v1/agent-activity",
      ]);
      expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).get("authorization")).toBe(
        "Bearer relay-secret",
      );
    }),
  );

  effectIt.effect("reports a refusal as the managed relay's request failure", () =>
    Effect.gen(function* () {
      configureRelay(true);
      vi.stubGlobal(
        "fetch",
        vi.fn(() => Promise.resolve(new Response("{}", { status: 401 }))),
      );
      const { layerSelfPushRelay } = yield* loadLayer;
      const client = yield* ManagedRelay.ManagedRelayClient.pipe(
        Effect.provide(layerSelfPushRelay(officialLayer)),
      );
      const failure = yield* client
        .registerDevice({ clerkToken: "ignored", payload: { deviceId: "device-1" } as never })
        .pipe(Effect.flip);
      expect(failure).toMatchObject({
        _tag: "ManagedRelayRequestFailedError",
        action: "register relay mobile device",
        status: 401,
      });
    }),
  );
});
