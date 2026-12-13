# t3self push relay

Pushes agent activity from a self-hosted t3 server straight to Apple Push Notification service,
for the self-build iOS app (`T3CODE_SELF_BUILD=1`). It replaces the T3 Connect relay for two
things: the Live Activity (Dynamic Island / Lock Screen card) and the "agent finished / needs
approval / needs input / failed" alerts. Traffic goes phone -> this relay, and relay -> APNs.
Nothing reaches T3's servers.

## How it works

```
t3 server (127.0.0.1:3773) --poll /api/orchestration/shell--> relay --HTTP/2--> APNs --> iPhone
iPhone app ("T3 自用") --register tokens, bearer secret--> relay
```

- The relay is an ordinary read-only t3 client: a bearer session with the `orchestration:read`
  scope, polled every 2 s. The t3 server's configuration and T3 Connect link state are untouched.
- `src/awareness.mjs` turns thread shells into phases (starting, running, waiting_for_approval,
  waiting_for_input, completed, failed). It is a port of `packages/shared/src/agentAwareness.ts`
  and the publish gating in `apps/server/src/relay/AgentAwarenessRelay.ts` at t3 v0.1.15,
  including the 5 s hold before a completion or a cleared state is announced.
- `src/aggregate.mjs`, `src/delivery.mjs` and `src/apns.mjs` are ports of the card content, alert
  policy and APNs payloads in `infra/relay/src/agentActivity/`.
- The app registers its APNs device token, its Live Activity update token and its push-to-start
  token (`apps/mobile/src/features/agent-awareness/selfPushRelay.ts`).

Differences from the T3 Connect relay:

- An unchanged card with running work is re-sent every 4 minutes, so a long run does not turn
  into "Out of date" after iOS' 10 minute stale date.
- An `end` event always carries a content-state and removes the card at once. iOS 27 drops an
  `end` without one ("Incoming message does not contain a payload").
- A token rejected as `BadDeviceToken` is retried once on the other APNs environment, and the
  environment that worked is remembered for the device.
- Card and alert text can be Chinese (`"locale": "zh"`).

## Files

| Path                           | Content                                                                    |
| ------------------------------ | -------------------------------------------------------------------------- |
| `~/.t3push/config.json`        | relay configuration (below)                                                |
| `~/.t3push/relay.secret`       | bearer secret for the registration API (64 hex chars)                      |
| `~/.t3push/app.env`            | `T3CODE_SELF_BUILD_PUSH_RELAY_URLS` / `_TOKEN`, read by `selfbuild/ios.sh` |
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
  "listen": { "host": "0.0.0.0", "port": 3774 },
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

Every route except `/healthz` needs `Authorization: Bearer <relay.secret>`.

| Route                          | Body                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------- |
| `POST /v1/devices`             | `RelayDeviceRegistrationRequest` (deviceId, pushToken, pushToStartToken, preferences) |
| `DELETE /v1/devices/:deviceId` |                                                                                       |
| `POST /v1/live-activities`     | `{ deviceId, activityPushToken }`                                                     |
| `GET /v1/agent-activity`       | returns `{ aggregate }`, the current card content                                     |
| `GET /healthz`                 | `{ ok, lastPollOkAt, devices, rows }`                                                 |

## Setup

1. `selfbuild/push-relay/setup.sh https://<public-host>:<port>/t3push` writes `config.json`,
   `relay.secret` and `app.env` under `~/.t3push` (existing files are kept). Without the argument
   only the LAN addresses are written.
2. Start it: `node selfbuild/push-relay/relay.mjs`. As a service: `com.t3self.push-relay.plist.example`.
3. The macOS firewall has to accept incoming connections for the `node` binary that runs the relay.
4. For access from outside the LAN, add `nginx-t3push.conf.example` to the reverse proxy that
   already fronts the t3 server.
5. Build and install the app: `selfbuild/ios.sh`. It reads `~/.t3push/app.env`.

The app asks for notification permission on first launch and registers on every foreground.
A card appears when a message is sent from the phone, or when the app is opened while an agent is
working; from then on the relay updates it with the app closed.

## Tests

```
cd selfbuild/push-relay && node --test test/
```

`test/relay.integration.test.mjs` runs the relay process against a fake t3 server and fake APNs
hosts (`apns.hosts` in the config overrides the Apple hosts).

## Remote start (not enabled)

The app registers a push-to-start token and the relay can send a `start` event
(`"apns": { "experimentalRemoteStart": true }`). On iOS 27 the card does start, but the app never
hands the new card's update token back (expo-widgets 58.0.29 reports no token for a card it did
not start), so the relay cannot update or end that card and the app will not arm another one
while it exists. Leave it off.
