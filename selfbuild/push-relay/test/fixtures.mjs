import { decodeShellSnapshot } from "../src/shell.ts";

export const ENVIRONMENT_ID = "env-1";
export const PROJECT = { id: "project-1", title: "Workspace" };

/** A thread as GET /api/orchestration/shell returns it, limited to the fields the relay reads. */
export function thread(overrides = {}) {
  return {
    id: "thread-1",
    projectId: PROJECT.id,
    title: "Fix the build",
    creationSource: "web",
    modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
    lineage: { parentThreadId: null, rootThreadId: "thread-1", relationshipToParent: null },
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunCompletedAt: null,
    settledOverride: null,
    archivedAt: null,
    deletedAt: null,
    updatedAt: "2026-12-13T10:00:00.000Z",
    ...overrides,
  };
}

export const snapshot = (...threads) => decodeShellSnapshot({ threads, projects: [PROJECT] });

export const T0 = Date.parse("2026-12-13T10:00:00.000Z");
