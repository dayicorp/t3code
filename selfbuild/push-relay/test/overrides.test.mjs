import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { endedAggregate, localizeAggregate, localizedAlertForRows } from "../src/overrides.ts";

const row = (threadId, phase, status) => ({
  environmentId: "env-1",
  threadId,
  projectTitle: "Workspace",
  threadTitle: `Thread ${threadId}`,
  modelTitle: "model",
  phase,
  status,
  updatedAt: "2026-12-13T10:00:00.000Z",
  deepLink: `/threads/env-1/${threadId}`,
});

NodeTest.test("English output is upstream's, untouched", () => {
  const aggregate = {
    title: "T3 Code",
    subtitle: "Agent work in progress",
    activeCount: 1,
    updatedAt: "2026-12-13T10:00:00.000Z",
    activities: [row("a", "running", "Working")],
  };
  NodeAssert.equal(localizeAggregate(aggregate, "en"), aggregate);
  NodeAssert.deepEqual(
    localizedAlertForRows(
      [row("a", "waiting_for_input", "Input"), row("b", "waiting_for_approval", "Approval")],
      "en",
    ),
    { title: "2 agents need attention", body: "Thread a, Thread b" },
  );
});

NodeTest.test("Chinese replaces statuses, the subtitle and the count line only", () => {
  const terminal = localizeAggregate(
    {
      title: "T3 Code",
      subtitle: "Agent work failed",
      activeCount: 0,
      updatedAt: "2026-12-13T10:00:00.000Z",
      activities: [row("a", "failed", "Failed"), row("b", "completed", "Done")],
    },
    "zh",
  );
  NodeAssert.equal(terminal.title, "T3 Code");
  NodeAssert.equal(terminal.subtitle, "代理运行失败");
  NodeAssert.deepEqual(
    terminal.activities.map((entry) => entry.status),
    ["失败", "已完成"],
  );
  NodeAssert.deepEqual(localizedAlertForRows(terminal.activities, "zh"), {
    title: "2 个代理已结束",
    body: "Thread a, Thread b",
  });
  NodeAssert.deepEqual(localizedAlertForRows([row("a", "waiting_for_input", "等你输入")], "zh"), {
    title: "Thread a",
    body: "等你输入: Workspace",
  });
  NodeAssert.equal(localizedAlertForRows([], "zh"), null);
});

NodeTest.test("an ended card still has content", () => {
  const ended = endedAggregate(Date.parse("2026-12-13T10:00:00.000Z"), "zh");
  NodeAssert.equal(ended.activeCount, 0);
  NodeAssert.deepEqual(ended.activities, []);
  NodeAssert.equal(ended.subtitle, "没有运行中的代理");
});
