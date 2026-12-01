import type { TrackConfig } from "./api/schemas";
import { LIMITS } from "./env";
import { ApiError, type ErrorCode } from "./errors";
import {
	byteLength,
	encodeKey,
	KEY_MAX_BYTES,
	matchRoute,
	NUMERIC_ID_RE,
	objectKey,
	type RouteRule,
	ruleOf,
} from "./shared/route.js";

export type InvalidPathReason =
	| "empty"
	| "malformed_unicode"
	| "control_char"
	| "backslash"
	| "absolute"
	| "trailing_slash"
	| "empty_segment"
	| "dot_segment"
	| "encoded_separator"
	| "reserved_segment"
	| "too_long";

/**
 * Checks of `validateRelativePath` (design 01 §3.1), in order. Returns the first failing reason or null
 * when the path is acceptable. The API layer wraps this in ApiError("invalid_path", …, { path, reason }).
 */
export function relativePathProblem(
	path: string,
	t: { storagePrefix: string; version: string; pinned: "tagged" | "numeric" },
): InvalidPathReason | null {
	const p = segmentsProblem(path);
	if (p !== null) return p;
	const seg = path.split("/");
	if (seg[0] === "~v" || (t.pinned === "numeric" && /^[0-9]+$/.test(seg[0])))
		return "reserved_segment";
	if (byteLength(objectKey(t.storagePrefix, t.version, path)) > KEY_MAX_BYTES)
		return "too_long";
	return null;
}

/** Rules 1–9 of design 01 §3.1. */
function segmentsProblem(path: string): InvalidPathReason | null {
	if (path === "") return "empty";
	if (!path.isWellFormed()) return "malformed_unicode";
	// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
	if (/[\u0000-\u001f\u007f]/.test(path)) return "control_char";
	if (path.includes("\\")) return "backslash";
	if (path.startsWith("/")) return "absolute";
	if (path.endsWith("/")) return "trailing_slash";
	if (path.includes("//")) return "empty_segment";
	const seg = path.split("/");
	if (seg.some((s) => s === "." || s === "..")) return "dot_segment";
	if (/%(2f|5c|2e|[01][0-9a-f]|7f)/i.test(path)) return "encoded_separator";
	return null;
}

/** Throws ApiError("invalid_path", …, { path, reason }). Returns the path unchanged (no normalisation). */
export function validateRelativePath(
	path: string,
	t: { storagePrefix: string; version: string; pinned: "tagged" | "numeric" },
): string {
	const reason = relativePathProblem(path, t);
	if (reason !== null)
		throw new ApiError(
			"invalid_path",
			`The file path is not allowed (${reason}). Use a relative path of non-empty segments without "." or ".." and without encoded separators.`,
			{ path, reason },
		);
	return path;
}

/**
 * Design 01 §3.2: lower-cased, IDN → punycode through `URL.hostname`, which is the value stored and
 * compared at delivery. Throws ApiError("invalid_route", …, { field, reason: "invalid_hostname" }).
 */
