# Cloudflare API token, R2 credentials and configuration reference

This page covers the credentials r-trax needs and every setting that configures it: the Cloudflare API token (which permission each feature needs, the pre-filled creation link, how to scope it and store it), the R2 S3 credentials used to sign browser and CI uploads, and a reference of every secret and variable in `wrangler.jsonc`. For the install order see [install.md](./install.md).

Three secrets exist, all stored with `wrangler secret put` and nowhere else: `CF_API_TOKEN`, `R2_SIGNER_<PROFILE>_ACCESS_KEY_ID` and `R2_SIGNER_<PROFILE>_SECRET_ACCESS_KEY`. r-trax never accepts a token value through the UI or API, never stores one in D1, and never prints one in logs.

## Permissions by feature

The token is used only by `worker/cloudflare.ts`, always read or write to the Cloudflare API of one account. Names are the API permission names; the dashboard shows them as Zone, then the resource, then Read or Edit.

| Feature                                                        | Dashboard permission       | API name               | Needed when                                                                   |
| -------------------------------------------------------------- | -------------------------- | ---------------------- | ----------------------------------------------------------------------------- |
| List zones, read a zone                                        | Zone, Zone, Read           | `Zone Read`            | Always (Setup, track form, every track change).                               |
| Hostname check, proxied-host list                              | Zone, DNS, Read            | `DNS Read`             | Checking that a public hostname has a proxied record.                         |
| See existing Worker routes; reuse a route you created yourself | Zone, Workers Routes, Read | `Workers Routes Read`  | Worker mode, if you create the routes by hand.                                |
| Create and delete Worker-mode routes                           | Zone, Workers Routes, Edit | `Workers Routes Write` | Worker mode, when r-trax creates the routes (the normal case). Includes read. |
| List, install, update and delete snippets and their rules      | Zone, Snippets, Edit       | `Snippets Write`       | Snippet mode. Includes read (`Snippets Read`).                                |

Not needed, and not to be granted:

- DNS Edit. r-trax never creates, changes or deletes DNS records.
- Any R2, D1 or Workers Scripts permission. Storage is reached through bindings and the S3 credentials below, and `wrangler` deploys with your own login.
- Account-wide "all zones, all permissions" tokens.

What a missing permission looks like:

- Reads fail with `403 cloudflare_permission_missing`. `details.permission` names the missing permission, for example `Workers Routes Read`.
- Write permissions (`Workers Routes Write`, `Snippets Write`) cannot be tested without writing. Setup shows a mode as `available` when the matching read works, and the write permission is checked when a route or snippet is created. A listed zone is therefore not guaranteed to be writable.
- Without `CF_API_TOKEN` the zone and hosts calls answer `503 setup_incomplete` with `missing: ["CF_API_TOKEN"]`; public delivery of already live tracks keeps working.
- A Cloudflare rate limit gives `429 rate_limited` with `Retry-After`.

The error table is in [api.md](./api.md).

## Create the token

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: _open the link below and confirm that Zone Read, DNS Read and Workers Routes Edit are pre-selected._ The link format comes from Cloudflare's documentation; in particular the `type` value `edit` for a write permission was not checked on a live dashboard.

In the admin UI, Setup, **Create token** opens the Cloudflare dashboard with the permissions pre-selected. The same link, for use before the first deploy:

```text
https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22zone%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22workers_routes%22%2C%22type%22%3A%22edit%22%7D%5D&accountId=*&zoneId=all&name=r-trax
```

The `permissionGroupKeys` value is the URL-encoded JSON `[{"key":"zone","type":"read"},{"key":"dns","type":"read"},{"key":"workers_routes","type":"edit"}]`.

What the link cannot do:

- It has no short key for Snippets, so Snippets Edit is not pre-selected. For Snippet mode add **Zone, Snippets, Edit** by hand. The user-token form of the link silently drops unknown keys.
- It cannot pre-select specific zones.
- Cloudflare also documents an account-owned token form, `https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=<url-encoded JSON>&name=<name>`. r-trax uses the user-token form above.

Steps:

1. Open the link. In the permission list check the three entries above; add **Zone, Snippets, Edit** if you will use Snippet mode.
2. Under **Zone Resources** choose Include, Specific zone, and select only the zones that carry your admin and public hostnames.
3. Create the token and copy the value once.
4. Store it:

```sh
npx wrangler secret put CF_API_TOKEN
```

5. Open Setup and press **Refresh**. A working token shows "Accepted by Cloudflare" and the number of readable zones.

If the zone list is empty with a token that is limited to specific zones, widen **Zone Resources** to all zones of the account and report it. One community report says a single-zone token can fail on the plain zone-list call; that has not been confirmed (as of 2026-12-02).

Setup checks the token only by reading: it lists zones, then per zone reads DNS records, Workers routes and snippets. Results are cached in D1 for 5 minutes; **Refresh** bypasses the cache. Each request has a small budget of Cloudflare calls, so very large zones are read partially (one DNS page of 500 records).

