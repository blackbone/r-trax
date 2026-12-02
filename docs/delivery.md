# Public delivery

This page defines what a public reader of a track sees: how a hostname and path become a version and a file, which status codes and headers come back, how responses are cached, and how the two delivery modes (Worker and Snippet) differ. It also covers how a track's route is created, changed and disabled. Tracks, versions and the pointer are defined in [concepts.md](concepts.md).

Both modes run the same resolution code (`worker/shared/route.js`) and produce the same statuses, error bodies, cache headers and CORS header for every request they route. They differ in where the pointer and the files are read, in caching, and in what happens to requests outside the track.

> **Status of this page.** Request resolution and responses are tested locally (Workers runtime, R2 and D1 emulation) and against fake origins. Setup of Snippets and Workers Routes through the Cloudflare API was tested only against a mocked API. See [What has not been verified](#what-has-not-been-verified) and [verification.md](verification.md).

## URL contract

For a request, both modes compute the same chain: hostname and path, then track, then version, then object key.

| Step         | Rule                                                                                                                                                                          |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hostname     | Compared exactly with the track's stored hostname. It is lower case, internationalised names in punycode, no port. A hostname with a trailing dot is unknown.                 |
| Query string | Never selects a track, a version or a key, and is never sent to R2 or to the origin. Different queries on one file return the same bytes. It is kept only in `308` redirects. |
| Path         | Percent-decoded exactly once. Matching is case-sensitive on the decoded path.                                                                                                 |
| Track        | The track whose mount is a prefix of the path and whose suffix, if any, ends the path. Mounts end with `/`, so `/config/` never matches `/configuration/x`.                   |
| Version      | Taken from the URL for a pinned URL (the pointer is not read). Otherwise taken from the pointer object `<prefix><pointer file>`.                                              |
| Object key   | `<prefix><version id>/<relative path>`, at most 1024 UTF-8 bytes.                                                                                                             |

Everything stored under a track's storage prefix is publicly readable through that track's pinned URLs, whether or not r-trax registered it and whatever the version's state (`uploading`, `aborted`, unknown). The state `ready` gates activation, not reading.

### Path decoding

`URL.pathname` is decoded once. A path is rejected with `404` before any storage read when it contains an encoded separator or control character (`%2F`, `%5C`, `%00` to `%1F`, `%7F`, in any case), a malformed escape, invalid UTF-8, or a `.` or `..` segment after decoding. There is no second decoding: `%252F` is the file name `%2F`.

| Request path (mount `/docs/`)               | File looked up                                |
| ------------------------------------------- | --------------------------------------------- |
| `/docs/a%20b.txt` or `/docs/a b.txt`        | `a b.txt`                                     |
| `/docs/%D0%A0.pdf`                          | `Р.pdf`                                       |
| `/docs/100%25.txt`                          | `100%.txt`                                    |
| `/docs/a+b`                                 | `a+b` (`+` is never a space)                  |
| `/docs/a%2520b`                             | `a%20b` (the literal name)                    |
| `/docs/a%2Fb`, `/docs/a%5Cb`, `/docs/a%00b` | none, `404`                                   |
| `/docs/100%.txt`, `/docs/%C3%28`            | none, `404` (malformed escape, invalid UTF-8) |
| `/docs/./a/../b`                            | `b` (the URL parser normalises it first)      |
| `/docs//a`                                  | none, `404` (empty segment)                   |
| `/DOCS/a`                                   | not this track (case-sensitive)               |

Paths are byte-exact: no Unicode normalisation, no case folding, no directory redirect. `/about` is the object `about`. Only a path ending in `/` gets the index file.

### Mount and suffix

The mount selects the track. The optional suffix narrows it to paths ending in a literal string, and with `stripSuffix` (default) removes it before the lookup.

| Rule                                      | Request path                            | Result                     |
| ----------------------------------------- | --------------------------------------- | -------------------------- |
| Mount `/`, index `index.html`             | `/`                                     | stable, `index.html`       |
| same                                      | `/about/`                               | stable, `about/index.html` |
| same                                      | `/about`                                | stable, object `about`     |
| Mount `/config/`, no index                | `/config`                               | `308` to `/config/`        |
| same                                      | `/config/`                              | `404` (no index file)      |
| same                                      | `/config/shop.json`                     | stable, `shop.json`        |
| same                                      | `/configuration/x`, `/Config/shop.json` | not this track             |
| Mount `/files/`, suffix `.live`, strip    | `/files/ui.pack.live`                   | stable, `ui.pack`          |
| same                                      | `/files/a/b.live`                       | stable, `a/b`              |
| same                                      | `/files/ui.pack`, `/files/.live`        | not this track             |
| same                                      | `/files/dir/.live`                      | `404`                      |
| Mount `/files/`, suffix `.json`, no strip | `/files/a.json`                         | stable, `a.json`           |
| same                                      | `/files/a.txt`, `/files/.json`          | not this track             |

Rules about the mount:

- A track with no suffix also owns the mount without its trailing slash and redirects it (`/config` to `/config/`, `308`). A suffix track does not own its bare mount.
- A suffix track whose path does not end with the suffix, or consists only of the suffix, is not the track's request. See [Requests outside a track](#requests-outside-a-track).
- A mount of `/` with no suffix owns every path of the hostname.
- Mount and suffix are limited to the characters `A-Z a-z 0-9 . _ ~ -`, because those have a single spelling in a URL and the Workers Route pattern, the Snippet rule expression and the code therefore agree.

The index file is appended when the remaining path is empty or ends in `/`. With no index file such a request is `404`. `dir/` and `dir/index.html` are the same object.

### Pinned URLs

A pinned URL names a version and never reads the pointer. The shape depends on the track's `pinnedPaths`.

| Link                       | `tagged` (default)              | `numeric`                   |
| -------------------------- | ------------------------------- | --------------------------- |
| Stable                     | `<mount><path><suffix>`         | same                        |
| Pinned                     | `<mount>~v/<id>/<path><suffix>` | `<mount><N>/<path><suffix>` |
| Ids that have a pinned URL | any valid version id            | only ids of 1 to 64 digits  |

`<suffix>` is present when the track has a suffix and `stripSuffix` is on; with `stripSuffix` off the file name already ends with it.

- `tagged`: the first path segment `~v` introduces the id. `/config/~v/v7/shop.json` serves `v7` and `shop.json`. A file whose first segment is `~v` cannot be registered, so no file can shadow this space.
- `numeric`: a first segment of digits is the version. `/n/12/index.html` serves version `12`; `/n/007/x` serves version `007`, a different id from `7`. `~v` has no meaning in this mode. A file whose first segment is all digits cannot be registered. Version ids that are not all digits have no pinned URL on a numeric track.
- A pinned root without a trailing slash (`/~v/122`) redirects to `/~v/122/` (`308`) on a track with no suffix; on a suffix track it is `404`.
- An id that does not match the version id grammar, or that equals the pointer file name, is `404`.
- A pinned URL for a version that does not exist is `404`. It never falls back to another version.

Pinned URLs are what makes a version checkable before it is live and usable after a rollback. The API returns them ready-made; see [Loading dependencies consistently](#loading-dependencies-consistently).

### Pointer validation

The stable URL reads `<prefix><pointer file>` on each request that needs it. The content is accepted when, after removing leading and trailing ASCII whitespace (tab, newline, form feed, carriage return, space), it:

- is at most 256 characters before trimming,
- matches the version id grammar: 1 to 64 characters from `A-Z a-z 0-9 . _ -`, starting with a letter or digit,
- is not equal to the pointer file's own name.

| Pointer content (pointer file `release`)                                                                           | Result       |
| ------------------------------------------------------------------------------------------------------------------ | ------------ |
| `122`, `122` followed by a newline, `  v7 \r\n`, `1.2.3-rc_1`                                                      | accepted     |
| empty, only whitespace, `a b`, `release`, `-x`, `.x`, `v1/..`, `é`, 65 characters, a byte-order mark before the id | not accepted |

A missing or invalid pointer gives `503` with `Cache-Control: no-store`. There is no fallback to any other version. The same applies before the first activation: the stable URL of a new track answers `503` until a version is activated.

### Requests outside a track

| Situation                                                                | Worker mode                     | Snippet mode                                                        |
| ------------------------------------------------------------------------ | ------------------------------- | ------------------------------------------------------------------- |
| Hostname with no track                                                   | `404`                           | The snippet does not run for it                                     |
| Path not owned by any track on a served hostname                         | `404` (see the known gap below) | The request continues unchanged to the zone's normal handling, once |
| Method other than `GET` or `HEAD` on an owned path (including `OPTIONS`) | `405` with `Allow: GET, HEAD`   | same                                                                |

**Known gap.** The design intended Worker mode to pass an unmatched path on a track hostname through to the origin, as Snippet mode does. The implemented behaviour is `404`. If you rely on a Worker-mode hostname also serving other content from an origin, the origin is not reached for paths outside the tracks.

## Responses

Successful responses carry the object's stored representation headers. Every error response is generated by r-trax, is `text/plain; charset=utf-8` (never JSON), and carries `Cache-Control: no-store` and `Access-Control-Allow-Origin: *`. A `308` redirect has no body and carries `Location` and `Cache-Control: no-store`.

| Case                                                                                                                 | Status | Notes                                                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Object                                                                                                               | `200`  | `Content-Type` as stored (default `application/octet-stream`), `Content-Length`, `ETag`, `Accept-Ranges: bytes`, `Cache-Control`, `Access-Control-Allow-Origin: *`. `Content-Encoding`, `Content-Language`, `Content-Disposition` when stored. `Last-Modified` on pinned links only. |
| Single byte range                                                                                                    | `206`  | As `200`, with `Content-Range: bytes <start>-<end>/<size>` and the range's `Content-Length`                                                                                                                                                                                          |
| Not modified                                                                                                         | `304`  | `ETag`, `Cache-Control`, `Access-Control-Allow-Origin`; `Last-Modified` on pinned links only; no body                                                                                                                                                                                |
| Mount or pinned root without `/`                                                                                     | `308`  | `Location` is the path with `/` added, with the original query string; `Cache-Control: no-store`                                                                                                                                                                                     |
| Undecodable path, no index file, missing object, key over 1024 bytes, pinned id invalid or equal to the pointer name | `404`  | Body `Not found`                                                                                                                                                                                                                                                                     |
| Method other than `GET` and `HEAD`                                                                                   | `405`  | `Allow: GET, HEAD`                                                                                                                                                                                                                                                                   |
| `If-Match` or `If-Unmodified-Since` failed                                                                           | `412`  |                                                                                                                                                                                                                                                                                      |
| Unsatisfiable range                                                                                                  | `416`  | `Content-Range: bytes */<size>`                                                                                                                                                                                                                                                      |
| Pointer missing, unreadable or invalid; storage or origin failure; any unexpected error                              | `503`  | `Cache-Control: no-store`                                                                                                                                                                                                                                                            |

Details:

- `HEAD` returns the headers `GET` would, without a body, and ignores `Range`.
- Only a single `bytes=` range is honoured. Multiple ranges, other units and malformed ranges are ignored and the full object is returned with `200`.
- A stored `Cache-Control` or `Expires` is never sent. Cache headers are decided by the link kind only.
- `ETag` is the R2 object ETag. It derives from content (the MD5 of the bytes for a single upload; for a multipart upload, a value built from the part checksums and the part count). Different bytes give different ETags, so a browser holding version A's ETag never gets a false `304` for version B's file. Identical bytes legitimately give `304`.
- `If-None-Match` is compared weakly, `If-Match` strongly, and `*` matches any existing object.
- `If-Range` is honoured only with a strong ETag equal to the current one; any other value (a date, a weak tag, a stale tag) drops the range and returns the full `200`.
- Every response generated by r-trax carries `Access-Control-Allow-Origin: *`. There is no preflight support: `OPTIONS` is `405`.
- A control request carrying the header `X-Rtrax-Probe` gets `X-Rtrax-Track: <track id>` on every response of a matched track. r-trax uses this to check a freshly applied route. It has no other effect.

## Caching per link kind

The `Cache-Control` of a response depends only on the link kind, and is identical in both modes.

| Response                          | `Cache-Control`                       | Date validators                                                                     |
| --------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------- |
| Stable URL, `200`, `206`, `304`   | `no-cache`                            | None: no `Last-Modified`; `If-Modified-Since` and `If-Unmodified-Since` are ignored |
| Pinned URL, `200`, `206`, `304`   | `public, max-age=31536000, immutable` | `Last-Modified` sent and honoured                                                   |
| Anything else (errors, redirects) | `no-store`                            |                                                                                     |

Why stable links have no date validators: after a rollback the now-current object is older than the one the browser holds, so `If-Modified-Since` would produce a false `304`. The ETag decides instead.

Pinned URLs are cached for a year because the object behind a pinned URL does not change while r-trax is the only writer. Anyone with write access to the bucket can still replace such an object; see [Caching by mode](#caching-by-mode) for what that means at the edge.

A request made before a file was uploaded is a `404` that is never cached, so it does not turn into a lasting negative cache entry after the upload.

## Loading dependencies consistently

A page that is already open can request one more file after the stable URL has switched. If that request goes to the stable URL, the page may get a file from the new version next to HTML from the old one.

For a consistent set, load a version's dependencies through its pinned URL. r-trax returns that URL and does not rewrite anything in your files:

- **Version base URL.** The version in the API (`GET /tracks/{t}/versions/{v}`) has `urls.baseUrl`, such as `https://www.example.org/~v/122/`. Build the files with that base: pass it as the asset base path in your build, or write it into the HTML at build time.
- **File template.** `urls.pinnedTemplate` is the URL with a `{path}` placeholder. For a track with a suffix there is no folder URL (`baseUrl` is null) and the template is the way to address a file.
- **Per file.** `GET /tracks/{t}/versions/{v}/files` returns, for each registered file, its pinned and stable URL.
- **Preview.** `urls.previewUrl` is the base URL of a version that has the index file, so you can open and check a version before it is live.

Example for the track `Bundles` (mount `/files/`, suffix `.live`): the file `ui.pack` of version `b14` has the pinned URL `https://cdn.example.org/files/~v/b14/ui.pack.live`. It opens `mobile/b14/ui.pack` whatever the pointer says.

Paths relative to the page (`./app.js`) resolve against whichever URL the page was opened from. A page opened on its pinned URL therefore loads a consistent set by itself; a page opened on the stable URL does not. Root-relative paths (`/assets/app.js`) always go to the stable URL, so use the base URL for those.

## Two modes at a glance

|                                  | Worker mode                                                         | Snippet mode                                                      |
| -------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Zone plan                        | Any, including Free                                                 | A plan with Snippets (Pro and higher)                             |
| What runs                        | The r-trax Worker, reached by a Workers Route                       | One snippet per track, started by one rule                        |
| Reads the pointer and files from | The R2 binding                                                      | The bucket's public R2 custom domain (`publicOrigin`), over HTTPS |
| Switch visible                   | At once                                                             | Within `pointerTtlSeconds` per edge location                      |
| Route changes visible            | Within about `ROUTE_CACHE_SECONDS` (default 60)                     | When Cloudflare accepts the rule                                  |
| Needs at request time            | The Worker, D1 (only to refresh the route table) and the R2 binding | Only the R2 custom domain                                         |
| Counts against                   | The Workers request quota                                           | The Snippets limits of the plan                                   |

Choosing is in [Choosing a mode](#choosing-a-mode). The full list of differences is in [Mode differences](#mode-differences).

## Worker mode

Public requests reach the Worker through a Workers Route. The Worker finds the track from the hostname, resolves the path and reads R2 through its binding.

1. The hostname selects the routes of the live tracks on that host. The route table is read from D1 and kept in memory for up to `ROUTE_CACHE_SECONDS` per Worker instance (default 60; 0 reads D1 on every request; values are limited to 0 to 300).
2. The path is matched against the tracks' mounts and suffixes.
3. For a stable URL the Worker reads the pointer from R2 on every request, then the object. For a pinned URL it reads only the object.
4. The response is streamed. Nothing is cached in the Worker: no Cache API, no stored copies.

Consequences:

- **An activation is effective at once.** The pointer is read on every stable request.
- **A new, moved or disabled track takes up to about a minute** (`ROUTE_CACHE_SECONDS`) to take effect on every Worker instance. During that window a new mount may still answer `404` and a removed one may keep being served. Activation and rollback are never delayed by this.
- **Dependencies.** The Worker, D1 and the R2 binding. If D1 fails, an instance with a route table in memory keeps serving it. Public delivery does not read the admin configuration (Access settings, the Cloudflare token, `BUCKETS`), so a broken admin setup does not stop it.
- **Cost per request.** A stable GET or HEAD reads two objects from R2 (pointer and file, both read operations); a pinned one reads one. A request decided from the URL alone (`308`, `404`, `405`) reads none. Add one D1 query when the route table is refreshed.
- **Quota.** On Workers Free, 100,000 requests per day per account, then errors (code 1027), as of 2026-12-02 ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/)). Every request that reaches the Worker counts, including `404`, `405` and redirects. The Free CPU limit is 10 ms per request and 50 subrequests per invocation (R2 and D1 calls count as subrequests). Whether a full request stays within 10 ms CPU on Free has not been measured.

### Workers Routes

For a track with no suffix and a mount other than `/`, r-trax creates two routes to its Worker: `<hostname><mount>*` and the exact `<hostname><mount without the trailing slash>`. For a mount of `/` it creates `<hostname>/*`. For a suffix track on a non-root mount it creates only `<hostname><mount>*`.

- Cloudflare matches the whole URL including the query string, so the exact route does not match `/config?x=1`. In Worker mode that request does not reach the Worker and the origin answers; without a query the Worker redirects `/config` to `/config/`.
- Several suffix tracks on the same mount share one physical route. r-trax records which tracks use it and deletes it only when the last one is disabled. The Worker picks the track.
- A suffix track on mount `/` would need a route for the whole hostname. r-trax does not claim a whole host for a suffix: it stops and tells you the exact route to create yourself (`<hostname>/*` to the r-trax Worker).
- If a route you created already sends the needed pattern to the r-trax Worker, r-trax reuses it, never deletes it, and does not need the permission to edit routes. See [install.md](install.md).
- r-trax does not displace another Worker. If a route to a different Worker overlaps a needed pattern, setup stops with a conflict that names the route.
- A zone must accept this Worker. A zone in a different account, which the token may still list, is shown with the reason instead of being offered for Worker mode.
- The hostname needs a proxied DNS record. r-trax does not create DNS records. See [install.md](install.md).

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: create a Worker-mode track on a test hostname, then confirm in the dashboard that the Workers Routes named in the track's resources exist and point at the r-trax Worker, and request the stable URL.

### A broad route you created yourself

A Workers Route of your own, such as `<hostname>/*` to the r-trax Worker, on a hostname that has no live Worker-mode track makes every request of that hostname answer `404`, because the Worker is reached and no track owns the host. r-trax itself only creates routes scoped to a mount.

## Snippet mode

A Cloudflare Snippet is a small script that runs on the zone's edge before the request continues. r-trax installs one snippet per track and one rule that starts it. The snippet has no bindings and no database. It reads the bucket's public R2 custom domain.

### What is installed

| Object  | Content                                                                                                                                                                                                                                                                                                                                                              |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Snippet | Named `rtrax_<hostname>_<mount>_<short id>`: lower case, each run of characters other than `a-z 0-9` replaced by one `_`, at most 64 characters (the hostname and mount part is cut from the right). The name is fixed by the track and does not follow the display name.                                                                                            |
| Rule    | An expression that matches the exact hostname, the mount (and the bare mount when the track has no suffix) and the suffix, for example `http.host eq "cdn.example.org" and starts_with(http.request.uri.path, "/files/") and ends_with(http.request.uri.path, ".live")`. The expression is evaluated on the raw URL, hence the character limits on mount and suffix. |
| Code    | Three modules: a generated `main.js` that embeds the track's configuration, plus `route.js` and `snippet-runtime.js`, the same files the Worker uses. Total package at most 32,000 bytes.                                                                                                                                                                            |

The embedded configuration holds the track id, hostname, mount, suffix and index rules, the origin URL, the storage prefix, the pointer file name and the pointer TTL. It never holds an R2 S3 key, the Cloudflare token, Access data, an account or zone id, or a binding name. No request input (Host header, query, headers, body) can select a different origin.

Existing rules in the zone keep their relative order: r-trax changes only the rule of its own track.

### Request flow

| Request                                                                      | Fetches from the origin | Sequence                                                        |
| ---------------------------------------------------------------------------- | ----------------------- | --------------------------------------------------------------- |
| Stable URL                                                                   | 2                       | pointer, then file                                              |
| Pinned URL                                                                   | 1                       | file only                                                       |
| `308`, `404` decided from the URL, `405`                                     | 0                       |                                                                 |
| Not the track's request (other hostname, outside the mount, suffix mismatch) | 1                       | `fetch(request)` once, continuing to the zone's normal handling |
| Stable URL with a missing or invalid pointer                                 | 1                       | pointer only, then `503`                                        |

Guarantees built into the code: never more than two fetches per request; the request is continued at most once per invocation; both origin fetches go straight to the final HTTPS URL with redirects not followed, so a redirect from the origin (answered `503`) cannot use up a second fetch; the origin hostname is never a hostname with an r-trax rule; everything after the ownership decision is guarded, so a failure is a `503` with `no-store`.

A snippet that is started for a request it does not own (a rule edited by hand, or code and rule briefly out of step during a change) passes the request on and never serves another track's content.

### Headers

Sent to the origin: an allow-list only. For a pinned URL `Range`, `If-None-Match`, `If-Match`, `If-Range`, `If-Modified-Since`, `If-Unmodified-Since`. For a stable URL `Range`, `If-None-Match`, `If-Match`, and `If-Range` only when it is a strong ETag (otherwise `If-Range` and `Range` are dropped). The pointer fetch sends none. Never sent: `Cookie`, `Authorization`, Access tokens, `Origin`, `Referer`, `User-Agent`, the query string, the body.

Returned to the client: only `Content-Type`, `Content-Length`, `Content-Range`, `Content-Encoding`, `Content-Language`, `Content-Disposition`, `ETag`, `Accept-Ranges` and, on pinned links, `Last-Modified`. Then `Cache-Control` by link kind and `Access-Control-Allow-Origin: *` are set. Everything else from the origin (cookies, `x-amz-*`, `cf-*`, `Vary`, a stored `Cache-Control`, R2's HTML error page) is removed. Conditional and range handling is done by the R2 origin.

Origin status mapping: `200`, `206`, `304` pass through; `404` is `404`; `412` is `412`; `416` is `416` with the origin's `Content-Range`; anything else (`3xx`, `403`, `5xx`, a failed fetch) is `503`.

### Limits

As of 2026-12-02, from [Cloudflare Snippets](https://developers.cloudflare.com/rules/snippets/) and [Snippet errors](https://developers.cloudflare.com/rules/snippets/errors/):

| Plan       | Snippets per zone | Subrequests per invocation |
| ---------- | ----------------- | -------------------------- |
| Free       | not available     | 0                          |
| Pro        | 25                | 2                          |
| Business   | 50                | 3                          |
| Enterprise | 300               | 5                          |

Every plan: 5 ms execution time, 2 MB memory, 32 KB total package. Each hop of a redirect chain counts as a subrequest. The zone's DNS record for the hostname must be proxied. r-trax uses one snippet per track, so a zone supports as many Snippet-mode tracks as it has free snippet slots. The stable-URL flow needs exactly two subrequests, which is why Pro is the minimum. More numbers and costs are in [limits.md](limits.md).

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: create a Snippet-mode track on a Pro zone, request a stable URL and a pinned URL, and confirm there is no Cloudflare error 1201 or 1202, that the files come from your R2 custom domain, and that the response headers match the table above.

The snippet's subrequest counting, the errors 1201 and 1202, the fetches to the R2 custom domain and the edge caching of the pointer and the files have been exercised only by tests of the runtime logic with fake fetches. They have not been run inside a real snippet.

## Choosing a mode

The mode is stored in the track and is chosen when you create it. A failed setup never switches the track to the other mode on its own; it reports the problem and waits.

The create form shows which modes a zone allows and why another does not: the zone plan (Snippets need a paid plan), the token's permissions, a missing public origin, or a zone that belongs to another account. A zone being listed does not by itself make a mode available; write permission is checked when the change is applied. The suggested mode is Snippet for a zone that supports it and Worker otherwise.

| Pick Worker mode when                                                           | Pick Snippet mode when                                                            |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| The zone is on Free                                                             | The zone is on Pro or higher                                                      |
| A switch must be visible everywhere immediately                                 | A switch may take up to `pointerTtlSeconds` (default 60 s) to reach all locations |
| The bucket must not be public                                                   | You accept that the bucket has a public custom domain (see below)                 |
| You want the Worker, not the origin, to evaluate conditional and range requests | You want delivery to keep working without the Worker, D1 and the API token        |
| Traffic is low enough for the Workers request quota                             | Traffic would use the Workers quota and you prefer edge caching                   |

Snippet mode needs `BUCKETS.<binding>.publicOrigin`: an HTTPS custom domain of the bucket in a zone of the same account. Not `r2.dev`. That has consequences:

- Everything in a bucket with a public origin is readable by anyone who knows the key. That includes versions that are not finalized and the files of other tracks in the same bucket.
- r-trax never serves a track on the origin hostname, and a track cannot use it.
- HTML and JSON are not cached by an R2 custom domain unless a Cache Rule says so. See [Caching by mode](#caching-by-mode).

Setup is described in [install.md](install.md).

## Creating a track

Creating or changing a track follows the same steps; the work is split into short steps so that a limit on one request never loses progress.

1. **Validate** (`POST /tracks/validate`, read-only, also used by the form). It reports the pointer key, how a stable and a pinned URL map to a storage key, the mode's availability, conflicts, and the Cloudflare changes that would be made. Nothing is changed.
2. **Save the intent.** The desired configuration and its revision are written to D1 and an operation is created. A repeat with the same `Idempotency-Key` returns the same operation.
3. **Apply.** Worker mode creates or reuses the Workers Routes. Snippet mode uploads the snippet and writes the rule list with only this track's rule changed.
4. **Read back.** r-trax re-reads what it wrote and compares it with what it intended.
5. **Check.** A control request is sent to a pinned URL of a version that does not exist, with `X-Rtrax-Probe`, and the track marker in the answer shows that the request reached this track. If the admin hostname is in the same zone in Worker mode, the control request is skipped.

An empty track can be set up before its first version exists. The stable URL answers `503` until the first activation.

| Route status          | Meaning                                                                                                                                                                                                               |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending`, `applying` | The change is saved or in progress                                                                                                                                                                                    |
| `propagating`         | Cloudflare accepted the change; the control request has not confirmed it yet. In Worker mode the route table may take about `ROUTE_CACHE_SECONDS` to reach every instance.                                            |
| `verified`            | The control request reached this track                                                                                                                                                                                |
| `accepted`            | Applied and read back, but the control request could not confirm it (the check is skipped, the origin cannot be compared yet, or the request did not return the marker). The track is usable; check the URL yourself. |
| `error`               | Setup stopped with a reason: a permission, plan, quota or conflict problem, or an unavailable Cloudflare API                                                                                                          |
| `uncertain`           | A write was sent and its result is not known                                                                                                                                                                          |
| `drift`               | A Cloudflare object that r-trax manages was changed outside r-trax                                                                                                                                                    |
| `disabled`            | The track has no public route                                                                                                                                                                                         |

A track is "ready" when its status is `accepted` or `verified` and the applied revision equals the saved one.

## When setup stops half-way

Setup is resumable. If the snippet was uploaded but the rule was not written, the track stays in `error` with the last confirmed action recorded, and its previous live configuration (if any) keeps serving. If a write was sent but its result is unknown, the track is `uncertain`: the next run re-reads the real state first and never replays an old rule list blindly. A `429` or a network timeout is reported as such and retried later.

To continue, call `POST /tracks/{t}/reconcile`, or `POST /operations/{id}/continue` for a running operation. Reconcile re-reads Cloudflare and safely finishes an unfinished application of the track's own revision. r-trax does not process anything in the background; a client or the UI drives the steps. See [api.md](api.md) for operations.

## Drift and conflicts

- **Objects edited in the dashboard.** If a snippet's code, a rule or a route that r-trax manages differs from what it last applied, the track is `drift` and r-trax stops. It overwrites only on an explicit reconcile with `overwriteDrift: true`.
- **A foreign object with a managed name.** A snippet named like a managed one that r-trax has no record of creating is a conflict, even if its code looks the same. Delete it or choose another hostname or mount.
- **Other rules in the zone.** r-trax reads the full ordered rule list, changes only its own track's rule, keeps the relative order of the others, and writes the full list back (the Snippets API replaces the whole list). Cloudflare offers no atomic or conditional update, so r-trax serialises its own changes per zone and re-reads before writing, but it cannot protect against someone editing the same list at the same moment. Check the result after a change if others edit rules in the same zone.
- **Quota.** Before writing, r-trax compares the number of snippets (or routes) in the zone with the plan's limit and stops with a quota problem instead of failing in the middle.

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: in a zone that already has snippet rules, create a Snippet-mode track and confirm in the dashboard that your existing rules are still there in the same order, and that the new rule is enabled.

## Changing a track

| Change                                                                  | What happens                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Rename                                                                  | Only the display name changes. No URL, no Cloudflare object.                                                                                                                                                                                                                                           |
| Move hostname, mount or zone in Snippet mode                            | The new snippet and rule are made first, then the old ones are removed (make before break). A same-zone move needs one free snippet slot for a moment.                                                                                                                                                 |
| Only index file, pointer TTL or origin changed (Snippet mode)           | The code is updated in place and is live as soon as Cloudflare accepts it.                                                                                                                                                                                                                             |
| Suffix or `stripSuffix` changed (Snippet mode, same hostname and mount) | Refused. Disable the track, then enable it with the new suffix (a short outage).                                                                                                                                                                                                                       |
| Route change in Worker mode                                             | New routes are created, the track switches over (each Worker instance within about `ROUTE_CACHE_SECONDS`), then the old routes are released after that wait.                                                                                                                                           |
| Mode switch                                                             | Allowed in one change. Worker to Snippet: the snippet answers as soon as the rule is in place. Snippet to Worker: routes are created first and the snippet and rule are removed only after the route-table wait, so one of the two always answers.                                                     |
| Storage (binding, prefix, pointer file) or `pinnedPaths`                | Fixed once the track has a version that is not aborted. Create a new track instead.                                                                                                                                                                                                                    |
| Disable                                                                 | Removes only this track's public binding: its rule and snippet, and routes whose last user it is. No file and no pointer is touched. On a route that stays (shared with another suffix track or created by you), Worker instances may keep serving the disabled track for up to `ROUTE_CACHE_SECONDS`. |
| Enable                                                                  | Full validation and application, as for a new track                                                                                                                                                                                                                                                    |

Moving one public URL from one track to another is two explicit steps: disable (or move) the old track, wait until its live route is released, then create or edit the new one. The second step is refused while the first track's route still overlaps. There is an outage between the two; check the new track on a temporary hostname first.

**Upgrading installed snippets.** After you deploy a new version of r-trax, the code it would generate may differ from what is installed. Nothing re-applies it automatically. A Snippet-mode track whose installed package differs from the current generation is reported as having an outdated template; `reconcile` installs the new package, and only when the installed code is exactly what r-trax last applied. Any edit of the shared runtime files changes the package, including formatting.

## Mode differences

| Aspect                                                                            | Worker mode                                                | Snippet mode                                                             |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------ |
| Route table                                                                       | In D1, copy in memory up to `ROUTE_CACHE_SECONDS`          | Embedded in the snippet; a change needs an apply                         |
| Pointer freshness                                                                 | Read on every request: a switch is immediate               | Cached at the edge up to `pointerTtlSeconds` per location                |
| Files                                                                             | Read through the binding on every request, no cache        | Fetched from the R2 custom domain and cached at the edge for one day     |
| Conditional and range requests                                                    | Evaluated by the Worker                                    | Evaluated by the R2 origin; multi-range handling is the origin's         |
| Hostname with no track                                                            | `404`                                                      | Not applicable (the snippet does not run)                                |
| Path not owned on a served hostname                                               | `404` (known gap; intended: pass through)                  | Passed on once to the zone's normal handling                             |
| Needs at request time                                                             | Worker quota, D1 (to refresh the route table), R2 binding  | The R2 custom domain only                                                |
| After the Worker, D1 or the API token is lost                                     | Delivery stops                                             | Delivery keeps working while R2 and the custom domain are up             |
| Costs of an uncached stable request                                               | 1 Worker request, 2 R2 read operations                     | 1 snippet run, up to 2 R2 read operations (none when both are edge hits) |
| Bare mount with a query (`/config?x=1`)                                           | Not routed to the Worker (exact route): the origin answers | `308` to `/config/?x=1`                                                  |
| Statuses, error bodies, `Cache-Control`, CORS, URL resolution for routed requests | Identical                                                  | Identical                                                                |

### Caching by mode

The browser-facing `Cache-Control` is the same in both modes ([Caching per link kind](#caching-per-link-kind)). The difference is the edge.

**Worker mode** caches nothing: every request reads R2.

**Snippet mode** asks the edge to cache with explicit options:

- The pointer is cached per location for `pointerTtlSeconds` (default 60, up to 86400). After an activation a location can serve the previous version for at most that long. The activation API reports the write and the propagation separately. `0` and every non-2xx answer expire at once, so a missing pointer or an origin error is never held.
- Version files are cached for one day under the origin URL. That URL contains the origin, prefix, version and full path, so version A's response is never served for version B. Errors are not cached. The query string is not part of the cache key, so all queries share one entry. Objects larger than the plan's cacheable size are streamed uncached.
- If you delete or replace objects outside r-trax, purge the cache of the origin hostname by hand; nothing else removes a cached copy.

If Cloudflare ignores these options inside snippets, the origin zone's own rules apply: an R2 custom domain does not cache HTML or JSON unless a Cache Rule says so, and caches files with default-cached extensions for about two hours. A pointer file with an extension (such as `current.csv`) would then be cached for that long whatever `pointerTtlSeconds` says. Validation therefore warns when a Snippet-mode track's pointer file name has an extension; use a name without one, such as `release`.

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: on a Snippet-mode track activate a different version, then request the stable URL repeatedly and confirm it changes within `pointerTtlSeconds`.

## Hostnames r-trax never serves

A track cannot be created on the admin hostname or on the hostname of any bucket's `publicOrigin`. While `ADMIN_HOSTNAME` is empty, every `*.workers.dev` hostname of the Worker is the admin hostname; once it is set, only that hostname is, and the workers.dev address goes to public delivery. Preview URLs are disabled. Any other hostname that is not the admin hostname falls to public delivery, which answers `404` when no track matches.

There is no exclusion list in v1. To keep a sub-path of a track's mount away from r-trax:

- In Worker mode, add a Workers Route of your own with no Worker for that more specific pattern. Cloudflare picks the most specific route.
- In Snippet mode this is not possible from r-trax. Editing the managed rule's expression to exclude a path is reported as drift. Use a narrower mount or a different hostname.

## Origin check in Snippet mode

Before a Snippet-mode track is applied, r-trax checks that the bucket's `publicOrigin` really serves the bucket it is bound to. It reads the pointer key through the binding and requests the same key from the origin: the status must be `200` and the ETag equal. A mismatch, an unreachable origin or any other status stops setup with `origin_mismatch`; fix `BUCKETS.<binding>.publicOrigin` or the bucket's custom domain, then reconcile.

Before the first activation there is no pointer to compare. If the pointer does not exist and the origin answers `404`, the check is reported as unverified, not as a failure, and the track is shown as applied but not verified. Run the check again (reconcile) after the first activation.

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: after the first activation of a Snippet-mode track, reconcile it and confirm the check passes against your real custom domain.

## What has not been verified

Verified live on 2026-12-02, against a real R2 bucket: presigned single and multipart uploads (no overwrite, signed headers, tamper rejection); see [publishing.md](publishing.md). Nothing in this page about Cloudflare Snippets, Workers Routes or Access has been run against live Cloudflare.

| Area                                                                                                              | Evidence today                                                          |
| ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Creating and updating Snippets and rules through the API (payloads, rule order, `enabled`, name length)           | Mocked API only                                                         |
| The snippet runtime inside Cloudflare: subrequest counting, errors 1201 and 1202, fetches to the R2 custom domain | Local tests with fake fetches                                           |
| Edge caching of the pointer and files from a snippet, and the pointer TTL                                         | None; relies on cache options whose support in Snippets is undocumented |
| Workers Routes created through the API (conflicts, error codes, cross-account zones)                              | Mocked API only                                                         |
| Plan and capability detection (Free versus paid)                                                                  | Mocked API only                                                         |
| The origin check against a real custom domain                                                                     | Mocked                                                                  |
| `Content-Length` on `HEAD` responses at the edge                                                                  | Local runtime only                                                      |
| CPU time of a public request on Workers Free                                                                      | Estimate, not measured                                                  |

The full list, with the manual checks to run, is in [verification.md](verification.md).

## See also

- [concepts.md](concepts.md): tracks, versions, pointer, path and version id rules, conflicts
- [install.md](install.md): bindings, `BUCKETS` and `publicOrigin`, the Cloudflare token, DNS prerequisites, `ROUTE_CACHE_SECONDS`
- [publishing.md](publishing.md): create, upload, finalize, activate, roll back
- [limits.md](limits.md): r-trax and Cloudflare limits and costs
- [api.md](api.md): operations, `reconcile`, errors
- [verification.md](verification.md): verification status and manual checks
