import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { AwarenessTracker, LIVE_ROW_KEEPALIVE_MS } from "../src/awareness.ts";
import { ENVIRONMENT_ID, snapshot, T0, thread } from "./fixtures.mjs";

const step = (tracker, nowMs, ...threads) =>
  tracker.step({ snapshot: snapshot(...threads), environmentId: ENVIRONMENT_ID, nowMs });

NodeTest.test("a running thread is published at once with its deep link", () => {
  const tracker = new AwarenessTracker({ startedAtMs: T0 });
  const [publish] = step(
    tracker,
    T0 + 1_000,
    thread({ status: "running", activityRunStatus: "running" }),
  );
  NodeAssert.equal(publish.state.phase, "running");
  NodeAssert.equal(publish.state.deepLink, "/threads/env-1/thread-1");
  NodeAssert.equal(publish.state.projectTitle, "Workspace");
  NodeAssert.deepEqual(
    step(tracker, T0 + 3_000, thread({ status: "running", activityRunStatus: "running" })),
    [],
  );
});

NodeTest.test("an idle thread publishes nothing", () => {
  const tracker = new AwarenessTracker({ startedAtMs: T0 });
  NodeAssert.deepEqual(step(tracker, T0 + 1_000, thread()), []);
});

NodeTest.test("a completion is held for the confirmation window", () => {
  const tracker = new AwarenessTracker({ startedAtMs: T0 });
  step(tracker, T0 + 1_000, thread({ status: "running", activityRunStatus: "running" }));
  const done = thread({ status: "completed", latestRunCompletedAt: "2026-12-13T10:00:02.000Z" });
  NodeAssert.deepEqual(step(tracker, T0 + 2_000, done), []);
  NodeAssert.deepEqual(step(tracker, T0 + 4_000, done), []);
  const [publish] = step(tracker, T0 + 7_500, done);
  NodeAssert.equal(publish.state.phase, "completed");
});

NodeTest.test("a continuation inside the hold suppresses the completion", () => {
  const tracker = new AwarenessTracker({ startedAtMs: T0 });
  const running = thread({ status: "running", activityRunStatus: "running" });
  step(tracker, T0 + 1_000, running);
  step(
    tracker,
    T0 + 2_000,
    thread({ status: "completed", latestRunCompletedAt: "2026-12-13T10:00:02.000Z" }),
  );
  NodeAssert.deepEqual(step(tracker, T0 + 4_000, running), []);
  NodeAssert.deepEqual(step(tracker, T0 + 9_000, running), []);
});

NodeTest.test("a completion from before the relay started is not announced", () => {
  const tracker = new AwarenessTracker({ startedAtMs: T0 });
  const old = thread({ status: "completed", latestRunCompletedAt: "2026-12-13T09:00:00.000Z" });
  NodeAssert.deepEqual(step(tracker, T0 + 1_000, old), []);
  NodeAssert.deepEqual(step(tracker, T0 + 10_000, old), []);
});

NodeTest.test("a failure is published without a hold and carries a fixed detail", () => {
  const tracker = new AwarenessTracker({ startedAtMs: T0 });
  step(tracker, T0 + 1_000, thread({ status: "running", activityRunStatus: "running" }));
  const [publish] = step(
    tracker,
    T0 + 2_000,
    thread({ status: "failed", latestRunCompletedAt: "2026-12-13T10:00:02.000Z" }),
  );
  NodeAssert.equal(publish.state.phase, "failed");
  NodeAssert.equal(publish.state.detail, "The agent run failed.");
});

NodeTest.test(
  "a pending approval wins over the run status, user input reads as waiting_for_input",
  () => {
    const tracker = new AwarenessTracker({ startedAtMs: T0 });
    const waiting = thread({
      status: "running",
      activityRunStatus: "running",
      pendingRuntimeRequest: {
        id: "request-1",
        kind: "command",
        createdAt: "2026-12-13T10:00:01.000Z",
      },
    });
    NodeAssert.equal(step(tracker, T0 + 1_000, waiting)[0].state.phase, "waiting_for_approval");
    const input = thread({
      status: "running",
      activityRunStatus: "running",
      pendingRuntimeRequest: {
        id: "request-2",
        kind: "user_input",
        createdAt: "2026-12-13T10:00:03.000Z",
      },
    });
    NodeAssert.equal(step(tracker, T0 + 3_000, input)[0].state.phase, "waiting_for_input");
  },
);

