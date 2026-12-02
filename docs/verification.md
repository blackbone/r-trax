# Verification

This page says what has been checked for r-trax v1 and how: what was observed on live Cloudflare, what was tested only against mocks, what has not been tested at all, and how each of the 24 acceptance scenarios is covered by an automated test or must be done by hand on a real account. Read it before relying on a feature that touches Cloudflare.

## Status

- The local suite passes: 54 test files, 745 tests (`npm test`). It runs the Worker in the workerd runtime with local D1 and R2 and fakes for the Cloudflare API, Cloudflare Access and the R2 S3 endpoint.
- Presigned single PUT and multipart upload were checked once, on 2026-12-02, against a real R2 bucket by a script, not through a deployed r-trax.
- The `CF_R2_TOKEN` key derivation (token id from the verify call, SHA-256 of the token value) and the token verify calls were never run against live Cloudflare, for `CF_R2_TOKEN` or `CF_API_TOKEN`.
- Snippets, Workers Routes automation and Cloudflare Access were never run against live Cloudflare. They were implemented from Cloudflare's documentation and tested against mocks only.
- No complete install on a fresh account (acceptance scenario 24, the Quickstart) has been run. There is no live end-to-end evidence for r-trax as a whole.

> **Not verified against live Cloudflare.** Snippet mode, automatic Workers Route setup and Cloudflare Access are implemented from Cloudflare's documentation and tested against mocks only. Check them on your own account before relying on them: follow the Quickstart in [README.md](../README.md) on a test zone, create one Worker-mode track and, on a Pro or higher zone, one Snippet-mode track, then fetch the stable URL of each.

## Evidence levels

| Level    | Meaning                                                                             |
| -------- | ----------------------------------------------------------------------------------- |
| Live     | Observed on real Cloudflare by a script or by hand                                  |
| Mock     | Automated test with a fake Cloudflare API, fake Access keys or fake S3, run locally |
| Estimate | A number derived from the code or from documentation, not measured                  |
| None     | Not tested in any way                                                               |

## What was verified live

One disposable R2 bucket, one S3 key limited to it, the `aws4fetch` signer, 2026-12-02. The script was not part of the repository; the account id, bucket and keys are not recorded here.

| Behaviour                                   | Observation                                                                                                                                                                                   |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Single PUT with a signed `If-None-Match: *` | First PUT succeeds; a second PUT with the same URL fails with 412 and the stored bytes do not change. A client that omits or changes the header fails with 403 `SignatureDoesNotMatch`.       |
| Signed `Content-Type`                       | With all headers signed, a wrong or missing content type fails with 403; the right one is stored. Unsigned, the client decides the stored type.                                               |
| Signed `Content-Length`                     | A body of a different length fails with 403. It is an exact size, not a maximum. A 0-byte PUT works.                                                                                          |
| Tampering                                   | Changing the key, the expiry or the method of a signed URL fails with 403. An expired URL fails with 403 `ExpiredRequest`.                                                                    |
| Without a signed `If-None-Match`            | The URL would allow overwrites until expiry. This is why r-trax always signs it.                                                                                                              |
| Multipart create                            | Header-signed from the Worker side; the upload is aborted by R2 after 7 days (`x-amz-abort-date`).                                                                                            |
| Presigned `UploadPart`                      | Works; the URL is bound to its part number and upload id. A part can be re-sent until completion. A signed `Content-Length` is enforced; a signed `If-None-Match` on a part is ignored.       |
| `ListParts`                                 | Returns number, size and ETag per part; r-trax takes ETags and sizes from it instead of trusting the client.                                                                                  |
| Complete                                    | With a stale part ETag: 400 `InvalidPart`, upload survives. With `If-None-Match: *` on a free key: success. On an existing key: 412, the object is unchanged and the upload is destroyed.     |
| Unequal parts                               | Accepted when uploaded, refused at complete with 400 `InvalidPart` (all non-final parts must be equal); parts under 5 MiB: `EntityTooSmall`. r-trax checks the part plan before issuing URLs. |
| Reads                                       | `HeadObject` gives length, type and ETag; `GetObjectAttributes` is not implemented (501). A key with an unfinished multipart upload reads as absent (404).                                    |
| Public `r2.dev` reads                       | 200 with stored content type and ETag, Range 206, `If-None-Match` 304, no `Cache-Control`, no CORS headers.                                                                                   |
| Bucket CORS (no rule configured)            | Preflight fails with 403; a real PUT succeeds but carries no `Access-Control-Allow-Origin`, so a browser blocks it. A CORS rule is therefore required for browser uploads.                    |

Not covered by that probe: behaviour with a bucket CORS rule configured, parts above 6 MiB, expiry of a part URL, concurrent PUTs to the same key. Not an r-trax feature: checksums (the owner decided against them in v1).

## What was tested only against mocks

