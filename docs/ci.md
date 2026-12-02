# Publishing from CI and scripts

This page shows how to publish from a script or a CI job: the credentials it needs, the plain `curl` calls, the shipped `examples/publish.sh`, a longer script that registers files in batches and handles large files, and a GitHub Actions workflow. Every call is described in [publishing](./publishing.md); conventions and errors are in [api](./api.md).

## What CI needs

- An Access **service token** (client id and client secret) accepted by a Service Auth policy on the admin application. Setup is in [access](./access.md).
- The API base URL, for example `https://r-trax.<subdomain>.workers.dev/api/v1`.
- Nothing else. File bytes go straight to R2 through short-lived presigned URLs, so no bucket key is stored in CI. The Cloudflare API token and the R2 signing secrets live only in the Worker.

In v1 every service token is a master administrator. It can create and delete tracks, manage users and activate any version. Keep it in your CI's secret store, use one token per pipeline, and rotate it if it leaks. Per-track permissions apply to people, not to service tokens.

Variables used by all examples:

```sh
export RTRAX=https://r-trax.<subdomain>.workers.dev/api/v1
export CF_ACCESS_CLIENT_ID=…  CF_ACCESS_CLIENT_SECRET=…          # Access service token
rtrax() { curl -fsS -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
               -H 'Content-Type: application/json' "$@"; }
```

## The calls, one by one

For a folder `dist/` and a track `website` the whole job is these steps. Each one is explained, with its errors, in [publishing](./publishing.md).

```sh
T=website

# 1. Reserve a version. Choose the id (a commit hash is a good one) or send {} for a generated id.
V=$(rtrax -X POST "$RTRAX/tracks/$T/versions" -H "Idempotency-Key: $(uuidgen)" -d '{"version":"3f2a9c1d7b6e"}' | jq -r .version.id)

# 2. Register a batch of files (at most `urlsPerRequest`, see GET /me) and read the instructions.
rtrax -X POST "$RTRAX/tracks/$T/versions/$V/uploads" \
  -d '{"files":[{"path":"index.html","size":1234,"contentType":"text/html; charset=utf-8"}]}'

# 3. For every item with "status":"pending" and "mode":"single": PUT the file with the returned url and headers.
curl -fsS -X PUT --upload-file dist/index.html -H 'If-None-Match: *' -H 'Content-Type: text/html; charset=utf-8' \
  -H 'Content-Length: 1234' "<url from the item>"

# 4. Freeze and verify. Follow the operation while it is "running" (see api.md).
rtrax -X POST "$RTRAX/tracks/$T/versions/$V/finalize" -H "Idempotency-Key: $(uuidgen)"

# 5. Activate: read the pointer, then switch with the revision and ETag just read.
cur=$(rtrax "$RTRAX/tracks/$T/current")
rtrax -X POST "$RTRAX/tracks/$T/activations" -H "Idempotency-Key: $(uuidgen)" \
  -d "$(printf '%s' "$cur" | jq -c --arg v "$V" '{version:$v, expectedRevision:.revision, expectedPointerEtag:.etag}')"
```

Notes for scripts:

