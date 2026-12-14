// Holds thread rows and device targets, and turns publishes and registrations into APNs sends.
// Card content and alert decisions are upstream's (official.ts); this file is the plumbing.

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { isPermanentTokenFailure, type ApnsResult, type ApnsSender } from "./apns.ts";
import type { Publish } from "./awareness.ts";
import { needsRefresh, planDeliveries, type Delivery, type DeviceTarget } from "./delivery.ts";
import {
  isTerminalPhase,
  makeAggregateState,
  RelayDeviceRegistrationRequest,
  RelayLiveActivityRegistrationRequest,
  TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS,
  type RelayAgentActivityAggregateState,
  type RelayAgentActivityState,
} from "./official.ts";
import {
  cardText,
  endedAggregate,
  localizeAggregate,
  OTHER_APNS_ENVIRONMENT,
  type Locale,
} from "./overrides.ts";
import type { Store } from "./store.ts";

type ApnsEnvironment = "sandbox" | "production";
export type Log = (message: string, fields?: Record<string, unknown>) => void;

const tokenSuffix = (token: string): string => token.slice(-6);

// The app sends upstream's registration contracts; the JSON codec is how the route decodes them.
const decodeDeviceRegistration = Schema.decodeUnknownOption(
  Schema.toCodecJson(RelayDeviceRegistrationRequest),
);
const decodeLiveActivityRegistration = Schema.decodeUnknownOption(
  Schema.toCodecJson(RelayLiveActivityRegistrationRequest),
);

// A token becomes part of the APNs request path.
const apnsToken = (value: string | undefined): string | null =>
  value !== undefined && /^[0-9a-fA-F]{16,512}$/.test(value) ? value : null;

export class RegistrationInvalidError extends Error {}

/** Outcome of the APNs sends since the relay started, for `/healthz`. */
export interface DeliveryHealth {
  readonly lastOkAt: string | null;
  readonly lastFailedAt: string | null;
  /** Sends in a row that APNs did not accept; a token APNs retired is not counted. */
  readonly consecutiveFailures: number;
  readonly lastFailure: { readonly status: number; readonly reason: string | null } | null;
}

