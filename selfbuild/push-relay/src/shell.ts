// Decodes the JSON of GET /api/orchestration/shell with the upstream schema of each field the
// relay reads. Fields the relay does not read are ignored, so they may change freely upstream.

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { OrchestrationProjectShell, OrchestrationV2ThreadShell } from "./official.ts";

const thread = OrchestrationV2ThreadShell.fields;

export const ShellThread = Schema.Struct({
  id: thread.id,
  projectId: thread.projectId,
  title: thread.title,
  creationSource: thread.creationSource,
  modelSelection: thread.modelSelection,
  lineage: thread.lineage,
  delegatedFrom: thread.delegatedFrom,
  status: thread.status,
  activityRunStatus: thread.activityRunStatus,
  latestRunCompletedAt: thread.latestRunCompletedAt,
  latestRunStopRequested: thread.latestRunStopRequested,
  latestRunBackgroundWake: thread.latestRunBackgroundWake,
  pendingRuntimeRequest: thread.pendingRuntimeRequest,
  pendingGuestMessageCount: thread.pendingGuestMessageCount,
  pendingBackgroundTasks: thread.pendingBackgroundTasks,
  updatedAt: thread.updatedAt,
  archivedAt: thread.archivedAt,
  settledOverride: thread.settledOverride,
  snoozedUntil: thread.snoozedUntil,
  snoozedAt: thread.snoozedAt,
  deletedAt: thread.deletedAt,
});
export type ShellThread = typeof ShellThread.Type;

export const ShellProject = Schema.Struct({
  id: OrchestrationProjectShell.fields.id,
  title: OrchestrationProjectShell.fields.title,
});
export type ShellProject = typeof ShellProject.Type;

export interface ShellSnapshot {
  readonly threads: ReadonlyArray<ShellThread>;
  readonly projects: ReadonlyArray<ShellProject>;
  /** Threads the upstream schema rejected; they are left out of `threads`. */
  readonly undecodedThreads: number;
}

// The HTTP route encodes with the JSON codec of these schemas (ISO strings for DateTime).
const decodeThread = Schema.decodeUnknownOption(Schema.toCodecJson(ShellThread));
const decodeProject = Schema.decodeUnknownOption(Schema.toCodecJson(ShellProject));

const decodeAll = <A>(
  values: unknown,
  decode: (value: unknown) => Option.Option<A>,
): { readonly decoded: Array<A>; readonly rejected: number } => {
  const decoded: Array<A> = [];
  let rejected = 0;
  for (const value of Array.isArray(values) ? values : []) {
    const result = decode(value);
    if (Option.isSome(result)) decoded.push(result.value);
    else rejected += 1;
  }
  return { decoded, rejected };
};

export function decodeShellSnapshot(raw: {
  readonly threads?: unknown;
  readonly projects?: unknown;
}): ShellSnapshot {
  const threads = decodeAll(raw.threads, decodeThread);
  return {
    threads: threads.decoded,
    projects: decodeAll(raw.projects, decodeProject).decoded,
    undecodedThreads: threads.rejected,
  };
}