Everything in the table below runs in the local suite against fakes; none of it was observed on live Cloudflare. "How to check on your account" gives one concrete check each.

| Area                                                                                                                                                  | Evidence                                                                         | How to check on your account                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Snippets API: payload shapes, rule order, `enabled` default, name length                                                                              | Mock                                                                             | On a Pro zone create a Snippet-mode track; in the dashboard (Rules, Snippets) confirm the snippet and its rule exist and the rule is enabled; create a second track and confirm foreign rules kept their order                         |
| Snippet runtime: subrequest counting, errors 1201 and 1202, fetches to the R2 custom domain, edge caching of pointer and files                        | Mock (runtime logic only: two origin fetches for an alias, one for a pinned URL) | Request an alias URL and a pinned URL on a Pro zone; there must be no Error 1201, 1202 or 1203 and no redirect loop                                                                                                                    |
| Snippet mode: pointer lifetime at the edge, origin check with a real custom domain                                                                    | Mock                                                                             | Switch the version, then read the alias URL repeatedly; the new content must appear within `pointerTtlSeconds`                                                                                                                         |
| Workers Routes created through the API: conflicts, error codes, routes for a zone in another account                                                  | Mock                                                                             | Create a Worker-mode track; list the zone's Workers Routes; create a conflicting route by hand and create another track to see the conflict message                                                                                    |
| Plan and capability detection (Free versus paid)                                                                                                      | Mock                                                                             | On a Free zone the Setup page and track form must offer Worker mode and not claim Snippets; on a paid zone with a token lacking Snippets Edit, the exact missing permission must be named                                              |
| API token permission errors (status and codes) and the pre-filled token link, in particular the permission type for edit                              | Mock; link format from Cloudflare documentation only                             | Open the link from the Setup page; check which permissions are pre-selected in the dashboard; add Snippets Edit by hand (there is no short key for it)                                                                                 |
| `wrangler deploy` leaves API-created Workers Routes in place                                                                                          | None (a reading of the Wrangler source)                                          | Create a Worker-mode track, run `npm run deploy`, list the zone's routes                                                                                                                                                               |
| Cloudflare Access: token header behind Static Assets, strict service-token mode, 401 for background requests, service token and user login            | Mock (a local key pair and JWKS)                                                 | Log in through Access on the admin hostname; call the API with a service token; call it without credentials and confirm a refusal; check that preview URLs are off and that the admin on `workers.dev` refuses requests without Access |
| First deploy with no secrets set; a browser navigation on a public hostname reaching delivery and not the admin shell                                 | None                                                                             | Open a public track URL directly in a browser tab; it must show the file, not the admin page                                                                                                                                           |
| R2 token S3 keys (token id from the verify call, SHA-256 of the token value); token verify calls                                                      | Mock                                                                             | Store a new R2 token as `CF_R2_TOKEN`; Setup's top line must say it is accepted and the Upload key column must show `reachable` for a bucket in the token                                                                              |
| Browser upload with a bucket CORS rule configured                                                                                                     | None                                                                             | Apply `examples/r2-cors.json` to the bucket, upload a folder from the UI on the deployed admin hostname                                                                                                                                |
| Multipart through r-trax with parts above 6 MiB, expiry of a part URL, concurrent PUTs to one key                                                     | None (the local suite uses 5 MiB parts; the live probe used small parts)         | Upload a file larger than `UPLOAD_SINGLE_MAX_BYTES` from the UI and from `examples/publish.sh`; interrupt and retry one part                                                                                                           |
| CPU time on Workers Free: a full upload batch, one verification page, the first request of a cold isolate; whether binding calls count as subrequests | Estimate                                                                         | Upload and finalize 1,000 small files; read `cpuTime` and errors in Workers Logs                                                                                                                                                       |
| Placeholder DNS record for a hostname that has no origin                                                                                              | None                                                                             | Create a track for a new hostname and confirm it resolves and is proxied                                                                                                                                                               |
| D1 export, import, Time Travel commands                                                                                                               | None (taken from Cloudflare documentation)                                       | See [operations.md](./operations.md): export, import into a scratch database, compare row counts                                                                                                                                       |
| Reaching a public hostname under `npm run dev`                                                                                                        | None                                                                             | Open `http://cdn.localhost:5173/` after activating a seeded version                                                                                                                                                                    |
| Edge cache behaviour and propagation delay in Snippet mode, manual purge                                                                              | None                                                                             | Switch a version and measure the time until the alias URL changes; see [delivery.md](./delivery.md)                                                                                                                                    |

## Known gaps

- In Worker mode a path on a track hostname that no track matches returns 404. The design intended a pass-through to the origin behind the hostname. The local tests assert the 404.
- Two concurrent renames of one track both succeed; the last one wins.
- The Snippet apply replaces the zone's whole rule list (Cloudflare has no per-rule or conditional update); a manual rule edit made during an apply can be lost.

