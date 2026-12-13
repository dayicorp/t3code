// Thread shell -> agent activity state.
// Ported from t3 v0.1.15: packages/shared/src/agentAwareness.ts (projection) and
// apps/server/src/relay/AgentAwarenessRelay.ts (publish gating). Input is the JSON
// returned by GET /api/orchestration/shell.

const DETAIL_MAX_LENGTH = 160;
const FAILURE_DETAIL = "The agent run failed.";
const PULL_REQUEST_WATCH_TASK_ID = "pull-request-watch:";

export const toMs = (value) => {
  if (value == null) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
};

export function isListedThreadLineage(lineage) {
  return (
    lineage?.relationshipToParent !== "subagent" &&
    lineage?.sideChat !== true &&
    lineage?.workflowStep !== true
  );
}

function isProviderNativeSubagentThread(thread) {
  return (
    thread.lineage?.relationshipToParent === "subagent" && thread.creationSource === "provider"
  );
}

export function subagentAwaitsUser(thread) {
  const kind = thread.pendingRuntimeRequest?.kind;
  return (
    kind !== undefined &&
    kind !== "auth_refresh" &&
    (kind !== "user_input" || thread.pendingRuntimeRequest?.userOnly === true) &&
    thread.lineage?.relationshipToParent === "subagent" &&
    !isProviderNativeSubagentThread(thread) &&
    thread.activityRunStatus != null
  );
}

function backgroundWorkHoldsCompletion(tasks) {
  return tasks.some(
    (task) => task.awaited === true || task.kind === "subagent" || task.kind === "background_task",
  );
}

function monitorHoldsWakeCompletion(thread) {
  return (
    thread.latestRunBackgroundWake === true &&
    (thread.pendingBackgroundTasks ?? []).some(
      (task) =>
        task.kind === "monitor" &&
        !String(task.taskId ?? "").startsWith(PULL_REQUEST_WATCH_TASK_ID),
    )
  );
}

function resolvePhase(thread, subagentRequest) {
  const request = thread.pendingRuntimeRequest ?? null;
  if (request?.kind === "user_input") return "waiting_for_input";
  if (request !== null && request.kind !== "auth_refresh") return "waiting_for_approval";
  if (subagentRequest !== null) {
    return subagentRequest.waitsForInput === true ? "waiting_for_input" : "waiting_for_approval";
  }
  switch (thread.activityRunStatus ?? thread.status) {
    case "preparing":
    case "starting":
      return "starting";
    case "running":
    case "waiting":
      return "running";
    case "completed":
      return backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []) ||
        monitorHoldsWakeCompletion(thread)
        ? "running"
        : "completed";
    case "failed":
      return "failed";
    default:
      return null;
  }
}

function headlineForPhase(phase) {
  switch (phase) {
    case "starting":
      return "Starting agent";
    case "running":
      return "Agent is working";
    case "waiting_for_approval":
      return "Approval needed";
    case "waiting_for_input":
      return "Waiting for input";
    case "completed":
      return "Agent finished";
    case "failed":
      return "Agent failed";
    default:
      return "Update delayed";
  }
}

const nonEmpty = (value, fallback) => {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 ? trimmed : fallback;
};

export function projectThreadAwareness({
  environmentId,
  projectTitle,
  thread,
  pendingSubagentRequest,
}) {
  if (!isListedThreadLineage(thread.lineage)) return null;
  const subagentRequest = pendingSubagentRequest ?? null;
  const phase = resolvePhase(thread, subagentRequest);
  if (phase === null) return null;
  if (phase === "completed" && thread.latestRunStopRequested === true) return null;
  if (thread.delegatedFrom != null && (phase === "completed" || phase === "failed")) return null;
  const runStatus = thread.activityRunStatus ?? thread.status;
  if (
    thread.settledOverride === "settled" &&
    (phase === "completed" ||
      phase === "failed" ||
      (phase === "running" && runStatus === "completed")) &&
    !backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])
  ) {
    return null;
  }
  const detail =
    phase === "completed"
      ? "Review the completed task."
      : phase === "failed"
        ? FAILURE_DETAIL
        : undefined;
  const threadUpdatedAt = toMs(thread.updatedAt) ?? 0;
  const updatedAtMs =
    subagentRequest === null
      ? threadUpdatedAt
      : Math.max(threadUpdatedAt, toMs(subagentRequest.updatedAt) ?? 0);
  return {
    environmentId,
    threadId: thread.id,
    projectTitle: nonEmpty(projectTitle, "Project"),
    threadTitle: nonEmpty(thread.title, "Untitled thread"),
    phase,
    headline: headlineForPhase(phase),
    ...(detail === undefined ? {} : { detail: detail.slice(0, DETAIL_MAX_LENGTH) }),
    modelTitle: nonEmpty(thread.modelSelection?.model, "agent"),
    updatedAt: new Date(updatedAtMs).toISOString(),
    deepLink: `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(thread.id)}`,
  };
}

