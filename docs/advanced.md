# Advanced setup

The Deploy to Cloudflare button sets up only what the Worker needs to start and show its admin UI: the Worker, the D1 database and the two Access values. Everything on this page is optional and is added later, in the repository the button created (or your own clone): edit `wrangler.jsonc`, store secrets with `npx wrangler secret put`, then commit and push or run `npm run deploy`.

Example names: `r-trax.<subdomain>.workers.dev` is the Worker's workers.dev address, `cdn.example.org` a public hostname, `r-trax-files` a bucket.

| You want to                         | Section                                                      |
| ----------------------------------- | ------------------------------------------------------------ |
| Store and publish files             | [R2 buckets](#r2-buckets), [Upload signing](#upload-signing) |
| Upload from the browser             | [CORS](#cors)                                                |
| Create tracks with automatic routes | [Cloudflare API token](#cloudflare-api-token)                |
| Serve the admin on your own domain  | [Custom admin hostname](#custom-admin-hostname)              |
| Rename the Worker                   | [Worker name](#worker-name)                                  |
| Change upload sizes or budgets      | [Tuning](#tuning)                                            |

## R2 buckets

A fresh install has no bucket. The Worker runs, Setup shows "No R2 bucket is bound", the track form explains why it cannot save, and public hostnames answer `404`. To add a bucket:

1. Create it: `npx wrangler r2 bucket create r-trax-files` (or dashboard, R2). `wrangler deploy` also creates a bucket named in `r2_buckets` if it does not exist.
2. Bind it and describe it in `wrangler.jsonc`. The key under `BUCKETS` must equal the `binding`; that binding name is what tracks refer to. With Workers Scripts Read on the [API token](#cloudflare-api-token), `"bucket"` can be left out (r-trax learns it), and a binding added in the dashboard needs a `BUCKETS` entry only for `publicOrigin` or its own `signer`.

   ```jsonc
   "r2_buckets": [{ "binding": "R2", "bucket_name": "r-trax-files" }],
   "vars": {
     "ACCESS_TEAM_DOMAIN": "https://<team>.cloudflareaccess.com",
     "ACCESS_AUD": "<aud tag>",
     "CF_ACCOUNT_ID": "00000000000000000000000000000000",
     "BUCKETS": { "R2": { "bucket": "r-trax-files" } }
   }
   ```

3. Deploy. In Setup press **Refresh**: the bucket shows `ok`.

`CF_ACCOUNT_ID` is your account id (32 hex characters, in the dashboard URL `dash.cloudflare.com/<account id>`). It builds the R2 S3 endpoint for presigned uploads and is part of each bucket's identity. Set it before the first track; changing it later makes existing tracks answer `bucket_mismatch`. It is not a secret, but do not commit your real value to a public repository.

Every field of a `BUCKETS` entry (`jurisdiction`, `accountId`, `signer`, `publicOrigin`) and the bucket statuses are described in [cloudflare-token.md](./cloudflare-token.md#buckets-entries) and [install.md](./install.md#what-r-trax-can-see).

### More buckets

1. Create the bucket: `npx wrangler r2 bucket create r-trax-extra`.
2. Add an `r2_buckets` entry `{ "binding": "R2_EXTRA", "bucket_name": "r-trax-extra" }` and a `BUCKETS` entry under the same key: `"R2_EXTRA": { "bucket": "r-trax-extra" }`. A jurisdictional bucket gets `"jurisdiction": "eu"` in both places. With Workers Scripts Read on the token, no `BUCKETS` entry is needed.
3. Signing, either way:
   - Add the new bucket to the R2 token in the dashboard (no `signer` needed; it uses `DEFAULT`).
   - Or create a second R2 API token, name a profile (`"signer": "EXTRA"`) and store `R2_SIGNER_EXTRA_ACCESS_KEY_ID` and `R2_SIGNER_EXTRA_SECRET_ACCESS_KEY`.
4. Apply the CORS rule to the new bucket ([CORS](#cors)).
5. Deploy and press Refresh in Setup. Tracks on other buckets are not touched.

Rules:

- One physical bucket may be bound under two names. Storage conflicts are detected by the physical bucket (account, jurisdiction, bucket name), and Setup shows the second binding with `alias_of:<first>`.
- The same prefix in two different buckets is fine. A prefix inside another track's prefix in the same bucket is rejected (`storage_conflict`).
- If you later point a binding at a different bucket, tracks created on it answer `409 bucket_mismatch` until you put it back. Create a new binding instead.
- Storage of a track (binding, prefix, pointer file) cannot change once it has a version.

## Upload signing

Uploads go straight from the browser or CI to R2 with presigned URLs. Signing needs a second token, an R2 API token:

1. Setup, **Create the R2 token**: **Object Read & Write**, **Apply to specific buckets only**, tick your buckets. Keep the Access Key ID and the Secret Access Key. Detail: [cloudflare-token.md](./cloudflare-token.md#the-r2-token).
2. Store them as the `DEFAULT` profile, which every bucket without its own `signer` uses:

   ```sh
   npx wrangler secret put R2_SIGNER_DEFAULT_ACCESS_KEY_ID
   npx wrangler secret put R2_SIGNER_DEFAULT_SECRET_ACCESS_KEY
   ```

3. Set `CF_ACCOUNT_ID` ([R2 buckets](#r2-buckets)).

Without them the Worker still runs: Setup shows signing `no_profile` and upload URL requests answer `signer_not_configured`. Adding or removing a bucket in the R2 token later needs no redeploy; the Upload key column in Setup shows the result after Refresh.

## CORS

Browser uploads need a CORS rule on each bucket that allows the admin origin. Put `https://r-trax.<subdomain>.workers.dev` (or your [custom admin hostname](#custom-admin-hostname)) into `examples/r2-cors.json`, then:

```sh
npx wrangler r2 bucket cors set r-trax-files --file examples/r2-cors.json
```

Uploads from CI or `curl` do not need it. Detail: [r2-cors.md](./r2-cors.md).

## Cloudflare API token

The secret `CF_API_TOKEN` lets r-trax list your zones, check hostnames and create the Workers Routes or Snippets of each track. Without it Setup shows how to add it, and those calls answer `setup_incomplete`; live tracks keep serving.

```sh
npx wrangler secret put CF_API_TOKEN
```

Permissions, the pre-filled creation link and what each feature needs: [cloudflare-token.md](./cloudflare-token.md#create-the-token). Snippet mode on a paid zone: [install.md](./install.md#adding-a-paid-zone-with-snippets).

## Custom admin hostname

By default the admin UI and API answer on the Worker's own `*.workers.dev` address, and every other hostname goes to public delivery. To serve the admin on a hostname of your own instead, for example `r-trax-admin.example.org`:

1. Attach the hostname to the Worker (dashboard, the Worker, Settings, Domains & Routes, Custom Domain).
2. Protect it with an Access application ([access.md](./access.md#create-the-access-application)); use that application's AUD tag as `ACCESS_AUD`.
3. Add `"ADMIN_HOSTNAME": "r-trax-admin.example.org"` to `vars` and deploy.

When `ADMIN_HOSTNAME` is set, only that hostname serves the admin; the workers.dev address then goes to public delivery like any other hostname. In both cases every admin request needs a verified Access token, and with `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` empty the admin answers `503` with a setup message. Put the new origin into the bucket CORS rule.

## Worker name

r-trax recognises its own Workers Routes by the Worker name, which it cannot learn at runtime. The default is `r-trax`. If you deploy under another `name`, add `"WORKER_NAME": "<the same name>"` to `vars`.

## Tuning

These vars have defaults in `worker/env.ts`. To change one, add it to `vars` and deploy.

| Variable                  | Default             | Meaning                                                              |
| ------------------------- | ------------------- | -------------------------------------------------------------------- |
| `ADMIN_HOSTNAME`          | empty               | Admin hostname; empty means the Worker's `*.workers.dev` address     |
| `CF_ACCOUNT_ID`           | empty               | Account for the R2 S3 endpoint and bucket identities                 |
| `WORKER_NAME`             | `r-trax`            | Must equal the deployed Worker name                                  |
| `BUCKETS`                 | `{}`                | Binding name to bucket description                                   |
| `UPLOAD_SINGLE_MAX_BYTES` | 536870912 (512 MiB) | Largest file sent with one presigned PUT; larger files use multipart |
| `UPLOAD_PART_BYTES`       | 67108864 (64 MiB)   | Multipart part size                                                  |
| `UPLOAD_URL_TTL_SECONDS`  | 900                 | Lifetime of presigned upload URLs                                    |
| `UPLOAD_URLS_PER_REQUEST` | 25                  | Files or parts per URL request                                       |
| `STEP_BUDGET`             | 28                  | Work units per request before an operation is resumed                |
| `VERIFY_PAGES_PER_STEP`   | 1                   | R2 list pages read per finalize or import step                       |
| `ROUTE_CACHE_SECONDS`     | 60                  | Worker-mode route table cache per isolate, 0 to 300                  |

Ranges and the reasoning behind each number: [limits.md](./limits.md#r-trax-settings). Every key and var: [cloudflare-token.md](./cloudflare-token.md#configuration-reference).

## See also

- [install.md](./install.md): install, sign in, first track.
- [access.md](./access.md): the Access application and users.
- [cloudflare-token.md](./cloudflare-token.md): API token, R2 credentials, configuration reference.
- [development.md](./development.md): local run and the `.dev.vars` template.
