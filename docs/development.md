# Development

This page covers working on r-trax itself: repository layout, scripts, running it locally, what does not work locally, the test suite, the OpenAPI snapshot, coding rules and the data model. To install r-trax on Cloudflare, see [install.md](./install.md).

Requirements: Node.js 22.12 or later, npm, and `git`. Everything below runs without a Cloudflare account except where stated.

## Repository layout

```text
worker/                  the Worker (TypeScript)
  index.ts               entry: dispatches by hostname to admin or public delivery
  env.ts                 config parsing (zod), limits, dev flag
  errors.ts              error codes and HTTP statuses
  auth.ts                Cloudflare Access JWT check, users, dev identity, first-login bootstrap
  db.ts                  D1 helpers: statements, batches, assertions
  storage.ts             R2 binding operations (pointer read/write, listing, multipart)
  signer.ts              presigned S3 URLs and server-side S3 calls (aws4fetch), keys derived from CF_R2_TOKEN
  cloudflare.ts          Cloudflare REST client (zones, DNS, routes, snippets, rules)
  inventory.ts           zones, hosts, hostname check, capability detection
  tracks.ts, versions.ts, uploads.ts, pointer.ts, users.ts, history.ts
                         domain logic
  apply.ts               track apply: planner and executor for routes and snippets
  snippet.ts             snippet package, name, rule expression, hashes
  operations.ts          resumable operations, leases, step budget
  idempotency.ts         Idempotency-Key handling
  delivery.ts            public delivery in Worker mode
  paths.ts, ids.ts, log.ts
  api/                   Hono routes, one file per area, plus schemas.ts (zod schemas = OpenAPI)
  shared/route.js        route resolution core: used by the Worker, the snippet and the UI
  shared/snippet-runtime.js
                         the code that runs inside a Cloudflare Snippet
src/                     admin UI (React, hash routing, native elements)
  api.ts                 the only code that calls the management API
  plan.ts, upload.ts     upload planning and the browser upload engine
  pages/                 Tracks, TrackForm, Track, Version, Upload, History, Setup, Users
migrations/0001_init.sql D1 schema
examples/                dev-seed.sql, publish.sh, r2-cors.json, sample/ content
test/                    Vitest suites (see Tests)
docs/                    documentation; openapi.json is generated
wrangler.jsonc           minimal Worker configuration (no account values, no bucket; used by the
                         Deploy to Cloudflare button)
```

## Scripts

| Command                    | What it does                                                                                  |
| -------------------------- | --------------------------------------------------------------------------------------------- |
| `npm run dev`              | Vite dev server with the Worker running in the local workerd runtime; `http://localhost:5173` |
| `npm run build`            | `tsc -b` then `vite build`                                                                    |
| `npm run preview`          | Build and preview the production bundle locally                                               |
| `npm run deploy`           | Build, apply migrations to the remote D1, then `wrangler deploy` (needs Wrangler login)       |
| `npm run check`            | Biome check (lint, format, import order)                                                      |
| `npm run fix`              | Biome check with fixes applied                                                                |
| `npm run typecheck`        | `tsc -b`                                                                                      |
| `npm test`                 | `vitest run`: the whole suite, local only                                                     |
| `npm run openapi`          | Rewrite `docs/openapi.json` from the code                                                     |
| `npm run cf-typegen`       | Regenerate `worker-configuration.d.ts` with `wrangler types`                                  |
| `npm run db:migrate:local` | Apply migrations to the local D1                                                              |
| `npm run db:seed:local`    | Load `examples/dev-seed.sql` into the local D1                                                |

## Run locally

```sh
npm ci
npm run db:migrate:local
npm run db:seed:local
npm run dev
```

Open `http://localhost:5173`. The admin UI runs without a `.dev.vars` file and without a bucket; Setup then shows that no bucket and no token are configured.

### Local variables and secrets

