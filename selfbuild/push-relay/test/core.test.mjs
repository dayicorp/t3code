import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { makeLiveActivityPayload } from "../src/apns.mjs";
import { RelayCore } from "../src/core.mjs";
import { Store } from "../src/store.mjs";

const DEVICE_TOKEN = "a".repeat(64);
const ACTIVITY_TOKEN = "b".repeat(160);
const START_TOKEN = "c".repeat(160);
const T0 = Date.parse("2026-12-13T10:00:00.000Z");

function state(phase, overrides = {}) {
  return {
    environmentId: "env-1",
    threadId: "thread-1",
    projectTitle: "Workspace",
    threadTitle: "Fix the build",
    phase,
    headline: "headline",
    modelTitle: "model",
    updatedAt: new Date(T0).toISOString(),
    deepLink: "/threads/env-1/thread-1",
    ...overrides,
  };
}

function setup({
  remoteStart = false,
  respond = () => ({ ok: true, status: 200, apnsId: "id" }),
} = {}) {
  const clock = { now: T0 };
  const sent = [];
  const apns = {
    sendLiveActivity: async (input) => {
      sent.push({ type: "live", ...input });
      return respond(input);
    },
    sendPushNotification: async (input) => {
      sent.push({ type: "push", ...input });
      return respond(input);
    },
  };
  const store = new Store(null);
  const core = new RelayCore({ store, apns, remoteStart, now: () => clock.now });
  return { clock, sent, store, core };
}

const device = (overrides = {}) => ({
  deviceId: "device-0001",
  label: "iPhone",
  platform: "ios",
  pushToken: DEVICE_TOKEN,
  preferences: { liveActivitiesEnabled: true, notificationsEnabled: true },
  ...overrides,
});

NodeTest.test(
  "a card with nothing left to show is ended with final content and removed at once",
  async () => {
    const { clock, sent, store, core } = setup();
    await core.registerDevice(device());
    await core.publish({ threadId: "thread-1", state: state("running") });
    await core.registerLiveActivity({ deviceId: "device-0001", activityPushToken: ACTIVITY_TOKEN });
    NodeAssert.equal(sent.at(-1).event, "update");

    clock.now = T0 + 60_000;
    await core.publish({
      threadId: "thread-1",
      state: state("completed", { updatedAt: new Date(clock.now).toISOString() }),
    });
    NodeAssert.equal(sent.at(-1).event, "update");
    NodeAssert.equal(sent.at(-1).aggregate.activeCount, 0);
    NodeAssert.deepEqual(sent.at(-1).alert, { title: "Fix the build", body: "Done: Workspace" });

    // The completed row stays on the card for 15 minutes.
    clock.now += 10 * 60_000;
    const before = sent.length;
    await core.sweep();
    NodeAssert.equal(sent.length, before);

    clock.now += 6 * 60_000;
    await core.sweep();
    const end = sent.at(-1);
    NodeAssert.equal(end.event, "end");
    NodeAssert.equal(end.token, ACTIVITY_TOKEN);
    NodeAssert.equal(end.aggregate.activeCount, 0);
    NodeAssert.deepEqual(end.aggregate.activities, []);
    NodeAssert.equal(store.devices.get("device-0001").activityPushToken, null);
    NodeAssert.equal(store.rows.size, 0);

    const payload = makeLiveActivityPayload({
      event: "end",
      aggregate: end.aggregate,
      alert: null,
      nowSeconds: 1_000,
    });
    NodeAssert.equal(payload.aps["dismissal-date"], 1_000);
    NodeAssert.equal(payload.aps["content-state"].name, "AgentActivity");
  },
);

NodeTest.test("a freshly armed card with no work yet is kept for the grace period", async () => {
  const { clock, sent, core } = setup();
  await core.registerDevice(device());
  await core.registerLiveActivity({ deviceId: "device-0001", activityPushToken: ACTIVITY_TOKEN });
  await core.sweep();
  NodeAssert.equal(sent.length, 0);
  clock.now += 3 * 60_000;
  await core.sweep();
  NodeAssert.equal(sent.at(-1).event, "end");
});

