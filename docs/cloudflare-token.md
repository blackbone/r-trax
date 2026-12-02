# Cloudflare API token, R2 token and configuration reference

This page covers the credentials r-trax needs and every setting that configures it: the Cloudflare API token (which permission each feature needs, the pre-filled creation link, how to scope it and store it), the R2 token used to sign browser and CI uploads, and a reference of every secret and variable in `wrangler.jsonc`. For the install order see [install.md](./install.md).

Two secrets exist, stored as Worker secrets and nowhere else: `CF_API_TOKEN` (needed for zones and routes, and optionally for learning bucket names) and `CF_R2_TOKEN` (needed for uploads). The Deploy to Cloudflare button asks for neither, and you add them later with `wrangler secret put` ([advanced.md](./advanced.md)). Until both are stored and accepted by Cloudflare, Setup is all an administrator sees and other users see "r-trax is not set up yet. Ask an administrator." r-trax never accepts a token value through the UI or API, never stores one in D1, and never prints one in logs.

## Permissions by feature

The token is used only by `worker/cloudflare.ts`, always read or write to the Cloudflare API of one account. Names are the API permission names; the dashboard shows them as Zone (or Account), then the resource, then Read or Edit.

| Feature                                                        | Dashboard permission           | API name               | Needed when                                                                                                         |
| -------------------------------------------------------------- | ------------------------------ | ---------------------- | ------------------------------------------------------------------------------------------------------------------- |
| List zones, read a zone                                        | Zone, Zone, Read               | `Zone Read`            | Always (Setup, track form, every track change).                                                                     |
| Hostname check, proxied-host list                              | Zone, DNS, Read                | `DNS Read`             | Checking that a public hostname has a proxied record.                                                               |
| See existing Worker routes; reuse a route you created yourself | Zone, Workers Routes, Read     | `Workers Routes Read`  | Worker mode, if you create the routes by hand.                                                                      |
| Create and delete Worker-mode routes                           | Zone, Workers Routes, Edit     | `Workers Routes Write` | Worker mode, when r-trax creates the routes (the normal case). Includes read.                                       |
| List, install, update and delete snippets and their rules      | Zone, Snippets, Edit           | `Snippets Write`       | Snippet mode. Includes read (`Snippets Read`).                                                                      |
| Learn which bucket is behind each R2 binding                   | Account, Workers Scripts, Read | `Workers Scripts Read` | Optional: a bound bucket then needs no `bucket` in `BUCKETS`. Account Resources must include this Worker's account. |

Not needed, and not to be granted:

- DNS Edit. r-trax never creates, changes or deletes DNS records.
- Any R2 or D1 permission, and Workers Scripts Edit. Storage is reached through bindings and the R2 token below, and `wrangler` deploys with your own login.
- Account-wide "all zones, all permissions" tokens.

About Workers Scripts Read: r-trax reads only this Worker's settings (`CF_ACCOUNT_ID`, `WORKER_NAME`) to take each R2 binding's bucket name and jurisdiction, and keeps the answer in memory until the Worker is deployed again (a failure is retried after a minute). The permission lets the token read the code and settings of every Worker in the account, not their secret values. It is optional: without it name each bucket in `BUCKETS` as before. Without it, or when the call fails, Setup shows the binding `unmapped` with one reason: `no_api_token`, `no_account_id`, `token_permission_missing`, `worker_not_found` (wrong `WORKER_NAME`) or `cloudflare_unavailable`. A binding in the `fedramp-high` jurisdiction stays `unmapped`: r-trax has no S3 endpoint for it.

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: _bind a bucket in the dashboard without a `BUCKETS` entry, give the token Workers Scripts Read, and confirm that Setup shows the bucket `ok` with the right name and jurisdiction._ The settings call (`GET /accounts/{account_id}/workers/scripts/{script_name}/settings`) and its `r2_bucket` binding fields were taken from Cloudflare's API documentation.

What a missing permission looks like:

- Reads fail with `403 cloudflare_permission_missing`. `details.permission` names the missing permission, for example `Workers Routes Read`.
- Write permissions (`Workers Routes Write`, `Snippets Write`) cannot be tested without writing. Setup shows a mode as `available` when the matching read works, and the write permission is checked when a route or snippet is created. A listed zone is therefore not guaranteed to be writable.
- Without `CF_API_TOKEN` the zone and hosts calls answer `503 setup_incomplete` with `missing: ["CF_API_TOKEN"]`; public delivery of already live tracks keeps working.
- A Cloudflare rate limit gives `429 rate_limited` with `Retry-After`.

The error table is in [api.md](./api.md).