NodeTest.test("a waiting subagent surfaces on its top-level thread", () => {
  const tracker = new AwarenessTracker({ startedAtMs: T0 });
  const parent = thread({ status: "running", activityRunStatus: "running" });
  step(tracker, T0 + 1_000, parent);
  const child = thread({
    id: "thread-2",
    title: "child",
    creationSource: "mcp",
    lineage: {
      parentThreadId: "thread-1",
      rootThreadId: "thread-1",
      relationshipToParent: "subagent",
    },
    status: "running",
    activityRunStatus: "running",
    pendingRuntimeRequest: {
      id: "request-9",
      kind: "command",
      createdAt: "2026-12-13T10:00:02.000Z",
    },
    updatedAt: "2026-12-13T10:00:02.000Z",
  });
  const publishes = step(tracker, T0 + 2_000, parent, child);
  NodeAssert.equal(publishes.length, 1);
  NodeAssert.equal(publishes[0].threadId, "thread-1");
  NodeAssert.equal(publishes[0].state.phase, "waiting_for_approval");
});

NodeTest.test("an archived or deleted thread clears its row after the hold", () => {
  const tracker = new AwarenessTracker({ startedAtMs: T0 });
  step(tracker, T0 + 1_000, thread({ status: "running", activityRunStatus: "running" }));
  NodeAssert.deepEqual(step(tracker, T0 + 2_000), []);
  const [publish] = step(tracker, T0 + 8_000);
  NodeAssert.deepEqual(publish, { threadId: "thread-1", state: null });
  NodeAssert.deepEqual(step(tracker, T0 + 10_000), []);
});

NodeTest.test(
  "a thread settled during the hold still announces its completion, then clears",
  () => {
    const tracker = new AwarenessTracker({ startedAtMs: T0 });
    step(tracker, T0 + 1_000, thread({ status: "running", activityRunStatus: "running" }));
    const done = { status: "completed", latestRunCompletedAt: "2026-12-13T10:00:02.000Z" };
    step(tracker, T0 + 2_000, thread(done));
    const settled = thread({ ...done, settledOverride: "settled" });
    NodeAssert.deepEqual(step(tracker, T0 + 4_000, settled), []);
    NodeAssert.equal(step(tracker, T0 + 7_500, settled)[0].state.phase, "completed");
    NodeAssert.deepEqual(step(tracker, T0 + 9_000, settled), []);
    NodeAssert.deepEqual(step(tracker, T0 + 13_000, settled), [
      { threadId: "thread-1", state: null },
    ]);
  },
);

NodeTest.test("rows restored from disk are not re-announced", () => {
  const first = new AwarenessTracker({ startedAtMs: T0 });
  const running = thread({ status: "running", activityRunStatus: "running" });
  const [publish] = step(first, T0 + 1_000, running);
  const restarted = new AwarenessTracker({
    startedAtMs: T0 + 60_000,
    publishedStates: [publish.state],
  });
  NodeAssert.deepEqual(step(restarted, T0 + 61_000, running), []);
  const done = thread({ status: "completed", latestRunCompletedAt: "2026-12-13T10:00:30.000Z" });
  step(restarted, T0 + 62_000, done);
  NodeAssert.equal(step(restarted, T0 + 68_000, done)[0].state.phase, "completed");
});

NodeTest.test("a thread the upstream schema rejects is counted and left out", () => {
  const decoded = snapshot(
    thread({ status: "running" }),
    thread({ id: "thread-2", status: "bogus" }),
  );
  NodeAssert.equal(decoded.threads.length, 1);
  NodeAssert.equal(decoded.undecodedThreads, 1);
});

NodeTest.test("a blank title is not publishable, as upstream's publish schema rejects it", () => {
  const tracker = new AwarenessTracker({ startedAtMs: T0 });
  NodeAssert.deepEqual(
    step(
      tracker,
      T0 + 1_000,
      thread({ status: "running", activityRunStatus: "running", title: " " }),
    ),
    [],
  );
});

NodeTest.test("a live row is republished once its thread has moved past the keepalive", () => {
  const tracker = new AwarenessTracker({ startedAtMs: T0 });
  const running = (updatedAt) =>
    thread({ status: "running", activityRunStatus: "running", updatedAt });
  step(tracker, T0 + 1_000, running("2026-12-13T10:00:00.000Z"));
  NodeAssert.deepEqual(step(tracker, T0 + 60_000, running("2026-12-13T10:20:00.000Z")), []);
  const later = new Date(T0 + LIVE_ROW_KEEPALIVE_MS).toISOString();
  const [publish] = step(tracker, T0 + LIVE_ROW_KEEPALIVE_MS, running(later));
  NodeAssert.equal(publish.state.phase, "running");
  NodeAssert.equal(publish.state.updatedAt, later);
  NodeAssert.deepEqual(step(tracker, T0 + LIVE_ROW_KEEPALIVE_MS + 2_000, running(later)), []);
});
