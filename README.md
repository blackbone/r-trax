# r-trax

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/blackbone/r-trax)

r-trax is a self-hosted Cloudflare service that publishes versioned static files under a stable URL. A new version is uploaded next to the old ones, and switching the served version, or rolling back, writes one small pointer object in R2. It runs entirely on your own Cloudflare account: one Worker (admin UI, HTTP API and public delivery) with D1 and R2, plus optional Cloudflare Snippets for delivery on paid zones.

It treats all static content the same way: websites, JSON configuration, bundles, documentation, arbitrary files. It never reads or rewrites file contents.

**Using r-trax from a service, a CI job or an agent?** Start at [docs/integration.md](docs/integration.md). It lists the values and the token you need and the requests for reading versions and for publishing them.

## How it works

- **Track.** One kind of content: a place in R2 (bucket binding, prefix, pointer file) tied to a public rule (hostname, mount path, optional suffix).
- **Version.** An immutable set of files under `<prefix><version id>/`. Earlier versions stay in the bucket.
- **Pointer.** The object `<prefix><pointer file>`. Its content is the id of the version being served. It is the source of truth.
- **Stable URL.** `https://cdn.example.org/config/shop.json` serves whatever version the pointer names now.
- **Pinned URL.** `https://cdn.example.org/config/~v/v7/shop.json` always serves version `v7`, so a version can be checked before it is live and still works after a rollback.

```text
site/prod/                      <- track "site": prefix in bucket r-trax-files
  release                       <- pointer, text: 122
  121/index.html                <- old version, kept
  122/index.html                <- live version

https://cdn.example.org/site/            -> site/prod/122/index.html   (stable)
https://cdn.example.org/site/~v/121/     -> site/prod/121/index.html   (pinned)
```

Publishing is: reserve a version, upload files straight to R2 with presigned URLs, finalize (existence and size check), activate. Everything goes through the HTTP API; the admin UI and CI jobs use the same calls. Details: [docs/concepts.md](docs/concepts.md), [docs/publishing.md](docs/publishing.md).

Sign-in is only through Cloudflare Access. The first person who passes Access while there are no users becomes an administrator. Any Access service token acts as a master administrator (for CI). Other users get per-track `read`, `upload` and `activate` permissions. See [docs/access.md](docs/access.md).

## Status

Version 1. The code is finished and the local test suite passes (54 files, 745 tests, `npm test`). The suite runs the Worker in the Workers runtime with local D1 and R2 and fakes for the Cloudflare API, Access and the R2 S3 endpoint.

**Verified on live Cloudflare:** presigned single PUT and multipart upload against a real R2 bucket (no overwrite, signed `Content-Type` and `Content-Length`, tamper and expiry rejection). This was done by a script that talks to R2 directly, not through a deployed r-trax.

