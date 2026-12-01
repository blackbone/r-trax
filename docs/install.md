# Install

This page installs r-trax on your own Cloudflare account on the Workers Free plan, step by step, and then shows how to add a second R2 bucket and a paid zone with Snippets. Access, the API token, the R2 signing credentials and the CORS rule have their own pages and are linked from the step that needs them. All names below are examples: `r-trax.example.org` is the admin hostname, `cdn.example.org` a public hostname, `example-web` a bucket. Replace them with your own.

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: _follow this page on a fresh account and note every step that differs; the full install has never been executed on a real account._ What was and was not checked is listed in [verification.md](./verification.md).

## Requirements

| Need                                                                  | Why                                                                                                                                                             |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloudflare account                                                    | Hosts the Worker, D1 and R2.                                                                                                                                    |
| One zone (domain) on Cloudflare, status `active`, in the same account | Carries the admin hostname and the public hostnames. A zone in another account cannot get Worker routes (Setup shows `other_account`).                          |
| R2 enabled on the account                                             | Storage for files and pointer objects.                                                                                                                          |
| A Zero Trust organisation                                             | Cloudflare Access is the only way to sign in. The Free Zero Trust plan exists and asks for payment details when you create the organisation (as of 2026-12-02). |
| Node.js 22.12 or later, `git`                                         | Build and deploy with Wrangler 4 (pinned in `package.json`).                                                                                                    |
| Zone on a paid plan                                                   | Only for Snippet mode. Worker mode works on Free.                                                                                                               |

Run all commands from the project folder. Commands that change your account (`wrangler d1 create`, `secret put`, `deploy`) use the account you log in to with `npx wrangler login`.

## What r-trax can see

- **Buckets.** A bucket exists for r-trax only if it is bound in `r2_buckets` (binding name, for example `R2_WEB`) and described under the same key in the `BUCKETS` variable. The binding name is what tracks refer to.
- **Bucket status** (Setup, Buckets table):

| Status     | Meaning                                            |
| ---------- | -------------------------------------------------- |
| `ok`       | Bound and mapped.                                  |
| `unmapped` | Bound in `r2_buckets` but missing from `BUCKETS`.  |
| `unbound`  | Listed in `BUCKETS` but not bound in `r2_buckets`. |

