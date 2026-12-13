#!/usr/bin/env node
// t3self push relay: watches a t3 server's thread state and pushes it to APNs.
// Usage: node relay.mjs [--config <path>]   (default ~/.t3push/config.json, or $T3PUSH_CONFIG)

import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { setLocale } from "./src/aggregate.mjs";
import { ApnsClient } from "./src/apns.mjs";
import { AwarenessTracker } from "./src/awareness.mjs";
import { RelayCore } from "./src/core.mjs";
import { createRegistrationServer } from "./src/http.mjs";
import { Store } from "./src/store.mjs";
import { T3Client } from "./src/t3client.mjs";

const expand = (value) =>
  typeof value === "string" && value.startsWith("~/")
    ? NodePath.join(NodeOS.homedir(), value.slice(2))
    : value;

function loadConfig() {
  const flag = process.argv.indexOf("--config");
  const file = expand(
    flag >= 0 ? process.argv[flag + 1] : (process.env.T3PUSH_CONFIG ?? "~/.t3push/config.json"),
  );
  const config = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  for (const key of ["t3", "listen", "apns", "secretFile", "stateFile"]) {
    if (config[key] === undefined) throw new Error(`config ${file}: missing "${key}"`);
  }
  return config;
}

const log = (message, fields = {}) => {
  console.log(JSON.stringify({ at: new Date().toISOString(), message, ...fields }));
};

const config = loadConfig();
setLocale(config.locale ?? "en");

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
  remoteStart: config.apns.experimentalRemoteStart === true,
  log,
});
const t3 = new T3Client({
  origin: config.t3.origin,
  tokenFile: expand(config.t3.tokenFile),
  mint: config.t3.mint
    ? {
        ...config.t3.mint,
        bin: expand(config.t3.mint.bin),
        baseDir: expand(config.t3.mint.baseDir),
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
let lastPollError = null;
let stopping = false;

async function pollOnce() {
  const environmentId = await t3.environmentId();
  const snapshot = await t3.shell();
  lastPollOkAt = Date.now();
  if (lastPollError !== null) {
    log("t3 poll recovered");
    lastPollError = null;
  }
  for (const publish of tracker.step({ snapshot, environmentId, nowMs: Date.now() })) {
    await core.publish(publish);
  }
}

async function pollLoop() {
  for (;;) {
    if (stopping) return;
    try {
      await pollOnce();
    } catch (error) {
      const message = String(error?.message ?? error);
      if (message !== lastPollError) {
        log("t3 poll failed", { error: message });
        lastPollError = message;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

const server = createRegistrationServer({
  core,
  secret,
  log,
  health: () => ({
    ok: Date.now() - lastPollOkAt < POLL_HEALTHY_WITHIN_MS,
    lastPollOkAt: lastPollOkAt ? new Date(lastPollOkAt).toISOString() : null,
    devices: store.devices.size,
    rows: store.rows.size,
  }),
});
server.listen(config.listen.port, config.listen.host ?? "127.0.0.1", () => {
  log("relay listening", { host: config.listen.host ?? "127.0.0.1", port: server.address().port });
});

const sweepTimer = setInterval(() => {
  core
    .sweep({ refresh: Date.now() - lastPollOkAt < POLL_HEALTHY_WITHIN_MS })
    .catch((error) => log("sweep failed", { error: String(error?.message ?? error) }));
}, config.sweepMs ?? 30_000);

function stop() {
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

pollLoop();
