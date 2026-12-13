// Chooses what to send to one device for a publish.
// Ported from infra/relay/src/agentActivity/ApnsDeliveries.ts (chooseDelivery, sendForTarget).

import { toMs } from "./awareness.mjs";
import {
  aggregateNeedsAttention,
  alertForAttentionTransition,
  alertForNewlyTerminal,
  alertForTerminalAggregate,
  notificationForState,
  rowPhasesChanged,
  shouldAlertForState,
} from "./aggregate.mjs";

export const MIN_LIVE_ACTIVITY_UPDATE_INTERVAL_MS = 15_000;
export const FRESHLY_ARMED_GRACE_MS = 2 * 60 * 1_000;
// iOS marks the card stale 10 minutes after its last update; an unchanged card is re-sent before that.
export const LIVE_ACTIVITY_REFRESH_INTERVAL_MS = 4 * 60 * 1_000;
const REMOTE_START_RETRY_INTERVAL_MS = 2 * 60 * 1_000;

function shouldUpdateLiveActivity({ previousAggregate, nextAggregate, lastDeliveryAt, nowMs }) {
  if (!previousAggregate) return true;
  if (JSON.stringify(previousAggregate) === JSON.stringify(nextAggregate)) return false;
  if (previousAggregate.activeCount !== nextAggregate.activeCount) return true;
  if (aggregateNeedsAttention(nextAggregate)) return true;
  if (rowPhasesChanged(previousAggregate, nextAggregate)) return true;
  const lastDeliveryAtMs = toMs(lastDeliveryAt);
  return (
    lastDeliveryAtMs === null || nowMs - lastDeliveryAtMs >= MIN_LIVE_ACTIVITY_UPDATE_INTERVAL_MS
  );
}

function chooseLiveActivityDelivery({ target, aggregate, nowMs, replay }) {
  const preferences = target.preferences ?? null;
  if (preferences?.liveActivitiesEnabled === false) {
    return target.activityPushToken
      ? { kind: "live_activity_end", token: target.activityPushToken, aggregate: null, alert: null }
      : null;
  }
  if (!target.activityPushToken) return null;
  if (aggregate === null) {
    const armedAtMs = toMs(target.armedAt);
    if (armedAtMs !== null && nowMs - armedAtMs < FRESHLY_ARMED_GRACE_MS) return null;
    return {
      kind: "live_activity_end",
      token: target.activityPushToken,
      aggregate: null,
      alert: null,
    };
  }
  const previousAggregate = target.lastAggregate ?? null;
  if (
    !shouldUpdateLiveActivity({
      previousAggregate,
      nextAggregate: aggregate,
      lastDeliveryAt: target.lastLiveActivityDeliveryAt ?? null,
      nowMs,
    })
  ) {
    return "suppressed";
  }
  const alertInput = { previousAggregate, nextAggregate: aggregate, preferences, nowMs };
  return {
    kind: "live_activity_update",
    token: target.activityPushToken,
    aggregate,
    alert:
      replay || preferences?.notificationsEnabled !== true
        ? null
        : (alertForAttentionTransition(alertInput) ?? alertForNewlyTerminal(alertInput)),
  };
}

function pushNotificationFor({ target, state, nowMs }) {
  if (!target.pushToken || !state) return null;
  if (!shouldAlertForState({ state, preferences: target.preferences ?? null, nowMs })) return null;
  return notificationForState(state);
}

/**
 * @returns deliveries to send, in order. `aggregate` is the card content for a device that has
 *   Live Activities on (null: nothing to show). `state` is the published row, or null.
 */
export function planDeliveries({
  target,
  aggregate,
  state = null,
  nowMs,
  replay = false,
  remoteStart = false,
}) {
  const liveActivity = chooseLiveActivityDelivery({ target, aggregate, nowMs, replay });
  if (liveActivity === "suppressed") return [];
  const notification = replay ? null : pushNotificationFor({ target, state, nowMs });
  if (!liveActivity) {
    const deliveries = [];
    const startQueuedAtMs = toMs(target.remoteStartQueuedAt);
    if (
      remoteStart &&
      !replay &&
      target.pushToStartToken &&
      !target.activityPushToken &&
      target.preferences?.liveActivitiesEnabled !== false &&
      aggregate !== null &&
      aggregate.activeCount > 0 &&
      (startQueuedAtMs === null || nowMs - startQueuedAtMs >= REMOTE_START_RETRY_INTERVAL_MS)
    ) {
      deliveries.push({ kind: "live_activity_start", token: target.pushToStartToken, aggregate });
    }
    if (notification) {
      deliveries.push({ kind: "push_notification", token: target.pushToken, notification });
    }
    return deliveries;
  }
  if (liveActivity.kind === "live_activity_update") return [liveActivity];
  // An ended card rings through the companion notification when there is one.
  const endAlert =
    replay || notification || target.preferences?.notificationsEnabled !== true
      ? null
      : alertForTerminalAggregate({
          aggregate: liveActivity.aggregate,
          preferences: target.preferences ?? null,
        });
  const deliveries = [{ ...liveActivity, alert: endAlert }];
  if (notification) {
    deliveries.push({ kind: "push_notification", token: target.pushToken, notification });
  }
  return deliveries;
}

/** A card with running work that has not been refreshed for LIVE_ACTIVITY_REFRESH_INTERVAL_MS. */
export function needsRefresh({ target, nowMs }) {
  if (
    !target.activityPushToken ||
    !target.lastAggregate ||
    target.lastAggregate.activeCount === 0
  ) {
    return false;
  }
  const lastDeliveryAtMs = toMs(target.lastLiveActivityDeliveryAt);
  return lastDeliveryAtMs === null || nowMs - lastDeliveryAtMs >= LIVE_ACTIVITY_REFRESH_INTERVAL_MS;
}
