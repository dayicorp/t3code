// APNs provider client: HTTP/2 with an ES256 provider token.
// Request shapes follow infra/relay/src/agentActivity/ApnsClient.ts.

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp2 from "node:http2";

import { MAX_SUMMARY_TEXT_LENGTH, truncateText } from "./aggregate.mjs";

const LIVE_ACTIVITY_NAME = "AgentActivity";
const LIVE_ACTIVITY_ATTRIBUTES_TYPE = "LiveActivityAttributes";
const STALE_AFTER_SECONDS = 10 * 60;
const MAX_LIVE_ACTIVITY_PAYLOAD_BYTES = 4096;
const MIN_FITTED_TEXT_LENGTH = 8;
const PROVIDER_TOKEN_TTL_MS = 40 * 60 * 1_000;
const REQUEST_TIMEOUT_MS = 10_000;
const PERMANENT_TOKEN_REASONS = new Set([
  "BadDeviceToken",
  "DeviceTokenNotForTopic",
  "Unregistered",
  "ExpiredToken",
]);

const HOSTS = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
};

const base64url = (input) => Buffer.from(input).toString("base64url");

const contentState = (aggregate) => ({
  name: LIVE_ACTIVITY_NAME,
  props: JSON.stringify(aggregate),
});

const alertPayload = (alert) => ({
  alert: { title: alert.title, body: alert.body, sound: "default" },
});

// iOS drops an end event that has no content-state ("Incoming message does not contain a
// payload", seen on iOS 27), so an end always carries one and removes the card at once.
function buildLiveActivityPayload({ event, aggregate, alert, nowSeconds }) {
  if (event === "end") {
    return {
      aps: {
        timestamp: nowSeconds,
        event: "end",
        "content-state": contentState(aggregate),
        ...(alert ? alertPayload(alert) : {}),
        "dismissal-date": nowSeconds,
      },
    };
  }
  return {
    aps: {
      timestamp: nowSeconds,
      event,
      ...(event === "start"
        ? { "attributes-type": LIVE_ACTIVITY_ATTRIBUTES_TYPE, attributes: {} }
        : {}),
      ...(alert ? alertPayload(alert) : {}),
      "content-state": contentState(aggregate),
      "stale-date": nowSeconds + STALE_AFTER_SECONDS,
    },
  };
}

const fits = (payload) =>
  Buffer.byteLength(JSON.stringify(payload)) <= MAX_LIVE_ACTIVITY_PAYLOAD_BYTES;

/** Shortens titles, then drops trailing rows, until the payload fits APNs' 4 KB limit. */
export function makeLiveActivityPayload(input) {
  let payload = buildLiveActivityPayload(input);
  const aggregate = input.aggregate;
  if (!aggregate) return payload;
  let rowCount = aggregate.activities.length;
  let maxTextLength = MAX_SUMMARY_TEXT_LENGTH;
  while (!fits(payload) && (rowCount > 0 || maxTextLength > MIN_FITTED_TEXT_LENGTH)) {
    if (maxTextLength > MIN_FITTED_TEXT_LENGTH) {
      maxTextLength = Math.floor(maxTextLength * 0.8);
    } else {
      rowCount -= 1;
      maxTextLength = MAX_SUMMARY_TEXT_LENGTH;
    }
    payload = buildLiveActivityPayload({
      ...input,
      aggregate: {
        ...aggregate,
        activities: aggregate.activities.slice(0, rowCount).map((row) => ({
          ...row,
          projectTitle: truncateText(row.projectTitle, maxTextLength),
          threadTitle: truncateText(row.threadTitle, maxTextLength),
          modelTitle: truncateText(row.modelTitle, maxTextLength),
        })),
      },
      alert: input.alert
        ? {
            title: truncateText(input.alert.title, maxTextLength),
            body: truncateText(input.alert.body, maxTextLength),
          }
        : null,
    });
  }
  return payload;
}

export function makePushNotificationPayload(notification) {
  return {
    aps: {
      alert: { title: notification.title, body: notification.body },
      sound: "default",
      "thread-id":
        notification.threadId.length > 0
          ? `${notification.environmentId}/${notification.threadId}`
          : "t3-agent-alerts",
    },
    // expo-notifications exposes userInfo.body as notification.content.data.
    body: {
      environmentId: notification.environmentId,
      threadId: notification.threadId,
      deepLink: notification.deepLink,
    },
  };
}

