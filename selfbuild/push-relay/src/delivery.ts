// Chooses what to send to one device for a publish.
//
// The decisions are those of infra/relay/src/agentActivity/ApnsDeliveries.ts, whose functions
// are private to that module; each one ported here keeps its upstream name. Which rows alert,
// and with what text, is upstream's own code (official.ts).

import {
  attentionTransitionRows,
  isExpiredAgentActivityState,
  notificationForActivity,
  rowPhasesChanged,
  shouldAlertForActivity,
  terminalTransitionRows,
  type AgentActivityAlert,
  type ApnsNotificationPayload,
  type RelayAgentActivityAggregateState,
  type RelayAgentActivityState,
  type RelayAgentAwarenessPreferences,
} from "./official.ts";
import {
  LIVE_ACTIVITY_REFRESH_INTERVAL_MS,
  localizedAlertForRows,
  localizedStatus,
  type Locale,
} from "./overrides.ts";

const MIN_LIVE_ACTIVITY_UPDATE_INTERVAL_MS = 15_000;
const FRESHLY_ARMED_GRACE_MS = 2 * 60 * 1_000;

/** One registered phone: its tokens, preferences and what its card last showed. */
export interface DeviceTarget {
  deviceId: string;
  label: string;
  appVersion: string | null;
  pushToken: string | null;
  activityPushToken?: string | null;
  /** When the current Live Activity token was registered. */
  armedAt?: string | null;
  lastAggregate?: RelayAgentActivityAggregateState | null;
  lastLiveActivityDeliveryAt?: string | null;
  /** The APNs environment that last accepted this device's tokens. */
  apsEnvironment?: "sandbox" | "production";
  preferences: RelayAgentAwarenessPreferences;
  updatedAt: string;
}

export type Delivery =
  | {
      readonly kind: "live_activity_update";
      readonly token: string;
      readonly aggregate: RelayAgentActivityAggregateState;
      readonly alert: AgentActivityAlert | null;
    }
  | {
      readonly kind: "live_activity_end";
      readonly token: string;
      readonly aggregate: null;
      readonly alert: AgentActivityAlert | null;
    }
  | {
      readonly kind: "push_notification";
      readonly token: string;
      readonly notification: ApnsNotificationPayload;
    };

type LiveActivityDelivery = Exclude<Delivery, { readonly kind: "push_notification" }>;

const toMs = (value: string | null | undefined): number | null => {
  if (value == null) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
};

/** ApnsDeliveries.ts: aggregateNeedsAttention */
function aggregateNeedsAttention(aggregate: RelayAgentActivityAggregateState): boolean {
  return aggregate.activities.some(
    (row) => row.phase === "waiting_for_approval" || row.phase === "waiting_for_input",
  );
}

/** ApnsDeliveries.ts: shouldUpdateLiveActivity */
function shouldUpdateLiveActivity(input: {
  readonly previousAggregate: RelayAgentActivityAggregateState | null;
  readonly nextAggregate: RelayAgentActivityAggregateState;
  readonly lastDeliveryAt: string | null;
  readonly nowMs: number;
}): boolean {
  if (!input.previousAggregate) return true;
  if (JSON.stringify(input.previousAggregate) === JSON.stringify(input.nextAggregate)) return false;
  if (input.previousAggregate.activeCount !== input.nextAggregate.activeCount) return true;
  if (aggregateNeedsAttention(input.nextAggregate)) return true;
  if (rowPhasesChanged(input.previousAggregate, input.nextAggregate)) return true;
  const lastDeliveryAtMs = toMs(input.lastDeliveryAt);
  return (
    lastDeliveryAtMs === null ||
    input.nowMs - lastDeliveryAtMs >= MIN_LIVE_ACTIVITY_UPDATE_INTERVAL_MS
  );
}

/** ApnsDeliveries.ts: notificationForState */
function notificationForState(input: {
  readonly target: DeviceTarget;
  readonly state: RelayAgentActivityState | null;
  readonly nowMs: number;
  readonly locale: Locale;
}): ApnsNotificationPayload | null {
  const { state, target } = input;
  if (!target.pushToken || !state || isExpiredAgentActivityState(state, input.nowMs)) return null;
  if (!shouldAlertForActivity({ ...state, preferences: target.preferences, nowMs: input.nowMs })) {
    return null;
  }
  return notificationForActivity({
    ...state,
    status: localizedStatus(state.phase, input.locale),
  });
}

