# r-trax

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/blackbone/r-trax)

r-trax is a self-hosted Cloudflare service that publishes versioned static files under a stable URL. A new version is uploaded next to the old ones, and switching the served version, or rolling back, writes one small pointer object in R2. It runs entirely on your own Cloudflare account: one Worker (admin UI, HTTP API and public delivery) with D1 and R2, plus optional Cloudflare Snippets for delivery on paid zones.

It treats all static content the same way: websites, JSON configuration, bundles, documentation, arbitrary files. It never reads or rewrites file contents.

## How it works

- **Track.** One kind of content: a place in R2 (bucket binding, prefix, pointer file) tied to a public rule (hostname, mount path, optional suffix).
- **Version.** An immutable set of files under `<prefix><version id>/`. Earlier versions stay in the bucket.
- **Pointer.** The object `<prefix><pointer file>`. Its content is the id of the version being served. It is the source of truth.
- **Stable URL.** `https://cdn.example.org/config/shop.json` serves whatever version the pointer names now.
- **Pinned URL.** `https://cdn.example.org/config/~v/v7/shop.json` always serves version `v7`, so a version can be checked before it is live and still works after a rollback.

```text
site/prod/                      <- track "site": prefix in bucket example-web
  release                       <- pointer, text: 122
  121/index.html                <- old version, kept
  122/index.html                <- live version

https://cdn.example.org/site/            -> site/prod/122/index.html   (stable)
https://cdn.example.org/site/~v/121/     -> site/prod/121/index.html   (pinned)
```

Publishing is: reserve a version, upload files straight to R2 with presigned URLs, finalize (existence and size check), activate. Everything goes through the HTTP API; the admin UI and CI jobs use the same calls. Details: [docs/concepts.md](docs/concepts.md), [docs/publishing.md](docs/publishing.md).

Sign-in is only through Cloudflare Access. The first person who passes Access while there are no users becomes an administrator. Any Access service token acts as a master administrator (for CI). Other users get per-track `read`, `upload` and `activate` permissions. See [docs/access.md](docs/access.md).

## Status

Version 1. The code is finished and the local test suite passes (53 files, 733 tests, `npm test`). The suite runs the Worker in the Workers runtime with local D1 and R2 and fakes for the Cloudflare API, Access and the R2 S3 endpoint.

**Verified on live Cloudflare:** presigned single PUT and multipart upload against a real R2 bucket (no overwrite, signed `Content-Type` and `Content-Length`, tamper and expiry rejection). This was done by a script that talks to R2 directly, not through a deployed r-trax.

