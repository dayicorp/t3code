// Aggregate card content and alert policy.
// Ported from infra/relay/src/agentActivity/{agentActivityAggregate,agentActivityPayloads,agentActivityAlerts}.ts.

import { toMs } from "./awareness.mjs";

export const MAX_SUMMARY_TEXT_LENGTH = 120;
const MAX_STATUS_TEXT_LENGTH = 40;
const MAX_DEEP_LINK_LENGTH = 512;
export const MAX_ACTIVITY_ROWS = 5;
export const TERMINAL_DISPLAY_TTL_MS = 15 * 60 * 1_000;
const TERMINAL_NOTIFICATION_FRESHNESS_MS = 2 * 60 * 1_000;

const LABELS = {
  en: {
    title: "T3 Code",
    inProgress: "Agent work in progress",
    completed: "Agent work completed",
    failed: "Agent work failed",
    idle: "No active agents",
    status: {
      waiting_for_approval: "Approval",
      waiting_for_input: "Input",
      completed: "Done",
      failed: "Failed",
      starting: "Connecting",
      running: "Working",
      stale: "Waiting",
    },
    needAttention: (count) => `${count} agents need attention`,
    finished: (count) => `${count} agents finished`,
  },
  zh: {
    title: "T3 Code",
    inProgress: "代理工作中",
    completed: "代理已完成",
    failed: "代理运行失败",
    idle: "没有运行中的代理",
    status: {
      waiting_for_approval: "等你批准",
      waiting_for_input: "等你输入",
      completed: "已完成",
      failed: "失败",
      starting: "连接中",
      running: "工作中",
      stale: "等待中",
    },
    needAttention: (count) => `${count} 个代理等你处理`,
    finished: (count) => `${count} 个代理已结束`,
  },
};

let labels = LABELS.en;
export function setLocale(locale) {
  labels = LABELS[locale] ?? LABELS.en;
}

export function isTerminalPhase(state) {
  return state.phase === "completed" || state.phase === "failed";
}

export function statusForPhase(phase) {
  return labels.status[phase] ?? labels.status.stale;
}

export function truncateText(value, maxLength) {
  const trimmed = String(value ?? "").trim();
  if (trimmed.length <= maxLength) return trimmed;
  return (
    trimmed
      .slice(0, maxLength - 3)
      .replace(/[\uD800-\uDBFF]$/, "")
      .trimEnd() + "..."
  );
}

function sanitizeDeepLink(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "/";
  return truncateText(trimmed, MAX_DEEP_LINK_LENGTH);
}

function sanitizeRow(row) {
  return {
    ...row,
    projectTitle: truncateText(row.projectTitle, MAX_SUMMARY_TEXT_LENGTH),
    threadTitle: truncateText(row.threadTitle, MAX_SUMMARY_TEXT_LENGTH),
    modelTitle: truncateText(row.modelTitle, MAX_SUMMARY_TEXT_LENGTH),
    status: truncateText(row.status, MAX_STATUS_TEXT_LENGTH),
    deepLink: sanitizeDeepLink(row.deepLink),
  };
}

function sanitizeAggregate(aggregate) {
  return {
    ...aggregate,
    title: truncateText(aggregate.title, MAX_SUMMARY_TEXT_LENGTH),
    subtitle: truncateText(aggregate.subtitle, MAX_SUMMARY_TEXT_LENGTH),
    activities: aggregate.activities.slice(0, MAX_ACTIVITY_ROWS).map(sanitizeRow),
  };
}

function rowForState(state) {
  return {
    environmentId: state.environmentId,
    threadId: state.threadId,
    projectTitle: state.projectTitle,
    threadTitle: state.threadTitle,
    modelTitle: state.modelTitle,
    phase: state.phase,
    status: statusForPhase(state.phase),
    updatedAt: state.updatedAt,
    deepLink: state.deepLink,
  };
}

function isRecentTerminalState(state, nowMs) {
  if (!isTerminalPhase(state)) return false;
  const updatedAtMs = toMs(state.updatedAt);
  return updatedAtMs !== null && nowMs - updatedAtMs <= TERMINAL_DISPLAY_TTL_MS;
}

export function activityPhasePriority(phase) {
  if (phase === "waiting_for_approval" || phase === "waiting_for_input") return 0;
  if (phase === "failed") return 1;
  if (phase === "starting" || phase === "running") return 2;
  return 3;
}