## Acceptance scenarios

"Automated" means a local test with the fakes described above. "Manual remainder" is the part that needs a real account; each is listed with a procedure in the checklists below. Test paths are relative to `test/`.

| №   | Scenario                                                                                                                                                                   | Automated                                                                                                  | Manual remainder                                                |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 01  | Two R2 bindings, D1 and a secret; the selector lists exactly the allowed buckets and no secrets or values                                                                  | `acceptance/01-buckets.test.ts`                                                                            | none                                                            |
| 02  | Token sees two zones and several DNS pages; wildcard names are checked as entered; unproxied host and missing DNS Read are distinguishable                                 | `acceptance/02-zones-dns.test.ts`                                                                          | with a real token                                               |
| 03  | A visible zone without Snippets Edit, or a Free zone: mode not offered on the strength of the zone list alone; precise operator action shown                               | `acceptance/03-capabilities.test.ts`                                                                       | real plan detection and real error codes                        |
| 04  | One bucket with two prefixes; two buckets with the same prefix; a second binding to the same physical pointer conflicts                                                    | `acceptance/04-storage-conflicts.test.ts`                                                                  | none                                                            |
| 05  | New track on a paid zone: one create installs snippet and rule; a change touches only its own objects; a repeat creates no duplicates                                      | `acceptance/05-one-post.test.ts`                                                                           | a real paid zone                                                |
| 06  | Foreign rules keep relative order; an outside edit is found at reconcile and shown as drift                                                                                | `acceptance/06-foreign-rules-drift.test.ts`                                                                | a real zone                                                     |
| 07  | Failure between snippet upload and rule save, and a 429: no false success; a repeat completes the same operation                                                           | `acceptance/07-partial-failure.test.ts`                                                                    | none                                                            |
| 08  | Two suffix tracks on one Worker-mode mount: each serves its own object; disabling one leaves the other working; an unmatched request gets 404 (known gap)                  | `acceptance/08-suffix-tracks.test.ts`, `delivery/worker-delivery.test.ts`                                  | a real Free route                                               |
| 09  | Unicode, space, look-alike prefix, encoded separators: byte-exact round trip; ambiguous paths refused before signing and at delivery                                       | `acceptance/09-paths.test.ts`, `unit/paths.test.ts`                                                        | none                                                            |
| 10  | Files discovered while uploading: URLs one by one and in batches; data goes only to R2; no standing bucket key in the client                                               | `acceptance/10-incremental-uploads.test.ts`                                                                | `curl` with a real bucket                                       |
| 11  | 0-byte file, small file, multipart file; a part can be re-sent; no API route takes file bodies                                                                             | `acceptance/11-zero-small-multipart.test.ts`                                                               | real multipart through r-trax                                   |
| 12  | Changed signed key or removed condition is refused; no URL for the pointer object or outside the version; a written key is not overwritten                                 | `acceptance/12-signed-key-and-condition.test.ts`, `unit/signer.test.ts`, `unit/conditional.test.ts`        | R2 refusal observed live in the probe above, not through r-trax |
| 13  | Finalize with a missing file never yields ready; a registration racing the freeze is verified or refused                                                                   | `acceptance/13-finalize-race.test.ts`                                                                      | none                                                            |
| 14  | Two activations from one revision: one wins, the other gets `stale_revision`; a repeat creates no second switch                                                            | `acceptance/14-concurrent-activation.test.ts`                                                              | none                                                            |
| 15  | Crash after the pointer write before the D1 write: a repeat settles with one history row and no extra write; an outside overwrite is a conflict                            | `acceptance/15-crash-after-pointer-write.test.ts`                                                          | none                                                            |
| 16  | Activation and rollback between small and large versions change only the pointer object and make no Cloudflare API call                                                    | `acceptance/16-switch-cost.test.ts`                                                                        | none                                                            |
| 17  | Stable URL serves the new file after a switch with no redirect; old pinned URL keeps old bytes; text and binary; HEAD, Range, conditional GET                              | `delivery/worker-delivery.test.ts`, `delivery/parity.test.ts`                                              | edge cache timing; Snippet mode on a real zone                  |
| 18  | No pointer or invalid id gives 503; missing object gives 404; admin and unknown hosts never rewritten                                                                      | `delivery/worker-delivery.test.ts`                                                                         | none                                                            |
| 19  | Snippet on a Pro zone: an alias request makes two origin fetches, a pinned request one; no redirect or second fetch of the same request                                    | `acceptance/19-snippet-budget.test.ts`, `delivery/snippet-runtime.test.ts`, `unit/snippet-package.test.ts` | Pro zone limits, no 1201 or 1202, no loops                      |
| 20  | Two versions with the same public name: different validators; after a switch the old validator gets 200; unchanged bytes get 304                                           | `delivery/worker-delivery.test.ts`                                                                         | edge cache keys in Snippet mode                                 |
| 21  | An upload-only caller cannot activate or see another track; another hostname does not bypass Access; anonymous reads still work                                            | `acceptance/21-permissions.test.ts`, `api/auth.test.ts`, `api/users.test.ts`                               | the Access policy itself on the `workers.dev` admin             |
| 22  | Import does not modify objects; an outside pointer change is shown with its real id; a stale client does not overwrite it                                                  | `acceptance/22-import-and-external-pointer.test.ts`, `api/imports.test.ts`                                 | none                                                            |
| 23  | Rename keeps the public path; move shows both sides; disable releases only managed routes and deletes no file                                                              | `acceptance/23-rename-move-disable.test.ts`                                                                | a real zone                                                     |
| 24  | Fresh install from the public repository by the Quickstart: connect resources, create a track, upload two versions, switch, roll back; a second track needs no code change | none                                                                                                       | entirely manual                                                 |