- Send the content type yourself. A wrong one (for example `text/plain` for a stylesheet) is served as stored. See [content type](./publishing.md#content-type-and-other-metadata).
- Paths are relative to the folder, with `/` separators and no leading `./` (`invalid_path` otherwise).
- Keep `Idempotency-Key` on the calls that take one, and on retries reuse the key together with the same body.
- Treat any non-2xx answer as a failure. `curl -f` hides the error body; use `--fail-with-body` (curl 7.76 or later) to print it.

## `examples/publish.sh`

`examples/publish.sh` is a short POSIX shell script. It needs `curl` (7.76 or later), `jq` and `file`.

```sh
export RTRAX=https://r-trax.<subdomain>.workers.dev/api/v1
export CF_ACCESS_CLIENT_ID=…  CF_ACCESS_CLIENT_SECRET=…

sh examples/publish.sh website dist 3f2a9c1d7b6e       # reserve, upload, finalize; prints the version id
sh examples/publish.sh --activate website 3f2a9c1d7b6e # activate a ready version (rollback: an older id)
```

What it does:

1. `publish.sh <track> <dir> [version]`: reserves a version with `POST /tracks/{t}/versions` and an `Idempotency-Key` (the given id, or a generated one when the argument is omitted).
2. Walks the directory with `find`, and for each file registers it alone (`POST …/uploads`, one file per request) with its size and the type reported by `file -b --mime-type`.
3. For an item that is `uploaded`, skips it. For a `single` item, sends the file with `curl --upload-file`, passing every returned header. For a multipart item it stops with an error: the script does not handle files above the single-upload limit.
4. Finalizes, follows the operation with `POST /operations/{id}/continue` until it is no longer `running`, and exits with the operation's error when verification fails.
5. Prints the preview or base link to standard error and the version id to standard output. It does **not** activate.
6. `publish.sh --activate <track> <version>` reads `GET /tracks/{t}/current`, then posts `{version, expectedRevision, expectedPointerEtag}` with an `Idempotency-Key` and follows the operation. A concurrent change fails with `409 stale_revision` instead of overwriting. Rollback is the same command with an older version id.

Limits of the script, so you can decide whether it is enough:

- One registration request per file is slow for thousands of files. The batch script below sends many files per request.
- File types come from `file(1)`, which can report `text/plain` for CSS or JavaScript depending on the version of `file` on the runner. If your site has such files, use the script below, which decides by extension first.
- Files above the single-upload limit are not supported.
- It cannot resume a version: running it again with an id that already exists fails with `version_exists`. Use a new id, or the script below.
- It is not covered by the automated tests of the repository and has not been run against a deployed r-trax. Try it on a test track first.

## Batch script with large files and resume

The script below is for a CI job that publishes many files or large ones. It is not part of the repository; copy it next to your site. It differs from `publish.sh` in these ways: it reads the batch size from `GET /me` and registers many files per request; it decides content types by extension first; it uploads files above the single-upload limit in parts; and if the version id already exists and is still `uploading` or `verifying`, it continues that version instead of failing, so a re-run of a failed job picks up where it stopped.

Needs bash 4.4 or later, curl 7.76 or later, `jq` and `file`. GitHub's Ubuntu runners have all of them.

```bash
#!/usr/bin/env bash
# rtrax-ci.sh publish  <track> <dir> [version]   reserve (or resume), register in batches, upload, finalize
# rtrax-ci.sh activate <track> <version>         point the track at a ready version (rollback: an older one)
# Needs bash 4.4+, curl 7.76+, jq, file. Environment: RTRAX, CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET.
set -euo pipefail
: "${RTRAX:?set RTRAX to the API base URL, e.g. https://r-trax.<subdomain>.workers.dev/api/v1}"

die() { echo "$*" >&2; exit 1; }
key() { uuidgen 2>/dev/null || od -An -N16 -tx1 /dev/urandom | tr -d ' \n'; }

auth=()
if [ -n "${CF_ACCESS_CLIENT_ID-}" ]; then
  auth=(-H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: ${CF_ACCESS_CLIENT_SECRET-}")
fi

# api METHOD PATH [JSON-BODY [IDEMPOTENCY-KEY]]: prints the response body; on failure prints the error body and returns non-zero.
api() {
  local extra=()
  if [ -n "${4-}" ]; then extra+=(-H "Idempotency-Key: $4"); fi
  if [ -n "${3-}" ]; then extra+=(-H 'Content-Type: application/json' --data "$3"); fi
  curl -sS --fail-with-body -X "$1" "${auth[@]}" "${extra[@]}" "$RTRAX$2"
}

# wait_op RESPONSE: follows .operation through POST /operations/{id}/continue until it is not running.
wait_op() {
  local r=$1
  while [ "$(jq -r '.operation.state // "none"' <<<"$r")" = running ]; do
    sleep "$(jq -r '.operation.retryAfterSeconds // 1' <<<"$r")"
    r=$(api POST "/operations/$(jq -r '.operation.id' <<<"$r")/continue")
  done
  printf '%s' "$r"
}

# put ITEM FILE: sends FILE to the url of an upload item (or part item) with exactly its headers.
put() {
  local hdr=() h
  while IFS= read -r h; do hdr+=(-H "$h"); done < <(jq -r '.headers | to_entries[] | "\(.key): \(.value)"' <<<"$1")
  curl -sS --fail -X PUT --upload-file "$2" "${hdr[@]}" "$(jq -r '.url' <<<"$1")" >/dev/null
}

# mime FILE: the extension decides for common web types; file(1) is the fallback.
mime() {
  case "${1##*.}" in
    html | htm) echo 'text/html; charset=utf-8' ;;
    css) echo 'text/css; charset=utf-8' ;;
    js | mjs) echo 'text/javascript; charset=utf-8' ;;
    json | map) echo 'application/json; charset=utf-8' ;;
    txt) echo 'text/plain; charset=utf-8' ;;
    svg) echo 'image/svg+xml' ;;
    *) file -b --mime-type "$1" ;;
  esac
}

# multipart TRACK VERSION PATH UPLOAD-ID PART-SIZE PART-COUNT
multipart() {
  local part n item
  part=$(mktemp)
  for n in $(seq 1 "$6"); do
    item=$(api POST "/tracks/$1/versions/$2/uploads/$4/parts" "{\"partNumbers\":[$n]}" | jq -c '.items[0]')
    dd if="$3" of="$part" bs="$5" skip=$((n - 1)) count=1 2>/dev/null
    put "$item" "$part"
  done
  rm -f "$part"
  api POST "/tracks/$1/versions/$2/uploads/$4/complete" >/dev/null
}

publish() {
  local track=$1 dir=${2%/} version=${3-} v r n bodies manifest item path st
  [ -d "$dir" ] || die "not a directory: $dir"
  cd "$dir"

  # 1. Reserve the version, or resume an unfinished one with the same id.
  if [ -n "$version" ] && r=$(api GET "/tracks/$track/versions/$version" 2>/dev/null); then
    st=$(jq -r '.version.state' <<<"$r")
    case $st in
      uploading | verifying) echo "resuming version $version ($st)" >&2 ;;
      ready) echo "version $version is already ready" >&2; echo "$version"; return 0 ;;
      *) die "version $version is $st and cannot be continued; use a new id" ;;
    esac
    v=$version
  else
    r=$(api POST "/tracks/$track/versions" "$(jq -cn --arg v "$version" 'if $v == "" then {} else {version: $v} end')" "$(key)")
    v=$(jq -r '.version.id' <<<"$r")
    echo "version $v" >&2
  fi

  # 2. Build the manifest: one JSON line per file, paths relative to the directory.
  manifest=$(mktemp)
  bodies=$(mktemp)
  trap 'rm -f "$manifest" "$bodies"' RETURN
  while IFS= read -r -d '' f; do
    path=${f#./}
    jq -cn --arg p "$path" --argjson s "$(wc -c <"$f" | tr -d ' ')" --arg t "$(mime "$f")" \
      '{path: $p, size: $s, contentType: $t}'
  done < <(find . -type f ! -name .DS_Store -print0) >"$manifest"
  [ -s "$manifest" ] || die "no files in $dir"

  # 3. Register in batches of the server's limit, upload what is pending.
  n=$(api GET /me | jq -r '.limits.urlsPerRequest')
  jq -cs --argjson n "$n" '. as $a | range(0; length; $n) | {files: $a[.:. + $n]}' "$manifest" >"$bodies"
  while IFS= read -r body; do
    r=$(api POST "/tracks/$track/versions/$v/uploads" "$body")
    while IFS= read -r item; do
      path=$(jq -r '.path' <<<"$item")
      if [ "$(jq -r '.mode' <<<"$item")" = single ]; then
        put "$item" "$path"
      else
        multipart "$track" "$v" "$path" "$(jq -r '.uploadId' <<<"$item")" "$(jq -r '.partSize' <<<"$item")" "$(jq -r '.partCount' <<<"$item")"
      fi
      echo "uploaded $path" >&2
    done < <(jq -c '.items[] | select(.status == "pending")' <<<"$r")
  done <"$bodies"

  # 4. Freeze and verify.
  r=$(wait_op "$(api POST "/tracks/$track/versions/$v/finalize" "" "$(key)")")
  [ "$(jq -r '.operation.state // "succeeded"' <<<"$r")" = succeeded ] || die "finalize failed: $(jq -c '.operation.error' <<<"$r")"
  jq -r '.version.urls.previewUrl // .version.urls.baseUrl // empty' <<<"$r" >&2
  echo "$v"
}

activate() {
  local cur body r
  cur=$(api GET "/tracks/$1/current")
  body=$(jq -c --arg v "$2" '{version: $v, expectedRevision: .revision, expectedPointerEtag: .etag}' <<<"$cur")
  r=$(wait_op "$(api POST "/tracks/$1/activations" "$body" "$(key)")")
  [ "$(jq -r '.operation.state' <<<"$r")" = succeeded ] || die "activation failed: $(jq -c '.operation.error' <<<"$r")"
  jq -r '.operation.result | "\(.from // "none") -> \(.to) (revision \(.revision), changed: \(.changed))"' <<<"$r"
}

case "${1-}" in
  publish) [ $# -ge 3 ] && [ $# -le 4 ] || die "usage: $0 publish <track> <dir> [version]"; publish "${@:2}" ;;
  activate) [ $# -eq 3 ] || die "usage: $0 activate <track> <version>"; activate "$2" "$3" ;;
  *) die "usage: $0 publish <track> <dir> [version] | activate <track> <version>" ;;
esac
```

Usage:

```sh
bash rtrax-ci.sh publish website dist 3f2a9c1d7b6e      # prints the version id when the version is ready
bash rtrax-ci.sh activate website 3f2a9c1d7b6e          # switch the stable URL; also used for rollback
```

How it works, in the order of the code:

1. If you pass a version id, it asks `GET …/versions/{v}`. An `uploading` or `verifying` version is resumed; a `ready` one is reported and returned without uploading; an `aborted` one is an error. Otherwise it reserves a version with an `Idempotency-Key`.
2. It builds a manifest of the files below the directory (paths relative to it, `.DS_Store` skipped), with each file's size and content type.
3. It reads `limits.urlsPerRequest` from `GET /me` and registers the manifest in batches of that size. The response says per file what is needed.
4. A `single` item is sent with `curl --upload-file` and the returned headers. A `multipart` item is cut into parts with `dd` (part size from the item), each part is sent with a part URL requested one at a time, and `complete` assembles the file. Items that are already `uploaded` (for example after a resume) are skipped.
5. Finalize with an `Idempotency-Key`, then follow `continue` until the operation ends. Verification failure prints the error (`problems` and `retryable`) and exits non-zero.
6. `activate` reads `current`, sends the version with the expected revision and ETag and follows the operation. A `stale_revision` means the pointer moved between the read and the write: the script exits non-zero and you decide whether to run it again.

Things to know:

- A failed single PUT stops the script. Run it again with the same version id: files already in the bucket are skipped. If a PUT succeeded but its response was lost, the next registration reports the file as `uploaded`.
- A part that fails stops the script; on resume every part of that file is sent again. This is correct but slow for a very large file.
- A version id that was already used and is `ready` is not an error: activation can run for it straight away.
- On a track with numeric pinned paths the version id must be digits only. Omit the id to get the next number, and read it from standard output.
- The file list comes from `find` and is not sorted. Names that contain a newline are not supported.
- Like `publish.sh`, this script has not been run against a deployed r-trax. Test it on a scratch track first.

## GitHub Actions

Publish on every push to `main`, and switch only after a person approves. The workflow lives in your site repository; copy `publish.sh` next to it (or the batch script above). Nothing is added to the r-trax repository.

```yaml
# .github/workflows/publish.yml in YOUR site repository
name: publish
on:
  push:
    branches: [main]

jobs:
  publish:
    runs-on: ubuntu-latest
    env:
      RTRAX: https://r-trax.<subdomain>.workers.dev/api/v1
      CF_ACCESS_CLIENT_ID: ${{ secrets.RTRAX_CLIENT_ID }}
      CF_ACCESS_CLIENT_SECRET: ${{ secrets.RTRAX_CLIENT_SECRET }}
    steps:
      - uses: actions/checkout@v4
      - run: npm ci && npm run build
      - run: sh ./publish.sh website dist "${GITHUB_SHA::12}"

  activate:
    needs: publish
    environment: production # manual approval, configured in the repository settings
    runs-on: ubuntu-latest
    env:
      RTRAX: https://r-trax.<subdomain>.workers.dev/api/v1
      CF_ACCESS_CLIENT_ID: ${{ secrets.RTRAX_CLIENT_ID }}
      CF_ACCESS_CLIENT_SECRET: ${{ secrets.RTRAX_CLIENT_SECRET }}
    steps:
      - uses: actions/checkout@v4
      - run: sh ./publish.sh --activate website "${GITHUB_SHA::12}"
```

A rollback job, started by hand with a version id:

```yaml
# .github/workflows/rollback.yml
name: rollback
on:
  workflow_dispatch:
    inputs:
      version:
        description: Version id to activate
        required: true

jobs:
  rollback:
    environment: production
    runs-on: ubuntu-latest
    env:
      RTRAX: https://r-trax.<subdomain>.workers.dev/api/v1
      CF_ACCESS_CLIENT_ID: ${{ secrets.RTRAX_CLIENT_ID }}
      CF_ACCESS_CLIENT_SECRET: ${{ secrets.RTRAX_CLIENT_SECRET }}
      VERSION: ${{ inputs.version }}
    steps:
      - uses: actions/checkout@v4
      - run: sh ./publish.sh --activate website "$VERSION"
```

Notes:

- Store the service token in repository (or environment) secrets as `RTRAX_CLIENT_ID` and `RTRAX_CLIENT_SECRET`. It is an administrator token; do not expose it to workflows from forks.
- The version id here is the first 12 characters of the commit hash, which is a legal id (letters and digits). A re-run of the same commit fails at step one with `version_exists` when you use `publish.sh`; use the batch script to resume, or push a new commit.
- A track with numeric pinned paths needs a numeric id. Omit the id argument and use the number printed on standard output, passing it to the next job as a job output.
- Activation is a separate job on purpose: publishing only adds a version that nobody is served, so it can run on every push. Visitors change only when the second job runs. The pointer check (`expectedRevision` and ETag) makes the second job fail rather than overwrite a switch somebody did in the admin UI in the meantime.
- Other CI systems work the same way: export the three variables, run the script, and use the exit code. The script needs only `curl`, `jq` and `file`.

## Verification status

The API calls these scripts make are covered by the repository's automated tests, which use mocked Cloudflare services, and the R2 upload behaviour was checked on one real bucket; see [publishing](./publishing.md#verification-status). The scripts and workflows on this page have not been run against a deployed r-trax, and Access with service tokens has not been run against live Cloudflare. See [verification](./verification.md).

## See also

- [publishing](./publishing.md): each step in detail, including retries.
- [api](./api.md): authentication headers, idempotency keys and operations.
- [access](./access.md): creating the service token and its policy.
- [limits](./limits.md): file and request limits.
