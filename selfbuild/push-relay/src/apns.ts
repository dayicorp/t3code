// APNs provider client: HTTP/2 with an ES256 provider token.
//
// The request bodies are those of infra/relay/src/agentActivity/ApnsClient.ts, whose builders
// are private to that module; each one ported here keeps its upstream name. The `end` event
// differs on purpose (overrides.ts #2).

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp2 from "node:http2";

import {
  MAX_SUMMARY_TEXT_LENGTH,
  truncateText,
  type AgentActivityAlert,
  type ApnsNotificationPayload,
  type RelayAgentActivityAggregateState,
} from "./official.ts";

const LIVE_ACTIVITY_NAME = "AgentActivity";
const STALE_AFTER_SECONDS = 10 * 60;
const MAX_LIVE_ACTIVITY_PAYLOAD_BYTES = 4096;
const MIN_FITTED_TEXT_LENGTH = 8;
const PROVIDER_TOKEN_TTL_MS = 40 * 60 * 1_000;
const REQUEST_TIMEOUT_MS = 10_000;
// A connection idle for longer than this is replaced before the next send.
const SESSION_IDLE_LIMIT_MS = 30_000;
const PERMANENT_TOKEN_REASONS = new Set([
  "BadDeviceToken",
  "DeviceTokenNotForTopic",
  "Unregistered",
  "ExpiredToken",
]);

type ApnsEnvironment = "sandbox" | "production";
export type ApnsHosts = Readonly<Record<ApnsEnvironment, string>>;

const HOSTS: ApnsHosts = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
};

export interface ApnsResult {
  readonly ok: boolean;
  readonly status: number;
  readonly reason?: string;
  readonly apnsId: string | null;
  /** Reason of the first attempt when the result comes from the retry. */
  readonly retriedAfter?: string;
}

export interface LiveActivitySend {
  readonly environment: ApnsEnvironment;
  readonly token: string;
  readonly event: "update" | "end";
  readonly aggregate: RelayAgentActivityAggregateState;
  /** overrides.ts #1: copy for the card's own labels, sent as the `text` prop. */
  readonly text?: Record<string, unknown> | null;
  readonly alert: AgentActivityAlert | null;
  readonly nowMs: number;
}

export interface PushNotificationSend {
  readonly environment: ApnsEnvironment;
  readonly token: string;
  readonly notification: ApnsNotificationPayload;
}

export interface ApnsSender {
  readonly sendLiveActivity: (input: LiveActivitySend) => Promise<ApnsResult>;
  readonly sendPushNotification: (input: PushNotificationSend) => Promise<ApnsResult>;
}

interface LiveActivityPayloadInput {
  readonly event: "update" | "end";
  readonly aggregate: RelayAgentActivityAggregateState;
  readonly text?: Record<string, unknown> | null;
  readonly alert: AgentActivityAlert | null;
  readonly nowSeconds: number;
}

const base64url = (input: string | Buffer): string => Buffer.from(input).toString("base64url");

/** ApnsClient.ts: contentState */
const contentState = (
  aggregate: RelayAgentActivityAggregateState,
  text: Record<string, unknown> | null | undefined,
) => ({
  name: LIVE_ACTIVITY_NAME,
  props: JSON.stringify(text ? { ...aggregate, text } : aggregate),
});

/** ApnsClient.ts: liveActivityAlertPayload */
const liveActivityAlertPayload = (alert: AgentActivityAlert) => ({
  alert: { title: alert.title, body: alert.body, sound: "default" },
});

/** ApnsClient.ts: buildLiveActivityRequest (payload only) */
function buildLiveActivityPayload(input: LiveActivityPayloadInput) {
  const { event, aggregate, text, alert, nowSeconds } = input;
  if (event === "end") {
    return {
      aps: {
        timestamp: nowSeconds,
        event,
        "content-state": contentState(aggregate, text),
        ...(alert ? liveActivityAlertPayload(alert) : {}),
        "dismissal-date": nowSeconds,
      },
    };
  }
  return {
    aps: {
      timestamp: nowSeconds,
      event,
      ...(alert ? liveActivityAlertPayload(alert) : {}),
      "content-state": contentState(aggregate, text),
      "stale-date": nowSeconds + STALE_AFTER_SECONDS,
    },
  };
}

