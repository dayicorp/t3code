import { ManagedRelay } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  makeSelfPushRelayClient,
  resolveSelfPushRelayConfig,
  SelfPushRelayRequestError,
} from "./selfPushRelay";

const config = resolveSelfPushRelayConfig();
const client = config ? makeSelfPushRelayClient(config) : null;

type ManagedRelayService = ManagedRelay.ManagedRelayClient["Service"];
type ManagedRelayRequestAction = ManagedRelay.ManagedRelayRequestFailedError["action"];

const isSelfPushRelayRequestError = Schema.is(SelfPushRelayRequestError);

const viaSelfPushRelay = <A>(action: ManagedRelayRequestAction, send: () => Promise<A>) =>
  Effect.tryPromise({
    try: send,
    catch: (cause) =>
      new ManagedRelay.ManagedRelayRequestFailedError({
        action,
        cause,
        ...(isSelfPushRelayRequestError(cause) && cause.status !== null
          ? { status: cause.status }
          : { transportFailed: true }),
      }),
  });

/**
 * Wraps the managed relay client so the four mobile registration calls reach the self-hosted
 * relay. Returns `official` unchanged when no self-hosted relay is configured.
 */
export const layerSelfPushRelay = <E, R>(
  official: Layer.Layer<ManagedRelay.ManagedRelayClient, E, R>,
): Layer.Layer<ManagedRelay.ManagedRelayClient, E, R> => {
  if (!client) return official;
  const registerDevice: ManagedRelayService["registerDevice"] = Effect.fn(
    "selfPushRelay.registerDevice",
  )(function* (input) {
    return yield* viaSelfPushRelay("register relay mobile device", () =>
      client.registerDevice(input.payload),
    );
  });
  const unregisterDevice: ManagedRelayService["unregisterDevice"] = Effect.fn(
    "selfPushRelay.unregisterDevice",
  )(function* (input) {
    return yield* viaSelfPushRelay("unregister relay mobile device", () =>
      client.unregisterDevice(input.deviceId),
    );
  });
  const registerLiveActivity: ManagedRelayService["registerLiveActivity"] = Effect.fn(
    "selfPushRelay.registerLiveActivity",
  )(function* (input) {
    return yield* viaSelfPushRelay("register relay live activity", () =>
      client.registerLiveActivity(input.payload),
    );
  });
  const getAgentActivitySnapshot: ManagedRelayService["getAgentActivitySnapshot"] = Effect.fn(
    "selfPushRelay.getAgentActivitySnapshot",
  )(function* () {
    return yield* viaSelfPushRelay("read relay agent activity snapshot", () =>
      client.getAgentActivitySnapshot(),
    );
  });
  return Layer.effect(
    ManagedRelay.ManagedRelayClient,
    ManagedRelay.ManagedRelayClient.pipe(
      Effect.map((managed) =>
        ManagedRelay.ManagedRelayClient.of({
          ...managed,
          registerDevice,
          unregisterDevice,
          registerLiveActivity,
          getAgentActivitySnapshot,
        }),
      ),
    ),
  ).pipe(Layer.provide(official));
};
