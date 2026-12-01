# Concepts

This page defines the vocabulary of r-trax and the rules behind it: what a track is, what a version is, how the pointer decides what is public, and which names and paths are accepted. How a public URL is resolved and answered is in [delivery.md](delivery.md).

## What r-trax does and does not do

r-trax is one self-hosted Cloudflare Worker (admin UI, HTTP API and, in Worker mode, public delivery) with a D1 database and R2 buckets that you own. It publishes immutable sets of static files under a stable URL, keeps the earlier sets, and switches the served set by writing one small object.

It handles any static content the same way: sites, JSON configuration, bundles, documentation, arbitrary binaries. It never reads or rewrites file contents.

| It does                                                            | It does not                                                                                                                         |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Store versions as plain objects in your R2 buckets                 | Copy or move files on activation or rollback. Activation writes one pointer object.                                                 |
| Issue short-lived presigned upload URLs so files go straight to R2 | Proxy upload bytes through the Worker                                                                                               |
| Serve a stable URL and a permanent URL per version                 | Rewrite HTML, JavaScript or configuration files                                                                                     |
| Create the Workers Routes or the Snippet and rule a track needs    | Create DNS records, deploy itself, or create your Cloudflare API token                                                              |
| Keep a history of configuration changes and switches               | Delete the files of finished or aborted versions                                                                                    |
| Accept Cloudflare Access service tokens for CI and bots            | Ship a CLI, an MCP server, content editors, hosting for other accounts, other S3 providers, or forms for billing or foreign secrets |

Everything is driven through the HTTP API. The admin UI uses the same API. See [api.md](api.md) and [publishing.md](publishing.md).

## Vocabulary

| Term               | Meaning                                                                                                                                                                           |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Track              | Links a place in storage (bucket binding, prefix, pointer file) to a public rule (hostname, mount, optional suffix) and a delivery setting. One track serves one kind of content. |
| Version            | An immutable set of files of one track, identified by a version id. It lives under `<prefix><version id>/` in the bucket.                                                         |
| Pointer            | One small object, `<prefix><pointer file>`, whose content is the id of the version that the stable URL serves.                                                                    |
| Mount              | The URL path prefix a track owns on its hostname, for example `/config/`. It starts and ends with `/`.                                                                            |
| Suffix             | An optional literal ending that a request path must have, for example `.live`.                                                                                                    |
| Stable URL (alias) | The URL of the track itself, for example `https://cdn.example.org/config/shop.json`. It serves whatever version the pointer names now.                                            |
| Pinned URL         | A URL that names one version and never reads the pointer, for example `https://cdn.example.org/config/~v/v7/shop.json`.                                                           |
| Activation         | Writing a version id into the pointer. Rollback is the same operation with an earlier ready version.                                                                              |
| Environment        | A name you give a track. Nothing more (see below).                                                                                                                                |

### Environments are labels

r-trax has no built-in order such as dev, stage, prod. An "environment" is a track whose id or display name says so, for example `stable` and `preview`. Each track has its own prefix and pointer, so each can be activated and rolled back independently, and can sit on a different hostname.

There is no promote operation. To release the same files to two tracks, publish them to both (a CI job can run the same upload twice). Nothing prevents one hostname from serving several tracks on different mounts.

## Track fields

A track is stored as one configuration object plus a revision number. A change must quote the current revision, so two editors cannot overwrite each other silently.

