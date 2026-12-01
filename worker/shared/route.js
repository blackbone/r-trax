// Pure URL → (version, object key) core of public delivery (design 01 §2). Shared by Worker mode and,
// later, Snippet mode: imports nothing and uses only standard web APIs.

/** @typedef {{ mount: string; suffix: string; stripSuffix: boolean; indexFile: string | null; pinned: "tagged" | "numeric" }} RouteRule */
/** @typedef {{ kind: "redirect"; location: string } | { kind: "not_found" } | { kind: "alias"; relPath: string } | { kind: "pinned"; version: string; relPath: string }} RouteMatch */
/** @typedef {{ storage: { binding: string; prefix: string; pointerFile: string }; route: { mount: string; suffix: string; stripSuffix: boolean }; delivery: { indexFile: string | null; pinnedPaths: "tagged" | "numeric" } }} TrackConfigLike */

export const VERSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const NUMERIC_ID_RE = /^[0-9]{1,64}$/;
export const POINTER_MAX_BYTES = 256;
export const KEY_MAX_BYTES = 1024;
export const CACHE_ALIAS = "no-cache";
export const CACHE_PINNED = "public, max-age=31536000, immutable";
export const CACHE_ERROR = "no-store";

/** @param {string} s @param {string} pointerFile */
export function isVersionId(s, pointerFile) {
	return VERSION_ID_RE.test(s) && s !== pointerFile;
}

/** @param {string} body @param {string} pointerFile @returns {string | null} */
export function parsePointer(body, pointerFile) {
	if (body.length > POINTER_MAX_BYTES) return null;
	const id = body.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, "");
	return isVersionId(id, pointerFile) ? id : null;
}

/** Exactly one percent-decode of `URL.pathname`; null → 404. @param {string} pathname @returns {string | null} */
export function decodePathname(pathname) {
	if (/%(2f|5c|[01][0-9a-f]|7f)/i.test(pathname) || pathname.includes("\\"))
		return null;
	let path;
	try {
		path = decodeURIComponent(pathname);
	} catch {
		return null;
	}
	// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
	if (/[\u0000-\u001f\u007f\\]/.test(path)) return null;
	return path.split("/").some((s) => s === "." || s === "..") ? null : path;
}

/** null = the rule does not own the path. @param {RouteRule} rule @param {string} path @returns {RouteMatch | null} */
export function matchRoute(rule, path) {
	const bare = rule.suffix === "";
	if (bare && `${path}/` === rule.mount)
		return { kind: "redirect", location: rule.mount };
	if (!path.startsWith(rule.mount)) return null;
	let rest = path.slice(rule.mount.length);
	if (!bare) {
		if (rest.length <= rule.suffix.length || !rest.endsWith(rule.suffix))
			return null;
		if (rule.stripSuffix) rest = rest.slice(0, -rule.suffix.length);
	}
	const seg = rest.split("/");
	/** @type {string | null} */
	let version = null;
	let skip = 0;
	if (rule.pinned === "tagged" ? seg[0] === "~v" : NUMERIC_ID_RE.test(seg[0])) {
		skip = rule.pinned === "tagged" ? 2 : 1;
		version = seg[skip - 1];
		if (version === undefined || !VERSION_ID_RE.test(version))
			return { kind: "not_found" };
		if (seg.length === skip)
			return bare
				? { kind: "redirect", location: `${path}/` }
				: { kind: "not_found" };
	}
	let relPath = seg.slice(skip).join("/");
	if (relPath === "" || relPath.endsWith("/")) {
		if (rule.indexFile === null) return { kind: "not_found" };
		relPath += rule.indexFile;
	}
	if (relPath.split("/").includes("")) return { kind: "not_found" };
	return version === null
		? { kind: "alias", relPath }
		: { kind: "pinned", version, relPath };
}

/** @param {string} storagePrefix @param {string} pointerFile */
export function pointerKey(storagePrefix, pointerFile) {
	return storagePrefix + pointerFile;
}
/** @param {string} storagePrefix @param {string} version @param {string} relPath */
export function objectKey(storagePrefix, version, relPath) {
	return `${storagePrefix}${version}/${relPath}`;
}
/** @param {string} key */
export function encodeKey(key) {
	return key.split("/").map(encodeURIComponent).join("/");
}
/** @param {string} s */
export function byteLength(s) {
	return new TextEncoder().encode(s).length;
}
/** TrackConfig → RouteRule. The only mapping. @param {TrackConfigLike} config @returns {RouteRule} */
export function ruleOf(config) {
	const { route, delivery } = config;
	return {
		mount: route.mount,
		suffix: route.suffix,
		stripSuffix: route.stripSuffix,
		indexFile: delivery.indexFile,
		pinned: delivery.pinnedPaths,
	};
}

const TEXT = {
	404: "Not found",
	405: "Method not allowed",
	412: "Precondition failed",
	416: "Range not satisfiable",
	503: "Service unavailable",
};
/** Every non-success response of public delivery. @param {keyof typeof TEXT} status @param {Record<string, string>} [extra] */
export function errorResponse(status, extra) {
	return new Response(`${TEXT[status]}\n`, {
		status,
		headers: {
			"content-type": "text/plain; charset=utf-8",
			"cache-control": CACHE_ERROR,
			"access-control-allow-origin": "*",
			...extra,
		},
	});
}
/** @param {string} path decoded path @param {string} search original query, with "?" */
export function redirectResponse(path, search) {
	return new Response(null, {
		status: 308,
		headers: {
			location: encodeKey(path) + search,
			"cache-control": CACHE_ERROR,
		},
	});
}
