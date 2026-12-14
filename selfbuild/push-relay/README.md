# t3self push relay

Pushes agent activity from a self-hosted t3 server straight to Apple Push Notification service,
for the self-build iOS app (`T3CODE_SELF_BUILD=1`, shown on the phone as "T3"). It replaces the
T3 Connect relay for two things: the Live Activity (Dynamic Island / Lock Screen card) and the
"agent finished / needs approval / needs input / failed" alerts. Traffic goes phone -> this
relay, and relay -> APNs. Nothing reaches T3's servers.

## How it works

```
t3 server (127.0.0.1:3773) --poll /api/orchestration/shell--> relay --HTTP/2--> APNs --> iPhone
iPhone app --register tokens, bearer secret, https--> reverse proxy --> relay
```

The relay is an ordinary read-only t3 client: a bearer session with the `orchestration:read`
scope, polled every 2 s. The t3 server's configuration and T3 Connect link state are untouched.

### What is upstream's code, and what is written here

The decisions run upstream's own source files, bundled into the relay. `src/official.ts` is the
only file that imports them, so a merge that changes them shows up there and in the type check.

| Decision                                   | Upstream file (imported as is)                            |
| ------------------------------------------ | --------------------------------------------------------- |
| A thread's phase, headline and deep link   | `packages/shared/src/agentAwareness.ts`                   |
| Shape of the shell snapshot and its fields | `packages/contracts/src/orchestrationV2.ts`               |
| Card content: rows, order, counts, expiry  | `infra/relay/src/agentActivity/agentActivityAggregate.ts` |
| Which changes alert, and the alert text    | `infra/relay/src/agentActivity/agentActivityAlerts.ts`    |
| Notification text, truncation, row expiry  | `infra/relay/src/agentActivity/agentActivityPayloads.ts`  |
| Registration bodies the app sends          | `packages/contracts/src/relay.ts`                         |
| Orchestration protocol header and version  | `packages/contracts/src/environment.ts`                   |

Written here, because upstream keeps it private to a server or Worker module. Each ported
function carries the name of the upstream one it follows:

| File               | What                                                        | Follows                                        |
| ------------------ | ----------------------------------------------------------- | ---------------------------------------------- |
| `src/awareness.ts` | when a state is published: dedupe, the 5 s hold, snooze     | `apps/server/src/relay/AgentAwarenessRelay.ts` |
| `src/delivery.ts`  | which push a device gets for a publish                      | `infra/relay/.../ApnsDeliveries.ts`            |
| `src/apns.ts`      | APNs request bodies, provider token, HTTP/2                 | `infra/relay/.../ApnsClient.ts`                |
| the rest           | polling t3, the token store, the registration API, the loop | nothing upstream                               |

### Deliberate differences from the T3 Connect relay

All in `src/overrides.ts`, except the keepalive:

1. Card and alert text can be Chinese (`"locale": "zh"`): row statuses, the alert count line,
   and the card's own labels, which travel as the `text` prop the widget already accepts
   (`AgentActivityText`). A push from T3 Connect has no `text`, so its card labels are English.
2. An `end` event always carries a content-state and removes the card at once. iOS 27 drops an
   `end` without one ("Incoming message does not contain a payload").
3. An unchanged card with running work is re-sent every 4 minutes, so a long run does not turn
   into "Out of date" after iOS' 10 minute stale date.
4. A token rejected as `BadDeviceToken` is retried once on the other APNs environment, and the
   environment that worked is remembered for the device.
5. A live row is republished once its thread has moved 30 minutes past the last publish
   (`LIVE_ROW_KEEPALIVE_MS` in `src/awareness.ts`). Upstream expires a running row 2 hours after
   its last publish and a waiting one after 24; with the keepalive that measures real inactivity.

As upstream does, an update without an alert is sent at APNs priority 5, which Apple delivers
when it sees fit: on the simulator it arrived together with the next priority 10 push.

