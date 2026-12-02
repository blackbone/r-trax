# Publishing

This page covers the life of a version from first upload to rollback: reserve a version, register and upload files, finalize, check, activate, roll back, abort or import, and how to retry each step safely. The examples use `curl` against the HTTP API; the admin UI does the same calls. For API conventions and the error table see [api](./api.md); for a ready-made script and CI example see [ci](./ci.md).

## The flow in six lines

1. Reserve a version: `POST /tracks/{t}/versions`.
2. Register files and get upload instructions: `POST …/uploads` (batches).
3. Upload each file straight to R2 with its presigned URL; large files go in parts and are completed with `POST …/complete`.
4. Finalize: `POST …/finalize` freezes the file set and checks it against the bucket. The version becomes `ready`.
5. Check the version through its own link, before anybody is sent to it.
6. Activate: `POST /tracks/{t}/activations` writes the pointer object. The stable URL now serves the version. Rolling back is the same call with an older version.

Only step 6 changes what visitors see. Everything before it only adds files under a version prefix that nothing serves by default.

## Before you start

You need:

- the track id (`GET /tracks` lists the tracks you can read) and its delivery already set up; see [delivery](./delivery.md);
- the API base URL and credentials: an Access service token for scripts, or the admin UI for a person; see [api](./api.md#authentication);
- permissions: `upload` to create versions, upload, finalize and abort; `activate` to switch; `read` to look. A service token has all of them. Importing needs an administrator.

The examples use this preamble, track id `website`, and public hostname `cdn.example.org`:

```sh
export RTRAX=https://r-trax.<subdomain>.workers.dev/api/v1
export CF_ACCESS_CLIENT_ID=…  CF_ACCESS_CLIENT_SECRET=…          # Access service token
rtrax() { curl -fsS -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
               -H 'Content-Type: application/json' "$@"; }
T=website
```

## Version lifecycle

| State       | Meaning                                                                                                                                                                                                | Leaves the state by                        |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------ |
| `uploading` | Reserved. Files can be registered and uploaded.                                                                                                                                                        | finalize, abort                            |
| `verifying` | Finalize started: the file set is frozen and being checked. After a failed check the version stays here with `verifyError`. An imported version is `verifying` while its objects are being registered. | finalize (again), abort; import completion |
| `ready`     | Verified. Immutable. Can be activated.                                                                                                                                                                 | never (cannot be aborted or changed)       |
| `aborted`   | Given up. Uploaded files stay in the bucket.                                                                                                                                                           | never                                      |

Other facts:

- `origin` is `uploaded` (created through the API or UI) or `imported` (registered from existing objects, see [Import](#import-existing-objects)).
- `active: true` marks the version the pointer currently names. An active version cannot be aborted.
- Version ids are never reused on a track, even after an abort.
- A version's files live under `<storage prefix><version id>/<path>` in the bucket; the pointer is the single object `<storage prefix><pointer file>` whose body is the version id. See [concepts](./concepts.md).

## Create a version

```sh
rtrax -X POST "$RTRAX/tracks/$T/versions" -H "Idempotency-Key: $(uuidgen)" -d '{}'
```

```json
{
	"version": {
		"trackId": "website",
		"id": "20261202-101500-3k9f",
		"state": "uploading",
		"origin": "uploaded",
		"active": false,
		"fileCount": null,
		"totalBytes": null,
		"urls": {
			"stableTemplate": "https://cdn.example.org/site/{path}",
			"pinnedTemplate": "https://cdn.example.org/site/~v/20261202-101500-3k9f/{path}",
			"baseUrl": "https://cdn.example.org/site/~v/20261202-101500-3k9f/",
			"previewUrl": null
		}
	}
}
```

- With an empty body the server generates the id (`YYYYMMDD-HHMMSS-xxxx`, UTC). On a track with numeric pinned paths it is the next number after the highest one used.
- To choose the id, send `{"version":"2026.12.1"}`. Rules: 1 to 64 characters of `A-Z a-z 0-9 . _ -`, starting with a letter or digit, and different from the track's pointer file name. On a numeric-pinned track the id must be digits only. Otherwise `invalid_version_id`.
- An id that was used before is `version_exists` (`reason: id_used`); so is an id whose prefix already holds objects in the bucket (`objects_exist`). In the second case either choose another id or [import](#import-existing-objects) the objects.
- Send an `Idempotency-Key`. Without it, a lost response followed by a retry creates a second version when the id is generated.

## Register files and get upload URLs

Register files in batches. The server checks every path and its metadata, records the file set of the version, and returns one instruction per file in the same order.

First read the limits that apply to your deployment:

```sh
rtrax "$RTRAX/me" | jq .limits
# { "urlsPerRequest": 25, "singleMaxBytes": 536870912, "partBytes": 67108864, "urlTtlSeconds": 900 }
```

(The numbers shown are the defaults; see [limits](./limits.md).) A request may carry at most `urlsPerRequest` files, otherwise `invalid_request` with `details.max`.

```sh
V=20261202-101500-3k9f
rtrax -X POST "$RTRAX/tracks/$T/versions/$V/uploads" -d '{
  "files": [
    { "path": "index.html",     "size": 1234,  "contentType": "text/html; charset=utf-8" },
    { "path": "assets/app.css", "size": 20480, "contentType": "text/css; charset=utf-8",
      "contentLanguage": "en" }
  ]
}'
```

Request fields per file (unknown fields are rejected):

| Field                                                                      | Required | Notes                                                           |
| -------------------------------------------------------------------------- | -------- | --------------------------------------------------------------- |
| `path`                                                                     | yes      | Relative path inside the version; see [File paths](#file-paths) |
| `size`                                                                     | yes      | Exact size in bytes (0 is allowed)                              |
| `contentType`                                                              | yes      | `type/subtype` with optional parameters                         |
| `cacheControl`, `contentEncoding`, `contentDisposition`, `contentLanguage` | no       | Stored on the object                                            |

The response has an item for every file:

```json
{
	"items": [
		{
			"path": "index.html",
			"status": "pending",
			"mode": "single",
			"method": "PUT",
			"url": "https://<account>.r2.cloudflarestorage.com/<bucket>/site/20261202-101500-3k9f/index.html?X-Amz-…",
			"headers": {
				"If-None-Match": "*",
				"Content-Type": "text/html; charset=utf-8",
				"Content-Length": "1234"
			},
			"expiresAt": "2026-12-02T10:30:00.000Z"
		},
		{ "path": "assets/app.css", "status": "uploaded", "mode": "single" }
	]
}
```

| Item                                 | Meaning                                                                                                                                             |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status: pending`, `mode: single`    | Send one PUT to `url` with exactly the returned `headers` before `expiresAt`.                                                                       |
| `status: pending`, `mode: multipart` | The file is larger than `singleMaxBytes`: upload it in parts, see [Large files](#large-files). The item has `uploadId`, `partSize` and `partCount`. |
| `status: uploaded`                   | The object is already in the bucket with the registered size. Nothing to send.                                                                      |

Registration is repeatable. Sending the same path again with the same size and metadata returns a fresh URL for a file that is not in the bucket yet, `uploaded` for one that is, and the same multipart item for a large file. Sending the same path with a different size or metadata is `file_conflict`. Registering is allowed only while the version is `uploading` (or `verifying` for paths registered before); a new path after finalize is `upload_set_closed`.

### File paths

Paths are used byte for byte: r-trax does not normalise Unicode, case or separators. A path is rejected with `invalid_path` (`details.reason`) when it:

- is empty (`empty`), has malformed Unicode (`malformed_unicode`), or has control characters (`control_char`);
- contains a backslash (`backslash`), starts with `/` (`absolute`), ends with `/` (`trailing_slash`) or has an empty segment, `//` (`empty_segment`);
- has a `.` or `..` segment (`dot_segment`);
- contains an encoded separator or control byte such as `%2f`, `%5c`, `%2e`, `%00` to `%1f`, `%7f`, in any case (`encoded_separator`);
- starts with the reserved segment `~v` on a track with tagged pinned paths, or with an all-digit segment on a track with numeric pinned paths (`reserved_segment`);
- makes the full object key longer than 1024 bytes (`too_long`).

A path may appear only once per request (`invalid_request`). A path that cannot be addressed under the track's route is still accepted and stored, but gets no public link: `GET …/files` shows `null` for its `urls.pinned` or `urls.stable`. See [concepts](./concepts.md).

### Content type and other metadata

- `contentType` must be printable ASCII of the form `type/subtype` optionally followed by `; parameters`, at most 255 characters. The other metadata fields must be printable ASCII, at most 1024 characters. Otherwise `unsupported_metadata`.
- Set the content type yourself. r-trax does not guess it from the extension. A wrong type reaches visitors: a stylesheet stored as `text/plain` is usually ignored by browsers.
- Delivery sends the stored `Content-Type`, `Content-Encoding`, `Content-Language` and `Content-Disposition`. It does **not** send a stored `Cache-Control`: caching depends only on the kind of link (see [delivery](./delivery.md)). Storing `cacheControl` is allowed but does not change public responses.

## Upload a file

Send the bytes with the URL and headers exactly as returned:

```sh
curl -fsS -X PUT --upload-file dist/index.html \
  -H 'If-None-Match: *' \
  -H 'Content-Type: text/html; charset=utf-8' \
  -H 'Content-Length: 1234' \
  'https://<account>.r2.cloudflarestorage.com/<bucket>/site/20261202-101500-3k9f/index.html?X-Amz-…'
```

The upload goes to R2 directly; no credential other than the signed URL is involved and the request does not pass through r-trax. What the signature enforces (checked against a real R2 bucket, see [Verification status](#verification-status)):

- the object key is fixed by the URL; editing the key, the expiry or the method gives `403`;
- `If-None-Match: *` is signed: the first PUT stores the object, a second PUT to the same URL gets `412 Precondition Failed` and the stored bytes stay unchanged. Files are never overwritten;
- `Content-Type` and `Content-Length` are signed: a different type, a missing header or a body of another length gives `403 SignatureDoesNotMatch`. The length is exact, not a maximum;
- every header in the returned `headers` object must be sent, and no different value may be sent for it.

R2 answers errors with an XML body. What the statuses mean:

| Status | Cause                                                                                                                                       | What to do                                                                   |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `403`  | Header missing or different, body length differs from `size`, URL altered, or the URL has expired (`ExpiredRequest`, after `urlTtlSeconds`) | Fix the request; if the URL expired, register the path again for a fresh one |
| `412`  | An object already exists at this key: an earlier PUT succeeded, perhaps without your seeing the response                                    | Register the path again: the item will be `uploaded`                         |

Getting a new link: register the same path again with the same parameters. The server looks at the bucket and returns either `uploaded` or a new URL. If the object exists with a different size than registered, the answer is `object_mismatch`: the version cannot recover (abort it and publish under a new id).

Browsers cannot upload until the bucket has a CORS rule; see [Publish from the admin UI](#publish-from-the-admin-ui). `curl` and CI jobs need no CORS rule.

## Large files

A file larger than `singleMaxBytes` uses an S3 multipart upload. The server creates the R2 multipart session when the path is registered.

1. Register the path as above. The item contains `uploadId`, `partSize` and `partCount`. Every part except the last is exactly `partSize` bytes; the last holds the rest. A file can have at most 1000 parts, so the largest file is `partBytes × 1000`; a bigger file is refused at registration with `file_too_large`. Raise `UPLOAD_PART_BYTES` for bigger files; see [the configuration reference](./cloudflare-token.md#configuration-reference) and [limits](./limits.md).
2. Ask for part URLs, up to `urlsPerRequest` numbers per request. Part numbers start at 1 and must be unique and not above `partCount`.
3. PUT each part with its URL and headers. The part's `Content-Length` is signed. There is no `If-None-Match` on parts. Sending a part again replaces it until the file is completed. You do not need the part's `ETag` response header.
4. Call `complete` with no body.

```sh
U=upl_xxxxxxxxxxxxxxxxxxxx      # uploadId from registration
PART=67108864                   # partSize from registration
N=1                             # part number

rtrax -X POST "$RTRAX/tracks/$T/versions/$V/uploads/$U/parts" -d "{\"partNumbers\":[$N]}"
# → { "items": [ { "partNumber": 1, "method": "PUT", "url": "…", "headers": { "Content-Length": "67108864" }, "expiresAt": "…" } ] }

dd if=big.bin of=part.$N bs=$PART skip=$((N-1)) count=1 2>/dev/null     # cut part N out of the file
curl -fsS -X PUT --upload-file part.$N -H "Content-Length: $(wc -c <part.$N | tr -d ' ')" "<url from the item>"

rtrax -X POST "$RTRAX/tracks/$T/versions/$V/uploads/$U/complete"
# → { "path": "big.bin", "status": "uploaded", "mode": "multipart", "uploadId": "upl_…" }
```

How `complete` works: r-trax does not trust part lists from the client. It first checks whether the object already exists (then it only compares the size). Otherwise it asks R2 for the parts it holds, checks that parts 1 to `partCount` are present with exactly their planned sizes, and completes the upload with a condition that the key must still be free. Calling `complete` again after success returns the same `uploaded` item.

| Error                                       | Meaning                                                                                                                   | What to do                                                                      |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `invalid_parts`, `reason: missing_part`     | A part has not been uploaded (`details.field` is `parts[n]`)                                                              | Upload it, then call `complete` again                                           |
| `invalid_parts`, `reason: wrong_part_size`  | A part has the wrong length (`details.expected`, `details.actual`)                                                        | Ask for a fresh URL for that part and upload it again                           |
| `invalid_parts`, `reason: rejected`         | R2 refused to assemble the parts                                                                                          | Upload all parts again                                                          |
| `upload_expired`                            | The R2 session no longer exists (R2 cancels unfinished multipart uploads after 7 days; r-trax runs no cleanup of its own) | Register the path again (same `uploadId`, new session) and send all parts again |
| `object_mismatch`                           | The assembled object has another size than registered                                                                     | Abort the version and publish under a new id                                    |
| `file_conflict`, `reason: already_complete` | You asked for parts of a finished file                                                                                    | Nothing to do                                                                   |

Retrying single parts is safe: ask for a new URL when the old one has expired and PUT the part again. An object whose upload is not completed does not exist for readers.

An unfinished multipart upload is not an object: finalize reports its file as `missing`.

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: _set `UPLOAD_PART_BYTES` to at least 8 MiB (the minimum is 5 MiB), publish a file of several parts, let the link of one part expire (see `UPLOAD_URL_TTL_SECONDS`), and upload that part again with a fresh link before calling `complete`._

What was checked live: presigned part uploads and multipart completion with parts of 5 and 6 MiB against a real R2 bucket, by a script that talks to R2 directly (unequal parts refused at completion, completion with a condition on a free key, a stale part ETag refused). Not covered: parts above 6 MiB through a deployed r-trax, expiry of a part URL, concurrent PUTs to one key.

## Finalize

Finalize freezes the file set and verifies it.

```sh
R=$(rtrax -X POST "$RTRAX/tracks/$T/versions/$V/finalize" -H "Idempotency-Key: $(uuidgen)")
```

What happens:

1. The version goes from `uploading` to `verifying`. From now on no new path can be registered.
2. r-trax lists the objects under the version's prefix in R2 and compares them with the registered files, page by page. Every registered file must exist with exactly the registered size, and no object may exist that was not registered.
3. If everything matches, the version becomes `ready` with `fileCount` and `totalBytes`. Otherwise it stays `verifying` with `verifyError`.

What is verified is existence and size. **No checksums are computed or compared**: r-trax does not read file bodies. Size equality is also enforced by the signed `Content-Length` of the upload URLs.

Finalize answers `200` when it finished inside one request and `202` while it is still `running`; in the second case follow the loop of [api](./api.md#operations-and-continue) until `operation.state` is no longer `running`:

```sh
while [ "$(printf '%s' "$R" | jq -r '.operation.state // "none"')" = running ]; do
  sleep "$(printf '%s' "$R" | jq -r '.operation.retryAfterSeconds // 1')"
  R=$(rtrax -X POST "$RTRAX/operations/$(printf '%s' "$R" | jq -r '.operation.id')/continue")
done
printf '%s' "$R" | jq '{state: .version.state, op: .operation.state, result: .operation.result, error: .operation.error}'
```

A successful operation has `result: {fileCount, totalBytes}`. When the version was already `ready`, finalize answers `200` with `operation: null`.

Verification can fail without any HTTP error: the response is `200` with `operation.state: failed` and `error.code: verification_failed`. Read `error.details`:

- `problems`: up to 20 entries `{path, problem}` with `problem` one of `missing`, `size_mismatch`, `unexpected_object`;
- `retryable`: `true` when there are no size mismatches.

| Outcome                             | What to do                                                                                                                                                              |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `retryable: true` (files missing)   | Register the missing paths again (allowed while `verifying`), upload them, finalize again. A new finalize starts a new check.                                           |
| `retryable: false` (a size differs) | The version can never become ready: finalize now answers `409 object_mismatch`. Abort it and publish under a new id.                                                    |
| `unexpected_object`                 | Something wrote an object under the version prefix that was never registered. r-trax cannot delete objects; remove it in the bucket yourself or publish under a new id. |

An empty version (no registered files) is refused with `empty_version`. Finalize on an aborted or imported version is `version_state_conflict`. A second finalize while one is running joins the running operation instead of starting another.

## Check a version before it is live

A ready version can be viewed through its own link, independent of the pointer:

```sh
rtrax "$RTRAX/tracks/$T/versions/$V" | jq '.version.urls'
rtrax "$RTRAX/tracks/$T/versions/$V/files?limit=5" | jq '.items[] | {path, size, urls}'
```

- `urls.baseUrl` is the pinned base of the version, for example `https://cdn.example.org/site/~v/20261202-101500-3k9f/`. It is `null` for a track with a suffix rule or when the version id cannot form a pinned link.
- `urls.previewUrl` equals `baseUrl` when the track has an index file and the version contains it; otherwise `null`.
- Every file has `urls.pinned` (the version's own link) and `urls.stable` (the stable URL it would have once the version is active). Either can be `null` when the path is not servable under the route.
- The pinned link is stable: it keeps working after other versions are activated, until the version's objects are removed from the bucket. Delivery details (modes, caching, how links are built) are in [delivery](./delivery.md).

## Activate a version

Activation writes the pointer object. It uses compare-and-set on the pointer, so two people (or a script and a person) cannot silently overwrite each other.

1. Read the current pointer:

```sh
rtrax "$RTRAX/tracks/$T/current"
```

```json
{
	"trackId": "website",
	"version": "20261125-090000-ab12",
	"valid": true,
	"versionState": "ready",
	"revision": 3,
	"etag": "d41d8cd98f00b204e9800998ecf8427e",
	"source": "service",
	"drift": false,
	"pendingOperationId": null,
	"previousVersion": "20261118-120000-zz99",
	"observedAt": "…",
	"urls": { "stableTemplate": "https://cdn.example.org/site/{path}" }
}
```

This call reads the pointer from R2 every time. For a track that has never been activated, `version` is `null`, `revision` is `0` and `etag` is `null`.

2. Send the version together with the revision and ETag you just read:

```sh
cur=$(rtrax "$RTRAX/tracks/$T/current")
body=$(printf '%s' "$cur" | jq -c --arg v "$V" '{version: $v, expectedRevision: .revision, expectedPointerEtag: .etag}')
rtrax -X POST "$RTRAX/tracks/$T/activations" -H "Idempotency-Key: $(uuidgen)" -d "$body"
```

```json
{
	"current": { "version": "20261202-101500-3k9f", "revision": 4, "…": "…" },
	"operation": {
		"id": "op_…",
		"kind": "activation",
		"state": "succeeded",
		"result": {
			"changed": true,
			"from": "20261125-090000-ab12",
			"to": "20261202-101500-3k9f",
			"revision": 4,
			"propagation": { "mode": "worker", "maxDelaySeconds": 0 }
		}
	}
}
```

The body is strict: only `version`, `expectedRevision` and `expectedPointerEtag` are allowed. `expectedPointerEtag` is `null` exactly when no pointer object exists yet; in that case the pointer is created only if the key is still free (first activation).

Rules and outcomes:

- The version must exist and be `ready`; otherwise `version_not_found` or `version_not_ready`. Activation needs the `activate` permission.
- When the version is already active and the expected values match, nothing is written and `result.changed` is `false`.
- When the expected revision or ETag is out of date, or the conditional write finds a different ETag, the answer is `409 stale_revision` with `details.current` (`version`, `revision`, `etag`) and `details.operationId`. Nothing was written. Read `current` again, decide whether the switch is still wanted, and send a new request with a new key.
- The write is a single conditional PUT of a small text object (the version id) to the pointer key. The history records who activated what and when.
- If a request returns `202`, the activation is unfinished: call `POST /operations/{id}/continue`. A resumed activation never writes the pointer late by itself. If the earlier attempt did write it, the step finds its own operation id on the pointer object and succeeds; if the pointer is unchanged it fails with `interrupted` (submit it again); if someone else changed it meanwhile, it fails with `pointer_conflict`.

**Written is not the same as served everywhere.** `result.propagation.mode` and `maxDelaySeconds` tell the difference:

- Worker mode: the Worker reads the pointer on every request, so the new version is served from the next request. `maxDelaySeconds` is `0`. (A track that was just created, moved or disabled needs up to about a minute before its route applies; see [delivery](./delivery.md).)
- Snippet mode: the snippet caches the pointer for `pointerTtlSeconds`, so the switch can take that long to reach every visitor; `maxDelaySeconds` is that value. Files of a version are cached at the edge for a day; see [delivery](./delivery.md).

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: _in Snippet mode, switch the version, then read the stable URL repeatedly for `pointerTtlSeconds` and confirm that the old version stops being served within that time._

## Roll back

A rollback is an activation of an older version. There is no separate endpoint and no special permission.

```sh
rtrax "$RTRAX/tracks/$T/current" | jq .previousVersion        # the version that was live before the last switch
# then activate it as above, with the fresh revision and ETag
```

- `previousVersion` is the version replaced by the last successful activation, provided it is still `ready`. You can roll back to any other `ready` version too; list them with `GET /tracks/{t}/versions`.
- The old version's files must still be in the bucket. r-trax never deletes them, but anything that removes objects from the bucket outside r-trax breaks the rollback target without r-trax noticing.
- Only one write is needed, so a rollback is as fast as an activation.

## Abort a version

```sh
rtrax -X POST "$RTRAX/tracks/$T/versions/$V/abort" -H "Idempotency-Key: $(uuidgen)"
```

- Allowed for a version in `uploading` or `verifying` that is not active. A `ready` or imported version and the active version cannot be aborted (`version_state_conflict`).
- The version becomes `aborted` at once. The operation then cancels the open multipart sessions of its large files (`result.multipartAborted`); `result.objectsDeleted` is always `0`.
- **Uploaded files are not deleted.** They stay in the bucket under the version prefix. They are not served unless someone links to the pinned URL; remove them in the bucket if you need the space. The version id stays used, so it cannot be reserved again.
- Abort on an already aborted version returns it unchanged. A running verification is superseded.
- Multipart uploads that are never aborted are cancelled by R2 itself after 7 days.

## Import existing objects

An administrator can register objects that are already under `<storage prefix><version id>/` as a version without uploading them again. This is how versions written by other tools, or published before a database restore, become visible.

```sh
R=$(rtrax -X POST "$RTRAX/tracks/$T/imports" -H "Idempotency-Key: $(uuidgen)" -d '{"version":"20261110-080000-aaaa"}')
```

Then follow the operation loop of [api](./api.md#operations-and-continue). The operation lists the prefix page by page and registers every object with its size:

- the version is created as `imported`, goes `verifying` → `ready`, and nothing is written to R2 and the pointer is not touched;
- an object whose path cannot be served (the rules of [File paths](#file-paths)) is skipped and counted in `result.skipped`, with up to 20 examples in `result.problems`;
- if no object can be imported, the operation fails with `empty_version` and the version is `aborted`;
- no objects under the prefix is `version_not_found` (`reason: no_objects`); an id that exists already is `version_exists`;
- sizes come from the bucket listing; imported files have no recorded content type, and r-trax cannot check them against anything. An imported version accepts no uploads and cannot be finalized or aborted.

## When someone edits the pointer outside r-trax

Anyone with write access to the bucket can change the pointer object. r-trax notices the change the next time it reads the pointer (`GET /tracks/{t}/current`, or the start of an activation) because the object's ETag no longer matches what it recorded.

- The change is recorded: `current.source` becomes `external`, `current.drift` is `true`, the pointer revision rises, and the history shows the event `pointer.external_change` with actor `external`.
- `current.valid` is `false` when the pointer text is not a legal version id.
- An activation prepared before the change fails with `stale_revision`; nothing is overwritten. Read `current` again and decide.
- r-trax never "repairs" the pointer on its own. Activating a version writes it again and `source` returns to `service`.

## Publish from the admin UI

The track page of the admin UI covers the same flow with buttons: **New version**, **Choose folder** or **Choose files**, **Start upload**, **Finalize**, **Activate** or **Roll back**, **Abort**, and an **Import** form. The upload runs in the browser:

- The chosen folder is the version root: `dist/assets/a.js` becomes the path `assets/a.js`. Names are sent as the browser reports them. `.DS_Store`, `Thumbs.db` and `desktop.ini` are skipped unless you clear the box.
- Content types come from a built-in table of common extensions (HTML, CSS, JS, JSON, images, fonts and others); for any other extension the browser's type is used, else `application/octet-stream`. You cannot set other metadata in the UI; use the API for that.
- Files are registered just in time in batches and uploaded four at a time. Each file gets up to four attempts with a growing pause, and every retry goes through registration again for a fresh link. A large file is sent part by part with a state line like `part 3/12`; after a stop the parts that are still missing are sent again.
- Reloading the page ends the upload session. Open the version again, choose the same folder, and press **Start upload**: files that are already in the bucket show as done, and a multipart file starts over from registration and sends all its parts again.
- Leaving the page while an upload runs asks for confirmation.

**CORS.** The browser sends the file to R2, which is another origin, so the bucket needs a CORS rule that allows `PUT` from the admin origin and the headers the signature covers. Without it the browser reports a request without any status, and the UI shows a panel with the rule to paste. The exact rule, in dashboard and Wrangler format, and the commands to apply it are in [r2-cors](./r2-cors.md); `examples/r2-cors.json` is an editable copy (replace its example origin with your admin origin). No exposed headers are needed: r-trax reads part ETags from R2 itself. Changes can take up to about 30 seconds to apply. `curl` and CI uploads are not affected.

> **Not verified against live Cloudflare.** This behaviour is implemented from Cloudflare's documentation and tested against mocks only. Check it on your own account before relying on it: _set the CORS rule, upload a small folder from the admin UI, and watch the browser's network panel for the PUT requests to the bucket._ The live R2 probe only saw the refusal of a bucket without any CORS rule.

## CI example

CI publishes with the same API and an Access service token. It never holds a bucket key, because the bytes go to R2 through presigned URLs. In v1 the service token is an administrator (see [access](./access.md)), so store it as a secret and give each pipeline its own.

The repository ships `examples/publish.sh`, a POSIX shell script that reserves a version, uploads a directory, finalizes it and, as a separate step, activates a version. A GitHub Actions workflow that uses it, a script that batches registration and notes on adapting it are in [ci](./ci.md#github-actions).

## Bots and MCP connectors

Everything described here is plain HTTP with JSON, so a bot, an automation platform or an MCP connector built by someone else can use it with a service token. r-trax ships no MCP server. Grant such a client its own service token, and remember that it is an administrator.

## Retries

Every step can be repeated after a lost response. With an `Idempotency-Key` ([api](./api.md#idempotency-keys)) a replay is answered from what is stored; the key is the way to retry steps that create something.

| Step           | Safe to repeat?                                                                                    | Notes                                                                                                                                                            |
| -------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create version | With a key. Without one: generated ids create a second version; a chosen id gives `version_exists` | Abort an unwanted empty version                                                                                                                                  |
| Register files | Yes, no key needed                                                                                 | Same parameters give the current state of each file (`uploaded` or a fresh URL); different parameters give `file_conflict`                                       |
| PUT of a file  | Yes, until it succeeds                                                                             | A `412` means it already did; register again to confirm                                                                                                          |
| Part URLs      | Yes                                                                                                | Stateless; a new call gives new URLs                                                                                                                             |
| PUT of a part  | Yes                                                                                                | Replaces the part until completion                                                                                                                               |
| Complete       | Yes                                                                                                | Returns the same `uploaded` item once done                                                                                                                       |
| Finalize       | Yes, with or without a key                                                                         | A running finalize is joined, a ready version answers with `operation: null`                                                                                     |
| Continue       | Yes                                                                                                | One step at a time; `operation_in_progress` means another step is running                                                                                        |
| Activate       | With a key                                                                                         | Without a key, a retry after a success finds the pointer changed: the answer is `stale_revision`. Read `current`: if it already shows your version, you are done |
| Abort          | Yes                                                                                                | Returns the aborted version                                                                                                                                      |
| Import         | With a key                                                                                         | Without one, a retry gives `version_exists`                                                                                                                      |

Retry on `operation_in_progress`, `provider_unavailable`, `rate_limited` and any `5xx` after waiting `Retry-After`. Do not retry `4xx` errors other than these without changing something: the same request gets the same answer.

## Errors you can meet while publishing

All codes and statuses are in [api](./api.md#errors). The ones that matter here:

| Code                                                             | Where                     | Typical cause                                             |
| ---------------------------------------------------------------- | ------------------------- | --------------------------------------------------------- |
| `track_forbidden`                                                | any step                  | Missing `upload` or `activate` permission                 |
| `version_exists`, `invalid_version_id`                           | create, import            | Reused or malformed id                                    |
| `invalid_path`, `unsupported_metadata`, `file_too_large`         | register                  | Path rule, metadata form, size above part size × 1000     |
| `file_conflict`, `upload_set_closed`                             | register                  | Changed parameters, or a new path after finalize          |
| `signer_not_configured`, `bucket_unavailable`, `bucket_mismatch` | register, parts, complete | R2 token or binding configuration                         |
| `invalid_parts`, `upload_expired`, `object_mismatch`             | parts, complete, finalize | See [Large files](#large-files) and [Finalize](#finalize) |
| `empty_version`, `version_state_conflict`                        | finalize, abort, import   | Nothing registered, or the version is in the wrong state  |
| `version_not_ready`, `stale_revision`, `pointer_conflict`        | activate                  | Not finalized, or the pointer changed                     |
| `operation_in_progress`                                          | any step                  | Another request is working on the same thing; retry       |

## Verification status

- Checked against a real R2 bucket, 2026-12-02, by a script that calls R2 directly (not through a deployed r-trax): a single presigned PUT with signed `If-None-Match: *`, `Content-Type` and `Content-Length`; refusal of a second PUT, of altered headers, of altered URLs and of expired URLs; presigned part uploads; completion of a multipart upload that fails when the key is taken; refusal of unequal parts; part facts taken from R2's own part listing.
- Tested locally and against mocks: the whole version lifecycle, finalize, abort, import, activation, idempotency and the admin UI.
- Not verified on live Cloudflare: browser upload with a bucket CORS rule, multipart parts above 6 MiB through a deployed r-trax, expiry of a part URL, concurrent PUTs to one key, the pointer TTL of Snippet mode, and CPU time on the Workers Free plan for a large batch or a long verification. The full list is in [verification](./verification.md).

## See also

- [api](./api.md): conventions, idempotency, operations and the error table.
- [ci](./ci.md): curl and CI examples.
- [concepts](./concepts.md): tracks, versions, pointer and URLs.
- [delivery](./delivery.md): how versions are served and cached.
- [access](./access.md): permissions and service tokens.
- [limits](./limits.md): sizes, counts and quotas.
- [r2-cors](./r2-cors.md): the bucket rule for browser uploads.