/** `states` is every stored row; `terminalState` is the row being published when it is terminal. */
export function makeAggregateState({ states, terminalState, nowMs }) {
  const activeStates = states.filter((state) => !isTerminalPhase(state));
  const recentTerminal = states
    .filter((state) => isRecentTerminalState(state, nowMs))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  if (activeStates.length === 0) {
    if (terminalState !== null) {
      return sanitizeAggregate({
        title: labels.title,
        subtitle: terminalState.phase === "failed" ? labels.failed : labels.completed,
        activeCount: 0,
        updatedAt: terminalState.updatedAt,
        activities: [rowForState(terminalState)],
      });
    }
    const newest = recentTerminal[0];
    if (!newest) return null;
    return sanitizeAggregate({
      title: labels.title,
      subtitle: newest.phase === "failed" ? labels.failed : labels.completed,
      activeCount: 0,
      updatedAt: newest.updatedAt,
      activities: recentTerminal.slice(0, MAX_ACTIVITY_ROWS).map(rowForState),
    });
  }
  const displayed = [
    ...activeStates
      .toSorted((a, b) => activityPhasePriority(a.phase) - activityPhasePriority(b.phase))
      .slice(0, MAX_ACTIVITY_ROWS),
    ...recentTerminal,
  ].slice(0, MAX_ACTIVITY_ROWS);
  const updatedAt = [...activeStates, ...recentTerminal].reduce((latest, state) =>
    state.updatedAt.localeCompare(latest.updatedAt) > 0 ? state : latest,
  ).updatedAt;
  return sanitizeAggregate({
    title: labels.title,
    subtitle: labels.inProgress,
    activeCount: activeStates.length,
    updatedAt,
    activities: displayed.map(rowForState),
  });
}

/** Final content for a card that is being removed. */
export function makeEndedAggregate(nowMs) {
  return {
    title: labels.title,
    subtitle: labels.idle,
    activeCount: 0,
    updatedAt: new Date(nowMs).toISOString(),
    activities: [],
  };
}

const rowKey = (row) => JSON.stringify([row.environmentId, row.threadId]);
const isAttentionPhase = (phase) =>
  phase === "waiting_for_approval" || phase === "waiting_for_input";

export function aggregateNeedsAttention(aggregate) {
  return aggregate.activities.some((row) => isAttentionPhase(row.phase));
}

export function rowPhasesChanged(previous, next) {
  if (previous.activities.length !== next.activities.length) return true;
  const previousPhases = new Map(previous.activities.map((row) => [rowKey(row), row.phase]));
  return next.activities.some((row) => previousPhases.get(rowKey(row)) !== row.phase);
}

function alertAllowedForPhase(preferences, phase) {
  if (preferences == null) return true;
  switch (phase) {
    case "waiting_for_approval":
      return preferences.notifyOnApproval !== false;
    case "waiting_for_input":
      return preferences.notifyOnInput !== false;
    case "completed":
      return preferences.notifyOnCompletion !== false;
    case "failed":
      return preferences.notifyOnFailure !== false;
    default:
      return false;
  }
}

function isFreshTerminal(updatedAt, nowMs) {
  const timestamp = toMs(updatedAt);
  return timestamp !== null && nowMs - timestamp <= TERMINAL_NOTIFICATION_FRESHNESS_MS;
}

export function alertForActivityRows(rows) {
  const first = rows[0];
  if (!first) return null;
  if (rows.length === 1) {
    return { title: first.threadTitle, body: `${first.status}: ${first.projectTitle}` };
  }
  return {
    title: isAttentionPhase(first.phase)
      ? labels.needAttention(rows.length)
      : labels.finished(rows.length),
    body: rows.map((row) => row.threadTitle).join(", "),
  };
}

// A missing previous aggregate is a replay and never alerts.
export function alertForAttentionTransition({ previousAggregate, nextAggregate, preferences }) {
  if (previousAggregate === null) return null;
  const previouslyAttention = new Set(
    previousAggregate.activities.filter((row) => isAttentionPhase(row.phase)).map(rowKey),
  );
  return alertForActivityRows(
    nextAggregate.activities.filter(
      (row) =>
        isAttentionPhase(row.phase) &&
        !previouslyAttention.has(rowKey(row)) &&
        alertAllowedForPhase(preferences, row.phase),
    ),
  );
}

export function alertForNewlyTerminal({ previousAggregate, nextAggregate, preferences, nowMs }) {
  if (previousAggregate === null) return null;
  const previousPhases = new Map(
    previousAggregate.activities.map((row) => [rowKey(row), row.phase]),
  );
  return alertForActivityRows(
    nextAggregate.activities.filter((row) => {
      if (row.phase !== "completed" && row.phase !== "failed") return false;
      const previousPhase = previousPhases.get(rowKey(row));
      return (
        previousPhase !== "completed" &&
        previousPhase !== "failed" &&
        alertAllowedForPhase(preferences, row.phase) &&
        isFreshTerminal(row.updatedAt, nowMs)
      );
    }),
  );
}

export function alertForTerminalAggregate({ aggregate, preferences }) {
  const row = aggregate?.activities[0];
  if (!row || (row.phase !== "completed" && row.phase !== "failed")) return null;
  return alertAllowedForPhase(preferences, row.phase) ? alertForActivityRows([row]) : null;
}

export function shouldAlertForState({ state, preferences, nowMs }) {
  return (
    preferences?.notificationsEnabled === true &&
    alertAllowedForPhase(preferences, state.phase) &&
    (!isTerminalPhase(state) || isFreshTerminal(state.updatedAt, nowMs))
  );
}

export function notificationForState(state) {
  const row = sanitizeRow(rowForState(state));
  return {
    title: truncateText(row.threadTitle, MAX_SUMMARY_TEXT_LENGTH),
    body: truncateText(`${row.status}: ${row.projectTitle}`, MAX_SUMMARY_TEXT_LENGTH),
    environmentId: row.environmentId,
    threadId: row.threadId,
    deepLink: row.deepLink,
  };
}