**Not verified on live Cloudflare** (implemented from Cloudflare's documentation and tested against mocks only):

- Automatic Workers Routes setup and Snippets setup and runtime (payloads, rule order, limits, edge caching, pointer TTL at the edge).
- Cloudflare Access end to end, including service tokens.
- Learning R2 bucket names from the Worker's settings through the API (Workers Scripts Read).
- Browser upload with a bucket CORS rule configured.
- The R2 token: that the S3 keys r-trax derives from `CF_R2_TOKEN` (the token id from Cloudflare's token verify call, and the SHA-256 of the token value) are accepted by R2, and the token verify calls themselves.
- The Upload key column in Setup: that R2 answers the list call with 403 for a bucket outside the R2 token. (The Create the R2 token link was checked in a real dashboard.)
- CPU time on Workers Free.
- The whole Quickstart and First publish below, including the Deploy to Cloudflare button: they have not been run on a fresh account.

Known gaps:

- In Worker mode a path on a track hostname that matches no track returns `404` instead of passing through to the origin.
- Two concurrent renames of one track both succeed; the last one wins.
- There are no checksums (existence and size are verified), no caching in Worker mode, and files of aborted versions are not deleted.

Follow the Quickstart and First publish on a test zone first and compare with [docs/verification.md](docs/verification.md), which lists every claim, its evidence and a manual check for each.

## What you need

- A Cloudflare account.
- A Zero Trust organisation for Access. The free plan asks for payment details when you create it.
- Later, to publish: R2 enabled on the account, and one zone (domain) on Cloudflare for the public hostnames of your tracks. Snippet mode only: a zone on a paid plan (Pro or higher); Worker mode works on Free.

## Quickstart

1. Press **Deploy to Cloudflare** above and fill the one field, `ACCESS_TEAM_DOMAIN`: your team domain `https://<team>.cloudflareaccess.com` (**Zero Trust → Settings**). The button creates the Worker and the D1 database, applies the migrations and deploys.
2. In the dashboard open the Worker, **Settings → Domains & Routes**, and turn on **Cloudflare Access** for `workers.dev`. Copy the AUD tag it shows, and check that the Access application's policy allows only your own email. [docs/access.md](docs/access.md#create-the-access-application)
3. In the same Worker, **Settings → Variables and Secrets**, add the text variable `ACCESS_AUD` with that tag and deploy.
4. Open `https://r-trax.<subdomain>.workers.dev` and sign in through Access. You become the administrator.

Until step 3 the admin answers `503` with these instructions.

Done: the admin UI runs. It has no bucket yet, so nothing can be published, and Setup asks for the two tokens (`CF_API_TOKEN` and `CF_R2_TOKEN`) before anything else is usable. To store files, upload, create routes or change any default, continue with **[Advanced setup](docs/advanced.md)**: R2 buckets, upload signing, CORS, the Cloudflare API token, a custom admin hostname and tuning. Installing without the button: [docs/install.md](docs/install.md#install-by-hand).

## First publish

After [R2 buckets](docs/advanced.md#r2-buckets), [upload signing (`CF_R2_TOKEN`)](docs/advanced.md#upload-signing), [CORS](docs/advanced.md#cors) and the [Cloudflare API token](docs/advanced.md#cloudflare-api-token) are set up, Setup shows the bucket `ok`, signing `configured` and your zone in the zone list. Example names: public hostname `cdn.example.org`, bucket binding `R2`.

1. Add a proxied DNS record for `cdn.example.org` in the zone (a placeholder is enough if nothing is behind it). r-trax never creates DNS records. [docs/install.md](docs/install.md#prepare-the-public-hostname)
2. Create the first track: **New track** with bucket `R2`, prefix `site/prod/`, pointer file `release`, your zone, hostname `cdn.example.org`, mount `/site/`, mode Worker, index file `index.html`. Press **Check**, then **Create track**. The route can take up to about a minute to answer.
3. Publish version 1: on the track, **New version**, choose the folder `examples/sample/v1`, **Start upload**, then **Finalize**. Open the version's link to check it before it is live.
4. **Activate** version 1, then open `https://cdn.example.org/site/`.
5. Publish `examples/sample/v2` the same way and activate it. The stable URL changes at once. Press **Roll back** on version 1: the stable URL returns to version 1, and the version 2 link keeps working throughout.
6. A second track, no code changes: prefix `config/prod/`, pointer file `current.txt`, same bucket and hostname, mount `/config/`, no index file. Publish `examples/sample/config`, activate it and open `https://cdn.example.org/config/shop.json`.

The same flow works from a script or CI with an Access service token: [docs/publishing.md](docs/publishing.md), [docs/ci.md](docs/ci.md) and `examples/publish.sh`.

## Next steps

- Add more buckets: [docs/advanced.md](docs/advanced.md#more-buckets)
- Add a paid zone with Snippets: [docs/install.md](docs/install.md#adding-a-paid-zone-with-snippets)
- Publish from CI: [docs/ci.md](docs/ci.md#github-actions)

## Documentation

| Page                                                 | Contents                                                                                   |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [docs/concepts.md](docs/concepts.md)                 | Tracks, versions, pointer, file path and version id rules, conflicts                       |
| [docs/install.md](docs/install.md)                   | Button and manual install, paid zone with Snippets, security checklist                     |
| [docs/advanced.md](docs/advanced.md)                 | Optional setup: R2 buckets, upload signing, CORS, API token, admin hostname, tuning        |
| [docs/access.md](docs/access.md)                     | Access application, first administrator, users and permissions, service tokens             |
| [docs/cloudflare-token.md](docs/cloudflare-token.md) | API token, R2 token, every variable and secret                                             |
| [docs/r2-cors.md](docs/r2-cors.md)                   | CORS rule for browser uploads                                                              |
| [docs/integration.md](docs/integration.md)           | Entry page for services, CI and agents: what you need, reading versions, pushing versions  |
| [docs/publishing.md](docs/publishing.md)             | Reserve, upload, finalize, activate, roll back, abort, import                              |
| [docs/ci.md](docs/ci.md)                             | Scripts and GitHub Actions                                                                 |
| [docs/delivery.md](docs/delivery.md)                 | URL contract, Worker and Snippet modes, caching, changing a track                          |
| [docs/api.md](docs/api.md)                           | API conventions, endpoints, error codes; schemas in [docs/openapi.json](docs/openapi.json) |
| [docs/operations.md](docs/operations.md)             | Backup, restore, upgrade, logs, troubleshooting                                            |
| [docs/limits.md](docs/limits.md)                     | r-trax and Cloudflare limits, cost of each action                                          |
| [docs/verification.md](docs/verification.md)         | What was verified and how, acceptance scenarios, manual checklists                         |
| [docs/development.md](docs/development.md)           | Local run, tests, repository rules                                                         |

## Development

```sh
npm ci
npm run db:migrate:local
npm run db:seed:local
npm run dev
npm test
npm run check
```

See [docs/development.md](docs/development.md).

## Security

Report vulnerabilities privately, see [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