| Field                        | Meaning                                                                                                                               | Can it change later                                                                                                                               |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                         | 1 to 32 characters, `a-z`, `0-9`, `_`, `-`, starting with a letter or digit. A short random id is generated when you do not give one. | No                                                                                                                                                |
| `name`                       | Display name, 1 to 100 characters. It changes no URL and no Cloudflare object.                                                        | Yes, at any time. Two concurrent renames both succeed and the last one wins (known gap).                                                          |
| `storage.binding`            | Name of the R2 binding in `wrangler.jsonc`. Several tracks may use one binding.                                                       | Only until the track has a version that is not aborted                                                                                            |
| `storage.prefix`             | Folder inside the bucket, ending with `/`, such as `site/prod/`. Empty is allowed. At most 512 bytes.                                 | Same as above                                                                                                                                     |
| `storage.pointerFile`        | One file name inside the prefix, such as `release` or `current.txt`. At most 128 bytes. The extension does not change the format.     | Same as above                                                                                                                                     |
| `route.zoneId`               | The Cloudflare zone of the hostname                                                                                                   | Yes (a move)                                                                                                                                      |
| `route.hostname`             | Exact hostname, lower case. No wildcard, port or path.                                                                                | Yes (a move)                                                                                                                                      |
| `route.mount`                | `/` or folders ending with `/`. Segments use `A-Z a-z 0-9 . _ ~ -`; `.`, `..` and `~v` are not allowed. At most 256 characters.       | Yes (a move)                                                                                                                                      |
| `route.suffix`               | Empty, or 1 to 64 characters of `A-Z a-z 0-9 . _ ~ -`                                                                                 | Yes. In Snippet mode the suffix cannot change in place on an unchanged hostname and mount: disable the track, then enable it with the new suffix. |
| `route.stripSuffix`          | With a suffix: `true` (default) removes the suffix before the file lookup. `false` keeps it, so the stored file name ends with it.    | Same as `route.suffix`                                                                                                                            |
| `delivery.mode`              | `worker` or `snippet`. Stored explicitly; a failed setup never falls back to the other mode.                                          | Yes, in one change                                                                                                                                |
| `delivery.pointerTtlSeconds` | 0 to 86400, default 60. Used only in Snippet mode.                                                                                    | Yes                                                                                                                                               |
| `delivery.indexFile`         | A file name appended to paths that end in `/`, or `null` (default) for none                                                           | Yes                                                                                                                                               |
| `delivery.pinnedPaths`       | `tagged` (default) or `numeric`: the shape of pinned URLs                                                                             | Only until the track has a version that is not aborted                                                                                            |
| `enabled`                    | Whether the track has a public route                                                                                                  | Yes (disable and enable)                                                                                                                          |

