# Integrating a service, a CI job or an agent

This page is the entry point for anything that is not the admin UI: a service that takes versions from r-trax, or a CI job or agent that pushes them. There are two roles, a consumer and a publisher. A consumer that only reads files needs no token. Everything on the API needs an Access service token.

## What you need

| You were told                            | Values you need                                                                                  | Credentials          |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------- |
| Consumer, files only                     | The track's public base URL, `https://<hostname><mount>`, e.g. `https://cdn.example.org/config/` | None                 |
| Consumer that needs version ids or lists | The public base URL, the API base URL and the track id                                           | Access service token |
| Publisher                                | The API base URL and the track id                                                                | Access service token |

| Name                                             | What it is                                                    | Who gives it                                                                        | Secret |
| ------------------------------------------------ | ------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------ |
| `RTRAX`                                          | API base URL, `https://r-trax.<subdomain>.workers.dev/api/v1` | The r-trax owner                                                                    | No     |
| `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | Cloudflare Access service token                               | The r-trax owner, who [creates it](./access.md#service-tokens) in Cloudflare Access | Yes    |
| track id                                         | The track to read or publish to; the examples use `T=website` | The r-trax owner                                                                    | No     |

In v1 every service token is a master administrator: it can change tracks and users. There is no read-only or per-track token. Store it as a secret and use one token per integration. If a value is missing, ask the owner; nothing on this list can be derived from the repository.

Every example below uses this preamble:

```sh
export RTRAX=https://r-trax.<subdomain>.workers.dev/api/v1
export CF_ACCESS_CLIENT_ID=…  CF_ACCESS_CLIENT_SECRET=…          # Access service token
rtrax() { curl -fsS -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
               -H 'Content-Type: application/json' "$@"; }
T=website
```

## Check the connection

```sh
rtrax "$RTRAX/me"                                  # a good answer has "type": "service" and "admin": true
rtrax "$RTRAX/tracks" | jq -r '.items[].id'        # the track ids
```

| Answer                    | Meaning                                                          |
| ------------------------- | ---------------------------------------------------------------- |
| `401 unauthenticated`     | No valid Access token reached the Worker.                        |
| `403 user_not_registered` | Signed in through Access, but the address is not a user.         |
| `503 setup_incomplete`    | Required configuration is missing or invalid on the r-trax side. |

A service token that Access itself rejects (expired, or not in a Service Auth policy) is answered by Access with 401 or 403, not by r-trax's JSON; see [access](./access.md#service-tokens). Use `curl --fail-with-body` (7.76 or later) instead of `-f` to see an error body.

## Take versions (consumer)

The live version of a file needs no token:

```sh
curl -i https://cdn.example.org/config/shop.json
```

The answer is the file of whichever version is active now, with `Cache-Control: no-cache` and an `ETag`. To poll cheaply, send `If-None-Match` with the last `ETag`: `304` means the bytes are the same. Only `GET` and `HEAD` are accepted, and every response carries `Access-Control-Allow-Origin: *`.

To read one specific version, use its pinned URL: `<base>~v/<version id>/<path>` on a default (tagged) track, or `<base><N>/<path>` on a track with numeric pinned paths. A pinned file is immutable, cacheable for a year and still works after a rollback. A track with a suffix appends it to the path; see [delivery](./delivery.md#mount-and-suffix).

| Status              | Meaning                                                                                  |
| ------------------- | ---------------------------------------------------------------------------------------- |
| `200`, `206`, `304` | The file, a byte range, or not modified                                                  |
| `404`               | No such file (or no such version on a pinned URL)                                        |
| `503`               | Nothing activated yet, or a pointer or storage problem. Retry later; it is never cached. |
| `405`               | Any method other than `GET` and `HEAD`                                                   |

Error bodies are plain text, not JSON. Other statuses (`308`, `412`, `416`) are in [delivery](./delivery.md#responses).

Which version is live, and which versions and files exist, need the API and a token:

```sh
rtrax "$RTRAX/tracks/$T/current" | jq .version                      # null before the first activation
rtrax "$RTRAX/tracks/$T/versions" | jq -r '.items[] | "\(.id) \(.state) \(.active)"'   # newest first
rtrax "$RTRAX/tracks/$T/versions/3f2a9c1d7b6e/files" | jq '.items[] | {path, urls}'    # urls.pinned, urls.stable
```

A response from the stable URL does not say which version it came from. To read several files that must belong to the same version, read `current` once, then fetch the files through that version's pinned URLs: take `urls.pinnedTemplate` of the version (`GET /tracks/{t}/versions/{v}`) and replace `{path}`. See [delivery](./delivery.md#loading-dependencies-consistently).

## Push versions (publisher)

The shortest way is `examples/publish.sh`. Copy it next to your code. It needs curl 7.76 or later, `jq` and `file`.

```sh
sh publish.sh website dist 3f2a9c1d7b6e         # reserve, upload, finalize; prints the version id on stdout
sh publish.sh --activate website 3f2a9c1d7b6e   # activate a ready version; rollback is an older id
```

The first command does not activate. It registers one file per request, does not support files above the single-upload limit and cannot resume a version. For many or large files, or for resume, see the [batch script](./ci.md#batch-script-with-large-files-and-resume); for a pipeline see [GitHub Actions](./ci.md#github-actions).

The same thing as raw calls, for `dist/` and track `website`:

1. `POST /tracks/{t}/versions`: reserve a version, with your id or `{}` for a generated one.
2. `POST /tracks/{t}/versions/{v}/uploads`: register a batch of files and get an upload instruction for each.
3. `PUT <url>`: send each pending file straight to R2 with the returned `url` and `headers`.
4. `POST /tracks/{t}/versions/{v}/finalize`: freeze the file set and verify it against the bucket; the version becomes `ready`.
5. `POST /tracks/{t}/activations`: point the stable URL at a ready version, using the revision and ETag read from `GET /tracks/{t}/current`.

```sh
# 1. Reserve a version. Choose the id (a commit hash is a good one) or send {} for a generated id.
V=$(rtrax -X POST "$RTRAX/tracks/$T/versions" -H "Idempotency-Key: $(uuidgen)" -d '{"version":"3f2a9c1d7b6e"}' | jq -r .version.id)

