import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { makeLiveActivityPayload } from "../src/apns.ts";
import { RegistrationInvalidError, RelayCore } from "../src/core.ts";
import { Store } from "../src/store.ts";

const DEVICE_TOKEN = "a".repeat(64);
const ACTIVITY_TOKEN = "b".repeat(160);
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

function setup({ locale = "en", respond = () => ({ ok: true, status: 200, apnsId: "id" }) } = {}) {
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
  const core = new RelayCore({ store, apns, locale, now: () => clock.now });
  return { clock, sent, store, core };
}

const preferences = (overrides = {}) => ({
  liveActivitiesEnabled: true,
  notificationsEnabled: true,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
  ...overrides,
});

// The body the app sends: upstream's RelayDeviceRegistrationRequest.
const device = (overrides = {}) => ({
  deviceId: "device-0001",
  label: "iPhone",
  platform: "ios",
  iosMajorVersion: 27,
  appVersion: "2.5.0",
  bundleId: "com.example.t3self",
  apsEnvironment: "production",
  pushToken: DEVICE_TOKEN,
  preferences: preferences(),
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
      device({ preferences: preferences({ liveActivitiesEnabled: false }) }),
    );
    NodeAssert.equal(sent.at(-1).event, "end");
    await core.publish({ threadId: "thread-1", state: state("waiting_for_approval") });
    NodeAssert.equal(sent.at(-1).type, "push");
    NodeAssert.equal(sent.at(-1).notification.body, "Approval: Workspace");
  },
);

NodeTest.test(
  "notifications off: no notification push; the card update carries upstream's alert",
  async () => {
    const { sent, core } = setup();
    await core.registerDevice(
      device({ preferences: preferences({ notificationsEnabled: false }) }),
    );
    await core.publish({ threadId: "thread-1", state: state("waiting_for_approval") });
    NodeAssert.equal(sent.length, 0);
    await core.registerLiveActivity({ deviceId: "device-0001", activityPushToken: ACTIVITY_TOKEN });
    NodeAssert.equal(sent.at(-1).alert, null);
    await core.publish({ threadId: "thread-1", state: state("running") });
    await core.publish({ threadId: "thread-1", state: state("waiting_for_input") });
    NodeAssert.equal(sent.at(-1).event, "update");
    NodeAssert.deepEqual(sent.at(-1).alert, { title: "Fix the build", body: "Input: Workspace" });
    NodeAssert.ok(sent.every((entry) => entry.type === "live"));
  },
);

NodeTest.test("a registration that is not upstream's contract is refused", async () => {
  const { core } = setup();
  await NodeAssert.rejects(
    core.registerDevice({ deviceId: "device-0001", label: "iPhone", platform: "ios" }),
    RegistrationInvalidError,
  );
  await core.registerDevice(device());
  await NodeAssert.rejects(
    core.registerLiveActivity({ deviceId: "device-0001", activityPushToken: "not hex" }),
    RegistrationInvalidError,
  );
});

NodeTest.test("Chinese locale: card statuses, subtitle and alerts are localized", async () => {
  const { sent, core } = setup({ locale: "zh" });
  await core.registerDevice(device());
  await core.publish({ threadId: "thread-1", state: state("running") });
  await core.registerLiveActivity({ deviceId: "device-0001", activityPushToken: ACTIVITY_TOKEN });
  NodeAssert.equal(sent.at(-1).aggregate.subtitle, "代理工作中");
  NodeAssert.equal(sent.at(-1).aggregate.activities[0].status, "工作中");
  await core.publish({ threadId: "thread-1", state: state("waiting_for_approval") });
  NodeAssert.deepEqual(sent.at(-1).alert, { title: "Fix the build", body: "等你批准: Workspace" });
  await core.publish({
    threadId: "thread-2",
    state: state("waiting_for_input", { threadId: "thread-2", threadTitle: "Second" }),
  });
  await core.publish({ threadId: "thread-1", state: state("running") });
  await core.publish({
    threadId: "thread-3",
    state: state("waiting_for_input", { threadId: "thread-3", threadTitle: "Third" }),
  });
  NodeAssert.equal(sent.at(-1).alert.body, "等你输入: Workspace");
});

NodeTest.test("a running row upstream considers expired drops off the card", async () => {
  const { clock, sent, core } = setup();
  await core.registerDevice(device());
  await core.publish({ threadId: "thread-1", state: state("running") });
  await core.registerLiveActivity({ deviceId: "device-0001", activityPushToken: ACTIVITY_TOKEN });
  clock.now += 2 * 60 * 60_000 + 60_000;
  await core.sweep({ refresh: false });
  NodeAssert.equal(sent.at(-1).event, "end");
});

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

NodeTest.test("delivery health counts sends in a row that APNs did not accept", async () => {
  let answer = { ok: false, status: 0, reason: "timeout", apnsId: null };
  const { clock, core } = setup({ respond: () => answer });
  NodeAssert.deepEqual(core.deliveryHealth(), {
    lastOkAt: null,
    lastFailedAt: null,
    consecutiveFailures: 0,
    lastFailure: null,
  });
  await core.registerDevice(device());
  await core.publish({ threadId: "thread-1", state: state("waiting_for_approval") });
  clock.now += 60_000;
  await core.publish({
    threadId: "thread-2",
    state: state("waiting_for_approval", { threadId: "thread-2" }),
  });
  NodeAssert.equal(core.deliveryHealth().consecutiveFailures, 2);
  NodeAssert.deepEqual(core.deliveryHealth().lastFailure, { status: 0, reason: "timeout" });
  NodeAssert.equal(core.deliveryHealth().lastFailedAt, new Date(clock.now).toISOString());
  NodeAssert.equal(core.deliveryHealth().lastOkAt, null);

  answer = { ok: true, status: 200, apnsId: "id" };
  clock.now += 60_000;
  await core.publish({
    threadId: "thread-3",
    state: state("waiting_for_approval", { threadId: "thread-3" }),
  });
  NodeAssert.equal(core.deliveryHealth().consecutiveFailures, 0);
  NodeAssert.equal(core.deliveryHealth().lastOkAt, new Date(clock.now).toISOString());
  NodeAssert.deepEqual(core.deliveryHealth().lastFailure, { status: 0, reason: "timeout" });
});

NodeTest.test("a token APNs retired does not count as a failed delivery", async () => {
  const { core } = setup({
    respond: () => ({ ok: false, status: 410, reason: "Unregistered", apnsId: null }),
  });
  await core.registerDevice(device());
  await core.publish({ threadId: "thread-1", state: state("waiting_for_approval") });
  NodeAssert.equal(core.deliveryHealth().consecutiveFailures, 0);
  NodeAssert.equal(core.deliveryHealth().lastFailedAt, null);
});