To work with a bucket locally, add the binding to `wrangler.jsonc` as in [advanced.md](./advanced.md#r2-buckets) (`r2_buckets` entry with binding `R2` and bucket `r-trax-files`; do not commit it) and create a `.dev.vars` file next to it. It is gitignored; never commit it and never put real credentials into this template:

```sh
# Bucket map for the local R2 binding (JSON, same shape as in wrangler.jsonc).
BUCKETS={"R2":{"bucket":"r-trax-files"}}
# Dummy R2 token (production: `npx wrangler secret put`).
CF_R2_TOKEN=dummy-r2-token
# Optional: Cloudflare API token for zones, routes and snippets (production: secret).
# CF_API_TOKEN=
# Optional local overrides of vars; see advanced.md#tuning for every name and default.
# CF_ACCOUNT_ID=
# ADMIN_HOSTNAME=
# ROUTE_CACHE_SECONDS=0
```

- Locally the dummy `CF_R2_TOKEN` is not a real token, so Cloudflare does not accept it and an administrator sees Setup instead of Tracks (the same for a missing `CF_API_TOKEN`). To work on the Tracks pages against a real account, put real tokens into `.dev.vars`.
- Local D1 and R2 are emulated and kept under `.wrangler/` (gitignored). Delete that folder to start clean.
- Name local buckets in `BUCKETS`. Learning bucket names from the Cloudflare API asks for the settings of the deployed Worker, not the local one, so it does not describe local bindings.
- **Dev identity.** In `npm run dev`, a request to a loopback hostname (`localhost`, `127.0.0.1`, `[::1]`) is signed in as `dev@example.org`, an administrator, with no Access login. The flag exists only in the Vite dev server and under Vitest: `vite build` removes it, and no variable, header or setting can switch it on in a deployed Worker. In production the Worker verifies the Cloudflare Access token itself.
- **Seed data.** `examples/dev-seed.sql` creates one Worker-mode track `website` (prefix `website/`, hostname `cdn.localhost`, route status `accepted`), two ready versions, one version in `uploading`, a non-admin user `editor@example.org` with read and upload permission on `website`, and some history. It is safe to run twice. It writes D1 rows only: no objects, so nothing is served until you put objects into local R2 and activate one. The comments in the file give the `wrangler r2 object put ... --local` commands using `examples/sample/v1` and `v2`.
- The seed records the bucket identity `/default/r-trax-files` (empty `CF_ACCOUNT_ID`, binding `R2` mapped to `r-trax-files` as in the template above). With another `CF_ACCOUNT_ID` or `BUCKETS`, the identity no longer matches and the API answers `bucket_mismatch`; edit the seed to match. Without a local bucket the seeded track shows as `unmapped`.
- **Reaching a public hostname locally.** The seed comments suggest `http://cdn.localhost:5173/` after activating a version, because `*.localhost` resolves to loopback in most browsers and the Worker dispatches by hostname. This has not been verified; if it does not work for you, request it with a `Host` header instead.
- To exercise the API as a service principal, send a request to `localhost` with no credentials (you are the dev admin): `RTRAX=http://localhost:5173/api/v1 sh examples/publish.sh website examples/sample/v1`. Uploading needs the S3 endpoint, which the local emulator lacks (see below), so this stops at the first PUT.

## What does not work locally

- **Browser or script uploads to R2.** Presigned URLs point at `https://<account>.r2.cloudflarestorage.com`, which the local emulator does not provide. The UI's CORS help panel appears on the first failed PUT; that is the way to look at that panel locally. Upload behaviour is covered by tests that stand in for the S3 endpoint.
- **A non-admin view in the browser.** The dev identity is always an admin. The permission rules are covered by API tests.
- **Zone inventory, routes and snippets.** There is no Cloudflare API locally; the Setup page shows that no token is configured.
- **Cloudflare Access.** No Access in front of the dev server.
- **Real behaviour of Cloudflare billing, propagation, edge caching and plan limits.**

## Tests

`npm test` runs 54 files with 745 tests in Vitest, inside the workerd runtime through `@cloudflare/vitest-plugin`. They need no network and no Cloudflare account. `vitest.config.ts` does not read `wrangler.jsonc`: it binds its own in-memory R2 buckets (`R2_WEB`, `R2_CONFIG`, `R2_WEB_ALIAS`), a D1 database with the migrations applied, dummy secrets and small numbers (6 MiB single-PUT threshold, 5 MiB parts, 5 URLs per request, `STEP_BUDGET` 12, `ROUTE_CACHE_SECONDS` 0) so that batching, multipart and multi-step operations happen with small data. The static-assets binding is a stub that answers the SPA shell.

```text
test/
  setup.ts       applies migrations, enables the network mock, resets handlers after each test
  helpers/       API caller, Access JWT minting (local key pair and JWKS), in-memory fake
                 Cloudflare API (zones, DNS, routes, snippets, rules, fault injection),
                 fake S3 endpoint backed by the R2 bindings, fake origin, seed data
  unit/          pure functions: routes, paths, conditional requests, cursors, errors, env,
                 signer, snippet package, route patterns, planner, UI planning helpers
  api/           one file per API area: auth, users, inventory, tracks, versions, uploads,
                 finalize, abort, imports, activations, current, operations, idempotency
  delivery/      Worker-mode delivery, snippet runtime, parity between the two
  infra/         Cloudflare client, route apply, snippet apply, reconcile
  acceptance/    one file per automated acceptance scenario (NN-name.test.ts)
  openapi.test.ts, scaffold.test.ts
```

Rules the suite follows:

- Storage is isolated per test file, not per test. Every test creates its own track id, prefix and hostname, and none relies on an empty database.
- All outbound traffic is mocked with `msw`; an unhandled outbound request fails the test. Cloudflare, Access JWKS and S3 are fakes.
- "Uploads" in tests are real `fetch` calls to presigned URLs, answered by the fake S3 endpoint, so registration, URL, object and finalize run end to end including key encoding. The fake does not validate signatures, expiry or CORS.
- A crash between two external effects is simulated by performing the first effect directly and leaving the operation `running`, then calling `continue`.
- No coverage threshold. Each error code that the API can return has at least one test that produces it.

What the suite cannot show is listed in [verification.md](./verification.md), together with the 24 acceptance scenarios and the test file for each.

### Live R2 test

The repository has no live test script, and `npm test` never contacts Cloudflare. The one-time live observation of R2 behaviour described in [verification.md](./verification.md) was made with a throwaway script outside the repository. If you write such a script: use a disposable bucket and its own S3 key, read the credentials from `.dev.vars` or the environment, print neither the keys nor the account id, and keep it out of `npm test`.

## OpenAPI snapshot

`docs/openapi.json` is generated from the zod route definitions in `worker/api/` and checked in. `test/openapi.test.ts` compares the document built by the code with the file; `npm test` fails when the file is stale. After changing an endpoint, schema or description, update it and commit the result:

```sh
npm run openapi
```

The API serves the same document at `/api/v1/openapi.json`. See [api.md](./api.md).

## Code rules

- **Module boundaries.** Only `storage.ts` talks to R2 bindings, only `signer.ts` signs S3 requests (it derives the S3 keys from `CF_R2_TOKEN`), only `cloudflare.ts` calls the Cloudflare API, including token verify (it is the only reader of `CF_API_TOKEN` and the only caller of the verify endpoints), `db.ts` wraps D1 for the management code (public delivery runs its own small read). Route handlers in `worker/api/` validate and delegate. This keeps object storage and signing separable from the HTTP and Cloudflare logic.
- **No shared transaction across systems.** D1 changes that must be atomic go into one `db.batch()`. There is no transaction across D1, R2 and the Cloudflare API: every external effect is repeatable, every long action is an operation with a cursor, and a lease with a generation number guards each target. Guards that must hold at commit time are expressed as `assertStmt` statements that abort the batch.
- **Public delivery reads little.** `delivery.ts` and `shared/route.js` read only D1 (live track rows), the bucket binding and the optional `ROUTE_CACHE_SECONDS`; they do not load the admin configuration. `shared/route.js` has no imports so that the Worker, the Snippet and the browser UI use the same resolution code.
- **Least code.** No dependency is added without a reason. Runtime dependencies are Hono, `@hono/zod-openapi`, zod, jose, aws4fetch, React and React DOM.
- **Secrets and URLs never reach logs.** Log through `log()` with safe fields only; see [operations.md](./operations.md).
- **Messages are for operators.** API error messages are complete sentences that say what to do; the UI prints the server's `message` and `code` and holds no per-code texts. Error codes and HTTP statuses are defined once in `worker/errors.ts` and documented once in [api.md](./api.md).
- **UI rules.** React and Vite only, hash routing, native elements, no inline styles (the content security policy forbids them), one runtime import from the Worker tree (`worker/shared/route.js`), types otherwise (`import type`). The original design budget was 2,000 lines of TypeScript in `src/` and no file over 260 lines; the implementation exceeds it (about 3,600 lines at v1) mainly because of formatting.
- **Formatting.** Biome with tab indentation, double quotes and organised imports. Run `npm run check` before committing; `npm run fix` applies the fixes. `docs/openapi.json` and generated type files are excluded.
- **Commits.** Small, atomic commits on `main`, each leaving `npm run check` and `npm test` green.
- **Example values.** Docs and examples use `example.org` names, `<subdomain>` for the workers.dev account subdomain and zero-filled ids; `wrangler.jsonc` leaves account values empty. Never commit a real hostname, id or token.

## Data model

The schema is one migration, `migrations/0001_init.sql`.

| Table                               | Holds                                                                                                        | Invariants enforced                                                                                                                                           |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `installation`                      | one row with a random id                                                                                     | exactly one row (`CHECK id = 1`)                                                                                                                              |
| `assertions`                        | nothing                                                                                                      | always empty; a named `CHECK` makes a batch fail when a guard is violated                                                                                     |
| `users`, `user_track_permissions`   | admins and per-track read, upload and activate flags                                                         | email is the key; permissions are deleted with the user                                                                                                       |
| `tracks`                            | desired and applied (live) configuration, route status, pointer observation                                  | unique `(bucket_identity, storage_prefix)`; unique `(hostname, mount, suffix)` among enabled tracks; `mode` is `worker` or `snippet`; revisions only increase |
| `versions`                          | state `uploading`, `verifying`, `ready`, `aborted`; origin `uploaded` or `imported`                          | key `(track_id, id)`; the file set is frozen once the state leaves `uploading`                                                                                |
| `version_files`                     | registered files: path, size, content type, upload mode, upload ids, state                                   | unique `(track, version, path)`; unique public upload id; the R2 upload id is never returned or logged                                                        |
| `operations`, `leases`              | resumable operations and per-target leases with generation numbers                                           | at most one `running` operation per target                                                                                                                    |
| `idempotency_keys`                  | stored responses per actor, scope and key                                                                    | primary key `(actor, scope, key)`; expire after 24 hours                                                                                                      |
| `history`                           | append-only record of changes and outcomes                                                                   | rows are never deleted                                                                                                                                        |
| `cf_resources`, `cf_resource_users` | registry of Cloudflare objects r-trax created or adopted (ownership, desired hash, applied hash, last check) | unique `(zone, kind, key)`; a resource row is removed only when no track uses it                                                                              |
| `inventory_cache`                   | cached zones, hosts and capabilities, already reduced to safe fields                                         | key is the cache name                                                                                                                                         |

Track and version states and the meaning of each `route_status` value are in [delivery.md](./delivery.md) and [publishing.md](./publishing.md).

## Implementation stages

The project was built in this order, and the repository history follows it: serving from R2 (route resolution, pointer, direct links); publishing over the API (D1, registration, presigned PUT and multipart, finalize, activation, history, rollback); infrastructure control (inventory, Snippets and Workers Routes apply, conflicts, drift, reconcile); the admin UI and documentation. A release is ready when an independent Cloudflare account owner can follow the Quickstart in [README.md](../README.md) with two kinds of static content and repeat it on their own buckets and domains; that run has not been made, see [verification.md](./verification.md).

## See also

- [verification.md](./verification.md): what is verified and how
- [operations.md](./operations.md): running an installation
- [api.md](./api.md): the HTTP API
- [advanced.md](./advanced.md): optional setup
- [cloudflare-token.md](./cloudflare-token.md#configuration-reference): configuration reference
