// Thread shells -> published agent activity states.
//
// What a thread's state is comes from upstream's `projectThreadAwarenessV2` (official.ts).
// When a state is published is the gating of apps/server/src/relay/AgentAwarenessRelay.ts,
// whose functions are private to the server; each one ported here keeps its upstream name.

import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  isListedThreadLineage,
  projectThreadAwarenessV2,
  RelayAgentActivityState,
  subagentAwaitsUser,
  type SubagentRequestAwareness,
} from "./official.ts";
import type { ShellProject, ShellSnapshot, ShellThread } from "./shell.ts";

export interface Publish {
  readonly threadId: string;
  readonly state: RelayAgentActivityState | null;
}

const RELAY_AGENT_ACTIVITY_DETAIL_MAX_LENGTH = 160;
const REDACTED_RELAY_AGENT_FAILURE_DETAIL = "The agent run failed.";
/**
 * Not upstream: a live row is republished once its thread has moved this far past the last
 * publish, so upstream's row expiry (2 h running, 24 h waiting) measures real inactivity.
 */
export const LIVE_ROW_KEEPALIVE_MS = 30 * 60 * 1_000;

const toMillis = (value: DateTime.Utc | null | undefined): number | null =>
  value == null ? null : DateTime.toEpochMillis(value);

// The publish request upstream decodes with this schema; a state it rejects is never shown.
const isPublishableState = Schema.is(RelayAgentActivityState);

/** AgentAwarenessRelay.ts: sanitizeRelayAgentActivityState */
function sanitizeRelayAgentActivityState(
  state: RelayAgentActivityState | null,
): RelayAgentActivityState | null {
  if (state === null) return null;
  const { detail: _detail, ...rest } = state;
  const detail = (state.phase === "failed" ? REDACTED_RELAY_AGENT_FAILURE_DETAIL : state.detail)
    ?.trim()
    .slice(0, RELAY_AGENT_ACTIVITY_DETAIL_MAX_LENGTH)
    .trim();
  const sanitized = detail ? { ...rest, detail } : rest;
  return isPublishableState(sanitized) ? sanitized : null;
}

/** ThreadSettlementService.ts: isSnoozed */
function isSnoozed(thread: ShellThread, nowMs: number): boolean {
  const snoozedUntilMs = toMillis(thread.snoozedUntil);
  if (snoozedUntilMs === null || snoozedUntilMs <= nowMs) return false;
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return false;
  const snoozedAtMs = toMillis(thread.snoozedAt);
  if (
    thread.pendingRuntimeRequest !== null &&
    (thread.pendingRuntimeRequest.kind !== "user_input" ||
      snoozedAtMs === null ||
      DateTime.toEpochMillis(thread.pendingRuntimeRequest.createdAt) > snoozedAtMs)
  ) {
    return false;
  }
  const completedAtMs = toMillis(thread.latestRunCompletedAt);
  const wokeOnError =
    thread.status === "failed" &&
    (snoozedAtMs === null || (completedAtMs !== null && completedAtMs > snoozedAtMs));
  return !wokeOnError;
}

/** AgentAwarenessRelay.ts: snoozedCompletion */
function snoozedCompletion(thread: ShellThread, state: { readonly phase: string } | null): boolean {
  const completedAt = toMillis(thread.latestRunCompletedAt);
  if (state?.phase !== "completed" || completedAt === null) return false;
  const snoozedAt = toMillis(thread.snoozedAt);
  if (snoozedAt !== null && completedAt < snoozedAt) return false;
  return isSnoozed(thread, completedAt);
}

/** AgentAwarenessRelay.ts: terminalWorkSinceStart */
function terminalWorkSinceStart(thread: ShellThread, startedAt: number): boolean {
  const completedAt = toMillis(thread.latestRunCompletedAt);
  return completedAt !== null && completedAt > startedAt;
}

interface PublishSnapshot {
  readonly state: RelayAgentActivityState | null;
  /** The child request behind the state's wait, when the parent isn't waiting itself. */
  readonly subagentWait: SubagentRequestAwareness | null;
}