export function isPermanentTokenFailure(result) {
  return (
    !result.ok &&
    (result.status === 410 || (result.status === 400 && PERMANENT_TOKEN_REASONS.has(result.reason)))
  );
}

export class ApnsClient {
  #keyId;
  #teamId;
  #bundleId;
  #privateKey;
  #sessions = new Map();
  #providerToken = null;
  #hosts;

  constructor({ keyId, teamId, bundleId, keyFile, hosts = HOSTS }) {
    this.#keyId = keyId;
    this.#teamId = teamId;
    this.#bundleId = bundleId;
    this.#privateKey = NodeCrypto.createPrivateKey(NodeFS.readFileSync(keyFile));
    this.#hosts = hosts;
  }

  #jwt(nowMs) {
    if (this.#providerToken && nowMs - this.#providerToken.issuedAtMs < PROVIDER_TOKEN_TTL_MS) {
      return this.#providerToken.value;
    }
    const header = base64url(JSON.stringify({ alg: "ES256", kid: this.#keyId }));
    const claims = base64url(JSON.stringify({ iss: this.#teamId, iat: Math.floor(nowMs / 1_000) }));
    const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${claims}`), {
      key: this.#privateKey,
      dsaEncoding: "ieee-p1363",
    });
    const value = `${header}.${claims}.${base64url(signature)}`;
    this.#providerToken = { value, issuedAtMs: nowMs };
    return value;
  }

  #session(environment) {
    const existing = this.#sessions.get(environment);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const session = NodeHttp2.connect(this.#hosts[environment]);
    const drop = () => {
      if (this.#sessions.get(environment) === session) this.#sessions.delete(environment);
    };
    session.on("error", drop);
    session.on("close", drop);
    session.on("goaway", drop);
    this.#sessions.set(environment, session);
    return session;
  }

  #post({ environment, token, headers, payload }) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      let request;
      try {
        request = this.#session(environment).request({
          ":method": "POST",
          ":path": `/3/device/${token}`,
          authorization: `bearer ${this.#jwt(Date.now())}`,
          "content-type": "application/json",
          ...headers,
        });
      } catch (error) {
        finish({
          ok: false,
          status: 0,
          reason: `transport:${error.code ?? error.message}`,
          apnsId: null,
        });
        return;
      }
      let status = 0;
      let apnsId = null;
      let body = "";
      request.setEncoding("utf8");
      request.setTimeout(REQUEST_TIMEOUT_MS, () => {
        request.close(NodeHttp2.constants.NGHTTP2_CANCEL);
        finish({ ok: false, status: 0, reason: "transport:timeout", apnsId: null });
      });
      request.on("response", (responseHeaders) => {
        status = Number(responseHeaders[":status"]);
        apnsId = responseHeaders["apns-id"] ?? null;
      });
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("error", (error) => {
        finish({
          ok: false,
          status: 0,
          reason: `transport:${error.code ?? error.message}`,
          apnsId: null,
        });
      });
      request.on("end", () => {
        let reason;
        if (body.trim().length > 0) {
          try {
            reason = JSON.parse(body).reason ?? body;
          } catch {
            reason = body;
          }
        }
        finish({
          ok: status >= 200 && status < 300,
          status,
          ...(reason ? { reason } : {}),
          apnsId,
        });
      });
      request.end(JSON.stringify(payload));
    });
  }

  /** event: "start" | "update" | "end". */
  sendLiveActivity({ environment, token, event, aggregate, alert = null, nowMs }) {
    return this.#post({
      environment,
      token,
      headers: {
        "apns-push-type": "liveactivity",
        "apns-topic": `${this.#bundleId}.push-type.liveactivity`,
        "apns-priority": event === "update" && !alert ? "5" : "10",
      },
      payload: makeLiveActivityPayload({
        event,
        aggregate,
        alert,
        nowSeconds: Math.floor(nowMs / 1_000),
      }),
    });
  }

  sendPushNotification({ environment, token, notification }) {
    return this.#post({
      environment,
      token,
      headers: {
        "apns-push-type": "alert",
        "apns-topic": this.#bundleId,
        "apns-priority": "10",
      },
      payload: makePushNotificationPayload(notification),
    });
  }

  close() {
    for (const session of this.#sessions.values()) session.close();
    this.#sessions.clear();
  }
}
