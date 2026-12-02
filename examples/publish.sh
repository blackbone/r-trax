#!/bin/sh
# Publishes a directory as a new version of an r-trax track, or activates a version.
#
#   publish.sh <track> <dir> [version]     reserve, upload, finalize; prints the version id
#   publish.sh --activate <track> <version> point the track's stable URL at a ready version
#                                          (rollback is the same call with an older version)
#
# Environment:
#   RTRAX                    API base, e.g. https://r-trax.<subdomain>.workers.dev/api/v1
#   CF_ACCESS_CLIENT_ID      Cloudflare Access service token (omit both against `npm run dev`)
#   CF_ACCESS_CLIENT_SECRET
# Needs curl (7.76 or later), jq and file. The service token is the only credential: file bytes go
# straight to R2 through short-lived presigned URLs.
set -eu

: "${RTRAX:?set RTRAX to the API base URL, e.g. https://r-trax.<subdomain>.workers.dev/api/v1}"

die() {
	printf '%s\n' "$*" >&2
	exit 1
}

key() {
	uuidgen 2>/dev/null || od -An -N16 -tx1 /dev/urandom | tr -d ' \n'
}

req() {
	if [ -n "${CF_ACCESS_CLIENT_ID-}" ]; then
		curl -sS --fail-with-body -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
			-H "CF-Access-Client-Secret: ${CF_ACCESS_CLIENT_SECRET-}" "$@"
	else
		curl -sS --fail-with-body "$@"
	fi
}

# api METHOD PATH [JSON-BODY [IDEMPOTENCY-KEY]] → response body on stdout; exits with the error body.
api() {
	m=$1 p=$2 b=${3-} k=${4-}
	set --
	if [ -n "$k" ]; then set -- "$@" -H "Idempotency-Key: $k"; fi
	if [ -n "$b" ]; then set -- "$@" -H "Content-Type: application/json" --data "$b"; fi
	out=$(req -X "$m" "$@" "$RTRAX$p") || die "$m $p failed: $out"
	printf '%s' "$out"
}

# field JSON FILTER → jq -r of FILTER on JSON.
field() {
	printf '%s' "$1" | jq -r "$2"
}

# wait_op RESPONSE → follows .operation through POST /operations/{id}/continue until it is not running.
wait_op() {
	r=$1
	while [ "$(field "$r" '.operation.state')" = running ]; do
		sleep "$(field "$r" '.operation.retryAfterSeconds // 1')"
		r=$(api POST "/operations/$(field "$r" '.operation.id')/continue")
	done
	printf '%s' "$r"
}

if [ "${1-}" = --activate ]; then
	[ $# -eq 3 ] || die "usage: publish.sh --activate <track> <version>"
	T=$2
	# The expectation comes from a fresh read: a concurrent change makes the request fail with
	# 409 stale_revision instead of silently overwriting it.
	cur=$(api GET "/tracks/$T/current")
	body=$(printf '%s' "$cur" |
		jq -c --arg v "$3" '{version: $v, expectedRevision: .revision, expectedPointerEtag: .etag}')
	r=$(api POST "/tracks/$T/activations" "$body" "$(key)")
	r=$(wait_op "$r")
	[ "$(field "$r" '.operation.state')" = succeeded ] ||
		die "activation failed: $(field "$r" '.operation.error')"
	field "$r" '"\(.operation.result.from // "none") -> \(.operation.result.to) (revision \(.operation.result.revision))"'
	exit 0
fi

[ $# -ge 2 ] && [ $# -le 3 ] || die "usage: publish.sh <track> <dir> [version]"
T=$1
DIR=${2%/}
[ -d "$DIR" ] || die "not a directory: $DIR"

# 1. Reserve the version (generated id when none is given).
body=$(jq -cn --arg v "${3-}" 'if $v == "" then {} else {version: $v} end')
r=$(api POST "/tracks/$T/versions" "$body" "$(key)")
V=$(field "$r" '.version.id')
echo "version $V" >&2

# 2-3. Register and upload one file per request (simple on purpose; batches of up to
# UPLOAD_URLS_PER_REQUEST files per request are described in docs/publishing.md).
find "$DIR" -type f | while IFS= read -r f; do
	path=${f#"$DIR"/}
	size=$(wc -c <"$f" | tr -d ' ')
	type=$(file -b --mime-type "$f")
	files=$(jq -cn --arg p "$path" --argjson s "$size" --arg t "$type" '{files: [{path: $p, size: $s, contentType: $t}]}')
	r=$(api POST "/tracks/$T/versions/$V/uploads" "$files")
	item=$(field "$r" '.items[0]')
	case $(field "$item" '"\(.status)/\(.mode)"') in
	uploaded/*) echo "skip $path (already uploaded)" >&2 ;;
	pending/single)
		set --
		while IFS= read -r h; do
			set -- "$@" -H "$h"
		done <<EOF
$(field "$item" '.headers | to_entries[] | "\(.key): \(.value)"')
EOF
		curl -sS --fail -X PUT --upload-file "$f" "$@" "$(field "$item" '.url')" >/dev/null ||
			die "upload of $path failed"
		echo "put $path" >&2
		;;
	*) die "$path is larger than the single-upload limit, see docs/publishing.md#large-files" ;;
	esac
done

# 4. Freeze and verify.
r=$(api POST "/tracks/$T/versions/$V/finalize" "" "$(key)")
r=$(wait_op "$r")
[ "$(field "$r" '.operation.state // "succeeded"')" = succeeded ] ||
	die "finalize failed: $(field "$r" '.operation.error')"

# 5. The version is ready; activation is a separate, explicit step.
field "$r" '.version.urls.previewUrl // .version.urls.baseUrl // empty' >&2
echo "$V"