# 2. Register a batch of files (at most `urlsPerRequest`, see GET /me) and read the instructions.
rtrax -X POST "$RTRAX/tracks/$T/versions/$V/uploads" \
  -d '{"files":[{"path":"index.html","size":1234,"contentType":"text/html; charset=utf-8"}]}'

# 3. For every item with "status":"pending" and "mode":"single": PUT the file with the returned url and headers.
curl -fsS -X PUT --upload-file dist/index.html -H 'If-None-Match: *' -H 'Content-Type: text/html; charset=utf-8' \
  -H 'Content-Length: 1234' "<url from the item>"

# 4. Freeze and verify. Follow the operation while it is "running" (see below).
R=$(rtrax -X POST "$RTRAX/tracks/$T/versions/$V/finalize" -H "Idempotency-Key: $(uuidgen)")

# 5. Activate: read the pointer, then switch with the revision and ETag just read.
cur=$(rtrax "$RTRAX/tracks/$T/current")
rtrax -X POST "$RTRAX/tracks/$T/activations" -H "Idempotency-Key: $(uuidgen)" \
  -d "$(printf '%s' "$cur" | jq -c --arg v "$V" '{version:$v, expectedRevision:.revision, expectedPointerEtag:.etag}')"
```

Finalize and activation may answer `202` with `operation.state: "running"`. Nothing runs in the background, so call `POST /operations/{id}/continue` until the state is not `running` ([api](./api.md#operations-and-continue)):

```sh
# $R is the JSON response of finalize (or of any call that returned an operation)
while [ "$(printf '%s' "$R" | jq -r '.operation.state // "none"')" = running ]; do
  sleep "$(printf '%s' "$R" | jq -r '.operation.retryAfterSeconds // 1')"
  R=$(rtrax -X POST "$RTRAX/operations/$(printf '%s' "$R" | jq -r '.operation.id')/continue")
done
printf '%s' "$R" | jq '.operation | {state, result, error}'
```

Rules that bite:

- Only activation changes what readers get. Steps 1 to 4 add a version that nobody is served.
- A version id is 1 to 64 characters of `A-Z a-z 0-9 . _ -`, starts with a letter or digit, and is never reused. On a track with numeric pinned paths it is digits only. A commit hash prefix works.
- Send `contentType` yourself. It is stored and served as is ([content type](./publishing.md#content-type-and-other-metadata)).
- Paths are relative, use `/` and have no leading `./` ([file paths](./publishing.md#file-paths)).
- PUT each file with exactly the returned `url` and `headers`.
- Send `Idempotency-Key` on reserve, finalize and activate. Reuse a key only to retry the same body.
- `409 stale_revision` on activation means the pointer moved. Read `current` again and decide.
- Check a version before activating it through `version.urls.previewUrl` or `baseUrl`.

Every API error is JSON `{code, message, requestId, details?}`. Act on `code`, not on `message`. On `operation_in_progress`, `rate_limited`, `provider_unavailable` and any 5xx, wait for `Retry-After` and retry. The code table is in [api](./api.md#errors).

## Where the details are

| Need                                                      | Page                                                                           |
| --------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Headers, error codes, idempotency, operations, pagination | [api](./api.md)                                                                |
| Request and response schemas                              | [openapi.json](./openapi.json), also served live at `GET /api/v1/openapi.json` |
| Each publish step, retries, rollback, abort, import       | [publishing](./publishing.md)                                                  |
| Scripts and GitHub Actions                                | [ci](./ci.md)                                                                  |
| Public URLs, statuses, caching, suffix and numeric tracks | [delivery](./delivery.md)                                                      |
| Service tokens and users                                  | [access](./access.md)                                                          |
| File, batch and request limits                            | [limits](./limits.md)                                                          |

The API calls on this page are covered by the repository's tests against mocks. Access service tokens and the scripts have not been run against a deployed r-trax; see [verification](./verification.md).
