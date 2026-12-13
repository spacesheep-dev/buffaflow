# Hosted Buffaflow: what a host serves the desktop app (contract 1)

What any host (Spacesheep, `buffaflow dev` on your own machine) serves so the desktop app can open its flows. The
app knows only this, never which host it is. The first version reads runs, retries, resets and answers ask steps,
under the host's own rules; it signs in with a connect code.

## 0 · Hosts in the app

The app keeps its own list of hosts (`~/Library/Application Support/Buffaflow/hosts.json`; keys stay in the
Keychain). A person adds one by typing its address in the app: `spacesheep.dev/flow`, `https://spacesheep.dev`,
`localhost:8000/flow`, or a project folder (`~/project`, opened from its runs.sqlite). With no scheme, this machine
(localhost, 127.0.0.1, [::1]) gets `http://` and anything else `https://`. How to reach it isn't typed: the app
reads the host's well-known (section 1) each time it opens, and signs in with a connect code when it has `connect`,
else goes straight in.

The well-known is looked for under the address's path first (`https://spacesheep.dev/flow/.well-known/buffaflow`),
then at the site's root (`https://spacesheep.dev/.well-known/buffaflow`). A host need serve only the root one.

## 1 · `GET /.well-known/buffaflow`

No auth, `cache-control: public, max-age=300`, JSON:

```json
{
  "contract": 1,
  "name": "Spacesheep",
  "api": "https://spacesheep.dev/api/flow/{scope}",
  "connect": {
    "start": "https://spacesheep.dev/api/gui/connect",
    "poll": "https://spacesheep.dev/api/gui/connect/poll"
  }
}
```

- `api`: absolute base URL. A call is `POST {api}/{service}/{method}`, Connect protocol, JSON
  (`content-type: application/json`; server streams `application/connect+json`). If `api`
  contains `{scope}`, the app puts the URL-encoded scope there (a `scope` from WhoAmI, or `me`).
  No `{scope}` = a single-scope host: the app ignores scope.
- `connect` absent = no sign-in (only `buffaflow dev`, localhost only). Then the app sends no key.
- `buffaflow dev` answers: `{"contract":1,"name":"This Mac","api":"http://127.0.0.1:<port>"}`
  (its own origin, as asked; calls stay at `/buffaflow.v1.<Service>/<Method>`).
- The app refuses `contract` > 1 ("this host needs a newer app") and any non-https `api`
  except localhost / 127.0.0.1 / [::1].
- With `connect` (the host signs people in), `api`, `connect.start` and `connect.poll` must be on the
  host's own origin (scheme, host and port of the URL the app was given): the key goes only to the host it
  was made for, never to another site, and comes only from it. `url` from `connect.start` must be https
  (or this machine) too, as the app opens it in the browser.

## 2 · Sign-in for apps (connect code)

Same shapes as Spacesheep's sessionpipe-gui connect (packages/app/src/gui-relay.ts), with one new
body field `app`.

1. `POST {connect.start}` body `{"app":"buffaflow","device":"Buffaflow on James's MacBook","version":"0.1.0"}`
   → `201 {"code","digits","url","poll_token","expires_at"}`. The app shows `digits` and opens `url`
   in the browser.
2. The person, signed in, sees the device name and the digits, and confirms. The page says it's the
   Buffaflow desktop app and that the key opens only workflows. With `app:"buffaflow"` the minted
   key has kind **`flow`**, named "Buffaflow on <device>" (version as gui keys do).
3. `GET {connect.poll}?code=<code>` with `authorization: Bearer <poll_token>`, every 2 s:
   - `204` pending · `200 {"state":"approved","key":"ss_…","email":"…"}` (once) ·
     `410 {"state":"expired"|"denied"}` · `401 {"state":"unauthorized"}`.
   Extra fields (e.g. `relay`) may be present; the app ignores them.
