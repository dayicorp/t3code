// Everything the relay does differently from T3 Connect's relay, on top of upstream's output.
// Each export is one deliberate difference; README.md lists them.

import {
  alertForActivityRows,
  statusForPhase,
  type AgentActivityAlert,
  type RelayAgentActivityAggregateRow,
  type RelayAgentActivityAggregateState,
} from "./official.ts";

export type Locale = "en" | "zh";
type Phase = RelayAgentActivityAggregateRow["phase"];

const ZH_STATUS: Record<Phase, string> = {
  waiting_for_approval: "等你批准",
  waiting_for_input: "等你输入",
  completed: "已完成",
  failed: "失败",
  starting: "连接中",
  running: "工作中",
  stale: "等待中",
};

const isAttentionPhase = (phase: Phase): boolean =>
  phase === "waiting_for_approval" || phase === "waiting_for_input";

/** 1. Card and alert text in Chinese (`"locale": "zh"`); upstream text is English only. */
export function localizedStatus(phase: Phase, locale: Locale): string {
  return locale === "zh" ? ZH_STATUS[phase] : statusForPhase(phase);
}

export function localizeAggregate(
  aggregate: RelayAgentActivityAggregateState,
  locale: Locale,
): RelayAgentActivityAggregateState {
  if (locale !== "zh") return aggregate;
  const first = aggregate.activities[0];
  return {
    ...aggregate,
    subtitle:
      aggregate.activeCount > 0
        ? "代理工作中"
        : first?.phase === "failed"
          ? "代理运行失败"
          : "代理已完成",
    activities: aggregate.activities.map((row) => ({ ...row, status: ZH_STATUS[row.phase] })),
  };
}

/**
 * The card's own labels, in the shape of `AgentActivityText` in
 * apps/mobile/src/widgets/AgentActivity.tsx. The widget extension has no translation catalogs:
 * the app passes this copy when it updates a card itself, and a push without it reads English.
 */
export function cardText(
  aggregate: RelayAgentActivityAggregateState,
  locale: Locale,
): Record<string, unknown> | null {
  if (locale !== "zh") return null;
  const maxCount = Math.min(Math.max(aggregate.activeCount, aggregate.activities.length, 1), 20);
  const countTable = (format: (count: number) => string): Record<string, string> =>
    Object.fromEntries(
      Array.from({ length: maxCount }, (_, index) => [String(index + 1), format(index + 1)]),
    );
  return {
    outOfDate: "已过期",
    failed: ZH_STATUS.failed,
    done: ZH_STATUS.completed,
    workFailed: "代理运行失败",
    workCompleted: "代理已完成",
    statusOutOfDate: "代理状态已过期",
    approval: ZH_STATUS.waiting_for_approval,
    input: ZH_STATUS.waiting_for_input,
    noActiveAgents: "没有运行中的代理",
    activeAgents: countTable((count) => `${count} 个代理运行中`),
    active: countTable((count) => `${count} 个运行中`),
    needAttention: countTable((count) => `${count} 个等你处理`),
    needYou: countTable((count) => `${count} 个等你处理`),
  };
}

/** Upstream's alert for `rows`; rows already carry localized statuses, only the count line needs it. */
export function localizedAlertForRows(
  rows: ReadonlyArray<RelayAgentActivityAggregateRow>,
  locale: Locale,
): AgentActivityAlert | null {
  const alert = alertForActivityRows(rows);
  const first = rows[0];
  if (alert === null || first === undefined || rows.length === 1 || locale !== "zh") return alert;
  return {
    ...alert,
    title: isAttentionPhase(first.phase)
      ? `${rows.length} 个代理等你处理`
      : `${rows.length} 个代理已结束`,
  };
}

/**
 * 2. An `end` event always carries a content-state and removes the card at once. iOS 27 drops
 * an `end` without one ("Incoming message does not contain a payload"), so the card would stay.
 */
export function endedAggregate(nowMs: number, locale: Locale): RelayAgentActivityAggregateState {
  return {
    title: "T3 Code",
    subtitle: locale === "zh" ? "没有运行中的代理" : "No active agents",
    activeCount: 0,
    updatedAt: new Date(nowMs).toISOString(),
    activities: [],
  };
}

/**
 * 3. An unchanged card with running work is re-sent this often. iOS marks a card stale 10
 * minutes after its last update, and upstream only sends on change.
 */
export const LIVE_ACTIVITY_REFRESH_INTERVAL_MS = 4 * 60 * 1_000;

/**
 * 4. A token rejected as BadDeviceToken is retried once on the other APNs environment, and the
 * one that worked is remembered for the device. The app reports `production` for a
 * development-signed build, whose tokens are sandbox tokens.
 */
export const OTHER_APNS_ENVIRONMENT = { sandbox: "production", production: "sandbox" } as const;
