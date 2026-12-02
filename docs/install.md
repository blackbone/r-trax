# Install

This page installs r-trax on your own Cloudflare account on the Workers Free plan, either with the Deploy to Cloudflare button or by hand, and then shows how to add a paid zone with Snippets. The install needs only the Worker, D1 and the two Access values; R2 buckets, upload signing, CORS, the API token and every other setting are optional and described in [advanced.md](./advanced.md). Example names: the admin hostname is `r-trax.<subdomain>.workers.dev` (your Worker's workers.dev address), `cdn.example.org` a public hostname, `r-trax-files` the bucket.

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: _follow this page on a fresh account and note every step that differs; the full install has never been executed on a real account._ What was and was not checked is listed in [verification.md](./verification.md).

## Requirements

| Need                                                                  | Why                                                                                                                                                                                  |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Cloudflare account                                                    | Hosts the Worker, D1 and R2.                                                                                                                                                         |
| One zone (domain) on Cloudflare, status `active`, in the same account | Carries the public hostnames of your tracks (not needed for the admin, which runs on workers.dev). A zone in another account cannot get Worker routes (Setup shows `other_account`). |
| R2 enabled on the account                                             | Storage for files and pointer objects. Not needed to install.                                                                                                                        |
| A Zero Trust organisation                                             | Cloudflare Access is the only way to sign in. The Free Zero Trust plan exists and asks for payment details when you create the organisation (as of 2026-12-02).                      |
| Node.js 22.12 or later, `git`                                         | Build and deploy with Wrangler 4 (pinned in `package.json`).                                                                                                                         |
| Zone on a paid plan                                                   | Only for Snippet mode. Worker mode works on Free.                                                                                                                                    |

## What r-trax can see

- **Buckets.** A bucket exists for r-trax if it is bound to the Worker (dashboard or `r2_buckets`) and r-trax knows its name: either from a `BUCKETS` entry under the same key, or from the Cloudflare API when the token has Workers Scripts Read ([cloudflare-token.md](./cloudflare-token.md#permissions-by-feature)). Snippet mode still needs a `BUCKETS` entry for `publicOrigin`; uploads need none. The binding name is what tracks refer to. The shipped configuration has none; see [advanced.md](./advanced.md#r2-buckets).
- **Bucket status** (Setup, Buckets table):

| Status     | Meaning                                                                                                                                 |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `ok`       | Bound and mapped.                                                                                                                       |
| `unmapped` | Bound, but r-trax could not learn the bucket name: no `bucket` in `BUCKETS` and the API did not give it. Setup says why and what to do. |
| `unbound`  | Listed in `BUCKETS` but not bound in `r2_buckets`.                                                                                      |

- **Upload signing:** `configured`, `missing` (`CF_R2_TOKEN` is not set) or `rejected` (Cloudflare does not accept it or did not answer). Uploads need `configured`.
- **Upload key:** `reachable`, `not in the R2 token` or `unknown`, for `ok` buckets with signer `configured`: whether the R2 token's bucket list includes the bucket. See [cloudflare-token.md](./cloudflare-token.md#the-r2-token).
- **Zones and hostnames.** With the API token r-trax lists the zones the token can read and, per zone, the proxied A, AAAA and CNAME records (one page of up to 500 records), whether Worker mode and Snippet mode are available, and a check of a single hostname. It never creates or changes DNS records. Results are cached in D1 for 5 minutes; Setup, Refresh bypasses the cache.

## Install with the Deploy to Cloudflare button

1. Press **Deploy to Cloudflare** in the [README](../README.md). Cloudflare copies the repository to your GitHub or GitLab account, creates the D1 database `r-trax`, builds the project and runs `npm run deploy`, which applies the D1 migrations and deploys the Worker.
2. On the setup screen enter `ACCESS_TEAM_DOMAIN`. No secret and no bucket is asked for. If you change the Worker name, add `WORKER_NAME` later ([advanced.md](./advanced.md#worker-name)).
3. Turn on Access for the Worker's workers.dev address and add `ACCESS_AUD` as a dashboard variable ([access.md](./access.md#create-the-access-application)). `wrangler.jsonc` has `keep_vars: true`, so later deploys from the repository keep it. Until it is set the admin answers `503` with a setup message.
4. Continue with [Sign in](#sign-in).

## Install by hand

Run all commands from the project folder. Commands that change your account use the account you log in to with `npx wrangler login`.

1. Get the code:

   ```sh
   git clone <repository-url> r-trax
   cd r-trax
   npm ci
   npx wrangler login
   ```

2. Create the database. Answer no if Wrangler offers to add it to `wrangler.jsonc`: the binding `DB` is already there and finds the database by its name.

   ```sh
   npx wrangler d1 create r-trax
   ```

3. Create the Access application for `r-trax.<subdomain>.workers.dev` ([access.md](./access.md#create-the-access-application)). Note the AUD tag and your team domain.
4. Set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in `vars` in `wrangler.jsonc`. Do not commit your real values if the repository is public; neither is a secret, but they identify your account.
5. Deploy. The script builds the UI, applies `migrations/` to the remote database and runs `wrangler deploy`.

   ```sh
   npm run deploy
   ```

Secrets, when you add them ([advanced.md](./advanced.md)), live only in Cloudflare. r-trax never asks for them in the UI or API and never writes them to D1.

## Sign in

Open `https://r-trax.<subdomain>.workers.dev`. Cloudflare Access asks you to log in. The first person who passes Access while the users table is empty becomes an administrator. Open **Setup**: it shows the token status, the zones, the buckets and the upload limits. Press **Refresh** after every change.

Expected result on a fresh install: no token and no bucket yet. Setup shows a line for each token (not set) and says how to add each; until both tokens are set and accepted, an administrator sees Setup instead of Tracks and other users see "r-trax is not set up yet. Ask an administrator." Continue with [advanced.md](./advanced.md). Once a bucket, `CF_R2_TOKEN` and `CF_API_TOKEN` are set, the bucket shows `ok`, signing `configured` and the zone is listed.

## Allow browser uploads

Browser uploads send files straight to R2 and need a CORS rule on the bucket ([advanced.md](./advanced.md#cors), [r2-cors.md](./r2-cors.md)). Uploads from CI or `curl` do not need it.

```sh
npx wrangler r2 bucket cors set r-trax-files --file examples/r2-cors.json
```

Put the admin origin (`https://r-trax.<subdomain>.workers.dev`) into the file first.

## Prepare the public hostname

A Worker route fires only for a hostname that has a proxied (orange cloud) DNS record in the zone. r-trax never creates DNS records. If `cdn.example.org` has no origin behind it, add a proxied placeholder record for it yourself, and check it with the hostname check in the track form (**Check**).

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: _which placeholder record Cloudflare recommends for a hostname without an origin (commonly an `AAAA` record for `100::` or an `A` record for `192.0.2.1`, set to proxied). That value is from memory, not from the facts r-trax was written against._ Then open the hostname once the track is live.

Do not use the admin hostname or the public origin of a bucket as a track hostname: r-trax rejects both (`reserved`). A wildcard proxied record is accepted and shown as `wildcard`.

## Create the first track and publish

New track with:

| Field           | Value                         |
| --------------- | ----------------------------- |
| Bucket          | `R2`                          |
| Prefix          | `site/prod/`                  |
| Pointer file    | `release`                     |
| Zone / hostname | your zone / `cdn.example.org` |
| Mount           | `/site/`                      |
| Mode            | Worker                        |
| Index file      | `index.html`                  |

Press **Check**, then **Create track**. In Worker mode the route table is kept per Worker instance for up to 60 seconds, so a new track can take up to about a minute to answer.

Publish `examples/sample/v1` and activate it as described in [publishing.md](./publishing.md), then open `https://cdn.example.org/site/`.

Known gap in Worker mode: a path on a track hostname that matches no track returns 404 instead of being passed through to the origin. Keep the hostname for r-trax content, or limit the mount, until this changes. See [delivery.md](./delivery.md).

## Adding a second bucket

Moved to [advanced.md](./advanced.md#more-buckets).

## Adding a paid zone with Snippets

Snippet mode runs a small generated Cloudflare Snippet on the zone instead of the Worker. It needs a zone on a plan with Snippets (Pro: 25 snippets and 2 subrequests per invocation; limits and sources in [limits.md](./limits.md)).

1. The public hostname has a proxied DNS record in that zone.
2. Add **Zone > Snippets > Edit** (API name `Snippets Write`) for that zone to the API token by hand: the creation link cannot pre-select it. Setup, Refresh shows Snippet mode for the zone. See [cloudflare-token.md](./cloudflare-token.md#permissions-by-feature).
3. Give the bucket a public HTTPS origin: dashboard, R2, the bucket, Settings, Custom Domains, for example `files-origin.example.org`. The zone must be in the same account as the bucket. Do not use `r2.dev`: it is rate limited and meant for development.
4. Set `BUCKETS.<binding>.publicOrigin` to `https://files-origin.example.org` (scheme and host only, no path) and run `npm run deploy`.
5. Create the track with mode Snippet, press **Check**, then **Create track**. r-trax installs one snippet named `rtrax_<hostname>_<mount>_<short id>` and one rule; existing rules keep their order. When r-trax applies the track it sends a HEAD request for the pointer file to the public origin and compares the ETag with the object in the bucket. A mismatch, a redirect or no answer fails with `origin_mismatch`. If the pointer does not exist yet and the origin answers 404, the origin counts as unverified and the track is still applied.

Consequences you must accept:

- Everything under a bucket that has a public origin is readable by anyone who knows the key, including versions that are not finalized and the files of other tracks in the same bucket. Keep tracks that must stay private in a bucket without `publicOrigin`.
- HTML and JSON on an R2 custom domain are not edge-cached unless a Cache Rule says so. The track's `pointerTtlSeconds` (default 60) controls how long the snippet may reuse the pointer. If Cloudflare ignores the snippet's cache settings, a pointer file with an extension can be edge-cached for about two hours; use a pointer file name without an extension or add a Cache Rule. Check validation warns about this.
- r-trax never serves a track on the origin hostname itself.

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: _create a Snippet-mode track on a paid zone, activate version 1, then version 2, and read the alias URL repeatedly; the new version must appear within `pointerTtlSeconds`._ The Snippets API calls, the rule order and the edge caching of the pointer have never run against live Cloudflare.

## Security checklist

- Access protects the admin hostname only. No Worker-level "All traffic" Access, no Bypass policy, no application on a wildcard that also covers public hostnames ([access.md](./access.md#create-the-access-application)).
- The admin UI and API answer only on the admin hostname (the Worker's `*.workers.dev` address, or `ADMIN_HOSTNAME` when set) and only with a verified Access token. While `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` is empty they refuse every request with a setup message; they never fall back to open access. `preview_urls` stays `false`.
- The secrets exist only as Worker secrets. The API token is limited to your zones; the R2 token is limited to your buckets and has no admin permissions.
- Public delivery makes the files of a track readable by anyone who knows the URL. Do not publish secrets.
- Only the Access policy decides who may reach the admin page; r-trax user records decide what they may do there.

## See also

- [access.md](./access.md): Access application, first administrator, users, service tokens.
- [advanced.md](./advanced.md): R2 buckets, upload signing, CORS, API token, admin hostname, tuning.
- [cloudflare-token.md](./cloudflare-token.md): API token, R2 credentials, every secret and variable.
- [r2-cors.md](./r2-cors.md): CORS rule for browser uploads.
- [delivery.md](./delivery.md): Worker and Snippet modes in detail.
- [publishing.md](./publishing.md): publish, activate, roll back.
- [limits.md](./limits.md): numbers and Cloudflare limits.
- [verification.md](./verification.md): what has and has not been verified.
