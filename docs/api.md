# HTTP API

This page describes the conventions of the r-trax admin API: where it lives, how to authenticate, the response and error shapes, pagination, idempotency keys, long-running operations and revision checks. It is also the only place that lists every error code. Request and response schemas are not repeated here: they are in [`openapi.json`](./openapi.json). The admin UI uses this same API, and so can scripts, CI jobs and bots; r-trax ships no MCP server.

## Base URL

The API is served on the admin hostname only:

```text
https://r-trax.<subdomain>.workers.dev/api/v1
```

All examples in these docs use the shell preamble below. It assumes an Access service token (see [Authentication](#authentication)).

```sh
export RTRAX=https://r-trax.<subdomain>.workers.dev/api/v1
export CF_ACCESS_CLIENT_ID=…  CF_ACCESS_CLIENT_SECRET=…          # Access service token
rtrax() { curl -fsS -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
               -H 'Content-Type: application/json' "$@"; }
```

`curl -f` hides the error body of a failed request. While debugging, drop `-f` (or use `--fail-with-body`, curl 7.76 or later) to see the JSON error.

Conventions:

- Requests and responses are JSON (`Content-Type: application/json`) unless an endpoint takes no body.
- Timestamps are ISO 8601 strings in UTC, for example `2026-12-02T10:15:00.000Z`.
- Every response carries `X-Request-Id` and `Cache-Control: no-store`. The same id is in the `requestId` field of an error body and in the Worker logs.
- A request body larger than 2 MiB is refused with `payload_too_large`. Send fewer items per request. See [limits](./limits.md).
- Unknown paths under `/api/v1` answer `404 not_found`.

## Authentication

`GET /health` is the only endpoint without authentication. Everything else needs an identity that Cloudflare Access has already verified; the Worker checks the Access JWT again (signature, issuer, audience, expiry) and then looks the caller up in its own tables. See [access](./access.md) for how to set Access up, how users are created and what each permission allows.

| Caller                | What it sends                                                                  | Identity in r-trax                                                                                      |
| --------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| A person in a browser | The Access session cookie (`CF_Authorization`), set after login through Access | A user, keyed by the lower-cased email in the token. Rights come from the user's record.                |
| A script or CI job    | `CF-Access-Client-Id` and `CF-Access-Client-Secret` of an Access service token | A service identity keyed by the token's client id. In v1 every service token is a master administrator. |

Rules that matter for scripts:

- A service token must be accepted by a **Service Auth** policy on the Access application of the admin hostname; Access evaluates the headers and passes the Worker a signed JWT in `Cf-Access-Jwt-Assertion`; the Worker verifies only that JWT.
- With strict service-token mode (on for Zero Trust organisations created on or after 2026-10-05, according to Cloudflare's changelog) the headers must be sent on every request: no cookie is issued for the next one.
- Because a service token is an administrator, give it its own token per job and rotate it like any other credential. CI needs nothing else: file bytes go directly to R2 through presigned URLs, so no bucket key is stored in CI.
- A state-changing request (`POST`, `PATCH`, `PUT`, `DELETE`) that carries an `Origin` other than the admin origin, or `Sec-Fetch-Site` other than `same-origin` or `none`, is refused with `cross_origin_forbidden`. `curl` sends neither header, so scripts are not affected.
- In `npm run dev` on `localhost`, a fixed development identity is used instead of Access. It cannot be enabled in a deployed Worker; see [development](./development.md).

Access end to end (JWT behind the Worker, service-token mode, the status Access returns to background requests) has been tested against mocks only; see [verification](./verification.md).

Failure modes of authentication:

| Situation                                                        | Code                        |
| ---------------------------------------------------------------- | --------------------------- |
| No valid Access token reached the Worker                         | `unauthenticated` (401)     |
| Signed in through Access, but the email is not a registered user | `user_not_registered` (403) |
| `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` is not configured           | `setup_incomplete` (503)    |

The first person who passes Access while there are no users becomes an administrator; this is how the owner gets in after a first deploy.

## OpenAPI document

- The file [`openapi.json`](./openapi.json) in this repository is the contract (OpenAPI 3.1). It is generated from the same schemas the Worker validates with.
- A running Worker serves the same document at `GET /api/v1/openapi.json` (authentication required).
- After changing an endpoint or schema, regenerate the file with `npm run openapi`. The test suite fails when the file is stale.

## Endpoints

`{t}` is a track id, `{v}` a version id, `{u}` an upload id from the upload registration, `{id}` an operation id.

Permissions: **any** means any authenticated identity; **admin** means an administrator or a service token; **read**, **upload** and **activate** are per-track permissions of a user (administrators have all of them). A permission failure is `track_forbidden` or `admin_required` and is raised before any lookup, so it does not reveal whether a track or version exists.

"Key" marks endpoints that honour `Idempotency-Key` (see [Idempotency keys](#idempotency-keys)). "Op" marks endpoints that may answer `202` with a running operation (see [Operations](#operations-and-continue)).

| Method and path                                      | Permission                    | Key | Success     | Purpose                                                                            |
| ---------------------------------------------------- | ----------------------------- | --- | ----------- | ---------------------------------------------------------------------------------- |
| `GET /health`                                        | none                          |     | 200         | Liveness check                                                                     |
| `GET /openapi.json`                                  | any                           |     | 200         | Live OpenAPI document                                                              |
| `GET /me`                                            | any                           |     | 200         | Caller identity, track permissions, upload limits and `setup`                      |
| `GET /buckets`                                       | admin                         |     | 200         | R2 bindings known to the Worker and their status                                   |
| `GET /zones`                                         | admin                         |     | 200         | Zones the Cloudflare API token can read (`?refresh=true` skips the 5-minute cache) |
| `GET /zones/{zoneId}/hosts`                          | admin                         |     | 200         | Zone capabilities, proxied hosts, optional `?hostname=` check                      |
| `POST /tracks/validate`                              | admin                         |     | 200         | Check a track configuration; stores nothing                                        |
| `POST /tracks`                                       | admin                         | yes | 201         | Create a track                                                                     |
| `GET /tracks`                                        | any                           |     | 200         | Tracks the caller can read                                                         |
| `GET /tracks/{t}`                                    | read                          |     | 200         | One track with route status and pointer                                            |
| `PATCH /tracks/{t}`                                  | admin                         | yes | 200, 202 Op | Change a track (needs `expectedRevision`)                                          |
| `POST /tracks/{t}/disable`                           | admin                         | yes | 200, 202 Op | Disable a track                                                                    |
| `POST /tracks/{t}/reconcile`                         | admin                         | yes | 200, 202 Op | Re-check and re-apply the track's delivery objects                                 |
| `GET /tracks/{t}/history`                            | read                          |     | 200         | Track events, newest first                                                         |
| `GET /tracks/{t}/versions`                           | read                          |     | 200         | Versions, newest first                                                             |
| `POST /tracks/{t}/versions`                          | upload                        | yes | 201         | Reserve a version (state `uploading`)                                              |
| `GET /tracks/{t}/versions/{v}`                       | read                          |     | 200         | A version and its unfinished finalize, abort or import                             |
| `GET /tracks/{t}/versions/{v}/files`                 | read                          |     | 200         | Registered files in byte order of the path                                         |
| `POST /tracks/{t}/versions/{v}/uploads`              | upload                        |     | 200         | Register files and get upload instructions                                         |
| `POST /tracks/{t}/versions/{v}/uploads/{u}/parts`    | upload                        |     | 200         | Presigned URLs for parts of a multipart file                                       |
| `POST /tracks/{t}/versions/{v}/uploads/{u}/complete` | upload                        |     | 200         | Assemble a multipart file                                                          |
| `POST /tracks/{t}/versions/{v}/finalize`             | upload                        | yes | 200, 202 Op | Freeze and verify a version                                                        |
| `POST /tracks/{t}/versions/{v}/abort`                | upload                        | yes | 200, 202 Op | Abort a version                                                                    |
| `POST /tracks/{t}/imports`                           | admin                         | yes | 201 Op      | Register objects already in the bucket as a version                                |
| `GET /tracks/{t}/current`                            | read                          |     | 200         | The live pointer, read from R2, with revision and ETag                             |
| `POST /tracks/{t}/activations`                       | activate                      | yes | 200, 202 Op | Point the track at a ready version (also rollback)                                 |
| `GET /users`                                         | admin                         |     | 200         | Registered users                                                                   |
| `GET /users/history`                                 | admin                         |     | 200         | User-management events                                                             |
| `PUT /users/{email}`                                 | admin                         |     | 200         | Create or replace a user and their track permissions                               |
| `DELETE /users/{email}`                              | admin                         |     | 204         | Delete a user                                                                      |
| `GET /operations/{id}`                               | read on the operation's track |     | 200         | State of an operation                                                              |
| `POST /operations/{id}/continue`                     | see below                     |     | 200, 202    | Run the next step of an operation                                                  |

Permission to continue an operation is the permission of the action that created it: `activate` for an activation, `upload` for finalize and abort, administrator for track setup and import. Viewing an operation needs `read` on its track. Otherwise: `operation_forbidden`.

How the publishing endpoints fit together is described in [publishing](./publishing.md); track endpoints are described with delivery in [delivery](./delivery.md); users in [access](./access.md).

## Lists and cursors

Every list answers the same envelope:

```json
{ "items": [ … ], "nextCursor": "eyJ…" }
```

- `limit` is 1 to 500 (default 100); `cursor` is the `nextCursor` of the previous page. `nextCursor` is `null` on the last page.
- A cursor is opaque. Do not build or edit one; a malformed cursor is `invalid_cursor`.
- Order: tracks by id; versions newest first; files in byte order of the path; history newest first.
- `GET /buckets` is not paged and always has `nextCursor: null`; the zone endpoints behave the same.
- `GET /buckets?access=true` adds `uploadAccess` (`reachable`, `not_in_token`, `unknown`) to buckets that are `ok` with signer `configured`: one S3 list call per bucket with the key derived from `CF_R2_TOKEN`, cached 5 minutes per isolate; `refresh=true` checks again. Without `access=true` no S3 call is made.

```sh
cursor=""
while :; do
  page=$(rtrax "$RTRAX/tracks/website/versions?limit=100${cursor:+&cursor=$cursor}")
  printf '%s' "$page" | jq -r '.items[].id'
  cursor=$(printf '%s' "$page" | jq -r '.nextCursor // empty')
  [ -n "$cursor" ] || break
done
```

## Errors

Every error has the same body, with the HTTP status of the table below:

```json
{
	"code": "stale_revision",
	"message": "The pointer changed since it was read",
	"requestId": "0b5b7f0e-0000-4000-8000-000000000000",
	"details": { "current": { "version": "v1", "revision": 3, "etag": "…" } }
}
```

- `code` is stable and meant for programs; `message` is for people and may change.
- `details` is optional and differs by code. The keys you will meet are `field`, `reason`, `path`, `trackId`, `versionId`, `operationId`, `issues` (list of `{path, message}` for `invalid_request`), `max`, `missing` (names of missing configuration, never values), `current` (state to retry with), `problems` (verification) and `conflictsWith` (track ids).
- A transient error also sends a `Retry-After` header (seconds). Honour it.
- An unexpected failure is `internal_error` with the fixed message `Internal error`; quote the `requestId` when you look for it in the logs ([operations](./operations.md)).

| Code                            | HTTP | Meaning and what to do                                                                                                                                                                                                    |
| ------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_request`               | 400  | The body, query or path does not match the schema, a batch is larger than the allowed size (`details.max`), or a path appears twice in one request. See `details.issues`.                                                 |
| `invalid_cursor`                | 400  | The cursor is malformed. Start the list again without it.                                                                                                                                                                 |
| `invalid_idempotency_key`       | 400  | The `Idempotency-Key` header is not 1 to 128 characters of `A-Z a-z 0-9 . _ : -`.                                                                                                                                         |
| `unauthenticated`               | 401  | No valid Access token reached the Worker.                                                                                                                                                                                 |
| `user_not_registered`           | 403  | Signed in through Access, but the address is not a user. An administrator must add it.                                                                                                                                    |
| `admin_required`                | 403  | The endpoint is for administrators.                                                                                                                                                                                       |
| `track_forbidden`               | 403  | The caller lacks `read`, `upload` or `activate` on this track (`details.permission`).                                                                                                                                     |
| `operation_forbidden`           | 403  | The caller may not view or continue this operation.                                                                                                                                                                       |
| `cross_origin_forbidden`        | 403  | A browser sent a state-changing request from another origin. Use the admin page itself.                                                                                                                                   |
| `cloudflare_permission_missing` | 403  | The Cloudflare API token lacks a permission (`details.permission`, `details.zoneId`).                                                                                                                                     |
| `not_found`                     | 404  | No such API endpoint.                                                                                                                                                                                                     |
| `track_not_found`               | 404  | No such track.                                                                                                                                                                                                            |
| `version_not_found`             | 404  | No such version, or (for an import) no objects under the version's prefix (`details.reason: no_objects`).                                                                                                                 |
| `upload_not_found`              | 404  | The upload id does not belong to this version.                                                                                                                                                                            |
| `operation_not_found`           | 404  | No such operation.                                                                                                                                                                                                        |
| `user_not_found`                | 404  | No such user.                                                                                                                                                                                                             |
| `zone_not_found`                | 404  | The zone does not exist or the API token cannot see it.                                                                                                                                                                   |
| `track_exists`                  | 409  | A track with this id exists.                                                                                                                                                                                              |
| `route_conflict`                | 409  | The route overlaps another track, or a Workers Route or snippet rule that r-trax will not take over.                                                                                                                      |
| `storage_conflict`              | 409  | The storage prefix equals or nests inside another track's prefix in the same bucket.                                                                                                                                      |
| `storage_immutable`             | 409  | Storage settings (and numeric/tagged pinned paths) cannot change once a track has versions.                                                                                                                               |
| `bucket_mismatch`               | 409  | The binding now points at a different bucket than the one the track was created on. Restore the `BUCKETS` entry.                                                                                                          |
| `version_exists`                | 409  | The version id was used before (`details.reason: id_used`) or objects already exist under its prefix (`objects_exist`). Version ids are never reused.                                                                     |
| `version_state_conflict`        | 409  | The version's state does not allow this action: uploads to a `ready`, `aborted` or imported version; finalize of an imported or aborted one; abort of a `ready`, imported or active one. `details.state` shows the state. |
| `version_not_ready`             | 409  | Activation needs a `ready` version. Finalize it first.                                                                                                                                                                    |
| `upload_set_closed`             | 409  | A path that was never registered cannot be added after finalize started. Create a new version.                                                                                                                            |
| `file_conflict`                 | 409  | The path is registered with a different size or metadata (`reason: different_parameters`), or the multipart file is already complete (`already_complete`).                                                                |
| `upload_expired`                | 409  | The R2 multipart session is gone. Register the path again and send all parts again.                                                                                                                                       |
| `object_mismatch`               | 409  | An uploaded object has a different size than registered. The version cannot recover: abort it and publish under a new id.                                                                                                 |
| `stale_revision`                | 409  | The pointer or the track changed since it was read. `details.current` holds the values to retry with.                                                                                                                     |
| `pointer_conflict`              | 409  | An activation that was left unfinished and resumed found that someone else changed the pointer meanwhile. Read `current` and decide again.                                                                                |
| `configuration_drift`           | 409  | A snippet or snippet rule was changed outside r-trax. Undo the change or reconcile with `overwriteDrift`.                                                                                                                 |
| `idempotency_key_reused`        | 409  | The key was used with a different body. Use a new key.                                                                                                                                                                    |
| `operation_in_progress`         | 409  | Another request or step is working on the same thing. Retry after `Retry-After`; this answer is never stored as a replay.                                                                                                 |
| `last_admin`                    | 409  | The change would leave r-trax without an administrator.                                                                                                                                                                   |
| `payload_too_large`             | 413  | The request body exceeds the limit. Send fewer items per request.                                                                                                                                                         |
| `invalid_path`                  | 422  | The file path is not allowed; `details.reason` names the rule (see [publishing](./publishing.md#file-paths)).                                                                                                             |
| `invalid_route`                 | 422  | A route field (hostname, mount, suffix, index file) is invalid.                                                                                                                                                           |
| `invalid_storage`               | 422  | A storage field (prefix, pointer file) is invalid.                                                                                                                                                                        |
| `invalid_version_id`            | 422  | The version id breaks the id rules (`details.reason`: `grammar`, `pointer_file`, `numeric_required`).                                                                                                                     |
| `unsupported_metadata`          | 422  | A content type or metadata value is not printable ASCII of the allowed form.                                                                                                                                              |
| `file_too_large`                | 422  | The file is larger than part size times the maximum number of parts.                                                                                                                                                      |
| `empty_version`                 | 422  | Finalize with no registered files, or an import where no object can be served as a public path.                                                                                                                           |
| `invalid_parts`                 | 422  | R2 cannot assemble the file from its parts (`details.reason`: `missing_part`, `wrong_part_size`, `rejected`). Upload the named part again and call complete again.                                                        |
| `bucket_unavailable`            | 422  | The R2 binding is not bound or not mapped in `BUCKETS`.                                                                                                                                                                   |
| `origin_not_configured`         | 422  | Snippet mode needs a `publicOrigin` for the bucket.                                                                                                                                                                       |
| `origin_mismatch`               | 422  | The configured `publicOrigin` does not serve this bucket.                                                                                                                                                                 |
| `snippets_unavailable`          | 422  | The zone cannot use Snippets (plan or permission).                                                                                                                                                                        |
| `quota_exceeded`                | 422  | A Cloudflare quota would be exceeded (for example Workers Routes in the zone).                                                                                                                                            |
| `rate_limited`                  | 429  | The Cloudflare API rate limit was reached. Wait for `Retry-After`.                                                                                                                                                        |
| `internal_error`                | 500  | Unexpected failure. Report the `requestId`.                                                                                                                                                                               |
| `provider_rejected`             | 502  | The Cloudflare API refused a call. `details.cfStatus` and `details.cfCodes` are Cloudflare's.                                                                                                                             |
| `provider_unavailable`          | 503  | Cloudflare or R2 did not answer. Retry after `Retry-After`.                                                                                                                                                               |
| `setup_incomplete`              | 503  | Required configuration is missing or invalid; `details.missing` lists the names. Fix `wrangler.jsonc` and deploy again.                                                                                                   |
| `signer_not_configured`         | 503  | `CF_R2_TOKEN` is not set (create the R2 token on Setup, `npx wrangler secret put CF_R2_TOKEN`) or Cloudflare does not accept it. See [install](./install.md).                                                                          |

Codes that only appear inside `operation.error` of a finished operation, not as an HTTP status:

| Code                  | Meaning                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------ |
| `verification_failed` | Finalize found missing, wrongly sized or unexpected objects (`details.retryable`, `details.problems`). |
| `superseded`          | A newer operation on the same target replaced this one (for example an abort during verification).     |
| `interrupted`         | An activation was left unfinished and no pointer was written. Submit it again.                         |

Some codes can appear in both places. An activation turns a failed or conflicting operation (`stale_revision`, `pointer_conflict`, `version_state_conflict`) into an HTTP error with the same code and adds `details.operationId`; a failed finalize or import keeps codes such as `version_state_conflict` and `empty_version` inside `operation.error`.

## Idempotency keys

Send `Idempotency-Key` on the endpoints marked "yes" above to make a retry safe after a lost response or a timeout.

- The key is 1 to 128 characters of `A-Z a-z 0-9 . _ : -`. A UUID works.
- A key is scoped to the caller, the method, the path and the key itself, and is kept for 24 hours.
- The body is fingerprinted. The same key with a different body is `idempotency_key_reused`. Use a new key for every new request, including a deliberate second attempt after you changed something.
- A replay of a request that was already answered returns the stored status and body and adds `Idempotency-Replayed: true`. This includes definitive errors below 500, so a `409 version_exists` stays a `409` under the same key; fix the cause and use a new key.
- A replay of a request that created an operation (finalize, abort, import, activation, track changes) does not write again and does not run another step. It answers the endpoint's normal shape with the operation's **current** state, so it may differ from the first response (for example `running` first, `succeeded` now).
- Never stored, so a retry processes normally: answers with status 500 or above, `429`, anything with `Retry-After`, and `operation_in_progress`. If the same request is still being processed, the retry gets `operation_in_progress` with `Retry-After: 2`. A request that died before committing anything is treated as new after 30 seconds.
- Endpoints that do not take a key are safe to repeat on their own; [publishing](./publishing.md#retries) lists which.

## Operations and continue

Work that cannot be finished inside one request is an operation: finalize, abort, import, activation, and track setup. There is no background processing. An operation advances only when a client asks it to: the request that created it runs the first step, and each `POST /operations/{id}/continue` runs the next one. A client that stops calling leaves the operation `running`; calling later resumes it from its stored cursor.

An operation has:

| Field                                  | Meaning                                                                            |
| -------------------------------------- | ---------------------------------------------------------------------------------- |
| `id`                                   | `op_…`                                                                             |
| `kind`                                 | `track_apply`, `version_finalize`, `version_abort`, `version_import`, `activation` |
| `state`                                | `running`, `succeeded`, `failed` or `conflict` (the last three are final)          |
| `trackId`, `versionId`                 | What it works on (`versionId` may be `null`)                                       |
| `progress`                             | `{done, total}` or `null`; `total` is `null` when unknown                          |
| `result`                               | Kind-specific result of a successful operation                                     |
| `error`                                | `{code, message, details?}` of a failed operation                                  |
| `retryAfterSeconds`                    | While `running`: seconds to wait before the next step is useful                    |
| `createdAt`, `updatedAt`, `finishedAt` | Timestamps                                                                         |

Status codes: an endpoint that starts an operation answers `200` when it is already final and `202` while it is `running`. `continue` answers the same way. Import answers `201` whether or not the operation is final.

The loop:

```sh
# $R is the JSON response of finalize (or of any call that returned an operation)
while [ "$(printf '%s' "$R" | jq -r '.operation.state // "none"')" = running ]; do
  sleep "$(printf '%s' "$R" | jq -r '.operation.retryAfterSeconds // 1')"
  R=$(rtrax -X POST "$RTRAX/operations/$(printf '%s' "$R" | jq -r '.operation.id')/continue")
done
printf '%s' "$R" | jq '.operation | {state, result, error}'
```

Details:

- Each step has a work budget (`STEP_BUDGET`); when it is used up the step stops and the operation stays `running` with a cursor. Verification of a big version therefore takes several steps.
- Only one step of an operation runs at a time. A second `continue` while a step is in flight gets `operation_in_progress` (`Retry-After: 1`); wait and call again.
- When Cloudflare rate-limits or is unavailable during a step, the operation stays `running` with `retryAfterSeconds`; `continue` before that time returns it unchanged.
- A final operation can still be read with `GET /operations/{id}`. `continue` on a final operation returns it unchanged.
- A failed finalize or import is a normal `200` response with `operation.state: failed`. A failed or conflicting activation is an HTTP error (see [Errors](#errors)); the one exception is `interrupted`, which comes back as `200` with `operation.state: failed`.

## Revisions and expected values

Two counters guard against lost updates. Both are returned by a read and sent back with the write.

| Counter                       | Read from                 | Sent as                                                                     | Guards                                                                                                      |
| ----------------------------- | ------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Pointer `revision` and `etag` | `GET /tracks/{t}/current` | `expectedRevision`, `expectedPointerEtag` in `POST /tracks/{t}/activations` | The live version. `etag` is the R2 ETag of the pointer object and is `null` while no pointer object exists. |
| Track `revision`              | `GET /tracks/{t}`         | `expectedRevision` in `PATCH /tracks/{t}`                                   | The track's configuration.                                                                                  |

A write whose expected values no longer match fails with `stale_revision` and `details.current` (version, revision, etag). Read again, decide whether the change is still wanted, and send a new request with a new idempotency key. The pointer revision rises by one for every recorded change of the pointer, including changes made outside r-trax. See [publishing](./publishing.md#activate-a-version).

## Request limits

Body size, batch sizes, file sizes and the lifetime of upload URLs are listed in [limits](./limits.md). `GET /me` also returns `setup: { apiToken, r2Token }`, each `"missing"`, `"rejected"` (including Cloudflare not answering) or `"ok"`; it always answers 200. The values that apply to your deployment are returned by `GET /me` under `limits`:

```sh
rtrax "$RTRAX/me" | jq .limits
```

| Field            | Meaning                                                                    |
| ---------------- | -------------------------------------------------------------------------- |
| `urlsPerRequest` | Most files per `uploads` request and most part numbers per `parts` request |
| `singleMaxBytes` | Largest file sent with one presigned PUT; bigger files use multipart       |
| `partBytes`      | Part size of a multipart file                                              |
| `urlTtlSeconds`  | Lifetime of a presigned URL                                                |

## See also

- [publishing](./publishing.md): the publish, verify, activate and roll back flow in detail.
- [ci](./ci.md): curl and CI examples.
- [access](./access.md): Access login, users, permissions and service tokens.
- [limits](./limits.md): numbers and quotas.
- [`openapi.json`](./openapi.json): request and response schemas.