- **Signer status:** `configured`, `no_profile` (no `signer` in the `BUCKETS` entry) or `secret_missing` (the two `R2_SIGNER_*` secrets are not set). Uploads need `configured`. See [cloudflare-token.md](./cloudflare-token.md#r2-signing-credentials).
- **Zones and hostnames.** With the API token r-trax lists the zones the token can read and, per zone, the proxied A, AAAA and CNAME records (one page of up to 500 records), whether Worker mode and Snippet mode are available, and a check of a single hostname. It never creates or changes DNS records. Results are cached in D1 for 5 minutes; Setup, Refresh bypasses the cache.

## Clean install on Workers Free

Order matters: `wrangler.jsonc` declares three required secrets, and Wrangler 4.170.0 refuses to deploy a Worker that does not exist yet while required secrets are missing (read from the installed Wrangler source). So the secrets are stored before the first deploy.

### 1. Get the code

```sh
git clone <repository-url> r-trax
cd r-trax
npm ci
npx wrangler login
```

### 2. Create the database

```sh
npx wrangler d1 create r-trax
```

Copy the printed `database_id` into `d1_databases[0].database_id` in `wrangler.jsonc`. Keep `database_name` as `r-trax`: the npm scripts `db:migrate:local`, `db:migrate:remote` and `db:seed:local` use that name.

### 3. Create a bucket

```sh
npx wrangler r2 bucket create example-web
```

For a bucket in a jurisdiction add `-J eu` (or `fedramp`, `us`). Jurisdictional buckets are also named in `r2_buckets` and `BUCKETS` (see the table in [cloudflare-token.md](./cloudflare-token.md#vars)).

### 4. Create the Access application

Follow [access.md](./access.md#create-the-access-application): one self-hosted application on `r-trax.example.org` with an Allow policy for your own email only. Note the application's AUD tag and your team domain (`https://<team>.cloudflareaccess.com`). Do this before the first visit: the first person who passes Access becomes the administrator ([access.md](./access.md#first-administrator)).

### 5. Create the Cloudflare API token

Follow [cloudflare-token.md](./cloudflare-token.md#create-the-token). For Worker mode the token needs Zone Read, DNS Read and Workers Routes Edit on your zone. Keep the token value for step 7.

### 6. Create the R2 signing credentials

Follow [cloudflare-token.md](./cloudflare-token.md#r2-signing-credentials): an R2 API token with Object Read & Write limited to the bucket. Keep the Access Key ID and Secret Access Key for step 7.

### 7. Edit `wrangler.jsonc`

Edit these keys. Every key is described in [cloudflare-token.md](./cloudflare-token.md#configuration-reference).

| Key                           | Set to                                                                                                                                                          |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `routes[0].pattern`           | `r-trax.example.org` (keep `"custom_domain": true`)                                                                                                             |
| `vars.ADMIN_HOSTNAME`         | `r-trax.example.org`                                                                                                                                            |
| `vars.ACCESS_TEAM_DOMAIN`     | `https://<team>.cloudflareaccess.com`                                                                                                                           |
| `vars.ACCESS_AUD`             | the application's AUD tag                                                                                                                                       |
| `vars.CF_ACCOUNT_ID`          | your account id                                                                                                                                                 |
| `vars.WORKER_NAME`            | the same value as `name` (`r-trax`)                                                                                                                             |
| `d1_databases[0].database_id` | from step 2                                                                                                                                                     |
| `r2_buckets`                  | one entry: `{ "binding": "R2_WEB", "bucket_name": "example-web" }`; delete the `R2_CONFIG` entry                                                                |
| `vars.BUCKETS`                | one entry: `"R2_WEB": { "bucket": "example-web", "signer": "DEFAULT" }`; delete the `R2_CONFIG` entry and leave out `publicOrigin` (only Snippet mode needs it) |

Leave `workers_dev` and `preview_urls` at `false`, `assets.run_worker_first` at `["/*"]` and `assets` without `not_found_handling`. The Worker must see every request because it dispatches by hostname.

The example file contains only placeholder ids (`0000...`). Do not commit your real ids if the repository is public; none of them is a secret, but they identify your account.

### 8. Store the secrets

```sh
npx wrangler secret put CF_API_TOKEN
npx wrangler secret put R2_SIGNER_DEFAULT_ACCESS_KEY_ID
npx wrangler secret put R2_SIGNER_DEFAULT_SECRET_ACCESS_KEY
```

Paste each value at the prompt. Because the Worker does not exist yet, Wrangler asks whether to create it; answer yes. It uploads a placeholder Worker (`export default { fetch() {} }`) so the secrets have somewhere to live; the deploy in step 10 replaces it.

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: _after step 8, `npx wrangler deploy` must not report "required secrets have not been set"._ If it does, remove the `secrets` block from `wrangler.jsonc` for the first deploy, put the block back afterwards, and deploy again.

The secrets live only in Cloudflare. r-trax never asks for them in the UI or API and never writes them to D1.

### 9. Create the tables

```sh
npm run db:migrate:remote
```

This applies `migrations/0001_init.sql` to the remote database.

### 10. Deploy

```sh
npm run deploy
```

The script builds the UI and runs `wrangler deploy`. Wrangler attaches `r-trax.example.org` as a Custom Domain: the hostname must not already have a CNAME record, and the zone must be in your account.

### 11. Sign in

Open `https://r-trax.example.org`. Cloudflare Access asks you to log in. The first person who passes Access while the users table is empty becomes an administrator. Open **Setup**: it shows the token status, the zones, the buckets and the upload limits. Press **Refresh** after every change.

Expected result: the zone is listed, the bucket shows `ok`, signing `configured`, and Worker mode `available` for the zone.

### 12. Allow browser uploads

Browser uploads send files straight to R2 and need a CORS rule on the bucket. See [r2-cors.md](./r2-cors.md). Uploads from CI or `curl` do not need it.

```sh
npx wrangler r2 bucket cors set example-web --file examples/r2-cors.json
```

Put the admin origin (`https://r-trax.example.org`) into the file first.

### 13. Prepare the public hostname

A Worker route fires only for a hostname that has a proxied (orange cloud) DNS record in the zone. r-trax never creates DNS records. If `cdn.example.org` has no origin behind it, add a proxied placeholder record for it yourself, and check it with the hostname check in the track form (**Check**).

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: _which placeholder record Cloudflare recommends for a hostname without an origin (commonly an `AAAA` record for `100::` or an `A` record for `192.0.2.1`, set to proxied). That value is from memory, not from the facts r-trax was written against._ Then open the hostname once the track is live.

Do not use the admin hostname or the public origin of a bucket as a track hostname: r-trax rejects both (`reserved`). A wildcard proxied record is accepted and shown as `wildcard`.

### 14. Create the first track and publish

New track with:

| Field           | Value                         |
| --------------- | ----------------------------- |
| Bucket          | `R2_WEB`                      |
| Prefix          | `site/prod/`                  |
| Pointer file    | `release`                     |
| Zone / hostname | your zone / `cdn.example.org` |
| Mount           | `/site/`                      |
| Mode            | Worker                        |
| Index file      | `index.html`                  |

Press **Check**, then **Create track**. In Worker mode the route table is kept per Worker instance for `ROUTE_CACHE_SECONDS` (60 by default), so a new track can take up to about a minute to answer.

Publish `examples/sample/v1` and activate it as described in [publishing.md](./publishing.md), then open `https://cdn.example.org/site/`.

Known gap in Worker mode: a path on a track hostname that matches no track returns 404 instead of being passed through to the origin. Keep the hostname for r-trax content, or limit the mount, until this changes. See [delivery.md](./delivery.md).

## Adding a second bucket

1. Create the bucket: `npx wrangler r2 bucket create example-config`.
2. In `wrangler.jsonc` add an `r2_buckets` entry `{ "binding": "R2_CONFIG", "bucket_name": "example-config" }` and a `BUCKETS` entry under the same key: `"R2_CONFIG": { "bucket": "example-config", "signer": "DEFAULT" }`. A jurisdictional bucket gets `"jurisdiction": "eu"` in both places.
3. Signing, either way:
   - Widen the existing R2 API token to the new bucket and keep `"signer": "DEFAULT"`.
   - Or create a second R2 API token, name a profile (`"signer": "CONFIG"`) and store `R2_SIGNER_CONFIG_ACCESS_KEY_ID` and `R2_SIGNER_CONFIG_SECRET_ACCESS_KEY` with `wrangler secret put`.
4. Apply the CORS rule to the new bucket ([r2-cors.md](./r2-cors.md)).
5. `npm run deploy`. In Setup press Refresh: the new binding appears. Tracks on the first bucket are not touched.

Rules:

- One physical bucket may be bound under two names. Storage conflicts are detected by the physical bucket (account, jurisdiction, bucket name), and Setup shows the second binding with `alias_of:<first>`.
- The same prefix in two different buckets is fine. A prefix inside another track's prefix in the same bucket is rejected (`storage_conflict`).
- If you later point a binding at a different bucket, tracks created on it answer `409 bucket_mismatch` until you put it back. Create a new binding instead.
- Storage of a track (binding, prefix, pointer file) cannot change once it has a version.

## Adding a paid zone with Snippets

Snippet mode runs a small generated Cloudflare Snippet on the zone instead of the Worker. It needs a zone on a plan with Snippets (Pro: 25 snippets and 2 subrequests per invocation; limits and sources in [limits.md](./limits.md)).

1. The public hostname has a proxied DNS record in that zone.
2. Add **Zone > Snippets > Edit** (API name `Snippets Write`) for that zone to the API token by hand: the creation link cannot pre-select it. Setup, Refresh shows Snippet mode for the zone. See [cloudflare-token.md](./cloudflare-token.md#permissions-by-feature).
3. Give the bucket a public HTTPS origin: dashboard, R2, the bucket, Settings, Custom Domains, for example `web-origin.example.org`. The zone must be in the same account as the bucket. Do not use `r2.dev`: it is rate limited and meant for development.
4. Set `BUCKETS.<binding>.publicOrigin` to `https://web-origin.example.org` (scheme and host only, no path) and run `npm run deploy`.
5. Create the track with mode Snippet, press **Check**, then **Create track**. r-trax installs one snippet named `rtrax_<hostname>_<mount>_<short id>` and one rule; existing rules keep their order. When r-trax applies the track it sends a HEAD request for the pointer file to the public origin and compares the ETag with the object in the bucket. A mismatch, a redirect or no answer fails with `origin_mismatch`. If the pointer does not exist yet and the origin answers 404, the origin counts as unverified and the track is still applied.

Consequences you must accept:

- Everything under a bucket that has a public origin is readable by anyone who knows the key, including versions that are not finalized and the files of other tracks in the same bucket. Keep tracks that must stay private in a bucket without `publicOrigin`.
- HTML and JSON on an R2 custom domain are not edge-cached unless a Cache Rule says so. The track's `pointerTtlSeconds` (default 60) controls how long the snippet may reuse the pointer. If Cloudflare ignores the snippet's cache settings, a pointer file with an extension can be edge-cached for about two hours; use a pointer file name without an extension or add a Cache Rule. Check validation warns about this.
- r-trax never serves a track on the origin hostname itself.

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: _create a Snippet-mode track on a paid zone, activate version 1, then version 2, and read the alias URL repeatedly; the new version must appear within `pointerTtlSeconds`._ The Snippets API calls, the rule order and the edge caching of the pointer have never run against live Cloudflare.

## Security checklist

- Access protects the admin hostname only. No Worker-level "All traffic" Access, no Bypass policy, no application on a wildcard that also covers public hostnames ([access.md](./access.md#create-the-access-application)).
- `workers_dev` and `preview_urls` stay `false`. A publicly reachable workers.dev address would carry the same Worker, although the admin API still demands a valid Access token.
- The three secrets exist only as Worker secrets. The API token is limited to your zones; the R2 token is limited to your buckets and has no admin permissions.
- Public delivery makes the files of a track readable by anyone who knows the URL. Do not publish secrets.
- Only the Access policy decides who may reach the admin page; r-trax user records decide what they may do there.

## See also

- [access.md](./access.md): Access application, first administrator, users, service tokens.
- [cloudflare-token.md](./cloudflare-token.md): API token, R2 credentials, every secret and variable.
- [r2-cors.md](./r2-cors.md): CORS rule for browser uploads.
- [delivery.md](./delivery.md): Worker and Snippet modes in detail.
- [publishing.md](./publishing.md): publish, activate, roll back.
- [limits.md](./limits.md): numbers and Cloudflare limits.
- [verification.md](./verification.md): what has and has not been verified.