4. The app keeps the key in the macOS Keychain (service `dev.buffaflow.desktop`, account = the
   host's origin), never on disk, and sends `authorization: Bearer <key>` on every API call.

## 3 · The key kind `flow`

In Spacesheep's shared/api-key-scope.ts: `FLOW_KIND = "flow"`, a new door `"flow"`;
`keyOpens("flow", d)` is true only for `d === "flow"`. Full kinds open `"flow"` in the table (as every door),
but the /api/flow door itself takes only kind `flow` (section 4).
`keyScopeError("flow")` → code `flow_only`, "This key only works for the Buffaflow desktop app…".
Revocable in Settings › API keys like any key.

## 4 · The API (the door)

Spacesheep's door `/api/flow/<scope>/<service>/<method>` takes, besides the browser's cookie,
`authorization: Bearer <ss_ key>` of kind `flow` only (not full keys: this door is the person's screen,
so its StartRun records started_by "person"; agents keep coming through MCP WorkflowService as "agent",
which keeps agents asking before changes outside). Everything else stays as today:
`flowOwner` / `flowAccess` (members read and answer what they were asked, owners change and run),
`OWNERS_ONLY`, actor sealing, `to` stamping on answers, `ownsRun`, the door's rate limit
(per key for bearer calls). A request carrying `sec-fetch-site` other than `same-origin` is
still refused, with or without a key. A key the door doesn't take = the same 404 as today
(no hint that a scope exists).

Calls the app makes (all existing, unchanged):

| App | Call |
|---|---|
| Runs list | `EngineService/ListRuns` |
| Open a run | `EngineService/GetRun`, `ListRunEvents` |
| Live | `EngineService/WatchRun` (server stream) |
| Step data | `EngineService/GetPayload` |
| Retry / reset | `EngineService/RetryStep`, `ResetToNode` (owners) |
| Answer an ask step | `EngineService/SendSignal` name `answer` (members: what they were asked) |
| Workflows | `LibraryService/ListWorkflows`, `GetWorkflow` |
| Who am I | `AccessService/WhoAmI` (**new**) |

### New: `buffaflow.v1.AccessService` (proto/buffaflow/v1/access.proto)

```proto
syntax = "proto3";
package buffaflow.v1;

// Who the caller is on this host, and which owners' flows they may open.
service AccessService {
  rpc WhoAmI(WhoAmIRequest) returns (WhoAmIResponse) {
    option idempotency_level = NO_SIDE_EFFECTS;
  }
}

message WhoAmIRequest {}

message WhoAmIResponse {
  // Shown in the app's sidebar: a display name, else the email.
  string name = 1;
  // Empty on a host without accounts (buffaflow dev).
  string email = 2;
  // The caller's own first, then each team, by title.
  repeated AccessScope scopes = 3;
}

message AccessScope {
  // What goes in the API's {scope}: "user:<id>" or "team:<org id>". Never a slug.
  string scope = 1;
  // "You", or the team's name.
  string title = 2;
  // True when the caller may retry, reset, start and change (owner). Members read and answer.
  bool can_change = 3;
}
```

Connect JSON: `{"name","email","scopes":[{"scope","title","canChange"}]}`.
Spacesheep serves it on the door with any `<scope>` in the path (the app uses `me`): the caller's
`user:<id>` (title "You", canChange true) then every team in `org_members` for them
(`team:<org id>`, the org's name, canChange = role owner). It's a read: members may call it, and
it counts as a read for the rate limit (add to FLOW_READ_METHODS).
`buffaflow dev` answers `{"name":"This Mac","scopes":[{"scope":"me","title":"This Mac","canChange":true}]}`.

## 5 · Errors the app shows

Connect error codes as the door sends them: `not_found` (or a 404 with no body: "no access, or
the key was revoked"), `permission_denied` (shown as its message: "only the team's owners…"),
`unauthenticated`/401 (sign in again), `resource_exhausted`/429 (back off, `retry-after`).
