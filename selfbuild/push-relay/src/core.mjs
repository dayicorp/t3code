// Holds thread rows and device targets, and turns publishes and registrations into APNs sends.

import { isPermanentTokenFailure } from "./apns.mjs";
import {
  isTerminalPhase,
  makeAggregateState,
  makeEndedAggregate,
  TERMINAL_DISPLAY_TTL_MS,
} from "./aggregate.mjs";
import { toMs } from "./awareness.mjs";
import { needsRefresh, planDeliveries } from "./delivery.mjs";

const OTHER_ENVIRONMENT = { sandbox: "production", production: "sandbox" };
const tokenSuffix = (token) => String(token).slice(-6);

function cleanPreferences(input) {
  const flag = (value, fallback) => (typeof value === "boolean" ? value : fallback);
  return {
    liveActivitiesEnabled: flag(input?.liveActivitiesEnabled, true),
    notificationsEnabled: flag(input?.notificationsEnabled, false),
    notifyOnApproval: flag(input?.notifyOnApproval, true),
    notifyOnInput: flag(input?.notifyOnInput, true),
    notifyOnCompletion: flag(input?.notifyOnCompletion, true),
    notifyOnFailure: flag(input?.notifyOnFailure, true),
  };
}

const optionalToken = (value) =>
  typeof value === "string" && /^[0-9a-fA-F]{16,512}$/.test(value.trim()) ? value.trim() : null;

export class RegistrationInvalidError extends Error {}

export class RelayCore {
  #store;
  #apns;
  #environment;
  #remoteStart;
  #now;
  #log;
  #queue = Promise.resolve();

  constructor({
    store,
    apns,
    apnsEnvironment = "sandbox",
    remoteStart = false,
    now = Date.now,
    log = () => {},
  }) {
    this.#store = store;
    this.#apns = apns;
    this.#environment = apnsEnvironment;
    this.#remoteStart = remoteStart;
    this.#now = now;
    this.#log = log;
  }

  get rows() {
    return [...this.#store.rows.values()];
  }

  #serial(task) {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => {});
    return run;
  }

  #aggregate(terminalState = null) {
    return makeAggregateState({ states: this.rows, terminalState, nowMs: this.#now() });
  }

  snapshot() {
    return { aggregate: this.#aggregate() };
  }

  publish({ threadId, state }) {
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

  registerDevice(payload) {
    return this.#serial(async () => {
      const deviceId = typeof payload?.deviceId === "string" ? payload.deviceId.trim() : "";
      if (!/^[A-Za-z0-9._:-]{8,128}$/.test(deviceId))
        throw new RegistrationInvalidError("deviceId");
      if (payload.platform !== undefined && payload.platform !== "ios") {
        throw new RegistrationInvalidError("platform");
      }
      const existing = this.#store.devices.get(deviceId);
      const pushToken = optionalToken(payload.pushToken);
      const pushToStartToken = optionalToken(payload.pushToStartToken);
      // A reinstall registers the same APNs token under a new device id.
      for (const other of this.#store.devices.values()) {
        if (other.deviceId !== deviceId && pushToken && other.pushToken === pushToken) {
          this.#store.devices.delete(other.deviceId);
        }
      }
      const target = {
        ...existing,
        deviceId,
        label: String(payload.label ?? existing?.label ?? "iOS device").slice(0, 120),
        appVersion: typeof payload.appVersion === "string" ? payload.appVersion.slice(0, 40) : null,
        pushToken: pushToken ?? existing?.pushToken ?? null,
        pushToStartToken: pushToStartToken ?? existing?.pushToStartToken ?? null,
        preferences: cleanPreferences(payload.preferences),
        updatedAt: new Date(this.#now()).toISOString(),
      };
      this.#store.devices.set(deviceId, target);
      this.#store.save();
      this.#log("device registered", {
        deviceId,
        hasPushToken: target.pushToken !== null,
        hasPushToStartToken: target.pushToStartToken !== null,
        preferences: target.preferences,
      });
      await this.#deliver(target, { aggregate: this.#aggregate(), state: null, replay: true });
    });
  }

