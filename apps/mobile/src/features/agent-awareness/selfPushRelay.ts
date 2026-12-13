import Constants from "expo-constants";
import type {
  RelayAgentActivitySnapshotResponse,
  RelayDeviceRegistrationRequest,
  RelayLiveActivityRegistrationRequest,
  RelayOkResponse,
} from "@t3tools/contracts/relay";
import * as Schema from "effect/Schema";

/**
 * Self-build only: the agent-awareness relay is a self-hosted service
 * (selfbuild/push-relay) reached with a shared bearer secret instead of T3 Connect.
 */
export interface SelfPushRelayConfig {
  readonly urls: ReadonlyArray<string>;
  readonly token: string;
}

export const SELF_PUSH_RELAY_IDENTITY = "self-push-relay";

const REQUEST_TIMEOUT_MS = 5_000;

export function resolveSelfPushRelayConfig(
  extra: Record<string, unknown> | undefined = Constants.expoConfig?.extra,
): SelfPushRelayConfig | null {
  if (extra?.selfBuild !== true) return null;
  const relay = extra.selfPushRelay;
  if (typeof relay !== "object" || relay === null) return null;
  const { urls, token } = relay as { readonly urls?: unknown; readonly token?: unknown };
  if (!Array.isArray(urls) || typeof token !== "string" || token.trim().length === 0) return null;
  const validUrls = urls.filter(
    (url): url is string => typeof url === "string" && /^https?:\/\/[^/]/.test(url),
  );
  return validUrls.length > 0
    ? { urls: validUrls.map((url) => url.replace(/\/+$/, "")), token: token.trim() }
    : null;
}

export class SelfPushRelayRequestError extends Schema.TaggedError<SelfPushRelayRequestError>()(
  "SelfPushRelayRequestError",
  {
    path: Schema.String,
    status: Schema.NullOr(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.status === null
      ? `Self push relay is unreachable for ${this.path}.`
      : `Self push relay answered HTTP ${this.status} for ${this.path}.`;
  }
}

export interface SelfPushRelayClient {
  readonly registerDevice: (payload: RelayDeviceRegistrationRequest) => Promise<RelayOkResponse>;
  readonly unregisterDevice: (deviceId: string) => Promise<RelayOkResponse>;
  readonly registerLiveActivity: (
    payload: RelayLiveActivityRegistrationRequest,
  ) => Promise<RelayOkResponse>;
  readonly getAgentActivitySnapshot: () => Promise<RelayAgentActivitySnapshotResponse>;
}

export function makeSelfPushRelayClient(
  config: SelfPushRelayConfig,
  fetchImpl: typeof fetch = fetch,
): SelfPushRelayClient {
  // The address that last answered is tried first, so a phone away from the LAN does not
  // wait for the LAN address to time out on every call.
  let preferredIndex = 0;

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const order = [
      preferredIndex,
      ...config.urls.map((_, index) => index).filter((index) => index !== preferredIndex),
    ];
    let failure = new SelfPushRelayRequestError({ path, status: null });
    for (const index of order) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const response = await fetchImpl(`${config.urls[index]}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${config.token}`,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: controller.signal,
        });
        if (response.ok) {
          preferredIndex = index;
          return (await response.json()) as T;
        }
        failure = new SelfPushRelayRequestError({ path, status: response.status });
        // The relay itself refused; another address reaches the same relay.
        if (response.status < 500) break;
      } catch (cause) {
        failure = new SelfPushRelayRequestError({ path, status: null, cause });
      } finally {
        clearTimeout(timer);
      }
    }
    throw failure;
  }

  return {
    registerDevice: (payload) => request("POST", "/v1/devices", payload),
    unregisterDevice: (deviceId) =>
      request("DELETE", `/v1/devices/${encodeURIComponent(deviceId)}`),
    registerLiveActivity: (payload) => request("POST", "/v1/live-activities", payload),
    getAgentActivitySnapshot: () => request("GET", "/v1/agent-activity"),
  };
}