## Create the token

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: _open the link below and confirm that Zone Read, DNS Read, Workers Routes Edit and Workers Scripts Read are pre-selected._ The link format comes from Cloudflare's documentation; in particular the `type` value `edit` for a write permission was not checked on a live dashboard.

In the admin UI, Setup, **Create token** opens the Cloudflare dashboard with the permissions pre-selected. The same link, for use before the first deploy:

```text
https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22zone%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22workers_routes%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22read%22%7D%5D&accountId=*&zoneId=all&name=r-trax
```

The `permissionGroupKeys` value is the URL-encoded JSON `[{"key":"zone","type":"read"},{"key":"dns","type":"read"},{"key":"workers_routes","type":"edit"},{"key":"workers_scripts","type":"read"}]`.

What the link cannot do:

- It has no short key for Snippets, so Snippets Edit is not pre-selected. For Snippet mode add **Zone, Snippets, Edit** by hand. The user-token form of the link silently drops unknown keys.
- It cannot pre-select specific zones.
- Cloudflare also documents an account-owned token form, `https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=<url-encoded JSON>&name=<name>`. r-trax uses the user-token form above.

Steps:

1. Open the link. In the permission list check the four entries above; add **Zone, Snippets, Edit** if you will use Snippet mode. Remove **Account, Workers Scripts, Read** if you name every bucket in `BUCKETS`.
2. Under **Zone Resources** choose Include, Specific zone, and select only the zones that carry your public hostnames. Under **Account Resources** include the account this Worker runs in.
3. Create the token and copy the value once.
4. Store it:

```sh
npx wrangler secret put CF_API_TOKEN
```

5. Reload Setup. Its top line shows whether `CF_API_TOKEN` is set and accepted by Cloudflare. Press **Refresh** to read the zones.

If the zone list is empty with a token that is limited to specific zones, widen **Zone Resources** to all zones of the account and report it. One community report says a single-zone token can fail on the plain zone-list call; that has not been confirmed (as of 2026-12-02).