// Mirrors ThreadSettlementService.isSnoozed.
function isSnoozed(thread, nowMs) {
  const snoozedUntilMs = toMs(thread.snoozedUntil);
  if (snoozedUntilMs === null || snoozedUntilMs <= nowMs) return false;
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return false;
  const snoozedAtMs = toMs(thread.snoozedAt);
  const request = thread.pendingRuntimeRequest ?? null;
  if (
    request !== null &&
    (request.kind !== "user_input" ||
      snoozedAtMs === null ||
      (toMs(request.createdAt) ?? 0) > snoozedAtMs)
  ) {
    return false;
  }
  const completedAtMs = toMs(thread.latestRunCompletedAt);
  const wokeOnError =
    thread.status === "failed" &&
    (snoozedAtMs === null || (completedAtMs !== null && completedAtMs > snoozedAtMs));
  return !wokeOnError;
}

function snoozedCompletion(thread, state) {
  if (state?.phase !== "completed" || thread.latestRunCompletedAt == null) return false;
  const completedAt = toMs(thread.latestRunCompletedAt);
  if (completedAt === null) return false;
  const snoozedAt = toMs(thread.snoozedAt);
  if (snoozedAt !== null && completedAt < snoozedAt) return false;
  return isSnoozed(thread, completedAt);
}

function terminalWorkSinceStart(thread, startedAtMs) {
  const completedAt = toMs(thread.latestRunCompletedAt);
  return completedAt !== null && completedAt > startedAtMs;
}

function resolveSnapshot({ environmentId, thread, project, pendingSubagentRequest }) {
  if (!thread || thread.archivedAt != null || !project) return { state: null, subagentWait: null };
  const input = { environmentId, projectTitle: project.title, thread };
  const state = projectThreadAwareness({ ...input, pendingSubagentRequest });
  const childDrivesWait =
    pendingSubagentRequest !== null && state?.phase !== projectThreadAwareness(input)?.phase;
  return {
    state: snoozedCompletion(thread, state) ? null : state,
    subagentWait: childDrivesWait ? pendingSubagentRequest : null,
  };
}

function publishIdentity(state, subagentWait = null) {
  if (state === null) return null;
  const { updatedAt: _updatedAt, ...meaningful } = state;
  return JSON.stringify(subagentWait === null ? meaningful : [meaningful, subagentWait.requestId]);
}

function findTopLevelThreadId(child, threads) {
  const seen = new Set([child.id]);
  let current = child;
  while (
    current?.lineage?.relationshipToParent === "subagent" ||
    current?.lineage?.sideChat === true
  ) {
    const parentId = current.lineage.parentThreadId ?? null;
    if (parentId === null || seen.has(parentId)) return null;
    seen.add(parentId);
    current = threads.get(parentId) ?? null;
  }
  return current?.id ?? null;
}

/**
 * Turns successive shell snapshots into per-thread publishes ({ threadId, state | null }).
 * A completion or a cleared state is held for `confirmMs` before it is published.
 */
export class AwarenessTracker {
  #startedAtMs;
  #confirmMs;
  #published = new Map();
  #deadlines = new Map();
  #heldCompletions = new Set();

  constructor({ startedAtMs, confirmMs = 5_000, publishedStates = [] }) {
    this.#startedAtMs = startedAtMs;
    this.#confirmMs = confirmMs;
    for (const state of publishedStates) {
      this.#published.set(state.threadId, publishIdentity(state));
    }
  }

