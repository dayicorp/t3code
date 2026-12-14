#!/usr/bin/env node
// t3 push relay: watches a t3 server's thread state and pushes it to APNs.
// Usage: node relay.mjs [--config <path>]   (default ~/.t3push/config.json, or $T3PUSH_CONFIG)

import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ApnsClient, type ApnsHosts } from "./src/apns.ts";
import { AwarenessTracker } from "./src/awareness.ts";
import { RelayCore, type Log } from "./src/core.ts";
import { createRegistrationServer } from "./src/http.ts";
import type { Locale } from "./src/overrides.ts";
import { Store } from "./src/store.ts";
import { T3Client } from "./src/t3client.ts";

interface RelayConfig {
  readonly locale?: Locale;
  readonly t3: {
    readonly origin: string;
    readonly tokenFile: string;
    readonly mint?: { readonly bin: string; readonly baseDir?: string; readonly ttl?: string };
    readonly pollMs?: number;
    readonly confirmMs?: number;
  };
  readonly listen: { readonly host?: string; readonly port: number };
  readonly secretFile: string;
  readonly stateFile: string;
  readonly sweepMs?: number;
  readonly apns: {
    readonly keyId: string;
    readonly teamId: string;
    readonly bundleId: string;
    readonly keyFile: string;
    readonly environment?: "sandbox" | "production";
    readonly hosts?: ApnsHosts;
  };
}

const expand = (value: string): string =>
  value.startsWith("~/") ? NodePath.join(NodeOS.homedir(), value.slice(2)) : value;

function loadConfig(): RelayConfig {
  const flag = process.argv.indexOf("--config");
  const file = expand(
    (flag >= 0 ? process.argv[flag + 1] : undefined) ??
      process.env.T3PUSH_CONFIG ??
      "~/.t3push/config.json",
  );
  const config = JSON.parse(NodeFS.readFileSync(file, "utf8")) as Partial<RelayConfig>;
  for (const key of ["t3", "listen", "apns", "secretFile", "stateFile"] as const) {
    if (config[key] === undefined) throw new Error(`config ${file}: missing "${key}"`);
  }
  return config as RelayConfig;
}

const log: Log = (message, fields = {}) => {
  console.log(JSON.stringify({ at: new Date().toISOString(), message, ...fields }));
};
const errorText = (error: unknown): string => String((error as Error)?.message ?? error);

const config = loadConfig();

const secret = NodeFS.readFileSync(expand(config.secretFile), "utf8").trim();
if (secret.length < 32) throw new Error("secretFile must hold at least 32 characters");

const store = new Store(expand(config.stateFile));
const apns = new ApnsClient({
  keyId: config.apns.keyId,
  teamId: config.apns.teamId,
  bundleId: config.apns.bundleId,
  keyFile: expand(config.apns.keyFile),
  ...(config.apns.hosts ? { hosts: config.apns.hosts } : {}),
});
const core = new RelayCore({
  store,
  apns,
  apnsEnvironment: config.apns.environment ?? "sandbox",
  locale: config.locale === "zh" ? "zh" : "en",
  log,
});
const mint = config.t3.mint;
const t3 = new T3Client({
  origin: config.t3.origin,
  tokenFile: expand(config.t3.tokenFile),
  mint: mint
    ? {
        bin: expand(mint.bin),
        ttl: mint.ttl,
        baseDir: mint.baseDir === undefined ? undefined : expand(mint.baseDir),
      }
    : null,
});
const tracker = new AwarenessTracker({
  startedAtMs: Date.now(),
  confirmMs: config.t3.confirmMs ?? 5_000,
  publishedStates: core.rows,
});

const pollMs = config.t3.pollMs ?? 2_000;
const POLL_HEALTHY_WITHIN_MS = 30_000;
let lastPollOkAt = 0;
let lastPollError: string | null = null;
let undecodedThreads = 0;
let stopping = false;

async function pollOnce(): Promise<void> {
  const environmentId = await t3.environmentId();
  const snapshot = await t3.shell();
  lastPollOkAt = Date.now();
  if (lastPollError !== null) {
    log("t3 poll recovered");
    lastPollError = null;
  }
  if (snapshot.undecodedThreads !== undecodedThreads) {
    undecodedThreads = snapshot.undecodedThreads;
    // The t3 server sends threads this build's upstream schema does not accept: rebuild from a
    // matching upstream version (README, "Upgrading").
    log("threads not decoded", { count: undecodedThreads });
  }
  for (const publish of tracker.step({ snapshot, environmentId, nowMs: Date.now() })) {
    await core.publish(publish);
  }
}

async function pollLoop(): Promise<void> {
  for (;;) {
    if (stopping) return;
    try {
      await pollOnce();
    } catch (error) {
      const message = errorText(error);
      if (message !== lastPollError) {
        log("t3 poll failed", { error: message });
        lastPollError = message;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

const pollHealthy = (): boolean => Date.now() - lastPollOkAt < POLL_HEALTHY_WITHIN_MS;

const server = createRegistrationServer({
  core,
  secret,
  log,
  health: () => ({
    ok: pollHealthy(),
    lastPollOkAt: lastPollOkAt ? new Date(lastPollOkAt).toISOString() : null,
    devices: store.devices.size,
    rows: store.rows.size,
    undecodedThreads,
    apns: core.deliveryHealth(),
  }),
});
const host = config.listen.host ?? "127.0.0.1";
server.listen(config.listen.port, host, () => {
  const address = server.address();
  log("relay listening", { host, port: typeof address === "object" ? address?.port : null });
});

const sweepTimer = setInterval(() => {
  core
    .sweep({ refresh: pollHealthy() })
    .catch((error: unknown) => log("sweep failed", { error: errorText(error) }));
}, config.sweepMs ?? 30_000);

function stop(): void {
  if (stopping) return;
  stopping = true;
  clearInterval(sweepTimer);
  server.close();
  store.flush();
  apns.close();
  setTimeout(() => process.exit(0), 200).unref();
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

void pollLoop();
