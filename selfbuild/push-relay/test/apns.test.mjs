/* oxlint-disable t3code/no-real-time-wait-in-tests -- these tests drive the APNs client over real sockets */
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp2 from "node:http2";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { ApnsClient } from "../src/apns.ts";

const DEVICE_TOKEN = "a".repeat(64);
const NOTIFICATION = {
  title: "Done",
  body: "Thread finished",
  environmentId: "env-1",
  threadId: "thread-1",
  deepLink: "t3code-self://thread/thread-1",
};

// `behave(requestNumber, stream)` answers a request itself and returns true, or returns
// false to get the default 200.
async function startApns(t, behave = () => false) {
  const requests = [];
  const sessions = new Set();
  let sessionCount = 0;
  const server = NodeHttp2.createServer();
  server.on("session", (session) => {
    sessionCount += 1;
    sessions.add(session);
    session.on("close", () => sessions.delete(session));
  });
  server.on("stream", (stream, headers) => {
    requests.push(headers[":path"]);
    const number = requests.length;
    stream.on("error", () => {});
    stream.resume();
    stream.on("end", () => {
      if (behave(number, stream)) return;
      stream.respond({ ":status": 200, "apns-id": `id-${number}` });
      stream.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3push-apns-"));
  const { privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const keyFile = NodePath.join(directory, "key.p8");
  NodeFS.writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const makeClient = (options = {}) => {
    const client = new ApnsClient({
      keyId: "KEYID12345",
      teamId: "TEAMID1234",
      bundleId: "com.example.t3self",
      keyFile,
      hosts: { sandbox: origin, production: origin },
      ...options,
    });
    t.after(() => client.close());
    return client;
  };
  t.after(() => {
    for (const session of sessions) session.destroy();
    server.close();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  });
  return { requests, makeClient, sessionCount: () => sessionCount };
}

const send = (client) =>
  client.sendPushNotification({
    environment: "sandbox",
    token: DEVICE_TOKEN,
    notification: NOTIFICATION,
  });

NodeTest.test("a send that loses its connection is retried once on a new one", async (t) => {
  const apns = await startApns(t, (number, stream) => {
    if (number !== 1) return false;
    stream.session.destroy();
    return true;
  });
  const result = await send(apns.makeClient());
  NodeAssert.equal(result.ok, true);
  NodeAssert.equal(result.status, 200);
  NodeAssert.match(result.retriedAfter, /^transport:/);
  NodeAssert.equal(apns.requests.length, 2);
  NodeAssert.equal(apns.sessionCount(), 2);
});

NodeTest.test(
  "a send that gets no answer times out and is retried on a new connection",
  async (t) => {
    const apns = await startApns(t, (number) => number === 1);
    const result = await send(apns.makeClient({ requestTimeoutMs: 150 }));
    NodeAssert.equal(result.ok, true);
    NodeAssert.equal(result.retriedAfter, "transport:timeout");
    NodeAssert.equal(apns.requests.length, 2);
    NodeAssert.equal(apns.sessionCount(), 2);
  },
);

NodeTest.test("a send whose retry also gets no answer reports the transport failure", async (t) => {
  const apns = await startApns(t, () => true);
  const result = await send(apns.makeClient({ requestTimeoutMs: 100 }));
  NodeAssert.equal(result.ok, false);
  NodeAssert.equal(result.status, 0);
  NodeAssert.equal(result.reason, "transport:timeout");
  NodeAssert.equal(apns.requests.length, 2);
});

NodeTest.test("an APNs rejection is not retried", async (t) => {
  const apns = await startApns(t, (_number, stream) => {
    stream.respond({ ":status": 410 });
    stream.end(JSON.stringify({ reason: "Unregistered" }));
    return true;
  });
  const result = await send(apns.makeClient());
  NodeAssert.equal(result.ok, false);
  NodeAssert.equal(result.status, 410);
  NodeAssert.equal(result.reason, "Unregistered");
  NodeAssert.equal(result.retriedAfter, undefined);
  NodeAssert.equal(apns.requests.length, 1);
});

NodeTest.test("back-to-back sends share a connection; an idle one is replaced", async (t) => {
  const apns = await startApns(t);
  const client = apns.makeClient({ sessionIdleLimitMs: 80 });
  NodeAssert.equal((await send(client)).ok, true);
  NodeAssert.equal((await send(client)).ok, true);
  NodeAssert.equal(apns.sessionCount(), 1);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const result = await send(client);
  NodeAssert.equal(result.ok, true);
  NodeAssert.equal(result.retriedAfter, undefined);
  NodeAssert.equal(apns.sessionCount(), 2);
  NodeAssert.equal(apns.requests.length, 3);
});