Scenarios 17, 18 and 20 are covered by the delivery suites rather than by files in `acceptance/`.

## Manual checklists for a real account

Tick each item and record the date, the r-trax commit and the account plan (see Recording a run).

### Free part (the Quickstart, scenario 24)

1. Follow the Quickstart in [README.md](../README.md) from a clean clone with your own account, zone, buckets and hostnames.
2. First sign-in through Access becomes the administrator while there are no users; a second person is refused until added.
3. Setup page shows your buckets, zones and the token's missing capabilities (if any).
4. Create a Worker-mode track; status reaches `accepted` or `verified`; allow up to `ROUTE_CACHE_SECONDS` for the route table.
5. Upload a folder (version 1) and a second folder (version 2); finalize both; activate version 1, then version 2, then roll back to version 1. The stable URL follows each switch; pinned URLs keep their bytes.
6. Create a second track without editing the code.
7. Open a public URL in a browser tab (not `fetch`): it shows the file.

### Snippet part (paid zone)

1. Token includes Zone Snippets Edit, scoped to the zone.
2. Create a Snippet-mode track; check the snippet and its rule in the dashboard.
3. Alias and pinned requests return 200 with no Cloudflare error code in the response.
4. Switch the version and time how long the alias takes to change; compare with `pointerTtlSeconds`.
5. Edit the snippet in the dashboard; `Check route` reports drift; `Overwrite` restores it.
6. Upgrade r-trax with a changed snippet template; `Check route` installs the new package.

### Access part

1. A user not in the Access policy cannot reach the admin hostname.
2. A service token with a Service Auth policy can call the API; one without cannot.
3. Preview URLs are disabled; the API on a hostname other than the admin hostname (`ADMIN_HOSTNAME`, or the workers.dev address while it is empty) is not reachable; with `ACCESS_AUD` emptied, the admin page and API answer `503` instead of opening.
4. A session that expired makes a UI action return to login and back to the same screen.
5. A reader-only user and an upload-only user see only what their permissions allow.

### R2 part

1. Apply the CORS rule from `examples/r2-cors.json` (with your admin origin) to each bucket.
2. Upload from the browser: a small file, a 0-byte file, a file above the multipart threshold; a retry of one part.
3. Upload with `examples/publish.sh` from a machine that has only the service token.
4. Remove the CORS rule and confirm the UI's CORS help appears.

### Admin UI checklist

- Light and dark colour scheme on every screen.
- Loading, empty and error state of every screen (stop the dev server to see the error state).
- Setup page with no token, with a token without DNS Read, and with a complete token.
- Create, check and apply a track; the live URL example for a tagged, a numeric, a stripped-suffix and a non-stripped-suffix track.
- Activation while a second browser tab switches in between (stale pair refresh).
- Folder upload of 1,000 small files, one 0-byte file and one file above the multipart threshold on a deployed instance.
- Session expiry by deleting the `CF_Authorization` cookie and pressing any button.
- Reader-only and upload-only users.

Automated UI checks are limited to `npm run typecheck`, `npm run check` and `test/unit/ui-plan.test.ts` (path, content type, part ranges and route example helpers). There are no component or browser tests.

## Recording a run

For each manual run write down: date, r-trax commit, Worker and Wrangler versions, plan of the account and of the zone, which checklist items passed, failed or were skipped, and the exact error text of failures with the request id. Keep the record outside the repository if it contains hostnames. Release readiness needs scenario 24 on an account that is not the author's, with two kinds of static content, repeated on that person's own buckets and domains.

## See also

- [README.md](../README.md): Quickstart
- [operations.md](./operations.md): backup, restore, logs, troubleshooting
- [limits.md](./limits.md): estimates and their sources
- [development.md](./development.md): running the suite
- [cloudflare-token.md](./cloudflare-token.md#configuration-reference): configuration reference