  unregisterDevice(deviceId) {
    return this.#serial(async () => {
      if (this.#store.devices.delete(deviceId)) {
        this.#store.save();
        this.#log("device unregistered", { deviceId });
      }
    });
  }

  registerLiveActivity(payload) {
    return this.#serial(async () => {
      const target = this.#store.devices.get(payload?.deviceId);
      const activityPushToken = optionalToken(payload?.activityPushToken);
      if (!target) throw new RegistrationInvalidError("unknown deviceId");
      if (!activityPushToken) throw new RegistrationInvalidError("activityPushToken");
      const nowIso = new Date(this.#now()).toISOString();
      if (target.activityPushToken !== activityPushToken) {
        target.activityPushToken = activityPushToken;
        target.armedAt = nowIso;
        target.lastAggregate = null;
        target.lastLiveActivityDeliveryAt = null;
        target.remoteStartQueuedAt = null;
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
  sweep({ refresh = true } = {}) {
    return this.#serial(async () => {
      const nowMs = this.#now();
      for (const [threadId, row] of this.#store.rows) {
        const updatedAtMs = toMs(row.updatedAt);
        if (
          isTerminalPhase(row) &&
          (updatedAtMs === null || nowMs - updatedAtMs > TERMINAL_DISPLAY_TTL_MS)
        ) {
          this.#store.rows.delete(threadId);
          this.#store.save();
        }
      }
      const aggregate = this.#aggregate();
      for (const target of this.#store.devices.values()) {
        if (!target.activityPushToken) continue;
        if (refresh && aggregate !== null && needsRefresh({ target, nowMs })) {
          await this.#send(target, {
            kind: "live_activity_update",
            token: target.activityPushToken,
            aggregate,
            alert: null,
          });
          continue;
        }
        await this.#deliver(target, { aggregate, state: null, replay: true });
      }
    });
  }

  async #deliver(target, { aggregate, state, replay = false }) {
    const preferences = target.preferences ?? null;
    const deliveries = planDeliveries({
      target,
      aggregate: preferences?.liveActivitiesEnabled === false ? null : aggregate,
      state: preferences?.notificationsEnabled === true ? state : null,
      nowMs: this.#now(),
      replay,
      remoteStart: this.#remoteStart,
    });
    for (const delivery of deliveries) await this.#send(target, delivery);
  }

  async #attempt(environment, delivery) {
    const nowMs = this.#now();
    switch (delivery.kind) {
      case "push_notification":
        return this.#apns.sendPushNotification({
          environment,
          token: delivery.token,
          notification: delivery.notification,
        });
      case "live_activity_start":
        return this.#apns.sendLiveActivity({
          environment,
          token: delivery.token,
          event: "start",
          aggregate: delivery.aggregate,
          alert: { title: delivery.aggregate.title, body: delivery.aggregate.subtitle },
          nowMs,
        });
      case "live_activity_end":
        return this.#apns.sendLiveActivity({
          environment,
          token: delivery.token,
          event: "end",
          aggregate: delivery.aggregate ?? makeEndedAggregate(nowMs),
          alert: delivery.alert ?? null,
          nowMs,
        });
      default:
        return this.#apns.sendLiveActivity({
          environment,
          token: delivery.token,
          event: "update",
          aggregate: delivery.aggregate,
          alert: delivery.alert ?? null,
          nowMs,
        });
    }
  }

  async #send(target, delivery) {
    const preferred = target.apsEnvironment ?? this.#environment;
    let result = await this.#attempt(preferred, delivery);
    // A token minted for the other APNs environment is rejected as BadDeviceToken.
    if (!result.ok && result.status === 400 && result.reason === "BadDeviceToken") {
      const other = OTHER_ENVIRONMENT[preferred];
      const retry = await this.#attempt(other, delivery);
      if (retry.ok) {
        target.apsEnvironment = other;
        result = retry;
      }
    }
    const nowIso = new Date(this.#now()).toISOString();
    if (result.ok) {
      if (delivery.kind === "live_activity_update") {
        target.lastAggregate = delivery.aggregate;
        target.lastLiveActivityDeliveryAt = nowIso;
      } else if (delivery.kind === "live_activity_end") {
        this.#clearActivity(target);
      } else if (delivery.kind === "live_activity_start") {
        target.remoteStartQueuedAt = nowIso;
      }
    } else if (isPermanentTokenFailure(result)) {
      if (delivery.kind === "push_notification") target.pushToken = null;
      else if (delivery.kind === "live_activity_start") target.pushToStartToken = null;
      else this.#clearActivity(target);
    }
    this.#store.save();
    this.#log("delivery", {
      deviceId: target.deviceId,
      kind: delivery.kind,
      token: tokenSuffix(delivery.token),
      alert: Boolean(delivery.alert ?? delivery.notification),
      ok: result.ok,
      status: result.status,
      reason: result.reason ?? null,
    });
    return result;
  }

  #clearActivity(target) {
    target.activityPushToken = null;
    target.armedAt = null;
    target.lastAggregate = null;
    target.lastLiveActivityDeliveryAt = null;
  }
}
