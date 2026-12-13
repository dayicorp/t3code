import * as Effect from "effect/Effect";
import { AppState } from "react-native";

import { requestAgentNotificationPermission } from "./notificationPermissions";
import { resolveSelfPushRelayConfig, SELF_PUSH_RELAY_IDENTITY } from "./selfPushRelay";

/**
 * Self build only: device and Live Activity registration goes to the self-hosted relay
 * (selfbuild/push-relay) instead of T3 Connect. Everything here is inert in other builds.
 */
const config = resolveSelfPushRelayConfig();

/** Stands in for the cloud relay's config; null outside a self build with a relay. */
export const selfPushRelaySession: { readonly url: string } | null = config
  ? { url: config.urls.join(",") }
  : null;

let notificationPermissionRequested = false;

function requestNotificationPermissionOnce(onGranted: () => void): void {
  if (notificationPermissionRequested) return;
  notificationPermissionRequested = true;
  const request = () => {
    void Effect.runPromise(requestAgentNotificationPermission).then(
      (permission) => {
        if (permission.type === "granted") onGranted();
      },
      () => {
        notificationPermissionRequested = false;
      },
    );
  };
  if (AppState.currentState === "active") {
    request();
    return;
  }
  const subscription = AppState.addEventListener("change", (state) => {
    if (state !== "active") return;
    subscription.remove();
    request();
  });
}

/**
 * A self build has no cloud account: the relay's bearer secret is its session. Installs that
 * session through `setTokenProvider` and asks for notification permission once the app is
 * active. Returns false when no self-hosted relay is configured.
 */
export function activateSelfPushRelaySession(hooks: {
  readonly setTokenProvider: (provider: () => Promise<string | null>, identity: string) => void;
  readonly onNotificationsGranted: () => void;
}): boolean {
  if (!config) return false;
  const { token } = config;
  hooks.setTokenProvider(() => Promise.resolve(token), SELF_PUSH_RELAY_IDENTITY);
  requestNotificationPermissionOnce(hooks.onNotificationsGranted);
  return true;
}