const fitsLiveActivityLimit = (payload: unknown): boolean =>
  Buffer.byteLength(JSON.stringify(payload)) <= MAX_LIVE_ACTIVITY_PAYLOAD_BYTES;

/**
 * ApnsClient.ts: makeLiveActivityRequest (payload only). Shortens titles, then drops trailing
 * rows, until the payload fits APNs' 4 KB limit.
 */
export function makeLiveActivityPayload(input: LiveActivityPayloadInput) {
  let payload = buildLiveActivityPayload(input);
  const { aggregate } = input;
  let rowCount = aggregate.activities.length;
  let maxTextLength = MAX_SUMMARY_TEXT_LENGTH;
  while (
    !fitsLiveActivityLimit(payload) &&
    (rowCount > 0 || maxTextLength > MIN_FITTED_TEXT_LENGTH)
  ) {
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

/** ApnsClient.ts: makePushNotificationRequest (payload only) */
export function makePushNotificationPayload(notification: ApnsNotificationPayload) {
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

/** ApnsDeliveries.ts: isPermanentApnsTokenFailure */
export function isPermanentTokenFailure(result: ApnsResult): boolean {
  return (
    !result.ok &&
    (result.status === 410 ||
      (result.status === 400 &&
        result.reason !== undefined &&
        PERMANENT_TOKEN_REASONS.has(result.reason)))
  );
}

const transportFailure = (error: unknown): ApnsResult => {
  const detail = error as { readonly code?: string; readonly message?: string } | null;
  return {
    ok: false,
    status: 0,
    reason: `transport:${detail?.code ?? detail?.message ?? "unknown"}`,
    apnsId: null,
  };
};

interface ApnsPost {
  readonly environment: ApnsEnvironment;
  readonly token: string;
  readonly headers: Record<string, string>;
  readonly payload: unknown;
}

export class ApnsClient implements ApnsSender {
  readonly #keyId: string;
  readonly #teamId: string;
  readonly #bundleId: string;
  readonly #privateKey: NodeCrypto.KeyObject;
  readonly #hosts: ApnsHosts;
  readonly #requestTimeoutMs: number;
  readonly #sessionIdleLimitMs: number;
  readonly #sessions = new Map<
    ApnsEnvironment,
    { readonly session: NodeHttp2.ClientHttp2Session; usedAtMs: number }
  >();
  #providerToken: { readonly value: string; readonly issuedAtMs: number } | null = null;

  constructor(options: {
    readonly keyId: string;
    readonly teamId: string;
    readonly bundleId: string;
    readonly keyFile: string;
    readonly hosts?: ApnsHosts;
    readonly requestTimeoutMs?: number;
    readonly sessionIdleLimitMs?: number;
  }) {
    this.#keyId = options.keyId;
    this.#teamId = options.teamId;
    this.#bundleId = options.bundleId;
    this.#privateKey = NodeCrypto.createPrivateKey(NodeFS.readFileSync(options.keyFile));
    this.#hosts = options.hosts ?? HOSTS;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    this.#sessionIdleLimitMs = options.sessionIdleLimitMs ?? SESSION_IDLE_LIMIT_MS;
  }

  #jwt(nowMs: number): string {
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

  #dropSession(environment: ApnsEnvironment, session: NodeHttp2.ClientHttp2Session): void {
    if (this.#sessions.get(environment)?.session === session) this.#sessions.delete(environment);
    if (!session.destroyed) session.destroy();
  }

  #session(environment: ApnsEnvironment, nowMs: number): NodeHttp2.ClientHttp2Session {
    const existing = this.#sessions.get(environment);
    if (existing) {
      const { session } = existing;
      const usable =
        !session.closed &&
        !session.destroyed &&
        nowMs - existing.usedAtMs <= this.#sessionIdleLimitMs;
      if (usable) {
        existing.usedAtMs = nowMs;
        return session;
      }
      this.#dropSession(environment, session);
    }
    const session = NodeHttp2.connect(this.#hosts[environment]);
    const drop = () => {
      if (this.#sessions.get(environment)?.session === session) this.#sessions.delete(environment);
    };
    session.on("error", drop);
    session.on("close", drop);
    session.on("goaway", drop);
    this.#sessions.set(environment, { session, usedAtMs: nowMs });
    return session;
  }

  async #post(input: ApnsPost): Promise<ApnsResult> {
    const first = await this.#attempt(input);
    // Status 0 means no HTTP response arrived; #attempt has already dropped that connection.
    if (first.status !== 0) return first;
    const second = await this.#attempt(input);
    return { ...second, retriedAfter: first.reason ?? "transport:unknown" };
  }

  #attempt(input: ApnsPost): Promise<ApnsResult> {
    return new Promise((resolve) => {
      let settled = false;
      let session: NodeHttp2.ClientHttp2Session | null = null;
      const finish = (result: ApnsResult) => {
        if (settled) return;
        settled = true;
        if (result.status === 0 && session) this.#dropSession(input.environment, session);
        resolve(result);
      };
      let request: NodeHttp2.ClientHttp2Stream;
      try {
        session = this.#session(input.environment, Date.now());
        request = session.request({
          ":method": "POST",
          ":path": `/3/device/${input.token}`,
          authorization: `bearer ${this.#jwt(Date.now())}`,
          "content-type": "application/json",
          ...input.headers,
        });
      } catch (error) {
        finish(transportFailure(error));
        return;
      }
      let status = 0;
      let apnsId: string | null = null;
      let body = "";
      request.setEncoding("utf8");
      request.setTimeout(this.#requestTimeoutMs, () => {
        request.close(NodeHttp2.constants.NGHTTP2_CANCEL);
        finish({ ok: false, status: 0, reason: "transport:timeout", apnsId: null });
      });
      request.on("response", (responseHeaders) => {
        status = Number(responseHeaders[":status"]);
        const id = responseHeaders["apns-id"];
        apnsId = typeof id === "string" ? id : null;
      });
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("error", (error) => finish(transportFailure(error)));
      request.on("end", () => {
        let reason: string | undefined;
        if (body.trim().length > 0) {
          try {
            const parsed = JSON.parse(body) as { readonly reason?: unknown };
            reason = typeof parsed.reason === "string" ? parsed.reason : body;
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
      request.end(JSON.stringify(input.payload));
    });
  }

  sendLiveActivity(input: LiveActivitySend): Promise<ApnsResult> {
    return this.#post({
      environment: input.environment,
      token: input.token,
      headers: {
        "apns-push-type": "liveactivity",
        "apns-topic": `${this.#bundleId}.push-type.liveactivity`,
        "apns-priority": input.event === "update" && !input.alert ? "5" : "10",
      },
      payload: makeLiveActivityPayload({
        event: input.event,
        aggregate: input.aggregate,
        text: input.text ?? null,
        alert: input.alert,
        nowSeconds: Math.floor(input.nowMs / 1_000),
      }),
    });
  }

  sendPushNotification(input: PushNotificationSend): Promise<ApnsResult> {
    return this.#post({
      environment: input.environment,
      token: input.token,
      headers: {
        "apns-push-type": "alert",
        "apns-topic": this.#bundleId,
        "apns-priority": "10",
      },
      payload: makePushNotificationPayload(input.notification),
    });
  }

  close(): void {
    for (const { session } of this.#sessions.values()) session.close();
    this.#sessions.clear();
  }
}