To rotate: create a new token, run `wrangler secret put CF_API_TOKEN` again, press Refresh, then delete the old token in the dashboard.

## R2 signing credentials

A Workers R2 binding cannot create presigned URLs. Browser and CI uploads send files straight to R2 through short-lived presigned URLs, and finalizing a multipart upload goes through the S3 API. Both need an S3 access key. Without it everything else still works but uploads fail with `503 signer_not_configured`.

Create the credentials:

1. Dashboard, R2, Manage API tokens, create an API token.
2. Permission **Object Read & Write**. Only the Object permissions can be limited to specific buckets: limit it to the buckets that use this profile. Do not grant Admin permissions.
3. Copy the Access Key ID and the Secret Access Key; the secret is shown once.
4. Store them, here for the profile `DEFAULT`:

```sh
npx wrangler secret put R2_SIGNER_DEFAULT_ACCESS_KEY_ID
npx wrangler secret put R2_SIGNER_DEFAULT_SECRET_ACCESS_KEY
```

Profiles:

- A profile is a name in capitals, digits and underscores starting with a letter (`DEFAULT`, `CONFIG`, `EU_BACKUP`). It is set per bucket as `"signer": "<PROFILE>"` in `BUCKETS`.
- The secrets of profile `X` are `R2_SIGNER_X_ACCESS_KEY_ID` and `R2_SIGNER_X_SECRET_ACCESS_KEY`.
- One profile may serve several buckets (limit the R2 token to all of them), or each bucket may have its own profile.
- A bucket in a jurisdiction (`eu`, `fedramp`, `us`) is reached through its own endpoint; r-trax derives it from `jurisdiction` in `BUCKETS`.
- The signer status in Setup is `configured`, `no_profile` or `secret_missing`.

> What was verified live (2026-12-02, one real R2 bucket, by a script, not through a deployed r-trax): a presigned single PUT with signed `If-None-Match: *`, `Content-Type` and `Content-Length` (a second PUT to the same URL answers 412 and keeps the stored bytes; another length, type or missing header answers 403); presigned multipart parts; completing a multipart upload with `If-None-Match: *`; rejection of unequal parts; tampered or expired URLs answer 403. Not verified: bucket CORS with browser uploads ([r2-cors.md](./r2-cors.md)), parts above 6 MiB, expiry of a part URL, concurrent PUTs to one key, and the whole path through a deployed Worker.

To rotate, create a new R2 token, run both `secret put` commands again, then delete the old token. Upload URLs already issued with the old key stop working when the old token is deleted; request new upload URLs.

## Configuration reference

Everything is in `wrangler.jsonc`. After a change run `npm run deploy`. For local development the same names can be overridden in `.dev.vars` (see `.dev.vars.example`); never commit that file.

### Wrangler keys

| Key                           | Value                                                                                | Purpose                                                                                                                                                           |
| ----------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                        | `r-trax`                                                                             | Worker name. Must equal `vars.WORKER_NAME`.                                                                                                                       |
| `main`                        | `worker/index.ts`                                                                    | Entry point. Do not change.                                                                                                                                       |
| `compatibility_date`          | date                                                                                 | Workers runtime version.                                                                                                                                          |
| `routes`                      | `[{ "pattern": "<admin hostname>", "custom_domain": true }]`                         | Attaches the admin hostname as a Custom Domain. Public hostnames are not listed: r-trax creates their Workers Routes through the API, or you create them by hand. |
| `workers_dev`, `preview_urls` | `false`                                                                              | Keep both off so the Worker has no workers.dev or preview address.                                                                                                |
| `assets`                      | `{ "binding": "ASSETS", "run_worker_first": ["/*"] }`                                | Admin UI files. The Worker sees every request and dispatches by hostname. Do not add `not_found_handling`.                                                        |
| `observability`               | `{ "enabled": true }`                                                                | Worker logs. One JSON object per line; no secret, upload URL or token is logged.                                                                                  |
| `d1_databases`                | binding `DB`, `database_name` `r-trax`, `database_id`, `migrations_dir` `migrations` | The only database.                                                                                                                                                |
| `r2_buckets`                  | one entry per bucket: `binding`, `bucket_name`, optional `jurisdiction`              | Binding name is what tracks and `BUCKETS` use.                                                                                                                    |
| `secrets.required`            | the three default secret names                                                       | Wrangler refuses to deploy a new Worker if these are missing, and warns in local development. Add every extra profile name you use.                               |

### Vars