Setup checks the token's acceptance with Cloudflare's token verify call (shown in the top line, see [the R2 token](#the-r2-token)) and lists the zones, one line per zone. It does not read DNS records, Workers routes or snippets per zone. Results are cached in D1 for 5 minutes; **Refresh** bypasses the cache.

To rotate: create a new token, run `wrangler secret put CF_API_TOKEN` again, press Refresh, then delete the old token in the dashboard.

## The R2 token

r-trax uses two tokens. The API token above (`CF_API_TOKEN`) has no R2 permission. Uploads are signed with a second one, an R2 API token stored as `CF_R2_TOKEN`, and its bucket list decides which buckets accept uploads.

A Workers R2 binding cannot create presigned URLs. Browser and CI uploads send files straight to R2 through short-lived presigned URLs, and finalizing a multipart upload goes through the S3 API. Both need an S3 access key. Without `CF_R2_TOKEN`, or when Cloudflare does not accept it, everything else still works but uploads fail with `503 signer_not_configured`.

Create it from Setup, **Create the R2 token**. The button opens `https://dash.cloudflare.com/?to=/:account/r2/api-tokens/create%3Ftype%3Duser`: after the account picker it lands on R2, Create User API Token (checked in a real dashboard, 2026-12-02). The page cannot be pre-filled:

1. Permission **Object Read & Write**. Do not grant Admin permissions.
2. **Apply to specific buckets only**, and tick the buckets r-trax may upload to.
3. Create the token and copy the token value, shown once. Do not use the Access Key ID or the Secret Access Key that the page also shows.
4. Store it, then reload Setup:

```sh
npx wrangler secret put CF_R2_TOKEN
```

To let r-trax upload to another bucket, or to stop it, add or remove the bucket in this token in the dashboard. No redeploy and no `BUCKETS` entry is needed.

How the S3 keys are found: r-trax asks Cloudflare who the token is (`GET /user/tokens/verify` or `GET /accounts/{account_id}/tokens/verify`, called with the token itself; a value starting with `cfat_` tries the account endpoint first, any other the user endpoint first, and on a 4xx it tries the other one). The Access Key ID is the token's id from that answer and the Secret Access Key is the lowercase hex SHA-256 of the token value. A token counts only when Cloudflare answers `status: "active"`. A success is kept until the Worker is deployed again; a failure is retried after a minute. The same verify runs for `CF_API_TOKEN`.

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: _store a freshly created R2 token as `CF_R2_TOKEN`, reload Setup and confirm that its top line says the token is accepted and that the Upload key column shows `reachable` for a bucket in the token._ That the token verify calls answer for these tokens, and that the derived Access Key ID and Secret Access Key are accepted by R2, come from Cloudflare's documentation.

- A bucket in a jurisdiction (`eu`, `fedramp`, `us`) is reached through its own endpoint; r-trax derives it from `jurisdiction` (from `BUCKETS` or learned from the API).
- Upload signing in Setup (`GET /buckets`, field `signer`) is `configured`, `missing` (`CF_R2_TOKEN` not set) or `rejected` (Cloudflare does not accept it or did not answer). Buckets then show the reason `r2_token_missing` or `r2_token_rejected`.
- The **Upload key** column in Setup shows whether the key reaches each bucket: `reachable`, `not in the R2 token` or `unknown`. r-trax checks it with one S3 list call (`ListObjectsV2`, one key) per bucket that is `ok` and `configured`: 200 is reachable, 403 is not in the token, any other answer is unknown. Only the Setup page asks for it; the answer is cached for 5 minutes and **Refresh** checks again. Uploads, the track form and public delivery never make this call. Not checked on live Cloudflare: that R2 answers 403 for a bucket outside the token's list.

> What was verified live (2026-12-02, one real R2 bucket, by a script, not through a deployed r-trax): a presigned single PUT with signed `If-None-Match: *`, `Content-Type` and `Content-Length` (a second PUT to the same URL answers 412 and keeps the stored bytes; another length, type or missing header answers 403); presigned multipart parts; completing a multipart upload with `If-None-Match: *`; rejection of unequal parts; tampered or expired URLs answer 403. Not verified: bucket CORS with browser uploads ([r2-cors.md](./r2-cors.md)), parts above 6 MiB, expiry of a part URL, concurrent PUTs to one key, and the whole path through a deployed Worker.

To rotate, create a new R2 token, run `npx wrangler secret put CF_R2_TOKEN` again (this makes a new Worker version), then delete the old token. Upload URLs already issued with the old key stop working when the old token is deleted; request new upload URLs.

Moving from the earlier signing secrets: earlier versions signed uploads with a pair of per-profile Access Key ID and Secret Access Key secrets and a `signer` field in `BUCKETS`. Both are gone. Create the R2 token as above and store `CF_R2_TOKEN`; the old secrets are then unused and can be deleted (`npx wrangler secret list` shows their names, `npx wrangler secret delete <name>` removes one). An old `signer` key in `BUCKETS` is ignored, not an error. Keys from any token other than `CF_R2_TOKEN` are no longer used, so a bucket that had its own profile must be in the R2 token's bucket list.

## Configuration reference

Everything is in `wrangler.jsonc`. After a change run `npm run deploy` (or, after a Deploy to Cloudflare install, commit the change to the repository the button created and push). The shipped file holds only what the Worker needs to start; optional keys and vars are added as described in [advanced.md](./advanced.md). For local development the vars can be overridden in `.dev.vars` (template in [development.md](./development.md#local-variables-and-secrets)); never commit that file.

### Wrangler keys

| Key                  | Value                                                                 | Purpose                                                                                                                                                                                                                      |
| -------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`               | `r-trax`                                                              | Worker name. If changed, set `vars.WORKER_NAME` to the same value.                                                                                                                                                           |
| `main`               | `worker/index.ts`                                                     | Entry point. Do not change.                                                                                                                                                                                                  |
| `compatibility_date` | date                                                                  | Workers runtime version.                                                                                                                                                                                                     |
| `workers_dev`        | `true`                                                                | Gives the Worker `https://<name>.<account subdomain>.workers.dev`, the admin hostname after a fresh install. No `routes`: public hostnames get their Workers Routes from r-trax through the API, or you create them by hand. |
| `preview_urls`       | `false`                                                               | No preview addresses.                                                                                                                                                                                                        |
| `assets`             | `{ "binding": "ASSETS", "run_worker_first": ["/*"] }`                 | Admin UI files. The Worker sees every request and dispatches by hostname. Do not add `not_found_handling`.                                                                                                                   |
| `observability`      | `{ "enabled": true }`                                                 | Worker logs. One JSON object per line; no secret, upload URL or token is logged.                                                                                                                                             |
| `d1_databases`       | binding `DB`, `database_name` `r-trax`, `migrations_dir` `migrations` | The only database. No `database_id`: the first deploy creates the database (or finds the existing one by name) and fills it in.                                                                                              |
| `r2_buckets`         | not shipped; for example binding `R2`, `bucket_name` `r-trax-files`   | Optional. Each bucket r-trax may use; created on deploy if it does not exist. Binding name is what tracks and `BUCKETS` use. See [advanced.md](./advanced.md#r2-buckets).                                                    |

### Vars

`ACCESS_TEAM_DOMAIN` is in the shipped `wrangler.jsonc`; `ACCESS_AUD` is added as a dashboard variable after the first deploy (`keep_vars: true` keeps it). The others are not in the file; add them to `vars` when you need them. Defaults are in `worker/env.ts`.

| Var                  | Default  | Purpose and what happens without it                                                                                                                                                                                                                                                                   |
| -------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ACCESS_TEAM_DOMAIN` | empty    | `https://<team>.cloudflareaccess.com`: token issuer and key source. `https://` is added if missing; a trailing slash is removed. Empty: the admin page and API answer `503 setup_incomplete`.                                                                                                         |
| `ACCESS_AUD`         | empty    | AUD tag of the Access application. Empty: `503 setup_incomplete`.                                                                                                                                                                                                                                     |
| `ADMIN_HOSTNAME`     | empty    | Empty: the Worker's own `*.workers.dev` address serves the UI and API. Set, for example `r-trax-admin.example.org`: only that hostname does. Every other hostname goes to public delivery. See [advanced.md](./advanced.md#custom-admin-hostname).                                                    |
| `CF_ACCOUNT_ID`      | empty    | Account of the zones and buckets; used to build the R2 S3 endpoint for uploads and to tell your zones from other accounts'. Needed for uploads and for learning bucket names from the API. Not a secret.                                                                                              |
| `WORKER_NAME`        | `r-trax` | Must equal `name`. Lets r-trax recognise its own routes and read its own R2 bindings from the API; the Worker cannot learn its name at runtime.                                                                                                                                                       |
| `BUCKETS`            | `{}`     | Map from binding name to bucket description, below. Empty: a bound bucket is usable only if r-trax can learn its name from the API ([Workers Scripts Read](#permissions-by-feature)); Snippet mode still needs an entry for `publicOrigin`. Invalid JSON or entries: `503 setup_incomplete` naming `BUCKETS`. |

Upload sizes, URL lifetime, work budgets and the Worker-mode route cache also have defaults in `worker/env.ts`. The defaults and ranges are in [limits.md](./limits.md#r-trax-settings); to change one, add the var to `vars`.

### `BUCKETS` entries

```jsonc
"BUCKETS": {
  "R2": {
    "bucket": "r-trax-files",                       // optional with Workers Scripts Read: physical bucket name
    "jurisdiction": "eu",                           // optional: eu | fedramp | us
    "accountId": "00000000000000000000000000000000", // optional: account used for the S3 endpoint
    "publicOrigin": "https://files-origin.example.org" // optional: only for Snippet mode
  }
}
```

| Field          | Rules                                                                                                                                                                                                                                                            |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| key (`R2`)     | Must equal the `binding` of an `r2_buckets` entry.                                                                                                                                                                                                               |
| `bucket`       | The bucket's name. Optional: without it r-trax learns the name and jurisdiction from the Cloudflare API ([Workers Scripts Read](#permissions-by-feature)). Values in the entry win over the API's. If you rename the bucket at install time, change it here too. |
| `jurisdiction` | Must match the `jurisdiction` of the `r2_buckets` entry.                                                                                                                                                                                                         |
| `accountId`    | Account used for the S3 endpoint and the bucket identity. Defaults to `CF_ACCOUNT_ID`; normally leave it out.                                                                                                                                                    |
| `publicOrigin` | HTTPS origin without a path; a trailing slash is removed. Makes every object in the bucket publicly readable; see [install.md](./install.md#adding-a-paid-zone-with-snippets). A track cannot use the origin's hostname.                                         |

### Secrets

| Secret         | Required    | Purpose                                                      | Without it                                                                                                                                                                                            |
| -------------- | ----------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CF_API_TOKEN` | no          | Cloudflare API token ([above](#permissions-by-feature)).     | Zones, hostname checks and route or snippet changes fail with `setup_incomplete`; bound buckets without a `bucket` in `BUCKETS` stay `unmapped`. Setup shows how to add it. Live tracks keep serving. |
| `CF_R2_TOKEN`  | for uploads | Token value of the R2 token ([the R2 token](#the-r2-token)). | Uploads fail with `signer_not_configured`. Setup shows how to create and store it. Live tracks keep serving.                                                                                          |

## See also

- [install.md](./install.md): the install order and the Snippets extension.
- [advanced.md](./advanced.md): adding buckets, signing, the token, the admin hostname and tuning.
- [access.md](./access.md): `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`.
- [r2-cors.md](./r2-cors.md): CORS for browser uploads.
- [limits.md](./limits.md): the numbers behind the defaults.
- [api.md](./api.md): error codes.
- [verification.md](./verification.md): what has not been verified.