/** AgentAwarenessRelay.ts: resolveAgentAwarenessRelayPublishSnapshot */
function resolveAgentAwarenessRelayPublishSnapshot(input: {
  readonly environmentId: string;
  readonly thread: ShellThread | null;
  readonly project: ShellProject | null;
  readonly pendingSubagentRequest: SubagentRequestAwareness | null;
}): PublishSnapshot {
  const { thread, project } = input;
  if (thread === null || thread.archivedAt !== null || project === null) {
    return { state: null, subagentWait: null };
  }
  const awarenessInput = {
    environmentId: input.environmentId as RelayAgentActivityState["environmentId"],
    project,
    thread,
  };
  const state = projectThreadAwarenessV2({
    ...awarenessInput,
    pendingSubagentRequest: input.pendingSubagentRequest,
  });
  const childDrivesWait =
    input.pendingSubagentRequest !== null &&
    state?.phase !== projectThreadAwarenessV2(awarenessInput)?.phase;
  return {
    state: snoozedCompletion(thread, state) ? null : sanitizeRelayAgentActivityState(state),
    subagentWait: childDrivesWait ? input.pendingSubagentRequest : null,
  };
}

/** AgentAwarenessRelay.ts: agentAwarenessPublishIdentity */
function agentAwarenessPublishIdentity(
  state: RelayAgentActivityState | null,
  subagentRequest: SubagentRequestAwareness | null = null,
): string | null {
  if (state === null) return null;
  const { updatedAt: _updatedAt, ...meaningfulState } = state;
  return JSON.stringify(
    subagentRequest === null ? meaningfulState : [meaningfulState, subagentRequest.requestId],
  );
}

function findTopLevelThreadId(
  child: ShellThread,
  threads: ReadonlyMap<string, ShellThread>,
): string | null {
  const seen = new Set<string>([child.id]);
  let current: ShellThread | undefined = child;
  while (
    current !== undefined &&
    (current.lineage.relationshipToParent === "subagent" || current.lineage.sideChat === true)
  ) {
    const parentId: string | null = current.lineage.parentThreadId;
    if (parentId === null || seen.has(parentId)) return null;
    seen.add(parentId);
    current = threads.get(parentId);
  }
  return current?.id ?? null;
}

const stateUpdatedAtMs = (state: RelayAgentActivityState): number =>
  Option.match(DateTime.make(state.updatedAt), {
    onNone: () => 0,
    onSome: (updatedAt) => updatedAt.epochMilliseconds,
  });

interface Published {
  readonly identity: string | null;
  readonly updatedAtMs: number;
}

/**
 * Turns successive shell snapshots into per-thread publishes. The server publishes on
 * orchestration events; the relay sees a snapshot every poll and applies the same rules to it.
 * A completion or a cleared state is held for `confirmMs` before it is published.
 */
export class AwarenessTracker {
  readonly #startedAtMs: number;
  readonly #confirmMs: number;
  readonly #published = new Map<string, Published>();
  readonly #deadlines = new Map<string, number>();
  readonly #heldCompletions = new Set<string>();

