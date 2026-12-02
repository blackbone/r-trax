# Operations

This page covers running an r-trax installation after it is deployed: what is stored where, backup and restore, reconciling after a restore or a redeploy, upgrades, drift, logs and the signals worth watching, cleanup of abandoned multipart uploads, and troubleshooting. It does not repeat the `wrangler.jsonc` reference (see [cloudflare-token.md](./cloudflare-token.md#configuration-reference)), the error table (see [api.md](./api.md)) or the numbers and prices (see [limits.md](./limits.md)).

Status of this page: the r-trax parts describe behaviour read from the code and covered by the local test suite. The Cloudflare commands for D1 were checked against the current Cloudflare documentation on 2026-12-02 but have not been run against a live database for this project. What was and was not run against live Cloudflare is listed in [verification.md](./verification.md).

## What lives where

| Place                               | Holds                                                                                                                                                                                               | Source of truth for                                  |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| R2 bucket (`R2`, ...)               | Version files under `<prefix>/<version>/...` and the pointer object `<prefix>/<pointerFile>`                                                                                                        | Which version is served (the pointer), and the files |
| D1 database `r-trax`                | Users and permissions, tracks (desired and applied configuration), versions and registered files, operations and leases, idempotency keys, history, registry of Cloudflare objects, inventory cache | Everything r-trax knows about the above              |
| Cloudflare zone                     | Workers Routes (Worker mode), Snippets and Snippet rules (Snippet mode), DNS records                                                                                                                | What is publicly routed                              |
| `wrangler.jsonc` in your repository | Bindings, vars, `BUCKETS` map                                                                                                                                                                       | Worker configuration                                 |
| Worker secrets                      | `R2_SIGNER_<PROFILE>_ACCESS_KEY_ID`, `R2_SIGNER_<PROFILE>_SECRET_ACCESS_KEY`, optional `CF_API_TOKEN`                                                                                               | Credentials; cannot be read back                     |
| Cloudflare Access                   | The application protecting the admin hostname, its policies and service tokens                                                                                                                      | Who may log in                                       |

The pointer in R2 is the single source of truth for the served version. D1 keeps an observation of it (`pointer_value`, `pointer_etag`, `pointer_revision`) and refreshes it when a track is read (`GET /api/v1/tracks/{t}/current`) or activated. A pointer changed outside r-trax is recorded as an `external` change in the history and logged as `pointer.external_change`.

D1 tables, for reference: `installation`, `assertions` (always empty; used to abort a batch), `users`, `user_track_permissions`, `tracks`, `versions`, `version_files`, `operations`, `leases`, `idempotency_keys`, `history`, `cf_resources`, `cf_resource_users`, `inventory_cache`. The schema is `migrations/0001_init.sql`.

## Back up

Three things need a copy. R2 file contents are not covered by this page: r-trax does not copy, replicate or delete objects, so protect the buckets with whatever you use for any R2 data.

1. D1: export to an SQL file.
2. `wrangler.jsonc` (and the rest of the repository): keep it in version control.
3. Secrets: keep the values in your own vault. Cloudflare does not show a Worker secret again after it is set, and the R2 secret access key is shown once at creation. Keep at least the Cloudflare API token description (which permissions, which zones), the R2 S3 key pair for each signing profile, and the Access team domain and application AUD tag.

Export D1 (as of 2026-12-02, [D1 import and export](https://developers.cloudflare.com/d1/best-practices/import-export-data/)):

```sh
npx wrangler d1 export r-trax --remote --output=./r-trax-backup.sql
```

Things the Cloudflare page states about export: a running export blocks other requests to the database for its duration; virtual tables are not supported (r-trax uses none); very large integers may lose precision (r-trax stores times as millisecond integers, which are far below the limit).

D1 Time Travel is a second, built-in safety net. Retention is 7 days on Workers Free and 30 days on Workers Paid (as of 2026-12-02, [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)):

```sh
npx wrangler d1 time-travel info r-trax
npx wrangler d1 time-travel info r-trax --timestamp="2026-12-01T12:00:00+00:00"
```

> **Not verified against live Cloudflare.** These D1 commands are taken from Cloudflare's current documentation and were not run against a database for this project. Check them on your own account before relying on them: export a database, import the file into a scratch database with `wrangler d1 create`, and compare `SELECT count(*)` of `tracks` and `versions`.

How often: the D1 content changes with every upload registration, activation and route change. The loss from an old backup is bounded because R2 holds the files and the pointer (see below). A daily export is a reasonable starting point; r-trax has no scheduler and does not take backups itself.

## Restore

Two cases.

**D1 damaged or lost, R2 intact (the usual case).**

1. Create a new database or choose the one to overwrite. For a point in time within the retention window, Time Travel restores in place and returns a previous bookmark that undoes the restore:

   ```sh
   npx wrangler d1 time-travel restore r-trax --timestamp=1764590400
   ```

   Or restore an exported file into an empty database. Dumps from `d1 export` may contain `BEGIN TRANSACTION` and `COMMIT`; the Cloudflare page says to remove them before import.

   ```sh
   npx wrangler d1 create r-trax
   npx wrangler d1 execute r-trax --remote --file=./r-trax-backup.sql
   ```

   `wrangler.jsonc` finds the database by its name `r-trax`; if it has a `database_id` from an earlier deploy, replace it with the new database's id. If you restore into a fresh database that has no schema yet, the dump contains the schema; do not also run `migrations apply` before the import.
2. Deploy: `npm run deploy`. It applies any migrations the database is missing, then deploys.
3. Reconcile (next section).

**Why a restored D1 can be behind reality.** Anything done after the backup exists in R2 or Cloudflare but not in D1: versions uploaded, pointer switches, tracks created or changed, route changes. The pointer and the files are intact, so served content does not change by itself.

## Reconcile after a restore or a redeploy

Do these in the admin UI or with the API. There is no single "reconcile everything" call; each step is per track.

1. **Sign in.** If the restored `users` table is empty, the next person to pass Access becomes an admin (first-login bootstrap). If it is not empty, only registered users may log in; a service token still works as master admin.
2. **Re-read every pointer.** Open each track (UI) or call `GET /api/v1/tracks/{t}/current`. This reads the pointer object, compares its ETag with the stored one and records a change as `external` when they differ. The `current` response then shows the real served version, its source, and `previousVersion` when one is known.
3. **Check the route of every track.** Press `Check route` on the History page or call `POST /api/v1/tracks/{t}/reconcile` with `{}`. It reads the current Cloudflare state (routes, or snippet and rule), compares it with the registry, and applies what is missing. Outcomes you may see:
   - `ok` or `accepted`/`verified`: nothing to do.
   - `configuration_drift`: a managed Cloudflare object differs from what r-trax last applied. See [Drift](#drift).
   - `route_conflict` with reason `foreign_snippet`: a snippet or rule with r-trax's name exists in the zone but the (restored) registry has no record of it. Delete it in the dashboard (Snippets) and run `Check route` again, or use a different hostname or mount.
   - A Workers Route that already points at this Worker and covers the needed pattern is adopted into the registry instead of created again.
4. **Tracks created after the backup are gone from D1** but their files and pointer are still in R2. Create the track again with the same bucket binding and storage prefix (and the same pointer file). Then import the versions found in R2, one call per version id:

   ```sh
   rtrax -X POST "$RTRAX/tracks/docs/imports" -d '{"version":"20261201-090000-e5f6"}'
   ```

   Import registers the files that already exist under the version prefix and does not modify any object. If the response operation is `running`, call `POST /operations/{id}/continue` until it finishes. An imported version can be activated like any other and shows origin `imported`. See [publishing.md](./publishing.md).
5. **Versions uploaded after the backup**: same import. Versions that were `uploading` or `verifying` when D1 was lost cannot be finished (their registration is gone); import them if their files are complete, or upload again.
6. **Unfinished operations.** Operations in `running` state are listed on the track card and the History page. Call `POST /operations/{id}/continue` (the UI does it for you) until `succeeded`, `failed` or `conflict`. A `running` operation whose lease expired is resumed by `continue`; r-trax has no background worker, so nothing resumes by itself.
7. **Settings that live only in `wrangler.jsonc`** are restored by the deploy. If `BUCKETS` no longer matches a restored track's recorded bucket, the API answers `bucket_mismatch`.

The shell helper used above is the one defined in [api.md](./api.md); `RTRAX` is the API base URL.

Idempotency keys expire after 24 hours; a restore does not replay anything.

## What `wrangler deploy` does to routes created through the API

The Worker's own `wrangler.jsonc` declares no routes (the admin runs on workers.dev). Workers Routes for public hostnames in Worker mode are created by r-trax through the Cloudflare API and are not in `wrangler.jsonc`.

From reading the Wrangler 4.170.0 source (the finding recorded in the repository history when the Worker-mode apply was written): `wrangler deploy` splits the `routes` list into Custom Domains and plain routes, and it only calls the endpoint that replaces all of the script's routes (`PUT /workers/scripts/<name>/routes`) when the list contains at least one plain route. With no `routes` at all, deploy does not touch API-created Workers Routes.

Consequences for you:

- Do not add `routes` to `wrangler.jsonc`. If you add a plain route pattern there, a deploy replaces the script's routes and removes the ones r-trax created. Recovery: `Check route` on each Worker-mode track recreates them.
- If a deploy ever does remove routes, the symptom is public 404s on Worker-mode hostnames and `Check route` showing the route missing.

> **Not verified against live Cloudflare.** This is a reading of the Wrangler source, not an observed deploy. Check it on your own account before relying on it: create a Worker-mode track, run `npm run deploy`, then list the zone's routes in the dashboard (Workers Routes) and confirm the track's route is still there.

## Upgrade

```sh
git pull
npm ci
npm run deploy
```

Then, per track, press `Check route` (or `POST /tracks/{t}/reconcile`).

A copy made by the Deploy to Cloudflare button is not a fork, so GitHub's Sync fork is not available. Instead, in your repository open **Actions → Sync from upstream → Run workflow**. It replaces every file with the upstream `main` and pushes one commit, which starts the Cloudflare build and deploy. Two exceptions stay as they are in your copy: `wrangler.jsonc`, which holds your deployment's values, and `.github/`. If the release changed either, update it by hand. Any other change you made in the copy is overwritten, so do not use the workflow on a modified copy.

- Migrations are forward only and applied by Wrangler; a failed migration is rolled back. Back up D1 first.
- A deploy does not change what is served: pointers live in R2.
- Snippets installed in Cloudflare are not updated by a deploy. The Snippet package is generated by r-trax and carries a template version; when the new release generates a different package, the History page shows a notice (`templateOutdated` in the track response): "The installed snippet was built by an older r-trax". `Check route` installs the current package. If someone edited the installed snippet by hand, the check reports drift instead of overwriting it; see below. In Worker mode there is nothing to update in Cloudflare.
- The Cloudflare API token and R2 keys are unaffected by an upgrade.
- If the new release changes `wrangler.jsonc` keys, compare `wrangler.jsonc` with the example in the repository and with [cloudflare-token.md](./cloudflare-token.md#configuration-reference) before deploying. A missing or invalid required var makes the API answer `setup_incomplete` with the names of the offending settings (never their values).

## Drift

Drift means a managed Cloudflare object (a snippet or snippet rule that r-trax created) no longer matches the hash of what r-trax last applied. Detection happens when a track is applied or checked; r-trax does not poll.

- The track's `route_status` becomes `drift`; the History page shows what differs (expected and actual rule, or per-file byte sizes for a snippet).
- Automatic overwrite is stopped. Reasons recorded: `snippet_changed`, `rule_changed`, `duplicate_rule`, `route_script_changed` (a managed route now points at another script).
- To accept r-trax's version: `Overwrite with r-trax configuration` in the UI, or `POST /tracks/{t}/reconcile` with `{"overwriteDrift": true}`. This replaces only that track's snippet or rule; other rules in the zone are kept in their order.
- To keep the manual change, change the track so that it matches, or disable the track. r-trax cannot adopt arbitrary edits.
- Foreign rules in a zone are never modified. The Snippet rules endpoint replaces the whole list, so r-trax rewrites the list preserving foreign rules; a rule changed by someone else between r-trax's read and write can be lost (Cloudflare offers no conditional update). Avoid editing Snippet rules by hand while an apply is running.

## Logs

Observability is enabled in `wrangler.jsonc`, so logs are available in the dashboard (Workers Logs) and through `wrangler tail`:

```sh
npx wrangler tail r-trax --format json
```

Each r-trax line is one JSON object with `ts` (ISO time), `level` (`info`, `warn`, `error`) and `event`, plus event fields. Request-scoped lines also carry `requestId`, `actorType` and `actorId`. The same `requestId` is returned to the client in the `X-Request-Id` header and in error bodies, and is stored on operations and history rows, so a failed call can be followed from the HTTP request to the provider result.

| Event                                                                 | Level                 | Fields                                                                                      | Meaning                                                                                          |
| --------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `api.request`                                                         | info                  | `method`, `route`, `status`, `durationMs`                                                   | One management API request                                                                       |
| `api.error`                                                           | error                 | `errorName`, `errorMessage`, `errorStack` (query strings removed)                           | Unexpected failure, answered as `internal_error`                                                 |
| `auth.rejected`                                                       | info                  | `reason` (`missing_token`, `user_not_registered`, `unknown_principal`, or a JWT error name) | Request refused before any work                                                                  |
| `cf.call`                                                             | info, warn on failure | `method`, `path` (template without ids), `status`, `cfCodes`, `failure`, `durationMs`       | One Cloudflare API call                                                                          |
| `operation.step`                                                      | info, error           | `operationId`, `trackId`, `attempt`, `state`, `errorCode`, `durationMs`, `stepMs`           | One step of an operation; `error` level with `errorCode: internal_error` when a step crashed     |
| `route.applied`                                                       | info                  | `trackId`, `operationId`                                                                    | A route apply finished                                                                           |
| `route.drift`                                                         | warn                  | `trackId`, `operationId`                                                                    | A Cloudflare write has an unconfirmed result; the next step re-reads before acting               |
| `activation.committed`                                                | info                  | `trackId`, `versionId`, `operationId`, `durationMs`                                         | Pointer switched                                                                                 |
| `activation.failed`                                                   | warn                  | `trackId`, `operationId`, `errorCode`                                                       | Activation refused, for example `stale_revision`                                                 |
| `pointer.external_change`                                             | warn                  | `trackId`                                                                                   | The pointer object was changed outside r-trax                                                    |
| `version.created`, `version.finalized`, `version.verify_failed`       | info, info, warn      | `trackId`, `versionId`, `count`, `bytes`                                                    | Version life cycle                                                                               |
| `version.import_started`, `version.imported`, `version.import_failed` | info, info, warn      | as above                                                                                    | Import                                                                                           |
| `upload.registered`                                                   | info                  | `trackId`, `versionId`, `count`, `bytes`                                                    | Files registered and URLs issued                                                                 |
| `multipart.completed`, `multipart.aborted`                            | info                  | `trackId`, `versionId`, `bytes` or `count`                                                  | Multipart upload completed or cancelled                                                          |
| `delivery.error`                                                      | warn, error           | `host` or `trackId`, `reason` (`binding_missing`, `route_table_stale`, or an error name)    | Public delivery failure; at most one line per event and track or host per 60 seconds per isolate |
| `delivery.pointer_invalid`                                            | warn                  | `trackId`, `reason` (`missing`, `invalid`)                                                  | A public request found no valid pointer; same rate limit                                         |

Public requests are not logged per request. Use Workers Metrics or the zone analytics for traffic.

### What is never logged

Presigned URLs and their query strings, `Authorization`, `Cookie`, `Cf-Access-Jwt-Assertion` and `CF-Access-Client-Secret` values, the Cloudflare API token, R2 access keys, environment values, R2 multipart upload ids and request or response bodies of uploads. Error messages and stacks pass through a filter that strips query strings from URLs. API error bodies for unexpected failures say only "Internal error" plus the request id.

## Signals to watch

| Signal                              | Where it shows                                                                                                               | What to do                                                                      |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Upload URL issuance failures        | `api.request` with status 503 on `.../uploads` or `.../parts`; `signer_not_configured` or `setup_incomplete` in the response | Check the R2 signing secrets and `BUCKETS`                                      |
| Activation errors or slowness       | `activation.failed`, `activation.committed.durationMs`, `operation.step` with `errorCode`                                    | `stale_revision` is normal under concurrency; anything else, read the operation |
| Failed route setup                  | `route.drift`, `cf.call` with `failure`, `operation.step` `errorCode`; track `route_status` `error`, `uncertain`, `drift`    | Open the track History page; `Check route`                                      |
| State conflicts                     | History rows with outcome `conflict`; `pointer.external_change`                                                              | Find who wrote the pointer; see [Drift](#drift)                                 |
| Cloudflare rate limit               | `cf.call` with `failure: rate_limited` (HTTP 429); operations in `running` with `retryAfterSeconds`                          | Wait; continue after the stated seconds                                         |
| Pointer problems on the public side | `delivery.pointer_invalid`, `delivery.error`                                                                                 | Check the pointer object and the track binding                                  |
| Unfinished operations               | Track card and History page list unfinished operations; `GET /operations/{id}` returns `createdAt` and `updatedAt`           | Continue or let the user who started them continue                              |
| Left-over multipart uploads         | No signal; see below                                                                                                         | R2 aborts them after 7 days by default                                          |
| Daily quotas                        | Error 1027 or 429 on public hostnames; D1 errors; `internal_error`                                                           | See [limits.md](./limits.md)                                                    |

`GET /api/v1/health` returns `{"status":"ok"}` without authenticating inside the Worker; the admin hostname is behind Access, so an external monitor needs a service token, or monitor a public delivery URL instead (a 404 from a known file proves the Worker, D1 and R2 path).

## Abandoned multipart uploads

A multipart session is opened in R2 when a large file is registered. It is released in these ways:

- The upload completes (`multipart.completed`).
- The version is aborted (`POST .../versions/{v}/abort`): r-trax cancels every open session of that version. Aborting is free of R2 charges.
- Nobody does anything: R2 aborts incomplete multipart uploads 7 days after they were initiated by default (observed as `x-amz-abort-date` on a live bucket; the lifecycle rule `AbortIncompleteMultipartUpload` can change the number of days, as documented by Cloudflare). Uncompleted parts are stored (and billed as storage) until then.

There is no scheduler in r-trax, so no cleanup job runs. Abort versions that are abandoned (list the track's versions and abort those still in state `uploading`). Abort does not delete single-PUT files or completed objects: files of aborted versions stay in the bucket. Delete them yourself if you want the space back, using any S3 or R2 client, only under the version's prefix and never the pointer object.

A key with an uncompleted multipart upload is absent for reads (404), so a half-uploaded file is never served.

## Updating snippets after an app upgrade

See [Upgrade](#upgrade). In short: deploy, then `Check route` per Snippet-mode track. Only tracks showing the outdated-template notice need it. The control request that follows the apply confirms that the new code answers.

## What keeps working when something is revoked or down

| Revoked or down                                        | Admin UI and API                                                                                                 | New uploads                                                                                             | Worker-mode delivery                                                                                               | Snippet-mode delivery                                |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| Cloudflare API token                                   | Works, except zone inventory and anything that creates, changes or removes routes and snippets (provider errors) | Works                                                                                                   | Works                                                                                                              | Works (the installed snippet runs without the token) |
| An R2 signing profile (keys revoked or secret missing) | Works                                                                                                            | Blocked for buckets using that profile (`signer_not_configured` or an R2 403); other buckets unaffected | Works                                                                                                              | Works                                                |
| Cloudflare Access (policy or application removed)      | No login; service tokens fail too                                                                                | Blocked                                                                                                 | Works                                                                                                              | Works                                                |
| D1 unavailable                                         | Fails                                                                                                            | Fails                                                                                                   | A warm in-isolate route table keeps serving for up to `ROUTE_CACHE_SECONDS`; after that public requests answer 503 | Works (no D1 involved)                               |
| R2 unavailable                                         | Reads of state work; anything touching R2 fails                                                                  | Fails                                                                                                   | Fails (503 or 404 per request)                                                                                     | Fails                                                |

Derived from the code and design; not observed against live Cloudflare.

## Troubleshooting

| Symptom                                    | Likely cause                                                                                                                                                                                                                       | Action                                                                                                                               |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Public 503                                 | The pointer object is missing or does not hold a valid version id; the bucket binding named by the track is not bound; D1 failed and no cached route table exists                                                                  | Look for `delivery.pointer_invalid` or `delivery.error` in the logs. Activate a ready version; check the binding in `wrangler.jsonc` |
| Public 404                                 | Unknown hostname; the path is outside every track's mount; the object is missing in the selected version; in Worker mode an unmatched path on a track hostname also answers 404 (see below); the Worker-mode route is not live yet | Check the track URL example in the UI, the version's files, and `Check route`                                                        |
| API answers `setup_incomplete` (503)       | A required var or secret is missing or invalid; the response names which                                                                                                                                                           | Fix `wrangler.jsonc` or `wrangler secret put <NAME>`, deploy                                                                         |
| Upload fails in the browser                | Bucket CORS not set for the admin origin (the browser blocks the PUT and the UI shows the CORS panel); signed headers not sent exactly; URL expired (`upload_expired`)                                                             | Apply `examples/r2-cors.json` (see [r2-cors.md](./r2-cors.md)); retry; the CLI path avoids CORS                                      |
| `bucket_mismatch`                          | A restored or edited track records a different bucket identity than `wrangler.jsonc` computes (account, jurisdiction, bucket name)                                                                                                 | Restore the previous `BUCKETS` or `CF_ACCOUNT_ID` values                                                                             |
| `configuration_drift`                      | A managed snippet or rule was edited outside r-trax                                                                                                                                                                                | See [Drift](#drift)                                                                                                                  |
| A new or changed track does not answer yet | Worker mode keeps a copy of the route table per isolate for `ROUTE_CACHE_SECONDS` (default 60, at most 300); Cloudflare route propagation; status `propagating`                                                                    | Wait up to that time; `Check route` shows `verified` once a control request has reached the track                                    |
| Daily quota reached                        | Workers Free 100,000 requests/day (Error 1027); static-asset requests that go through the Worker over quota get 429; D1 Free write or read limits                                                                                  | See [limits.md](./limits.md); raise limits by moving to Workers Paid                                                                 |
| Snippet error 1201                         | The snippet continued to origin more than once                                                                                                                                                                                     | Should not occur with the generated package; report with the track id; `Check route` reinstalls it                                   |
| Snippet error 1202                         | Snippet subrequest limit exceeded (a redirect at the origin counts)                                                                                                                                                                | Check that `publicOrigin` is the exact custom-domain origin with no redirect                                                         |
| Snippet error 1205                         | A snippet deployment is in progress                                                                                                                                                                                                | Retry after a few seconds                                                                                                            |

Snippet error numbers are from the Cloudflare documentation; they have not been reproduced with r-trax on a live zone.

### Known gaps

- In Worker mode an unmatched path on a track hostname returns 404. The design intended a pass-through to the origin behind the hostname; the code does not do this. A hostname shared with an existing origin site is therefore not supported in Worker mode for paths outside the track. Snippet mode passes unmatched requests through.
- Two concurrent renames of the same track both succeed; the last one wins.

## See also

- [cloudflare-token.md](./cloudflare-token.md): configuration reference, secrets, token permissions; [install.md](./install.md): install steps; [r2-cors.md](./r2-cors.md): CORS
- [limits.md](./limits.md): quotas, prices and tuning variables
- [delivery.md](./delivery.md): Worker and Snippet modes
- [publishing.md](./publishing.md): versions, uploads, imports, activation
- [access.md](./access.md): Access, users and service tokens
- [api.md](./api.md): error codes and endpoints
- [verification.md](./verification.md): what has been verified and how