NodeTest.test("an unchanged running card is re-sent before iOS marks it stale", async () => {
  const { clock, sent, core } = setup();
  await core.registerDevice(device());
  await core.publish({ threadId: "thread-1", state: state("running") });
  await core.registerLiveActivity({ deviceId: "device-0001", activityPushToken: ACTIVITY_TOKEN });
  NodeAssert.equal(sent.length, 1);
  clock.now += 2 * 60_000;
  await core.sweep();
  NodeAssert.equal(sent.length, 1);
  clock.now += 3 * 60_000;
  await core.sweep();
  NodeAssert.equal(sent.length, 2);
  NodeAssert.equal(sent[1].event, "update");
  NodeAssert.equal(sent[1].alert, null);
  // Polling is unhealthy: nothing claims the agent is still working.
  clock.now += 5 * 60_000;
  await core.sweep({ refresh: false });
  NodeAssert.equal(sent.length, 2);
});

NodeTest.test(
  "turning Live Activities off ends the card; alerts fall back to notifications",
  async () => {
    const { sent, core } = setup();
    await core.registerDevice(device());
    await core.publish({ threadId: "thread-1", state: state("running") });
    await core.registerLiveActivity({ deviceId: "device-0001", activityPushToken: ACTIVITY_TOKEN });
    await core.registerDevice(
      device({ preferences: { liveActivitiesEnabled: false, notificationsEnabled: true } }),
    );
    NodeAssert.equal(sent.at(-1).event, "end");
    await core.publish({ threadId: "thread-1", state: state("waiting_for_approval") });
    NodeAssert.equal(sent.at(-1).type, "push");
    NodeAssert.equal(sent.at(-1).notification.body, "Approval: Workspace");
  },
);

NodeTest.test("notifications off: the card still updates but nothing rings", async () => {
  const { sent, core } = setup();
  await core.registerDevice(
    device({ preferences: { liveActivitiesEnabled: true, notificationsEnabled: false } }),
  );
  await core.publish({ threadId: "thread-1", state: state("waiting_for_approval") });
  NodeAssert.equal(sent.length, 0);
  await core.registerLiveActivity({ deviceId: "device-0001", activityPushToken: ACTIVITY_TOKEN });
  await core.publish({ threadId: "thread-1", state: state("waiting_for_input") });
  NodeAssert.equal(sent.at(-1).event, "update");
  NodeAssert.equal(sent.at(-1).alert, null);
});

NodeTest.test(
  "remote start is off by default and sends a start push only when enabled",
  async () => {
    const off = setup();
    await off.core.registerDevice(device({ pushToStartToken: START_TOKEN }));
    await off.core.publish({ threadId: "thread-1", state: state("running") });
    NodeAssert.equal(off.sent.length, 0);

    const on = setup({ remoteStart: true });
    await on.core.registerDevice(device({ pushToStartToken: START_TOKEN }));
    await on.core.publish({ threadId: "thread-1", state: state("running") });
    NodeAssert.equal(on.sent.length, 1);
    NodeAssert.equal(on.sent[0].event, "start");
    NodeAssert.equal(on.sent[0].token, START_TOKEN);
    NodeAssert.ok(on.sent[0].alert);
    // No second start while the first is still waiting for its update token.
    await on.core.publish({
      threadId: "thread-2",
      state: state("running", { threadId: "thread-2" }),
    });
    NodeAssert.equal(on.sent.length, 1);
    const payload = makeLiveActivityPayload({ ...on.sent[0], nowSeconds: 1_000 });
    NodeAssert.equal(payload.aps["attributes-type"], "LiveActivityAttributes");
    NodeAssert.deepEqual(payload.aps.attributes, {});
  },
);

NodeTest.test("a reinstall with the same APNs token replaces the old device", async () => {
  const { store, core } = setup();
  await core.registerDevice(device());
  await core.registerDevice(device({ deviceId: "device-0002" }));
  NodeAssert.deepEqual([...store.devices.keys()], ["device-0002"]);
});

NodeTest.test("a card whose token APNs rejects is forgotten", async () => {
  const { sent, store, core } = setup({
    respond: (input) =>
      input.token === ACTIVITY_TOKEN
        ? { ok: false, status: 410, reason: "Unregistered", apnsId: null }
        : { ok: true, status: 200, apnsId: "id" },
  });
  await core.registerDevice(device());
  await core.publish({ threadId: "thread-1", state: state("running") });
  await core.registerLiveActivity({ deviceId: "device-0001", activityPushToken: ACTIVITY_TOKEN });
  NodeAssert.equal(store.devices.get("device-0001").activityPushToken, null);
  await core.publish({ threadId: "thread-1", state: state("waiting_for_approval") });
  NodeAssert.equal(sent.at(-1).type, "push");
});