  constructor(options: {
    readonly startedAtMs: number;
    readonly confirmMs?: number;
    readonly publishedStates?: ReadonlyArray<RelayAgentActivityState>;
  }) {
    this.#startedAtMs = options.startedAtMs;
    this.#confirmMs = options.confirmMs ?? 5_000;
    for (const state of options.publishedStates ?? []) {
      this.#published.set(state.threadId, {
        identity: agentAwarenessPublishIdentity(state),
        updatedAtMs: stateUpdatedAtMs(state),
      });
    }
  }

  step(input: {
    readonly snapshot: ShellSnapshot;
    readonly environmentId: string;
    readonly nowMs: number;
  }): Array<Publish> {
    const { snapshot, environmentId, nowMs } = input;
    const threads = new Map<string, ShellThread>();
    for (const thread of snapshot.threads) {
      if (thread.deletedAt === null) threads.set(thread.id, thread);
    }
    const projects = new Map<string, ShellProject>(
      snapshot.projects.map((project) => [project.id, project]),
    );

    // AgentAwarenessRelay.ts tracks these per event (trackSubagentRequest); a snapshot has them all.
    const pendingByTopLevel = new Map<string, SubagentRequestAwareness>();
    for (const thread of threads.values()) {
      const request = thread.pendingRuntimeRequest;
      if (thread.archivedAt !== null || request === null || !subagentAwaitsUser(thread)) continue;
      const topLevelId = findTopLevelThreadId(thread, threads);
      if (topLevelId === null) continue;
      const current = pendingByTopLevel.get(topLevelId);
      if (current === undefined || DateTime.isGreaterThan(thread.updatedAt, current.updatedAt)) {
        pendingByTopLevel.set(topLevelId, {
          requestId: request.id,
          updatedAt: thread.updatedAt,
          waitsForInput: request.kind === "user_input",
        });
      }
    }

    const publishes: Array<Publish> = [];
    const evaluated = new Set<string>();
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

  #settle(threadId: string): void {
    this.#deadlines.delete(threadId);
    this.#heldCompletions.delete(threadId);
  }

  /** AgentAwarenessRelay.ts: publishThreadUnsafe, from the snapshot onwards. */
  #evaluate(input: {
    readonly threadId: string;
    readonly thread: ShellThread | null;
    readonly project: ShellProject | null;
    readonly pendingSubagentRequest: SubagentRequestAwareness | null;
    readonly environmentId: string;
    readonly nowMs: number;
  }): Publish | null {
    const { threadId, thread, project, environmentId, nowMs } = input;
    const snapshot = resolveAgentAwarenessRelayPublishSnapshot(input);
    const identity = agentAwarenessPublishIdentity(snapshot.state, snapshot.subagentWait);
    const published = this.#published.get(threadId);
    const terminal = snapshot.state?.phase === "completed" || snapshot.state?.phase === "failed";
    if (
      terminal &&
      published === undefined &&
      (thread === null || !terminalWorkSinceStart(thread, this.#startedAtMs))
    ) {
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
      published.identity === identity &&
      !(snapshot.state === null && this.#heldCompletions.has(threadId))
    ) {
      this.#settle(threadId);
      if (
        snapshot.state !== null &&
        !terminal &&
        stateUpdatedAtMs(snapshot.state) - published.updatedAtMs >= LIVE_ROW_KEEPALIVE_MS
      ) {
        this.#published.set(threadId, {
          identity,
          updatedAtMs: stateUpdatedAtMs(snapshot.state),
        });
        return { threadId, state: snapshot.state };
      }
      return null;
    }

    // Upstream confirms tombstones and completions: a run can end moments before its
    // continuation starts, and every move into completed alerts.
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
        thread !== null &&
        thread.archivedAt === null &&
        thread.settledOverride === "settled"
      ) {
        const unsettled = resolveAgentAwarenessRelayPublishSnapshot({
          environmentId,
          thread: { ...thread, settledOverride: null },
          project,
          pendingSubagentRequest: null,
        });
        if (unsettled.state?.phase === "completed") {
          this.#heldCompletions.delete(threadId);
          this.#deadlines.set(threadId, nowMs + this.#confirmMs);
          this.#published.set(threadId, {
            identity: agentAwarenessPublishIdentity(unsettled.state),
            updatedAtMs: stateUpdatedAtMs(unsettled.state),
          });
          return { threadId, state: unsettled.state };
        }
      }
    }

    this.#settle(threadId);
    if (snapshot.state === null) {
      if (published === undefined) return null;
      this.#published.delete(threadId);
    } else {
      this.#published.set(threadId, { identity, updatedAtMs: stateUpdatedAtMs(snapshot.state) });
    }
    return { threadId, state: snapshot.state };
  }
}
