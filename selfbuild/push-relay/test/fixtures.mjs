export const ENVIRONMENT_ID = "env-1";
export const PROJECT = { id: "project-1", title: "Workspace" };

export function thread(overrides = {}) {
  return {
    id: "thread-1",
    projectId: PROJECT.id,
    title: "Fix the build",
    creationSource: "user",
    modelSelection: { model: "claude-opus-5-5" },
    lineage: { parentThreadId: null, rootThreadId: "thread-1", relationshipToParent: "root" },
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

export const snapshot = (...threads) => ({ threads, archivedThreads: [], projects: [PROJECT] });

export const T0 = Date.parse("2026-12-13T10:00:00.000Z");