| Var                       | Default             | Range                                    | Purpose and what breaks without it                                                                                                                                                     |
| ------------------------- | ------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ADMIN_HOSTNAME`          | empty               | hostname                                 | The single hostname for UI and API. Empty means no admin host: every request goes to public delivery.                                                                                  |
| `ACCESS_TEAM_DOMAIN`      | empty               | `https://<team>.cloudflareaccess.com`    | Token issuer and key source. A trailing slash is removed. Empty: admin API answers `503 setup_incomplete`.                                                                             |
| `ACCESS_AUD`              | empty               | 64-character AUD tag                     | Token audience. Empty: `503 setup_incomplete`.                                                                                                                                         |
| `CF_ACCOUNT_ID`           | empty               | account id                               | Account of the zones and buckets; used to build the R2 S3 endpoint and to tell your zones from other accounts'. Not a secret.                                                          |
| `WORKER_NAME`             | empty               | equals `name`                            | Lets r-trax recognise its own routes. The Worker cannot learn its name at runtime.                                                                                                     |
| `BUCKETS`                 | `{}`                | JSON object (object or string)           | Map from binding name to bucket description, below. Invalid JSON or entries: `503 setup_incomplete` naming `BUCKETS`.                                                                  |
| `UPLOAD_SINGLE_MAX_BYTES` | 536870912 (512 MiB) | 1 to 5 GiB minus 5 MiB                   | Largest file sent with one PUT; larger files use multipart.                                                                                                                            |
| `UPLOAD_PART_BYTES`       | 67108864 (64 MiB)   | 5 MiB to 5 GiB                           | Multipart part size; all parts but the last are equal. A file may have at most 1000 parts.                                                                                             |
| `UPLOAD_URL_TTL_SECONDS`  | 900                 | 60 to 604800                             | Lifetime of upload URLs.                                                                                                                                                               |
| `UPLOAD_URLS_PER_REQUEST` | 25                  | 1 to 1000                                | Upload URLs issued per request. Effective value is the smaller of this and `STEP_BUDGET + 15`; `GET /me` reports it.                                                                   |
| `STEP_BUDGET`             | 28                  | 8 to 1000                                | Work units (Cloudflare calls, R2 calls, D1 calls) one request may spend before it returns a resumable operation. Raise on Workers Paid.                                                |
| `VERIFY_PAGES_PER_STEP`   | 1                   | 1 to 100                                 | R2 list pages (1000 keys each) checked per finalize or import step. Raise on Workers Paid.                                                                                             |
| `ROUTE_CACHE_SECONDS`     | 60                  | 0 to 300 (clamped; non-numeric means 60) | Worker mode keeps a copy of the route table per Worker instance for this long. A new, moved or disabled track can take that long to take effect. `0` reads D1 on every public request. |

Numbers and the reasoning behind the defaults are in [limits.md](./limits.md).

### `BUCKETS` entries

```jsonc
"BUCKETS": {
  "R2_WEB": {
    "bucket": "example-web",                       // required: physical bucket name
    "jurisdiction": "eu",                           // optional: eu | fedramp | us
    "accountId": "00000000000000000000000000000000", // optional: account used for the S3 endpoint
    "signer": "DEFAULT",                            // optional: profile of the signing secrets
    "publicOrigin": "https://web-origin.example.org" // optional: only for Snippet mode
  }
}
```

| Field          | Rules                                                                                                                                                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| key (`R2_WEB`) | Must equal the `binding` of an `r2_buckets` entry.                                                                                                                                                                       |
| `bucket`       | The bucket's name.                                                                                                                                                                                                       |
| `jurisdiction` | Must match the `jurisdiction` of the `r2_buckets` entry.                                                                                                                                                                 |
| `accountId`    | Account used for the S3 endpoint and the bucket identity. Defaults to `CF_ACCOUNT_ID`; normally leave it out.                                                                                                            |
| `signer`       | `^[A-Z][A-Z0-9_]*$`. Without it uploads to this bucket fail (`no_profile`).                                                                                                                                              |
| `publicOrigin` | HTTPS origin without a path; a trailing slash is removed. Makes every object in the bucket publicly readable; see [install.md](./install.md#adding-a-paid-zone-with-snippets). A track cannot use the origin's hostname. |

### Secrets

| Secret                                  | Purpose                                                  | Without it                                                                                                  |
| --------------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `CF_API_TOKEN`                          | Cloudflare API token ([above](#permissions-by-feature)). | Zones, hostname checks and route or snippet changes fail with `setup_incomplete`. Live tracks keep serving. |
| `R2_SIGNER_<PROFILE>_ACCESS_KEY_ID`     | Access Key ID of the profile's R2 token.                 | Uploads to buckets using the profile fail with `signer_not_configured`.                                     |
| `R2_SIGNER_<PROFILE>_SECRET_ACCESS_KEY` | Matching Secret Access Key.                              | Same.                                                                                                       |

Two more variables appear in `.dev.vars.example` only: `API_KEY_ID` and `SECRET_ACCESS_KEY` belong to the opt-in live R2 test and are never read by the Worker or by `npm test`. Do not set them anywhere else.

## See also

- [install.md](./install.md): the install order and the second bucket and Snippets extensions.
- [access.md](./access.md): `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`.
- [r2-cors.md](./r2-cors.md): CORS for browser uploads.
- [limits.md](./limits.md): the numbers behind the defaults.
- [api.md](./api.md): error codes.
- [verification.md](./verification.md): what has not been verified.