A card appears when a message is sent from the phone, or when the app is opened while an agent
is working; from then on the relay updates it with the app closed. Upstream's app does not
remote-start a card either (an experiment with push-to-start tokens is in commits `7ca20276fe`
and `3213f5efd9`: iOS 27 starts the card, but the app never gets that card's update token).

## Files

| Path                           | Content                                                                    |
| ------------------------------ | -------------------------------------------------------------------------- |
| `~/.t3push/config.json`        | relay configuration (below)                                                |
| `~/.t3push/relay.secret`       | bearer secret for the registration API (64 hex chars)                      |
| `~/.t3push/app.env`            | `T3CODE_SELF_BUILD_PUSH_RELAY_URLS` / `_TOKEN`, read by `selfbuild/ios.sh` |
| `~/.t3push/bin/relay.mjs`      | the deployed bundle (a copy of `dist/relay.mjs`)                           |
| `~/.t3push/runtime/`           | the Node that runs it                                                      |
| `~/.t3push/t3-session.token`   | the relay's t3 session token                                               |
| `~/.t3push/state.json`         | registered devices (tokens) and current thread rows, mode 0600             |
| `~/.t3push/AuthKey_<KEYID>.p8` | APNs auth key                                                              |

```jsonc
{
  "locale": "zh", // "en" or "zh"
  "t3": {
    "origin": "http://127.0.0.1:3773",
    "tokenFile": "~/.t3push/t3-session.token",
    // Optional. Lets the relay run `t3 auth session issue --scope orchestration:read`
    // when the token file is missing or the server answers 401.
    "mint": { "bin": "~/.local/bin/t3", "ttl": "365d" },
    "pollMs": 2000,
  },
  // Behind a reverse proxy: the address the proxy forwards to (the tunnel address when the
  // proxy is on another machine). Nothing else can then connect, the LAN included.
  "listen": { "host": "127.0.0.1", "port": 3774 },
  "secretFile": "~/.t3push/relay.secret",
  "stateFile": "~/.t3push/state.json",
  "apns": {
    "keyId": "…",
    "teamId": "…",
    "bundleId": "…",
    "keyFile": "~/.t3push/AuthKey_….p8",
    "environment": "sandbox", // development-signed builds use sandbox tokens
  },
}
```

## Registration API

Every route except `/healthz` needs `Authorization: Bearer <relay.secret>`. The bodies are
upstream's contracts; a body they reject gets a 400.

| Route                          | Body                                                          |
| ------------------------------ | ------------------------------------------------------------- |
| `POST /v1/devices`             | `RelayDeviceRegistrationRequest`                              |
| `DELETE /v1/devices/:deviceId` |                                                               |
| `POST /v1/live-activities`     | `RelayLiveActivityRegistrationRequest`                        |
| `GET /v1/agent-activity`       | returns `{ aggregate }`, the current card content             |
| `GET /healthz`                 | `{ ok, lastPollOkAt, devices, rows, undecodedThreads, apns }` |

`undecodedThreads` counts threads the t3 server sent that this build's upstream schema does not
accept; they get no card. Above zero means the server is newer than the relay: upgrade (below).

`apns` is `{ lastOkAt, lastFailedAt, consecutiveFailures, lastFailure }` for the sends since the
relay started. `consecutiveFailures` counts sends in a row that APNs did not accept (no answer, or
a status other than a retired token) and returns to zero on the next accepted send; `lastFailure`
is `{ status, reason }`, with status 0 when APNs gave no answer.

## Setup

1. `selfbuild/push-relay/setup.sh https://<public-host>:<port>/t3push` writes `config.json`,
   `relay.secret` and `app.env` under `~/.t3push` (existing files are kept). The phone then
   uses only that https address. `T3PUSH_LISTEN_HOST=<address>` sets where the relay listens
   (default `127.0.0.1`): the address the reverse proxy forwards to.
2. `selfbuild/push-relay/build.sh`, then copy `dist/relay.mjs` to `~/.t3push/bin/relay.mjs`.
3. Run it as a service: `com.t3self.push-relay.plist.example`.
4. Add `nginx-t3push.conf.example` to the reverse proxy that already fronts the t3 server.
   When the proxy is on another machine, the macOS firewall has to accept incoming
   connections for the Node binary that runs the relay.
5. Build and install the app: `selfbuild/ios.sh`. It reads `~/.t3push/app.env`.

The app asks for notification permission on first launch and registers on every foreground.

`setup.sh` without an address is for a LAN-only trial: the relay listens on every interface
and the app uses plain http to the Mac's LAN address.

## Upgrading to a new upstream version

```sh
git fetch upstream --tags && git merge <new mobile production tag>   # 1. merge
npx pnpm@12.26.0 install                                             # 2. dependencies
(cd apps/mobile && npx pnpm@12.26.0 run typecheck)                   # 3. app type check
(cd apps/mobile && npx pnpm@12.26.0 exec vp test run --project unit src/features/agent-awareness src/features/cloud)
selfbuild/push-relay/build.sh                                        # 4. relay: type check + bundle
(cd selfbuild/push-relay && node --test test/)                       # 5. relay tests, against the bundle
cp selfbuild/push-relay/dist/relay.mjs ~/.t3push/bin/relay.mjs       # 6. deploy the relay
launchctl kickstart -k gui/$(id -u)/com.t3self.push-relay
selfbuild/ios.sh                                                     # 7. rebuild and install the app
```

Step 4 fails with a type error in `src/official.ts`, or in a file that imports it, when
upstream renamed or reshaped something the relay calls; the fix is in the relay's own wiring.
A change inside the upstream functions needs nothing: the rebuild picks it up.

The functions ported by hand follow private upstream code and do not update themselves. After a
merge, read the upstream diff of the three files in the second table above:

```sh
git diff <old tag> <new tag> -- apps/server/src/relay/AgentAwarenessRelay.ts \
  infra/relay/src/agentActivity/ApnsDeliveries.ts infra/relay/src/agentActivity/ApnsClient.ts
```

After `t3 update` alone (server newer than the relay), check `undecodedThreads` in `/healthz`.

## Tests

```
cd selfbuild/push-relay && ./build.sh && node --test test/
```

`test/relay.integration.test.mjs` runs the bundle against a fake t3 server and fake APNs hosts
(`apns.hosts` in the config overrides the Apple hosts). The other tests import the sources.

`link-deps.sh` (run by `build.sh`) links `effect`, `@t3tools/contracts` and `@t3tools/shared`
into `./node_modules`, so the relay resolves them without being a pnpm workspace member.