export function validateHostname(h: string): string {
	const lower = h.toLowerCase();
	let host = "";
	if (!/[*/:@?#\\\s]/.test(lower) && !lower.endsWith("."))
		try {
			host = new URL(`https://${lower}`).hostname;
		} catch {}
	const labels = host.split(".");
	if (labels.length < 2 || labels.includes(""))
		throw new ApiError(
			"invalid_route",
			"The hostname is not valid. Enter a full hostname such as cdn.example.org, without scheme, port, path or wildcard.",
			{ field: "route.hostname", reason: "invalid_hostname" },
		);
	return host;
}

const invalid = (
	code: ErrorCode,
	field: string,
	reason: string,
	message: string,
) => new ApiError(code, message, { field, reason });

/** Design 00 §3.6: "" or relative segments ending with "/". Throws invalid_storage. */
export function validateStoragePrefix(prefix: string): string {
	if (prefix === "") return prefix;
	const reason = !prefix.endsWith("/")
		? "missing_trailing_slash"
		: byteLength(prefix) > LIMITS.prefixBytes
			? "too_long"
			: segmentsProblem(prefix.slice(0, -1));
	if (reason !== null)
		throw invalid(
			"invalid_storage",
			"storage.prefix",
			reason,
			`The storage prefix is not valid (${reason}). Leave it empty or use relative folders ending with "/", such as site/.`,
		);
	return prefix;
}

/** One segment of 1..128 bytes. Throws invalid_storage. */
export function validatePointerFile(name: string): string {
	const reason = name.includes("/")
		? "not_single_segment"
		: byteLength(name) > 128
			? "too_long"
			: segmentsProblem(name);
	if (reason !== null)
		throw invalid(
			"invalid_storage",
			"storage.pointerFile",
			reason,
			`The pointer file name is not valid (${reason}). Use one file name such as current.`,
		);
	return name;
}

const URL_SAFE = /^[A-Za-z0-9._~-]+$/;

/** Starts and ends with "/", segments of [A-Za-z0-9._~-], not "." / ".." / "~v". Throws invalid_route. */
export function validateMount(m: string): string {
	const seg = m.slice(1, -1).split("/");
	const reason =
		!m.startsWith("/") || !m.endsWith("/")
			? "not_slash_bounded"
			: m.length > LIMITS.mountChars
				? "too_long"
				: m === "/"
					? null
					: seg.includes("")
						? "empty_segment"
						: seg.some((s) => !URL_SAFE.test(s))
							? "invalid_char"
							: seg.some((s) => s === "." || s === "..")
								? "dot_segment"
								: seg.includes("~v")
									? "reserved_segment"
									: null;
	if (reason !== null)
		throw invalid(
			"invalid_route",
			"route.mount",
			reason,
			`The mount is not valid (${reason}). Use "/" or folders of letters, digits and . _ ~ - between slashes, such as /files/.`,
		);
	return m;
}

/** "" or 1..64 characters of [A-Za-z0-9._~-]. Throws invalid_route. */
export function validateSuffix(s: string): string {
	const reason =
		s === ""
			? null
			: s.length > LIMITS.suffixChars
				? "too_long"
				: URL_SAFE.test(s)
					? null
					: "invalid_char";
	if (reason !== null)
		throw invalid(
			"invalid_route",
			"route.suffix",
			reason,
			`The suffix is not valid (${reason}). Use up to 64 letters, digits and . _ ~ -, such as .json.`,
		);
	return s;
}

/** null or one segment passing rules 1–10 of validateRelativePath. Throws invalid_route. */
export function validateIndexFile(
	n: string | null,
	pinned: "tagged" | "numeric",
): string | null {
	if (n === null) return n;
	const reason = n.includes("/")
		? "not_single_segment"
		: relativePathProblem(n, { storagePrefix: "", version: "v", pinned });
	if (reason !== null)
		throw invalid(
			"invalid_route",
			"delivery.indexFile",
			reason,
			`The index file is not valid (${reason}). Use one file name such as index.html, or none.`,
		);
	return n;
}

type Route = TrackConfig["route"];
type Delivery = TrackConfig["delivery"];

/** Path head of a pinned URL ("" for the alias); null when the version has no pinned URL on this rule. */
function pinnedHead(
	pinned: RouteRule["pinned"],
	version?: string,
): string | null {
	if (version === undefined) return "";
	if (pinned === "tagged") return `~v/${version}/`;
	return NUMERIC_ID_RE.test(version) ? `${version}/` : null;
}

/**
 * Decoded public path of a file, or null when it is not servable under the rule (design 01 §3.3).
 * version undefined ⇒ alias. Verified through matchRoute, so it only returns paths delivery resolves.
 */
export function publicPath(
	rule: RouteRule,
	relPath: string,
	version?: string,
): string | null {
	const sfx = rule.suffix !== "" && rule.stripSuffix ? rule.suffix : "";
	const head = pinnedHead(rule.pinned, version);
	if (head === null) return null;
	const candidate = rule.mount + head + relPath + sfx;
	const m = matchRoute(rule, candidate);
	if (m === null || (m.kind !== "alias" && m.kind !== "pinned")) return null;
	const v = m.kind === "pinned" ? m.version : undefined;
	return m.relPath === relPath && v === version ? candidate : null;
}

export function fileUrl(
	route: Route,
	delivery: Delivery,
	relPath: string,
	version?: string,
): string | null {
	// ruleOf reads only route and delivery.
	const rule = ruleOf({ route, delivery } as unknown as Parameters<
		typeof ruleOf
	>[0]);
	const p = publicPath(rule, relPath, version);
	return p === null ? null : `https://${route.hostname}${encodeKey(p)}`;
}

export function publicUrls(
	route: Route,
	delivery: Delivery,
	version?: string,
): {
	stableTemplate: string;
	pinnedTemplate: string | null;
	baseUrl: string | null;
} {
	const base = `https://${route.hostname}${encodeKey(route.mount)}`;
	const sfx = route.suffix !== "" && route.stripSuffix ? route.suffix : "";
	const head =
		version === undefined ? null : pinnedHead(delivery.pinnedPaths, version);
	return {
		stableTemplate: `${base}{path}${sfx}`,
		pinnedTemplate: head === null ? null : `${base}${head}{path}${sfx}`,
		baseUrl: head === null || route.suffix !== "" ? null : base + head,
	};
}