**Not verified on live Cloudflare** (implemented from Cloudflare's documentation and tested against mocks only):

- Automatic Workers Routes setup and Snippets setup and runtime (payloads, rule order, limits, edge caching, pointer TTL at the edge).
- Cloudflare Access end to end, including service tokens.
- Browser upload with a bucket CORS rule configured.
- CPU time on Workers Free.
- The whole Quickstart below: it has not been run on a fresh account.

Known gaps:

- In Worker mode a path on a track hostname that matches no track returns `404` instead of passing through to the origin.
- Two concurrent renames of one track both succeed; the last one wins.
- There are no checksums (existence and size are verified), no caching in Worker mode, and files of aborted versions are not deleted.

Follow the Quickstart on a test zone first and compare with [docs/verification.md](docs/verification.md), which lists every claim, its evidence and a manual check for each.

## What you need

- A Cloudflare account with R2 enabled.
- One zone (domain) on Cloudflare in that account, for the admin hostname and the public hostnames.
- A Zero Trust organisation for Access. The free plan asks for payment details when you create it.
- Node.js 22.12 or later, and `git`.
- Snippet mode only: a zone on a paid plan (Pro or higher). Worker mode works on Free.

## Quickstart (Workers Free, Worker mode)

Goal: two versions published, switched and rolled back, on a clean account, without editing code. Example names: admin hostname `r-trax.example.org`, public hostname `cdn.example.org`, bucket `example-web`. Replace them with yours. Each step links to the page with the detail.

1. Get the code. [docs/install.md](docs/install.md#1-get-the-code)

   ```sh
   git clone <repository-url> r-trax
   cd r-trax
   npm ci
   npx wrangler login
   ```

2. Create the database and copy the printed `database_id` into `d1_databases[0].database_id` in `wrangler.jsonc`.

   ```sh
   npx wrangler d1 create r-trax
   ```

3. Create the bucket.

   ```sh
   npx wrangler r2 bucket create example-web
   ```

4. Create the Access application for `r-trax.example.org` (self-hosted, no path, one Allow policy with only your own email). Note its AUD tag and your team domain `https://<team>.cloudflareaccess.com`. [docs/access.md](docs/access.md#create-the-access-application)

5. Create the Cloudflare API token with the pre-filled link. It selects Zone Read, DNS Read and Workers Routes Edit; restrict **Zone Resources** to your zone. Keep the token value. [docs/cloudflare-token.md](docs/cloudflare-token.md#create-the-token)

   ```text
   https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22zone%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22workers_routes%22%2C%22type%22%3A%22edit%22%7D%5D&accountId=*&zoneId=all&name=r-trax
   ```

6. Create R2 signing credentials: dashboard, R2, Manage API tokens, permission **Object Read & Write**, limited to `example-web`. Keep the Access Key ID and the Secret Access Key. [docs/cloudflare-token.md](docs/cloudflare-token.md#r2-signing-credentials)

7. Edit `wrangler.jsonc`. [docs/install.md](docs/install.md#7-edit-wranglerjsonc)

   | Key                                           | Set to                                                                                                                  |
   | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
   | `routes[0].pattern` and `vars.ADMIN_HOSTNAME` | `r-trax.example.org`                                                                                                    |
   | `vars.ACCESS_TEAM_DOMAIN`                     | `https://<team>.cloudflareaccess.com`                                                                                   |
   | `vars.ACCESS_AUD`                             | the AUD tag from step 4                                                                                                 |
   | `vars.CF_ACCOUNT_ID`                          | your account id                                                                                                         |
   | `r2_buckets`                                  | one entry `R2_WEB` for `example-web`; delete the `R2_CONFIG` entry                                                      |
   | `vars.BUCKETS`                                | one entry `"R2_WEB": { "bucket": "example-web", "signer": "DEFAULT" }`; delete `R2_CONFIG` and leave out `publicOrigin` |

8. Store the three secrets. Wrangler asks to create the Worker the first time; answer yes. Secrets are never put into files or the UI.

   ```sh
   npx wrangler secret put CF_API_TOKEN
   npx wrangler secret put R2_SIGNER_DEFAULT_ACCESS_KEY_ID
   npx wrangler secret put R2_SIGNER_DEFAULT_SECRET_ACCESS_KEY
   ```

9. Create the tables and deploy. The hostname must not already have a DNS record: Wrangler attaches it as a Custom Domain.

   ```sh
   npm run db:migrate:remote
   npm run deploy
   ```

10. Open `https://r-trax.example.org` and sign in through Access with the email from step 4. You become the administrator. Open **Setup** and press **Refresh**: the zone is listed, the bucket shows `ok`, signing `configured`, Worker mode `available`.

11. Allow browser uploads. Put `https://r-trax.example.org` into `examples/r2-cors.json` as the allowed origin, then apply it. [docs/r2-cors.md](docs/r2-cors.md)

    ```sh
    npx wrangler r2 bucket cors set example-web --file examples/r2-cors.json
    ```

12. Add a proxied DNS record for `cdn.example.org` in the zone (a placeholder is enough if nothing is behind it). r-trax never creates DNS records. [docs/install.md](docs/install.md#13-prepare-the-public-hostname)

13. Create the first track: **New track** with bucket `R2_WEB`, prefix `site/prod/`, pointer file `release`, your zone, hostname `cdn.example.org`, mount `/site/`, mode Worker, index file `index.html`. Press **Check**, then **Create track**. The route can take up to about a minute to answer.

14. Publish version 1: on the track, **New version**, choose the folder `examples/sample/v1`, **Start upload**, then **Finalize**. Open the version's link to check it before it is live.

15. **Activate** version 1, then open `https://cdn.example.org/site/`.

16. Publish `examples/sample/v2` the same way and activate it. The stable URL changes at once. Press **Roll back** on version 1: the stable URL returns to version 1, and the version 2 link keeps working throughout.

17. A second track, no code changes: prefix `config/prod/`, pointer file `current.txt`, same bucket and hostname, mount `/config/`, no index file. Publish `examples/sample/config`, activate it and open `https://cdn.example.org/config/shop.json`.

The same flow works from a script or CI with an Access service token: [docs/publishing.md](docs/publishing.md), [docs/ci.md](docs/ci.md) and `examples/publish.sh`.

## Next steps

- Add a second bucket: [docs/install.md](docs/install.md#adding-a-second-bucket)
- Add a paid zone with Snippets: [docs/install.md](docs/install.md#adding-a-paid-zone-with-snippets)
- Publish from CI: [docs/ci.md](docs/ci.md#github-actions)

## Documentation

| Page                                                 | Contents                                                                                   |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [docs/concepts.md](docs/concepts.md)                 | Tracks, versions, pointer, file path and version id rules, conflicts                       |
| [docs/install.md](docs/install.md)                   | Clean install, second bucket, paid zone with Snippets, security checklist                  |
| [docs/access.md](docs/access.md)                     | Access application, first administrator, users and permissions, service tokens             |
| [docs/cloudflare-token.md](docs/cloudflare-token.md) | API token, R2 signing credentials, every variable and secret                               |
| [docs/r2-cors.md](docs/r2-cors.md)                   | CORS rule for browser uploads                                                              |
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
cp .dev.vars.example .dev.vars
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