/** ApnsDeliveries.ts: chooseLiveActivityDelivery */
function chooseLiveActivityDelivery(input: {
  readonly target: DeviceTarget;
  readonly aggregate: RelayAgentActivityAggregateState | null;
  readonly nowMs: number;
  readonly replay: boolean;
  readonly locale: Locale;
}): LiveActivityDelivery | "suppressed" | null {
  const { target, nowMs } = input;
  const preferences = target.preferences;
  const token = target.activityPushToken;
  if (preferences.liveActivitiesEnabled === false) {
    return token ? { kind: "live_activity_end", token, aggregate: null, alert: null } : null;
  }
  if (!token) return null;
  if (input.aggregate === null) {
    // A registration replay can precede a new thread's first publish; keep a freshly armed card.
    const armedAtMs = toMs(target.armedAt);
    if (armedAtMs !== null && nowMs - armedAtMs < FRESHLY_ARMED_GRACE_MS) return null;
    return { kind: "live_activity_end", token, aggregate: null, alert: null };
  }
  const nextAggregate = input.aggregate;
  const previousAggregate = target.lastAggregate ?? null;
  if (
    !shouldUpdateLiveActivity({
      previousAggregate,
      nextAggregate,
      lastDeliveryAt: target.lastLiveActivityDeliveryAt ?? null,
      nowMs,
    })
  ) {
    return "suppressed";
  }
  const transition = { previousAggregate, nextAggregate, preferences };
  return {
    kind: "live_activity_update",
    token,
    aggregate: nextAggregate,
    alert: input.replay
      ? null
      : (localizedAlertForRows(attentionTransitionRows(transition), input.locale) ??
        localizedAlertForRows(
          terminalTransitionRows({ ...transition, nowMs, includeUnobserved: true }),
          input.locale,
        )),
  };
}

/**
 * ApnsDeliveries.ts: chooseDelivery and the delivery half of sendForTarget.
 * `aggregate` is the card content (null: nothing to show); `state` is the published row.
 */
export function planDeliveries(input: {
  readonly target: DeviceTarget;
  readonly aggregate: RelayAgentActivityAggregateState | null;
  readonly state?: RelayAgentActivityState | null;
  readonly nowMs: number;
  readonly replay?: boolean;
  readonly locale?: Locale;
}): Array<Delivery> {
  const { target, nowMs } = input;
  const replay = input.replay === true;
  const locale = input.locale ?? "en";
  const liveActivity = chooseLiveActivityDelivery({
    target,
    aggregate: input.aggregate,
    nowMs,
    replay,
    locale,
  });
  // A suppressed card update must not fall back to an alert push, or an unchanged replay rings.
  if (liveActivity === "suppressed") return [];
  const notification = replay
    ? null
    : notificationForState({ target, state: input.state ?? null, nowMs, locale });
  const push: Array<Delivery> =
    notification && target.pushToken
      ? [{ kind: "push_notification", token: target.pushToken, notification }]
      : [];
  if (liveActivity === null) return push;
  if (liveActivity.kind === "live_activity_update") return [liveActivity];
  // An ended card has no aggregate, so upstream's end alert (alertForTerminalAggregate) is
  // always empty here; a companion notification is what rings.
  return [liveActivity, ...push];
}

/** overrides.ts #3: a card with running work that has not been refreshed for a while. */
export function needsRefresh(input: {
  readonly target: DeviceTarget;
  readonly nowMs: number;
}): boolean {
  const { target } = input;
  if (
    !target.activityPushToken ||
    !target.lastAggregate ||
    target.lastAggregate.activeCount === 0
  ) {
    return false;
  }
  const lastDeliveryAtMs = toMs(target.lastLiveActivityDeliveryAt);
  return (
    lastDeliveryAtMs === null || input.nowMs - lastDeliveryAtMs >= LIVE_ACTIVITY_REFRESH_INTERVAL_MS
  );
}