  step({ snapshot, environmentId, nowMs }) {
    const threads = new Map();
    for (const thread of snapshot.threads ?? []) {
      if (thread.deletedAt == null) threads.set(thread.id, thread);
    }
    const projects = new Map((snapshot.projects ?? []).map((project) => [project.id, project]));

    const pendingByTopLevel = new Map();
    for (const thread of threads.values()) {
      if (thread.archivedAt != null || !subagentAwaitsUser(thread)) continue;
      const topLevelId = findTopLevelThreadId(thread, threads);
      if (topLevelId === null) continue;
      const candidate = {
        requestId: thread.pendingRuntimeRequest.id,
        updatedAt: thread.updatedAt,
        waitsForInput: thread.pendingRuntimeRequest.kind === "user_input",
      };
      const current = pendingByTopLevel.get(topLevelId);
      if (!current || (toMs(candidate.updatedAt) ?? 0) > (toMs(current.updatedAt) ?? 0)) {
        pendingByTopLevel.set(topLevelId, candidate);
      }
    }

    const publishes = [];
    const evaluated = new Set();
    for (const thread of threads.values()) {
      if (!isListedThreadLineage(thread.lineage)) continue;
      evaluated.add(thread.id);
      const publish = this.#evaluate({
        threadId: thread.id,
        thread,
        project: projects.get(thread.projectId) ?? null,
        pendingSubagentRequest: pendingByTopLevel.get(thread.id) ?? null,
        environmentId,
        nowMs,
      });
      if (publish) publishes.push(publish);
    }
    for (const threadId of this.#published.keys()) {
      if (evaluated.has(threadId)) continue;
      const publish = this.#evaluate({
        threadId,
        thread: null,
        project: null,
        pendingSubagentRequest: null,
        environmentId,
        nowMs,
      });
      if (publish) publishes.push(publish);
    }
    return publishes;
  }

  #settle(threadId) {
    this.#deadlines.delete(threadId);
    this.#heldCompletions.delete(threadId);
  }

  #evaluate({ threadId, thread, project, pendingSubagentRequest, environmentId, nowMs }) {
    const snapshot = resolveSnapshot({ environmentId, thread, project, pendingSubagentRequest });
    const identity = publishIdentity(snapshot.state, snapshot.subagentWait);
    const published = this.#published.get(threadId);
    const terminal = snapshot.state?.phase === "completed" || snapshot.state?.phase === "failed";
    if (terminal && published === undefined && !terminalWorkSinceStart(thread, this.#startedAtMs)) {
      return null;
    }
    if (
      snapshot.state === null &&
      published === undefined &&
      !this.#heldCompletions.has(threadId)
    ) {
      this.#settle(threadId);
      return null;
    }
    if (
      published !== undefined &&
      published === identity &&
      !(snapshot.state === null && this.#heldCompletions.has(threadId))
    ) {
      this.#settle(threadId);
      return null;
    }

    if (snapshot.state === null || snapshot.state.phase === "completed") {
      if (snapshot.state?.phase === "completed") this.#heldCompletions.add(threadId);
      const deadline = this.#deadlines.get(threadId);
      if (deadline === undefined) {
        this.#deadlines.set(threadId, nowMs + this.#confirmMs);
        return null;
      }
      if (nowMs < deadline) return null;
      // Settled during the hold: publish the completion first, clear it after another hold.
      if (
        snapshot.state === null &&
        this.#heldCompletions.has(threadId) &&
        thread &&
        thread.archivedAt == null &&
        thread.settledOverride === "settled"
      ) {
        const unsettled = resolveSnapshot({
          environmentId,
          thread: { ...thread, settledOverride: null },
          project,
          pendingSubagentRequest: null,
        });
        if (unsettled.state?.phase === "completed") {
          this.#heldCompletions.delete(threadId);
          this.#deadlines.set(threadId, nowMs + this.#confirmMs);
          this.#published.set(threadId, publishIdentity(unsettled.state));
          return { threadId, state: unsettled.state };
        }
      }
    }

    this.#settle(threadId);
    if (snapshot.state === null) {
      if (published === undefined) return null;
      this.#published.delete(threadId);
    } else {
      this.#published.set(threadId, identity);
    }
    return { threadId, state: snapshot.state };
  }
}
