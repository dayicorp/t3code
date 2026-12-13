/* oxlint-disable t3code/no-wall-clock-in-tests, t3code/no-real-time-wait-in-tests, t3code/no-polling-loop-in-tests -- these tests drive the relay as a subprocess over real sockets */
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

import { PROJECT, thread } from "./fixtures.mjs";

// The bundle `./build.sh` writes: these tests run what gets deployed.
const RELAY = NodePath.join(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
  "dist",
  "relay.mjs",
);
if (!NodeFS.existsSync(RELAY)) throw new Error(`${RELAY} is missing; run ./build.sh first`);
const SECRET = "s".repeat(48);
const T3_TOKEN = "t3-session-token";
const DEVICE_TOKEN = "a".repeat(64);
const ACTIVITY_TOKEN = "b".repeat(160);

const listen = (server) =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

async function until(predicate, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function fakeApns(respond = () => ({ status: 200 })) {
  const requests = [];
  const server = NodeHttp2.createServer();
  server.on("stream", (stream, headers) => {
    let body = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => (body += chunk));
    stream.on("end", () => {
      const request = { path: headers[":path"], headers, payload: JSON.parse(body) };
      requests.push(request);
      const { status, reason } = respond(request);
      stream.respond({ ":status": status, "apns-id": `id-${requests.length}` });
      stream.end(reason ? JSON.stringify({ reason }) : "");
    });
  });
  return { server, requests };
}