Besides the configuration, D1 keeps for each track the last observed pointer value, its ETag, a revision counter of pointer writes, and the Cloudflare objects the track owns. Moves, mode switches and disabling are described in [delivery.md](delivery.md#changing-a-track).

## Example tracks and bucket layout

The four tracks below show the range. Hostnames are placeholders under `example.org`.

| Track           | Binding and prefix        | Pointer                  | Stable URL                                   | Object while that version is active           |
| --------------- | ------------------------- | ------------------------ | -------------------------------------------- | --------------------------------------------- |
| Website stable  | `R2_WEB`, `site/prod/`    | `release` holds `122`    | `https://www.example.org/`                   | `site/prod/122/index.html`                    |
| Website preview | `R2_WEB`, `site/preview/` | `release` holds `123`    | `https://preview.example.org/`               | `site/preview/123/index.html`                 |
| Settings        | `R2_CONFIG`, `site/prod/` | `current.txt` holds `v7` | `https://cdn.example.org/config/shop.json`   | `site/prod/v7/shop.json`                      |
| Bundles         | `R2_WEB`, `mobile/`       | `active` holds `b14`     | `https://cdn.example.org/files/ui.pack.live` | `mobile/b14/ui.pack` (suffix `.live` removed) |

How they are configured:

| Track           | Mount      | Suffix  | Index file   | Pinned paths |
| --------------- | ---------- | ------- | ------------ | ------------ |
| Website stable  | `/`        | none    | `index.html` | `tagged`     |
| Website preview | `/`        | none    | `index.html` | `tagged`     |
| Settings        | `/config/` | none    | none         | `tagged`     |
| Bundles         | `/files/`  | `.live` | none         | `tagged`     |

The first track as it looks inside its bucket:

```text
site/prod/
  release                 # text: 122
  121/index.html
  121/assets/app.js
  122/index.html
  122/assets/app.js
```

The stable URL `https://www.example.org/assets/app.js` serves `site/prod/122/assets/app.js`. The URL `https://www.example.org/~v/121/assets/app.js` serves `site/prod/121/assets/app.js` whatever the pointer says.

The same prefix `site/prod/` appears in two buckets (`R2_WEB` and `R2_CONFIG`). That is allowed; see [Conflicts](#conflicts).

## The pointer is the source of truth

The stable URL serves the version named in the pointer object. Nothing else decides it.

- **Content.** r-trax writes the bare version id, for example `122`, as `text/plain`, with the id of the activating operation in the object's custom metadata. Readers accept the id with surrounding ASCII whitespace, at most 256 characters, and require it to be a valid version id that is not the pointer file's own name. Anything else is not served: the stable URL answers `503`. The rules are in [delivery.md](delivery.md#pointer-validation).
- **D1 keeps history and the last observation**, not the truth. Activation reads the real pointer from R2 and compares it with what the caller expected, using the service revision and the object's ETag from `GET /tracks/{t}/current`. A stale caller gets a conflict and the current state. The very first activation expects no pointer.
- **Outside edits are shown, not overwritten.** If someone writes the pointer directly in R2 or the dashboard, the next read reports the real value, records the change in the history with an external actor (the author stays unknown), and reports `source: "external"` with `drift: true`. r-trax does not revert it. A client holding an old revision cannot overwrite the outside change either.
- **Activation moves no files.** Rollback and roll-forward write the same single object, so they are as fast for a 1 MB version as for a 10 GB one.

Writing the pointer is not the same as everyone seeing it. In Worker mode it is visible at once. In Snippet mode a location can serve the previous version for up to `pointerTtlSeconds` after the write. See [Caching per link kind](delivery.md#caching-per-link-kind).

## Components and the three sources of authority

| Component         | Role                                                                                                                   |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Worker            | Serves the admin UI and the API, signs uploads, talks to the Cloudflare API, and in Worker mode serves public requests |
| D1                | Tracks, versions, registered file paths, upload sessions, operations, history, users                                   |
| R2                | The files of every version and the pointers, in buckets you bind to the Worker                                         |
| Snippets          | Optional public delivery on a zone whose plan supports them; the snippet needs no D1 and no Worker                     |
| Cloudflare Access | The only login. It protects the admin hostname; the Worker verifies the Access token itself on every request.          |

Three independent things grant power. None implies another:

- **Bindings** decide which buckets the Worker can use. Choosing a zone does not add a bucket, and typing a bucket name in a request does not give access to it.
- **The Cloudflare API token**, stored only as the Worker secret `CF_API_TOKEN`, decides which zones, DNS records, Workers Routes and Snippets r-trax can read and change. A zone that is listed is not necessarily a zone that can be changed.
- **R2 S3 credentials**, stored as Worker secrets, let the Worker sign upload URLs. A binding can read and write objects but cannot sign S3 URLs.

The admin UI never accepts these secrets. The Cloudflare token is created in the Cloudflare dashboard and stored with `wrangler secret put`. Setup is in [install.md](install.md); sign-in, users and service tokens are in [access.md](access.md).

## Version ids

| Rule           | Detail                                                                                                                             |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Grammar        | 1 to 64 characters from `A-Z a-z 0-9 . _ -`, first character a letter or digit. A single URL segment.                              |
| Case           | Case-sensitive: `V7` and `v7` are different versions.                                                                              |
| Reserved       | An id equal to the track's pointer file name is refused, so the pointer can never be addressed as a version.                       |
| Numeric tracks | With `pinnedPaths: "numeric"` an id must be digits only. `007` and `7` are different ids.                                          |
| Never reused   | An id that has been used is refused, whatever the state of that version, and so is an id under whose prefix objects already exist. |

You may supply your own id or let r-trax generate one. A generated id on a `tagged` track looks like `20261202-143015-k3m9` (UTC date, time, four random characters). On a `numeric` track it is the highest existing numeric id (or numeric pointer value) plus one.

## File paths

A file path is the relative path inside a version, for example `assets/app.js`. It can contain folders, spaces and any well-formed Unicode text. r-trax stores it byte for byte: no Unicode normalisation (`é` as one character and as `e` plus a combining accent are two different files), no case folding.

Paths are checked when files are registered, in this order. The first failure is reported as the reason.

| Reason              | Rejected when                                                                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `empty`             | The path is empty                                                                                                                                                   |
| `malformed_unicode` | It contains an unpaired surrogate                                                                                                                                   |
| `control_char`      | It contains a control character (U+0000 to U+001F, U+007F)                                                                                                          |
| `backslash`         | It contains `\`                                                                                                                                                     |
| `absolute`          | It starts with `/`                                                                                                                                                  |
| `trailing_slash`    | It ends with `/`                                                                                                                                                    |
| `empty_segment`     | It contains `//`                                                                                                                                                    |
| `dot_segment`       | A segment is `.` or `..`                                                                                                                                            |
| `encoded_separator` | It contains the text `%2f`, `%5c`, `%2e` or `%00` to `%1f` or `%7f`, in any case, which an intermediary might decode into a separator, a dot or a control character |
| `reserved_segment`  | The first segment is `~v`, or, on a `numeric` track, is all digits                                                                                                  |
| `too_long`          | The full object key `<prefix><version>/<path>` exceeds 1024 UTF-8 bytes                                                                                             |

These paths are accepted: `index.html`, `.well-known/security.txt`, `docs/Руководство.pdf`, `my file (1).txt`, `100%.txt`, `a+b&c=d.txt`, `q?x#y.txt`, `a%20b` (the literal text, not an escape), `x/~v/y`. A name such as `2024/report.pdf` is accepted on a `tagged` track but would be reserved on a `numeric` one, which is why `pinnedPaths` cannot change after the first version.

One encoding is used everywhere: the path is percent-encoded per segment (a space is `%20`, `+` is `%2B`, `%` is `%25`) in public URLs, upload URLs and origin URLs, and decoded exactly once when a request arrives. `/files/a%2520b` therefore means the file named `a%20b`.

Upload keys always have the form `<prefix><version id>/<path>`, and no version id equals the pointer file name, so the pointer cannot be written through an upload URL.

## Conflicts

r-trax refuses a configuration that could let one track change another's files or answer another's requests. The checks run when you validate, create or edit a track, and again atomically when the change is saved.

**Storage.** Compared by physical bucket (account, jurisdiction and bucket name), not by binding name, so binding the same bucket twice does not hide a clash.

| Case                                                                                                   | Allowed |
| ------------------------------------------------------------------------------------------------------ | ------- |
| Same bucket, equal prefix                                                                              | No      |
| Same bucket, one prefix inside another (`site/` and `site/prod/`; an empty prefix overlaps everything) | No      |
| Same bucket, siblings (`site/prod/` and `site/preview/`, or `site/prod/` and `site/production/`)       | Yes     |
| Different buckets, equal prefix                                                                        | Yes     |

Storage checks include disabled tracks. If a binding is later pointed at a different bucket, the tracks created on it report a bucket mismatch until you fix the binding.

**Routes.** Two enabled tracks conflict when they are on the same hostname, one mount is the same as or inside the other, and the suffix conditions can match the same path: at least one suffix is empty, or one suffix ends with the other. A track that is being moved or disabled keeps blocking its old route until Cloudflare has released it.

| Existing track           | New track                    | Allowed                                  |
| ------------------------ | ---------------------------- | ---------------------------------------- |
| `/config/`               | `/files/`                    | Yes (different mounts)                   |
| `/config/`               | `/configuration/`            | Yes (mounts match on a whole segment)    |
| `/files/` suffix `.live` | `/files/` suffix `.json`     | Yes (neither suffix ends with the other) |
| `/files/` no suffix      | `/files/` suffix `.live`     | No (the empty suffix matches every path) |
| `/` no suffix            | `/config/` no suffix         | No (the root mount owns the whole host)  |
| `/a/`                    | `/a/b/`                      | No (nested mounts)                       |
| `/files/` suffix `.json` | `/files/` suffix `.min.json` | No (`.min.json` ends with `.json`)       |

A track cannot use the admin hostname or the hostname of any bucket's `publicOrigin`.

## Version states

| State       | Meaning                                                                                                                                                                                              |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `uploading` | The version exists. Paths can still be registered and files uploaded.                                                                                                                                |
| `verifying` | Finalize was requested. The set of paths is frozen and every object is checked for existence and size (no checksums). A failed check stays here with the reasons and whether a re-upload is allowed. |
| `ready`     | Every file is verified. The version can be activated, now or after later rollbacks. It keeps this state for good.                                                                                    |
| `aborted`   | The version was abandoned, or an import found nothing servable. Open multipart uploads are cancelled; the files already in the bucket are kept.                                                      |

A version also has an origin, `uploaded` (through r-trax) or `imported` (an existing prefix registered after the fact). Being active is a property of the pointer, not a state: rolling back does not change any version's state. The steps are in [publishing.md](publishing.md).

## See also

- [delivery.md](delivery.md): URL resolution, status codes, caching, Worker and Snippet modes
- [publishing.md](publishing.md): create, upload, finalize, activate, roll back
- [install.md](install.md): bindings, secrets, token, Access
- [access.md](access.md): sign-in, users, service tokens
- [api.md](api.md): conventions, errors