export class RelayCore {
  readonly #store: Store;
  readonly #apns: ApnsSender;
  readonly #environment: ApnsEnvironment;
  readonly #locale: Locale;
  readonly #now: () => number;
  readonly #log: Log;
  #queue: Promise<unknown> = Promise.resolve();
  #deliveryHealth: DeliveryHealth = {
    lastOkAt: null,
    lastFailedAt: null,
    consecutiveFailures: 0,
    lastFailure: null,
  };

  constructor(options: {
    readonly store: Store;
    readonly apns: ApnsSender;
    readonly apnsEnvironment?: ApnsEnvironment;
    readonly locale?: Locale;
    readonly now?: () => number;
    readonly log?: Log;
  }) {
    this.#store = options.store;
    this.#apns = options.apns;
    this.#environment = options.apnsEnvironment ?? "sandbox";
    this.#locale = options.locale ?? "en";
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? (() => {});
  }

  get rows(): Array<RelayAgentActivityState> {
    return [...this.#store.rows.values()];
  }

  #serial<A>(task: () => Promise<A>): Promise<A> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => {});
    return run;
  }

  #aggregate(
    terminalState: RelayAgentActivityState | null = null,
  ): RelayAgentActivityAggregateState | null {
    const aggregate = makeAggregateState({
      activeStates: this.rows,
      terminalState,
      nowMs: this.#now(),
    });
    return aggregate === null ? null : localizeAggregate(aggregate, this.#locale);
  }

  snapshot(): { readonly aggregate: RelayAgentActivityAggregateState | null } {
    return { aggregate: this.#aggregate() };
  }

  publish(publish: Publish): Promise<void> {
    const { threadId, state } = publish;
    return this.#serial(async () => {
      if (state) this.#store.rows.set(threadId, state);
      else this.#store.rows.delete(threadId);
      this.#store.save();
      this.#log("publish", { threadId, phase: state?.phase ?? null });
      const aggregate = this.#aggregate(state && isTerminalPhase(state) ? state : null);
      for (const target of this.#store.devices.values()) {
        await this.#deliver(target, { aggregate, state });
      }
    });
  }

  registerDevice(body: unknown): Promise<void> {
    return this.#serial(async () => {
      const registration = Option.getOrNull(decodeDeviceRegistration(body));
      if (registration === null) throw new RegistrationInvalidError("device registration");
      if (registration.platform !== "ios") throw new RegistrationInvalidError("platform");
      const { deviceId } = registration;
      const existing = this.#store.devices.get(deviceId);
      const pushToken = apnsToken(registration.pushToken);
      // A reinstall registers the same APNs token under a new device id.
      for (const other of this.#store.devices.values()) {
        if (other.deviceId !== deviceId && pushToken && other.pushToken === pushToken) {
          this.#store.devices.delete(other.deviceId);
        }
      }
      const target: DeviceTarget = {
        ...existing,
        deviceId,
        label: registration.label.slice(0, 120),
        appVersion: registration.appVersion?.slice(0, 40) ?? null,
        pushToken: pushToken ?? existing?.pushToken ?? null,
        preferences: registration.preferences,
        updatedAt: new Date(this.#now()).toISOString(),
      };
      this.#store.devices.set(deviceId, target);
      this.#store.save();
      this.#log("device registered", {
        deviceId,
        hasPushToken: target.pushToken !== null,
        preferences: target.preferences,
      });
      await this.#deliver(target, { aggregate: this.#aggregate(), state: null, replay: true });
    });
  }

  unregisterDevice(deviceId: string): Promise<void> {
    return this.#serial(async () => {
      if (this.#store.devices.delete(deviceId)) {
        this.#store.save();
        this.#log("device unregistered", { deviceId });
      }
    });
  }

  registerLiveActivity(body: unknown): Promise<void> {
    return this.#serial(async () => {
      const registration = Option.getOrNull(decodeLiveActivityRegistration(body));
      if (registration === null) throw new RegistrationInvalidError("live activity registration");
      const target = this.#store.devices.get(registration.deviceId);
      const activityPushToken = apnsToken(registration.activityPushToken);
      if (!target) throw new RegistrationInvalidError("unknown deviceId");
      if (!activityPushToken) throw new RegistrationInvalidError("activityPushToken");
      const nowIso = new Date(this.#now()).toISOString();
      if (target.activityPushToken !== activityPushToken) {
        target.activityPushToken = activityPushToken;
        target.armedAt = nowIso;
        target.lastAggregate = null;
        target.lastLiveActivityDeliveryAt = null;
      }
      target.updatedAt = nowIso;
      this.#store.save();
      this.#log("live activity registered", {
        deviceId: target.deviceId,
        token: tokenSuffix(activityPushToken),
      });
      await this.#deliver(target, { aggregate: this.#aggregate(), state: null, replay: true });
    });
  }

  /** Periodic: refreshes cards before they go stale, ends cards with nothing to show, prunes old rows. */
  sweep(options: { readonly refresh?: boolean } = {}): Promise<void> {
    const refresh = options.refresh ?? true;
    return this.#serial(async () => {
      const nowMs = this.#now();
      for (const [threadId, row] of this.#store.rows) {
        const updatedAtMs = Date.parse(row.updatedAt);
        if (
          isTerminalPhase(row) &&
          (Number.isNaN(updatedAtMs) ||
            nowMs - updatedAtMs > TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS)
        ) {
          this.#store.rows.delete(threadId);
          this.#store.save();
        }
      }
      const aggregate = this.#aggregate();
      for (const target of this.#store.devices.values()) {
        const token = target.activityPushToken;
        if (!token) continue;
        if (refresh && aggregate !== null && needsRefresh({ target, nowMs })) {
          await this.#send(target, { kind: "live_activity_update", token, aggregate, alert: null });
          continue;
        }
        await this.#deliver(target, { aggregate, state: null, replay: true });
      }
    });
  }

  async #deliver(
    target: DeviceTarget,
    input: {
      readonly aggregate: RelayAgentActivityAggregateState | null;
      readonly state: RelayAgentActivityState | null;
      readonly replay?: boolean;
    },
  ): Promise<void> {
    const deliveries = planDeliveries({
      target,
      aggregate: input.aggregate,
      state: input.state,
      nowMs: this.#now(),
      replay: input.replay === true,
      locale: this.#locale,
    });
    for (const delivery of deliveries) await this.#send(target, delivery);
  }

  #attempt(environment: ApnsEnvironment, delivery: Delivery): Promise<ApnsResult> {
    const nowMs = this.#now();
    switch (delivery.kind) {
      case "push_notification":
        return this.#apns.sendPushNotification({
          environment,
          token: delivery.token,
          notification: delivery.notification,
        });
      case "live_activity_end": {
        const aggregate = endedAggregate(nowMs, this.#locale);
        return this.#apns.sendLiveActivity({
          environment,
          token: delivery.token,
          event: "end",
          aggregate,
          text: cardText(aggregate, this.#locale),
          alert: delivery.alert,
          nowMs,
        });
      }
      case "live_activity_update":
        return this.#apns.sendLiveActivity({
          environment,
          token: delivery.token,
          event: "update",
          aggregate: delivery.aggregate,
          text: cardText(delivery.aggregate, this.#locale),
          alert: delivery.alert,
          nowMs,
        });
    }
  }

  async #send(target: DeviceTarget, delivery: Delivery): Promise<ApnsResult> {
    const preferred = target.apsEnvironment ?? this.#environment;
    let result = await this.#attempt(preferred, delivery);
    // overrides.ts #4
    if (!result.ok && result.status === 400 && result.reason === "BadDeviceToken") {
      const other = OTHER_APNS_ENVIRONMENT[preferred];
      const retry = await this.#attempt(other, delivery);
      if (retry.ok) {
        target.apsEnvironment = other;
        result = retry;
      }
    }
    const nowIso = new Date(this.#now()).toISOString();
    if (result.ok) {
      this.#deliveryHealth = { ...this.#deliveryHealth, lastOkAt: nowIso, consecutiveFailures: 0 };
    } else if (!isPermanentTokenFailure(result)) {
      this.#deliveryHealth = {
        ...this.#deliveryHealth,
        lastFailedAt: nowIso,
        consecutiveFailures: this.#deliveryHealth.consecutiveFailures + 1,
        lastFailure: { status: result.status, reason: result.reason ?? null },
      };
    }
    if (result.ok) {
      if (delivery.kind === "live_activity_update") {
        target.lastAggregate = delivery.aggregate;
        target.lastLiveActivityDeliveryAt = nowIso;
      } else if (delivery.kind === "live_activity_end") {
        this.#clearActivity(target);
      }
    } else if (isPermanentTokenFailure(result)) {
      if (delivery.kind === "push_notification") target.pushToken = null;
      else this.#clearActivity(target);
    }
    this.#store.save();
    this.#log("delivery", {
      deviceId: target.deviceId,
      kind: delivery.kind,
      token: tokenSuffix(delivery.token),
      alert: delivery.kind === "push_notification" || delivery.alert !== null,
      ok: result.ok,
      status: result.status,
      reason: result.reason ?? null,
      ...(result.retriedAfter ? { retriedAfter: result.retriedAfter } : {}),
    });
    return result;
  }

  deliveryHealth(): DeliveryHealth {
    return this.#deliveryHealth;
  }

  #clearActivity(target: DeviceTarget): void {
    target.activityPushToken = null;
    target.armedAt = null;
    target.lastAggregate = null;
    target.lastLiveActivityDeliveryAt = null;
  }
}