async function startRelay(t, { sandboxRespond, productionRespond } = {}) {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3push-test-"));
  const sandbox = fakeApns(sandboxRespond);
  const production = fakeApns(productionRespond);
  const state = { threads: [], authorizations: [] };
  const t3 = NodeHttp.createServer((request, response) => {
    if (request.url === "/.well-known/t3/environment") {
      response.end(JSON.stringify({ environmentId: "env-1" }));
      return;
    }
    state.authorizations.push(request.headers.authorization);
    if (request.headers.authorization !== `Bearer ${T3_TOKEN}`) {
      response.writeHead(401).end("{}");
      return;
    }
    response.end(
      JSON.stringify({ threads: state.threads, archivedThreads: [], projects: [PROJECT] }),
    );
  });
  const [sandboxPort, productionPort, t3Port] = await Promise.all([
    listen(sandbox.server),
    listen(production.server),
    listen(t3),
  ]);
  const { privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  NodeFS.writeFileSync(
    NodePath.join(directory, "key.p8"),
    privateKey.export({ type: "pkcs8", format: "pem" }),
  );
  NodeFS.writeFileSync(NodePath.join(directory, "secret"), SECRET);
  NodeFS.writeFileSync(NodePath.join(directory, "t3.token"), T3_TOKEN);
  NodeFS.writeFileSync(
    NodePath.join(directory, "config.json"),
    JSON.stringify({
      t3: {
        origin: `http://127.0.0.1:${t3Port}`,
        tokenFile: NodePath.join(directory, "t3.token"),
        pollMs: 50,
        confirmMs: 300,
      },
      listen: { host: "127.0.0.1", port: 0 },
      secretFile: NodePath.join(directory, "secret"),
      stateFile: NodePath.join(directory, "state.json"),
      sweepMs: 100_000,
      apns: {
        keyId: "KEYID12345",
        teamId: "TEAMID1234",
        bundleId: "com.example.t3self",
        keyFile: NodePath.join(directory, "key.p8"),
        environment: "sandbox",
        hosts: {
          sandbox: `http://127.0.0.1:${sandboxPort}`,
          production: `http://127.0.0.1:${productionPort}`,
        },
      },
    }),
  );
  const child = NodeChildProcess.spawn(
    process.execPath,
    [RELAY, "--config", NodePath.join(directory, "config.json")],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const logs = [];
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    for (const line of chunk.split("\n")) if (line.trim()) logs.push(JSON.parse(line));
  });
  child.stderr.on("data", (chunk) => (stderr += chunk));
  t.after(async () => {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    for (const server of [sandbox.server, production.server, t3]) server.close();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  });
  const port = await until(
    () => logs.find((entry) => entry.message === "relay listening")?.port,
    `relay start (${stderr})`,
  );
  const call = (method, pathname, body, secret = SECRET) =>
    fetch(`http://127.0.0.1:${port}${pathname}`, {
      method,
      headers: {
        ...(secret ? { authorization: `Bearer ${secret}` } : {}),
        "content-type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  return { call, state, sandbox, production, logs, directory };
}

const device = (overrides = {}) => ({
  deviceId: "device-0001",
  label: "iPhone",
  platform: "ios",
  iosMajorVersion: 27,
  appVersion: "2.5.0",
  bundleId: "com.example.t3self",
  apsEnvironment: "production",
  pushToken: DEVICE_TOKEN,
  preferences: {
    liveActivitiesEnabled: true,
    notificationsEnabled: true,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
  },
  ...overrides,
});

const running = () =>
  thread({
    status: "running",
    activityRunStatus: "running",
    updatedAt: new Date().toISOString(),
  });
const approval = () =>
  thread({
    status: "running",
    activityRunStatus: "running",
    pendingRuntimeRequest: {
      id: "request-1",
      kind: "command",
      createdAt: new Date().toISOString(),
    },
    updatedAt: new Date().toISOString(),
  });
const completed = () =>
  thread({
    status: "completed",
    latestRunCompletedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

const props = (request) => JSON.parse(request.payload.aps["content-state"].props);

NodeTest.test("registration routes need the bearer secret", async (t) => {
  const relay = await startRelay(t);
  NodeAssert.equal((await relay.call("POST", "/v1/devices", device(), "wrong")).status, 401);
  NodeAssert.equal((await relay.call("GET", "/v1/agent-activity", null, null)).status, 401);
  NodeAssert.equal((await relay.call("GET", "/healthz", null, null)).status, 200);
  NodeAssert.equal((await relay.call("POST", "/v1/devices", { deviceId: "x" })).status, 400);
  NodeAssert.equal((await relay.call("POST", "/v1/devices", device())).status, 200);
  NodeAssert.equal(
    (
      await relay.call("POST", "/v1/live-activities", {
        deviceId: "nobody-00",
        activityPushToken: ACTIVITY_TOKEN,
      })
    ).status,
    400,
  );
});

NodeTest.test(
  "a device without a Live Activity gets alert pushes for approval and completion",
  async (t) => {
    const relay = await startRelay(t);
    await relay.call("POST", "/v1/devices", device());
    relay.state.threads = [running()];
    await until(
      async () => (await (await relay.call("GET", "/v1/agent-activity")).json()).aggregate,
      "aggregate",
    );
    NodeAssert.equal(relay.sandbox.requests.length, 0);

    relay.state.threads = [approval()];
    const [approvalPush] = await until(
      () => relay.sandbox.requests.length === 1 && relay.sandbox.requests,
      "approval push",
    );
    NodeAssert.equal(approvalPush.path, `/3/device/${DEVICE_TOKEN}`);
    NodeAssert.equal(approvalPush.headers["apns-push-type"], "alert");
    NodeAssert.equal(approvalPush.headers["apns-topic"], "com.example.t3self");
    NodeAssert.match(approvalPush.headers.authorization, /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    NodeAssert.deepEqual(approvalPush.payload.aps.alert, {
      title: "Fix the build",
      body: "Approval: Workspace",
    });
    NodeAssert.deepEqual(approvalPush.payload.body, {
      environmentId: "env-1",
      threadId: "thread-1",
      deepLink: "/threads/env-1/thread-1",
    });

    relay.state.threads = [completed()];
    await until(() => relay.sandbox.requests.length === 2, "completion push");
    NodeAssert.deepEqual(relay.sandbox.requests[1].payload.aps.alert, {
      title: "Fix the build",
      body: "Done: Workspace",
    });
  },
);

NodeTest.test(
  "a registered Live Activity is updated, alerted and keeps the completed card",
  async (t) => {
    const relay = await startRelay(t);
    await relay.call("POST", "/v1/devices", device());
    relay.state.threads = [running()];
    await until(
      async () => (await (await relay.call("GET", "/v1/agent-activity")).json()).aggregate,
      "aggregate",
    );
    await relay.call("POST", "/v1/live-activities", {
      deviceId: "device-0001",
      activityPushToken: ACTIVITY_TOKEN,
    });

    const [replay] = await until(
      () => relay.sandbox.requests.length === 1 && relay.sandbox.requests,
      "replay",
    );
    NodeAssert.equal(replay.path, `/3/device/${ACTIVITY_TOKEN}`);
    NodeAssert.equal(replay.headers["apns-push-type"], "liveactivity");
    NodeAssert.equal(replay.headers["apns-topic"], "com.example.t3self.push-type.liveactivity");
    NodeAssert.equal(replay.headers["apns-priority"], "5");
    NodeAssert.equal(replay.payload.aps.event, "update");
    NodeAssert.equal(replay.payload.aps["content-state"].name, "AgentActivity");
    NodeAssert.equal(replay.payload.aps.alert, undefined);
    NodeAssert.equal(props(replay).activeCount, 1);
    NodeAssert.equal(props(replay).activities[0].status, "Working");

    // Re-registering the same token replays nothing new.
    await relay.call("POST", "/v1/live-activities", {
      deviceId: "device-0001",
      activityPushToken: ACTIVITY_TOKEN,
    });

    relay.state.threads = [approval()];
    await until(() => relay.sandbox.requests.length === 2, "approval update");
    const attention = relay.sandbox.requests[1];
    NodeAssert.equal(attention.headers["apns-priority"], "10");
    NodeAssert.equal(attention.payload.aps.alert.body, "Approval: Workspace");
    NodeAssert.equal(props(attention).activities[0].phase, "waiting_for_approval");

    relay.state.threads = [completed()];
    await until(() => relay.sandbox.requests.length === 3, "completion update");
    const done = relay.sandbox.requests[2];
    NodeAssert.equal(done.payload.aps.event, "update");
    NodeAssert.equal(done.payload.aps.alert.body, "Done: Workspace");
    NodeAssert.equal(props(done).activeCount, 0);
    // Only Live Activity pushes: the card's alert replaces the separate notification.
    NodeAssert.ok(
      relay.sandbox.requests.every(
        (request) => request.headers["apns-push-type"] === "liveactivity",
      ),
    );

    const saved = JSON.parse(
      NodeFS.readFileSync(NodePath.join(relay.directory, "state.json"), "utf8"),
    );
    NodeAssert.equal(saved.devices[0].activityPushToken, ACTIVITY_TOKEN);
    NodeAssert.equal(
      NodeFS.statSync(NodePath.join(relay.directory, "state.json")).mode & 0o777,
      0o600,
    );
  },
);

NodeTest.test(
  "a token from the other APNs environment is retried there and remembered",
  async (t) => {
    const relay = await startRelay(t, {
      sandboxRespond: () => ({ status: 400, reason: "BadDeviceToken" }),
    });
    await relay.call("POST", "/v1/devices", device());
    relay.state.threads = [approval()];
    await until(() => relay.production.requests.length === 1, "production retry");
    NodeAssert.equal(relay.sandbox.requests.length, 1);
    relay.state.threads = [completed()];
    await until(() => relay.production.requests.length === 2, "second production push");
    NodeAssert.equal(relay.sandbox.requests.length, 1);
  },
);

NodeTest.test("a token APNs no longer accepts is dropped", async (t) => {
  const reject = () => ({ status: 410, reason: "Unregistered" });
  const relay = await startRelay(t, { sandboxRespond: reject, productionRespond: reject });
  await relay.call("POST", "/v1/devices", device());
  relay.state.threads = [approval()];
  await until(() => relay.sandbox.requests.length === 1, "rejected push");
  await until(
    () => relay.logs.some((entry) => entry.message === "delivery" && entry.ok === false),
    "delivery log",
  );
  relay.state.threads = [completed()];
  await new Promise((resolve) => setTimeout(resolve, 700));
  NodeAssert.equal(relay.sandbox.requests.length, 1);
  NodeAssert.equal(relay.production.requests.length, 0);
});
